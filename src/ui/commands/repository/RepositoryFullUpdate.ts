import { fileProgress } from '../../../domain/ConfigurationProgress';
import type { OperationProgress, ReportProgress } from '../../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import { buildScopeKey, saveHashCache } from '../../../infra/cache/HashCache';
import {
  loadFileStatIndex,
  saveFileStatIndex,
  type KnownFileStat,
} from '../../../infra/cache/FileStatIndex';
import { describeFsError } from '../../../infra/fs/PathRemoval';
import type { MergeApplyResult, MergeChoice } from '../../../infra/repository/RepositoryMergeApplier';
import {
  classifyMergeConflict,
  isTextMergeFile,
  type MergePlan,
  type MergePlanEntry,
} from '../../../infra/repository/RepositoryMergePlanner';
import {
  createFullUpdateMetrics,
  formatFullUpdateMetrics,
  measureFullUpdatePhase,
  type FullUpdateMetrics,
} from '../../../infra/repository/RepositoryFullUpdateMetrics';
import {
  buildPendingRepositoryDir,
  createFullUpdatePendingView,
  FULL_UPDATE_CONFLICT_OPTIONS,
  invalidateFullUpdatePendingForTarget,
  saveFullUpdatePending,
  type FullUpdatePendingRecord,
  type FullUpdatePendingView,
} from '../../../infra/repository/RepositoryFullUpdatePending';
import {
  findConcurrentlyChangedEntries,
  planRepositoryFullUpdate,
} from '../../../infra/repository/RepositoryFullUpdatePlan';
import { getRootLockName } from '../../../infra/repository/RepositoryObjectNames';
import type { RepositoryService, RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { CommandServices } from '../_shared';
import { buildRepositoryUpdateRequest, type RepositoryCliResult } from './RepositoryCommandRunner';
import { resumeRepositoryLocks } from './RepositoryExistingLocks';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  buildOperationBackupDir,
  ensureRepositoryGuardFree,
  finishPostMutation,
  loadBaseHashes,
  reportBackupsAfterFailure,
  reportCliOutcome,
  reportFlowError,
  reportMergeOutcome,
  repositoryProgress,
  runRepositoryExclusive,
  toConfigRelativePaths,
  type PlannedMergeSource,
  type RepositoryDumpToTempResult,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
} from './RepositoryFileSyncShared';
import {
  applyFullUpdateMerge,
  applyFullUpdatePendingInLease,
  checkFullUpdatePendingFreshness,
  computeFullUpdateStructuralChange,
  excludeConflictsFromPlan,
  finalizeFullUpdateInLease,
  planSkippedConcurrentAsConflicts,
  planSkippedConcurrentEntries,
  refreshPlanAfterConcurrentChanges,
  updateLocalEntriesAfterApply,
  type FinalizeFullUpdateResult,
} from './RepositoryFullUpdateApply';
import { reportSnapshotFailures } from './RepositorySnapshotSteps';

const REPOSITORY_FULL_UPDATE_TITLE = 'Обновить конфигурацию из хранилища';
const FULL_UPDATE_OPERATION_LABEL = 'Полное обновление';
const ALL_SCOPE = { kind: 'all' } as const;
const EMPTY_PLAN: MergePlan = { entries: [], conflicts: [], silent: [], skipped: [], hasConflicts: false };

export interface RepositoryFullUpdateServices extends RepositoryFileSyncServices,
  Pick<CommandServices, 'markConfigurationsClean'> {}

export interface RepositoryFullUpdateOptions {
  /** 'ui' — диалог конфликтов; 'mcp' — без диалогов/уведомлений с кнопками, конфликт возвращается как pending. */
  mode?: 'ui' | 'mcp';
  /** Продолжение конфликтной MCP-операции. */
  pending?: { id: string; choice: MergeChoice };
  report?: ReportProgress;
}

export interface RepositoryFullUpdateDeps {
  saveHashCache?: typeof saveHashCache;
  saveFileStatIndex?: typeof saveFileStatIndex;
}

export interface RepositoryFullUpdateConflict {
  path: string;
  kind: 'modified' | 'added' | 'deleted';
  binary: boolean;
  dirty: boolean;
  hasBaseline: boolean;
  localHash: string | null;
  repositoryHash: string | null;
  baseHash: string | null;
  comparison: {
    local: { path: string; exists: boolean; hash: string | null };
    repository: { path: string; exists: boolean; hash: string | null };
  };
  options: readonly MergeChoice[];
}

