import type * as vscode from 'vscode';
import type { CommandServices } from '../_shared';
import { registerRepositoryAdministrationCommands } from './RepositoryAdministrationCommands';
import { DEFAULT_REPOSITORY_BIND_DEPS, type RepositoryBindDeps } from './RepositoryBindFlow';
import { registerRepositoryConnectionCommands } from './RepositoryConnectionCommands';
import { DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS, type RepositoryDatabaseSyncDeps } from './RepositoryDatabaseSync';
import { DEFAULT_REPOSITORY_FILE_SYNC_DEPS, type RepositoryFileSyncDeps } from './RepositoryFileSyncShared';
import { registerRepositoryObjectCommands } from './RepositoryObjectCommands';

/**
 * Регистрирует команды работы с хранилищем конфигурации.
 */
export function registerRepositoryCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  bindDeps: RepositoryBindDeps = DEFAULT_REPOSITORY_BIND_DEPS,
  databaseDeps: RepositoryDatabaseSyncDeps = DEFAULT_REPOSITORY_DATABASE_SYNC_DEPS
): void {
  registerRepositoryConnectionCommands(context, services, deps, bindDeps);
  registerRepositoryObjectCommands(context, services, deps, databaseDeps);
  registerRepositoryAdministrationCommands(context, services, deps);
}
