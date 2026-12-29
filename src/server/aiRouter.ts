import { GoogleGenAI, Type } from '@google/genai';
import {
  PINNED_PROVIDER_ENDPOINTS,
  resolveProviderKeyInfo,
  type ApiKeySource,
} from './keyManager.ts';
import {
  assertSafeExternalUrl,
  pinnedHttpsRequest,
  redactSecretPatterns,
} from './security.ts';
import type {
  CollectionFieldSchema,
  DesignTokensConfig,
  ModuleStateTree,
} from '../db/schema.ts';
import { sanitizeDesignTokens } from './bundleSync.ts';

export interface ProviderAvailabilityResult {
  gemini: boolean;
  openai: boolean;
  anthropic: boolean;
  openrouter: boolean;
  sources: {
    gemini: ApiKeySource;
    openai: ApiKeySource;
    anthropic: ApiKeySource;
    openrouter: ApiKeySource;
  };
}

function providerDisplayName(provider: string): string {
  switch (provider.toLowerCase()) {
    case 'gemini':
      return 'Google Gemini';
    case 'openai':
      return 'OpenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'openrouter':
      return 'OpenRouter';
    default:
      return provider;
  }
}

export function formatSanitizedAiError(
  error: unknown,
  provider: string,
  model?: string
): string {
  const label = providerDisplayName(provider);
  const rawErrObj =
    error && typeof error === 'object'
      ? (error as { status?: unknown; code?: unknown; message?: unknown })
      : null;
  const status: number | undefined =
    typeof rawErrObj?.status === 'number'
      ? rawErrObj.status
      : typeof rawErrObj?.code === 'number'
        ? rawErrObj.code
        : undefined;

  let rawMessage =
    typeof error === 'string'
      ? error
      : typeof rawErrObj?.message === 'string'
        ? rawErrObj.message
        : 'Unbekannter Fehler bei der KI-Anfrage.';

  // Extract nested JSON message if SDK wrapped an API JSON error payload
  try {
    const jsonStart = rawMessage.indexOf('{');
    if (jsonStart >= 0) {
      const parsed = JSON.parse(rawMessage.slice(jsonStart));
      const nestedMsg = parsed?.error?.message || parsed?.message;
      if (typeof nestedMsg === 'string' && nestedMsg.trim()) {
        rawMessage = nestedMsg.trim();
      }
    }
  } catch {
    // Keep original message
  }

  const cleaned = redactSecretPatterns(rawMessage)
    .replace(/\s+/g, ' ')
    .trim();
  const lower = cleaned.toLowerCase();

  if (
    status === 401 ||
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key') ||
    lower.includes('authentication_error') ||
    lower.includes('unauthorized')
  ) {
    return `Ungültiger API-Key für ${label} (${status ?? 401}). Bitte prüfe oder aktualisiere den Schlüssel unter Einstellungen → API-Keys.`;
  }

  if (
    status === 403 ||
    lower.includes('permission_denied') ||
    lower.includes('permission denied') ||
    lower.includes('forbidden')
  ) {
    return `Zugriff verweigert (403) für ${label}. Bitte prüfe die Berechtigungen oder Abrechnung des API-Keys unter Einstellungen → API-Keys.`;
  }

  if (
    status === 404 ||
    lower.includes('not_found') ||
    lower.includes('model not found') ||
    lower.includes('is not found for api version') ||
    lower.includes('does not exist')
  ) {
    return model
      ? `Modell „${model}“ ist bei ${label} nicht verfügbar (404). Bitte wähle ein anderes Modell.`
      : `Das angeforderte Modell ist bei ${label} nicht verfügbar (404).`;
  }

  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return `Kontingent oder Rate-Limit für ${label} erreicht (429). Bitte kurz warten oder einen anderen API-Key hinterlegen.`;
  }

  const snippet = cleaned.slice(0, 260);
  return `KI-Fehler (${label}${status ? ` · HTTP ${status}` : ''}): ${snippet}`;
}

async function getGeminiClient(siteId?: number) {
  const keyInfo = await resolveProviderKeyInfo('gemini', siteId);
  if (!keyInfo.active || !keyInfo.apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey: keyInfo.apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export async function getProviderAvailability(
  siteId?: number
): Promise<ProviderAvailabilityResult> {
  const [geminiInfo, openaiInfo, anthropicInfo, openrouterInfo] =
    await Promise.all([
      resolveProviderKeyInfo('gemini', siteId),
      resolveProviderKeyInfo('openai', siteId),
      resolveProviderKeyInfo('anthropic', siteId),
      resolveProviderKeyInfo('openrouter', siteId),
    ]);

  return {
    gemini: geminiInfo.active,
    openai: openaiInfo.active,
    anthropic: anthropicInfo.active,
    openrouter: openrouterInfo.active,
    sources: {
      gemini: geminiInfo.source,
      openai: openaiInfo.source,
      anthropic: anthropicInfo.source,
      openrouter: openrouterInfo.source,
    },
  };
}

const AI_HTTP_TIMEOUT_MS = 60_000;
const AI_HTTP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB

async function pinnedAiJsonPost(params: {
  endpoint: string;
  headers: Record<string, string>;
  body: unknown;
  provider: string;
  model: string;
}): Promise<any> {
  const { endpoint, headers, body, provider, model } = params;
  const validated = await assertSafeExternalUrl(endpoint, { resolveDns: true });
  if (!validated.pinnedIp) {
    throw new Error(
      formatSanitizedAiError(
        { message: 'Ziel-Host konnte nicht sicher aufgelöst werden.' },
        provider,
        model
      )
    );
  }

  let resp: { statusCode: number; bodyText: string };
  try {
    resp = await pinnedHttpsRequest({
      hostname: validated.hostname,
      pinnedIp: validated.pinnedIp,
      path: `${validated.url.pathname}${validated.url.search}`,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs: AI_HTTP_TIMEOUT_MS,
      maxResponseBytes: AI_HTTP_MAX_RESPONSE_BYTES,
      rejectOnRedirect: true,
      rejectOnOverflow: true,
    });
  } catch (err) {
    throw new Error(formatSanitizedAiError(err, provider, model));
  }

  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(
      formatSanitizedAiError(
        { status: resp.statusCode, message: resp.bodyText },
        provider,
        model
      )
    );
  }

  try {
    return JSON.parse(resp.bodyText);
  } catch {
    throw new Error(
      formatSanitizedAiError(
        {
          status: resp.statusCode,
          message: 'Ungültige JSON-Antwort vom KI-Anbieter.',
        },
        provider,
        model
      )
    );
  }
}

async function getApiKeyAndBaseUrl(providerSlug: string, siteId?: number) {
  const info = await resolveProviderKeyInfo(providerSlug, siteId);
  return {
    apiKey: info.active ? info.apiKey : undefined,
    baseUrl: providerSlug.toLowerCase() === 'custom' ? info.baseUrl : undefined,
    source: info.source,
  };
}


export interface ChatAttachment {
  name: string;
  kind: 'text' | 'image';
  mimeType: string;
  content: string;
}

export interface ModuleAiPromptInput {
  siteId?: number;
  provider: string;
  model: string;
  interactionMode?: 'build' | 'plan';
  attachments?: ChatAttachment[];
  systemPrompt: string;
  moduleContract: string;
  designTokensJson: string;
  frozenCoreSummaries: string[];
  recentTurns: Array<{
    id: number;
    moduleName: string;
    userPrompt: string;
    assistantSummary: string;
  }>;
  activeModule: {
    name: string;
    slug: string;
    submodulePath?: string;
    moduleType: string;
    executionLayer: string;
    frontendVisible: boolean;
    stateJson: ModuleStateTree;
  };
  collectionsSummary: string;
  userInstruction: string;
}

export interface ModuleAiResult {
  assistantSummary: string;
  updatedStateJson: ModuleStateTree;
  metaPromptUsed: string;
  plannedOnly: boolean;
}

function buildAttachmentTextSection(attachments?: ChatAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  const textParts = attachments
    .filter((a) => a.kind === 'text')
    .map(
      (a) =>
        `--- Datei: ${a.name} ---\n${a.content.slice(0, 35000)}`
    );
  const imgNotes = attachments
    .filter((a) => a.kind === 'image')
    .map((a) => `- Bild angehängt: ${a.name} (${a.mimeType})`);

  const sections: string[] = [];
  if (textParts.length > 0) sections.push(textParts.join('\n\n'));
  if (imgNotes.length > 0) sections.push(imgNotes.join('\n'));
  return `\n\n=== ANGEHÄNGTE DATEIEN VOM NUTZER ===\n${sections.join('\n\n')}`;
}

function buildGeminiContents(
  promptText: string,
  attachments?: ChatAttachment[]
): string | Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
  const images = (attachments ?? []).filter((a) => a.kind === 'image');
  if (images.length === 0) {
    return promptText;
  }
  return [
    { text: promptText },
    ...images.map((img) => ({
      inlineData: {
        mimeType: img.mimeType,
        data: img.content,
      },
    })),
  ];
}

