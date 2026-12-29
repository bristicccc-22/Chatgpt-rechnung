import crypto from 'node:crypto';
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPool } from '../db/index.ts';
import {
  redactSecretPatterns,
  validateStorageServiceUrl,
} from './security.ts';

export type ObjectStorageProvider = 'postgres' | 's3' | 'supabase';
export type ObjectStorageConfiguredMode = 'auto' | ObjectStorageProvider;

export interface ObjectStorageStatus {
  provider: ObjectStorageProvider;
  label: string;
  configuredMode: ObjectStorageConfiguredMode;
  bucket: string | null;
  region: string | null;
  hasCustomEndpoint: boolean;
  hasPublicBaseUrl: boolean;
  fallbackReason: string | null;
}

export interface StoredImagePayload {
  provider: ObjectStorageProvider;
  storageKey: string | null;
  externalUrl: string | null;
  dataBase64: string;
}

const MIME_EXTENSION_MAP: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const SAFE_BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{1,62}$/i;
const SAFE_STORAGE_KEY_PATTERN = /^sites\/\d+\/[0-9a-f-]{36}\.(png|jpg|webp|gif)$/i;

export class StorageAdapterError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(redactSecretPatterns(message));
    this.name = 'StorageAdapterError';
    this.statusCode = statusCode;
  }
}

/**
 * Idempotent DDL bootstrap for site_assets Object-Storage metadata columns.
 * Runs with await in startServer() before app.listen() and as self-healing fallback.
 */
export async function ensureSiteAssetsStorageColumns(): Promise<void> {
  const pool = createPool();
  try {
    await pool.query(`
      SELECT "id", "storage_provider", "storage_key", "external_url"
      FROM "site_assets"
      LIMIT 0
    `);
    return;
  } catch {
    // Columns or table missing; apply idempotent ALTER statements below
  }

  const statements = [
    `ALTER TABLE "site_assets" ADD COLUMN IF NOT EXISTS "storage_provider" TEXT NOT NULL DEFAULT 'postgres';`,
    `ALTER TABLE "site_assets" ADD COLUMN IF NOT EXISTS "storage_key" TEXT;`,
    `ALTER TABLE "site_assets" ADD COLUMN IF NOT EXISTS "external_url" TEXT;`,
  ];

  for (const stmt of statements) {
    try {
      await pool.query(stmt);
    } catch (err: any) {
      console.warn(
        'Migration check warning (site_assets storage columns):',
        redactSecretPatterns(err?.message || String(err))
      );
    }
  }
}

