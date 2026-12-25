import type { OperationProgress, ReportProgress } from '../../../domain/OperationProgress';
import { patchHashCacheEntries } from '../../../infra/cache/HashCache';
import { describeFsError } from '../../../infra/fs/PathRemoval';
import { getRepositoryUnitAncestors } from '../../../infra/repository/RepositoryObjectNames';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { refreshRepositoryUi } from './RepositoryDatabaseSync';
import {
  applyMergeWithPostMutation,
  buildOperationBackupDir,
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  finishPostMutation,
  isObjectMissingInProject,
  loadBaseHashes,
  planMergeSources,
  reportFlowError,
  repositoryProgress,
  resolveMergeScope,
  runRepositoryExclusive,
  toDumpListName,
  type DumpScopeEntry,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
  type RepositoryMergeBatch,
} from './RepositoryFileSyncShared';

interface ImportedLocks {
  adopted: readonly string[];
  keptLocal: number;
}

/** Выгрузка из подключённой базы может содержать непомещённые изменения. */
export async function importExistingLocks(
  target: RepositoryTarget,
  anchor: string,
  members: readonly string[],
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps
): Promise<ImportedLocks> {
  const dump = await dumpExistingLocks(target, members, services, deps);
  if (!dump.ok) {
    throw new Error(`Не удалось выгрузить существующие захваты из базы: ${dump.reason}`);
  }
  try {
    const keptLocal = await mergeExistingLockDump(target, members, dump.dir, services, deps);
    registerImportedLocks(target, anchor, members, services);
    return { adopted: members, keptLocal };
  } finally {
    dump.dispose();
  }
}

function dumpExistingLocks(
  target: RepositoryTarget,
  members: readonly string[],
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps,
  report?: ReportProgress
) {
  return deps.dumpToTemp(target, {
    mode: 'partial',
    fullNames: members.map((name) => toDumpListName(name, target)),
  }, services, report);
}

async function mergeExistingLockDump(
  target: RepositoryTarget,
  members: readonly string[],
  dumpDir: string,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps,
  batch?: RepositoryMergeBatch
): Promise<number> {
  const snapshots = services.repositoryService.snapshots;
  const entries = members.map((fullName): DumpScopeEntry => {
    const scope = resolveMergeScope(target, fullName, dumpDir, 'unit');
    if (!scope) {
      throw new Error(`Не найдены файлы единицы «${fullName}» в выгрузке из базы.`);
    }
    return { fullName, scope };
  });
  // Эталон при освобождении получаем после отмены захвата в базе. Снимок от
  // предыдущего захвата и текущая выгрузка могут содержать другие версии объекта.
  members.forEach((name) => { snapshots.discard(target, name); });
  const planned = planMergeSources(services, deps, target, [{ dir: dumpDir, entries }], batch?.baseHashes);
  if (planned.some(({ plan }) => plan.skipped.length > 0)) {
    throw new Error('Выгрузка существующих захватов из базы неполная.');
  }
  const backupDir = buildOperationBackupDir(services, deps, target, 'lock');
  // Импорт с сохранением конфликтующих файлов не требует диалога. Сохраняем
  // аренду до записи захвата, чтобы другая операция не изменила базу между шагами.
  const { merge } = await applyMergeWithPostMutation(services, {
    target,
    sources: planned,
    choice: 'keep-local',
    backupDir,
    childObjects: { added: members.filter((name) =>
      getRepositoryUnitAncestors(name).length === 0 && isObjectMissingInProject(target, name)), removed: [] },
    onChangedFiles: deps.onChangedFiles,
    batch,
    onMergeReport: deps.onMergeReport,
    report: { operation: 'lock', objectLabel: target.displayName },
  });
  if (merge.repositoryCopies.length > 0) {
    services.outputChannel.appendLine(`[repository][file-sync] Копии версий из базы: ${merge.repositoryCopies.map((copy) => copy.repositoryPath).join(', ')}.`);
  }
  return merge.keptLocalFiles.length;
}

function registerImportedLocks(
  target: RepositoryTarget,
  anchor: string,
  members: readonly string[],
  services: RepositoryFileSyncServices
): void {
  services.repositoryService.lockState.applyLock(target, { anchor, members, mode: 'object', imported: true });
}

interface BatchResult {
  adopted: string[];
  failed: Map<string, string>;
  keptLocal: number;
}

export interface RepositoryResumeSummary {
  readonly adopted: readonly string[];
  readonly failed: readonly { readonly unit: string; readonly reason: string }[];
  readonly keptLocal: number;
  readonly warnings: readonly string[];
  readonly messages: readonly string[];
}

export type ResumeRepositoryLocksOutcome = 'done' | 'busy' | 'failed';

interface RepositoryResumeResult {
  readonly outcome: ResumeRepositoryLocksOutcome;
  readonly summary: RepositoryResumeSummary;
}

