import * as fs from 'fs';
import * as path from 'path';
import { computeFileHash } from '../cache/HashCache';
import { readMetadataRootUuidFile } from '../xml/MetadataRootUuidReader';
import { readSupportProjectState } from './SupportProjectState';
import {
  canonicalSupportRel,
  isSupportInternalRel,
  isTextSupportFile,
  normalizeSupportRel,
  supportFileKind,
  supportObjectKeyFromCanonicalRel,
  supportObjectLabel,
} from './SupportTarget';

export type SupportMergeAction =
  | 'noop'
  | 'write'
  | 'delete'
  | 'conflict-write'
  | 'conflict-delete'
  | 'skip-removed';

export type SupportMergeChoice = 'take-vendor' | 'keep-own' | 'merge';
export type SupportMergeConflictKind = 'modified' | 'added' | 'deleted-by-vendor' | 'deleted-locally';

const SUPPORT_MERGE_ACTIONS: ReadonlySet<string> = new Set([
  'noop',
  'write',
  'delete',
  'conflict-write',
  'conflict-delete',
  'skip-removed',
]);

export interface SupportMergePlanEntry {
  /** Путь записи в проекте (относительно configRoot, POSIX). */
  readonly rel: string;
  readonly canonicalRel: string;
  readonly objectKey: string;
  readonly objectLabel: string;
  readonly kind: ReturnType<typeof supportFileKind>;
  readonly action: SupportMergeAction;
  readonly conflict: boolean;
  readonly canMerge: boolean;
  /** Файл отличается от текущей копии поставщика только локальной правкой (режим сравнения). */
  readonly localOnly?: boolean;
  readonly conflictKind?: SupportMergeConflictKind;
  readonly baseHash: string | null;
  readonly localHash: string | null;
  readonly vendorHash: string | null;
  readonly baseRel?: string;
  readonly targetRel?: string;
  readonly localRel?: string;
}

export interface SupportMergePlanObjectSummary {
  readonly objectKey: string;
  readonly objectLabel: string;
  readonly changes: number;
  readonly conflicts: number;
}

export interface SupportMergePlan {
  readonly version: 1;
  readonly configRoot: string;
  readonly baseXmlDir: string;
  readonly targetXmlDir: string;
  readonly oldVendorCf: string;
  readonly newVendorCf: string;
  readonly vendorName: string;
  readonly baseVersion: string;
  readonly targetVersion: string;
  readonly workDir?: string;
  readonly entries: readonly SupportMergePlanEntry[];
  readonly conflicts: readonly SupportMergePlanEntry[];
  readonly autoChanges: readonly SupportMergePlanEntry[];
  readonly skippedRemoved: readonly SupportMergePlanEntry[];
  readonly objects: readonly SupportMergePlanObjectSummary[];
}

export interface PlanSupportUpdateOptions {
  readonly configRoot: string;
  readonly baseXmlDir: string;
  readonly targetXmlDir: string;
  readonly oldVendorCf: string;
  readonly newVendorCf: string;
  readonly vendorName: string;
  readonly baseVersion: string;
  readonly targetVersion: string;
  readonly workDir?: string;
  /** Включать файлы, изменённые только локально относительно копии поставщика (режим сравнения). */
  readonly includeLocalDifferences?: boolean;
}

interface TreeFile {
  readonly rel: string;
  readonly canonicalRel: string;
  readonly hash: string;
}

function walkFiles(root: string, relDir = '', out: string[] = []): string[] {
  const dir = relDir ? path.join(root, relDir) : root;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === '.onecdev') {
        continue;
      }
      walkFiles(root, rel, out);
    } else if (entry.isFile()) {
      const normalized = normalizeSupportRel(rel);
      if (!isSupportInternalRel(normalized)) {
        out.push(normalized);
      }
    }
  }
  return out;
}

function collectTree(root: string): Map<string, TreeFile> {
  const result = new Map<string, TreeFile>();
  for (const rel of walkFiles(root).sort((left, right) => left.localeCompare(right))) {
    const fullPath = path.join(root, rel);
    /* c8 ignore next 3 -- гонка удаления файла между обходом и чтением */
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    const canonicalRel = canonicalSupportRel(rel);
    if (!result.has(canonicalRel)) {
      result.set(canonicalRel, { rel, canonicalRel, hash: computeFileHash(fullPath) });
    }
  }
  return result;
}

function strictness(code: number): number {
  if (code === 0) {
    return 3;
  }
  if (code === 1) {
    return 2;
  }
  if (code === 2) {
    return 1;
  }
  return 3;
}

function isObjectXmlFile(canonicalRel: string): boolean {
  if (canonicalRel.toLowerCase() === 'configuration.xml') {
    return true;
  }
  const parts = canonicalRel.split('/');
  return parts.length === 2 && parts[1].toLowerCase().endsWith('.xml');
}

