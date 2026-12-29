import {
  api,
  type BundleImportPreviewDto,
  type ModuleDto,
  type SiteBundleDto,
} from './api.ts';

export type BundleImportScope = 'master' | 'module' | 'design' | 'database';

export interface BundleImportAppliedSummary {
  updatedDesign: boolean;
  createdCollections: string[];
  extendedCollections: string[];
  insertedRecords: number;
  createdModules: number[];
  updatedModules: number[];
}

export interface PreparedBundleImport {
  fileName: string;
  payload: unknown;
  preview: BundleImportPreviewDto;
  targetModuleId: number | null;
  scope: BundleImportScope;
}

export function normalizeAppliedSummary(
  raw?: Record<string, unknown> | null
): BundleImportAppliedSummary {
  return {
    updatedDesign: Boolean(raw?.updatedDesign),
    createdCollections: Array.isArray(raw?.createdCollections)
      ? raw.createdCollections.filter((x): x is string => typeof x === 'string')
      : [],
    extendedCollections: Array.isArray(raw?.extendedCollections)
      ? raw.extendedCollections.filter((x): x is string => typeof x === 'string')
      : [],
    insertedRecords:
      typeof raw?.insertedRecords === 'number' ? raw.insertedRecords : 0,
    createdModules: Array.isArray(raw?.createdModules)
      ? raw.createdModules.filter((x): x is number => typeof x === 'number')
      : [],
    updatedModules: Array.isArray(raw?.updatedModules)
      ? raw.updatedModules.filter((x): x is number => typeof x === 'number')
      : [],
  };
}

export async function prepareBundleFileImport(
  token: string,
  siteId: number,
  file: File,
  options: { targetModuleId: number | null; scope: BundleImportScope }
): Promise<PreparedBundleImport> {
  const { parseUploadedBundleFile } = await import('./submoduleExport.ts');
  const payload = await parseUploadedBundleFile(file);
  const dryRunRes = await api.importBundle(token, siteId, payload, {
    dryRun: true,
    targetModuleId: options.targetModuleId,
    scope: options.scope,
  });
  return {
    fileName: file.name,
    payload,
    preview: dryRunRes.preview,
    targetModuleId: options.targetModuleId,
    scope: options.scope,
  };
}

export async function prepareBundleJsonImport(
  token: string,
  siteId: number,
  rawText: string,
  options: { targetModuleId: number | null; scope: BundleImportScope }
): Promise<PreparedBundleImport> {
  const { parsePastedBundleText } = await import('./submoduleExport.ts');
  const payload = parsePastedBundleText(rawText);
  const dryRunRes = await api.importBundle(token, siteId, payload, {
    dryRun: true,
    targetModuleId: options.targetModuleId,
    scope: options.scope,
  });
  return {
    fileName: 'Zwischenablage (JSON)',
    payload,
    preview: dryRunRes.preview,
    targetModuleId: options.targetModuleId,
    scope: options.scope,
  };
}

export async function applyPreparedBundleImport(
  token: string,
  siteId: number,
  prepared: PreparedBundleImport
): Promise<{
  preview: BundleImportPreviewDto;
  applied: BundleImportAppliedSummary;
}> {
  const res = await api.importBundle(token, siteId, prepared.payload, {
    dryRun: false,
    targetModuleId: prepared.targetModuleId,
    scope: prepared.scope,
  });
  return {
    preview: res.preview,
    applied: normalizeAppliedSummary(res.applied),
  };
}

export function formatBundleImportFeedback(
  applied: BundleImportAppliedSummary
): string {
  const parts: string[] = [];
  if (applied.createdModules.length > 0) {
    parts.push(
      `${applied.createdModules.length} ${applied.createdModules.length === 1 ? 'Modul' : 'Module'} erstellt`
    );
  }
  if (applied.updatedModules.length > 0) {
    parts.push(
      `${applied.updatedModules.length} ${applied.updatedModules.length === 1 ? 'Modul' : 'Module'} aktualisiert`
    );
  }
  if (applied.createdCollections.length > 0) {
    parts.push(
      `${applied.createdCollections.length} ${applied.createdCollections.length === 1 ? 'Collection' : 'Collections'} erstellt`
    );
  }
  if (applied.extendedCollections.length > 0) {
    parts.push(
      `${applied.extendedCollections.length} ${applied.extendedCollections.length === 1 ? 'Collection' : 'Collections'} erweitert`
    );
  }
  if (applied.insertedRecords > 0) {
    parts.push(
      `${applied.insertedRecords} ${applied.insertedRecords === 1 ? 'Datensatz' : 'Datensätze'} importiert`
    );
  }
  if (applied.updatedDesign) {
    parts.push('Design-Tokens aktualisiert');
  }
  if (parts.length === 0) {
    return 'Bundle-Import abgeschlossen (keine neuen Änderungen erforderlich).';
  }
  return `Bundle-Import erfolgreich: ${parts.join(', ')}.`;
}

export function resolvePostImportSelection(
  nextBundle: SiteBundleDto,
  applied: BundleImportAppliedSummary
): { rootId: number; moduleId: number } | null {
  const featureMods = nextBundle.modules.filter(
    (m) => m.moduleType === 'feature'
  );

  const resolveRootId = (mod: ModuleDto): number => {
    let cur: ModuleDto | undefined = mod;
    let safety = 0;
    while (
      cur?.parentId !== null &&
      cur?.parentId !== undefined &&
      safety < 10
    ) {
      const parent = featureMods.find((m) => m.id === cur!.parentId);
      if (!parent) break;
      cur = parent;
      safety += 1;
    }
    return cur?.id ?? mod.id;
  };

  // Prefer the first newly created root module, then any newly created module, then updated modules
  const createdMods = applied.createdModules
    .map((id) => featureMods.find((m) => m.id === id))
    .filter((m): m is ModuleDto => Boolean(m));

  const createdRoot = createdMods.find((m) => m.parentId === null);
  if (createdRoot) {
    return { rootId: createdRoot.id, moduleId: createdRoot.id };
  }

  if (createdMods[0]) {
    return {
      rootId: resolveRootId(createdMods[0]),
      moduleId: createdMods[0].id,
    };
  }

  const updatedMods = applied.updatedModules
    .map((id) => featureMods.find((m) => m.id === id))
    .filter((m): m is ModuleDto => Boolean(m));

  if (updatedMods[0]) {
    return {
      rootId: resolveRootId(updatedMods[0]),
      moduleId: updatedMods[0].id,
    };
  }

  return null;
}