export type { FullUpdatePendingView } from '../../../infra/repository/RepositoryFullUpdatePending';

export interface RepositoryFullUpdateResult {
  outcome: 'done' | 'conflict' | 'stale' | 'failed' | 'interrupted' | 'busy';
  target: RepositoryTarget;
  changedFiles: string[];
  deletedFiles: string[];
  keptLocalFiles: string[];
  conflicts: RepositoryFullUpdateConflict[];
  pending?: FullUpdatePendingView;
  staleReasons?: string[];
  backupDir?: string;
  warnings: string[];
  messages: string[];
  databaseUpdated: boolean;
  fileSyncCompleted: boolean;
  locksResumed: boolean;
  metrics: FullUpdateMetrics;
}

type Lease1Result =
  | { kind: 'cli-failed'; cli: Exclude<RepositoryCliResult, { status: 'done' }> }
  | { kind: 'dump-failed'; reason: string; dispose?: () => void }
  | { kind: 'ok'; dump: Extract<RepositoryDumpToTempResult, { ok: true }> };

type Lease2Result =
  | { kind: 'skipped'; merge: MergeApplyResult; localEntries: Record<string, KnownFileStat> }
  | {
      kind: 'done';
      merge: MergeApplyResult;
      localEntries: Record<string, KnownFileStat>;
      finalize: FinalizeFullUpdateResult;
      pendingRecord?: FullUpdatePendingRecord;
      conflictEntries?: MergePlanEntry[];
    };

