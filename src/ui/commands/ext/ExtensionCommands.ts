import { importPhase, uploadPhase } from '../../../domain/ConfigurationProgress';
import { startOperationProgress } from '../operationProgress';
import * as vscode from 'vscode';
import type { CommandServices, NodeArg } from '../_shared';
import {
  extractExtensionTarget,
  runCompileExtension,
  runDecompileExtension,
  runDecompileMainConfiguration,
  runUpdateMainConfiguration,
  runUpdateExtension,
  listConnectedDatabaseExtensions,
} from './ExtensionCommandRunner';
import { collectImportTargets, extractRootConfigurationTarget } from './configurationCommandTargets';
import {
  configurationHooks,
  runExclusiveConfigurationOperation,
  runWithStandaloneServerStopped,
  showConfigurationCommandError,
  yieldToUi,
} from './configurationOperation';
import { notifyConfigurationOperationBusy } from './configurationOperationBusy';
import { type ConfigurationCommandOutcome, failedOutcome } from './configurationCommandOutcome';
import { isConfigurationTargetRequest, orderConfigurationTargets, selectConfigurationTargets } from './configurationTargetSelection';
import { pickChangedConfigurations, pickImportTargets } from './configurationTargetPickers';
import { loadSelectedObjects } from './SelectiveLoadCommand';
import { type ConnectExtensionDeps, connectExtension } from './connectExtension';

import { resumeRepositoryLocks } from '../repository/RepositoryExistingLocks';
import type { RepositoryFileSyncDeps } from '../repository/RepositoryFileSyncShared';

interface ActionItem extends vscode.QuickPickItem {
  actionId: 'import' | 'update' | 'compileAndUpdateExt';
}

/**
 * Точки запуска Конфигуратора и модальные диалоги выбора в командах
 * подключения расширения и пакетного импорта/обновления. Внедряются, чтобы
 * захват общего guard'а, судьбу каталога `src/cfe/<имя>` и исход команды можно
 * было проверить без процесса 1С и без участия человека.
 */
export interface ExtensionCommandsDeps extends ConnectExtensionDeps {
  readonly decompileMainConfiguration: typeof runDecompileMainConfiguration;
  readonly updateMainConfiguration: typeof runUpdateMainConfiguration;
  readonly updateExtension: typeof runUpdateExtension;
  readonly pickImportTargets: typeof pickImportTargets;
  readonly pickChangedConfigurations: typeof pickChangedConfigurations;
  readonly repositoryFileSync?: RepositoryFileSyncDeps;
}

export const DEFAULT_EXTENSION_COMMANDS_DEPS: ExtensionCommandsDeps = {
  listDatabaseExtensions: listConnectedDatabaseExtensions,
  decompileExtension: runDecompileExtension,
  decompileMainConfiguration: runDecompileMainConfiguration,
  updateMainConfiguration: runUpdateMainConfiguration,
  updateExtension: runUpdateExtension,
  pickImportTargets,
  pickChangedConfigurations,
};

async function resumeLocksAfterImport(
  rootPath: string,
  services: CommandServices,
  deps?: RepositoryFileSyncDeps
): Promise<void> {
  const repository = services.repositoryService;
  const target = repository.resolveTargetByConfigRoot(rootPath);
  if (target && repository.isConnected(target)) {
    await resumeRepositoryLocks(target, services, deps);
  }
}

