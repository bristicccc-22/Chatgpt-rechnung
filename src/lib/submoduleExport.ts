import JSZip from 'jszip';
import type { DesignTokensConfig } from '../db/schema.ts';
import type {
  CollectionDto,
  MasterSnapshotDto,
  ModuleDto,
  RecordDto,
  SiteBundleDto,
} from './api.ts';

export function resolveClientHierarchyPath(
  mod: Pick<ModuleDto, 'id' | 'parentId' | 'slug' | 'submodulePath'>,
  allModules: Array<Pick<ModuleDto, 'id' | 'parentId' | 'slug'>>
): string {
  const chain: string[] = [];
  let cur: Pick<ModuleDto, 'id' | 'parentId' | 'slug'> | undefined = mod;
  let guard = 0;
  while (cur && guard < 10) {
    chain.unshift(cur.slug);
    cur = cur.parentId
      ? allModules.find((m) => m.id === cur!.parentId)
      : undefined;
    guard += 1;
  }
  if (chain.length === 0) return mod.submodulePath || `modules/${mod.slug}`;
  return `modules/${chain[0]}${chain
    .slice(1)
    .map((s) => `/submodules/${s}`)
    .join('')}`;
}

export function buildGitmodulesManifest(modules: ModuleDto[]): string {
  const withRepos = modules
    .filter((m) => m.repoUrl && m.repoUrl.trim().length > 0)
    .sort((a, b) =>
      resolveClientHierarchyPath(a, modules).localeCompare(
        resolveClientHierarchyPath(b, modules)
      )
    );
  if (withRepos.length === 0) {
    return '# Optional: Hinterlege bei Bedarf GitHub-Repo-URLs in den Modul-Einstellungen.\n';
  }
  return withRepos
    .map((m) => {
      const subPath = resolveClientHierarchyPath(m, modules);
      const branch = m.branch || 'main';
      return `[submodule "${subPath}"]\n\tpath = ${subPath}\n\turl = ${m.repoUrl.trim()}\n\tbranch = ${branch}`;
    })
    .join('\n\n');
}

const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SAFE_GIT_REPO_URL_RE =
  /^(?:https:\/\/[A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]{1,500}|git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]{1,300})$/;
const SAFE_SUBMODULE_PATH_RE = /^[A-Za-z0-9._/-]{1,300}$/;

/**
 * Strict POSIX single-quote shell escaping (safe against $(), ``, ;, |, &&, newlines).
 */
