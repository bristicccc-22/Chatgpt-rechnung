import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type express from 'express';
import { incrementRedisRateLimit } from './cacheStore.ts';

const UNSAFE_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_FIELD_PATTERN = /^[a-zA-Z0-9_]{1,80}$/;

const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'passwort',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'encrypted_api_key',
  'encryptedapikey',
  'authorization',
  'cookie',
  'session',
  'private_key',
  'privatekey',
  'client_secret',
  'credit_card',
  'card_number',
  'cvv',
  'iban',
  'access_key',
  'accesskey',
  'service_role',
  'servicerole',
  's3_secret',
  'supabase_service',
];

export function sanitizeFieldIdentifier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_FIELD_KEYS.has(trimmed)) return null;
  return SAFE_FIELD_PATTERN.test(trimmed) ? trimmed : null;
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6ToGroups(ip: string): number[] | null {
  const lower = ip.trim().toLowerCase().split('%')[0];
  // Handle embedded dotted IPv4 at end (e.g. ::ffff:127.0.0.1)
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right =
    halves.length === 2 && halves[1]
      ? halves[1].split(':').filter(Boolean)
      : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const allHex = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...right,
  ];
  if (allHex.length !== 8) return null;

  const groups: number[] = [];
  for (const h of allHex) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    groups.push(parseInt(h, 16));
  }
  return groups;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase().split('%')[0];
  const v = net.isIP(trimmed);
  if (v === 4) {
    return isPrivateOrReservedIpv4(trimmed);
  }
  if (v === 6) {
    const groups = expandIpv6ToGroups(trimmed);
    if (!groups) return true;

    const allZeroExceptLast =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;

    // :: (unspecified) and ::1 (loopback)
    if (allZeroExceptLast && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96 (covers both dotted ::ffff:127.0.0.1 and hex ::ffff:7f00:1 / ::ffff:a9fe:a9fe)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const mappedIpv4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return isPrivateOrReservedIpv4(mappedIpv4);
    }

    // IPv4-compatible IPv6 ::/96 (deprecated)
    if (allZeroExceptLast) {
      return true;
    }

    // NAT64 well-known prefix 64:ff9b::/96 -> check embedded IPv4
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      const embeddedIpv4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return isPrivateOrReservedIpv4(embeddedIpv4);
    }

    // Discard-only 100::/64
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
      return true;
    }

    // Documentation 2001:db8::/32
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
      return true;
    }

    // ULA fc00::/7
    if ((groups[0] & 0xfe00) === 0xfc00) {
      return true;
    }

    // Link-local fe80::/10
    if ((groups[0] & 0xffc0) === 0xfe80) {
      return true;
    }

    // Site-local fec0::/10 (deprecated)
    if ((groups[0] & 0xffc0) === 0xfec0) {
      return true;
    }

    // Multicast ff00::/8
    if ((groups[0] & 0xff00) === 0xff00) {
      return true;
    }

    return false;
  }
  return true;
}

export function normalizePublicHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let val = raw.trim().toLowerCase();
  if (!val) return null;
  if (val.startsWith('http://') || val.startsWith('https://')) {
    try {
      val = new URL(val).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    val = val.split('/')[0].split('?')[0].split('#')[0].split(':')[0];
  }
  val = val.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!val || val.length > 253) return null;
  if (net.isIP(val) !== 0) return null;
  if (
    val === 'localhost' ||
    val === 'metadata' ||
    val === 'metadata.google.internal' ||
    val.endsWith('.localhost') ||
    val.endsWith('.local') ||
    val.endsWith('.internal') ||
    val.endsWith('.arpa') ||
    val.endsWith('.lan') ||
    val.endsWith('.home') ||
    val.endsWith('.localdomain')
  ) {
    return null;
  }
  const hostnamePattern =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  return hostnamePattern.test(val) ? val : null;
}

