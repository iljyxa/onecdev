import * as fs from 'fs';
import * as path from 'path';
import {
  buildScopeKey,
  computeFileHash,
  createHashSnapshot,
  isSupportedConfigFile,
  type saveHashCache as defaultSaveHashCache,
} from '../../../infra/cache/HashCache';
import {
  createFileStatIndexFromKnown,
  loadFileStatIndex,
  upsertFileStatEntry,
  type KnownFileStat,
  type saveFileStatIndex as defaultSaveFileStatIndex,
} from '../../../infra/cache/FileStatIndex';
import { saveMetadataCacheForEntryAsync } from '../../../infra/cache/MetadataCache';
import { describeFsError } from '../../../infra/fs/PathRemoval';
import { resolveXmlPathByFullName } from '../../../infra/repository/RepositoryDumpPlan';
import { expandSubordinateUnits } from '../../../infra/repository/RepositoryDumpRounds';
import {
  applyRepositoryMerge,
  type MergeApplyResult,
  type MergeBackupEntry,
  type MergeChoice,
} from '../../../infra/repository/RepositoryMergeApplier';
import {
  inspectMergeEntryLocalChange,
  planRepositoryMerge,
  type MergeFileState,
  type MergePlan,
  type MergePlanEntry,
} from '../../../infra/repository/RepositoryMergePlanner';
import { CONFIG_DUMP_INFO_FILE, resolveObjectScope } from '../../../infra/repository/RepositoryObjectScope';
import { measureFullUpdatePhase, type FullUpdateMetrics } from '../../../infra/repository/RepositoryFullUpdateMetrics';
import {
  discardFullUpdatePending,
  loadFullUpdatePending,
  loadPendingConflictPlan,
  verifyFullUpdatePendingFreshness,
} from '../../../infra/repository/RepositoryFullUpdatePending';
import type { FullUpdatePlanResult } from '../../../infra/repository/RepositoryFullUpdatePlan';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { RepositoryFullUpdateServices } from './RepositoryFullUpdate';
import {
  captureRootManifestStep,
  captureUnitSnapshotStep,
  type SnapshotStepFailure,
} from './RepositorySnapshotSteps';

type StatView = Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>;

export interface ApplyFullUpdateMergeRequest {
  projectRoot: string;
  target: RepositoryTarget;
  dumpDir: string;
  plan: MergePlan;
  choice: MergeChoice;
  backupDir: string;
  services: RepositoryFullUpdateServices;
}

/** План только для молчаливой части: конфликтные файлы не трогаются до решения агента. */
export function excludeConflictsFromPlan(plan: MergePlan): MergePlan {
  const entries = plan.entries.filter(
    (entry) => entry.action !== 'conflict-write' && entry.action !== 'conflict-delete'
  );
  return { entries, conflicts: [], silent: plan.silent, skipped: plan.skipped, hasConflicts: false };
}

/** Новые локальные правки молчаливых файлов при MCP-применении становятся конфликтами. */
export function planSkippedConcurrentAsConflicts(
  entries: readonly MergePlanEntry[],
  configRoot: string,
  nowMs: number,
  localEntries: Record<string, KnownFileStat>
): MergePlan {
  return planRepositoryMerge(entries.map((entry) => ({
    ...refreshEntryState(entry, configRoot, nowMs, localEntries),
    forceConflict: true,
  })));
}

/** Применение плана полного обновления: молчаливые файлы пишутся, конфликты — по выбору. */
export function applyFullUpdateMerge(request: ApplyFullUpdateMergeRequest): MergeApplyResult {
  const { services, target } = request;
  return applyRepositoryMerge({
    projectRoot: request.projectRoot,
    target,
    dumpDir: request.dumpDir,
    plan: request.plan,
    choice: request.choice,
    backupDir: request.backupDir,
    concurrentChange: 'skip',
    usePlannedRepositoryHash: true,
    // Полный снапшот HashCache пишется отдельным шагом после применения всех итераций.
    patchHashes: () => undefined,
    beforeWrite: (filePaths) => {
      for (const filePath of filePaths) {
        services.assertProjectWriteTarget?.(filePath);
      }
      services.suppressConfigurationReloadForFiles(filePaths);
    },
  });
}

