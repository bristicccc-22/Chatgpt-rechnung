import type { CollectionFieldSchema } from '../db/schema.ts';

export interface AppendOnlyAuditReport {
  compliant: boolean;
  blockedReasons: string[];
  preservedFieldsCount: number;
  addedFieldsCount: number;
  newCollectionsCount: number;
  warnings: string[];
}

const FORBIDDEN_DESTRUCTIVE_KEYS = [
  'dropCollections',
  'deleteCollections',
  'removeCollections',
  'removeFields',
  'dropFields',
  'deleteFields',
  'deleteRecords',
  'truncateCollections',
  'truncate',
  'replaceSchema',
  'wipeExisting',
];

function isTypeCompatibleForAppendOnly(
  existingType: string,
  incomingType: string
): boolean {
  if (existingType === incomingType) return true;
  // Allow widening text <-> textarea or number <-> currency safely
  if (
    (existingType === 'text' && incomingType === 'textarea') ||
    (existingType === 'textarea' && incomingType === 'text') ||
    (existingType === 'number' && incomingType === 'currency') ||
    (existingType === 'currency' && incomingType === 'number')
  ) {
    return true;
  }
  return false;
}

/**
 * Hard server-side Append-Only Gate for JSON/ZIP module uploads:
 * - Blocks any destructive directive attempting to drop/delete collections, fields, or records.
 * - Blocks incompatible type mutations on existing fields.
 * - Guarantees existing collections and fields are strictly preserved and only additively extended.
 */
export function auditBundleAppendOnlyCompliance(params: {
  rawPayload: unknown;
  plannedCollections: Array<{
    name: string;
    schemaJson: CollectionFieldSchema[];
  }>;
  existingCollections: Array<{
    name: string;
    schemaJson: CollectionFieldSchema[];
  }>;
}): AppendOnlyAuditReport {
  const blockedReasons: string[] = [];
  const warnings: string[] = [];
  let preservedFieldsCount = 0;
  let addedFieldsCount = 0;
  let newCollectionsCount = 0;

  const inspectObjectForDestructiveDirectives = (
    obj: unknown,
    pathLabel: string
  ) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      obj.forEach((item, idx) =>
        inspectObjectForDestructiveDirectives(item, `${pathLabel}[${idx}]`)
      );
      return;
    }
    const rec = obj as Record<string, unknown>;
    for (const key of FORBIDDEN_DESTRUCTIVE_KEYS) {
      if (!(key in rec)) continue;
      const val = rec[key];
      const isTruthyDestructive =
        val === true ||
        (Array.isArray(val) && val.length > 0) ||
        (typeof val === 'string' && val.trim().length > 0);
      if (isTruthyDestructive) {
        blockedReasons.push(
          `Append-Only-Verstoß (${pathLabel}.${key}): Bestehende Datenbank-Tabellen, Felder oder Datensätze dürfen durch Modul-Uploads nicht gelöscht oder ersetzt werden.`
        );
      }
    }
    if (Array.isArray(rec.collections)) {
      inspectObjectForDestructiveDirectives(
        rec.collections,
        `${pathLabel}.collections`
      );
    }
    if (Array.isArray(rec.modules)) {
      inspectObjectForDestructiveDirectives(rec.modules, `${pathLabel}.modules`);
    }
  };

  inspectObjectForDestructiveDirectives(params.rawPayload, 'bundle');

  const existingByName = new Map(
    params.existingCollections.map((c) => [c.name.toLowerCase(), c])
  );

  for (const col of params.plannedCollections) {
    const existing = existingByName.get(col.name.toLowerCase());
    if (!existing) {
      newCollectionsCount += 1;
      addedFieldsCount += col.schemaJson.length;
      continue;
    }

    const existingFieldMap = new Map(
      existing.schemaJson.map((f) => [f.name.toLowerCase(), f])
    );
    const incomingFieldMap = new Map(
      col.schemaJson.map((f) => [f.name.toLowerCase(), f])
    );

    for (const curField of existing.schemaJson) {
      preservedFieldsCount += 1;
      const inc = incomingFieldMap.get(curField.name.toLowerCase());
      if (!inc) {
        warnings.push(
          `Collection "${existing.name}": Bestehendes Feld "${curField.name}" bleibt durch Append-Only-Schutz automatisch erhalten.`
        );
        continue;
      }
      if (!isTypeCompatibleForAppendOnly(curField.type, inc.type)) {
        blockedReasons.push(
          `Append-Only-Verstoß in Collection "${existing.name}": Feld "${curField.name}" hat Typ "${curField.type}" und darf nicht inkompatibel auf "${inc.type}" geändert werden.`
        );
      }
    }

    for (const incField of col.schemaJson) {
      if (!existingFieldMap.has(incField.name.toLowerCase())) {
        addedFieldsCount += 1;
      }
    }
  }

  return {
    compliant: blockedReasons.length === 0,
    blockedReasons,
    preservedFieldsCount,
    addedFieldsCount,
    newCollectionsCount,
    warnings,
  };
}

/**
 * Guards record DELETE mutations against erasing shared journal entries or finalized accounting documents.
 */
export function evaluateRecordDeleteGuard(params: {
  collectionName: string;
  recordData: Record<string, unknown>;
  statusField?: string;
}): { allowed: true } | { allowed: false; reason: string } {
  const normCol = params.collectionName.trim().toLowerCase();
  if (
    normCol === 'buchungs_journal' ||
    normCol === 'journal' ||
    normCol === 'document_sequences'
  ) {
    return {
      allowed: false,
      reason:
        'Journal-Einträge sind unveränderlich (Append-Only). Bitte erstelle stattdessen eine Storno-Gegenbuchung.',
    };
  }

  const statusKey = params.statusField || 'status';
  const rawStatus = String(params.recordData[statusKey] ?? '')
    .trim()
    .toLowerCase();
  const lockedStatuses = new Set([
    'finalisiert',
    'gebucht',
    'bezahlt',
    'storniert',
    'storno',
    'versendet',
    'signiert',
  ]);
  if (rawStatus && lockedStatuses.has(rawStatus)) {
    return {
      allowed: false,
      reason: `Datensatz mit Status „${rawStatus}“ ist festgeschrieben und darf nicht gelöscht werden. Korrekturen erfolgen ausschließlich per Storno-Gegenbuchung.`,
    };
  }

  return { allowed: true };
}