export async function runRepositoryFullUpdate(
  target: RepositoryTarget,
  services: RepositoryFullUpdateServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  options: RepositoryFullUpdateOptions = {},
  fullUpdateDeps: RepositoryFullUpdateDeps = {}
): Promise<RepositoryFullUpdateResult> {
  const metrics = createFullUpdateMetrics();
  const result: RepositoryFullUpdateResult = {
    outcome: 'failed',
    target,
    changedFiles: [],
    deletedFiles: [],
    keptLocalFiles: [],
    conflicts: [],
    warnings: [],
    messages: [],
    databaseUpdated: false,
    fileSyncCompleted: false,
    locksResumed: false,
    metrics,
  };
  const recordMergeResult = (merge: MergeApplyResult): void => {
    result.changedFiles.push(...merge.writtenFiles, ...merge.deletedFiles);
    result.deletedFiles.push(...merge.deletedFiles);
    result.keptLocalFiles.push(...merge.keptLocalFiles);
  };
  const recordFinalizeResult = (finalize: FinalizeFullUpdateResult): void => {
    result.changedFiles.push(...finalize.writtenFiles, ...finalize.deletedFiles);
    result.deletedFiles.push(...finalize.deletedFiles);
  };
  const label = `Обновление «${target.displayName}» из хранилища`;
  const flowDeps = recordFlowDeps(deps, result);
  if (!ensureRepositoryGuardFree(services, flowDeps, label)) {
    result.outcome = 'busy';
    return result;
  }

  const progress = repositoryProgress(services, options.report);
  const connected = services.repositoryService.isConnected(target);
  const steps = connected ? 7 : 6;
  const nowClock = (): number => deps.now().getTime();
  const phase = (step: number, name: string): OperationProgress => ({
    operation: REPOSITORY_FULL_UPDATE_TITLE, target: target.displayName, step, steps, phase: name,
  });
  const saveHashCacheImpl = fullUpdateDeps.saveHashCache ?? saveHashCache;
  const saveFileStatIndexImpl = fullUpdateDeps.saveFileStatIndex ?? saveFileStatIndex;
  const isMcp = options.mode === 'mcp';
  const projectRoot = services.workspaceFolder.uri.fsPath;
  let disposeDump: (() => void) | undefined;
  let backupDir: string | undefined;
  let applied = '';
  const conflictDetails = new Map<string, RepositoryFullUpdateConflict>();

  try {
    if (options.pending) {
      const pendingRequest = options.pending;
      const pendingCheck = {
        projectRoot,
        target,
        id: pendingRequest.id,
        choice: pendingRequest.choice,
        now: nowClock,
        getDirtyAbsolutePaths: () => deps.getDirtyFilePaths(),
      };
      const precheck = checkFullUpdatePendingFreshness(pendingCheck);
      if (precheck.kind === 'stale') {
        result.outcome = 'stale';
        result.staleReasons = precheck.reasons;
        result.databaseUpdated = precheck.databaseUpdated;
        return result;
      }
      const operationBackupDir = buildOperationBackupDir(services, deps, target, 'update');
      const lease = await measureFullUpdatePhase(metrics, 'apply', nowClock, () =>
        runRepositoryExclusive(services, flowDeps, label, () => {
          progress.report(phase(1, 'Применение версии хранилища'));
          return Promise.resolve(applyFullUpdatePendingInLease({
            ...pendingCheck,
            backupDir: operationBackupDir,
            services,
            saveFileStatIndex: saveFileStatIndexImpl,
          }));
        })
      );
      if (!lease.acquired) {
        result.outcome = 'busy';
        return result;
      }
      if (lease.value.kind === 'stale') {
        result.outcome = 'stale';
        result.staleReasons = lease.value.reasons;
        result.databaseUpdated = lease.value.databaseUpdated;
        return result;
      }
      backupDir = operationBackupDir;
      const pendingApplied = lease.value;
      for (const warning of pendingApplied.warnings) {
        services.outputChannel.appendLine(`[repository][file-sync][warn] ${warning}`);
        flowDeps.notifyWarning(warning);
      }
      result.changedFiles = [...pendingApplied.merge.writtenFiles, ...pendingApplied.merge.deletedFiles];
      result.deletedFiles = pendingApplied.merge.deletedFiles;
      result.keptLocalFiles = pendingApplied.merge.keptLocalFiles;
      result.conflicts = [];
      result.fileSyncCompleted = true;
      result.databaseUpdated = pendingApplied.databaseUpdated;
      applied = 'база уже обновлена, файлы проекта заменены';
      progress.report(phase(2, 'Обновление навигатора'));
      await measureFullUpdatePhase(metrics, 'navigator', nowClock, () => finishPostMutation(services, {
        changedFiles: result.changedFiles,
        keptDivergentFiles: result.keptLocalFiles,
        structural: pendingApplied.structural,
      }));
      services.supportService?.loadConfig(target.configRoot, { invalidateCache: true });
      result.outcome = 'done';
      flowDeps.notifyInfo(`Конфигурация «${target.displayName}» обновлена из хранилища, файлы проекта заменены.`);
      if (connected) {
        const locksOutcome = await measureFullUpdatePhase(metrics, 'locks', nowClock, () => resumeRepositoryLocks(
          target,
          services,
          flowDeps,
          [],
          event => {
            progress.report({ ...event, ...phase(3, event.phase), target: event.target });
          }
        ));
        result.locksResumed = locksOutcome === 'done';
      }
      return result;
    }

    const lease1 = await runRepositoryExclusive<Lease1Result>(services, flowDeps, label, async () => {
      invalidateFullUpdatePendingForTarget(projectRoot, target);
      progress.report(phase(1, 'Обновление базы из хранилища'));
      const cli = await measureFullUpdatePhase(metrics, 'update-database', nowClock, () => flowDeps.runRepositoryCli({
        ...buildRepositoryUpdateRequest(target, undefined, target.displayName, { force: true }),
        externalProgress: true,
      }, services));
      if (cli.status !== 'done') {
        return { kind: 'cli-failed', cli };
      }
      result.databaseUpdated = true;
      applied = 'база уже обновлена, файлы проекта остались прежними';
      const dumpPhase = phase(2, 'Выгрузка из базы');
      progress.report(dumpPhase);
      let dump: RepositoryDumpToTempResult;
      try {
        dump = await measureFullUpdatePhase(metrics, 'dump', nowClock, () => flowDeps.dumpToTemp(
          target,
          { mode: 'full' },
          services,
          event => {
            progress.report({ ...dumpPhase, percent: event.percent });
          }
        ));
      } catch (error) {
        return { kind: 'dump-failed', reason: describeFsError(error) };
      }
      if (!dump.ok) {
        return { kind: 'dump-failed', reason: dump.reason };
      }
      if (!fs.existsSync(path.join(dump.dir, 'Configuration.xml'))) {
        return { kind: 'dump-failed', reason: 'в выгрузке нет Configuration.xml', dispose: () => dump.dispose() };
      }
      return { kind: 'ok', dump };
    });
    if (!lease1.acquired) {
      result.outcome = 'busy';
      return result;
    }
    if (lease1.value.kind === 'cli-failed') {
      result.outcome = reportCliOutcome(lease1.value.cli, label, flowDeps) === 'interrupted' ? 'interrupted' : 'failed';
      return result;
    }
    if (lease1.value.kind === 'dump-failed') {
      lease1.value.dispose?.();
      result.outcome = 'failed';
      flowDeps.notifyError(
        `«${target.displayName}»: база уже обновлена, файлы проекта остались прежними. `
        + `Выгрузка не выполнена (${lease1.value.reason}). Выполните «Импортировать из базы».`
      );
      return result;
    }
    const dump = lease1.value.dump;
    disposeDump = () => dump.dispose();
    applied = 'база уже обновлена, файлы проекта не изменены';

    const scopeKey = buildScopeKey(target.configKind, target.configRoot, target.extensionName ?? '');
    const baseHashes = loadBaseHashes(services, target);
    const snapshotHashes = collectSnapshotBaselineHashes(target, services.repositoryService);
    const statIndex = loadFileStatIndex(projectRoot, scopeKey);
    const dirtyRelativePaths = toConfigRelativePaths(target, deps.getDirtyFilePaths());
    const dirtySet = new Set(dirtyRelativePaths);
    const planProgress = fileProgress(progress.report, phase(3, 'Сверка файлов'));
    const planResult = await measureFullUpdatePhase(metrics, 'plan', nowClock, () => planRepositoryFullUpdate({
      target,
      configRoot: target.configRoot,
      dumpDir: dump.dir,
      baseHashes,
      snapshotHashes,
      statIndex,
      dirtyRelativePaths,
      now: nowClock,
      onFiles: planProgress,
      metrics,
    }));
    const operationBackupDir = buildOperationBackupDir(services, deps, target, 'update');
    backupDir = operationBackupDir;

    let currentPlan = planResult.plan;
    let localEntries: Record<string, KnownFileStat> = { ...planResult.localEntries };
    const iterationOutcomes: { choice: MergeChoice; merge: MergeApplyResult }[] = [];
    let structural = false;
    let completedFinalize!: FinalizeFullUpdateResult;
    let pendingRecord: FullUpdatePendingRecord | undefined;
    let pendingConflictEntries: MergePlanEntry[] = [];

    for (;;) {
      const conflicts = currentPlan.conflicts;
      let choice: MergeChoice = 'replace';
      if (!isMcp && conflicts.length > 0) {
        for (const entry of conflicts) {
          conflictDetails.set(
            entry.rel,
            createConflictDetails(
              entry,
              target,
              path.join(dump.dir, planResult.dumpRelByProjectRel[entry.rel] ?? entry.rel),
              dirtySet
            )
          );
        }
        const picked = await flowDeps.chooseConflictResolution({
          operationLabel: FULL_UPDATE_OPERATION_LABEL,
          objectLabel: target.displayName,
          conflictCount: conflicts.length,
          files: conflicts.map((entry) => entry.rel),
        });
        choice = picked === 'skip' ? 'keep-local' : picked;
      }
      const concurrent = await findConcurrentlyChangedEntries(currentPlan, target.configRoot, nowClock);
      if (concurrent.length > 0) {
        currentPlan = refreshPlanAfterConcurrentChanges(
          currentPlan,
          concurrent,
          target.configRoot,
          nowClock(),
          localEntries
        );
        continue;
      }
      applied = 'база уже обновлена, замена файлов не завершена. Повторите импорт из базы';
      const lease2 = await runRepositoryExclusive<Lease2Result>(services, flowDeps, label, async () => {
        progress.report(phase(4, 'Перенос файлов'));
        const applyPlan = isMcp && conflicts.length > 0 ? excludeConflictsFromPlan(currentPlan) : currentPlan;
        const merge = await measureFullUpdatePhase(metrics, 'apply', nowClock, () => applyFullUpdateMerge({
          projectRoot,
          target,
          dumpDir: dump.dir,
          plan: applyPlan,
          choice,
          backupDir: operationBackupDir,
          services,
        }));
        recordMergeResult(merge);
        const updatedEntries = updateLocalEntriesAfterApply(
          localEntries,
          currentPlan,
          merge,
          choice,
          target.configRoot
        );
        if (isMcp) {
          if (merge.skippedConcurrentFiles.length > 0) {
            const skippedPlan = planSkippedConcurrentAsConflicts(
              merge.skippedConcurrentFiles,
              target.configRoot,
              nowClock(),
              updatedEntries
            );
            pendingConflictEntries = [...conflicts, ...skippedPlan.conflicts];
          } else if (conflicts.length > 0) {
            pendingConflictEntries = conflicts;
          }
        } else if (merge.skippedConcurrentFiles.length > 0) {
          return { kind: 'skipped', merge, localEntries: updatedEntries };
        }
        progress.report(phase(5, 'Обновление кэшей и эталонов'));
        const finalize = await finalizeFullUpdateInLease({
          projectRoot,
          target,
          dumpDir: dump.dir,
          plan: planResult,
          backupDir: operationBackupDir,
          localEntries: updatedEntries,
          services,
          metrics,
          now: nowClock,
          saveHashCache: saveHashCacheImpl,
          saveFileStatIndex: saveFileStatIndexImpl,
        });
        recordFinalizeResult(finalize);
        if (finalize.syncError !== undefined) {
          throw new Error(finalize.syncError);
        }
        const savedPending = isMcp && pendingConflictEntries.length > 0
          ? saveFullUpdatePending(
            projectRoot,
            target,
            planResult,
            pendingConflictEntries,
            dump.dir,
            dirtyRelativePaths,
            deps.now
          )
          : undefined;
        return {
          kind: 'done',
          merge,
          localEntries: updatedEntries,
          finalize,
          ...(savedPending ? { pendingRecord: savedPending, conflictEntries: pendingConflictEntries } : {}),
        };
      });
      if (!lease2.acquired) {
        result.outcome = 'busy';
        result.databaseUpdated = true;
        result.fileSyncCompleted = false;
        const message = `«${target.displayName}»: база уже обновлена, файлы проекта не перенесены: `
          + 'операция хранилища занята.';
        services.outputChannel.appendLine(`[repository][file-sync][busy] ${message}`);
        flowDeps.notifyWarning(message);
        return result;
      }
      structural ||= computeFullUpdateStructuralChange(lease2.value.merge, currentPlan, target);
      iterationOutcomes.push({ choice, merge: lease2.value.merge });
      localEntries = lease2.value.localEntries;
      if (lease2.value.kind === 'skipped') {
        currentPlan = planSkippedConcurrentEntries(
          lease2.value.merge.skippedConcurrentFiles,
          target.configRoot,
          nowClock(),
          localEntries
        );
        continue;
      }
      completedFinalize = lease2.value.finalize;
      pendingRecord = lease2.value.pendingRecord;
      pendingConflictEntries = lease2.value.conflictEntries ?? [];
      break;
    }

    const keptLocalFiles = result.keptLocalFiles;
    applied = 'база уже обновлена, файлы проекта заменены';
    if (pendingRecord) {
      applied = 'база уже обновлена, файлы проекта заменены частично: есть конфликты';
    }

    for (const backup of completedFinalize.backups) {
      services.outputChannel.appendLine(`[repository][file-sync] резервная копия ${backup.rel}: ${backup.backupPath}`);
    }
    if (completedFinalize.cacheError !== undefined) {
      services.outputChannel.appendLine(`[repository][file-sync][warn] ${completedFinalize.cacheError}`);
      flowDeps.notifyWarning(
        `«${target.displayName}»: база уже обновлена, файлы проекта заменены, не удалось обновить кэши. Подробности в журнале.`
      );
    }
    reportSnapshotFailures(flowDeps, target.displayName, completedFinalize.snapshotFailures);

    if (isMcp && pendingRecord) {
      result.outcome = 'conflict';
      result.databaseUpdated = true;
      result.fileSyncCompleted = false;
      const pendingRepositoryDir = buildPendingRepositoryDir(projectRoot, target, pendingRecord.id);
      result.conflicts = pendingConflictEntries.map((entry) =>
        createConflictDetails(entry, target, path.join(pendingRepositoryDir, entry.rel), dirtySet)
      );
      result.pending = createFullUpdatePendingView(pendingRecord);
      progress.report(phase(6, 'Обновление навигатора'));
      await measureFullUpdatePhase(metrics, 'navigator', nowClock, () => finishPostMutation(services, {
        changedFiles: result.changedFiles,
        keptDivergentFiles: [
          ...keptLocalFiles,
          ...pendingConflictEntries.map((entry) => path.join(target.configRoot, entry.rel)),
        ],
        structural,
      }));
      services.supportService?.loadConfig(target.configRoot, { invalidateCache: true });
      return result;
    }

    result.conflicts = [...conflictDetails.values()];
    result.fileSyncCompleted = true;
    progress.report(phase(6, 'Обновление навигатора'));
    await measureFullUpdatePhase(metrics, 'navigator', nowClock, () => finishPostMutation(services, {
      changedFiles: result.changedFiles,
      keptDivergentFiles: keptLocalFiles,
      structural,
    }));
    services.supportService?.loadConfig(target.configRoot, { invalidateCache: true });

    if (!isMcp) {
      const planned: PlannedMergeSource[] = [{
        dir: dump.dir,
        entries: [{ fullName: getRootLockName(target), scope: ALL_SCOPE }],
        plan: EMPTY_PLAN,
      }];
      for (const outcome of iterationOutcomes) {
        await reportMergeOutcome(
          services,
          flowDeps,
          planned,
          { merge: outcome.merge, changedFiles: [] },
          outcome.choice,
          target.displayName
        );
      }
    }

    result.outcome = 'done';
    flowDeps.notifyInfo(`Конфигурация «${target.displayName}» обновлена из хранилища, файлы проекта заменены.`);
    if (connected) {
      const locksOutcome = await measureFullUpdatePhase(metrics, 'locks', nowClock, () => resumeRepositoryLocks(
        target,
        services,
        flowDeps,
        [],
        event => {
          progress.report({ ...event, ...phase(7, event.phase), target: event.target });
        }
      ));
      result.locksResumed = locksOutcome === 'done';
    }
  } catch (error) {
    result.outcome = 'failed';
    reportFlowError(services, flowDeps, applied ? `${label}: ${applied}` : label, error);
    if (backupDir) {
      reportBackupsAfterFailure(services, flowDeps, target.displayName, backupDir);
    }
  } finally {
    try {
      try {
        disposeDump?.();
      } finally {
        if (backupDir && fs.existsSync(backupDir)) {
          result.backupDir = backupDir;
        }
        progress.dispose();
      }
    } finally {
      // Строка метрик — в finally: при ошибке после планирования счётчики
      // должны отражать фактически выполненные фазы и не терять лог операции.
      services.outputChannel.appendLine(formatFullUpdateMetrics(metrics));
    }
  }
  return result;
}

