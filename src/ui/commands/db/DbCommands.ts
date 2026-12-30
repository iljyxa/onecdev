import * as vscode from 'vscode';
import type { DebugSessionController } from '../../debug/DebugSessionController';
import type { CommandServices } from '../_shared';
import { type ConfigurationCommandOutcome, isConfigurationCommandSucceeded } from '../ext/configurationCommandOutcome';
import { resolveDesignerRepositoryBinding, runDbClientFromWorkspace } from './DbRunCommandRunner';

/** Регистрирует команды запуска 1С из настроек рабочей области. */
export function registerDbCommands(
  context: vscode.ExtensionContext,
  services: CommandServices,
  debugController?: DebugSessionController,
): void {
  const resolveController = (): DebugSessionController | undefined =>
    services.debugSessionController ?? debugController;
  if (resolveController()) {
    context.subscriptions.push(
      vscode.commands.registerCommand('onecdev.debug.start', () => resolveController()?.start()),
      vscode.commands.registerCommand('onecdev.debug.importAdapter', () => resolveController()?.importAdapter()),
      vscode.commands.registerCommand('onecdev.debug.handoffToAgent', () => resolveController()?.handOffToAgent()),
      vscode.commands.registerCommand('onecdev.debug.revokeHandoff', () => resolveController()?.revokeHandoff()),
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('onecdev.configureEnvironment', () => {
      void services.projectEnvironmentViewProvider.show();
    }),

    vscode.commands.registerCommand('onecdev.runThinClient', async () => {
      const shouldContinue = await confirmUpdateBeforeThinClient(services);
      if (!shouldContinue) {
        return;
      }

      await runDbClientFromWorkspace(services.workspaceFolder, services.outputChannel, services.projectSecretStorage, { mode: 'ENTERPRISE' });
    }),

    vscode.commands.registerCommand('onecdev.runConfigurator', async () => {
      const repository = await resolveDesignerRepositoryBinding(services.repositoryService, services.treeProvider.getEntries());
      await runDbClientFromWorkspace(services.workspaceFolder, services.outputChannel, services.projectSecretStorage, { mode: 'DESIGNER', repository });
    })
  );
}

async function confirmUpdateBeforeThinClient(services: CommandServices): Promise<boolean> {
  const changed = services.getChangedConfigurations();
  if (changed.length === 0) {
    return true;
  }

  const picked = await vscode.window.showQuickPick([
    {
      id: 'update',
      label: '$(sync) Обновить и запустить',
      description: 'Загрузить изменения в базу перед запуском',
      detail: `Изменено конфигураций: ${String(changed.length)}`,
    },
    {
      id: 'run',
      label: '$(play) Запустить без обновления',
      description: 'Оставить изменения только в файлах',
    },
  ], {
    title: 'Перед запуском тонкого клиента',
    placeHolder: 'Есть изменения, которые ещё не загружены в базу',
  });

  if (picked?.id === 'run') {
    return true;
  }
  if (picked?.id !== 'update') {
    return false;
  }

  const outcome = await vscode.commands.executeCommand<ConfigurationCommandOutcome>('onecdev.updateChangedConfigurations');
  return isConfigurationCommandSucceeded(outcome);
}
