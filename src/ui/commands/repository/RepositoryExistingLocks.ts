import { describeFsError } from '../../../infra/fs/PathRemoval';
import { getRepositoryUnitAncestors } from '../../../infra/repository/RepositoryObjectNames';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import { refreshRepositoryUi } from './RepositoryDatabaseSync';
import {
  applyMergeWithPostMutation,
  buildOperationBackupDir,
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  isObjectMissingInProject,
  planMergeSources,
  reportFlowError,
  resolveMergeScope,
  runRepositoryExclusive,
  toDumpListName,
  type DumpScopeEntry,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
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
    return await applyExistingLockDump(target, anchor, members, dump.dir, services, deps);
  } finally {
    dump.dispose();
  }
}

function dumpExistingLocks(
  target: RepositoryTarget,
  members: readonly string[],
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps
) {
  return deps.dumpToTemp(target, {
    mode: 'partial',
    fullNames: members.map((name) => toDumpListName(name, target)),
  }, services);
}

async function applyExistingLockDump(
  target: RepositoryTarget,
  anchor: string,
  members: readonly string[],
  dumpDir: string,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps
): Promise<ImportedLocks> {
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
  const planned = planMergeSources(services, deps, target, [{ dir: dumpDir, entries }]);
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
  });
  services.repositoryService.lockState.applyLock(target, {
    anchor,
    members,
    mode: 'object',
    imported: true,
  });
  if (merge.repositoryCopies.length > 0) {
    services.outputChannel.appendLine(`[repository][file-sync] Копии версий из базы: ${merge.repositoryCopies.map((copy) => copy.repositoryPath).join(', ')}.`);
  }
  return { adopted: members, keptLocal: merge.keptLocalFiles.length };
}

interface BatchResult {
  adopted: string[];
  failed: Map<string, string>;
  keptLocal: number;
}

/** Пакетный запуск после импорта или по кнопке в уведомлении. */
export async function resumeRepositoryLocks(
  target: RepositoryTarget,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  requested: readonly string[] = []
): Promise<void> {
  const label = `Синхронизация собственных захватов «${target.displayName}»`;
  try {
    const leased = await runRepositoryExclusive(services, deps, label, async () => {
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
        await importBatch(target, eligible, result, services, deps);
      }
      return result;
    });

    if (leased.acquired && leased.value) {
      reportBatch(target, leased.value, services, deps);
    }
  } catch (error) {
    reportFlowError(services, deps, label, error);
  }
}

/** При отказе общей выгрузки Конфигуратор может выгрузить исправные единицы по отдельности. */
async function importBatch(
  target: RepositoryTarget,
  members: readonly string[],
  result: BatchResult,
  services: RepositoryFileSyncServices,
  deps: RepositoryFileSyncDeps
): Promise<void> {
  const dump = await dumpExistingLocks(target, members, services, deps).catch((error: unknown) =>
    ({ ok: false as const, reason: describeFsError(error) }));
  if (!dump.ok) {
    if (members.length === 1) {
      result.failed.set(members[0], dump.reason);
      return;
    }
    for (const member of members) {
      await importBatch(target, [member], result, services, deps);
    }
    return;
  }
  try {
    const repository = services.repositoryService;
    // Состояние из предыдущего опроса может быть уже неактуально, пока Конфигуратор выгружает файлы.
    const latest = await repository.lockStatus.syncTargetUnderGuard(target);
    const confirmed = new Set(latest.status === 'synced' ? latest.confirmedOwnElsewhere : []);
    const unmarked = new Set(repository.lockState.getUnmarkedLocks(target));
    for (const member of members) {
      if (!confirmed.has(member) || unmarked.has(member)) {
        result.failed.set(member, 'захват больше не подтверждён для текущей базы');
        continue;
      }
      try {
        const { keptLocal } = await applyExistingLockDump(target, member, [member], dump.dir, services, deps);
        result.adopted.push(member);
        result.keptLocal += keptLocal;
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
