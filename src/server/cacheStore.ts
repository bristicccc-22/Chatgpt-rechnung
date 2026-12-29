import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type express from 'express';

// ============================================================================
// IN-MEMORY TTL / LRU CACHE (Zero-dependency default)
// ============================================================================

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  siteId?: number;
}

class TtlLruCache<T = string> {
  private readonly maxEntries: number;
  private readonly store = new Map<string, CacheEntry<T>>();

  constructor(maxEntries = 2500) {
    this.maxEntries = Math.max(100, maxEntries);
  }

  get(key: string): T | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number, siteId?: number): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1000, ttlMs),
      siteId,
    });
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  deleteBySiteId(siteId: number): void {
    for (const [key, entry] of this.store.entries()) {
      if (entry.siteId === siteId) {
        this.store.delete(key);
      }
    }
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }
}

// ============================================================================
// OPTIONAL NATIVE REDIS CLIENT (Activated only when REDIS_URL is configured)
// Zero extra npm packages; automatic graceful fallback to in-memory on error.
// ============================================================================

export interface ParsedRedisConfig {
  host: string;
  port: number;
  useTls: boolean;
  username: string | null;
  password: string | null;
  db: number;
}

export function parseRedisUrl(rawUrl: string | undefined): ParsedRedisConfig | null {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
      return null;
    }
    const useTls = u.protocol === 'rediss:';
    const port = u.port ? Number(u.port) : 6379;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const dbMatch = u.pathname.match(/^\/(\d+)$/);
    const db = dbMatch ? Number(dbMatch[1]) : 0;
    return {
      host: u.hostname,
      port,
      useTls,
      username: u.username ? decodeURIComponent(u.username) : null,
      password: u.password ? decodeURIComponent(u.password) : null,
      db: Number.isInteger(db) && db >= 0 ? db : 0,
    };
  } catch {
    return null;
  }
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const bufLen = Buffer.byteLength(arg, 'utf8');
    parts.push(`$${bufLen}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

const MAX_RECV_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MB hard cap against OOM
const REDIS_COMMAND_TIMEOUT_MS = 1500;

interface ParsedRespValue {
  value: string | number | null;
  error?: string;
  bytesConsumed: number;
}

function tryParseResp(buf: Buffer): ParsedRespValue | null {
  if (buf.length < 3) return null;
  const prefix = String.fromCharCode(buf[0]);
  const crlfIdx = buf.indexOf('\r\n');
  if (crlfIdx === -1) return null;

  if (prefix === '+') {
    const line = buf.subarray(1, crlfIdx).toString('utf8');
    return { value: line, bytesConsumed: crlfIdx + 2 };
  }

  if (prefix === '-') {
    // Valid RESP error frame: consume exact bytes so stream framing stays synchronized
    const line = buf.subarray(1, crlfIdx).toString('utf8');
    return { value: null, error: line, bytesConsumed: crlfIdx + 2 };
  }

  if (prefix === ':') {
    const rawNum = buf.subarray(1, crlfIdx).toString('utf8');
    const num = Number(rawNum);
    if (!Number.isFinite(num)) {
      throw new Error(`Malformed Redis integer frame: ${rawNum}`);
    }
    return { value: num, bytesConsumed: crlfIdx + 2 };
  }

  if (prefix === '$') {
    const len = Number(buf.subarray(1, crlfIdx).toString('utf8'));
    if (!Number.isInteger(len) || len < -1) {
      throw new Error('Malformed Redis bulk string length');
    }
    if (len === -1) {
      return { value: null, bytesConsumed: crlfIdx + 2 };
    }
    if (len > MAX_RECV_BUFFER_BYTES) {
      throw new Error('Redis bulk string exceeds 4 MB safety limit');
    }
    const endIdx = crlfIdx + 2 + len + 2;
    if (buf.length < endIdx) return null;
    if (buf[endIdx - 2] !== 13 || buf[endIdx - 1] !== 10) {
      throw new Error('Malformed Redis bulk string terminator');
    }
    const val = buf.subarray(crlfIdx + 2, crlfIdx + 2 + len).toString('utf8');
    return { value: val, bytesConsumed: endIdx };
  }

  // Unknown/unsupported RESP prefix -> protocol desync, force socket reset
  throw new Error(`Unsupported or desynced RESP frame prefix: ${prefix}`);
}

export class LightweightRedisClient {
  private readonly config: ParsedRedisConfig;
  private readonly commandTimeoutMs: number;
  private socket: net.Socket | tls.TLSSocket | null = null;
  private connecting: Promise<void> | null = null;
  private recvBuffer = Buffer.alloc(0);
  private pendingQueue: Array<{
    resolve: (v: string | number | null) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private circuitOpenUntil = 0;

  constructor(
    config: ParsedRedisConfig,
    options?: { commandTimeoutMs?: number }
  ) {
    this.config = config;
    this.commandTimeoutMs =
      options?.commandTimeoutMs && options.commandTimeoutMs > 0
        ? options.commandTimeoutMs
        : REDIS_COMMAND_TIMEOUT_MS;
  }

  public close(): void {
    this.resetSocket(new Error('Redis client closed'));
  }

  private resetSocket(err?: Error) {
    if (this.socket) {
      const sockToDestroy = this.socket;
      this.socket = null;
      try {
        sockToDestroy.destroy();
      } catch {
        // ignore
      }
    }
    this.recvBuffer = Buffer.alloc(0);
    const queued = this.pendingQueue.splice(0, this.pendingQueue.length);
    for (const item of queued) {
      clearTimeout(item.timer);
      item.reject(err ?? new Error('Redis connection closed'));
    }
  }

  private async ensureConnected(): Promise<void> {
    if (Date.now() < this.circuitOpenUntil) {
      throw new Error('Redis circuit breaker open');
    }
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const onFail = (err: Error) => {
        if (!settled) {
          settled = true;
          this.circuitOpenUntil = Date.now() + 15_000;
          this.resetSocket(err);
          reject(err);
        }
      };

      const sock = this.config.useTls
        ? tls.connect({
            host: this.config.host,
            port: this.config.port,
            servername: this.config.host,
            timeout: 2500,
          })
        : net.connect({
            host: this.config.host,
            port: this.config.port,
            timeout: 2500,
          });

      sock.setKeepAlive(true, 15_000);

      const connectTimer = setTimeout(() => {
        onFail(new Error('Redis connect timeout'));
      }, 2500);
      if (typeof connectTimer.unref === 'function') connectTimer.unref();

      sock.on('data', (chunk: Buffer) => {
        if (this.socket !== sock) return;

        // BUG-02b: Hard 4 MB upper limit on recvBuffer to prevent memory exhaustion
        if (this.recvBuffer.length + chunk.length > MAX_RECV_BUFFER_BYTES) {
          this.resetSocket(
            new Error('Redis receive buffer limit (4 MB) exceeded')
          );
          return;
        }

        this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
        while (this.pendingQueue.length > 0) {
          try {
            const parsed = tryParseResp(this.recvBuffer);
            if (!parsed) break;
            this.recvBuffer = this.recvBuffer.subarray(parsed.bytesConsumed);
            const next = this.pendingQueue.shift()!;
            clearTimeout(next.timer);
            if (parsed.error !== undefined) {
              next.reject(new Error(`Redis error: ${parsed.error}`));
            } else {
              next.resolve(parsed.value);
            }
          } catch (parseErr: any) {
            // Protocol framing error -> hard reset socket & reject all pending callers
            this.resetSocket(
              parseErr instanceof Error ? parseErr : new Error(String(parseErr))
            );
            break;
          }
        }
      });

      sock.on('error', (err) => {
        clearTimeout(connectTimer);
        if (!settled) {
          onFail(err instanceof Error ? err : new Error(String(err)));
        } else if (this.socket === sock) {
          this.resetSocket(err instanceof Error ? err : new Error(String(err)));
        }
      });

      sock.on('close', () => {
        clearTimeout(connectTimer);
        if (this.socket === sock) {
          this.resetSocket(new Error('Redis socket closed'));
        }
      });

      const onReady = async () => {
        clearTimeout(connectTimer);
        this.socket = sock;
        try {
          if (this.config.password) {
            if (this.config.username) {
              await this.sendRaw(['AUTH', this.config.username, this.config.password]);
            } else {
              await this.sendRaw(['AUTH', this.config.password]);
            }
          }
          if (this.config.db > 0) {
            await this.sendRaw(['SELECT', String(this.config.db)]);
          }
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (authErr: any) {
          onFail(authErr instanceof Error ? authErr : new Error(String(authErr)));
        }
      };

      sock.once(this.config.useTls ? 'secureConnect' : 'connect', onReady);
    }).finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  private sendRaw(args: string[]): Promise<string | number | null> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Redis socket not connected'));
      }

      // BUG-02a: On command timeout, NEVER splice a single entry out of pendingQueue
      // while leaving the TCP socket open (which would shift late responses onto subsequent
      // callers / cross-tenant cache mixup). Instead, hard-reset the socket, clear recvBuffer,
      // and deterministically reject all pending promises so the next call opens a clean socket.
      const timer = setTimeout(() => {
        this.resetSocket(new Error('Redis command timeout'));
      }, this.commandTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingQueue.push({ resolve, reject, timer });
      try {
        this.socket.write(encodeRespCommand(args));
      } catch (writeErr: any) {
        this.resetSocket(
          writeErr instanceof Error ? writeErr : new Error(String(writeErr))
        );
      }
    });
  }

  async command(args: string[]): Promise<string | number | null> {
    await this.ensureConnected();
    return this.sendRaw(args);
  }
}

let cachedRedisClient: LightweightRedisClient | null | undefined;

function getRedisClient(): LightweightRedisClient | null {
  if (cachedRedisClient !== undefined) return cachedRedisClient;
  const parsed = parseRedisUrl(process.env.REDIS_URL);
  cachedRedisClient = parsed ? new LightweightRedisClient(parsed) : null;
  return cachedRedisClient;
}

export function isRedisConfigured(): boolean {
  return parseRedisUrl(process.env.REDIS_URL) !== null;
}

export function getCacheBackendMode(): 'redis' | 'memory' {
  return isRedisConfigured() ? 'redis' : 'memory';
}

// ============================================================================
// REDIS-BACKED RATE LIMITING HELPER (Automatic fallback to in-memory)
// ============================================================================

export async function incrementRedisRateLimit(
  key: string,
  windowMs: number
): Promise<{ count: number; ttlMs: number } | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const windowBucket = Math.floor(Date.now() / windowMs);
    const redisKey = `fc:rl:${key}:${windowBucket}`;
    const countRaw = await client.command(['INCR', redisKey]);
    const count = Number(countRaw ?? 1);
    if (count === 1) {
      await client.command(['PEXPIRE', redisKey, String(windowMs + 2000)]);
    }
    const elapsed = Date.now() % windowMs;
    const ttlMs = Math.max(1000, windowMs - elapsed);
    return { count, ttlMs };
  } catch {
    return null;
  }
}

// ============================================================================
// PUBLIC STOREFRONT & HOST-ROUTING CACHE LAYER
// ============================================================================

export interface CachedHostRoute {
  siteId: number;
  slug: string;
  domain: string;
  source: 'domain_routes' | 'sites';
}

export interface CachedPublicSiteResponse {
  siteId: number;
  slug: string;
  etag: string;
  bodyJson: string;
  cachedAt: string;
}

const HOST_ROUTE_TTL_MS = 120_000; // 2 min
const PUBLIC_SITE_TTL_MS = 180_000; // 3 min

const hostRouteMemoryCache = new TtlLruCache<CachedHostRoute | 'MISS'>(4000);
const publicSiteMemoryCache = new TtlLruCache<CachedPublicSiteResponse>(2000);

export function computePayloadEtag(payload: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(payload, 'utf8')
    .digest('base64url')
    .slice(0, 24);
  return `W/"${hash}"`;
}

export function isRequestAuthenticated(req: express.Request): boolean {
  if (req.headers.authorization && String(req.headers.authorization).trim()) {
    return true;
  }
  if (req.headers.cookie && /(?:^|;\s*)(?:__session|session|token)=/i.test(req.headers.cookie)) {
    return true;
  }
  return false;
}

export function applyPublicCdnHeaders(
  res: express.Response,
  etag?: string
): void {
  res.setHeader(
    'Cache-Control',
    'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
  );
  res.setHeader(
    'Vary',
    'Host, X-Forwarded-Host, Accept-Encoding, Authorization, Cookie'
  );
  if (etag) {
    res.setHeader('ETag', etag);
  }
}

export function applyPrivateNoStoreHeaders(res: express.Response): void {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Authorization');
}

export function matchesIfNoneMatch(
  req: express.Request,
  etag: string
): boolean {
  const raw = req.headers['if-none-match'];
  if (!raw) return false;
  const list = String(raw)
    .split(',')
    .map((s) => s.trim());
  const normalizedTarget = etag.replace(/^W\//, '');
  return list.some(
    (candidate) =>
      candidate === '*' ||
      candidate === etag ||
      candidate.replace(/^W\//, '') === normalizedTarget
  );
}

async function getRedisGlobalVersion(): Promise<string> {
  const client = getRedisClient();
  if (!client) return '0';
  try {
    const val = await client.command(['GET', 'fc:pub:ver']);
    return val ? String(val) : '0';
  } catch {
    return '0';
  }
}

export async function getCachedHostRoute(
  host: string
): Promise<CachedHostRoute | 'MISS' | null> {
  const normHost = host.trim().toLowerCase();
  if (!normHost) return null;

  const memVal = hostRouteMemoryCache.get(normHost);
  if (memVal !== null) return memVal;

  const client = getRedisClient();
  if (!client) return null;
  try {
    const ver = await getRedisGlobalVersion();
    const raw = await client.command(['GET', `fc:host:${ver}:${normHost}`]);
    if (typeof raw !== 'string') return null;
    if (raw === '__MISS__') {
      hostRouteMemoryCache.set(normHost, 'MISS', 30_000);
      return 'MISS';
    }
    const parsed = JSON.parse(raw) as CachedHostRoute;
    hostRouteMemoryCache.set(normHost, parsed, HOST_ROUTE_TTL_MS, parsed.siteId);
    return parsed;
  } catch {
    return null;
  }
}

export async function setCachedHostRoute(
  host: string,
  route: CachedHostRoute | 'MISS'
): Promise<void> {
  const normHost = host.trim().toLowerCase();
  if (!normHost) return;
  const ttlMs = route === 'MISS' ? 30_000 : HOST_ROUTE_TTL_MS;
  hostRouteMemoryCache.set(
    normHost,
    route,
    ttlMs,
    route === 'MISS' ? undefined : route.siteId
  );

  const client = getRedisClient();
  if (!client) return;
  try {
    const ver = await getRedisGlobalVersion();
    const serialized = route === 'MISS' ? '__MISS__' : JSON.stringify(route);
    await client.command([
      'SET',
      `fc:host:${ver}:${normHost}`,
      serialized,
      'EX',
      String(Math.ceil(ttlMs / 1000)),
    ]);
  } catch {
    // Graceful fallback to in-memory
  }
}

export async function getCachedPublicSite(
  slug: string
): Promise<CachedPublicSiteResponse | null> {
  const normSlug = slug.trim().toLowerCase();
  if (!normSlug) return null;

  const memVal = publicSiteMemoryCache.get(normSlug);
  if (memVal) return memVal;

  const client = getRedisClient();
  if (!client) return null;
  try {
    const ver = await getRedisGlobalVersion();
    const raw = await client.command(['GET', `fc:site:${ver}:${normSlug}`]);
    if (typeof raw !== 'string') return null;
    const parsed = JSON.parse(raw) as CachedPublicSiteResponse;
    publicSiteMemoryCache.set(normSlug, parsed, PUBLIC_SITE_TTL_MS, parsed.siteId);
    return parsed;
  } catch {
    return null;
  }
}

export async function setCachedPublicSite(
  slug: string,
  entry: CachedPublicSiteResponse
): Promise<void> {
  const normSlug = slug.trim().toLowerCase();
  if (!normSlug) return;
  publicSiteMemoryCache.set(normSlug, entry, PUBLIC_SITE_TTL_MS, entry.siteId);

  const client = getRedisClient();
  if (!client) return;
  try {
    const ver = await getRedisGlobalVersion();
    await client.command([
      'SET',
      `fc:site:${ver}:${normSlug}`,
      JSON.stringify(entry),
      'EX',
      String(Math.ceil(PUBLIC_SITE_TTL_MS / 1000)),
    ]);
  } catch {
    // Graceful fallback to in-memory
  }
}

export async function invalidatePublicSiteCache(params: {
  siteId?: number;
  slug?: string | null;
  domain?: string | null;
  extraDomains?: string[];
}): Promise<void> {
  if (params.siteId && Number.isInteger(params.siteId)) {
    hostRouteMemoryCache.deleteBySiteId(params.siteId);
    publicSiteMemoryCache.deleteBySiteId(params.siteId);
  }
  if (params.slug) {
    publicSiteMemoryCache.delete(params.slug.trim().toLowerCase());
  }
  if (params.domain) {
    hostRouteMemoryCache.delete(params.domain.trim().toLowerCase());
  }
  if (Array.isArray(params.extraDomains)) {
    for (const d of params.extraDomains) {
      if (d) hostRouteMemoryCache.delete(d.trim().toLowerCase());
    }
  }
  // Clear negative host-route cache misses on domain/site mutations
  if (params.domain || (params.extraDomains && params.extraDomains.length > 0)) {
    hostRouteMemoryCache.clear();
  }

  const client = getRedisClient();
  if (!client) return;
  try {
    // Atomic version bump invalidates all Redis nodes immediately without slow KEYS scans
    await client.command(['INCR', 'fc:pub:ver']);
  } catch {
    // ignore
  }
}

export function getPublicCacheStats() {
  return {
    backend: getCacheBackendMode(),
    hostRouteEntries: hostRouteMemoryCache.size(),
    publicSiteEntries: publicSiteMemoryCache.size(),
  };
}