export function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function sanitizeCssTokenValue(
  rawValue: unknown,
  fallback = 'initial'
): string {
  if (typeof rawValue !== 'string') return fallback;
  const cleaned = rawValue
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned || cleaned.length > 200) return fallback;
  if (
    /[;{}\\]/.test(cleaned) ||
    /<\/?style/i.test(cleaned) ||
    /url\s*\(/i.test(cleaned) ||
    /expression\s*\(/i.test(cleaned) ||
    /@import/i.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

export function buildSafeGitSubmoduleSetupScript(params: {
  siteName: string;
  moduleName: string;
  branch?: string | null;
  repoUrl?: string | null;
  hierarchyPath: string;
}): string {
  const safeSiteComment = String(params.siteName ?? '')
    .replace(/[\r\n\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, 120);
  const safeModComment = String(params.moduleName ?? '')
    .replace(/[\r\n\u0000-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, 120);

  const rawRepoUrl = String(params.repoUrl ?? '').trim();
  if (!rawRepoUrl) {
    return `#!/usr/bin/env bash\n# Kein externes GitHub-Repo hinterlegt – dieses ZIP enthält das komplette Modul-Paket lokal.\n`;
  }

  const rawBranch = String(params.branch ?? 'main').trim() || 'main';
  const rawPath = String(params.hierarchyPath ?? '').trim();

  const branchValid =
    SAFE_GIT_BRANCH_RE.test(rawBranch) &&
    !rawBranch.startsWith('-') &&
    !rawBranch.includes('..');
  const repoValid =
    SAFE_GIT_REPO_URL_RE.test(rawRepoUrl) &&
    !rawRepoUrl.startsWith('-') &&
    !/[\s'"`$\\;|&<>]/.test(rawRepoUrl);
  const pathValid =
    SAFE_SUBMODULE_PATH_RE.test(rawPath) &&
    !rawPath.startsWith('-') &&
    !rawPath.startsWith('/') &&
    !rawPath.includes('..');

  if (!branchValid || !repoValid || !pathValid) {
    return `#!/usr/bin/env bash\n# Submodul-Einbindung übersprungen: Ungültige Zeichen in Branch, Repo-URL oder Pfad erkannt.\n`;
  }

  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `# Submodul-Einbindung für ${safeSiteComment} -> ${safeModComment}`,
    `git submodule add -b ${shellSingleQuote(rawBranch)} -- ${shellSingleQuote(rawRepoUrl)} ${shellSingleQuote(rawPath)}`,
    'git submodule update --init --recursive',
    '',
  ].join('\n');
}

export function buildDesignTokensCss(tokens: DesignTokensConfig): string {
  const v = (val: unknown, fallback: string) =>
    sanitizeCssTokenValue(val, fallback);
  return `:root {
  --fc-bg: ${v(tokens.colors.background, '#ffffff')};
  --fc-surface: ${v(tokens.colors.surface, '#f8fafc')};
  --fc-border: ${v(tokens.colors.border, '#e2e8f0')};
  --fc-text: ${v(tokens.colors.text, '#0f172a')};
  --fc-muted: ${v(tokens.colors.mutedText, '#64748b')};
  --fc-primary: ${v(tokens.colors.primary, '#0f172a')};
  --fc-accent: ${v(tokens.colors.accent, '#0284c7')};
  --fc-space-unit: ${v(tokens.spacing.unit, '4px')};
  --fc-pad: ${v(tokens.spacing.containerPadding, '24px')};
  --fc-section-gap: ${v(tokens.spacing.sectionGap, '32px')};
  --fc-card-pad: ${v(tokens.spacing.cardPadding, '20px')};
  --fc-radius-sm: ${v(tokens.radii.sm, '6px')};
  --fc-radius-md: ${v(tokens.radii.md, '10px')};
  --fc-radius-lg: ${v(tokens.radii.lg, '16px')};
  --fc-font-display: ${v(tokens.typography.displayFont, 'sans-serif')};
  --fc-font-body: ${v(tokens.typography.bodyFont, 'sans-serif')};
  --fc-font-mono: ${v(tokens.typography.monoFont, 'monospace')};
}
`;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function buildModuleBundleJson(
  siteName: string,
  mod: ModuleDto,
  bundle?: SiteBundleDto,
  metaPrompt?: string
): Record<string, unknown> {
  const hierarchyPath = bundle
    ? resolveClientHierarchyPath(mod, bundle.modules)
    : mod.submodulePath || `modules/${mod.slug}`;

  const rawBound = mod.stateJson.boundCollection?.trim();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const boundCol =
    bundle && rawBound
      ? bundle.collections.find(
          (c) =>
            c.name === rawBound ||
            c.name.toLowerCase() === rawBound.toLowerCase() ||
            norm(c.name) === norm(rawBound)
        )
      : undefined;

  return {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'module' as const,
    exportedAt: new Date().toISOString(),
    siteName,
    ...(metaPrompt ? { latestMetaPrompt: metaPrompt } : {}),
    ...(bundle ? { designTokens: bundle.site.designTokens } : {}),
    collections: boundCol
      ? [{ name: boundCol.name, schemaJson: boundCol.schemaJson }]
      : [],
    modules: [
      {
        id: mod.id,
        name: mod.name,
        slug: mod.slug,
        parentNameOrSlug:
          bundle && mod.parentId
            ? bundle.modules.find((m) => m.id === mod.parentId)?.name ?? null
            : null,
        moduleType: mod.moduleType,
        executionLayer: mod.executionLayer,
        frontendVisible: mod.frontendVisible,
        aiProvider: mod.aiProvider,
        aiModel: mod.aiModel,
        repoUrl: mod.repoUrl,
        externalAppUrl: mod.externalAppUrl,
        submodulePath: hierarchyPath,
        ...(metaPrompt ? { latestMetaPrompt: metaPrompt } : {}),
        stateJson: mod.stateJson,
      },
    ],
  };
}

export function buildMasterBundleJson(
  bundle: SiteBundleDto
): Record<string, unknown> {
  return {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'master' as const,
    exportedAt: new Date().toISOString(),
    site: {
      id: bundle.site.id,
      name: bundle.site.name,
      slug: bundle.site.slug,
      domain: bundle.site.domain,
      description: bundle.site.description,
      systemPrompt: bundle.site.systemPrompt,
    },
    designTokens: bundle.site.designTokens,
    collections: bundle.collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
    modules: bundle.modules.map((m) => ({
      id: m.id,
      name: m.name,
      slug: m.slug,
      parentNameOrSlug: m.parentId
        ? bundle.modules.find((p) => p.id === m.parentId)?.name ?? null
        : null,
      moduleType: m.moduleType,
      executionLayer: m.executionLayer,
      frontendVisible: m.frontendVisible,
      aiProvider: m.aiProvider,
      aiModel: m.aiModel,
      repoUrl: m.repoUrl,
      externalAppUrl: m.externalAppUrl,
      submodulePath: resolveClientHierarchyPath(m, bundle.modules),
      stateJson: m.stateJson,
    })),
    frozenCoreSummaries: bundle.frozenCoreSummaries
      .filter((s) => s.status === 'approved')
      .map((s) => s.summaryText),
  };
}

export async function downloadModuleSubmoduleZip(
  siteName: string,
  mod: ModuleDto,
  metaPrompt: string,
  bundle?: SiteBundleDto
) {
  const zip = new JSZip();
  const hierarchyPath = bundle
    ? resolveClientHierarchyPath(mod, bundle.modules)
    : mod.submodulePath || `modules/${mod.slug}`;

  const internalBriefing =
    typeof mod.stateJson.latestMetaPrompt === 'string' &&
    mod.stateJson.latestMetaPrompt.trim()
      ? mod.stateJson.latestMetaPrompt.trim()
      : undefined;

  const moduleBundlePayload = buildModuleBundleJson(
    siteName,
    mod,
    bundle,
    internalBriefing
  );

  zip.file('frozen-core-bundle.json', JSON.stringify(moduleBundlePayload, null, 2));
  zip.file(
    'module.json',
    JSON.stringify(
      {
        name: mod.name,
        slug: mod.slug,
        moduleType: mod.moduleType,
        executionLayer: mod.executionLayer,
        frontendVisible: mod.frontendVisible,
        aiProvider: mod.aiProvider,
        aiModel: mod.aiModel,
        repoUrl: mod.repoUrl,
        externalAppUrl: mod.externalAppUrl,
        submodulePath: hierarchyPath,
        branch: mod.branch,
        commitHash: mod.commitHash,
        stateJson: mod.stateJson,
        handoffLog: mod.handoffLog,
      },
      null,
      2
    )
  );
  zip.file('AI_STUDIO_META_PROMPT.md', metaPrompt);
  if (bundle) {
    zip.file('design-tokens.css', buildDesignTokensCss(bundle.site.designTokens));
  }

  const setupScript = buildSafeGitSubmoduleSetupScript({
    siteName,
    moduleName: mod.name,
    branch: mod.branch,
    repoUrl: mod.repoUrl,
    hierarchyPath,
  });
  zip.file('git-submodule-setup.sh', setupScript);
  const blob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(blob, `${mod.slug}-ai-studio-paket.zip`);
}

export async function downloadMasterSnapshotZip(
  siteSlug: string,
  snapshot: MasterSnapshotDto
) {
  const zip = new JSZip();
  zip.file(
    'frozen-core-bundle.json',
    JSON.stringify(snapshot.snapshotJson, null, 2)
  );
  zip.file('AI_STUDIO_MASTER_PROMPT.md', snapshot.masterPromptMarkdown);
  zip.file(
    'design-tokens.css',
    buildDesignTokensCss(snapshot.snapshotJson.designTokens)
  );
  zip.file(
    '.gitmodules',
    snapshot.gitmodulesText ||
      '# Keine GitHub-Submodul-URLs hinterlegt.\n'
  );

  for (const mod of snapshot.snapshotJson.modules) {
    const folderPath = String(mod.submodulePath || `modules/${mod.slug}`);
    zip.file(`${folderPath}/module.json`, JSON.stringify(mod, null, 2));
    if (typeof mod.latestMetaPrompt === 'string' && mod.latestMetaPrompt.trim()) {
      zip.file(
        `${folderPath}/AI_STUDIO_META_PROMPT.md`,
        mod.latestMetaPrompt
      );
    }
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(blob, `${siteSlug}-master-ki-paket.zip`);
}

export async function downloadDesignBundleZip(
  siteName: string,
  siteSlug: string,
  tokens: DesignTokensConfig
) {
  const zip = new JSZip();
  const prompt = `# Design-System Meta-Prompt: ${siteName}

Bearbeite dieses Design-System (z. B. in Google AI Studio) und gib am Ende ein gültiges JSON im Format \`frozen-core-bundle/v1\` zurück, damit die Änderungen per Datei-Upload direkt übernommen werden können.

## Aktuelle Design-Tokens
\`\`\`json
${JSON.stringify(tokens, null, 2)}
\`\`\`

## Rückgabe-Beispiel für Re-Import:
\`\`\`json
{
  "schemaVersion": "frozen-core-bundle/v1",
  "bundleType": "design",
  "designTokens": {
    "colors": {
      "primary": "#0F172A",
      "accent": "#0284C7"
    },
    "moduleContract": "..."
  }
}
\`\`\`
`;

  zip.file(
    'design-tokens.json',
    JSON.stringify(
      {
        schemaVersion: 'frozen-core-bundle/v1',
        bundleType: 'design',
        designTokens: tokens,
      },
      null,
      2
    )
  );
  zip.file('design-tokens.css', buildDesignTokensCss(tokens));
  zip.file('module-contract.md', tokens.moduleContract);
  zip.file('AI_STUDIO_META_PROMPT.md', prompt);

  const blob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(blob, `${siteSlug}-design-paket.zip`);
}

export async function downloadDatabaseBundleZip(
  siteName: string,
  siteSlug: string,
  collections: CollectionDto[],
  records: RecordDto[]
) {
  const zip = new JSZip();
  const schemaPayload = {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'database' as const,
    collections: collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
  };

  const recordsPayload = {
    collections: collections.map((c) => ({
      name: c.name,
      records: records
        .filter((r) => r.collectionId === c.id)
        .map((r) => r.dataJson),
    })),
  };

  const prompt = `# Datenbank-Schema Meta-Prompt: ${siteName}

Erweitere oder entwirf Collections (Cloud SQL) für diese Anwendung. Bestehende Tabellen/Felder bleiben beim Import immer erhalten (rein additiv).
Erlaubte Feldtypen: \`text\`, \`number\`, \`boolean\`, \`date\`, \`json\`, \`select\` (mit \`"options": ["..."]\`), \`textarea\`, \`url\`, \`email\`, \`currency\`, \`image\`.
Optionale Referenz-Metadaten pro Feld für Verknüpfungen: \`"refCollection"\` (Name der Ziel-Collection) und \`"refLabelField"\` (Anzeigefeld, z. B. \`"title"\` oder \`"name"\`).

## Bestehende Collections
\`\`\`json
${JSON.stringify(schemaPayload.collections, null, 2)}
\`\`\`

## Rückgabe-Format für 1-Klick-Re-Import:
\`\`\`json
{
  "schemaVersion": "frozen-core-bundle/v1",
  "bundleType": "database",
  "collections": [
    {
      "name": "beispiel_tabelle",
      "schemaJson": [
        { "name": "titel", "type": "text", "required": true },
        { "name": "betrag", "type": "number", "required": false },
        { "name": "kunde_id", "type": "number", "required": false, "refCollection": "kunden", "refLabelField": "name" }
      ],
      "seedRecords": []
    }
  ]
}
\`\`\`
`;

  zip.file('collections-schema.json', JSON.stringify(schemaPayload, null, 2));
  zip.file('database-records.json', JSON.stringify(recordsPayload, null, 2));
  zip.file('AI_STUDIO_META_PROMPT.md', prompt);

  const blob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(blob, `${siteSlug}-datenbank-paket.zip`);
}

export async function downloadFullSiteZip(bundle: SiteBundleDto) {
  const zip = new JSZip();
  zip.file('.gitmodules', buildGitmodulesManifest(bundle.modules));
  zip.file(
    'frozen-core-bundle.json',
    JSON.stringify(
      {
        schemaVersion: 'frozen-core-bundle/v1',
        bundleType: 'master',
        site: bundle.site,
        designTokens: bundle.site.designTokens,
        modules: bundle.modules.map((m) => ({
          ...m,
          submodulePath: resolveClientHierarchyPath(m, bundle.modules),
        })),
        collections: bundle.collections,
        frozenCoreSummaries: bundle.frozenCoreSummaries.filter(
          (s) => s.status === 'approved'
        ),
      },
      null,
      2
    )
  );

  for (const mod of bundle.modules) {
    const folderPath = resolveClientHierarchyPath(mod, bundle.modules);
    zip.file(
      `${folderPath}/module.json`,
      JSON.stringify(
        {
          name: mod.name,
          slug: mod.slug,
          moduleType: mod.moduleType,
          executionLayer: mod.executionLayer,
          frontendVisible: mod.frontendVisible,
          aiProvider: mod.aiProvider,
          aiModel: mod.aiModel,
          repoUrl: mod.repoUrl,
          externalAppUrl: mod.externalAppUrl,
          submodulePath: folderPath,
          stateJson: mod.stateJson,
          handoffLog: mod.handoffLog,
        },
        null,
        2
      )
    );
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  triggerDownload(blob, `${bundle.site.slug}-frozen-core.zip`);
}

function extractLastJsonFromMarkdown(mdText: string): unknown {
  const matches = [...mdText.matchAll(/```json\s*([\s\S]*?)```/gi)];
  if (matches.length === 0) {
    throw new Error(
      'In der Markdown-Datei wurde kein ```json ... ``` Block gefunden.'
    );
  }
  const lastBlock = matches[matches.length - 1][1].trim();
  return JSON.parse(lastBlock);
}

export async function parseUploadedBundleFile(file: File): Promise<unknown> {
  const lower = file.name.toLowerCase();

  if (lower.endsWith('.zip')) {
    const MAX_ZIP_FILE_BYTES = 1 * 1024 * 1024; // 1 MB per entry
    const MAX_ZIP_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MB total decompressed
    const zip = await JSZip.loadAsync(file);
    let totalBytesRead = 0;

    const readEntryTextSafely = async (entry: JSZip.JSZipObject): Promise<string> => {
      const bytes = await entry.async('uint8array');
      if (bytes.byteLength > MAX_ZIP_FILE_BYTES) {
        throw new Error(
          `ZIP-Eintrag "${entry.name}" überschreitet das Limit von 1 MB.`
        );
      }
      totalBytesRead += bytes.byteLength;
      if (totalBytesRead > MAX_ZIP_TOTAL_BYTES) {
        throw new Error(
          'ZIP-Archiv überschreitet das Dekompressions-Limit von 10 MB.'
        );
      }
      return new TextDecoder('utf-8').decode(bytes);
    };

    const readJsonIfPresent = async (names: string[]) => {
      for (const n of names) {
        const entry =
          zip.file(n) ||
          Object.values(zip.files).find((f) => !f.dir && f.name.endsWith(`/${n}`));
        if (entry) {
          return JSON.parse(await readEntryTextSafely(entry));
        }
      }
      return undefined;
    };

    const readTextIfPresent = async (names: string[]) => {
      for (const n of names) {
        const entry =
          zip.file(n) ||
          Object.values(zip.files).find((f) => !f.dir && f.name.endsWith(`/${n}`));
        if (entry) {
          return await readEntryTextSafely(entry);
        }
      }
      return undefined;
    };

    const bundleJson = await readJsonIfPresent([
      'frozen-core-bundle.json',
      'master-snapshot.json',
      'frozen-core-tree.json',
    ]);
    const moduleJson = await readJsonIfPresent(['module.json']);
    const designTokensJson = await readJsonIfPresent(['design-tokens.json']);
    const collectionsSchemaJson = await readJsonIfPresent([
      'collections-schema.json',
      'collections.json',
      'required-collections.json',
    ]);
    const databaseRecordsJson = await readJsonIfPresent([
      'database-records.json',
    ]);
    const metaPromptMd = await readTextIfPresent([
      'AI_STUDIO_META_PROMPT.md',
      'AI_STUDIO_MASTER_PROMPT.md',
      'meta-prompt.md',
    ]);

    if (
      !bundleJson &&
      !moduleJson &&
      !designTokensJson &&
      !collectionsSchemaJson
    ) {
      throw new Error(
        'Im ZIP-Archiv wurde keine erkannte JSON-Datei (z. B. frozen-core-bundle.json, module.json, design-tokens.json oder collections-schema.json) gefunden.'
      );
    }

    return {
      bundleJson,
      moduleJson,
      designTokensJson,
      collectionsSchemaJson,
      databaseRecordsJson,
      metaPromptMd,
    };
  }

  const text = await file.text();
  if (lower.endsWith('.md') || lower.endsWith('.txt')) {
    const extracted = extractLastJsonFromMarkdown(text);
    return {
      ...(typeof extracted === 'object' && extracted ? extracted : {}),
      metaPromptMd: text,
    };
  }

  return JSON.parse(text);
}

export function parsePastedBundleText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Bitte zuerst einen JSON-Text einfügen.');
  }
  if (/```json/i.test(trimmed)) {
    try {
      return extractLastJsonFromMarkdown(trimmed);
    } catch {
      throw new Error(
        'Der eingefügte ```json ... ``` Block enthält kein gültiges JSON.'
      );
    }
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(
      'Ungültiges JSON-Format. Bitte prüfe Klammern, Anführungszeichen und Kommas.'
    );
  }
}

export const parseUploadedModuleFile = parseUploadedBundleFile;