function getConfiguredMode(): ObjectStorageConfiguredMode {
  const raw = String(process.env.OBJECT_STORAGE_PROVIDER ?? 'auto')
    .trim()
    .toLowerCase();
  if (raw === 's3' || raw === 'supabase' || raw === 'postgres' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

function readS3Env() {
  const bucket = String(process.env.S3_BUCKET ?? '').trim();
  const accessKeyId = String(process.env.S3_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = String(process.env.S3_SECRET_ACCESS_KEY ?? '').trim();
  const endpoint = String(process.env.S3_ENDPOINT ?? '').trim();
  const region =
    String(process.env.S3_REGION ?? '').trim() ||
    (endpoint ? 'auto' : 'eu-central-1');
  const publicBaseUrl = String(process.env.S3_PUBLIC_BASE_URL ?? '').trim();
  const forcePathStyleRaw = String(process.env.S3_FORCE_PATH_STYLE ?? '')
    .trim()
    .toLowerCase();
  const forcePathStyle =
    forcePathStyleRaw === 'true'
      ? true
      : forcePathStyleRaw === 'false'
        ? false
        : Boolean(endpoint);

  const isConfigured = Boolean(bucket && accessKeyId && secretAccessKey);
  return {
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region,
    publicBaseUrl,
    forcePathStyle,
    isConfigured,
  };
}

function readSupabaseEnv() {
  const url = String(process.env.SUPABASE_URL ?? '').trim();
  const serviceRoleKey = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  ).trim();
  const bucket = String(process.env.SUPABASE_STORAGE_BUCKET ?? '').trim();
  const isConfigured = Boolean(url && serviceRoleKey && bucket);
  return { url, serviceRoleKey, bucket, isConfigured };
}

function providerLabel(provider: ObjectStorageProvider): string {
  switch (provider) {
    case 's3':
      return 'S3 / R2';
    case 'supabase':
      return 'Supabase Storage';
    default:
      return 'PostgreSQL-Fallback';
  }
}

/**
 * Generates a collision-free, path-traversal-proof object key.
 * Never incorporates untrusted original filenames.
 */
export function generateSafeAssetStorageKey(
  siteId: number,
  mimeType: string
): string {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new StorageAdapterError('Ungültige Site-ID für Storage-Key.', 400);
  }
  const ext = MIME_EXTENSION_MAP[mimeType.trim().toLowerCase()];
  if (!ext) {
    throw new StorageAdapterError(
      'Nicht unterstütztes Bildformat für Object-Storage.',
      400
    );
  }
  return `sites/${siteId}/${crypto.randomUUID()}.${ext}`;
}

/**
 * Returns non-secret read-only status metadata of the active storage backend.
 * Safe to expose strictly to Site-Owner / super_admin in Settings.
 */
export async function getObjectStorageStatus(): Promise<ObjectStorageStatus> {
  const configuredMode = getConfiguredMode();
  const s3 = readS3Env();
  const supa = readSupabaseEnv();

  if (configuredMode === 'postgres') {
    return {
      provider: 'postgres',
      label: providerLabel('postgres'),
      configuredMode,
      bucket: null,
      region: null,
      hasCustomEndpoint: false,
      hasPublicBaseUrl: false,
      fallbackReason: null,
    };
  }

  const tryS3 =
    configuredMode === 's3' || (configuredMode === 'auto' && s3.isConfigured);

  if (tryS3) {
    if (!s3.isConfigured) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: false,
        hasPublicBaseUrl: false,
        fallbackReason:
          'OBJECT_STORAGE_PROVIDER=s3 gesetzt, aber S3_BUCKET/Credentials fehlen — Fallback auf PostgreSQL aktiv.',
      };
    }
    if (!SAFE_BUCKET_PATTERN.test(s3.bucket)) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: Boolean(s3.endpoint),
        hasPublicBaseUrl: Boolean(s3.publicBaseUrl),
        fallbackReason:
          'Ungültiger S3_BUCKET-Name — Fallback auf PostgreSQL aktiv.',
      };
    }
    try {
      if (s3.endpoint) {
        await validateStorageServiceUrl(s3.endpoint, 'S3_ENDPOINT', {
          resolveDns: false,
        });
      }
      if (s3.publicBaseUrl) {
        await validateStorageServiceUrl(
          s3.publicBaseUrl,
          'S3_PUBLIC_BASE_URL',
          { resolveDns: false }
        );
      }
      return {
        provider: 's3',
        label: providerLabel('s3'),
        configuredMode,
        bucket: s3.bucket,
        region: s3.region,
        hasCustomEndpoint: Boolean(s3.endpoint),
        hasPublicBaseUrl: Boolean(s3.publicBaseUrl),
        fallbackReason: null,
      };
    } catch (err: any) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: Boolean(s3.endpoint),
        hasPublicBaseUrl: Boolean(s3.publicBaseUrl),
        fallbackReason: redactSecretPatterns(
          err?.message || 'Ungültige S3-Konfiguration — Fallback auf PostgreSQL.'
        ),
      };
    }
  }

  const trySupabase =
    configuredMode === 'supabase' ||
    (configuredMode === 'auto' && supa.isConfigured);

  if (trySupabase) {
    if (!supa.isConfigured) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: false,
        hasPublicBaseUrl: false,
        fallbackReason:
          'OBJECT_STORAGE_PROVIDER=supabase gesetzt, aber SUPABASE_URL/Key/Bucket fehlen — Fallback auf PostgreSQL aktiv.',
      };
    }
    if (!SAFE_BUCKET_PATTERN.test(supa.bucket)) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: false,
        hasPublicBaseUrl: false,
        fallbackReason:
          'Ungültiger SUPABASE_STORAGE_BUCKET-Name — Fallback auf PostgreSQL aktiv.',
      };
    }
    try {
      await validateStorageServiceUrl(supa.url, 'SUPABASE_URL', {
        resolveDns: false,
      });
      return {
        provider: 'supabase',
        label: providerLabel('supabase'),
        configuredMode,
        bucket: supa.bucket,
        region: null,
        hasCustomEndpoint: false,
        hasPublicBaseUrl: false,
        fallbackReason: null,
      };
    } catch (err: any) {
      return {
        provider: 'postgres',
        label: providerLabel('postgres'),
        configuredMode,
        bucket: null,
        region: null,
        hasCustomEndpoint: false,
        hasPublicBaseUrl: false,
        fallbackReason: redactSecretPatterns(
          err?.message ||
            'Ungültige Supabase-URL — Fallback auf PostgreSQL aktiv.'
        ),
      };
    }
  }

  return {
    provider: 'postgres',
    label: providerLabel('postgres'),
    configuredMode,
    bucket: null,
    region: null,
    hasCustomEndpoint: false,
    hasPublicBaseUrl: false,
    fallbackReason: null,
  };
}