/** Финальные локальные хеши/stat для FileStatIndex: пишутся без повторного чтения. */
export function updateLocalEntriesAfterApply(
  localEntries: Readonly<Record<string, KnownFileStat>>,
  plan: MergePlan,
  result: MergeApplyResult,
  choice: MergeChoice,
  configRoot: string
): Record<string, KnownFileStat> {
  const next: Record<string, KnownFileStat> = { ...localEntries };
  const written = new Set(result.writtenFiles.map((filePath) => path.resolve(filePath)));
  const deleted = new Set(result.deletedFiles.map((filePath) => path.resolve(filePath)));
  const skipped = new Map(result.skippedConcurrentFiles.map((entry) => [entry.rel, entry]));
  for (const entry of plan.entries) {
    const absolutePath = path.resolve(configRoot, entry.rel);
    if (written.has(absolutePath)) {
      if (entry.repositoryHash === null) {
        Reflect.deleteProperty(next, entry.rel);
        continue;
      }
      const stat = readStatView(absolutePath);
      if (stat) {
        next[entry.rel] = writtenKnown(entry, entry.repositoryHash, stat);
      } else {
        Reflect.deleteProperty(next, entry.rel);
      }
      continue;
    }
    if (deleted.has(absolutePath)) {
      Reflect.deleteProperty(next, entry.rel);
      continue;
    }
    const skippedEntry = skipped.get(entry.rel);
    if (skippedEntry) {
      refreshSkippedLocalEntry(next, skippedEntry, absolutePath, localEntries);
      skipped.delete(entry.rel);
      continue;
    }
    const isConflict = entry.action === 'conflict-write' || entry.action === 'conflict-delete';
    if (isConflict && choice === 'keep-local') {
      if (entry.localHash === null || !entry.localStat) {
        const tombstone = tombstoneIfUnsupported(entry, entry.repositoryHash);
        if (tombstone !== null) {
          next[entry.rel] = tombstone;
        } else {
          Reflect.deleteProperty(next, entry.rel);
        }
      } else {
        next[entry.rel] = keepLocalKnown(entry, entry.localHash, entry.localStat);
      }
    }
  }
  for (const entry of skipped.values()) {
    refreshSkippedLocalEntry(next, entry, path.resolve(configRoot, entry.rel), localEntries);
  }
  return next;
}

function writtenKnown(
  entry: MergePlanEntry,
  hash: string,
  stat: StatView
): KnownFileStat {
  const known: KnownFileStat = { hash, stat };
  if (!isSupportedConfigFile(entry.rel)) {
    known.baselineHash = hash;
  }
  return known;
}

function keepLocalKnown(
  entry: MergePlanEntry,
  hash: string,
  stat: StatView
): KnownFileStat {
  const known: KnownFileStat = { hash, stat };
  if (!isSupportedConfigFile(entry.rel) && entry.repositoryHash !== null) {
    known.baselineHash = entry.repositoryHash;
  }
  return known;
}

/** Пропущенный при применении файл изменился локально: снимаем актуальные hash/stat, а не старые. */
function refreshSkippedLocalEntry(
  next: Record<string, KnownFileStat>,
  entry: MergePlanEntry,
  absolutePath: string,
  previous: Readonly<Record<string, KnownFileStat>>
): void {
  const stat = readStatView(absolutePath);
  if (!stat) {
    forgetLocalEntry(next, entry, previous);
    return;
  }
  let hash: string;
  try {
    hash = computeFileHash(absolutePath);
  } catch {
    forgetLocalEntry(next, entry, previous);
    return;
  }
  const known: KnownFileStat = { hash, stat };
  if (!isSupportedConfigFile(entry.rel)) {
    const baseline = entry.baseHash ?? existingBaseline(previous, entry.rel);
    if (baseline !== null) {
      known.baselineHash = baseline;
    }
  }
  next[entry.rel] = known;
}

