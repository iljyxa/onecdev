import { fileProgress } from '../../../domain/ConfigurationProgress';
import type { OperationProgress, ReportProgress } from '../../../domain/OperationProgress';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { collectSnapshotProjectFilesAsync, syncDirectorySnapshotAsync } from '../../../infra/agent/DirectorySnapshot';
import { buildHashSnapshotAsync, buildScopeKey, saveHashCache } from '../../../infra/cache/HashCache';
import { saveMetadataCacheForEntryAsync } from '../../../infra/cache/MetadataCache';
import { describeFsError } from '../../../infra/fs/PathRemoval';
import { resolveXmlPathByFullName } from '../../../infra/repository/RepositoryDumpPlan';
import { expandSubordinateUnits } from '../../../infra/repository/RepositoryDumpRounds';
import { inspectRepositoryReplacement } from '../../../infra/repository/RepositoryReplacement';
import { resolveObjectScope } from '../../../infra/repository/RepositoryObjectScope';
import type { RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { CommandServices } from '../_shared';
import { resumeRepositoryLocks } from './RepositoryExistingLocks';
import { buildRepositoryUpdateRequest } from './RepositoryCommandRunner';
import {
  ensureRepositoryGuardFree,
  finishPostMutation,
  reportCliOutcome,
  reportFlowError,
  repositoryProgress,
  runRepositoryExclusive,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
  type RepositoryDumpToTempResult,
} from './RepositoryFileSyncShared';
import {
  captureRootManifestStep,
  captureUnitSnapshotStep,
  reportSnapshotFailures,
  type SnapshotStepFailure,
} from './RepositorySnapshotSteps';

const REPOSITORY_FULL_UPDATE_TITLE = 'Обновить конфигурацию из хранилища';
export type RepositoryFullUpdateServices = RepositoryFileSyncServices & Pick<CommandServices, 'markConfigurationsClean' | 'scanUnloadedChanges'>;

export interface RepositoryFullUpdateDeps {
  confirm(message: string): Promise<boolean>;
  saveHashCache: typeof saveHashCache;
}

/* c8 ignore start -- адаптер модального окна */
const DEFAULT_FULL_UPDATE_DEPS: RepositoryFullUpdateDeps = {
  confirm: async (message) => {
    const replace = 'Заменить файлы';
    return await vscode.window.showWarningMessage(REPOSITORY_FULL_UPDATE_TITLE, { modal: true, detail: message }, replace) === replace;
  },
  saveHashCache,
};
/* c8 ignore stop */

export async function runRepositoryFullUpdate(
  target: RepositoryTarget,
  services: RepositoryFullUpdateServices,
  deps: RepositoryFileSyncDeps,
  fullUpdateDeps: RepositoryFullUpdateDeps = DEFAULT_FULL_UPDATE_DEPS,
  report?: ReportProgress
): Promise<void> {
  const label = `Обновление «${target.displayName}» из хранилища`;
  if (!ensureRepositoryGuardFree(services, deps, label)) {
    return;
  }
  const progress = repositoryProgress(services, report);
  const steps = services.repositoryService.isConnected(target) ? 8 : 7;
  const phase = (step: number, name: string): OperationProgress => ({
    operation: REPOSITORY_FULL_UPDATE_TITLE, target: target.displayName, step, steps, phase: name,
  });
  let applied = '';
  let disposeDump: (() => void) | undefined;
  try {
    const inspected = fileProgress(progress.report, phase(1, 'Проверка локальных изменений'));
    const changes = await inspectRepositoryReplacement(
      target, services.workspaceFolder.uri.fsPath, services.repositoryService,
      entry => services.scanUnloadedChanges(entry, inspected), deps.getDirtyFilePaths()
    );
    if (!await fullUpdateDeps.confirm(describeReplacement(changes))) {
      return;
    }
    const leased = await runRepositoryExclusive(services, deps, label, async () => {
      progress.report(phase(2, 'Обновление базы из хранилища'));
      const cli = await deps.runRepositoryCli({
        ...buildRepositoryUpdateRequest(target, undefined, target.displayName, { force: true }), externalProgress: true,
      }, services);
      if (cli.status !== 'done') {
        reportCliOutcome(cli, label, deps);
        return false;
      }
      applied = 'база уже обновлена, файлы проекта остались прежними';
      const dumpPhase = phase(3, 'Выгрузка из базы');
      progress.report(dumpPhase);
      const dump = await acquireFullDump(target, services, deps, event => {
        progress.report({ ...dumpPhase, percent: event.percent });
      });
      if (!dump.ok) {
        deps.notifyError(`«${target.displayName}»: ${applied}. Выгрузка не выполнена (${dump.reason}). Выполните «Импортировать из базы».`);
        return false;
      }
      disposeDump = () => dump.dispose();
      if (!fs.existsSync(path.join(dump.dir, 'Configuration.xml'))) {
        deps.notifyError(`«${target.displayName}»: ${applied}. В выгрузке нет Configuration.xml. Выполните «Импортировать из базы».`);
        return false;
      }
      // Пока worker переносит файлы и строит кэши, другая команда не должна увидеть промежуточную выгрузку.
      applied = 'база уже обновлена, замена файлов не завершена. Повторите импорт из базы';
      await applyFullDump(target, dump.dir, services, deps, fullUpdateDeps,
        (step, name) => fileProgress(progress.report, phase(step, name)),
        () => { applied = 'база уже обновлена, файлы проекта заменены'; });
      return true;
    });
    // Продолжение захватов получает собственную аренду после освобождения основной.
    if (leased.acquired && leased.value && steps === 8) {
      await resumeRepositoryLocks(target, services, deps, [], event => {
        progress.report({ ...event, ...phase(8, event.phase), target: event.target });
      });
    }
  } catch (error) {
    reportFlowError(services, deps, applied ? `${label}: ${applied}` : label, error);
  } finally {
    try {
      disposeDump?.();
    } finally {
      progress.dispose();
    }
  }
}

async function acquireFullDump(
  target: RepositoryTarget,
  services: RepositoryFullUpdateServices,
  deps: RepositoryFileSyncDeps,
  report: ReportProgress
): Promise<RepositoryDumpToTempResult> {
  try {
    return await deps.dumpToTemp(target, { mode: 'full' }, services, report);
  } catch (error) {
    return { ok: false, reason: describeFsError(error) };
  }
}

function describeReplacement(
  { relativeRoot, unloadedCount, modifiedUnits, dirtyFiles }: Awaited<ReturnType<typeof inspectRepositoryReplacement>>
): string {
  const details = [
    `Файлы «${relativeRoot}» будут полностью заменены выгрузкой из базы после получения из хранилища.`,
    'Изменения в файлах, не помещённые в хранилище, будут потеряны.',
  ];
  if (unloadedCount > 0) {
    details.push(`Не загружено в базу файлов: ${String(unloadedCount)}.`);
  }
  if (modifiedUnits > 0) {
    details.push(`Захваченные объекты с локальными правками: ${String(modifiedUnits)}.`);
  }
  if (dirtyFiles > 0) {
    details.push(`Файлы с несохранёнными правками в редакторах: ${String(dirtyFiles)}.`);
  }
  return details.join('\n');
}

async function applyFullDump(
  target: RepositoryTarget,
  dumpDir: string,
  services: RepositoryFullUpdateServices,
  deps: RepositoryFileSyncDeps,
  fullUpdateDeps: RepositoryFullUpdateDeps,
  start: (step: number, name: string) => ReturnType<typeof fileProgress>,
  onReplaced: () => void
): Promise<void> {
  const projectRoot = services.workspaceFolder.uri.fsPath;
  const scopeKey = buildScopeKey(target.configKind, target.configRoot, target.extensionName);
  // Снимок должен описывать выгрузку из базы, даже если пользователь сохранит файл сразу после замены каталога.
  const baseline = await buildHashSnapshotAsync(scopeKey, dumpDir, start(4, 'Расчёт хешей выгрузки'));
  const onFiles = start(5, 'Перенос файлов');
  const changedFiles = await collectSnapshotProjectFilesAsync(dumpDir, target.configRoot);
  services.suppressConfigurationReloadForFiles(changedFiles);
  const assertWrite = services.assertProjectWriteTarget;
  const checkWrite = assertWrite
    ? (directory: string) => {
        assertWrite(directory, { replaceDirectory: true });
      }
    : undefined;
  checkWrite?.(target.configRoot);
  await syncDirectorySnapshotAsync(dumpDir, target.configRoot, onFiles,
    checkWrite ? { beforeWrite: checkWrite } : {});
  onReplaced();
  start(6, 'Обновление кэша метаданных');
  const snapshotFailures = refreshLockSnapshots(target, services);
  try {
    fullUpdateDeps.saveHashCache(projectRoot, baseline);
    services.markConfigurationsClean([target.configRoot]);
    await saveMetadataCacheForEntryAsync(projectRoot, scopeKey, { kind: target.configKind, rootPath: target.configRoot });
  } catch (error) {
    services.outputChannel.appendLine(`[repository][file-sync][warn] ${describeFsError(error)}`);
    deps.notifyWarning(`«${target.displayName}»: база уже обновлена, файлы проекта заменены, не удалось обновить кэши. Подробности в журнале.`);
  }
  start(7, 'Обновление навигатора');
  services.supportService?.loadConfig(target.configRoot, { invalidateCache: true });
  await finishPostMutation(services, { changedFiles, keptDivergentFiles: [], structural: true });
  reportSnapshotFailures(deps, target.displayName, snapshotFailures);
  deps.notifyInfo(`Конфигурация «${target.displayName}» обновлена из хранилища, файлы проекта заменены.`);
}

function refreshLockSnapshots(target: RepositoryTarget, services: RepositoryFullUpdateServices): SnapshotStepFailure[] {
  const repository = services.repositoryService;
  const { snapshots } = repository;
  const failures = repository.lockState.isRootRecursiveLocked(target)
    ? captureRootManifestStep(services, target, () => snapshots.captureRootManifest(target))
    : [];
  for (const unit of repository.listOwnLockedFullNames(target)) {
    failures.push(...captureUnitSnapshotStep(services, target, unit, () => {
      const scope = resolveObjectScope(target.configRoot, unit, target, 'unit');
      if (!scope) {
        snapshots.captureEmpty(target, unit);
        return;
      }
      const xml = resolveXmlPathByFullName(target.configRoot, unit);
      const subordinates = xml ? expandSubordinateUnits(unit, xml) : undefined;
      snapshots.captureFromProject(target, unit, scope, 'unit', subordinates);
    }));
  }
  return failures;
}