export function formatCollectionFieldSpec(f: CollectionFieldSchema): string {
  let spec = `${f.name}:${f.type}`;
  if (f.type === 'select' && Array.isArray(f.options) && f.options.length > 0) {
    spec += `[${f.options.join('|')}]`;
  }
  if (f.refCollection) {
    spec += `->${f.refCollection}.${f.refLabelField || 'title'}`;
  }
  if (f.required) {
    spec += '*';
  }
  return spec;
}

export function formatCollectionSchemaSummary(
  collections: Array<{ name: string; schemaJson: CollectionFieldSchema[] }>
): string {
  if (!collections || collections.length === 0) {
    return 'Noch keine Collections angelegt.';
  }
  return collections
    .map(
      (c) =>
        `- ${c.name}: Felder(${c.schemaJson.map(formatCollectionFieldSpec).join(', ')})`
    )
    .join('\n');
}

export const CORE_CAPABILITIES_INTERNAL_SPEC = `Verfügbare Frozen-Core-Funktionen (Stand 1A–7C):
- Feldtypen in Collections: text, number, boolean, date, json, select (mit options: string[]), textarea, url, email, currency, image (Upload bis max. 2 MB, z. B. Fullpage-Screenshots).
- Relationen: refCollection (Ziel-Collection) + refLabelField (Anzeigefeld, z. B. "name" oder "title").
- Dynamische Blöcke (stateJson.blocks):
  * kind="metric" mit optionaler metricConfig: { operation: "count"|"sum", collection?: string, field?: string, format?: "number"|"currency", where?: [{ field, op: "eq"|"neq"|"lt"|"lte"|"gt"|"gte", value }] } (unterstützt "$TODAY").
  * kind="action" mit optionaler actionConfig: { actionType: "open_create_form"|"apply_filter"|"reset_filters"|"run_job", filterField?: string, filterValue?: string, jobId?: string }.
  * Weitere Block-Arten: "content", "data-table", "form-field".
- Zeilen-Schnellaktionen (stateJson.rowActions): [{ id, label, patch: { ... }, showIf?: { field, op?: "eq"|"neq", value } }] (unterstützt "$TODAY").
- Hintergrund-Jobs & Zeitpläne (stateJson.jobs): [{ id, label?, jobType: "collection_status_sync"|"dns_verify"|"cloudflare_ssl_sync", schedule?: "hourly"|"daily", collection?, targetField?, targetValue?, where?: [{ field, op: "eq"|"neq"|"lt"|"lte"|"gt"|"gte", value }], domainField?, statusField?, sslStatusField?, checkedAtField?, expectedHost? }].
- Kunden-Portal Row-Level-Filterung (stateJson.customerScopeField): Feldname der gebundenen Collection zur Filterung auf den angemeldeten Kunden (Rolle "customer").
- SEPA-Zahlungen (stateJson.stripeConfig): { enabled: boolean, mode: "payment"|"subscription", amountField?: string, titleField?: string, customerRefField?: string, statusField?: string, checkoutUrlField?: string, statusMap?: { processing?: string, paid?: string, failed?: string, disputed?: string } }.
- Hierarchie-Regel: Maximal 2 Ebenen (Hauptmodul -> direkte Untermodule).`;