/** Локального файла нет: неподдерживаемый baseline храним как tombstone, остальное удаляем. */
function forgetLocalEntry(
  next: Record<string, KnownFileStat>,
  entry: MergePlanEntry,
  previous: Readonly<Record<string, KnownFileStat>>
): void {
  const tombstone = tombstoneIfUnsupported(entry, entry.baseHash ?? existingBaseline(previous, entry.rel));
  if (tombstone !== null) {
    next[entry.rel] = tombstone;
  } else {
    Reflect.deleteProperty(next, entry.rel);
  }
}

function tombstoneIfUnsupported(entry: MergePlanEntry, baseline: string | null): KnownFileStat | null {
  if (!isSupportedConfigFile(entry.rel) && baseline !== null) {
    return {
      hash: '',
      stat: { size: 0, mtimeMs: 0, ctimeMs: 0 },
      baselineHash: baseline,
      deleted: true,
    };
  }
  return null;
}

function existingBaseline(
  entries: Readonly<Record<string, KnownFileStat>>,
  rel: string
): string | null {
  const existing: KnownFileStat | undefined = Object.prototype.hasOwnProperty.call(entries, rel)
    ? entries[rel]
    : undefined;
  return existing?.baselineHash ?? null;
}

/** Перестраивает план после новых локальных правок: изменённые файлы переоцениваются по свежим хешам. */
export function refreshPlanAfterConcurrentChanges(
  plan: MergePlan,
  changedEntries: readonly MergePlanEntry[],
  configRoot: string,
  nowMs: number,
  localEntries: Record<string, KnownFileStat>
): MergePlan {
  const changedRels = new Set(changedEntries.map((entry) => entry.rel));
  const states = plan.entries.map((entry) => changedRels.has(entry.rel)
    ? refreshEntryState(entry, configRoot, nowMs, localEntries)
    : entry);
  return planRepositoryMerge(states);
}

/** План только для пропущенных при применении файлов — после перепроверки их текущего состояния. */
export function planSkippedConcurrentEntries(
  entries: readonly MergePlanEntry[],
  configRoot: string,
  nowMs: number,
  localEntries: Record<string, KnownFileStat>
): MergePlan {
  return planRepositoryMerge(entries.map((entry) => refreshEntryState(entry, configRoot, nowMs, localEntries)));
}

function refreshEntryState(
  entry: MergePlanEntry,
  configRoot: string,
  nowMs: number,
  localEntries: Record<string, KnownFileStat>
): MergeFileState {
  const absolutePath = path.join(configRoot, entry.rel);
  // Stat снимается до чтения хеша: если файл изменится во время чтения, следующий
  // проход увидит несовпадение stat и перехеширует его, а не доверится старому хешу.
  const stat = readStatView(absolutePath);
  const inspection = inspectMergeEntryLocalChange(entry, configRoot, nowMs);
  const previousBaseline = existingBaseline(localEntries, entry.rel);
  if (inspection.currentHash === null || !stat) {
    const tombstone = tombstoneIfUnsupported(entry, entry.baseHash ?? previousBaseline);
    if (tombstone !== null) {
      localEntries[entry.rel] = tombstone;
    } else {
      Reflect.deleteProperty(localEntries, entry.rel);
    }
  } else if (isSupportedConfigFile(entry.rel)) {
    localEntries[entry.rel] = { hash: inspection.currentHash, stat };
  } else {
    const known: KnownFileStat = { hash: inspection.currentHash, stat };
    const baseline = entry.baseHash ?? previousBaseline;
    if (baseline !== null) {
      known.baselineHash = baseline;
    }
    localEntries[entry.rel] = known;
  }
  const state: MergeFileState = {
    ...entry,
    localHash: inspection.currentHash,
    localStat: stat,
  };
  return state;
}

export interface FinalizeFullUpdateRequest {
  projectRoot: string;
  target: RepositoryTarget;
  dumpDir: string;
  plan: FullUpdatePlanResult;
  backupDir: string;
  localEntries: Readonly<Record<string, KnownFileStat>>;
  services: RepositoryFullUpdateServices;
  metrics: FullUpdateMetrics;
  now: () => number;
  saveHashCache: typeof defaultSaveHashCache;
  saveFileStatIndex: typeof defaultSaveFileStatIndex;
}