/**
 * Пакетный запуск после импорта/полного обновления или по кнопке в уведомлении.
 * `resumeRepositoryLocks` отдаёт исход `'done' | 'busy' | 'failed'` (#314),
 * `resumeRepositoryLocksWithSummary` — подробную сводку для `lockSync` MCP (#315).
 */
async function resumeRepositoryLocksCore(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  requested: readonly string[] = [],
  report?: ReportProgress
): Promise<RepositoryResumeResult> {
  const label = `Синхронизация собственных захватов «${target.displayName}»`;
  const warnings: string[] = [];
  const messages: string[] = [];
  let adopted: string[] = [];
  let failed: { unit: string; reason: string }[] = [];
  let keptLocal = 0;
  let outcome: ResumeRepositoryLocksOutcome = 'done';
  const capturedDeps: RepositoryFileSyncDeps = {
    ...deps,
    notifyBusy: (message) => { messages.push(message); deps.notifyBusy(message); },
    notifyInfo: (message, actions) => { messages.push(message); deps.notifyInfo(message, actions); },
    notifyWarning: (message) => { warnings.push(message); deps.notifyWarning(message); },
    notifyError: (message) => { warnings.push(message); deps.notifyError(message); },
  };
  let progress: ReturnType<typeof repositoryProgress> | undefined;
  try {
    const leased = await runRepositoryExclusive(services, capturedDeps, label, async () => {
      progress = repositoryProgress(services, report);
      progress.report({ operation: label, step: 1, steps: 3, phase: 'Проверка собственных захватов', target: target.displayName });
      const repository = services.repositoryService;
      const status = await repository.lockStatus.syncTargetUnderGuard(target);
      if (status.status !== 'synced') {
        if (status.status === 'not-connected' && requested.length === 0) {
          return;
        }
        throw new Error(status.status === 'failed' ? status.reason : 'не удалось подтвердить актуальное состояние захватов');
      }
      const result: BatchResult = { adopted: [], failed: new Map(), keptLocal: 0 };
      const unmarked = new Set(repository.lockState.getUnmarkedLocks(target));
      const confirmed = new Set(status.confirmedOwnElsewhere);
      const eligible = [...new Set([...status.ownElsewhere, ...requested])].filter((name) => {
        if (repository.getLockInfo(target, name).state === 'own') {
          return false;
        }
        if (unmarked.has(name)) {
          result.failed.set(name, '1С не отметила захват в текущей базе');
        } else if (!confirmed.has(name)) {
          result.failed.set(name, 'сервер не подтвердил собственный захват');
        } else {
          return true;
        }
        return false;
      });
      if (eligible.length > 0) {
        await syncEligibleLocks(target, eligible, result, services, capturedDeps, progress.report);
      }
      return result;
    });

    if (!leased.acquired) {
      outcome = 'busy';
    } else if (leased.value) {
      const result = leased.value;
      adopted = [...result.adopted];
      failed = [...result.failed].map(([unit, reason]) => ({ unit, reason }));
      keptLocal = result.keptLocal;
      reportBatch(target, result, services, capturedDeps);
    }
  } catch (error) {
    reportFlowError(services, capturedDeps, label, error);
    outcome = 'failed';
  } finally {
    progress?.dispose();
  }
  return {
    outcome,
    summary: { adopted, failed, keptLocal, warnings, messages },
  };
}

export async function resumeRepositoryLocks(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  requested: readonly string[] = [],
  report?: ReportProgress
): Promise<ResumeRepositoryLocksOutcome> {
  return (await resumeRepositoryLocksCore(target, services, deps, requested, report)).outcome;
}

export async function resumeRepositoryLocksWithSummary(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  requested: readonly string[] = [],
  report?: ReportProgress
): Promise<RepositoryResumeSummary> {
  return (await resumeRepositoryLocksCore(target, services, deps, requested, report)).summary;
}

async function syncEligibleLocks(
  target: RepositoryTarget,
  members: readonly string[],
  result: BatchResult,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps,
  report: ReportProgress
): Promise<void> {
  const batch = createMergeBatch(target, services);
  const merged: string[] = [];
  try {
    await importBatch(target, members, result, merged, batch, services, deps, report, 0, members.length);
    report({
      operation: 'Синхронизация собственных захватов', step: 3, steps: 3, phase: 'Обновление кэшей и сверка захватов',
      target: target.displayName, targets: { done: members.length, total: members.length },
    });
  } finally {
    await batch.finish();
  }

  if (merged.length === 0) {
    return;
  }
  // Запись кэша и слияние последующих единиц могли занять время. Открываем
  // редактирование только после записи базовой линии и итоговой сверки.
  const confirmed = await confirmCurrentOwnLocks(target, services);
  for (const member of merged) {
    if (!confirmed.includes(member)) {
      result.failed.set(member, 'захват больше не подтверждён для текущей базы');
      continue;
    }
    try {
      registerImportedLocks(target, member, [member], services);
      result.adopted.push(member);
    } catch (error) {
      result.failed.set(member, describeFsError(error));
    }
  }
}