const EXTERNAL_RETURN_CONTRACT_1A_7C = `=== RÜCKGABE-VERTRAG FÜR EXTERNE KI (frozen-core-bundle/v1 — STAND 1A–7C) ===
Wenn dieses Modul extern bearbeitet wird (z. B. in Google AI Studio), gib am Ende deiner Antwort genau EINEN direkt kopierbaren \`\`\`json ... \`\`\` Code-Block im Schema \`frozen-core-bundle/v1\` aus, damit der Nutzer ihn per Copy/Paste („JSON-Text direkt einfügen“) oder Datei-Upload direkt re-importieren kann.

Unterstützte Core-Fähigkeiten & verbindliche Regeln:
1. Collections & Feldtypen (rein additiv):
   - Erlaubte Feldtypen: \`text\`, \`number\`, \`boolean\`, \`date\`, \`json\`, \`select\` (mit \`"options": ["..."]\`), \`textarea\`, \`url\`, \`email\`, \`currency\`, \`image\` (Uploads bis max. 2 MB, z. B. Fullpage-Screenshots).
   - Verknüpfungen: \`"refCollection"\` + \`"refLabelField"\` (z. B. \`kunde_id:number->kunden.name\`).
   - PFLICHT: Jede Collection im JSON MUSS das Feld \`"seedRecords": []\` enthalten (leeres Array, falls keine Startdaten angelegt werden sollen).
2. Dynamische Modul-Blöcke & Aktionen in \`stateJson\`:
   - \`metric\`-Blöcke: optionale \`metricConfig\` (\`operation\`: \`"count"\`|\`"sum"\`, \`collection\`, \`field\`, \`format\`: \`"number"\`|\`"currency"\`, \`where\` mit \`eq|neq|lt|lte|gt|gte\` inkl. \`"$TODAY"\`).
   - \`action\`-Blöcke: optionale \`actionConfig\` (\`actionType\`: \`"open_create_form"\`|\`"apply_filter"\`|\`"reset_filters"\`|\`"run_job"\`, \`filterField\`, \`filterValue\`, \`jobId\`).
   - \`stateJson.rowActions\`: Schnell-Buttons pro Tabellenzeile (\`id\`, \`label\`, \`patch\` inkl. \`"$TODAY"\`, \`showIf\`).
   - \`stateJson.jobs\`: Hintergrund-Jobs & Zeitpläne (\`id\`, \`label\`, \`jobType\`: \`"collection_status_sync"\`|\`"dns_verify"\`|\`"cloudflare_ssl_sync"\`, \`schedule\`: \`"hourly"\`|\`"daily"\`, \`collection\`, \`targetField\`, \`targetValue\`, \`where\`).
   - \`stateJson.customerScopeField\`: optionales Filterfeld für Row-Level-Filterung der Kunden-Rolle (\`customer\`).
   - \`stateJson.stripeConfig\`: optionale SEPA-Konfiguration (\`enabled\`, \`mode\`: \`"payment"\`|\`"subscription"\`, \`amountField\`, \`titleField\`, \`customerRefField\`, \`statusField\`, \`checkoutUrlField\`, \`statusMap\`: \`{ processing, paid, failed, disputed }\`).
3. Modul-Hierarchie & Internes Briefing:
   - Maximal 2 Ebenen: Hauptmodul (\`parentNameOrSlug: null\`) und direkte Untermodule (\`parentNameOrSlug: "Name des Hauptmoduls"\`). Keine tiefere Verschachtelung.
   - Setze \`"latestMetaPrompt"\` im Modul ausschließlich auf den prägnanten fachlichen Kontext/Auftrag für die interne Sub-KI (ohne externen Export-/Import-Vertragstext).
4. Ausgabeformat:
   - Gib am Ende zwingend einen validen, kopierbaren \`\`\`json ... \`\`\` Code-Block mit \`"schemaVersion": "frozen-core-bundle/v1"\`, \`"bundleType": "module"\`, \`"collections"\` (mit \`"seedRecords": []\`) und \`"modules"\` aus.`;

function buildCommonModuleContext(input: ModuleAiPromptInput) {
  const frozenText =
    input.frozenCoreSummaries.length > 0
      ? input.frozenCoreSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')
      : 'Noch keine permanent freigegebenen Frozen-Core-Einträge.';

  const recentText =
    input.recentTurns.length > 0
      ? input.recentTurns
          .map(
            (t) =>
              `[Turn #${t.id} | Modul: ${t.moduleName}]\nAnweisung: ${t.userPrompt}\nErgebnis: ${t.assistantSummary}`
          )
          .join('\n\n')
      : 'Keine aktuellen Dialog-Turns im Sliding Window.';

  const hierarchyPath =
    input.activeModule.submodulePath || `modules/${input.activeModule.slug}`;

  const savedInternalBriefing =
    typeof input.activeModule.stateJson?.latestMetaPrompt === 'string'
      ? input.activeModule.stateJson.latestMetaPrompt.trim()
      : '';

  const { latestMetaPrompt: _omittedPrompt, ...stateWithoutPrompt } =
    input.activeModule.stateJson ?? {};

  return {
    frozenText,
    recentText,
    hierarchyPath,
    savedInternalBriefing,
    stateWithoutPrompt,
  };
}

/**
 * Internal prompt for the built-in Sub-KI (no external AI-Studio re-import boilerplate).
 * Consistently injects the module's saved internal briefing (latestMetaPrompt) and 1A-7C capabilities.
 */
export function buildInternalModulePrompt(input: ModuleAiPromptInput): string {
  const {
    frozenText,
    recentText,
    hierarchyPath,
    savedInternalBriefing,
    stateWithoutPrompt,
  } = buildCommonModuleContext(input);

  const briefingSection = savedInternalBriefing
    ? `\n\n=== INTERNES MODUL-BRIEFING (VERBINDLICHER FACHKONTEXT DIESES MODULS) ===\n${savedInternalBriefing}`
    : '';

  return `${input.systemPrompt}

=== STRUKTURVERTRAG FÜR UNTERMODULE ===
${input.moduleContract}

=== AKTIVE DESIGN-TOKENS (VERBINDLICH) ===
${input.designTokensJson}

=== CORE-FÄHIGKEITEN FÜR INTERNE SUB-KI ===
${CORE_CAPABILITIES_INTERNAL_SPEC}

=== ZENTRALE DATENBANK-COLLECTIONS ===
${input.collectionsSummary}

=== FROZEN CORE LANGZEIT-GEDÄCHTNIS (FREIGEGEBEN) ===
${frozenText}

=== SLIDING WINDOW (LETZTE ${input.recentTurns.length} GESPRÄCHE VOLLSTÄNDIG) ===
${recentText}${briefingSection}

=== AKTIVES ZIELMODUL (ISOLIERTER ZUSTANDSBAUM) ===
Name: ${input.activeModule.name} (${input.activeModule.slug})
Hierarchie-Pfad: ${hierarchyPath}
Typ: ${input.activeModule.moduleType} | Schicht: ${input.activeModule.executionLayer} | Frontend-Sichtbar: ${input.activeModule.frontendVisible}
Aktueller JSON-Zustand:
${JSON.stringify(stateWithoutPrompt, null, 2)}${buildAttachmentTextSection(input.attachments)}

=== AUFGABE ===
${input.userInstruction}`;
}

/**
 * External export briefing for external AI chats (e.g. Google AI Studio) including the 1A-7C frozen-core-bundle/v1 return contract.
 */
