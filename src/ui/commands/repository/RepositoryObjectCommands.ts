import * as vscode from 'vscode';
import type { CommandServices, NodeArg } from '../_shared';
import {
  DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS,
  ensureTargetUpdatedBeforeCommit,
  refreshRepositoryUi,
  type RepositoryDatabaseSyncDeps,
} from './RepositoryDatabaseSync';
import { askRecursiveMode, promptRepositoryVersion } from './RepositoryCommandDialogs';
import { ensureConnected, requireRepositoryNode, requireRootTarget } from './RepositoryCommandContext';
import { ensureRepositoryGuardFree, type RepositoryFileSyncDeps } from './RepositoryFileSyncShared';
import { runRepositoryFullUpdate } from './RepositoryFullUpdate';
import { runRepositoryLockFlow, runRepositoryUpdateFlow } from './RepositoryLockSync';
import { runRepositoryCommitFlow, runRepositoryUnlockFlow } from './RepositoryUnlockSync';

export function registerRepositoryObjectCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  deps: RepositoryFileSyncDeps,
  databaseDeps: RepositoryDatabaseSyncDeps = DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('onecdev.repository.lock', async (node: NodeArg) => {
      const repositoryNode = requireRepositoryNode(services, node);
      if (!repositoryNode) {
        return;
      }
      const label = repositoryNode.label ?? 'выбранный узел';
      // Занятость проверяется до вопросов пользователю: иначе он отвечал бы на них
      // ради операции, которая всё равно не стартует.
      if (!ensureRepositoryGuardFree(services, deps, `Захват «${label}»`)) {
        return;
      }

      const recursive = await askRecursiveMode(
        'Захват объектов',
        label,
        services.repositoryService.canApplyRecursively(repositoryNode)
      );
      if (recursive === undefined) {
        return;
      }

      if (await runRepositoryLockFlow(repositoryNode, recursive, services, deps) === 'done') {
        refreshRepositoryUi(services);
      }
    }),

    vscode.commands.registerCommand('onecdev.repository.unlock', async (node: NodeArg) => {
      const repositoryNode = requireRepositoryNode(services, node);
      if (!repositoryNode) {
        return;
      }
      const label = repositoryNode.label ?? 'выбранный узел';
      if (!ensureRepositoryGuardFree(services, deps, `Освобождение «${label}»`)) {
        return;
      }

      const recursive = await askRecursiveMode(
        'Освобождение объектов',
        label,
        services.repositoryService.canApplyRecursively(repositoryNode)
      );
      if (recursive === undefined) {
        return;
      }

      // Правки живут в файлах выгрузки, а не в базе: для пользователя освобождение — всегда
      // «отпустить объект». Без -force Конфигуратор лишь отказывает на изменённом в базе объекте (#190).
      if (await runRepositoryUnlockFlow(repositoryNode, { recursive, force: true }, services, deps) === 'done') {
        refreshRepositoryUi(services);
      }
    }),

    vscode.commands.registerCommand('onecdev.repository.commit', async (node: NodeArg) => {
      const repositoryNode = requireRepositoryNode(services, node);
      if (!repositoryNode) {
        return;
      }
      if (!ensureRepositoryGuardFree(services, deps, `Помещение «${repositoryNode.label ?? 'выбранный узел'}»`)) {
        return;
      }

      const target = services.repositoryService.resolveTargetByXmlPath(repositoryNode.xmlPath);
      if (!target) {
        return;
      }

      const updatedBeforeCommit = await ensureTargetUpdatedBeforeCommit(target, services, databaseDeps);
      if (!updatedBeforeCommit) {
        return;
      }

      const fullName = services.repositoryService.resolveFullName(repositoryNode);
      const initiallyLocked = fullName ? services.repositoryService.isLocked(target, fullName) : false;
      const formData = await services.repositoryCommitViewProvider.show(
        repositoryNode.label ?? target.displayName,
        initiallyLocked
      );
      if (!formData) {
        return;
      }
      if (!formData.comment.trim()) {
        await vscode.window.showWarningMessage('Для помещения требуется комментарий.');
        return;
      }

      if (!(await ensureTargetUpdatedBeforeCommit(target, services, databaseDeps))) {
        return;
      }

      if (await runRepositoryCommitFlow(repositoryNode, formData, services, deps) === 'done') {
        refreshRepositoryUi(services);
      }
    }),

    vscode.commands.registerCommand('onecdev.repository.update', (node: NodeArg) =>
      runRepositoryUpdateCommand(services, deps, node, false)
    ),

    vscode.commands.registerCommand('onecdev.repository.updateToVersion', (node: NodeArg) =>
      runRepositoryUpdateCommand(services, deps, node, true)
    ),

    vscode.commands.registerCommand('onecdev.repository.fullUpdate', (node: NodeArg) => {
      const target = requireRootTarget(services, node);
      if (target && ensureConnected(services.repositoryService, target)) {
        return runRepositoryFullUpdate(target, services, deps);
      }
    })
  );
}

/**
 * Получение из хранилища: актуальной версии или указанной (`withVersion`). Номер
 * версии спрашивается раньше режимов — без него остальные ответы не нужны.
 */
async function runRepositoryUpdateCommand(
  services: CommandServices,
  deps: RepositoryFileSyncDeps,
  node: NodeArg,
  withVersion: boolean
): Promise<void> {
  const repositoryNode = requireRepositoryNode(services, node);
  if (!repositoryNode) {
    return;
  }
  const label = repositoryNode.label ?? 'выбранный узел';
  if (!ensureRepositoryGuardFree(services, deps, `Получение «${label}»`)) {
    return;
  }

  const title = withVersion ? 'Получение версии из хранилища' : 'Получение из хранилища';
  const version = withVersion ? await promptRepositoryVersion(title) : undefined;
  if (withVersion && version === undefined) {
    return;
  }
  const recursive = await askRecursiveMode(title, label, services.repositoryService.canApplyRecursively(repositoryNode));
  if (recursive === undefined) {
    return;
  }
  // `-Force` всегда: на стенде 8.5.1 он не меняет результат (новые и удалённые объекты
  // применяются и без него), а по документации платформы подтверждает их получение —
  // вопрос пользователю ничего бы не решал (issue #80).
  if (await runRepositoryUpdateFlow(repositoryNode, { recursive, force: true, version }, services, deps) === 'done') {
    refreshRepositoryUi(services);
  }
}
