import { importPhase, uploadPhase } from '../../../domain/ConfigurationProgress';
import type { McpDecision } from '../../../domain/McpDecisions';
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
import {
  addConfigurationWarning,
  configurationContinueCall,
  createConfigurationFeedback,
  withConfigurationContinueCall,
} from './configurationInteraction';
import { pickChangedConfigurations, pickImportTargets } from './configurationTargetPickers';
import { loadSelectedObjects } from './SelectiveLoadCommand';
import { type ConnectExtensionDeps, connectExtension } from './connectExtension';

import { resumeRepositoryLocksWithSummary, type RepositoryResumeSummary } from '../repository/RepositoryExistingLocks';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  createNonInteractiveRepositoryDeps,
  createRepositoryFeedbackCollector,
  type RepositoryFileSyncDeps,
} from '../repository/RepositoryFileSyncShared';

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
  deps?: RepositoryFileSyncDeps,
  nonInteractive = false
): Promise<{ readonly summary?: RepositoryResumeSummary; readonly warnings: readonly string[] }> {
  const repository = services.repositoryService;
  const target = repository.resolveTargetByConfigRoot(rootPath);
  if (!(target && repository.isConnected(target))) {
    return { warnings: [] };
  }
  if (!nonInteractive) {
    await resumeRepositoryLocksWithSummary(target, services, deps);
    return { warnings: [] };
  }
  const capture = createRepositoryFeedbackCollector();
  const flow = createNonInteractiveRepositoryDeps(deps ?? DEFAULT_REPOSITORY_FILE_SYNC_DEPS, capture);
  const summary = await resumeRepositoryLocksWithSummary(target, services, flow);
  return { summary, warnings: summary.warnings };
}