export function buildMetaPromptString(input: ModuleAiPromptInput): string {
  const {
    frozenText,
    recentText,
    hierarchyPath,
    savedInternalBriefing,
    stateWithoutPrompt,
  } = buildCommonModuleContext(input);

  const briefingSection = savedInternalBriefing
    ? `\n\n=== INTERNES MODUL-BRIEFING (FACHKONTEXT) ===\n${savedInternalBriefing}`
    : '';

  return `${input.systemPrompt}

=== STRUKTURVERTRAG FÜR UNTERMODULE ===
${input.moduleContract}

=== AKTIVE DESIGN-TOKENS (VERBINDLICH) ===
${input.designTokensJson}

=== ZENTRALE DATENBANK-COLLECTIONS ===
${input.collectionsSummary}

=== FROZEN CORE LANGZEIT-GEDÄCHTNIS (FREIGEGEBEN) ===
${frozenText}

=== SLIDING WINDOW (LETZTE ${input.recentTurns.length} GESPRÄCHE VOLLSTÄNDIG) ===
${recentText}${briefingSection}

=== AKTIVES ZIELMODUL (ISOLIERTER ZUSTANDSBAUM) ===
Name: ${input.activeModule.name} (${input.activeModule.slug})
Hierarchie-Pfad: ${hierarchyPath}
Typ: ${input.activeModule.moduleType} | Schicht: ${input.activeModule.executionLayer} | Frontend-Sichtbar: ${input.activeModule.frontendVisible}
Aktueller JSON-Zustand:
${JSON.stringify(stateWithoutPrompt, null, 2)}${buildAttachmentTextSection(input.attachments)}

${EXTERNAL_RETURN_CONTRACT_1A_7C}

=== AUFGABE ===
${input.userInstruction}`;
}

function safeParseAiJson(raw: string, fallbackState: ModuleStateTree): {
  assistantSummary: string;
  updatedStateJson: ModuleStateTree;
} {
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  const existingBlocksById = new Map(
    (fallbackState.blocks ?? []).map((b) => [b.id, b])
  );

  const parsed = JSON.parse(cleaned);
  const nextState: ModuleStateTree = {
    headline:
      typeof parsed?.updatedStateJson?.headline === 'string'
        ? parsed.updatedStateJson.headline
        : fallbackState.headline,
    subtitle:
      typeof parsed?.updatedStateJson?.subtitle === 'string'
        ? parsed.updatedStateJson.subtitle
        : fallbackState.subtitle,
    layoutVariant: ['grid', 'split', 'table', 'form', 'custom'].includes(
      parsed?.updatedStateJson?.layoutVariant
    )
      ? parsed.updatedStateJson.layoutVariant
      : fallbackState.layoutVariant,
    boundCollection:
      typeof parsed?.updatedStateJson?.boundCollection === 'string'
        ? parsed.updatedStateJson.boundCollection
        : fallbackState.boundCollection,
    blocks: Array.isArray(parsed?.updatedStateJson?.blocks)
      ? parsed.updatedStateJson.blocks.map((b: any, idx: number) => {
          const id = typeof b?.id === 'string' ? b.id : `blk-${Date.now()}-${idx}`;
          const prevBlk = existingBlocksById.get(id);
          const metricConfig =
            b?.metricConfig && typeof b.metricConfig === 'object'
              ? b.metricConfig
              : prevBlk?.metricConfig;
          const actionConfig =
            b?.actionConfig && typeof b.actionConfig === 'object'
              ? b.actionConfig
              : prevBlk?.actionConfig;
          return {
            id,
            kind: ['metric', 'action', 'content', 'data-table', 'form-field'].includes(
              b?.kind
            )
              ? b.kind
              : 'content',
            label: String(b?.label ?? 'Block'),
            value: String(b?.value ?? ''),
            description:
              typeof b?.description === 'string' ? b.description : undefined,
            ...(metricConfig ? { metricConfig } : {}),
            ...(actionConfig ? { actionConfig } : {}),
          };
        })
      : fallbackState.blocks,
    ...(Array.isArray(parsed?.updatedStateJson?.rowActions)
      ? { rowActions: parsed.updatedStateJson.rowActions }
      : fallbackState.rowActions
        ? { rowActions: fallbackState.rowActions }
        : {}),
    ...(Array.isArray(parsed?.updatedStateJson?.jobs)
      ? { jobs: parsed.updatedStateJson.jobs }
      : fallbackState.jobs
        ? { jobs: fallbackState.jobs }
        : {}),
    ...(typeof parsed?.updatedStateJson?.customerScopeField === 'string'
      ? { customerScopeField: parsed.updatedStateJson.customerScopeField }
      : fallbackState.customerScopeField
        ? { customerScopeField: fallbackState.customerScopeField }
        : {}),
    ...(typeof parsed?.updatedStateJson?.customerPublicRead === 'boolean'
      ? parsed.updatedStateJson.customerPublicRead
        ? { customerPublicRead: true }
        : {}
      : fallbackState.customerPublicRead === true
        ? { customerPublicRead: true }
        : {}),
    ...(parsed?.updatedStateJson?.stripeConfig &&
    typeof parsed.updatedStateJson.stripeConfig === 'object'
      ? { stripeConfig: parsed.updatedStateJson.stripeConfig }
      : fallbackState.stripeConfig
        ? { stripeConfig: fallbackState.stripeConfig }
        : {}),
    ...(fallbackState.latestMetaPrompt
      ? { latestMetaPrompt: fallbackState.latestMetaPrompt }
      : {}),
    customRules:
      typeof parsed?.updatedStateJson?.customRules === 'string'
        ? parsed.updatedStateJson.customRules
        : fallbackState.customRules,
  };

  return {
    assistantSummary:
      typeof parsed?.assistantSummary === 'string'
        ? parsed.assistantSummary
        : 'Modul-Zustandsbaum aktualisiert.',
    updatedStateJson: nextState,
  };
}