/** Регистрирует команды управления расширением 1С. */
export function registerExtensionCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  deps: ExtensionCommandsDeps = DEFAULT_EXTENSION_COMMANDS_DEPS
): void {
  context.subscriptions.push(
    // Аргумент — запрос выбора от MCP-моста; UI передаёт undefined или узел
    // дерева, и тогда выбор остаётся интерактивным.
    vscode.commands.registerCommand('onecdev.importConfigurations', async (request?: unknown): Promise<ConfigurationCommandOutcome> => {
      // Ранняя проверка — чтобы не показывать выбор конфигураций, когда импорт
      // всё равно не стартует; окончательный захват — после выбора.
      const heldBy = services.configurationOperationGuard.heldBy;
      if (heldBy !== undefined) {
        notifyConfigurationOperationBusy();
        return { status: 'busy', heldBy };
      }

      const targets = collectImportTargets(
        services.treeProvider.getEntries(),
        services.workspaceFolder.uri.fsPath
      );
      if (targets.length === 0) {
        // Без await: вызывающий (MCP-мост) ждёт исход команды, а не закрытия
        // предупреждения человеком.
        void vscode.window.showWarningMessage('Нет каталога src/cf для импорта основной конфигурации.');
        return { status: 'no-targets' };
      }

      const selection = await selectConfigurationTargets(
        targets,
        isConfigurationTargetRequest(request) ? request : undefined,
        'import',
        deps.pickImportTargets
      );
      if (selection.kind !== 'selected') {
        return selection.kind === 'cancelled' ? { status: 'cancelled' } : selection.outcome;
      }

      const acquired = services.configurationOperationGuard.tryAcquireOrHeldBy('Импорт конфигураций');
      if (!acquired.acquired) {
        notifyConfigurationOperationBusy();
        return { status: 'busy', heldBy: acquired.heldBy };
      }
      const { lease } = acquired;
      const progress = startOperationProgress(services);
      progress.report({ ...importPhase(1, 'подготовка'), operation: 'Импорт конфигураций' });
      await yieldToUi();
      const completedRootPaths: string[] = [];
      const completedNames: string[] = [];
      // Заполняется одновременно с `return false` операции, поэтому при
      // неуспехе всегда содержит имя; `string`, а не `string | undefined` — TS
      // не видит присваивания внутри замыкания и сузил бы тип до `undefined`.
      let stoppedAt = '';
      let incomplete: string | undefined;
      try {
        const ok = await runWithStandaloneServerStopped(services, 'Импорт конфигураций', async () => {
          const ordered = orderConfigurationTargets(selection.targets);
          try {
            for (let index = 0; index < ordered.length; index += 1) {
              const target = ordered[index];
              const hooks = {
                ...configurationHooks(services, progress.report, 'Импорт конфигураций', target.name,
                  { done: index, total: ordered.length }),
                onImportIncomplete: (reason: string) => { incomplete = reason; },
              };
              hooks.onProgress?.(importPhase(1, 'подготовка'));
              const imported = target.kind === 'cf'
                ? await deps.decompileMainConfiguration(
                    target.name,
                    target.rootPath,
                    services.workspaceFolder,
                    services.outputChannel,
                    services.projectSecretStorage,
                    hooks
                  )
                : await deps.decompileExtension(
                    target.name,
                    target.rootPath,
                    services.workspaceFolder,
                    services.outputChannel,
                    services.projectSecretStorage,
                    hooks
                  );

              if (!imported) {
                stoppedAt = target.name;
                return false;
              }
              completedRootPaths.push(target.rootPath);
              completedNames.push(target.name);
            }
          } finally {
            // До отказа следующей цели предыдущие выгрузки уже могли заменить файлы проекта.
            if (completedRootPaths.length > 0 || incomplete) {
              progress.report({ ...importPhase(5, 'обновление навигатора'), operation: 'Импорт конфигураций',
                targets: { done: completedRootPaths.length, total: ordered.length } });
              await yieldToUi();
              await services.reloadEntries();
            }
          }
          if (ordered.length > 1 && progress.visible) {
            void vscode.window.showInformationMessage(`Импортировано конфигураций: ${String(ordered.length)}.`);
          }
          return true;
        }, progress.report);
        if (incomplete) {
          return { status: 'failed', completed: completedNames, stoppedAt, error: incomplete };
        }
        return ok ? { status: 'done', completed: completedNames } : failedOutcome(completedNames, { stoppedAt });
      } catch (error) {
        showConfigurationCommandError('Ошибка импорта конфигураций.', error, services);
        return failedOutcome(completedNames, { error });
      } finally {
        lease.release();
        try {
          if (completedRootPaths.length > 0) { services.markConfigurationsClean(completedRootPaths); }
        } finally {
          progress.dispose();
        }
        for (const rootPath of completedRootPaths) {
          await resumeLocksAfterImport(rootPath, services, deps.repositoryFileSync);
        }
      }
    }),

    vscode.commands.registerCommand('onecdev.updateChangedConfigurations', async (request?: unknown): Promise<ConfigurationCommandOutcome> => {
      // Выбор целей идёт до аренды: открытый picker не должен держать guard,
      // а исход «изменений нет»/«неверный выбор» не трогает индикатор дерева.
      const heldBy = services.configurationOperationGuard.heldBy;
      if (heldBy !== undefined) {
        notifyConfigurationOperationBusy();
        return { status: 'busy', heldBy };
      }
      const changed = services.getChangedConfigurations();
      if (changed.length === 0) {
        void vscode.window.showInformationMessage('Изменений в конфигурациях не обнаружено.');
        return { status: 'no-changes' };
      }
      const selection = await selectConfigurationTargets(
        changed,
        isConfigurationTargetRequest(request) ? request : undefined,
        'update',
        (candidates) => candidates.length === 1 ? Promise.resolve(candidates) : deps.pickChangedConfigurations(candidates)
      );
      if (selection.kind !== 'selected') {
        return selection.kind === 'cancelled' ? { status: 'cancelled' } : selection.outcome;
      }

      const acquired = services.configurationOperationGuard.tryAcquireOrHeldBy('Обновление конфигураций');
      if (!acquired.acquired) {
        notifyConfigurationOperationBusy();
        return { status: 'busy', heldBy: acquired.heldBy };
      }
      const { lease } = acquired;
      const progress = startOperationProgress(services);
      progress.report({ ...uploadPhase(1, 'подготовка'), operation: 'Обновление конфигураций' });
      await yieldToUi();
      const completedRootPaths: string[] = [];
      const completedNames: string[] = [];
      // См. одноимённую переменную импорта: заполняется вместе с `return false`.
      let stoppedAt = '';
      try {
        const ok = await runWithStandaloneServerStopped(services, 'Обновление конфигураций', async () => {
          const ordered = orderConfigurationTargets(selection.targets);
          for (let index = 0; index < ordered.length; index += 1) {
            const target = ordered[index];
            const hooks = configurationHooks(services, progress.report, 'Обновление конфигураций', target.name,
              { done: index, total: ordered.length });
            hooks.onProgress?.(uploadPhase(1, 'подготовка'));
            const updated = target.kind === 'cf'
              ? await deps.updateMainConfiguration(
                  target.name,
                  target.rootPath,
                  services.workspaceFolder,
                  services.outputChannel,
                  services.projectSecretStorage,
                  false,
                  hooks
                )
              : await deps.updateExtension(
                  target.name,
                  target.rootPath,
                  services.workspaceFolder,
                  services.outputChannel,
                  services.projectSecretStorage,
                  false,
                  hooks
                );

            if (!updated) {
              stoppedAt = target.name;
              return false;
            }
            completedRootPaths.push(target.rootPath);
            completedNames.push(target.name);
          }

          if (progress.visible) {
            void vscode.window.showInformationMessage(`Обновлено конфигураций: ${String(ordered.length)}.`);
          }
          return true;
        }, progress.report);
        return ok ? { status: 'done', completed: completedNames } : failedOutcome(completedNames, { stoppedAt });
      } catch (error) {
        showConfigurationCommandError('Ошибка обновления конфигураций.', error, services);
        return failedOutcome(completedNames, { error });
      } finally {
        lease.release();
        try {
          services.markConfigurationsClean(completedRootPaths);
        } finally {
          progress.dispose();
        }
      }
    }),

    vscode.commands.registerCommand('onecdev.loadSelectedObjects', () => loadSelectedObjects(services, deps)),

    vscode.commands.registerCommand('onecdev.connectExtension', () => connectExtension(services, deps)),

    vscode.commands.registerCommand('onecdev.showConfigActions', async (node: NodeArg) => {
      const target = extractRootConfigurationTarget(node);
      if (!target) {
        return;
      }

      const items: ActionItem[] = [
        { actionId: 'import', label: '$(cloud-download) Импортировать из базы' },
        { actionId: 'update', label: '$(sync) Обновить в базе' },
      ];
      if (target.kind === 'cfe') {
        items.push({ actionId: 'compileAndUpdateExt', label: '$(run-all) Полное обновление расширения' });
      }
      const picked = await vscode.window.showQuickPick<ActionItem>(items, {
        title: `Команды: ${target.name}`,
        placeHolder: 'Выберите действие',
      });

      if (!picked) {
        return;
      }

      if (picked.actionId === 'import') {
        await vscode.commands.executeCommand('onecdev.importConfigurationFromDb', node);
      } else if (picked.actionId === 'update') {
        await vscode.commands.executeCommand('onecdev.updateConfigurationInDb', node);
      } else {
        await vscode.commands.executeCommand('onecdev.compileAndUpdateExtensionInDb', node);
      }
    }),

    vscode.commands.registerCommand('onecdev.importConfigurationFromDb', async (node: NodeArg) => {
      const target = extractRootConfigurationTarget(node);
      if (!target) {
        vscode.window.showWarningMessage('Команда доступна только для корневого узла конфигурации или расширения.');
        return;
      }

      const outcome = await runExclusiveConfigurationOperation(
        {
          title: `Импорт ${target.name}`,
          startMessage: 'подготовка',
          cleanRootPath: target.rootPath,
          reloadEntriesAfterSuccess: true,
          services,
        },
        async hooks => {
          const ok = target.kind === 'cf'
            ? await deps.decompileMainConfiguration(
                target.name,
                target.rootPath,
                services.workspaceFolder,
                services.outputChannel,
                services.projectSecretStorage,
                hooks
              )
            : await deps.decompileExtension(
                target.name,
                target.rootPath,
                services.workspaceFolder,
                services.outputChannel,
                services.projectSecretStorage,
                hooks
              );
          return ok;
        }
      );
      if (outcome.status === 'done') {
        await resumeLocksAfterImport(target.rootPath, services, deps.repositoryFileSync);
      }
    }),

    vscode.commands.registerCommand('onecdev.updateConfigurationInDb', async (node: NodeArg) => {
      const target = extractRootConfigurationTarget(node);
      if (!target) {
        vscode.window.showWarningMessage('Команда доступна только для корневого узла конфигурации или расширения.');
        return false;
      }

      const outcome = await runExclusiveConfigurationOperation(
        {
          title: `Обновление ${target.name}`,
          startMessage: 'подготовка',
          cleanRootPath: target.rootPath,
          services,
        },
        async hooks => {
          const ok = target.kind === 'cf'
            ? await runUpdateMainConfiguration(
                target.name,
                target.rootPath,
                services.workspaceFolder,
                services.outputChannel,
                services.projectSecretStorage,
                false,
                hooks
              )
            : await runUpdateExtension(
                target.name,
                target.rootPath,
                services.workspaceFolder,
                services.outputChannel,
                services.projectSecretStorage,
                false,
                hooks
              );
          return ok;
        }
      );
      return outcome.status === 'done';
    }),

    vscode.commands.registerCommand('onecdev.decompileExtensionSources', async (node: NodeArg) => {
      const target = extractExtensionTarget(node);
      if (!target) {
        vscode.window.showWarningMessage('Команда доступна только для корневого узла расширения.');
        return;
      }

      await runExclusiveConfigurationOperation(
        {
          title: `Импорт расширения ${target.extensionName}`,
          startMessage: 'подготовка',
          cleanRootPath: target.extensionRoot,
          reloadEntriesAfterSuccess: true,
          services,
        },
        hooks =>
          runDecompileExtension(
            target.extensionName,
            target.extensionRoot,
            services.workspaceFolder,
            services.outputChannel,
            services.projectSecretStorage,
            hooks
          )
      );
    }),

    vscode.commands.registerCommand('onecdev.updateExtensionInDb', async (node: NodeArg) => {
      const target = extractExtensionTarget(node);
      if (!target) {
        vscode.window.showWarningMessage('Команда доступна только для корневого узла расширения.');
        return;
      }

      await runExclusiveConfigurationOperation(
        {
          title: `Обновление расширения ${target.extensionName}`,
          startMessage: 'подготовка',
          cleanRootPath: target.extensionRoot,
          services,
        },
        hooks =>
          runUpdateExtension(
            target.extensionName,
            target.extensionRoot,
            services.workspaceFolder,
            services.outputChannel,
            services.projectSecretStorage,
            false,
            hooks
          )
      );
    }),

    vscode.commands.registerCommand('onecdev.compileAndUpdateExtensionInDb', async (node: NodeArg) => {
      const target = extractExtensionTarget(node);
      if (!target) {
        vscode.window.showWarningMessage('Команда доступна только для корневого узла расширения.');
        return;
      }

      await runExclusiveConfigurationOperation(
        {
          title: `Полное обновление расширения ${target.extensionName}`,
          successMessage: `Загрузка и обновление расширения "${target.extensionName}" в БД успешно завершены.`,
          startMessage: 'подготовка',
          cleanRootPath: target.extensionRoot,
          services,
        },
        async hooks => {
          const compiled = await runCompileExtension(
            target.extensionName,
            target.extensionRoot,
            services.workspaceFolder,
            services.outputChannel,
            services.projectSecretStorage,
            false,
            hooks
          );
          if (!compiled) {
            return false;
          }

          const updated = await runUpdateExtension(
            target.extensionName,
            target.extensionRoot,
            services.workspaceFolder,
            services.outputChannel,
            services.projectSecretStorage,
            false,
            hooks
          );
          if (!updated) {
            return false;
          }

          return true;
        }
      );
    })
  );
}
