import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  MXL_EDITOR_COMMAND_ID,
  registerMxlEditorCommands,
} from '../../ui/commands/template/MxlEditorCommands';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { buildNode } from '../../ui/tree/nodes/_base';

const ROOT = path.resolve(__dirname, '../../../');

function descriptor(dir: string, name: string, type: string): string {
  const target = path.join(dir, `${name}.xml`);
  fs.writeFileSync(
    target,
    `<?xml version="1.0" encoding="UTF-8"?><MetaDataObject><Template><TemplateType>${type}</TemplateType></Template></MetaDataObject>`,
    'utf8'
  );
  return target;
}

function disposeAll(disposables: vscode.Disposable[]): void {
  while (disposables.length > 0) {
    disposables.pop()?.dispose();
  }
}

suite('Команда открытия визуального редактора MXL', () => {
  let warnings: string[];
  let windowRef: { showWarningMessage: (...args: unknown[]) => Thenable<unknown> };
  let originalWarning: (...args: unknown[]) => Thenable<unknown>;

  setup(() => {
    warnings = [];
    windowRef = vscode.window as unknown as { showWarningMessage: (...args: unknown[]) => Thenable<unknown> };
    originalWarning = windowRef.showWarningMessage;
    windowRef.showWarningMessage = (...args: unknown[]) => {
      warnings.push(String(args[0]));
      return Promise.resolve(undefined);
    };
  });

  teardown(() => {
    windowRef.showWarningMessage = originalWarning;
  });

  test('команда объявлена в manifest и открывает редактор для макета табличного документа', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      contributes: { commands: { command: string; title?: string }[] };
    };
    const declared = manifest.contributes.commands.find((entry) => entry.command === MXL_EDITOR_COMMAND_ID);
    assert.ok(declared);
    assert.ok(declared.title?.includes('визуальный редактор'));

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mxl-command-'));
    const context = { subscriptions: [] as vscode.Disposable[] };
    try {
      const spreadsheet = descriptor(temp, 'Печать', 'SpreadsheetDocument');
      const text = descriptor(temp, 'Текст', 'TextDocument');
      const calls: { label: string; path: string }[] = [];
      registerMxlEditorCommands(context, {
        mxlEditorViewProvider: {
          show: (label: string, descriptorPath: string) => {
            calls.push({ label, path: descriptorPath });
            return true;
          },
        } as never,
      });

      const registered = await vscode.commands.getCommands(true);
      assert.ok(registered.includes(MXL_EDITOR_COMMAND_ID));

      const builtNode = buildNode(undefined, {
        label: 'Макет',
        kind: 'Template',
        collapsibleState: vscode.TreeItemCollapsibleState.None,
        xmlPath: spreadsheet,
        singleClickCommand: 'openMxlEditor',
      });
      assert.strictEqual(builtNode.command?.command, MXL_EDITOR_COMMAND_ID);

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, undefined);
      assert.match(warnings.at(-1) ?? '', /Выберите макет табличного документа/);

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template' });
      assert.match(warnings.at(-1) ?? '', /Выберите макет/);

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Catalog', xmlPath: spreadsheet });
      assert.match(warnings.at(-1) ?? '', /Выберите макет/);

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template', xmlPath: text });
      assert.match(warnings.at(-1) ?? '', /только для макетов типа/);

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template', xmlPath: spreadsheet, label: 'Печать' });
      assert.deepStrictEqual(calls.at(-1), { label: 'Печать', path: spreadsheet });

      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'CommonTemplate', xmlPath: spreadsheet });
      assert.deepStrictEqual(calls.at(-1), { label: 'Печать', path: spreadsheet });

      const metadataNode = new MetadataNode(
        { label: 'ПечатнаяФорма', nodeKind: 'Template', xmlPath: spreadsheet },
        vscode.TreeItemCollapsibleState.None
      );
      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, metadataNode);
      assert.deepStrictEqual(calls.at(-1), { label: 'ПечатнаяФорма', path: spreadsheet });

      disposeAll(context.subscriptions);
      registerMxlEditorCommands(context, {});
      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template', xmlPath: spreadsheet, label: 'Печать' });
      assert.match(warnings.at(-1) ?? '', /Визуальный редактор MXL недоступен/);

      disposeAll(context.subscriptions);
      registerMxlEditorCommands(context, {
        mxlEditorViewProvider: {
          show: () => { throw new Error('Сбой открытия'); },
        } as never,
      });
      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template', xmlPath: spreadsheet });
      assert.match(warnings.at(-1) ?? '', /Не удалось открыть MXL-макет: Сбой открытия/);

      disposeAll(context.subscriptions);
      registerMxlEditorCommands(context, {
        mxlEditorViewProvider: {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- проверяется ветка String(error)
          show: () => { throw 'строковый сбой'; },
        } as never,
      });
      await vscode.commands.executeCommand(MXL_EDITOR_COMMAND_ID, { nodeKind: 'Template', xmlPath: spreadsheet });
      assert.match(warnings.at(-1) ?? '', /Не удалось открыть MXL-макет: строковый сбой/);
    } finally {
      disposeAll(context.subscriptions);
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