export async function runModuleAiMutation(
  input: ModuleAiPromptInput
): Promise<ModuleAiResult> {
  const mode = input.interactionMode === 'plan' ? 'plan' : 'build';
  const metaPromptUsed = buildInternalModulePrompt(input);
  const provider = input.provider;
  const model = input.model;

  if (mode === 'plan') {
    const planInstruction = `PLANUNGSMODUS (NUR BESPRECHEN): Analysiere die Anfrage und eventuell angehängte Dateien ausschließlich für das Modul "${input.activeModule.name}". Erstelle oder verändere noch NICHTS. Antworte klar und strukturiert auf Deutsch mit konkreten Vorschlägen, Rückfragen oder einer Aufteilung in Untermodule/Blöcke.`;

    if (provider === 'gemini') {
      const ai = await getGeminiClient(input.siteId);
      if (!ai) {
        throw new Error(
          'Kein gültiger Google Gemini API-Key hinterlegt. Bitte hinterlege einen gültigen Schlüssel (beginnt mit „AIza“) unter Einstellungen → API-Keys.'
        );
      }
      try {
        const response = await ai.models.generateContent({
          model,
          contents: buildGeminiContents(metaPromptUsed, input.attachments),
          config: {
            systemInstruction: planInstruction,
          },
        });
        return {
          assistantSummary:
            response.text?.trim() || 'Planungsvorschlag erstellt.',
          updatedStateJson: input.activeModule.stateJson,
          metaPromptUsed,
          plannedOnly: true,
        };
      } catch (err) {
        throw new Error(formatSanitizedAiError(err, 'gemini', model));
      }
    }

    if (provider === 'openai' || provider === 'openrouter') {
      const { apiKey } = await getApiKeyAndBaseUrl(provider, input.siteId);
      if (!apiKey) {
        throw new Error(
          `Kein gültiger ${providerDisplayName(provider)} API-Key hinterlegt. Bitte hinterlege den Schlüssel unter Einstellungen → API-Keys.`
        );
      }
      const endpoint =
        provider === 'openai'
          ? PINNED_PROVIDER_ENDPOINTS.openai.chatCompletions
          : PINNED_PROVIDER_ENDPOINTS.openrouter.chatCompletions;
      const data = await pinnedAiJsonPost({
        endpoint,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: {
          model,
          messages: [
            { role: 'system', content: planInstruction },
            { role: 'user', content: metaPromptUsed },
          ],
        },
        provider,
        model,
      });
      return {
        assistantSummary:
          data?.choices?.[0]?.message?.content?.trim() ||
          'Planungsvorschlag erstellt.',
        updatedStateJson: input.activeModule.stateJson,
        metaPromptUsed,
        plannedOnly: true,
      };
    }

    if (provider === 'anthropic') {
      const { apiKey } = await getApiKeyAndBaseUrl('anthropic', input.siteId);
      if (!apiKey) {
        throw new Error(
          'Kein gültiger Anthropic API-Key hinterlegt. Bitte hinterlege den Schlüssel unter Einstellungen → API-Keys.'
        );
      }
      const endpoint = PINNED_PROVIDER_ENDPOINTS.anthropic.messages;
      const data = await pinnedAiJsonPost({
        endpoint,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: {
          model,
          max_tokens: 2048,
          system: planInstruction,
          messages: [{ role: 'user', content: metaPromptUsed }],
        },
        provider: 'anthropic',
        model,
      });
      return {
        assistantSummary:
          data?.content?.[0]?.text?.trim() || 'Planungsvorschlag erstellt.',
        updatedStateJson: input.activeModule.stateJson,
        metaPromptUsed,
        plannedOnly: true,
      };
    }
  }

  if (provider === 'gemini') {
    const ai = await getGeminiClient(input.siteId);
    if (!ai) {
      throw new Error(
        'Kein gültiger Google Gemini API-Key hinterlegt. Bitte hinterlege einen gültigen Schlüssel (beginnt mit „AIza“) unter Einstellungen → API-Keys.'
      );
    }

    const subAiJsonInstruction =
      'Antworte ausschließlich mit einem gültigen JSON-Objekt auf Deutsch mit den Schlüsseln "assistantSummary" (string) und "updatedStateJson" ({ headline, subtitle, layoutVariant, boundCollection, blocks: [{ id, kind, label, value, description?, metricConfig?, actionConfig? }], rowActions?, jobs?, customerScopeField?, stripeConfig?, customRules? }). Berücksichtige das gespeicherte interne Modul-Briefing als verbindlichen Fachkontext und halte den Strukturvertrag strikt ein. Gib KEINE externen Export- oder Datei-Import-Hinweise aus.';

    let response;
    try {
      response = await ai.models.generateContent({
        model,
        contents: buildGeminiContents(metaPromptUsed, input.attachments),
        config: {
          systemInstruction: subAiJsonInstruction,
          responseMimeType: 'application/json',
        },
      });
    } catch (err) {
      throw new Error(formatSanitizedAiError(err, 'gemini', model));
    }

    const parsed = safeParseAiJson(
      response.text ?? '{}',
      input.activeModule.stateJson
    );
    return {
      ...parsed,
      metaPromptUsed,
      plannedOnly: false,
    };
  }

  if (provider === 'openai' || provider === 'openrouter') {
    const { apiKey } = await getApiKeyAndBaseUrl(provider, input.siteId);
    if (!apiKey) {
      throw new Error(
        `Kein gültiger ${providerDisplayName(provider)} API-Key hinterlegt. Bitte hinterlege den Schlüssel unter Einstellungen → API-Keys.`
      );
    }

    const endpoint =
      provider === 'openai'
        ? PINNED_PROVIDER_ENDPOINTS.openai.chatCompletions
        : PINNED_PROVIDER_ENDPOINTS.openrouter.chatCompletions;

    const data = await pinnedAiJsonPost({
      endpoint,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: {
        model,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Antworte ausschließlich als JSON mit den Schlüsseln assistantSummary (string) und updatedStateJson ({ headline, subtitle, layoutVariant, boundCollection, blocks: [{ id, kind, label, value, description?, metricConfig?, actionConfig? }], rowActions?, jobs?, customerScopeField?, stripeConfig?, customRules? }). Berücksichtige das interne Modul-Briefing als Fachkontext.',
          },
          { role: 'user', content: metaPromptUsed },
        ],
      },
      provider,
      model,
    });

    const content = data?.choices?.[0]?.message?.content ?? '{}';
    const parsed = safeParseAiJson(content, input.activeModule.stateJson);
    return {
      ...parsed,
      metaPromptUsed,
      plannedOnly: false,
    };
  }

  if (provider === 'anthropic') {
    const { apiKey } = await getApiKeyAndBaseUrl('anthropic', input.siteId);
    if (!apiKey) {
      throw new Error(
        'Kein gültiger Anthropic API-Key hinterlegt. Bitte hinterlege den Schlüssel unter Einstellungen → API-Keys.'
      );
    }

    const endpoint = PINNED_PROVIDER_ENDPOINTS.anthropic.messages;

    const data = await pinnedAiJsonPost({
      endpoint,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: {
        model,
        max_tokens: 2048,
        system:
          'Antworte ausschließlich mit reinem JSON mit den Schlüsseln assistantSummary und updatedStateJson (inkl. optionaler metricConfig, actionConfig, rowActions, jobs, customerScopeField, stripeConfig). Berücksichtige das interne Modul-Briefing als Fachkontext.',
        messages: [{ role: 'user', content: metaPromptUsed }],
      },
      provider: 'anthropic',
      model,
    });

    const content = data?.content?.[0]?.text ?? '{}';
    const parsed = safeParseAiJson(content, input.activeModule.stateJson);
    return {
      ...parsed,
      metaPromptUsed,
      plannedOnly: false,
    };
  }

  throw new Error(`Unbekannter KI-Anbieter: ${provider}`);
}