let cachedS3ClientKey = '';
let cachedS3Client: S3Client | null = null;

async function createValidatedS3Client(): Promise<{
  client: S3Client;
  bucket: string;
  publicBaseUrl: string;
}> {
  const s3 = readS3Env();
  if (!s3.isConfigured) {
    throw new StorageAdapterError(
      'S3-Speicher ist nicht vollständig konfiguriert.',
      503
    );
  }
  if (!SAFE_BUCKET_PATTERN.test(s3.bucket)) {
    throw new StorageAdapterError('Ungültiger S3-Bucket-Name.', 500);
  }

  let validatedEndpoint: string | undefined;
  if (s3.endpoint) {
    const checked = await validateStorageServiceUrl(s3.endpoint, 'S3_ENDPOINT', {
      resolveDns: true,
    });
    validatedEndpoint = checked.url.toString().replace(/\/+$/, '');
  }

  let validatedPublicBase = '';
  if (s3.publicBaseUrl) {
    const checkedPub = await validateStorageServiceUrl(
      s3.publicBaseUrl,
      'S3_PUBLIC_BASE_URL',
      { resolveDns: false }
    );
    validatedPublicBase = checkedPub.url.toString().replace(/\/+$/, '');
  }

  const credHash = crypto
    .createHash('sha256')
    .update(`${s3.accessKeyId}:${s3.secretAccessKey}`)
    .digest('hex')
    .slice(0, 16);
  const cacheKey = `${s3.region}|${validatedEndpoint ?? ''}|${s3.forcePathStyle}|${credHash}`;
  if (!cachedS3Client || cachedS3ClientKey !== cacheKey) {
    cachedS3Client = new S3Client({
      region: s3.region,
      endpoint: validatedEndpoint,
      forcePathStyle: s3.forcePathStyle,
      credentials: {
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      },
      maxAttempts: 2,
    });
    cachedS3ClientKey = cacheKey;
  }

  return {
    client: cachedS3Client,
    bucket: s3.bucket,
    publicBaseUrl: validatedPublicBase,
  };
}

