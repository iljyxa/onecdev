import * as vscode from 'vscode';
import type { CommandServices } from '../_shared';

export const QUERY_BUILDER_CREATE_COMMAND = 'onecdev.queryBuilder.create';
export const QUERY_BUILDER_OPEN_COMMAND = 'onecdev.queryBuilder.open';

/** Регистрирует команды конструктора запросов 1С для активного BSL-редактора. */
export function registerQueryBuilderCommands(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  services: CommandServices
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(QUERY_BUILDER_CREATE_COMMAND, () => {
      services.queryBuilderViewProvider.create(vscode.window.activeTextEditor, services.treeProvider.getEntries());
    }),
    vscode.commands.registerCommand(QUERY_BUILDER_OPEN_COMMAND, () => {
      services.queryBuilderViewProvider.open(vscode.window.activeTextEditor, services.treeProvider.getEntries());
    })
  );
}