export async function distillTurnsWithAi(
  siteName: string,
  turns: Array<{
    id: number;
    aiProvider: string;
    aiModel: string;
    userPrompt: string;
    assistantSummary: string;
  }>,
  siteId?: number
): Promise<string> {
  const ai = await getGeminiClient(siteId);
  const rawList = turns
    .map(
      (t) =>
        `Turn #${t.id} (${t.aiProvider}/${t.aiModel}): Anweisung="${t.userPrompt}" -> Ergebnis="${t.assistantSummary}"`
    )
    .join('\n');

  if (!ai) {
    return `Destillat für ${siteName} (${turns.length} archivierte Turns): ` +
      turns.map((t) => t.assistantSummary).join(' · ');
  }

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `Fasse die folgenden ${turns.length} historischen Builder-Gespräche für die Website "${siteName}" zu einem präzisen, kompakten Frozen-Core-Gedächtnisdestillat in maximal 4 Sätzen auf Deutsch zusammen. Bewahre alle Architektur-, Design- und Datenbank-Entscheidungen:\n\n${rawList}`,
  });

  return (
    response.text?.trim() ||
    turns.map((t) => t.assistantSummary).join(' · ')
  );
}

export interface MasterProposedAction {
  id: string;
  actionType:
    | 'create_module'
    | 'update_module'
    | 'create_collection'
    | 'update_collection_schema'
    | 'update_design_tokens';
  targetModuleName: string;
  parentModuleName?: string;
  executionLayer: 'frontend' | 'backend' | 'shared';
  frontendVisible: boolean;
  instruction: string;
  collectionFieldsRaw?: string;
  designPatchJson?: string;
}

