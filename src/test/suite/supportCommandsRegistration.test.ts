import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices } from '../../ui/commands/_shared';
import { registerSupportCommands } from '../../ui/commands/support/SupportCommands';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { buildEmptySupportBin, readSupportProjectState } from '../../infra/support';
import { parseBinDocumentOrThrow } from './support/supportUpdateFixtures';
import {
  createProjectScenarioStand,
  type ProjectScenarioStand,
} from './support/scenario/ProjectScenarioStand';
import { installProjectScenarioWindowStubs } from './support/scenario/ProjectScenarioWindow';

const ROOT = path.resolve(__dirname, '../../..');
const COMMAND_IDS = [
  'onecdev.support.changeMode',
  'onecdev.support.disable',
  'onecdev.support.compare',
  'onecdev.support.loadUpdate',
  'onecdev.support.createDistribution',
] as const;

interface DeclaredCommand {
  command?: string;
  title?: string;
  enablement?: string;
}

function readDeclaredCommands(): DeclaredCommand[] {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as {
    contributes?: { commands?: DeclaredCommand[] };
  };
  return manifest.contributes?.commands ?? [];
}

function createFakeContext(): vscode.ExtensionContext {
  return { subscriptions: [] } as unknown as vscode.ExtensionContext;
}

function disposeAll(context: vscode.ExtensionContext): void {
  for (const disposable of context.subscriptions) {
    disposable.dispose();
  }
}

