import * as vscode from 'vscode';
import { resolveModuleNavigatorTarget } from '../../../infra/fs/ModuleNavigatorTarget';
import type { MetadataTreeProvider } from '../../tree/MetadataTreeProvider';
import type { RevealNodeResult, UniversalPanelViewProvider } from '../../views/universal/UniversalPanelViewProvider';

const AUTO_REVEAL_SETTING = 'navigator.autoReveal';

export function revealActiveModule(
  editor: vscode.TextEditor | undefined,
  tree: MetadataTreeProvider,
  panel: UniversalPanelViewProvider,
): RevealNodeResult {
  const uri = editor?.document.uri;
  if (uri?.scheme !== 'file') {return 'missing';}
  const target = resolveModuleNavigatorTarget(tree.getEntries(), uri.fsPath);
  if (!target) {return 'missing';}
  return panel.revealNode(
    (node) => node.nodeKind === target.kind && node.xmlPath !== undefined
      && target.matchesNode(node.xmlPath, node.textLabel),
    target.rootPath,
  );
}

export function registerRevealActiveModuleCommand(
  context: Pick<vscode.ExtensionContext, 'subscriptions'>,
  tree: MetadataTreeProvider,
  panel: UniversalPanelViewProvider,
): void {
  const autoReveal = (editor: vscode.TextEditor | undefined): void => {
    if (vscode.workspace.getConfiguration('onecdev').get<boolean>(AUTO_REVEAL_SETTING, false)) {
      revealActiveModule(editor, tree, panel);
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('onecdev.revealActiveModule', async () => {
      const resource = vscode.window.activeTextEditor?.document.uri;
      const selected = resource?.scheme === 'file' && resource.path.toLowerCase().endsWith('.bsl')
        && panel.selectProjectForResource(resource);
      const result = selected ? revealActiveModule(vscode.window.activeTextEditor, panel.getActiveTreeProvider(), panel) : 'missing';
      if (result === 'revealed') {
        await panel.showNavigator();
      } else {
        void vscode.window.showInformationMessage(result === 'filtered'
          ? 'Узел активного модуля скрыт поиском или фильтром навигатора.'
          : 'Объект активного BSL-модуля не найден в зарегистрированных выгрузках.');
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(autoReveal),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`onecdev.${AUTO_REVEAL_SETTING}`)) {
        autoReveal(vscode.window.activeTextEditor);
      }
    }),
  );
  autoReveal(vscode.window.activeTextEditor);
}