export async function resolvePublicHostIps(hostname: string): Promise<{
  cnames: string[];
  ips: string[];
  hasPrivateIp: boolean;
  dnsErrorCode: string | null;
}> {
  let cnames: string[] = [];
  let ipv4: string[] = [];
  let ipv6: string[] = [];
  let dnsErrorCode: string | null = null;

  try {
    cnames = await dns.resolveCname(hostname);
  } catch (err: any) {
    if (err?.code && err.code !== 'ENODATA' && err.code !== 'ENOTFOUND') {
      dnsErrorCode = String(err.code);
    }
  }

  try {
    ipv4 = await dns.resolve4(hostname);
  } catch (err: any) {
    if (err?.code) {
      dnsErrorCode = dnsErrorCode ?? String(err.code);
    }
  }

  try {
    ipv6 = await dns.resolve6(hostname);
  } catch (err: any) {
    if (err?.code && ipv4.length === 0) {
      dnsErrorCode = dnsErrorCode ?? String(err.code);
    }
  }

  const ips = Array.from(new Set([...ipv4, ...ipv6]));
  const hasPrivateIp = ips.some((ip) => isPrivateOrReservedIp(ip));
  return { cnames, ips, hasPrivateIp, dnsErrorCode };
}

export async function validatePublicHttpsUrl(
  rawUrl: string,
  options?: { resolveDns?: boolean }
): Promise<{ url: URL; hostname: string; pinnedIp?: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new Error('Ungültige oder zu lange URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Ungültige URL-Syntax.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Nur öffentliche https://-URLs sind erlaubt.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs dürfen keine eingebetteten Zugangsdaten enthalten.');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('Nur Standard-HTTPS-Port 443 ist erlaubt.');
  }
  const hostname = normalizePublicHostname(parsed.hostname);
  if (!hostname) {
    throw new Error(
      'Interne, lokale oder IP-basierte Hosts sind aus Sicherheitsgründen blockiert.'
    );
  }

  if (options?.resolveDns) {
    const resolved = await resolvePublicHostIps(hostname);
    if (resolved.hasPrivateIp) {
      throw new Error(
        'Ziel-Domain löst auf eine blockierte interne/private IP-Adresse auf.'
      );
    }
    if (resolved.ips.length === 0) {
      throw new Error('Ziel-Domain konnte nicht per DNS aufgelöst werden.');
    }
    return { url: parsed, hostname, pinnedIp: resolved.ips[0] };
  }

  return { url: parsed, hostname };
}

export async function assertSafeExternalUrl(
  rawUrl: string,
  options?: { resolveDns?: boolean }
): Promise<{ url: URL; hostname: string; pinnedIp?: string }> {
  return validatePublicHttpsUrl(rawUrl, {
    resolveDns: options?.resolveDns ?? true,
  });
}

/**
 * Validates an external Object-Storage service URL (S3_ENDPOINT, S3_PUBLIC_BASE_URL, SUPABASE_URL)
 * against SSRF. Blocks private/reserved IPs, cloud metadata (169.254.169.254), embedded credentials,
 * and non-HTTPS protocols. In non-production dev environments, explicit localhost/127.0.0.1 is allowed
 * for local emulators (e.g. MinIO/Supabase CLI).
 */
export async function validateStorageServiceUrl(
  rawUrl: string,
  label: string,
  options?: { resolveDns?: boolean; allowDevLocalhost?: boolean }
): Promise<{ url: URL; hostname: string; isLocalDev: boolean }> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new Error(`${label}: Ungültige oder zu lange URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}: Ungültige URL-Syntax.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label}: URL darf keine eingebetteten Zugangsdaten enthalten.`);
  }

  const hostLower = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const isProd = process.env.NODE_ENV === 'production';
  const allowLocal = !isProd && (options?.allowDevLocalhost ?? true);
  const isExplicitLocalhost =
    hostLower === 'localhost' || hostLower === '127.0.0.1';

  if (isExplicitLocalhost) {
    if (!allowLocal) {
      throw new Error(
        `${label}: Localhost-URLs sind in Produktion nicht erlaubt.`
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`${label}: Nur http:// oder https:// erlaubt.`);
    }
    return { url: parsed, hostname: hostLower, isLocalDev: true };
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`${label}: Nur öffentliche https://-URLs sind erlaubt.`);
  }

  if (net.isIP(hostLower) !== 0) {
    throw new Error(
      `${label}: Direkte IP-Adressen sind aus Sicherheitsgründen blockiert.`
    );
  }

  const hostname = normalizePublicHostname(hostLower);
  if (!hostname) {
    throw new Error(
      `${label}: Interne, lokale oder reservierte Hosts sind aus Sicherheitsgründen blockiert.`
    );
  }

  if (options?.resolveDns) {
    const resolved = await resolvePublicHostIps(hostname);
    if (resolved.hasPrivateIp) {
      throw new Error(
        `${label}: Ziel-Host löst auf eine blockierte interne/private IP-Adresse auf.`
      );
    }
    if (resolved.ips.length === 0) {
      throw new Error(`${label}: Ziel-Host konnte nicht per DNS aufgelöst werden.`);
    }
  }

  return { url: parsed, hostname, isLocalDev: false };
}

