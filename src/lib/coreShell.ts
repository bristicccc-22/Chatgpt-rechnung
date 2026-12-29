import type { DesignTokensConfig } from '../db/schema.ts';
import type { SiteAccessDto } from './api.ts';
import { DEFAULT_DESIGN_TOKENS } from './defaults.ts';

export interface CoreShellCapabilities {
  isSuperAdmin: boolean;
  canToggleBuildMode: boolean;
  canUploadModuleJson: boolean;
  canOpenSystemTools: boolean;
  canManageModules: boolean;
}

/**
 * Pure capability resolver enforcing the strict SuperAdmin boundary:
 * Build mode, JSON module uploads, module management, and system studios
 * are strictly unavailable to customers and regular employees.
 */
export function resolveShellCapabilities(
  access: Pick<SiteAccessDto, 'isSuperAdmin' | 'role'> | null | undefined
): CoreShellCapabilities {
  const isSuperAdmin = Boolean(
    access?.isSuperAdmin === true && access?.role === 'super_admin'
  );
  return {
    isSuperAdmin,
    canToggleBuildMode: isSuperAdmin,
    canUploadModuleJson: isSuperAdmin,
    canOpenSystemTools: isSuperAdmin,
    canManageModules: isSuperAdmin,
  };
}

/**
 * Ensures build mode can never be active for non-SuperAdmin accounts,
 * even if stale client state requested it before a site or account switch.
 */
export function resolveEffectiveBuildMode(
  access: Pick<SiteAccessDto, 'isSuperAdmin' | 'role'> | null | undefined,
  requestedBuildMode: boolean
): boolean {
  return resolveShellCapabilities(access).canToggleBuildMode && Boolean(requestedBuildMode);
}

export type AccountingNavIconKey =
  | 'overview'
  | 'company'
  | 'vehicles'
  | 'honorar'
  | 'employment'
  | 'pension'
  | 'ams'
  | 'realestate'
  | 'capital'
  | 'sickpay'
  | 'agriculture'
  | 'rksv'
  | 'reports'
  | 'expenses'
  | 'customers'
  | 'default';

/**
 * Maps accounting module slugs or labels to clean domain icon keys
 * aligned with the Deniz3 accounting sidebar and mobile navigation.
 */
export function pickModuleNavIconKey(
  slug: string,
  name = ''
): AccountingNavIconKey {
  const haystack = `${slug} ${name}`.toLowerCase();
  if (/uebersicht|übersicht|overview|dashboard|cockpit/.test(haystack)) {
    return 'overview';
  }
  if (/unternehmen|epu|rechnung|faktur|beleg|geschäft|geschaeft/.test(haystack)) {
    return 'company';
  }
  if (/fahrzeug|kfz|auto|fahrtenbuch|vehicle/.test(haystack)) {
    return 'vehicles';
  }
  if (/honorar|werkvertrag|selbst|freier/.test(haystack)) {
    return 'honorar';
  }
  if (/lohn|l16|anstellung|gehalt|employment/.test(haystack)) {
    return 'employment';
  }
  if (/pension|rente/.test(haystack)) {
    return 'pension';
  }
  if (/\bams\b|arbeitslos|notstand/.test(haystack)) {
    return 'ams';
  }
  if (/immobilie|vermiet|miete|haus|wohnung|e1b/.test(haystack)) {
    return 'realestate';
  }
  if (/kapital|krypto|crypto|aktie|etf|kest|e1kv/.test(haystack)) {
    return 'capital';
  }
  if (/krankengeld|gesund|oegk|ögk/.test(haystack)) {
    return 'sickpay';
  }
  if (/land|forst|luf|agrar/.test(haystack)) {
    return 'agriculture';
  }
  if (/rksv|kasse|registrier|fiskaly/.test(haystack)) {
    return 'rksv';
  }
  if (/bericht|steuer|uva|finanzonline|report|export|jahres/.test(haystack)) {
    return 'reports';
  }
  if (/ausgab|kosten|expense/.test(haystack)) {
    return 'expenses';
  }
  if (/kunde|klient|customer|kontakt/.test(haystack)) {
    return 'customers';
  }
  return 'default';
}

export interface MobileNavPartition<T> {
  primary: T[];
  overflow: T[];
}

/**
 * Splits root accounting modules into compact mobile bottom-bar slots
 * plus an overflow drawer list so the mobile sticky bar never crowds or wraps.
 */
export function partitionMobileNavItems<T>(
  items: readonly T[],
  maxPrimarySlots = 4
): MobileNavPartition<T> {
  const cap = Math.max(1, Math.min(5, Math.floor(maxPrimarySlots)));
  if (items.length <= cap) {
    return { primary: [...items], overflow: [] };
  }
  // Reserve 1 slot for the "Mehr" button when overflow exists
  const directCount = Math.max(1, cap - 1);
  return {
    primary: items.slice(0, directCount),
    overflow: items.slice(directCount),
  };
}

/**
 * Legacy Frozen Core default hexes that should seamlessly upgrade to the unified
 * Deniz3 accounting design tokens so every existing and new site shares the same look.
 */
const LEGACY_SITE_COLORS = {
  background: '#F8FAFC',
  border: '#E2E8F0',
  text: '#0F172A',
  mutedText: '#64748B',
  primary: '#0F172A',
  accent: '#0284C7',
} as const;

export function resolveUnifiedAccountingTokens(
  tokens?: DesignTokensConfig | null
): DesignTokensConfig {
  if (!tokens) return DEFAULT_DESIGN_TOKENS;
  const isLegacyDefault =
    tokens.colors?.background?.toUpperCase() === LEGACY_SITE_COLORS.background &&
    tokens.colors?.primary?.toUpperCase() === LEGACY_SITE_COLORS.primary &&
    tokens.colors?.accent?.toUpperCase() === LEGACY_SITE_COLORS.accent;

  if (isLegacyDefault) {
    return {
      ...DEFAULT_DESIGN_TOKENS,
      themeMode: tokens.themeMode ?? DEFAULT_DESIGN_TOKENS.themeMode,
    };
  }

  return {
    ...DEFAULT_DESIGN_TOKENS,
    ...tokens,
    colors: {
      ...DEFAULT_DESIGN_TOKENS.colors,
      ...(tokens.colors ?? {}),
    },
    spacing: {
      ...DEFAULT_DESIGN_TOKENS.spacing,
      ...(tokens.spacing ?? {}),
    },
    radii: {
      ...DEFAULT_DESIGN_TOKENS.radii,
      ...(tokens.radii ?? {}),
    },
    typography: {
      ...DEFAULT_DESIGN_TOKENS.typography,
      ...(tokens.typography ?? {}),
    },
  };
}
