import type {
  DesignTokensConfig,
  ModuleStateTree,
  ProviderWindowConfig,
} from '../db/schema.ts';

export const REFINED_FROZEN_CORE_PROMPT = `# System-Prompt: Modularer Buchhaltungs-Core (Frozen Core Edition)

Du bist die Kernarchitektur einer schlanken, mandantenfähigen Buchhaltungs-Plattform auf Basis einer gemeinsamen Supabase-PostgreSQL-Datenbank.

## 1. Schlanker Infrastruktur-Core & Autonome JSON-Fachmodule
- Der Core stellt ausschließlich Infrastruktur bereit: Auth/RBAC, SuperAdmin-Build-Modus, JSON-Upload mit Snapshots, sichere Rechen-Engine, Stripe/SEPA, Registrierkasse (RKSV/Fiskaly), KI-Beleg-/Lohnzettel-Scan, atomare Belegnummern, Audit-Log und A4-PDF/Export.
- Jedes Buchhaltungs-Fachmodul (Übersicht, Unternehmen/EPU, Fahrzeuge, Honorar, Lohnberuf L 16, Pension, AMS, Immobilien, Kapital & Krypto, Krankengeld, Land & Forst, RKSV) ist ein eigenständiges, per JSON-Upload wartbares Modul mit eigenen Steuerparametern und eigener Rechenlogik.
- Bei Gesetzesänderungen genügt der Upload eines aktualisierten Modul-JSONs im SuperAdmin-Build-Modus.

## 2. Einheitliche Plus/Minus-Schnittstelle & Gemeinsame Datenbank (Append-Only)
- Jedes Fachmodul berechnet seinen Bereich eigenständig und meldet standardisierte Plus/Minus-Ergebnisse ins gemeinsame Buchungs-Journal.
- Die Gesamt-Übersicht ist selbst ein Modul und aggregiert ausschließlich diese Plus/Minus-Einträge.
- Striktes Append-Only-Prinzip: Module dürfen neue Collections und neue Felder ergänzen sowie neue Datensätze schreiben, aber niemals bestehende Collections, Felder oder fremde Modul-Daten löschen. Verbuchte Belege werden ausschließlich über Storno-Gegenbuchungen korrigiert.

## 3. Einheitliches Buchhaltungs-Design & SuperAdmin-Grenze
- Alle Module nutzen einheitlich das Buchhaltungs-Designsystem (Salbei-Off-White, weiße 1px-Flächen, Petrol-Primärfarbe, Kupfer-Akzent, Plus Jakarta Sans / DM Sans / JetBrains Mono mit Tabular-Zahlen).
- Build-Modus, JSON-Upload und System-Module sind ausschließlich für den SuperAdmin sichtbar und erreichbar.`;

export const DEFAULT_DESIGN_TOKENS: DesignTokensConfig = {
  colors: {
    background: '#F4F7F6',
    surface: '#FFFFFF',
    border: '#E4EBE8',
    text: '#101B18',
    mutedText: '#6E7F79',
    primary: '#157A6E',
    accent: '#C76B35',
  },
  spacing: {
    unit: '4px',
    containerPadding: '24px',
    sectionGap: '24px',
    cardPadding: '20px',
  },
  radii: {
    sm: '8px',
    md: '10px',
    lg: '12px',
  },
  typography: {
    displayFont: 'Plus Jakarta Sans',
    bodyFont: 'DM Sans',
    monoFont: 'JetBrains Mono',
  },
  themeMode: 'light',
  moduleContract:
    'Alle Buchhaltungsmodule nutzen einheitlich das Deniz3-Designsystem (Salbei-Grundfläche, weiße 1px-Flächen, Petrol-Primärakzent, Kupfer-Rücklagenakzent, JetBrains Mono tabular-nums), arbeiten additiv auf der gemeinsamen Datenbank und liefern standardisierte Plus/Minus-Ergebnisse an das Übersichts-Modul.',
};

export const DEFAULT_PROVIDER_WINDOWS: ProviderWindowConfig = {
  gemini: 5,
  openai: 5,
  anthropic: 5,
  openrouter: 5,
};

export interface AiProviderModelOption {
  provider: 'gemini' | 'openai' | 'anthropic' | 'openrouter';
  providerLabel: string;
  model: string;
  modelLabel: string;
  note: string;
}

export const AI_MODEL_CATALOG: AiProviderModelOption[] = [
  {
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    model: 'gemini-4-hydrogen',
    modelLabel: 'Gemini 4 Hydrogen (Schnell & Standard)',
    note: 'Empfohlen für schnelle Modul-Iterationen und Zusammenfassungen',
  },
  {
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    model: 'gemini-3.1-flash-lite',
    modelLabel: 'Gemini 3.1 Flash Lite (Kompakt)',
    note: 'Niedrige Latenz für kleine UI-Blöcke',
  },
  {
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    model: 'gemini-4-neon',
    modelLabel: 'Gemini 4 Neon (Komplexe Logik)',
    note: 'Für anspruchsvolle Architektur- und Code-Entscheidungen',
  },
  {
    provider: 'gemini',
    providerLabel: 'Google Gemini',
    model: 'gemini-4-carbon',
    modelLabel: 'Gemini 4 Carbon (Deep Reasoning)',
    note: 'Maximale Analysetiefe für System-Reviews',
  },
  {
    provider: 'openai',
    providerLabel: 'OpenAI',
    model: 'gpt-4.1',
    modelLabel: 'GPT-4.1',
    note: 'Benötigt OPENAI_API_KEY in den Server-Secrets',
  },
  {
    provider: 'openai',
    providerLabel: 'OpenAI',
    model: 'gpt-4o',
    modelLabel: 'GPT-4o',
    note: 'Benötigt OPENAI_API_KEY in den Server-Secrets',
  },
  {
    provider: 'anthropic',
    providerLabel: 'Anthropic',
    model: 'claude-sonnet-4-5',
    modelLabel: 'Claude Sonnet 4.5',
    note: 'Benötigt ANTHROPIC_API_KEY in den Server-Secrets',
  },
  {
    provider: 'openrouter',
    providerLabel: 'OpenRouter',
    model: 'openrouter/auto',
    modelLabel: 'OpenRouter Auto-Router',
    note: 'Benötigt OPENROUTER_API_KEY in den Server-Secrets',
  },
];

export function createStarterModuleState(
  headline: string,
  subtitle: string,
  layoutVariant: ModuleStateTree['layoutVariant'] = 'grid'
): ModuleStateTree {
  return {
    headline,
    subtitle,
    layoutVariant,
    blocks: [
      {
        id: 'blk-1',
        kind: 'content',
        label: 'Modul-Zweck',
        value: subtitle,
      },
    ],
  };
}
