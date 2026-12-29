import { normalizePublicHostname, redactSecretPatterns } from './security.ts';

export type CloudflareSslStatus = 'pending_validation' | 'active' | 'error';

export interface CloudflareDomainsStatus {
  configured: boolean;
  mode: 'cloudflare_saas' | 'manual_dns';
  label: string;
  zoneIdPreview: string | null;
  fallbackReason?: string;
}

export interface CloudflareHostnameSyncResult {
  configured: boolean;
  hostname: string;
  sslStatus: CloudflareSslStatus;
  cloudflareHostnameId: string | null;
  rawStatus: string | null;
  rawSslStatus: string | null;
  ownershipVerification: {
    type?: string;
    name?: string;
    value?: string;
  } | null;
  validationErrors: string[];
  message: string;
}

const CLOUDFLARE_ZONE_ID_REGEX = /^[a-fA-F0-9]{32}$/;
const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

function getCloudflareCredentials(): {
  token: string;
  zoneId: string;
} | null {
  const token = String(process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  const zoneId = String(process.env.CLOUDFLARE_ZONE_ID ?? '').trim();
  if (!token || !zoneId) return null;
  if (!CLOUDFLARE_ZONE_ID_REGEX.test(zoneId)) {
    return null;
  }
  return { token, zoneId };
}

export function isCloudflareSaasConfigured(): boolean {
  return getCloudflareCredentials() !== null;
}

export function getCloudflareDomainsStatus(): CloudflareDomainsStatus {
  const rawToken = String(process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  const rawZoneId = String(process.env.CLOUDFLARE_ZONE_ID ?? '').trim();

  if (!rawToken && !rawZoneId) {
    return {
      configured: false,
      mode: 'manual_dns',
      label: 'Manueller DNS-Modus',
      zoneIdPreview: null,
    };
  }

  if (!rawToken || !rawZoneId) {
    return {
      configured: false,
      mode: 'manual_dns',
      label: 'Manueller DNS-Modus',
      zoneIdPreview: null,
      fallbackReason:
        'CLOUDFLARE_API_TOKEN und CLOUDFLARE_ZONE_ID müssen beide gesetzt sein.',
    };
  }

  if (!CLOUDFLARE_ZONE_ID_REGEX.test(rawZoneId)) {
    return {
      configured: false,
      mode: 'manual_dns',
      label: 'Manueller DNS-Modus',
      zoneIdPreview: null,
      fallbackReason:
        'CLOUDFLARE_ZONE_ID hat ein ungültiges Format (erwartet: 32-stellige Hex-ID).',
    };
  }

  const preview = `${rawZoneId.slice(0, 4)}…${rawZoneId.slice(-4)}`;
  return {
    configured: true,
    mode: 'cloudflare_saas',
    label: 'Cloudflare for SaaS aktiv',
    zoneIdPreview: preview,
  };
}

function mapCloudflareToSslStatus(
  hostnameStatus: string | undefined,
  sslStatus: string | undefined
): CloudflareSslStatus {
  const hs = String(hostnameStatus ?? '').toLowerCase();
  const ss = String(sslStatus ?? '').toLowerCase();

  if (ss === 'active' && (hs === 'active' || !hs)) {
    return 'active';
  }
  if (
    ss === 'validation_timed_out' ||
    ss === 'deleted' ||
    ss === 'deactivated' ||
    ss === 'expired' ||
    hs === 'deleted' ||
    hs === 'moved' ||
    hs === 'blocked'
  ) {
    return 'error';
  }
  return 'pending_validation';
}

async function cloudflareFetchJson(params: {
  zoneId: string;
  token: string;
  pathSuffix: string;
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; data: any }> {
  // Strictly hardcoded Cloudflare API origin + validated 32-char hex zone ID (zero SSRF)
  if (!CLOUDFLARE_ZONE_ID_REGEX.test(params.zoneId)) {
    throw new Error('Ungültige Cloudflare Zone-ID.');
  }
  const url = `${CLOUDFLARE_API_BASE}/zones/${params.zoneId}/custom_hostnames${params.pathSuffix}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const response = await fetch(url, {
      method: params.method,
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: params.body ? JSON.stringify(params.body) : undefined,
      signal: controller.signal,
      redirect: 'error',
    });

    const text = await response.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: redactSecretPatterns(text.slice(0, 300)) };
    }
    return { ok: response.ok, status: response.status, data: parsed };
  } catch (err: any) {
    throw new Error(
      redactSecretPatterns(
        err?.name === 'AbortError'
          ? 'Zeitüberschreitung bei Cloudflare-API-Anfrage.'
          : err?.message || 'Cloudflare-API nicht erreichbar.'
      )
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registers or inspects a Custom Hostname in Cloudflare for SaaS and returns
 * a normalized SSL status ("pending_validation" | "active" | "error").
 * Never leaks CLOUDFLARE_API_TOKEN in return values or thrown errors.
 */
export async function syncCloudflareCustomHostname(
  rawDomain: unknown
): Promise<CloudflareHostnameSyncResult> {
  const hostname = normalizePublicHostname(rawDomain);
  if (!hostname) {
    return {
      configured: isCloudflareSaasConfigured(),
      hostname: String(rawDomain ?? '').trim().slice(0, 120),
      sslStatus: 'error',
      cloudflareHostnameId: null,
      rawStatus: null,
      rawSslStatus: null,
      ownershipVerification: null,
      validationErrors: ['Ungültige oder blockierte öffentliche Domain.'],
      message: 'Ungültige oder blockierte öffentliche Domain.',
    };
  }

  const creds = getCloudflareCredentials();
  if (!creds) {
    return {
      configured: false,
      hostname,
      sslStatus: 'pending_validation',
      cloudflareHostnameId: null,
      rawStatus: null,
      rawSslStatus: null,
      ownershipVerification: null,
      validationErrors: [],
      message:
        'Cloudflare for SaaS ist nicht konfiguriert (Fallback auf manuellen DNS-Modus).',
    };
  }

  try {
    // 1. Check if custom hostname already exists in zone
    const lookupRes = await cloudflareFetchJson({
      zoneId: creds.zoneId,
      token: creds.token,
      pathSuffix: `?hostname=${encodeURIComponent(hostname)}`,
      method: 'GET',
    });

    let item: any = null;
    if (
      lookupRes.ok &&
      lookupRes.data?.success &&
      Array.isArray(lookupRes.data?.result) &&
      lookupRes.data.result.length > 0
    ) {
      item =
        lookupRes.data.result.find(
          (r: any) => String(r?.hostname ?? '').toLowerCase() === hostname
        ) ?? lookupRes.data.result[0];
    }

    // 2. If not registered yet, create Custom Hostname with automatic HTTP/TXT DV SSL
    if (!item) {
      const createRes = await cloudflareFetchJson({
        zoneId: creds.zoneId,
        token: creds.token,
        pathSuffix: '',
        method: 'POST',
        body: {
          hostname,
          ssl: {
            method: 'http',
            type: 'dv',
            settings: {
              min_tls_version: '1.2',
              http2: 'on',
            },
          },
        },
      });

      if (!createRes.ok || !createRes.data?.success) {
        const cfErrors = Array.isArray(createRes.data?.errors)
          ? createRes.data.errors
              .map((e: any) => redactSecretPatterns(String(e?.message ?? 'API-Fehler')))
              .slice(0, 3)
          : [`HTTP ${createRes.status}`];
        return {
          configured: true,
          hostname,
          sslStatus: 'error',
          cloudflareHostnameId: null,
          rawStatus: null,
          rawSslStatus: null,
          ownershipVerification: null,
          validationErrors: cfErrors,
          message: `Cloudflare-Registrierung fehlgeschlagen: ${cfErrors.join('; ')}`,
        };
      }
      item = createRes.data?.result ?? null;
    }

    const rawStatus = typeof item?.status === 'string' ? item.status : null;
    const rawSslStatus =
      typeof item?.ssl?.status === 'string' ? item.ssl.status : null;
    const sslStatus = mapCloudflareToSslStatus(
      rawStatus ?? undefined,
      rawSslStatus ?? undefined
    );

    const validationErrors: string[] = [];
    if (Array.isArray(item?.verification_errors)) {
      for (const e of item.verification_errors.slice(0, 5)) {
        validationErrors.push(redactSecretPatterns(String(e)));
      }
    }
    if (Array.isArray(item?.ssl?.validation_errors)) {
      for (const e of item.ssl.validation_errors.slice(0, 5)) {
        const msg =
          typeof e === 'object' && e !== null && 'message' in e
            ? String((e as { message?: unknown }).message)
            : String(e);
        validationErrors.push(redactSecretPatterns(msg));
      }
    }

    const ownershipVerification =
      item?.ownership_verification &&
      typeof item.ownership_verification === 'object'
        ? {
            type:
              typeof item.ownership_verification.type === 'string'
                ? item.ownership_verification.type
                : undefined,
            name:
              typeof item.ownership_verification.name === 'string'
                ? item.ownership_verification.name
                : undefined,
            value:
              typeof item.ownership_verification.value === 'string'
                ? item.ownership_verification.value
                : undefined,
          }
        : null;

    return {
      configured: true,
      hostname,
      sslStatus,
      cloudflareHostnameId: typeof item?.id === 'string' ? item.id : null,
      rawStatus,
      rawSslStatus,
      ownershipVerification,
      validationErrors,
      message:
        sslStatus === 'active'
          ? 'Cloudflare Custom Hostname & SSL sind aktiv.'
          : sslStatus === 'error'
            ? `Cloudflare SSL-Fehler: ${validationErrors[0] || rawSslStatus || 'Prüfung fehlgeschlagen'}`
            : 'Cloudflare Custom Hostname registriert – SSL-Validierung ausstehend.',
    };
  } catch (err: any) {
    const safeMsg = redactSecretPatterns(
      err?.message || 'Cloudflare SSL-Synchronisierung fehlgeschlagen.'
    );
    return {
      configured: true,
      hostname,
      sslStatus: 'error',
      cloudflareHostnameId: null,
      rawStatus: null,
      rawSslStatus: null,
      ownershipVerification: null,
      validationErrors: [safeMsg],
      message: safeMsg,
    };
  }
}