function withNonInteractiveFeedback(
  outcome: ConfigurationCommandOutcome,
  warnings: readonly string[],
  lockSync: readonly RepositoryResumeSummary[]
): ConfigurationCommandOutcome {
  const withWarnings = warnings.length > 0 ? { warnings: [...warnings] } : {};
  const withLocks = lockSync.length > 0 ? { lockSync: [...lockSync] } : {};
  if (Object.keys(withWarnings).length === 0 && Object.keys(withLocks).length === 0) {
    return outcome;
  }
  return { ...outcome, ...withWarnings, ...withLocks };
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
      const targetRequest = isConfigurationTargetRequest(request) ? request : undefined;
      const nonInteractive = targetRequest !== undefined;
      const feedback = createConfigurationFeedback();
      let decisionRequired: McpDecision | undefined;
      const addWarning = (message: string): void => { addConfigurationWarning(feedback, message); };
      const onFailureReason = (reason: string): void => { feedback.failureReasons.push(reason); };
      const onDecisionRequired = (decision: McpDecision): void => {
        if (!targetRequest) {
          return;
        }
        decisionRequired = withConfigurationContinueCall(
          decision,
          configurationContinueCall('onecdev.importConfigurations', targetRequest)
        );
      };
      const interaction = nonInteractive ? {
        silent: true,
        onWarning: addWarning,
        onFailureReason,
        onDecisionRequired,
        confirmFullSyncFallback: targetRequest.confirm === true,
        confirmAgentQuestions: targetRequest.confirm === true,
      } : undefined;
      // Ранняя проверка — чтобы не показывать выбор конфигураций, когда импорт
      // всё равно не стартует; окончательный захват — после выбора.
      const heldBy = services.configurationOperationGuard.heldBy;
      if (heldBy !== undefined) {
        if (!nonInteractive) {
          notifyConfigurationOperationBusy();
        }
        return { status: 'busy', heldBy };
      }

      const targets = collectImportTargets(
        services.treeProvider.getEntries(),
        services.workspaceFolder.uri.fsPath
      );
      if (targets.length === 0) {
        if (!nonInteractive) {
          // Без await: вызывающий (MCP-мост) ждёт исход команды, а не закрытия
          // предупреждения человеком.
          void vscode.window.showWarningMessage('Нет каталога src/cf для импорта основной конфигурации.');
        }
        return { status: 'no-targets' };
      }

      const selection = await selectConfigurationTargets(
        targets,
        targetRequest,
        'import',
        deps.pickImportTargets
      );
      if (selection.kind !== 'selected') {
        return selection.kind === 'cancelled' ? { status: 'cancelled' } : selection.outcome;
      }

      if (targetRequest && targetRequest.confirm !== true) {
        const names = selection.targets.map(target => target.name);
        return {
          status: 'decision-required',
          completed: [],
          decision: {
            kind: 'confirmation',
            reason: 'overwrite-project-sources',
            message: `Выгрузка из базы перезапишет локальные исходники конфигураций: ${names.join(', ')}. Продолжить?`,
            options: ['confirm', 'cancel'],
            required: true,
            data: { configurations: names },
            continueWith: configurationContinueCall('onecdev.importConfigurations', { mode: 'names', names }),
          },
        };
      }

      const acquired = services.configurationOperationGuard.tryAcquireOrHeldBy('Импорт конфигураций');
      if (!acquired.acquired) {
        if (!nonInteractive) {
          notifyConfigurationOperationBusy();
        }
        return { status: 'busy', heldBy: acquired.heldBy };
      }
      const { lease } = acquired;
      const progress = startOperationProgress(services);
      progress.report({ ...importPhase(1, 'подготовка'), operation: 'Импорт конфигураций' });
      await yieldToUi();
      const completedRootPaths: string[] = [];
      const completedNames: string[] = [];
      // Заполняется при неуспехе или decision-required до возврата из операции,
      // поэтому в этих исходах всегда содержит имя; `string`, а не `string | undefined` —
      // TS не видит присваивания внутри замыкания и сузил бы тип до `undefined`.
      let stoppedAt = '';
      let incomplete: string | undefined;
      let outcome!: ConfigurationCommandOutcome;
      try {
        const standalone = await runWithStandaloneServerStopped(services, 'Импорт конфигураций', async () => {
          const ordered = orderConfigurationTargets(selection.targets);
          try {
            for (let index = 0; index < ordered.length; index += 1) {
              const target = ordered[index];
              const hooks = {
                ...configurationHooks(services, progress.report, 'Импорт конфигураций', target.name,
                  { done: index, total: ordered.length }, interaction),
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
                return decisionRequired === undefined ? false : { ok: false, restartServer: true };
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
          if (!nonInteractive && ordered.length > 1 && progress.visible) {
            void vscode.window.showInformationMessage(`Импортировано конфигураций: ${String(ordered.length)}.`);
          }
          return true;
        }, progress.report, nonInteractive ? (_level, message) => addWarning(message) : undefined);
        const ok = standalone.ok;
        if (decisionRequired !== undefined) {
          outcome = {
            status: 'decision-required',
            completed: completedNames,
            decision: decisionRequired,
            ...(feedback.warnings.length > 0 ? { warnings: [...feedback.warnings] } : {}),
          };
        } else if (incomplete) {
          outcome = { status: 'failed', completed: completedNames, stoppedAt, error: incomplete };
        } else if (ok) {
          outcome = { status: 'done', completed: completedNames };
        } else {
          const reason = feedback.failureReasons.at(-1);
          outcome = nonInteractive && reason
            ? { status: 'failed', completed: completedNames, stoppedAt, error: reason }
            : failedOutcome(completedNames, { stoppedAt });
        }
      } catch (error) {
        if (nonInteractive) {
          showConfigurationCommandError('Ошибка импорта конфигураций.', error, services, message => onFailureReason(message));
        } else {
          showConfigurationCommandError('Ошибка импорта конфигураций.', error, services);
        }
        outcome = failedOutcome(completedNames, { error });
      } finally {
        lease.release();
        try {
          if (completedRootPaths.length > 0) { services.markConfigurationsClean(completedRootPaths); }
        } finally {
          progress.dispose();
        }
        if (nonInteractive) {
          const lockSync: RepositoryResumeSummary[] = [];
          for (const rootPath of completedRootPaths) {
            const resumed = await resumeLocksAfterImport(rootPath, services, deps.repositoryFileSync, true);
            if (resumed.summary) {
              lockSync.push(resumed.summary);
              for (const warning of resumed.warnings) {
                addWarning(warning);
              }
            }
          }
          outcome = withNonInteractiveFeedback(outcome, feedback.warnings, lockSync);
        } else {
          for (const rootPath of completedRootPaths) {
            await resumeLocksAfterImport(rootPath, services, deps.repositoryFileSync, false);
          }
        }
      }
      return outcome;
    }),

    vscode.commands.registerCommand('onecdev.updateChangedConfigurations', async (request?: unknown): Promise<ConfigurationCommandOutcome> => {
      const targetRequest = isConfigurationTargetRequest(request) ? request : undefined;
      const nonInteractive = targetRequest !== undefined;
      const feedback = createConfigurationFeedback();
      let decisionRequired: McpDecision | undefined;
      const addWarning = (message: string): void => { addConfigurationWarning(feedback, message); };
      const onFailureReason = (reason: string): void => { feedback.failureReasons.push(reason); };
      const onDecisionRequired = (decision: McpDecision): void => {
        if (!targetRequest) {
          return;
        }
        decisionRequired = withConfigurationContinueCall(
          decision,
          configurationContinueCall('onecdev.updateChangedConfigurations', targetRequest)
        );
      };
      const interaction = nonInteractive ? {
        silent: true,
        onWarning: addWarning,
        onFailureReason,
        onDecisionRequired,
        confirmFullSyncFallback: targetRequest.confirm === true,
        confirmAgentQuestions: targetRequest.confirm === true,
      } : undefined;
      // Выбор целей идёт до аренды: открытый picker не должен держать guard,
      // а исход «изменений нет»/«неверный выбор» не трогает индикатор дерева.
      const heldBy = services.configurationOperationGuard.heldBy;
      if (heldBy !== undefined) {
        if (!nonInteractive) {
          notifyConfigurationOperationBusy();
        }
        return { status: 'busy', heldBy };
      }
      const changed = services.getChangedConfigurations();
      if (changed.length === 0) {
        if (!nonInteractive) {
          void vscode.window.showInformationMessage('Изменений в конфигурациях не обнаружено.');
        }
        return { status: 'no-changes' };
      }
      const selection = await selectConfigurationTargets(
        changed,
        targetRequest,
        'update',
        (candidates) => candidates.length === 1 ? Promise.resolve(candidates) : deps.pickChangedConfigurations(candidates)
      );
      if (selection.kind !== 'selected') {
        return selection.kind === 'cancelled' ? { status: 'cancelled' } : selection.outcome;
      }

      const acquired = services.configurationOperationGuard.tryAcquireOrHeldBy('Обновление конфигураций');
      if (!acquired.acquired) {
        if (!nonInteractive) {
          notifyConfigurationOperationBusy();
        }
        return { status: 'busy', heldBy: acquired.heldBy };
      }
      const { lease } = acquired;
      const progress = startOperationProgress(services);
      progress.report({ ...uploadPhase(1, 'подготовка'), operation: 'Обновление конфигураций' });
      await yieldToUi();
      const completedRootPaths: string[] = [];
      const completedNames: string[] = [];
      // См. одноимённую переменную импорта: заполняется при неуспехе или decision-required до возврата.
      let stoppedAt = '';
      let outcome!: ConfigurationCommandOutcome;
      try {
        const standalone = await runWithStandaloneServerStopped(services, 'Обновление конфигураций', async () => {
          const ordered = orderConfigurationTargets(selection.targets);
          for (let index = 0; index < ordered.length; index += 1) {
            const target = ordered[index];
            const hooks = configurationHooks(services, progress.report, 'Обновление конфигураций', target.name,
              { done: index, total: ordered.length }, interaction);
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
              return decisionRequired === undefined ? false : { ok: false, restartServer: true };
            }
            completedRootPaths.push(target.rootPath);
            completedNames.push(target.name);
          }

          if (!nonInteractive && progress.visible) {
            void vscode.window.showInformationMessage(`Обновлено конфигураций: ${String(ordered.length)}.`);
          }
          return true;
        }, progress.report, nonInteractive ? (_level, message) => addWarning(message) : undefined);
        const ok = standalone.ok;
        if (decisionRequired !== undefined) {
          outcome = {
            status: 'decision-required',
            completed: completedNames,
            decision: decisionRequired,
            ...(feedback.warnings.length > 0 ? { warnings: [...feedback.warnings] } : {}),
          };
        } else if (ok) {
          outcome = { status: 'done', completed: completedNames };
        } else {
          const reason = feedback.failureReasons.at(-1);
          outcome = nonInteractive && reason
            ? { status: 'failed', completed: completedNames, stoppedAt, error: reason }
            : failedOutcome(completedNames, { stoppedAt });
        }
      } catch (error) {
        if (nonInteractive) {
          showConfigurationCommandError('Ошибка обновления конфигураций.', error, services, message => onFailureReason(message));
        } else {
          showConfigurationCommandError('Ошибка обновления конфигураций.', error, services);
        }
        outcome = failedOutcome(completedNames, { error });
      } finally {
        lease.release();
        try {
          services.markConfigurationsClean(completedRootPaths);
        } finally {
          progress.dispose();
        }
        if (nonInteractive) {
          outcome = withNonInteractiveFeedback(outcome, feedback.warnings, []);
        }
      }
      return outcome;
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
