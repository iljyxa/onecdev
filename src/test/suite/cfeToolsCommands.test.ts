import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerCfeToolsCommands } from '../../ui/commands/ext/CfeToolsCommands';
import type { CommandServices } from '../../ui/commands/_shared';
import type { MetadataNode } from '../../ui/tree/TreeNode';

suite('CfeToolsCommands — выбор расширения по пути узла', () => {
  const windowRef = vscode.window as { showQuickPick: typeof vscode.window.showQuickPick };
  let originalShowQuickPick: typeof vscode.window.showQuickPick;
  let context: vscode.ExtensionContext;
  let parent: string;
  let rootA: string;
  let rootB: string;

  setup(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cfe-tools-'));
    rootA = path.join(parent, 'extension-a');
    rootB = path.join(parent, 'extension-b');
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    originalShowQuickPick = vscode.window.showQuickPick;
    context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const services = {
      treeProvider: {
        getEntries: () => [
          { kind: 'cfe', rootPath: rootA },
          { kind: 'cfe', rootPath: rootB },
        ],
      },
    } as unknown as CommandServices;
    registerCfeToolsCommands(context, services);
  });

  teardown(() => {
    windowRef.showQuickPick = originalShowQuickPick;
    (context.subscriptions as vscode.Disposable[]).forEach((subscription) => { subscription.dispose(); });
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test('analyzeExtension выбирает расширение, которому принадлежит узел, без дополнительного вопроса', async () => {
    const quickPickTitles: (string | undefined)[] = [];
    windowRef.showQuickPick = (_items: unknown, options?: vscode.QuickPickOptions) => {
      quickPickTitles.push(options?.title);
      return Promise.resolve(undefined);
    };
    const node = { xmlPath: path.join(rootB, 'Ext', 'ManagedApplicationModule.bsl') } as unknown as MetadataNode;

    await vscode.commands.executeCommand('onecdev.cfe.analyzeExtension', node);

    assert.deepStrictEqual(quickPickTitles, ['Режим анализа расширения']);
  });
});
