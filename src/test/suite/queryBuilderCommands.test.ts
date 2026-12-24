import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import { registerCommands } from '../../ui/commands/CommandRegistry';
import type { CommandServices } from '../../ui/commands/_shared';
import {
  QUERY_BUILDER_CREATE_COMMAND,
  QUERY_BUILDER_OPEN_COMMAND,
  registerQueryBuilderCommands,
} from '../../ui/commands/query/QueryBuilderCommands';
import type { QueryBuilderViewProvider } from '../../ui/views/queryBuilder/QueryBuilderViewProvider';

const ROOT = path.resolve(__dirname, '../../../');
const ENTRIES: readonly ConfigEntry[] = [{ rootPath: path.resolve(ROOT, 'example/2.21/src/cf'), kind: 'cf' }];

suite('Конструктор запросов 1С: команды и манифест (#256)', () => {
  test('команды зарегистрированы в CommandRegistry и объявлены в package.json', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as {
      contributes: {
        commands: { command: string; title: string; enablement?: string }[];
        menus: Record<string, { command?: string; when?: string; group?: string }[]>;
      };
    };
    for (const id of [QUERY_BUILDER_CREATE_COMMAND, QUERY_BUILDER_OPEN_COMMAND]) {
      const entry = manifest.contributes.commands.find((item) => item.command === id);
      assert.ok(entry, id);
      assert.ok(entry.title.includes('1С:'), id);
      assert.strictEqual(entry.enablement, 'editorLangId == bsl && !editorReadonly');
      const menu = manifest.contributes.menus['editor/context'].find((item) => item.command === id);
      assert.ok(menu, id);
      assert.strictEqual(menu.when, 'editorLangId == bsl && !editorReadonly');
    }

    const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
    registerCommands(context, {} as unknown as CommandServices);
    try {
      const registered = await vscode.commands.getCommands(true);
      assert.ok(registered.includes(QUERY_BUILDER_CREATE_COMMAND));
      assert.ok(registered.includes(QUERY_BUILDER_OPEN_COMMAND));
    } finally {
      for (const subscription of context.subscriptions) {
        subscription.dispose();
      }
    }
  });

  test('команды передают активный редактор и конфигурации в провайдер', async () => {
    const calls: { method: string; editor: vscode.TextEditor | undefined; entries: readonly ConfigEntry[] }[] = [];
    const providerStub = {
      create: (editor: vscode.TextEditor | undefined, entries: readonly ConfigEntry[]) => {
        calls.push({ method: 'create', editor, entries });
      },
      open: (editor: vscode.TextEditor | undefined, entries: readonly ConfigEntry[]) => {
        calls.push({ method: 'open', editor, entries });
      },
    } as unknown as QueryBuilderViewProvider;
    const services = {
      queryBuilderViewProvider: providerStub,
      treeProvider: { getEntries: () => ENTRIES },
    } as unknown as CommandServices;
    const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
    registerQueryBuilderCommands(context, services);
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Текст = "";' });
    const editor = await vscode.window.showTextDocument(document);
    try {
      await vscode.commands.executeCommand(QUERY_BUILDER_CREATE_COMMAND);
      await vscode.commands.executeCommand(QUERY_BUILDER_OPEN_COMMAND);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[0].method, 'create');
      assert.strictEqual(calls[0].editor, editor);
      assert.deepStrictEqual(calls[0].entries, ENTRIES);
      assert.strictEqual(calls[1].method, 'open');
      assert.strictEqual(calls[1].editor, editor);
      assert.deepStrictEqual(calls[1].entries, ENTRIES);
    } finally {
      for (const subscription of context.subscriptions) {
        subscription.dispose();
      }
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
  });
});