export interface FinalizeFullUpdateResult {
  writtenFiles: string[];
  deletedFiles: string[];
  backups: MergeBackupEntry[];
  snapshotFailures: SnapshotStepFailure[];
  cacheError?: string;
  syncError?: string;
}

/** Кэши, ConfigDumpInfo.xml, эталоны захватов и метаданные — внутри аренды после применения файлов. */
export async function finalizeFullUpdateInLease(request: FinalizeFullUpdateRequest): Promise<FinalizeFullUpdateResult> {
  const { plan, services, target } = request;
  const scopeKey = buildScopeKey(target.configKind, target.configRoot, target.extensionName ?? '');
  const writtenFiles: string[] = [];
  const deletedFiles: string[] = [];
  const backups: MergeBackupEntry[] = [];

  let cacheError: string | undefined;
  try {
    await measureFullUpdatePhase(request.metrics, 'caches', request.now, () => {
      const files: Record<string, string> = {};
      for (const [projectRel, dumpRel] of Object.entries(plan.dumpRelByProjectRel)) {
        if (!isSupportedConfigFile(projectRel)) {
          continue;
        }
        const hash = lookupHash(plan.dumpHashes, dumpRel);
        if (hash !== undefined) {
          files[projectRel] = hash;
        }
      }
      request.saveHashCache(request.projectRoot, createHashSnapshot(scopeKey, files));
      const statIndex = createFileStatIndexFromKnown(scopeKey, request.localEntries, request.now());
      request.saveFileStatIndex(request.projectRoot, statIndex);
    });
  } catch (error) {
    cacheError = describeFsError(error);
  }

  // ConfigDumpInfo.xml синхронизируем только после успешной записи кэшей: иначе при
  // сбое кэша проект получил бы новый манифест при старом HashCache.
  let syncError: string | undefined;
  if (cacheError === undefined) {
    try {
      syncConfigDumpInfo(request, writtenFiles, deletedFiles, backups);
    } catch (error) {
      syncError = describeFsError(error);
    }
  }

  const snapshotFailures = syncError === undefined
    ? await measureFullUpdatePhase(
      request.metrics,
      'snapshots',
      request.now,
      (): SnapshotStepFailure[] => captureFullUpdateSnapshots(request)
    )
    : [];

  if (cacheError === undefined && syncError === undefined) {
    try {
      await measureFullUpdatePhase(request.metrics, 'metadata', request.now, async () => {
        await saveMetadataCacheForEntryAsync(request.projectRoot, scopeKey, {
          kind: target.configKind,
          rootPath: target.configRoot,
        });
      });
      services.markConfigurationsClean([target.configRoot]);
    } catch (error) {
      cacheError = describeFsError(error);
    }
  }

  return {
    writtenFiles,
    deletedFiles,
    backups,
    snapshotFailures,
    ...(cacheError !== undefined ? { cacheError } : {}),
    ...(syncError !== undefined ? { syncError } : {}),
  };
}

function syncConfigDumpInfo(
  request: FinalizeFullUpdateRequest,
  writtenFiles: string[],
  deletedFiles: string[],
  backups: MergeBackupEntry[]
): void {
  const { plan, services, target, backupDir } = request;
  if (!plan.configDumpInfoChanged) {
    return;
  }
  const projectPath = path.join(target.configRoot, CONFIG_DUMP_INFO_FILE);
  services.assertProjectWriteTarget?.(projectPath);
  services.suppressConfigurationReloadForFiles([projectPath]);
  if (fs.existsSync(projectPath)) {
    const backupPath = path.join(backupDir, CONFIG_DUMP_INFO_FILE);
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(projectPath, backupPath);
    backups.push({ rel: CONFIG_DUMP_INFO_FILE, backupPath, projectPath });
  }
  if (plan.configDumpInfoSource !== null) {
    fs.copyFileSync(plan.configDumpInfoSource, projectPath);
    writtenFiles.push(projectPath);
    return;
  }
  fs.rmSync(projectPath, { force: true });
  deletedFiles.push(projectPath);
}