/**
 * Performs an HTTPS request pinned to a previously DNS-validated public IP address.
 * Eliminates DNS rebinding between DNS validation and TCP connect, and never follows redirects.
 */
export function pinnedHttpsRequest(params: {
  hostname: string;
  pinnedIp: string;
  path: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  rejectOnRedirect?: boolean;
  rejectOnOverflow?: boolean;
}): Promise<{
  statusCode: number;
  bodyText: string;
  bodyBuffer: Buffer;
  headers: Record<string, string>;
}> {
  const {
    hostname,
    pinnedIp,
    path,
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 5000,
    maxResponseBytes = 32_768,
    rejectOnRedirect = false,
    rejectOnOverflow = false,
  } = params;

  const ipFamily = net.isIP(pinnedIp);
  if (ipFamily !== 4 && ipFamily !== 6) {
    return Promise.reject(new Error('Ungültige Ziel-IP-Adresse.'));
  }
  if (isPrivateOrReservedIp(pinnedIp)) {
    return Promise.reject(
      new Error('Verbindung zu privater oder reservierter IP-Adresse blockiert.')
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val: {
      statusCode: number;
      bodyText: string;
      bodyBuffer: Buffer;
      headers: Record<string, string>;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(err);
    };

    const reqHeaders: Record<string, string> = {
      Host: hostname,
      ...headers,
    };
    if (body !== undefined) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
    }

    const req = https.request(
      {
        host: hostname,
        port: 443,
        path,
        method,
        servername: hostname,
        headers: reqHeaders,
        timeout: timeoutMs,
        lookup: (
          _h: string,
          opts:
            | number
            | { all?: boolean }
            | ((
                err: NodeJS.ErrnoException | null,
                address: string,
                family: number
              ) => void),
          cb?: (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number
          ) => void
        ) => {
          if (typeof opts === 'function') {
            opts(null, pinnedIp, ipFamily);
            return;
          }
          if (typeof cb === 'function') {
            if (typeof opts === 'object' && opts !== null && opts.all) {
              cb(null, [{ address: pinnedIp, family: ipFamily }]);
            } else {
              cb(null, pinnedIp, ipFamily);
            }
          }
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const flatHeaders: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(res.headers)) {
          if (typeof hv === 'string') flatHeaders[hk.toLowerCase()] = hv;
          else if (Array.isArray(hv)) flatHeaders[hk.toLowerCase()] = hv.join(', ');
        }

        if (rejectOnRedirect && statusCode >= 300 && statusCode < 400) {
          res.resume();
          req.destroy();
          finishReject(
            new Error(
              `HTTP-Weiterleitung (${statusCode}) wurde aus Sicherheitsgründen blockiert.`
            )
          );
          return;
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          if (received + chunk.length > maxResponseBytes) {
            if (rejectOnOverflow) {
              res.destroy();
              req.destroy();
              finishReject(
                new Error(
                  'Antwort des externen Endpunkts überschreitet das zulässige Größenlimit.'
                )
              );
              return;
            }
            const remaining = Math.max(0, maxResponseBytes - received);
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              received += remaining;
            }
            // SEC-18b: Immediately abort TCP stream once maxResponseBytes is reached
            res.destroy();
            req.destroy();
            const combined = Buffer.concat(chunks, received);
            finishResolve({
              statusCode,
              bodyText: combined.toString('utf8'),
              bodyBuffer: combined,
              headers: flatHeaders,
            });
            return;
          }
          chunks.push(chunk);
          received += chunk.length;
        });
        res.on('error', (err) => {
          finishReject(err);
        });
        res.on('end', () => {
          const combined = Buffer.concat(chunks, received);
          finishResolve({
            statusCode,
            bodyText: combined.toString('utf8'),
            bodyBuffer: combined,
            headers: flatHeaders,
          });
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error('Zeitüberschreitung bei externer HTTPS-Anfrage.'));
    }, timeoutMs);
    if (typeof hardTimer.unref === 'function') {
      hardTimer.unref();
    }

    req.on('timeout', () => {
      req.destroy(new Error('Zeitüberschreitung bei externer HTTPS-Anfrage.'));
    });
    req.on('error', (err) => {
      finishReject(err);
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

export function redactSecretPatterns(input: string): string {
  let out = input
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/sk-(?:proj-|ant-|or-v1-|or-)?[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g, '[REDACTED_STRIPE_KEY]')
    .replace(/whsec_[0-9A-Za-z_-]{16,}/g, '[REDACTED_WEBHOOK_SECRET]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_STORAGE_KEY]')
    .replace(/eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g, '[REDACTED_JWT]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(?:DE|AT|CH|FR|NL|BE|LU|IT|ES|PT|IE|GB|PL|CZ|SK|HU|SE|DK|NO|FI|GR|RO|BG|HR|SI|EE|LV|LT|MT|CY|LI)[0-9]{2}(?:[\s-]?[0-9A-Z]{4}){2,7}(?:[\s-]?[0-9A-Z]{1,4})?\b/g,
      '[REDACTED_IBAN]'
    )
    .replace(/(iban["']?\s*[:=]\s*["']?)[A-Z]{2}\d{2}[A-Z0-9\s-]{10,34}/gi, '$1[REDACTED_IBAN]')
    .replace(/(x-api-key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(apikey["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(ai_?keys_?encryption_?secret["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(s3_?secret_?access_?key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(supabase_?service_?role_?key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(cloudflare_?api_?token["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]')
    .replace(/(rediss?:\/\/[^:\s/]*:)[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/(encrypted_?api_?key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]');

  const runtimeSecrets = [
    process.env.AI_KEYS_ENCRYPTION_SECRET,
    process.env.GEMINI_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.ANTHROPIC_API_KEY,
    process.env.OPENROUTER_API_KEY,
    process.env.S3_SECRET_ACCESS_KEY,
    process.env.S3_ACCESS_KEY_ID,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    process.env.STRIPE_SECRET_KEY,
    process.env.STRIPE_WEBHOOK_SECRET,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.REDIS_URL,
  ];
  for (const secret of runtimeSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 8 && out.includes(trimmed)) {
      out = out.split(trimmed).join('[REDACTED_SECRET]');
    }
  }

  return out;
}

/**
 * Validates that a Stripe checkout success_url / cancel_url strictly targets the allowed app origin
 * (prevents open redirects and javascript:/data: XSS).
 */
export function validateSafeCheckoutReturnUrl(
  rawUrl: unknown,
  allowedOrigin: string
): string {
  let allowed: URL;
  try {
    allowed = new URL(allowedOrigin);
  } catch {
    throw new Error('Ungültige Basis-Origin für Checkout-Rücksprung-URL.');
  }

  const isProd = process.env.NODE_ENV === 'production';
  const allowedIsHttps = allowed.protocol === 'https:';
  const allowedIsLocal =
    !isProd &&
    allowed.protocol === 'http:' &&
    (allowed.hostname === 'localhost' || allowed.hostname === '127.0.0.1');
  if (!allowedIsHttps && !allowedIsLocal) {
    throw new Error('Checkout-Rücksprung-URL erfordert HTTPS.');
  }

  if (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === '') {
    return allowed.origin;
  }

  const trimmed = String(rawUrl).trim();
  if (trimmed.length > 500) {
    throw new Error('Checkout-Rücksprung-URL ist zu lang.');
  }

  let parsed: URL;
  try {
    // Allow relative paths like "/?stripe_checkout=success" resolved against allowedOrigin
    parsed = trimmed.startsWith('/')
      ? new URL(trimmed, allowed.origin)
      : new URL(trimmed);
  } catch {
    throw new Error('Ungültige Checkout-Rücksprung-URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Checkout-Rücksprung-URL darf keine Zugangsdaten enthalten.');
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocal =
    !isProd &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocal) {
    throw new Error('Checkout-Rücksprung-URL muss https:// verwenden.');
  }

  if (parsed.origin !== allowed.origin) {
    throw new Error(
      'Checkout-Rücksprung-URL muss dieselbe Origin wie die Anwendung verwenden.'
    );
  }

  return parsed.toString();
}

function isSensitiveKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_FRAGMENTS.some((frag) => lower.includes(frag));
}

export function redactSensitiveObject(val: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return redactSecretPatterns(val);
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((item) => redactSensitiveObject(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (UNSAFE_FIELD_KEYS.has(k)) continue;
      if (isSensitiveKeyName(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveObject(v, depth + 1);
      }
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

interface RateLimitRequest extends express.Request {
  dbUserId?: number;
  user?: { uid?: string };
}

const MAX_RATE_LIMIT_KEYS = 10_000;

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  keyPrefix: string;
  message?: string;
}): express.RequestHandler {
  const hits = new Map<string, number[]>();
  const { windowMs, max, keyPrefix } = options;
  const message =
    options.message ??
    'Zu viele Anfragen in kurzer Zeit. Bitte warte einen Moment und versuche es erneut.';

  const evictStaleAndOverflow = (cutoff: number) => {
    for (const [k, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hits.delete(k);
      } else {
        hits.set(k, fresh);
      }
    }
    // Hard cap against memory exhaustion (evict oldest inserted keys)
    while (hits.size >= MAX_RATE_LIMIT_KEYS) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey === undefined) break;
      hits.delete(oldestKey);
    }
  };

  const timer = setInterval(() => {
    evictStaleAndOverflow(Date.now() - windowMs);
  }, Math.max(30_000, windowMs));
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return (req, res, next) => {
    const typedReq = req as RateLimitRequest;
    const now = Date.now();
    const cutoff = now - windowMs;
    // SEC-12b: Strictly use Express req.ip (backed by app.set('trust proxy', 1)), never raw x-forwarded-for
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const userPart =
      typeof typedReq.dbUserId === 'number' && typedReq.dbUserId > 0
        ? `u:${typedReq.dbUserId}`
        : typedReq.user?.uid
          ? `uid:${typedReq.user.uid}`
          : ip;
    const key = `${keyPrefix}:${userPart}:${ip}`;

    const applyInMemoryLimit = () => {
      const recent = (hits.get(key) ?? []).filter((t) => t > cutoff);
      if (recent.length >= max) {
        const retrySec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        return res.status(429).json({ error: message });
      }
      if (!hits.has(key) && hits.size >= MAX_RATE_LIMIT_KEYS) {
        evictStaleAndOverflow(cutoff);
      }
      recent.push(now);
      // Refresh LRU insertion order
      hits.delete(key);
      hits.set(key, recent);
      return next();
    };

    if (!process.env.REDIS_URL?.trim()) {
      return applyInMemoryLimit();
    }

    incrementRedisRateLimit(key, windowMs)
      .then((redisRes) => {
        if (!redisRes) {
          applyInMemoryLimit();
          return;
        }
        if (redisRes.count > max) {
          const retrySec = Math.max(1, Math.ceil(redisRes.ttlMs / 1000));
          res.setHeader('Retry-After', String(retrySec));
          res.status(429).json({ error: message });
          return;
        }
        next();
      })
      .catch(() => {
        applyInMemoryLimit();
      });
  };
}
