import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const DEV_ONLY_LEGACY_FALLBACK = 'frozen-core-secure-fallback-key-2026';

let fallbackWarningLogged = false;

function isExplicitDevOrTestEnv(): boolean {
  return (
    process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
  );
}

export function isUsingFallbackEncryptionSecret(): boolean {
  const configured =
    process.env.AI_KEYS_ENCRYPTION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  return !configured;
}

function getConfiguredSecret(): string {
  const configured =
    process.env.AI_KEYS_ENCRYPTION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();

  if (isExplicitDevOrTestEnv()) {
    if (configured) {
      if (configured.length < 16 && !fallbackWarningLogged) {
        fallbackWarningLogged = true;
        console.warn(
          '[SECURITY] AI_KEYS_ENCRYPTION_SECRET ist kürzer als 16 Zeichen. Bitte mindestens 32 zufällige Zeichen verwenden.'
        );
      }
      return configured;
    }

    if (!fallbackWarningLogged) {
      fallbackWarningLogged = true;
      console.warn(
        '[SECURITY] AI_KEYS_ENCRYPTION_SECRET ist nicht gesetzt — Entwicklungs-Fallback aktiv. Für Produktion zwingend AI_KEYS_ENCRYPTION_SECRET konfigurieren.'
      );
    }
    return DEV_ONLY_LEGACY_FALLBACK;
  }

  // Fail-closed default outside explicit development/test environments
  if (!configured || configured.length < 32) {
    if (!fallbackWarningLogged) {
      fallbackWarningLogged = true;
      console.error(
        '[SECURITY] KRITISCH: AI_KEYS_ENCRYPTION_SECRET fehlt oder ist kürzer als 32 Zeichen! Bitte in Settings > Secrets setzen.'
      );
    }
    throw new Error(
      'AI_KEYS_ENCRYPTION_SECRET fehlt oder ist kürzer als 32 Zeichen. Bitte zuerst ein sicheres Secret (>= 32 Zeichen) in den Umgebungsvariablen hinterlegen.'
    );
  }

  return configured;
}

export function assertCryptoSecretReady(): void {
  getConfiguredSecret();
}

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptApiKey(plaintext: string): string {
  const key = deriveKey(getConfiguredSecret());
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decryptWithSecret(encryptedString: string, secret: string): string {
  const parts = encryptedString.split(':');
  if (parts.length !== 3) {
    throw new Error('Ungültiges Verschlüsselungsformat.');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  if (
    !/^[0-9a-f]+$/i.test(ivHex) ||
    !/^[0-9a-f]+$/i.test(authTagHex) ||
    (encryptedHex.length > 0 && !/^[0-9a-f]+$/i.test(encryptedHex))
  ) {
    throw new Error('Ungültiges Verschlüsselungsformat.');
  }
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error('Ungültige GCM-Parameterlänge (IV oder Auth-Tag).');
  }
  const key = deriveKey(secret);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: 16,
  });
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

export function decryptApiKey(encryptedString: string): string {
  const primarySecret = getConfiguredSecret();
  try {
    return decryptWithSecret(encryptedString, primarySecret);
  } catch {
    // Allow seamless decryption of legacy dev-encrypted keys ONLY in explicit development/test
    if (
      isExplicitDevOrTestEnv() &&
      primarySecret !== DEV_ONLY_LEGACY_FALLBACK
    ) {
      try {
        return decryptWithSecret(encryptedString, DEV_ONLY_LEGACY_FALLBACK);
      } catch {
        throw new Error('API-Key konnte nicht entschlüsselt werden.');
      }
    }
    throw new Error('API-Key konnte nicht entschlüsselt werden.');
  }
}

export function maskApiKey(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 8) {
    return '••••••';
  }
  const start = trimmed.slice(0, 4);
  const end = trimmed.slice(-4);
  return `${start}••••••••${end}`;
}

export const makeKeyPreview = maskApiKey;

