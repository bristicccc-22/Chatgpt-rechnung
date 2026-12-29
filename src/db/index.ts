import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    const rawPoolMax = Number(process.env.PG_POOL_MAX ?? 20);
    const poolMax =
      Number.isFinite(rawPoolMax) && rawPoolMax >= 2
        ? Math.min(100, Math.floor(rawPoolMax))
        : 20;
    const rawIdleTimeout = Number(process.env.PG_IDLE_TIMEOUT_MS ?? 30000);
    const idleTimeoutMillis =
      Number.isFinite(rawIdleTimeout) && rawIdleTimeout >= 1000
        ? Math.floor(rawIdleTimeout)
        : 30000;
    const rawConnTimeout = Number(process.env.PG_CONNECTION_TIMEOUT_MS ?? 15000);
    const connectionTimeoutMillis =
      Number.isFinite(rawConnTimeout) && rawConnTimeout >= 1000
        ? Math.floor(rawConnTimeout)
        : 15000;

    const externalDatabaseUrl = String(
      process.env.SUPABASE_DB_URL ||
        process.env.DATABASE_URL ||
        process.env.Supabase ||
        process.env.SUPABASE ||
        ''
    ).trim();
    if (externalDatabaseUrl) {
      let connectionString = externalDatabaseUrl;
      let isLocalHost = false;
      let isSupabaseHost = false;
      let explicitSslMode = '';
      try {
        const parsed = new URL(externalDatabaseUrl);
        const hostLower = parsed.hostname.toLowerCase();
        isLocalHost =
          hostLower === 'localhost' ||
          hostLower === '127.0.0.1' ||
          hostLower === '::1';
        isSupabaseHost =
          hostLower.endsWith('.supabase.co') ||
          hostLower.endsWith('.supabase.com');
        explicitSslMode = String(
          parsed.searchParams.get('sslmode') || ''
        ).toLowerCase();
        // Strip sslmode so pg-connection-string does not override explicit ssl config
        if (parsed.searchParams.has('sslmode')) {
          parsed.searchParams.delete('sslmode');
        }
        // Auto-fix accidental surrounding brackets from Supabase "[YOUR-PASSWORD]" template
        const decodedPass = decodeURIComponent(parsed.password || '');
        if (
          isSupabaseHost &&
          decodedPass.startsWith('[') &&
          decodedPass.endsWith(']') &&
          decodedPass.length > 2 &&
          !/^\[(?:your-password|dein-passwort)\]$/i.test(decodedPass)
        ) {
          parsed.password = decodedPass.slice(1, -1);
        }
        connectionString = parsed.toString();
      } catch {
        // Let pg surface invalid URL error naturally
      }

      const customCa = String(process.env.PG_SSL_CA ?? '').trim();
      const sslConfig = customCa
        ? { rejectUnauthorized: true, ca: customCa }
        : isLocalHost || explicitSslMode === 'disable'
          ? false
          : isSupabaseHost &&
              explicitSslMode !== 'verify-full' &&
              explicitSslMode !== 'verify-ca'
            ? { rejectUnauthorized: false }
            : true;

      global._postgresPool = new Pool({
        connectionString,
        ssl: sslConfig,
        max: poolMax,
        idleTimeoutMillis,
        connectionTimeoutMillis,
      });
    } else {
      global._postgresPool = new Pool({
        host: process.env.SQL_HOST,
        user: process.env.SQL_ADMIN_USER || process.env.SQL_USER,
        password: process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
        database: process.env.SQL_DB_NAME,
        max: poolMax,
        idleTimeoutMillis,
        connectionTimeoutMillis,
      });
    }

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();

export const db = drizzle(pool, { schema });