suite('Команды поддержки — регистрация, guard и сценарии UI', function () {
  this.timeout(30_000);
  let context: vscode.ExtensionContext;
  const servicesBox: { current?: CommandServices } = {};
  const servicesProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(servicesBox.current ?? {}, prop) as unknown,
  }) as CommandServices;
  let currentStand: ProjectScenarioStand | undefined;
  let restoreWindow: (() => void) | undefined;

  suiteSetup(() => {
    context = createFakeContext();
    registerSupportCommands(context, servicesProxy);
    restoreWindow = installProjectScenarioWindowStubs(() => currentStand);
  });

  suiteTeardown(() => {
    disposeAll(context);
    restoreWindow?.();
  });

  function activateStand(stand: ProjectScenarioStand): ProjectScenarioStand {
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: () => undefined, inputBox: () => undefined };
    return stand;
  }

  function deactivateStand(stand: ProjectScenarioStand): void {
    stand.dispose();
    if (currentStand === stand) {
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  }

  test('команды зарегистрированы и объявлены в package.json с enablement', async () => {
    const registered = await vscode.commands.getCommands(true);
    const declared = readDeclaredCommands();
    for (const id of COMMAND_IDS) {
      assert.ok(registered.includes(id), `${id} не зарегистрирована`);
      const entry = declared.find((item) => item.command === id);
      assert.ok(entry, `${id} не объявлена в package.json`);
      assert.ok(entry.title && entry.title.trim().length > 0, `${id} без title`);
      assert.ok(entry.enablement?.includes('onecdev.isUpdatingConfigurations'), `${id} без enablement`);
    }
  });

  test('занятый guard останавливает каждую команду до любых действий', async () => {
    const guard = new ConfigurationOperationGuard();
    const lease = guard.tryAcquire('Другая операция');
    assert.ok(lease);
    servicesBox.current = { configurationOperationGuard: guard } as unknown as CommandServices;
    try {
      for (const id of COMMAND_IDS) {
        await assert.doesNotReject(Promise.resolve(vscode.commands.executeCommand(id)));
        assert.strictEqual(guard.heldBy, 'Другая операция');
      }
    } finally {
      lease.release();
      servicesBox.current = undefined;
    }
  });

  test('смена режима объекта через UI меняет .bin, создаёт бэкап и обновляет состояние', async () => {
    const stand = activateStand(createProjectScenarioStand());
    try {
      stand.seedImported();
      const xmlPath = path.join(stand.configRoot, 'Documents', 'ПриходТовара.xml');
      assert.ok(fs.existsSync(xmlPath));
      const beforeUuid = readSupportProjectState(stand.configRoot)?.document.records.find(
        (record) => record.uuid === readUuid(xmlPath)
      )?.code;
      assert.strictEqual(beforeUuid, 1);
      const refreshesBefore = stand.tree.refreshCount();
      stand.dialogs.quickPick = (items) => {
        const locked = items.find((item) => (item as unknown as { mode?: string }).mode === 'locked');
        assert.ok(locked, 'в QuickPick нет режима locked');
        return locked;
      };
      await vscode.commands.executeCommand('onecdev.support.changeMode', { xmlPath });
      const state = readSupportProjectState(stand.configRoot);
      assert.strictEqual(
        state?.document.records.find((record) => record.uuid === readUuid(xmlPath))?.code,
        0
      );
      assert.strictEqual(stand.tree.refreshCount(), refreshesBefore + 1);
      assert.ok(stand.tree.markChangedCalls.some((files) =>
        files.some((file) => file.toLowerCase().endsWith('parentconfigurations.bin'))));
      assert.ok(stand.infoMessages.some((message) => message.includes('Режим поддержки объекта изменён')));
      const backupsRoot = path.join(stand.workspaceRoot, '.onecdev', 'support', 'backups');
      assert.ok(fs.existsSync(backupsRoot));
      assert.ok(fs.readdirSync(backupsRoot).some((name) => name.includes('mode-locked')));
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      deactivateStand(stand);
    }
  });

  test('снятие конфигурации с поддержки через UI спрашивает подтверждение и очищает .bin', async () => {
    const stand = activateStand(createProjectScenarioStand());
    const warningStub = vscode.window.showWarningMessage;
    (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = (
      message: string,
      optionsOrAction?: unknown,
      ...actions: string[]
    ) => {
      stand.warnings.push(message);
      if (optionsOrAction && typeof optionsOrAction === 'object' && 'modal' in optionsOrAction) {
        return Promise.resolve(actions[0]);
      }
      return Promise.resolve(undefined);
    };
    try {
      stand.seedImported();
      const vendorDir = path.join(stand.configRoot, 'Ext', 'ParentConfigurations');
      assert.strictEqual(fs.existsSync(vendorDir), true);
      await vscode.commands.executeCommand('onecdev.support.disable');
      assert.strictEqual(
        fs.readFileSync(stand.supportBinPath, 'utf-8'),
        buildEmptySupportBin(fs.readFileSync(stand.supportBinPath, 'utf-8'))
      );
      const parsed = parseBinDocumentOrThrow(fs.readFileSync(stand.supportBinPath, 'utf-8'));
      assert.deepStrictEqual(parsed.records, []);
      assert.strictEqual(fs.existsSync(vendorDir), false);
      assert.ok(stand.warnings.some((message) => message.includes('Снять конфигурацию с поддержки')));
      assert.ok(stand.infoMessages.some((message) => message.includes('Конфигурация снята с поддержки')));
      assert.strictEqual(
        stand.supportService.getSupportMode(path.join(stand.configRoot, 'Documents', 'ПриходТовара.xml')),
        0
      );
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = warningStub;
      deactivateStand(stand);
    }
  });

  test('смена режима конфигурации через UI запрещает и разрешает изменения', async () => {
    const stand = activateStand(createProjectScenarioStand());
    const warningStub = vscode.window.showWarningMessage;
    (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = (
      message: string,
      optionsOrAction?: unknown,
      ...actions: string[]
    ) => {
      stand.warnings.push(message);
      if (optionsOrAction && typeof optionsOrAction === 'object' && 'modal' in optionsOrAction) {
        return Promise.resolve(actions[0]);
      }
      return Promise.resolve(undefined);
    };
    try {
      stand.seedImported();
      const chooseAllowed = (allowed: boolean) => {
        stand.dialogs.quickPick = (items) =>
          items.find((item) => (item as unknown as { allowed?: boolean }).allowed === allowed);
      };
      chooseAllowed(false);
      await vscode.commands.executeCommand('onecdev.support.changeMode');
      let header = parseBinDocumentOrThrow(fs.readFileSync(stand.supportBinPath, 'utf-8')).header;
      assert.strictEqual(header.changesForbidden, true);
      assert.ok(stand.infoMessages.some((message) => message.includes('Изменения конфигурации запрещены')));

      chooseAllowed(true);
      await vscode.commands.executeCommand('onecdev.support.changeMode');
      header = parseBinDocumentOrThrow(fs.readFileSync(stand.supportBinPath, 'utf-8')).header;
      assert.strictEqual(header.changesForbidden, false);
      assert.ok(stand.infoMessages.some((message) => message.includes('Изменения конфигурации разрешены')));
    } finally {
      (vscode.window as unknown as { showWarningMessage: unknown }).showWarningMessage = warningStub;
      deactivateStand(stand);
    }
  });
});

function readUuid(xmlPath: string): string {
  const head = fs.readFileSync(xmlPath, 'utf-8').slice(0, 4096);
  const match = /uuid="([0-9a-fA-F-]{36})"/.exec(head);
  assert.ok(match);
  return match[1].toLowerCase();
}
