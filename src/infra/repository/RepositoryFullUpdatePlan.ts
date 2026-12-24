import type { ReportFiles } from '../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import {
  computeFileHash,
  isSupportedConfigFile,
} from '../cache/HashCache';
import {
  isFileStatEntryReusable,
  isRacyFileStat,
  type FileStatIndex,
  type KnownFileStat,
} from '../cache/FileStatIndex';
import { readConfigDumpInfoFile } from '../xml/ConfigDumpInfoReader';
import { diffConfigDumpInfo, extractDumpInfoUnit } from './ConfigDumpInfoDiff';
import {
  CONFIG_DUMP_INFO_FILE,
  detectScopeLayout,
  mapDumpPathToProject,
  resolveObjectScope,
  resolveOwnerFullNameByRelativePath,
  resolveLockUnitByRelativePath,
  toPosixRel,
  type ObjectScope,
  type ObjectXmlLayout,
} from './RepositoryObjectScope';
import { dumpInfoOwnerToRepositoryFullName, isRootLockName } from './RepositoryObjectNames';
import {
  inspectMergeEntryLocalChange,
  planRepositoryMerge,
  type MergeFileState,
  type MergePlan,
  type MergePlanEntry,
} from './RepositoryMergePlanner';
import {
  createFullUpdateMetrics,
  measureFullUpdatePhase,
  type FullUpdateMetrics,
} from './RepositoryFullUpdateMetrics';
import type { RepositoryTarget } from './RepositoryService';

export interface FullUpdatePlanOptions {
  target: RepositoryTarget;
  configRoot: string;
  dumpDir: string;
  baseHashes: Readonly<Record<string, string>>;
  snapshotHashes?: Readonly<Record<string, string>>;
  statIndex?: FileStatIndex;
  dirtyRelativePaths: readonly string[];
  now: () => number;
  onFiles?: ReportFiles;
  metrics?: FullUpdateMetrics;
}

export interface FullUpdatePlanResult {
  plan: MergePlan;
  /** Полная карта хешей файлов выгрузки (R) для HashCache/эталонов; без ConfigDumpInfo.xml. */
  dumpHashes: Readonly<Record<string, string>>;
  /** Фактические хеши локальных файлов и их stat — для FileStatIndex. */
  localEntries: Readonly<Record<string, KnownFileStat>>;
  /** Соответствие проектного относительного пути пути в выгрузке (для раскладок XML). */
  dumpRelByProjectRel: Readonly<Record<string, string>>;
  /** Путь ConfigDumpInfo.xml в выгрузке (если есть) и признак изменения относительно проекта. */
  configDumpInfoSource: string | null;
  configDumpInfoChanged: boolean;
  hasReliableBaseline: boolean;
  metrics: FullUpdateMetrics;
}

type StatView = Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>;
type ObjectObjectScope = Extract<ObjectScope, { kind: 'object' }>;

interface LocalFileState {
  hash: string;
  stat: StatView;
}

interface LayoutCacheEntry {
  scope: ObjectObjectScope;
  layout: ObjectXmlLayout;
}

interface LocalScanResult {
  files: string[];
  byRel: Map<string, LocalFileState>;
  entries: Record<string, KnownFileStat>;
}

const ALL_SCOPE: ObjectScope = { kind: 'all' };

function byName(left: string, right: string): number {
  return left.localeCompare(right);
}

/**
 * Один обход дерева `readdir` без повторных проходов по каждому объекту.
 * Служебный ConfigDumpInfo.xml исключается: его переносит отдельный шаг.
 */
function readConfigFilesTree(rootDir: string, errorLabel: string, allowMissing: boolean): string[] {
  if (!fs.existsSync(rootDir)) {
    if (allowMissing) {
      return [];
    }
    throw new Error(`${errorLabel}: каталог не найден (${rootDir})`);
  }
  if (!fs.statSync(rootDir).isDirectory()) {
    throw new Error(`${errorLabel}: путь не является каталогом (${rootDir})`);
  }
  const result: string[] = [];
  const walk = (dir: string, relDir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, rel);
      } else if (rel !== CONFIG_DUMP_INFO_FILE) {
        result.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return result.sort(byName);
}

function lookupHash(hashes: Readonly<Record<string, string>> | undefined, rel: string): string | null {
  return hashes && Object.prototype.hasOwnProperty.call(hashes, rel) ? hashes[rel] : null;
}

/**
 * Базовая линия файла: для поддерживаемых — HashCache/снимок захватов, для
 * неподдерживаемых (их нет в HashCache) — явный baselineHash из stat-индекса
 * (включая tombstone) или внешние хеши; локальный хеш записи baseline не задаёт.
 */