function encodeStorageKeyPath(storageKey: string): string {
  return storageKey
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function uploadToS3(params: {
  storageKey: string;
  buffer: Buffer;
  mimeType: string;
  isPublic: boolean;
}): Promise<{ externalUrl: string | null }> {
  const { client, bucket, publicBaseUrl } = await createValidatedS3Client();
  const cacheControl = params.isPublic
    ? 'public, max-age=31536000, immutable'
    : 'private, max-age=86400';

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: params.storageKey,
        Body: params.buffer,
        ContentType: params.mimeType,
        ContentDisposition: 'inline',
        CacheControl: cacheControl,
      })
    );
  } catch (err: any) {
    throw new StorageAdapterError(
      `S3-Upload fehlgeschlagen: ${err?.message || 'Unbekannter Fehler'}`,
      502
    );
  }

  const externalUrl =
    params.isPublic && publicBaseUrl
      ? `${publicBaseUrl}/${params.storageKey}`
      : null;

  return { externalUrl };
}

async function uploadToSupabase(params: {
  storageKey: string;
  buffer: Buffer;
  mimeType: string;
  isPublic: boolean;
}): Promise<{ externalUrl: string | null }> {
  const supa = readSupabaseEnv();
  if (!supa.isConfigured) {
    throw new StorageAdapterError(
      'Supabase Storage ist nicht vollständig konfiguriert.',
      503
    );
  }
  if (!SAFE_BUCKET_PATTERN.test(supa.bucket)) {
    throw new StorageAdapterError(
      'Ungültiger Supabase-Storage-Bucket-Name.',
      500
    );
  }

  const validated = await validateStorageServiceUrl(supa.url, 'SUPABASE_URL', {
    resolveDns: true,
  });
  const baseOrigin = validated.url.origin;
  const encodedBucket = encodeURIComponent(supa.bucket);
  const encodedKey = encodeStorageKeyPath(params.storageKey);
  const uploadUrl = `${baseOrigin}/storage/v1/object/${encodedBucket}/${encodedKey}`;
  const cacheControl = params.isPublic ? '31536000' : '86400';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supa.serviceRoleKey}`,
        apikey: supa.serviceRoleKey,
        'Content-Type': params.mimeType,
        'x-upsert': 'false',
        'cache-control': cacheControl,
      },
      body: new Uint8Array(params.buffer),
      redirect: 'error',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new StorageAdapterError(
        `Supabase-Storage-Upload fehlgeschlagen (HTTP ${response.status}).`,
        502
      );
    }
  } catch (err: any) {
    if (err instanceof StorageAdapterError) throw err;
    throw new StorageAdapterError(
      `Supabase-Storage-Upload fehlgeschlagen: ${err?.message || 'Netzwerkfehler'}`,
      502
    );
  } finally {
    clearTimeout(timer);
  }

  return { externalUrl: null };
}

export const MAX_IMAGE_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_STORAGE_DOWNLOAD_BYTES = 5 * 1024 * 1024;

async function readAsyncIterableWithLimit(
  body: unknown,
  maxBytes: number
): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    if (body.length > maxBytes) {
      throw new StorageAdapterError(
        'Bild überschreitet das maximale Speicherlimit (5 MB).',
        413
      );
    }
    return body;
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) {
      throw new StorageAdapterError(
        'Bild überschreitet das maximale Speicherlimit (5 MB).',
        413
      );
    }
    return Buffer.from(body);
  }
  const chunks: Buffer[] = [];
  let total = 0;

  // Handle Web ReadableStream (has getReader)
  if (
    body &&
    typeof body === 'object' &&
    typeof (body as ReadableStream<Uint8Array>).getReader === 'function'
  ) {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          throw new StorageAdapterError(
            'Bild überschreitet das maximale Speicherlimit (5 MB).',
            413
          );
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore lock release error
      }
    }
  }

  // Handle Node.js Readable / AsyncIterable
  if (
    body &&
    typeof body === 'object' &&
    Symbol.asyncIterator in (body as object)
  ) {
    for await (const part of body as AsyncIterable<Uint8Array | Buffer | string>) {
      const chunk = Buffer.isBuffer(part)
        ? part
        : typeof part === 'string'
          ? Buffer.from(part)
          : Buffer.from(part);
      total += chunk.length;
      if (total > maxBytes) {
        if (typeof (body as { destroy?: () => void }).destroy === 'function') {
          try {
            (body as { destroy: () => void }).destroy();
          } catch {
            // ignore destroy error
          }
        }
        throw new StorageAdapterError(
          'Bild überschreitet das maximale Speicherlimit (5 MB).',
          413
        );
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  throw new StorageAdapterError('Nicht unterstützter Storage-Stream.', 502);
}

/**
 * Stores a pre-validated image buffer using the resolved Object-Storage provider
 * (S3/R2 -> Supabase Storage -> PostgreSQL fallback).
 */
export async function storeValidatedImage(params: {
  siteId: number;
  buffer: Buffer;
  mimeType: string;
  isPublic?: boolean;
}): Promise<StoredImagePayload> {
  const mime = String(params.mimeType ?? '').trim().toLowerCase();
  const buf = params.buffer;
  if (
    !Buffer.isBuffer(buf) ||
    buf.length === 0 ||
    buf.length > MAX_IMAGE_UPLOAD_BYTES
  ) {
    throw new StorageAdapterError(
      'Ungültige Bilddaten oder maximale Dateigröße (2 MB) überschritten.',
      400
    );
  }
  const isPng =
    mime === 'image/png' &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  const isJpeg =
    mime === 'image/jpeg' &&
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff;
  const isGif =
    mime === 'image/gif' &&
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a');
  const isWebp =
    mime === 'image/webp' &&
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!isPng && !isJpeg && !isGif && !isWebp) {
    throw new StorageAdapterError(
      'Nur echte Rasterbilder (PNG, JPEG, WEBP, GIF) sind erlaubt; SVG und andere Formate sind blockiert.',
      400
    );
  }

  const status = await getObjectStorageStatus();
  const isPublic = Boolean(params.isPublic);

  if (status.provider === 's3') {
    const storageKey = generateSafeAssetStorageKey(
      params.siteId,
      params.mimeType
    );
    const { externalUrl } = await uploadToS3({
      storageKey,
      buffer: params.buffer,
      mimeType: params.mimeType,
      isPublic,
    });
    return {
      provider: 's3',
      storageKey,
      externalUrl,
      dataBase64: '',
    };
  }

  if (status.provider === 'supabase') {
    const storageKey = generateSafeAssetStorageKey(
      params.siteId,
      params.mimeType
    );
    const { externalUrl } = await uploadToSupabase({
      storageKey,
      buffer: params.buffer,
      mimeType: params.mimeType,
      isPublic,
    });
    return {
      provider: 'supabase',
      storageKey,
      externalUrl,
      dataBase64: '',
    };
  }

  // PostgreSQL fallback (100% compatible with existing preview/dev setups)
  return {
    provider: 'postgres',
    storageKey: null,
    externalUrl: null,
    dataBase64: params.buffer.toString('base64'),
  };
}

/**
 * Loads image bytes for an asset record, supporting both legacy/fallback PostgreSQL
 * Base64 rows and external S3/Supabase Object-Storage records.
 */
export async function loadImageAssetBuffer(asset: {
  siteId: number;
  storageProvider?: string | null;
  storageKey?: string | null;
  dataBase64?: string | null;
}): Promise<Buffer> {
  const provider = String(asset.storageProvider || 'postgres')
    .trim()
    .toLowerCase();

  // Legacy & PostgreSQL fallback rows
  if (provider === 'postgres' || !asset.storageKey) {
    if (!asset.dataBase64) {
      throw new StorageAdapterError('Bilddaten nicht gefunden.', 404);
    }
    const decoded = Buffer.from(asset.dataBase64, 'base64');
    if (decoded.length > MAX_STORAGE_DOWNLOAD_BYTES) {
      throw new StorageAdapterError(
        'Bild überschreitet das maximale Speicherlimit (5 MB).',
        413
      );
    }
    return decoded;
  }

  // Enforce strict key confinement to the requested siteId
  const key = asset.storageKey.trim();
  if (
    !SAFE_STORAGE_KEY_PATTERN.test(key) ||
    !key.startsWith(`sites/${asset.siteId}/`)
  ) {
    throw new StorageAdapterError('Ungültiger Storage-Schlüssel.', 400);
  }

  if (provider === 's3') {
    const { client, bucket } = await createValidatedS3Client();
    try {
      const result = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
        })
      );
      if (!result.Body) {
        throw new StorageAdapterError('Objekt im S3-Storage leer.', 404);
      }
      if (
        typeof result.ContentLength === 'number' &&
        result.ContentLength > MAX_STORAGE_DOWNLOAD_BYTES
      ) {
        if (
          typeof (result.Body as unknown as { destroy?: () => void }).destroy ===
          'function'
        ) {
          try {
            (result.Body as unknown as { destroy: () => void }).destroy();
          } catch {
            // ignore destroy error
          }
        }
        throw new StorageAdapterError(
          'Bild überschreitet das maximale Speicherlimit (5 MB).',
          413
        );
      }
      return await readAsyncIterableWithLimit(
        result.Body,
        MAX_STORAGE_DOWNLOAD_BYTES
      );
    } catch (err: any) {
      if (err instanceof StorageAdapterError) throw err;
      const status =
        err?.$metadata?.httpStatusCode === 404 ? 404 : 502;
      throw new StorageAdapterError(
        status === 404
          ? 'Bild im S3-Storage nicht gefunden.'
          : `S3-Abruf fehlgeschlagen: ${err?.message || 'Unbekannter Fehler'}`,
        status
      );
    }
  }

  if (provider === 'supabase') {
    const supa = readSupabaseEnv();
    if (!supa.isConfigured || !SAFE_BUCKET_PATTERN.test(supa.bucket)) {
      throw new StorageAdapterError(
        'Supabase Storage ist nicht konfiguriert.',
        503
      );
    }
    const validated = await validateStorageServiceUrl(supa.url, 'SUPABASE_URL', {
      resolveDns: true,
    });
    const fetchUrl = `${validated.url.origin}/storage/v1/object/${encodeURIComponent(supa.bucket)}/${encodeStorageKeyPath(key)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(fetchUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${supa.serviceRoleKey}`,
          apikey: supa.serviceRoleKey,
        },
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status === 404) {
        throw new StorageAdapterError(
          'Bild im Supabase-Storage nicht gefunden.',
          404
        );
      }
      if (!response.ok) {
        throw new StorageAdapterError(
          `Supabase-Storage-Abruf fehlgeschlagen (HTTP ${response.status}).`,
          502
        );
      }
      const rawContentLen = response.headers.get('content-length');
      if (rawContentLen !== null) {
        const parsedLen = Number(rawContentLen);
        if (Number.isFinite(parsedLen) && parsedLen > MAX_STORAGE_DOWNLOAD_BYTES) {
          try {
            await response.body?.cancel();
          } catch {
            // ignore cancel error
          }
          throw new StorageAdapterError(
            'Bild überschreitet das maximale Speicherlimit (5 MB).',
            413
          );
        }
      }
      if (!response.body) {
        throw new StorageAdapterError('Bild im Supabase-Storage leer.', 404);
      }
      return await readAsyncIterableWithLimit(
        response.body,
        MAX_STORAGE_DOWNLOAD_BYTES
      );
    } catch (err: any) {
      if (err instanceof StorageAdapterError) throw err;
      throw new StorageAdapterError(
        `Supabase-Storage-Abruf fehlgeschlagen: ${err?.message || 'Netzwerkfehler'}`,
        502
      );
    } finally {
      clearTimeout(timer);
    }
  }

  throw new StorageAdapterError('Unbekannter Storage-Provider.', 500);
}
