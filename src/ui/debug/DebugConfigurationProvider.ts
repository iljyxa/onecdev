import type * as vscode from 'vscode';

export const DEBUG_TYPE = 'onecdev-bsl';
export const DEBUG_NAME = '1С: Предприятие (onecdev)';
export const LAUNCH_TOKEN = '_onecdevLaunchId';

export function debugProfile(token?: string): vscode.DebugConfiguration {
  return { type: DEBUG_TYPE, request: 'launch', name: DEBUG_NAME, ...(token ? { [LAUNCH_TOKEN]: token } : {}) };
}

export function isOwnLaunchProfile(config: Record<string, unknown>): boolean {
  const allowed = ['type', 'request', 'name', LAUNCH_TOKEN, '__configurationTarget', '__sessionId', 'noDebug'];
  return Object.keys(config).every(key => allowed.includes(key))
    && (config.type === undefined || config.type === DEBUG_TYPE)
    && (config.request === undefined || config.request === 'launch')
    && (config.name === undefined || typeof config.name === 'string')
    && (config[LAUNCH_TOKEN] === undefined || typeof config[LAUNCH_TOKEN] === 'string')
    && config.noDebug !== true;
}

export class DebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  constructor(private readonly resolve: (folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration, token: vscode.CancellationToken) => Promise<vscode.DebugConfiguration | undefined>) {}

  provideDebugConfigurations(): vscode.DebugConfiguration[] { return [debugProfile()]; }

  resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration, token: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined> {
    return this.resolve(folder, config, token);
  }

  resolveDebugConfigurationWithSubstitutedVariables(folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration, token: vscode.CancellationToken): Promise<vscode.DebugConfiguration | undefined> {
    return this.resolve(folder, config, token);
  }
}
