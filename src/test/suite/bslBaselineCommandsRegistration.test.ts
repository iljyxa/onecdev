import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices } from '../../ui/commands/_shared';
import { registerCommands } from '../../ui/commands/CommandRegistry';
import { BSL_BASELINE_COMMAND_IDS } from '../../ui/commands/bsl/BslBaselineCommands';

const ROOT = path.resolve(__dirname, '../../..');

suite('BslBaselineCommands — регистрация через CommandRegistry и package.json', () => {
  test('CommandRegistry.registerCommands подключает команды baseline при наличии сервисов', async () => {
    const before = new Set(await vscode.commands.getCommands(true));
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const services = {
      bslBaselineService: {},
      lspManager: {},
      outputChannel: { appendLine: () => undefined },
    } as unknown as CommandServices;
    registerCommands(context, services);
    try {
      const registered = await vscode.commands.getCommands(true);
      for (const id of Object.values(BSL_BASELINE_COMMAND_IDS)) {
        assert.ok(registered.includes(id), `${id} должна быть зарегистрирована`);
      }
      const added = registered.filter((id) => !before.has(id));
      for (const id of Object.values(BSL_BASELINE_COMMAND_IDS)) {
        assert.ok(added.includes(id));
      }
    } finally {
      for (const disposable of context.subscriptions) {
        disposable.dispose();
      }
    }
  });

  test('паритет с package.json: команды объявлены, Code Action скрыта из палитры', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as {
      contributes?: {
        commands?: { command?: string; title?: string }[];
        menus?: { commandPalette?: { command?: string; when?: string }[]; 'editor/context'?: { command?: string }[] };
      };
    };
    const declared = manifest.contributes?.commands ?? [];
    for (const id of Object.values(BSL_BASELINE_COMMAND_IDS)) {
      const entry = declared.find((item) => item.command === id);
      assert.ok(entry, `${id} не объявлена в package.json`);
      assert.ok(entry.title && entry.title.trim().length > 0);
    }
    const palette = manifest.contributes?.menus?.commandPalette ?? [];
    const hidden = palette.find((item) => item.command === BSL_BASELINE_COMMAND_IDS.acceptDiagnostic);
    assert.strictEqual(hidden?.when, 'false');
    assert.ok(!palette.some((item) => item.command === BSL_BASELINE_COMMAND_IDS.configure && item.when === 'false'));
    const configured = declared.find((item) => item.command === BSL_BASELINE_COMMAND_IDS.configure);
    assert.strictEqual(configured?.title, 'BSL Analyzer: Настроить baseline');
    const contextMenu = manifest.contributes?.menus?.['editor/context'] ?? [];
    assert.ok(contextMenu.some((item) => item.command === BSL_BASELINE_COMMAND_IDS.acceptFile));
    assert.ok(contextMenu.some((item) => item.command === BSL_BASELINE_COMMAND_IDS.restore));
  });
});