function collectRemovedObjectKeys(
  configRoot: string,
  trees: readonly { readonly dir: string; readonly files: ReadonlyMap<string, TreeFile> }[]
): Set<string> {
  const state = readSupportProjectState(configRoot);
  if (!state) {
    return new Set();
  }
  const bestByUuid = new Map<string, { code: number; rank: number }>();
  for (const record of state.document.records) {
    const rank = strictness(record.code);
    const previous = bestByUuid.get(record.uuid);
    if (!previous || rank > previous.rank) {
      bestByUuid.set(record.uuid, { code: record.code, rank });
    }
  }
  const removed = new Set<string>();
  // XML объекта может быть удалён локально (или отсутствовать локально и
  // появиться в новой поставке) — uuid берём из любой из трёх версий, чтобы
  // снятый с поддержки объект не получил изменений поставщика.
  for (const tree of trees) {
    for (const file of tree.files.values()) {
      if (!isObjectXmlFile(file.canonicalRel)) {
        continue;
      }
      const uuid = readMetadataRootUuidFile(path.join(tree.dir, file.rel));
      if (!uuid || bestByUuid.get(uuid)?.code !== 2) {
        continue;
      }
      removed.add(file.canonicalRel.toLowerCase() === 'configuration.xml'
        ? ''
        : supportObjectKeyFromCanonicalRel(file.canonicalRel));
    }
  }
  return removed;
}

function decideEntry(input: {
  canonicalRel: string;
  projectRel: string;
  base: TreeFile | undefined;
  target: TreeFile | undefined;
  local: TreeFile | undefined;
  removed: boolean;
  includeLocalDifferences: boolean;
}): SupportMergePlanEntry | undefined {
  const { base, target, local, removed, canonicalRel, projectRel, includeLocalDifferences } = input;
  const baseHash = base?.hash ?? null;
  const vendorHash = target?.hash ?? null;
  const localHash = local?.hash ?? null;
  const localChanged = localHash !== baseHash;
  if (vendorHash === baseHash) {
    if (!includeLocalDifferences || !localChanged) {
      return undefined;
    }
    const objectKey = supportObjectKeyFromCanonicalRel(canonicalRel);
    return {
      rel: projectRel,
      canonicalRel,
      objectKey,
      objectLabel: supportObjectLabel(objectKey),
      kind: supportFileKind(canonicalRel),
      action: 'noop',
      conflict: false,
      canMerge: false,
      localOnly: true,
      baseHash,
      localHash,
      vendorHash,
      ...(base ? { baseRel: base.rel } : {}),
      ...(target ? { targetRel: target.rel } : {}),
      ...(local ? { localRel: local.rel } : {}),
    };
  }
  const objectKey = supportObjectKeyFromCanonicalRel(canonicalRel);
  const baseFields = {
    rel: projectRel,
    canonicalRel,
    objectKey,
    objectLabel: supportObjectLabel(objectKey),
    kind: supportFileKind(canonicalRel),
    baseHash,
    localHash,
    vendorHash,
    ...(base ? { baseRel: base.rel } : {}),
    ...(target ? { targetRel: target.rel } : {}),
    ...(local ? { localRel: local.rel } : {}),
  };
  if (removed) {
    return {
      ...baseFields,
      action: 'skip-removed',
      conflict: false,
      canMerge: false,
    };
  }
  if (!localChanged) {
    return {
      ...baseFields,
      action: vendorHash === null ? 'delete' : 'write',
      conflict: false,
      canMerge: false,
    };
  }
  if (localHash === vendorHash) {
    return undefined;
  }
  if (localHash === null) {
    return {
      ...baseFields,
      action: 'conflict-write',
      conflict: true,
      canMerge: false,
      conflictKind: 'deleted-locally',
    };
  }
  if (vendorHash === null) {
    return {
      ...baseFields,
      action: 'conflict-delete',
      conflict: true,
      canMerge: false,
      conflictKind: 'deleted-by-vendor',
    };
  }
  const canMerge = isTextSupportFile(canonicalRel) && baseHash !== null;
  return {
    ...baseFields,
    action: 'conflict-write',
    conflict: true,
    canMerge,
    conflictKind: baseHash === null ? 'added' : 'modified',
  };
}

function summarizeObjects(entries: readonly SupportMergePlanEntry[]): SupportMergePlanObjectSummary[] {
  const byKey = new Map<string, { changes: number; conflicts: number }>();
  for (const entry of entries) {
    if (entry.action === 'skip-removed') {
      continue;
    }
    const current = byKey.get(entry.objectKey) ?? { changes: 0, conflicts: 0 };
    current.changes += 1;
    if (entry.conflict) {
      current.conflicts += 1;
    }
    byKey.set(entry.objectKey, current);
  }
  return [...byKey.entries()]
    .map(([objectKey, counts]) => ({
      objectKey,
      objectLabel: supportObjectLabel(objectKey),
      changes: counts.changes,
      conflicts: counts.conflicts,
    }))
    .sort((left, right) => left.objectLabel.localeCompare(right.objectLabel));
}

