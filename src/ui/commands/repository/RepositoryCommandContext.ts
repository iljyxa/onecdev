import * as vscode from 'vscode';
import type { RepositoryNodeRef, RepositoryService, RepositoryTarget } from '../../../infra/repository/RepositoryService';
import type { CommandServices, NodeArg } from '../_shared';
import type { RepositoryCliCommandServices } from './RepositoryCommandRunner';
import { ensureRepositoryGuardFree, type RepositoryFileSyncDeps } from './RepositoryFileSyncShared';

type RepositoryCommandNode = NodeArg & RepositoryNodeRef;
type RepositoryXmlNode = RepositoryCommandNode & { xmlPath: string };

export function requireRootTarget(services: CommandServices, node: NodeArg): RepositoryTarget | null {
  const repositoryNode = node as RepositoryCommandNode | undefined;
  if (!repositoryNode?.xmlPath || (repositoryNode.nodeKind !== 'configuration' && repositoryNode.nodeKind !== 'extension')) {
    void vscode.window.showWarningMessage('Команда хранилища доступна только для корня основной конфигурации или расширения.');
    return null;
  }

  return services.repositoryService.resolveTargetByXmlPath(repositoryNode.xmlPath);
}

/**
 * Корень конфигурации для команды Конфигуратора и заголовок её аренды guard'а.
 * Занятость проверяется до форм и диалогов: иначе пользователь заполнял бы их ради
 * процесса, который всё равно не стартует.
 */
export function requireFreeRootTarget(
  services: CommandServices,
  deps: RepositoryFileSyncDeps,
  node: NodeArg,
  operation: string,
  requireConnection: boolean
): { target: RepositoryTarget; title: string } | null {
  const target = requireRootTarget(services, node);
  if (!target || (requireConnection && !ensureConnected(services.repositoryService, target))) {
    return null;
  }
  const title = `${operation}: ${target.displayName}`;
  return ensureRepositoryGuardFree(services, deps, title) ? { target, title } : null;
}

export function requireRepositoryNode(services: CommandServices, node: NodeArg): RepositoryXmlNode | null {
  const repositoryNode = node as RepositoryCommandNode | undefined;
  if (!repositoryNode?.xmlPath) {
    void vscode.window.showWarningMessage('Команда хранилища доступна только для узлов конфигурации с XML.');
    return null;
  }

  const target = services.repositoryService.resolveTargetByXmlPath(repositoryNode.xmlPath);
  if (!target || !ensureConnected(services.repositoryService, target)) {
    return null;
  }

  return repositoryNode as RepositoryXmlNode;
}

export function ensureConnected(repositoryService: RepositoryService, target: RepositoryTarget): boolean {
  if (!repositoryService.hasBinding(target) || !repositoryService.isConnected(target)) {
    void vscode.window.showWarningMessage(`Для "${target.displayName}" нет активного подключения к хранилищу.`);
    return false;
  }
  return true;
}

export function toCliServices(services: CommandServices): RepositoryCliCommandServices {
  return {
    workspaceFolder: services.workspaceFolder,
    outputChannel: services.outputChannel,
    repositoryService: services.repositoryService,
    projectSecretStorage: services.projectSecretStorage,
    configurationOperationGuard: services.configurationOperationGuard,
  };
}
