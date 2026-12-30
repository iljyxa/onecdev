import * as vscode from 'vscode';
import { DEBUG_TYPE, debugProfile } from './DebugConfigurationProvider';
import type { DebugSessionController } from './DebugSessionController';

/**
 * Оконная регистрация отладки: провайдер, фабрика дескрипторов и трекер
 * выбирают контроллер по папке сеанса, поэтому отладка работает в любом
 * открытом проекте, а не только в первом.
 */
export class DebugSessionRouter implements
  vscode.DebugConfigurationProvider,
  vscode.DebugAdapterDescriptorFactory,
  vscode.DebugAdapterTrackerFactory {
  constructor(
    private readonly resolveController: (folder: vscode.WorkspaceFolder | undefined) => DebugSessionController | undefined
  ) {}

  register(scope: { readonly subscriptions: vscode.Disposable[] }): void {
    scope.subscriptions.push(
      vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, this),
      vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, this, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
      vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, this),
      vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, this),
    );
  }

  provideDebugConfigurations(): vscode.DebugConfiguration[] {
    return [debugProfile()];
  }

  resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token: vscode.CancellationToken,
  ): Promise<vscode.DebugConfiguration | undefined> {
    return this.resolve(folder, config, token);
  }

  resolveDebugConfigurationWithSubstitutedVariables(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token: vscode.CancellationToken,
  ): Promise<vscode.DebugConfiguration | undefined> {
    return this.resolve(folder, config, token);
  }

  private resolve(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token: vscode.CancellationToken,
  ): Promise<vscode.DebugConfiguration | undefined> {
    const controller = this.resolveController(folder);
    return controller ? controller.resolveConfiguration(folder, config, token) : Promise.resolve(undefined);
  }

  async createDebugAdapterDescriptor(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor> {
    const controller = this.resolveController(session.workspaceFolder);
    if (!controller) {
      throw new Error('Не найден контроллер отладки для папки сеанса');
    }
    return controller.createDebugAdapterDescriptor(session);
  }

  createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker | undefined {
    return this.resolveController(session.workspaceFolder)?.createDebugAdapterTracker(session);
  }
}