function captureFullUpdateSnapshots(request: FinalizeFullUpdateRequest): SnapshotStepFailure[] {
  const { plan, services, target, dumpDir } = request;
  const snapshots = services.repositoryService.snapshots;
  const failures: SnapshotStepFailure[] = [];
  if (services.repositoryService.lockState.isRootRecursiveLocked(target)) {
    const hashes: Record<string, string> = {};
    for (const [projectRel, dumpRel] of Object.entries(plan.dumpRelByProjectRel)) {
      const hash = lookupHash(plan.dumpHashes, dumpRel);
      if (hash !== undefined) {
        hashes[projectRel] = hash;
      }
    }
    failures.push(...captureRootManifestStep(services, target, () => {
      snapshots.captureRootManifestFromHashes(target, hashes);
    }));
  }
  for (const unit of services.repositoryService.listOwnLockedFullNames(target)) {
    failures.push(...captureUnitSnapshotStep(services, target, unit, () => {
      const dumpScope = resolveObjectScope(dumpDir, unit, target, 'unit');
      if (!dumpScope) {
        snapshots.captureEmpty(target, unit);
        return;
      }
      const dumpXml = resolveXmlPathByFullName(dumpDir, unit);
      const subordinates = dumpXml ? expandSubordinateUnits(unit, dumpXml) : undefined;
      const captured = snapshots.captureFromDirectory(
        target,
        unit,
        dumpDir,
        dumpScope,
        [],
        'unit',
        subordinates,
        plan.dumpHashes
      );
      const rels = Object.keys(captured);
      request.metrics.snapshotFilesCopied += rels.length;
      request.metrics.snapshotFilesHashed += rels.filter((rel) => lookupHash(plan.dumpHashes, rel) === undefined).length;
    }));
  }
  return failures;
}

export interface PendingFreshnessRequest {
  projectRoot: string;
  target: RepositoryTarget;
  id: string;
  choice: MergeChoice;
  now: () => number;
  getDirtyAbsolutePaths: () => readonly string[];
}

export type PendingFreshnessCheck =
  | { kind: 'stale'; reasons: string[]; databaseUpdated: boolean }
  | { kind: 'ready'; record: NonNullable<ReturnType<typeof loadFullUpdatePending>> };

/** Загрузка pending и проверка свежести до аренды (и повторно внутри неё). */
export function checkFullUpdatePendingFreshness(request: PendingFreshnessRequest): PendingFreshnessCheck {
  const record = loadFullUpdatePending(request.projectRoot, request.target, request.id);
  if (!record) {
    return {
      kind: 'stale',
      reasons: [`Ожидающая операция полного обновления не найдена (pendingId: ${request.id})`],
      databaseUpdated: false,
    };
  }
  const freshness = verifyFullUpdatePendingFreshness(
    request.projectRoot,
    record,
    request.getDirtyAbsolutePaths(),
    () => new Date(request.now())
  );
  if (!freshness.fresh) {
    const dirtyReasons = request.choice === 'keep-local'
      ? []
      : freshness.dirtyConflicts.map((rel) => `Файл «${rel}» открыт с несохранёнными изменениями в редакторе`);
    const reasons = [...freshness.reasons, ...dirtyReasons];
    if (reasons.length > 0) {
      return { kind: 'stale', reasons, databaseUpdated: true };
    }
  }
  return { kind: 'ready', record };
}

export interface ApplyFullUpdatePendingRequest extends PendingFreshnessRequest {
  backupDir: string;
  services: RepositoryFullUpdateServices;
  saveFileStatIndex: typeof defaultSaveFileStatIndex;
}

export type ApplyFullUpdatePendingResult =
  | { kind: 'stale'; reasons: string[]; databaseUpdated: boolean }
  | {
      kind: 'applied';
      merge: MergeApplyResult;
      structural: boolean;
      warnings: string[];
      databaseUpdated: true;
    };