function resolveBaseHash(options: FullUpdatePlanOptions, rel: string): string | null {
  if (isSupportedConfigFile(rel)) {
    return lookupHash(options.baseHashes, rel) ?? lookupHash(options.snapshotHashes, rel);
  }
  const indexEntry = options.statIndex?.files[rel];
  if (indexEntry !== undefined && typeof indexEntry.baselineHash === 'string') {
    return indexEntry.baselineHash;
  }
  return lookupHash(options.baseHashes, rel) ?? lookupHash(options.snapshotHashes, rel);
}

function collectUnchangedUnits(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
  target: RepositoryTarget
): ReadonlySet<string> {
  const diff = diffConfigDumpInfo(previous, next, extractDumpInfoUnit);
  const changed = new Set([...diff.changedOwners, ...diff.addedOwners]);
  const units = new Set<string>();
  for (const name of next.keys()) {
    const unitName = extractDumpInfoUnit(name);
    if (changed.has(unitName)) {
      continue;
    }
    const fullName = dumpInfoOwnerToRepositoryFullName(unitName, target, true);
    if (fullName !== null) {
      units.add(fullName);
    }
  }
  return units;
}

function mapDumpRelToProject(
  ownerFullName: string | null,
  dumpRel: string,
  options: FullUpdatePlanOptions,
  cache: Map<string, LayoutCacheEntry | null>
): string {
  if (ownerFullName === null || isRootLockName(ownerFullName)) {
    return dumpRel;
  }
  let cacheEntry = cache.get(ownerFullName);
  if (cacheEntry === undefined) {
    const scope = resolveObjectScope(options.dumpDir, ownerFullName, options.target, 'tree');
    cacheEntry = scope === null
      ? null
      : {
          // resolveOwnerFullNameByRelativePath для не-корня всегда даёт владельца объекта.
          scope: scope as ObjectObjectScope,
          layout: detectScopeLayout(options.configRoot, scope),
        };
    cache.set(ownerFullName, cacheEntry);
  }
  return cacheEntry === null ? dumpRel : mapDumpPathToProject(dumpRel, cacheEntry.scope, cacheEntry.layout);
}

function sameFileContent(leftPath: string, rightPath: string): boolean {
  try {
    return fs.readFileSync(leftPath).equals(fs.readFileSync(rightPath));
  } catch {
    return false;
  }
}