/**
 * Трёхсторонний план обновления: base — старая версия поставщика, target —
 * новая версия поставщика, local — проект. Объекты, снятые с поддержки
 * (`code=2` в `.bin`), не получают изменений поставщика.
 */
export function planSupportUpdate(options: PlanSupportUpdateOptions): SupportMergePlan {
  const baseFiles = collectTree(options.baseXmlDir);
  const targetFiles = collectTree(options.targetXmlDir);
  const localFiles = collectTree(options.configRoot);
  const removedObjects = collectRemovedObjectKeys(options.configRoot, [
    { dir: options.configRoot, files: localFiles },
    { dir: options.baseXmlDir, files: baseFiles },
    { dir: options.targetXmlDir, files: targetFiles },
  ]);
  const keys = [...new Set([...baseFiles.keys(), ...targetFiles.keys(), ...localFiles.keys()])]
    .sort((left, right) => left.localeCompare(right));
  const entries: SupportMergePlanEntry[] = [];
  for (const canonicalRel of keys) {
    const base = baseFiles.get(canonicalRel);
    const target = targetFiles.get(canonicalRel);
    const local = localFiles.get(canonicalRel);
    const objectKey = supportObjectKeyFromCanonicalRel(canonicalRel);
    const projectRel = local?.rel ?? canonicalRel;
    const entry = decideEntry({
      canonicalRel,
      projectRel,
      base,
      target,
      local,
      removed: removedObjects.has(objectKey),
      includeLocalDifferences: options.includeLocalDifferences === true,
    });
    if (entry) {
      entries.push(entry);
    }
  }
  const conflicts = entries.filter((entry) => entry.conflict);
  const autoChanges = entries.filter((entry) => entry.action === 'write' || entry.action === 'delete');
  const skippedRemoved = entries.filter((entry) => entry.action === 'skip-removed');
  return {
    version: 1,
    configRoot: path.resolve(options.configRoot),
    baseXmlDir: path.resolve(options.baseXmlDir),
    targetXmlDir: path.resolve(options.targetXmlDir),
    oldVendorCf: path.resolve(options.oldVendorCf),
    newVendorCf: path.resolve(options.newVendorCf),
    vendorName: options.vendorName,
    baseVersion: options.baseVersion,
    targetVersion: options.targetVersion,
    ...(options.workDir ? { workDir: path.resolve(options.workDir) } : {}),
    entries,
    conflicts,
    autoChanges,
    skippedRemoved,
    objects: summarizeObjects(entries),
  };
}

/** Разбирает план из JSON-файла (CLI/UI обмен); проверяет минимальную структуру. */
export function parseSupportMergePlan(text: string): SupportMergePlan {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = (error as Error).message;
    throw new Error(`Файл плана обновления не является JSON: ${message}`, { cause: error });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Файл плана обновления не содержит объект плана.');
  }
  const candidate = raw as Partial<SupportMergePlan>;
  if (candidate.version !== 1 || !Array.isArray(candidate.entries) || typeof candidate.configRoot !== 'string'
    || typeof candidate.baseXmlDir !== 'string' || typeof candidate.targetXmlDir !== 'string'
    || typeof candidate.oldVendorCf !== 'string' || typeof candidate.newVendorCf !== 'string'
    || typeof candidate.vendorName !== 'string') {
    throw new Error('Файл плана обновления имеет неверный формат.');
  }
  const rawEntries = candidate.entries as readonly unknown[];
  for (const item of rawEntries) {
    const entry = item as Partial<SupportMergePlanEntry> | null;
    if (!entry || typeof entry !== 'object' || typeof entry.rel !== 'string' || !entry.rel.trim()
      || typeof entry.action !== 'string' || !SUPPORT_MERGE_ACTIONS.has(entry.action)) {
      throw new Error('Файл плана обновления содержит некорректную запись.');
    }
  }
  const entries = rawEntries as SupportMergePlanEntry[];
  const conflicts = entries.filter((entry) => entry.conflict);
  const autoChanges = entries.filter((entry) => entry.action === 'write' || entry.action === 'delete');
  const skippedRemoved = entries.filter((entry) => entry.action === 'skip-removed');
  return {
    version: 1,
    configRoot: candidate.configRoot,
    baseXmlDir: candidate.baseXmlDir,
    targetXmlDir: candidate.targetXmlDir,
    oldVendorCf: candidate.oldVendorCf,
    newVendorCf: candidate.newVendorCf,
    vendorName: candidate.vendorName,
    baseVersion: candidate.baseVersion ?? '',
    targetVersion: candidate.targetVersion ?? '',
    ...(typeof candidate.workDir === 'string' ? { workDir: candidate.workDir } : {}),
    entries,
    conflicts,
    autoChanges,
    skippedRemoved,
    objects: Array.isArray(candidate.objects) ? candidate.objects : summarizeObjects(entries),
  };
}