export async function runMasterAiOrchestration(input: {
  siteId?: number;
  siteName: string;
  systemPrompt: string;
  moduleContract: string;
  autonomyMode: 'autonomous' | 'approval_required';
  interactionMode?: 'build' | 'plan';
  attachments?: ChatAttachment[];
  frozenCoreSummaries: string[];
  recentTurns: Array<{
    id: number;
    moduleName: string;
    userPrompt: string;
    assistantSummary: string;
  }>;
  modules: Array<{
    id: number;
    parentId: number | null;
    name: string;
    slug: string;
    submodulePath?: string;
    moduleType: string;
    executionLayer: string;
    frontendVisible: boolean;
  }>;
  collections: Array<{ name: string; schemaSummary?: string }>;
  userMessage: string;
}): Promise<{
  assistantReply: string;
  proposedActions: MasterProposedAction[];
}> {
  const ai = await getGeminiClient(input.siteId);
  if (!ai) {
    throw new Error(
      'Kein gültiger Google Gemini API-Key hinterlegt. Bitte hinterlege einen gültigen Schlüssel (beginnt mit „AIza“) unter Einstellungen → API-Keys.'
    );
  }

  const interactionMode = input.interactionMode === 'plan' ? 'plan' : 'build';

  const modList =
    input.modules.length > 0
      ? input.modules
          .map(
            (m) =>
              `- [${m.id}] ${m.name} (Pfad: ${m.submodulePath || m.slug}, Typ: ${m.moduleType}, Schicht: ${m.executionLayer}, Sichtbar: ${m.frontendVisible}, ParentID: ${m.parentId ?? 'Root'})`
          )
          .join('\n')
      : 'Noch keine Module vorhanden.';

  const colList =
    input.collections.length > 0
      ? input.collections
          .map((c) => (c.schemaSummary ? `${c.name} (${c.schemaSummary})` : c.name))
          .join('; ')
      : 'Keine Collections vorhanden.';

  const frozenText =
    input.frozenCoreSummaries.length > 0
      ? input.frozenCoreSummaries.join('\n- ')
      : 'Keine.';

  const recentText =
    input.recentTurns.length > 0
      ? input.recentTurns
          .map(
            (t) =>
              `Turn #${t.id} (${t.moduleName}): "${t.userPrompt}" -> "${t.assistantSummary}"`
          )
          .join('\n')
      : 'Keine aktuellen Dialoge.';

  const modeSection =
    interactionMode === 'plan'
      ? 'PLANUNGSMODUS AKTIV (NUR BESPRECHEN): Lege KEINE Module an und führe KEINE Änderungen aus. Gib zwingend proposedActions=[] zurück und besprich mit dem Nutzer ausschließlich die Struktur, Architektur, Aufteilung in Haupt-/Untermodule, Datenbank-Tabellen und eventuelle Rückfragen anhand des Chats und eventueller angehängter Dateien.'
      : input.autonomyMode === 'autonomous'
        ? 'ERSTELLEN + VOLLMACHT AKTIV: Deine vorgeschlagenen Aktionen werden sofort automatisch auf die Module, Collections und Design-Tokens angewendet.'
        : 'ERSTELLEN + FREIGABE-PFLICHT AKTIV: Erzeuge pro betroffenem Modul/Untermodul, neuer DB-Collection oder Design-Token-Anpassung einen klaren Aktions-Vorschlag, den der Nutzer einzeln freigeben kann.';

  const prompt = `${input.systemPrompt}

=== STRUKTURVERTRAG ===
${input.moduleContract}

=== CORE-FÄHIGKEITEN FÜR INTERNE MASTER-KI ===
${CORE_CAPABILITIES_INTERNAL_SPEC}

=== AKTUELLE MODULE DER WEBSITE "${input.siteName}" ===
${modList}

=== ZENTRALE DATENBANK-COLLECTIONS ===
${colList}

=== FROZEN CORE GEDÄCHTNIS ===
${frozenText}

=== SLIDING WINDOW (LETZTE ${input.recentTurns.length} GESPRÄCHE) ===
${recentText}

=== BETRIEBSMODUS ===
${modeSection}${buildAttachmentTextSection(input.attachments)}

=== ANFRAGE DES NUTZERS ===
${input.userMessage}

Antworte als JSON mit assistantReply (verständliche deutsche Antwort) und proposedActions (${interactionMode === 'plan' ? 'IMMER leeres Array []' : '0 bis 8 präzise Aktionen'}).
Regeln:
- Für sichtbare App-Reiter (z.B. Kunden, Akquise, Design-Bibliothek): actionType="create_module" oder "update_module", executionLayer="frontend", frontendVisible=true.
- Für Untermodule innerhalb eines Reiters: parentModuleName auf den exakten Namen des Hauptmoduls setzen (strikt max. 2 Ebenen: Hauptmodul -> Untermodul).
- In instruction für create_module / update_module kannst du der Sub-KI präzise vorgeben, welche Core-Features eingerichtet werden sollen (boundCollection, metricConfig inkl. $TODAY, actionConfig, rowActions inkl. $TODAY, jobs inkl. schedule/dns_verify/cloudflare_ssl_sync, customerScopeField, stripeConfig SEPA).
- Für neue Datenbank-Tabellen: actionType="create_collection", targetModuleName=Collection-Name, collectionFieldsRaw unterstützt alle Feldtypen inkl. select-Optionen und Relationen, z. B. "titel:text, status:select[offen|bezahlt], betrag:currency, foto:image, kunde_id:number->kunden.name".
- Für zusätzliche Felder auf bestehender Collection (additiv): actionType="update_collection_schema", targetModuleName=exakter Collection-Name, collectionFieldsRaw im selben Format.
- Für Änderungen am Design-System / Farben / Radien / ModuleContract: actionType="update_design_tokens", targetModuleName="Design-System", designPatchJson=JSON-String mit den geänderten DesignTokens-Feldern (z.B. '{"colors":{"primary":"#0F172A"}}').
- Im Planungsmodus ("plan") oder bei reinen Fragen immer proposedActions=[] zurückgeben. Keine externen Google-AI-Studio-Export- oder Datei-Import-Anweisungen beimischen.`;

  let response;
  try {
    response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: buildGeminiContents(prompt, input.attachments),
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            assistantReply: { type: Type.STRING },
            proposedActions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  actionType: { type: Type.STRING },
                  targetModuleName: { type: Type.STRING },
                  parentModuleName: { type: Type.STRING },
                  executionLayer: { type: Type.STRING },
                  frontendVisible: { type: Type.BOOLEAN },
                  instruction: { type: Type.STRING },
                  collectionFieldsRaw: { type: Type.STRING },
                  designPatchJson: { type: Type.STRING },
                },
                required: [
                  'actionType',
                  'targetModuleName',
                  'executionLayer',
                  'frontendVisible',
                  'instruction',
                ],
              },
            },
          },
          required: ['assistantReply', 'proposedActions'],
        },
      },
    });
  } catch (err) {
    throw new Error(formatSanitizedAiError(err, 'gemini', 'gemini-4-hydrogen'));
  }

  const raw = (response.text ?? '{}')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const parsed = JSON.parse(raw);

  const allowedActionTypes = new Set([
    'create_module',
    'update_module',
    'create_collection',
    'update_collection_schema',
    'update_design_tokens',
  ]);

  const actions: MasterProposedAction[] =
    interactionMode === 'plan'
      ? []
      : Array.isArray(parsed?.proposedActions)
        ? parsed.proposedActions.map((a: any, idx: number) => ({
            id: `act-${Date.now()}-${idx}`,
            actionType: allowedActionTypes.has(a?.actionType)
              ? a.actionType
              : 'create_module',
            targetModuleName: String(a?.targetModuleName ?? 'Neues Modul'),
            parentModuleName:
              typeof a?.parentModuleName === 'string' &&
              a.parentModuleName.trim()
                ? a.parentModuleName.trim()
                : undefined,
            executionLayer: ['frontend', 'backend', 'shared'].includes(
              a?.executionLayer
            )
              ? a.executionLayer
              : 'frontend',
            frontendVisible:
              typeof a?.frontendVisible === 'boolean'
                ? a.frontendVisible
                : true,
            instruction: String(a?.instruction ?? ''),
            collectionFieldsRaw:
              typeof a?.collectionFieldsRaw === 'string'
                ? a.collectionFieldsRaw
                : undefined,
            designPatchJson:
              typeof a?.designPatchJson === 'string'
                ? a.designPatchJson
                : undefined,
          }))
        : [];

  return {
    assistantReply:
      typeof parsed?.assistantReply === 'string'
        ? parsed.assistantReply
        : 'Vorschlag erstellt.',
    proposedActions: actions,
  };
}

export async function runDesignTokensAiEdit(input: {
  siteId?: number;
  siteName: string;
  currentTokens: DesignTokensConfig;
  instruction: string;
  interactionMode?: 'build' | 'plan';
}): Promise<{
  assistantSummary: string;
  updatedTokens: DesignTokensConfig;
  plannedOnly: boolean;
}> {
  const ai = await getGeminiClient(input.siteId);
  if (!ai) {
    throw new Error(
      'Kein gültiger Google Gemini API-Key hinterlegt. Bitte hinterlege einen gültigen Schlüssel unter Einstellungen → API-Keys oder nutze "Design-Paket laden (ZIP)" & "Importieren".'
    );
  }

  const mode = input.interactionMode === 'plan' ? 'plan' : 'build';
  const prompt = `Du bist die spezialisierte Design-System-KI für "${input.siteName}".
Aktuelle Design-Tokens:
${JSON.stringify(input.currentTokens, null, 2)}

Anweisung des Nutzers:
${input.instruction}`;

  if (mode === 'plan') {
    try {
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction:
            'PLANUNGSMODUS: Erkläre auf Deutsch, welche Farben, Typografie, Radien, Abstände oder Module-Contract-Regeln du ändern würdest. Ändere noch nichts.',
        },
      });
      return {
        assistantSummary: resp.text?.trim() || 'Design-Vorschlag erstellt.',
        updatedTokens: input.currentTokens,
        plannedOnly: true,
      };
    } catch (err) {
      throw new Error(formatSanitizedAiError(err, 'gemini', 'gemini-4-hydrogen'));
    }
  }

  let resp;
  try {
    resp = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        systemInstruction:
          'Antworte ausschließlich als JSON gemäß Schema. Aktualisiere nur die angefragten Design-Token-Werte und bewahre alle übrigen Felder aus dem aktuellen Stand.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            assistantSummary: { type: Type.STRING },
            tokensPatchJson: {
              type: Type.STRING,
              description:
                'Gültiges JSON-Objekt mit den geänderten DesignTokensConfig-Feldern (colors, spacing, radii, typography, themeMode, moduleContract).',
            },
          },
          required: ['assistantSummary', 'tokensPatchJson'],
        },
      },
    });
  } catch (err) {
    throw new Error(formatSanitizedAiError(err, 'gemini', 'gemini-4-hydrogen'));
  }

  const parsed = JSON.parse(
    (resp.text ?? '{}')
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim()
  );

  let patchObj: Partial<DesignTokensConfig> = {};
  try {
    patchObj = JSON.parse(String(parsed?.tokensPatchJson ?? '{}'));
  } catch {
    patchObj = {};
  }

  const merged: DesignTokensConfig = sanitizeDesignTokens(
    patchObj,
    input.currentTokens
  );

  return {
    assistantSummary:
      typeof parsed?.assistantSummary === 'string'
        ? parsed.assistantSummary
        : 'Design-Tokens aktualisiert.',
    updatedTokens: merged,
    plannedOnly: false,
  };
}

