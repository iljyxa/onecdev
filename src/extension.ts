import * as vscode from 'vscode';
import { registerSdblCommands } from './ui/commands/CommandRegistry';
import { Container } from './Container';
import { registerBslDocumentSymbols } from './lsp/BslDocumentSymbolProvider';
import { registerBslSurroundCommands } from './ui/commands/snippets/BslSurroundCommands';

/**
 * Точка входа VS Code-расширения. Намеренно тонкая: вся логика сборки
 * зависимостей вынесена в {@link Container} (композиционный корень).
 * См. `AGENTS.md` раздел «Composition root».
 */
let container: Container | undefined;

/** Публичный API расширения. Используется E2E-тестами для доступа к Container. */
export interface ExtensionApi {
  readonly container: Container;
}

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionApi | undefined> {
  context.subscriptions.push(registerSdblCommands('onecdev.formatQuery'));
  Container.bootstrapBslTemplates(context);
  registerBslSurroundCommands(context, () => container?.lspManager);

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    context.subscriptions.push(registerBslDocumentSymbols());
    return undefined;
  }
  container = await Container.bootstrap(context, [folders[0]]);
  return { container };
}

export function deactivate(): Promise<void> | undefined {
  return container?.deactivate();
}