function recordFlowDeps(deps: RepositoryFileSyncDeps, result: RepositoryFullUpdateResult): RepositoryFileSyncDeps {
  // Не spread: тесты передают прокси-объект внедрения, у которого spread теряет все методы.
  const overrides: Pick<RepositoryFileSyncDeps, 'notifyBusy' | 'notifyInfo' | 'notifyWarning' | 'notifyError'> = {
    notifyBusy: (message) => {
      result.messages.push(message);
      deps.notifyBusy(message);
    },
    notifyInfo: (message, actions) => {
      result.messages.push(message);
      deps.notifyInfo(message, actions);
    },
    notifyWarning: (message) => {
      result.warnings.push(message);
      deps.notifyWarning(message);
    },
    notifyError: (message) => {
      result.warnings.push(message);
      deps.notifyError(message);
    },
  };
  return new Proxy(deps, {
    get(target, prop, receiver): unknown {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return Reflect.get(overrides, prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function createConflictDetails(
  entry: MergePlanEntry,
  target: RepositoryTarget,
  repositoryPath: string,
  dirtySet: ReadonlySet<string>
): RepositoryFullUpdateConflict {
  return {
    path: entry.rel,
    kind: classifyMergeConflict(entry),
    binary: !isTextMergeFile(entry.rel),
    dirty: dirtySet.has(entry.rel),
    hasBaseline: entry.baseHash !== null,
    localHash: entry.localHash,
    repositoryHash: entry.repositoryHash,
    baseHash: entry.baseHash,
    comparison: {
      local: {
        path: path.join(target.configRoot, entry.rel),
        exists: entry.localHash !== null,
        hash: entry.localHash,
      },
      repository: {
        path: repositoryPath,
        exists: entry.repositoryHash !== null,
        hash: entry.repositoryHash,
      },
    },
    options: FULL_UPDATE_CONFLICT_OPTIONS,
  };
}

function collectSnapshotBaselineHashes(target: RepositoryTarget, repository: RepositoryService): Record<string, string> {
  const snapshots = repository.snapshots;
  const hashes: Record<string, string> = {};
  if (repository.lockState.isRootRecursiveLocked(target)) {
    Object.assign(hashes, snapshots.readRootManifestHashes(target) ?? {});
  }
  for (const unit of repository.listOwnLockedFullNames(target)) {
    Object.assign(hashes, snapshots.readSnapshotHashes(target, unit) ?? {});
  }
  return hashes;
}