export async function planRepositoryFullUpdate(options: FullUpdatePlanOptions): Promise<FullUpdatePlanResult> {
  const metrics = options.metrics ?? createFullUpdateMetrics();
  const nowMs = options.now();
  let processedFiles = 0;
  const reportFile = (): void => {
    options.onFiles?.(++processedFiles);
  };

  const projectScan = await measureFullUpdatePhase(metrics, 'project-scan', options.now, (): LocalScanResult => {
    const files = readConfigFilesTree(options.configRoot, 'Каталог проекта', true);
    metrics.walkedProjectFiles = files.length;
    const byRel = new Map<string, LocalFileState>();
    const entries: Record<string, KnownFileStat> = {};
    for (const rel of files) {
      const fullPath = path.join(options.configRoot, rel);
      const stat = fs.statSync(fullPath);
      const statView: StatView = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
      const supported = isSupportedConfigFile(rel);
      const indexEntry = options.statIndex?.files[rel];
      let hash: string;
      if (indexEntry !== undefined && !isRacyFileStat(stat, nowMs) && isFileStatEntryReusable(indexEntry, stat)) {
        metrics.statIndexHits += 1;
        hash = indexEntry.hash;
      } else {
        metrics.statIndexMisses += 1;
        hash = computeFileHash(fullPath);
        metrics.hashedProjectFiles += 1;
      }
      byRel.set(rel, { hash, stat: statView });
      const known: KnownFileStat = { hash, stat: statView };
      if (!supported) {
        const baseline = resolveBaseHash(options, rel);
        if (baseline !== null) {
          known.baselineHash = baseline;
        }
      }
      entries[rel] = known;
      reportFile();
    }
    // Tombstone неподдерживаемого файла хранит baseline удалённого локально файла:
    // без него следующий проход потеряет базовую линию после сохранения индекса.
    for (const [rel, indexEntry] of Object.entries(options.statIndex?.files ?? {})) {
      if (Object.prototype.hasOwnProperty.call(entries, rel) || isSupportedConfigFile(rel)) {
        continue;
      }
      const baseline = indexEntry.baselineHash;
      if (typeof baseline !== 'string') {
        continue;
      }
      entries[rel] = {
        hash: '',
        stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
        baselineHash: baseline,
        deleted: true,
      };
    }
    return { files, byRel, entries };
  });

  const projectInfoPath = path.join(options.configRoot, CONFIG_DUMP_INFO_FILE);
  const dumpInfoPath = path.join(options.dumpDir, CONFIG_DUMP_INFO_FILE);
  const projectInfo = readConfigDumpInfoFile(projectInfoPath);
  const dumpInfo = readConfigDumpInfoFile(dumpInfoPath);
  let unchangedUnits: ReadonlySet<string> = new Set();
  if (projectInfo !== null && dumpInfo !== null && projectInfo.size > 0 && dumpInfo.size > 0) {
    unchangedUnits = collectUnchangedUnits(projectInfo, dumpInfo, options.target);
  }

  const dumpHashes: Record<string, string> = {};
  const dumpRelByProjectRel: Record<string, string> = {};
  const dumpByProjectRel = new Map<string, string>();
  const layoutCache = new Map<string, LayoutCacheEntry | null>();

  await measureFullUpdatePhase(metrics, 'dump-hash', options.now, () => {
    const files = readConfigFilesTree(options.dumpDir, 'Каталог выгрузки', false);
    if (files.length === 0) {
      throw new Error(`Каталог выгрузки пуст: ${options.dumpDir}`);
    }
    metrics.walkedDumpFiles = files.length;
    for (const dumpRel of files) {
      const ownerFullName = resolveOwnerFullNameByRelativePath(dumpRel, options.target);
      const projectRel = mapDumpRelToProject(ownerFullName, dumpRel, options, layoutCache);
      dumpByProjectRel.set(projectRel, dumpRel);
      dumpRelByProjectRel[projectRel] = dumpRel;
      const unitFullName = resolveLockUnitByRelativePath(dumpRel, options.target);
      const baseHash = resolveBaseHash(options, projectRel);
      let repositoryHash: string;
      if (
        unitFullName !== null
        && !isRootLockName(unitFullName)
        && unchangedUnits.has(unitFullName)
        && baseHash !== null
      ) {
        repositoryHash = baseHash;
        metrics.skippedUnchangedDumpFiles += 1;
      } else {
        repositoryHash = computeFileHash(path.join(options.dumpDir, dumpRel));
        metrics.hashedDumpFiles += 1;
      }
      dumpHashes[dumpRel] = repositoryHash;
      reportFile();
    }
  });

  const dirty = new Set(options.dirtyRelativePaths.map(toPosixRel));
  const allRels = new Set<string>([...projectScan.files, ...dumpByProjectRel.keys()]);
  const states: MergeFileState[] = [];
  for (const rel of [...allRels].sort(byName)) {
    const local = projectScan.byRel.get(rel);
    const dumpRel = dumpByProjectRel.get(rel);
    const state: MergeFileState = {
      rel,
      repositoryHash: dumpRel !== undefined ? dumpHashes[dumpRel] : null,
      localHash: local !== undefined ? local.hash : null,
      baseHash: resolveBaseHash(options, rel),
      scope: ALL_SCOPE,
    };
    if (dumpRel !== undefined && dumpRel !== rel) {
      state.dumpRel = dumpRel;
    }
    if (local !== undefined) {
      state.localStat = local.stat;
    }
    if (dirty.has(rel)) {
      state.forceConflict = true;
    }
    states.push(state);
  }
  const plan = planRepositoryMerge(states);
  // После полного обновления HashCache фиксирует версию выгрузки (R), поэтому
  // локальный baseline неподдерживаемых файлов тоже переводится на R; tombstone
  // сохраняет прежний baseline до явного решения по конфликту.
  for (const entry of plan.entries) {
    if (!Object.prototype.hasOwnProperty.call(projectScan.entries, entry.rel)) {
      continue;
    }
    const known = projectScan.entries[entry.rel];
    if (known.deleted === true || isSupportedConfigFile(entry.rel)) {
      continue;
    }
    if (entry.repositoryHash !== null) {
      known.baselineHash = entry.repositoryHash;
    }
  }

  const projectDumpInfoExists = fs.existsSync(projectInfoPath);
  const dumpDumpInfoExists = fs.existsSync(dumpInfoPath);
  const configDumpInfoSource = dumpDumpInfoExists ? dumpInfoPath : null;
  const configDumpInfoChanged = dumpDumpInfoExists
    ? !projectDumpInfoExists || !sameFileContent(projectInfoPath, dumpInfoPath)
    : projectDumpInfoExists;
  const hasReliableBaseline = Object.keys(options.baseHashes).length > 0
    || Object.keys(options.snapshotHashes ?? {}).length > 0;

  return {
    plan,
    dumpHashes,
    localEntries: projectScan.entries,
    dumpRelByProjectRel,
    configDumpInfoSource,
    configDumpInfoChanged,
    hasReliableBaseline,
    metrics,
  };
}

/** Быстрая перепроверка локальное состояние против плана; возвращает файлы с новыми правками. */
export function findConcurrentlyChangedEntries(
  plan: MergePlan,
  configRoot: string,
  now: () => number
): Promise<MergePlanEntry[]> {
  const nowMs = now();
  return Promise.resolve(plan.entries.filter((entry) => inspectMergeEntryLocalChange(entry, configRoot, nowMs).changed));
}