function createMergeBatch(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices
): RepositoryMergeBatch & { finish(): Promise<void> } {
  const baseHashes = loadBaseHashes(services, target);
  const changed = new Map<string, string>();
  const deleted = new Set<string>();
  const changedFiles: string[] = [];
  const keptDivergentFiles: string[] = [];
  let structural = false;
  return {
    baseHashes,
    patch: (entries, removed) => {
      Object.assign(baseHashes, entries);
      for (const [file, hash] of Object.entries(entries)) {
        changed.set(file, hash);
        deleted.delete(file);
      }
      for (const file of removed) {
        Reflect.deleteProperty(baseHashes, file);
        changed.delete(file);
        deleted.add(file);
      }
    },
    recordMutation: (request) => {
      changedFiles.push(...request.changedFiles);
      keptDivergentFiles.push(...request.keptDivergentFiles);
      structural ||= request.structural;
    },
    finish: async () => {
      if (changed.size + deleted.size > 0) {
        patchHashCacheEntries(
          services.workspaceFolder.uri.fsPath,
          target.configKind,
          target.configRoot,
          target.extensionName ?? '',
          Object.fromEntries(changed),
          [...deleted]
        );
      }
      // Перечитывание дерева запускает детектор изменений, которому нужны уже записанные хеши.
      await finishPostMutation(services, { changedFiles, keptDivergentFiles, structural });
    },
  };
}

async function confirmCurrentOwnLocks(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices
): Promise<readonly string[]> {
  const repository = services.repositoryService;
  const latest = await repository.lockStatus.syncTargetUnderGuard(target);
  const unmarked = new Set(repository.lockState.getUnmarkedLocks(target));
  return latest.status === 'synced' ? latest.confirmedOwnElsewhere.filter((name) => !unmarked.has(name)) : [];
}

/** При отказе общей выгрузки Конфигуратор может выгрузить исправные единицы по отдельности. */
async function importBatch(
  target: RepositoryTarget,
  members: readonly string[],
  result: BatchResult,
  merged: string[],
  batch: RepositoryMergeBatch,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps,
  report: ReportProgress,
  offset: number,
  total: number
): Promise<void> {
  const phase: OperationProgress = {
    operation: 'Синхронизация собственных захватов', step: 2, steps: 3, phase: 'Выгрузка захватов',
    target: members.length === 1 ? members[0] : target.displayName, targets: { done: offset, total },
  };
  report(phase);
  const dump = await dumpExistingLocks(target, members, services, deps, event => {
    report({ ...phase, percent: event.percent });
  }).catch((error: unknown) =>
    ({ ok: false as const, reason: describeFsError(error) }));
  if (!dump.ok) {
    if (members.length === 1) {
      result.failed.set(members[0], dump.reason);
      return;
    }
    for (const [index, member] of members.entries()) {
      await importBatch(target, [member], result, merged, batch, services, deps, report, offset + index, total);
    }
    return;
  }
  try {
    for (const [index, member] of members.entries()) {
      report({ ...phase, phase: 'Слияние файлов', target: member, targets: { done: offset + index, total } });
      // Пока сливалась предыдущая единица, захват мог измениться на сервере.
      const confirmed = await confirmCurrentOwnLocks(target, services);
      if (!confirmed.includes(member)) {
        result.failed.set(member, 'захват больше не подтверждён для текущей базы');
        continue;
      }
      try {
        result.keptLocal += await mergeExistingLockDump(target, [member], dump.dir, services, deps, batch);
        merged.push(member);
      } catch (error) {
        result.failed.set(member, describeFsError(error));
      }
    }
  } finally {
    dump.dispose();
  }
}

function reportBatch(
  target: RepositoryTarget,
  { adopted, failed, keptLocal }: BatchResult,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps
): void {
  if (adopted.length === 0 && failed.size === 0) {
    return;
  }
  refreshRepositoryUi(services);
  if (adopted.length > 0) {
    deps.onAffectedUnits?.(adopted);
  }
  for (const [member, reason] of failed) {
    services.outputChannel.appendLine(`[repository][locks] ${target.displayName}: ${member} — ${reason}.`);
  }
  const summary = `«${target.displayName}»: синхронизировано захватов — ${String(adopted.length)}.`;
  const local = keptLocal > 0 ? ` Локальные правки сохранены (${String(keptLocal)} файлов). Копии версий из базы указаны в журнале.` : '';
  if (failed.size > 0 || keptLocal > 0) {
    const failure = failed.size > 0 ? ` Не удалось синхронизировать — ${String(failed.size)}. Подробности в журнале.` : '';
    deps.notifyWarning(summary + failure + local);
  } else {
    deps.notifyInfo(summary);
  }
}