/** Внутри аренды применяет решение по pending-сессии и обновляет stat-индекс. */
export function applyFullUpdatePendingInLease(
  request: ApplyFullUpdatePendingRequest
): ApplyFullUpdatePendingResult {
  const check = checkFullUpdatePendingFreshness(request);
  if (check.kind === 'stale') {
    return check;
  }
  const record = check.record;
  const { plan, dumpDir } = loadPendingConflictPlan(request.projectRoot, record);
  const merge = applyRepositoryMerge({
    projectRoot: request.projectRoot,
    target: request.target,
    dumpDir,
    plan,
    choice: request.choice,
    backupDir: request.backupDir,
    patchHashes: () => undefined,
    usePlannedRepositoryHash: true,
    beforeWrite: (filePaths) => {
      for (const filePath of filePaths) {
        request.services.assertProjectWriteTarget?.(filePath);
      }
      request.services.suppressConfigurationReloadForFiles(filePaths);
    },
  });

  const warnings: string[] = [];
  try {
    const scopeKey = buildScopeKey(request.target.configKind, request.target.configRoot, request.target.extensionName ?? '');
    let index = loadFileStatIndex(request.projectRoot, scopeKey);
    const nowMs = request.now();
    const written = new Set(merge.writtenFiles.map((filePath) => path.resolve(filePath)));
    const deleted = new Set(merge.deletedFiles.map((filePath) => path.resolve(filePath)));
    for (const entry of plan.entries) {
      const absolutePath = path.resolve(request.target.configRoot, entry.rel);
      if (written.has(absolutePath)) {
        const stat = fs.statSync(absolutePath);
        index = upsertFileStatEntry(
          index,
          entry.rel,
          writtenKnown(entry, String(entry.repositoryHash), toStatView(stat)),
          nowMs
        );
      } else if (deleted.has(absolutePath)) {
        index = upsertFileStatEntry(index, entry.rel, null, nowMs);
      } else if (request.choice === 'keep-local') {
        if (entry.localHash === null) {
          index = upsertFileStatEntry(index, entry.rel, tombstoneIfUnsupported(entry, entry.repositoryHash), nowMs);
        } else {
          const stat = fs.statSync(absolutePath);
          index = upsertFileStatEntry(
            index,
            entry.rel,
            keepLocalKnown(entry, entry.localHash, toStatView(stat)),
            nowMs
          );
        }
      }
    }
    request.saveFileStatIndex(request.projectRoot, index);
  } catch (error) {
    warnings.push(
      `«${request.target.displayName}»: файлы проекта заменены, не удалось обновить stat-индекс (${describeFsError(error)}).`
    );
  }

  discardFullUpdatePending(request.projectRoot, request.target, record.id);
  request.services.markConfigurationsClean([request.target.configRoot]);
  return {
    kind: 'applied',
    merge,
    structural: computeFullUpdateStructuralChange(merge, plan, request.target),
    warnings,
    databaseUpdated: true,
  };
}

/** Изменение состава/главного XML требует полного reload дерева, точечного обновления мало. */
export function computeFullUpdateStructuralChange(
  merge: MergeApplyResult,
  plan: MergePlan,
  target: RepositoryTarget
): boolean {
  if (merge.deletedFiles.length > 0) {
    return true;
  }
  const configurationXml = path.resolve(target.configRoot, 'Configuration.xml');
  const written = new Set(merge.writtenFiles.map((filePath) => path.resolve(filePath)));
  return plan.entries.some((entry) => {
    const absolutePath = path.resolve(target.configRoot, entry.rel);
    if (!written.has(absolutePath)) {
      return false;
    }
    return absolutePath === configurationXml || entry.localHash === null;
  });
}

function readStatView(filePath: string): StatView | undefined {
  try {
    return toStatView(fs.statSync(filePath));
  } catch {
    return undefined;
  }
}

function toStatView(stat: fs.Stats): StatView {
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function lookupHash(hashes: Readonly<Record<string, string>>, rel: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(hashes, rel) ? hashes[rel] : undefined;
}