export async function runDatabaseSchemaAiEdit(input: {
  siteId?: number;
  siteName: string;
  collections: Array<{ name: string; schemaJson: CollectionFieldSchema[] }>;
  instruction: string;
  interactionMode?: 'build' | 'plan';
}): Promise<{
  assistantSummary: string;
  collectionsToApply: Array<{
    name: string;
    schemaJson: CollectionFieldSchema[];
  }>;
  plannedOnly: boolean;
}> {
  const ai = await getGeminiClient(input.siteId);
  if (!ai) {
    throw new Error(
      'Kein gültiger Google Gemini API-Key hinterlegt. Bitte hinterlege einen gültigen Schlüssel unter Einstellungen → API-Keys oder nutze "DB-Schema-Paket laden (ZIP)" & "Importieren".'
    );
  }

  const mode = input.interactionMode === 'plan' ? 'plan' : 'build';
  const prompt = `Du bist die spezialisierte Datenbank-Architektur-KI für "${input.siteName}" (Cloud SQL / Collections).
Bestehende Collections:
${
  input.collections.length === 0
    ? 'Noch keine Collections vorhanden.'
    : input.collections
        .map(
          (c) =>
            `- ${c.name}: ${c.schemaJson
              .map((f) => {
                const ref = f.refCollection
                  ? ` -> ${f.refCollection}(${f.refLabelField || 'title'})`
                  : '';
                return `${f.name}:${f.type}${f.required ? '*' : ''}${ref}`;
              })
              .join(', ')}`
        )
        .join('\n')
}

WICHTIG: Bestehende Tabellen oder Felder dürfen NIEMALS gelöscht werden — nur neue Collections anlegen oder bestehende Collections additiv um neue Felder erweitern.
Erlaubte Feldtypen: text, number, boolean, date, json, select (mit optionalem options-Array), textarea, url, email, currency, image.
Optionale Referenz-Felder für Verknüpfungen: refCollection (Ziel-Collection in a-z0-9_) und refLabelField (Anzeigefeld, z. B. title oder name).

Anweisung des Nutzers:
${input.instruction}`;

  if (mode === 'plan') {
    try {
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction:
            'PLANUNGSMODUS: Beschreibe die neuen oder erweiterten Collections und Felder klar auf Deutsch. Ändere noch nichts.',
        },
      });
      return {
        assistantSummary: resp.text?.trim() || 'Datenbank-Vorschlag erstellt.',
        collectionsToApply: [],
        plannedOnly: true,
      };
    } catch (err) {
      throw new Error(formatSanitizedAiError(err, 'gemini', 'gemini-4-hydrogen'));
    }
  }

  let resp;
  try {
    resp = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: prompt,
      config: {
        systemInstruction:
          'Antworte ausschließlich als JSON gemäß Schema mit assistantSummary und collectionsToApply.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            assistantSummary: { type: Type.STRING },
            collectionsToApply: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  schemaJson: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        type: { type: Type.STRING },
                        required: { type: Type.BOOLEAN },
                        options: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                        },
                        refCollection: { type: Type.STRING },
                        refLabelField: { type: Type.STRING },
                      },
                      required: ['name', 'type', 'required'],
                    },
                  },
                },
                required: ['name', 'schemaJson'],
              },
            },
          },
          required: ['assistantSummary', 'collectionsToApply'],
        },
      },
    });
  } catch (err) {
    throw new Error(formatSanitizedAiError(err, 'gemini', 'gemini-4-hydrogen'));
  }

  const parsed = JSON.parse(
    (resp.text ?? '{}')
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim()
  );

  const allowedTypes = new Set([
    'text',
    'number',
    'boolean',
    'date',
    'json',
    'select',
    'textarea',
    'url',
    'email',
    'currency',
    'image',
  ]);
  const normalizeSlug = (val: unknown) =>
    String(val ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/(^_|_$)/g, '');

  const list = Array.isArray(parsed?.collectionsToApply)
    ? parsed.collectionsToApply.map((c: any) => ({
        name: normalizeSlug(c?.name ?? 'collection') || 'collection',
        schemaJson: Array.isArray(c?.schemaJson)
          ? c.schemaJson.map((f: any) => {
              const refCol =
                typeof f?.refCollection === 'string' && f.refCollection.trim()
                  ? normalizeSlug(f.refCollection)
                  : undefined;
              const refLabel =
                typeof f?.refLabelField === 'string' && f.refLabelField.trim()
                  ? normalizeSlug(f.refLabelField)
                  : undefined;
              const opts = Array.isArray(f?.options)
                ? Array.from(
                    new Set(
                      f.options
                        .map((o: unknown) => String(o ?? '').trim().slice(0, 120))
                        .filter(Boolean)
                    )
                  ).slice(0, 50)
                : undefined;
              return {
                name: normalizeSlug(f?.name ?? 'title') || 'title',
                type: (allowedTypes.has(f?.type) ? f.type : 'text') as CollectionFieldSchema['type'],
                required: Boolean(f?.required),
                ...(opts && opts.length > 0 ? { options: opts } : {}),
                ...(refCol ? { refCollection: refCol } : {}),
                ...(refLabel ? { refLabelField: refLabel } : {}),
              };
            })
          : [],
      }))
    : [];

  return {
    assistantSummary:
      typeof parsed?.assistantSummary === 'string'
        ? parsed.assistantSummary
        : 'Datenbank-Schema aktualisiert.',
    collectionsToApply: list.filter((c: any) => c.schemaJson.length > 0),
    plannedOnly: false,
  };
}


