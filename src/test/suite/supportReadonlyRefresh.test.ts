import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { EditorReadonlyController } from '../../ui/readonly/EditorReadonlyController';
import type { BslReadonlyGuard } from '../../ui/readonly/BslReadonlyGuard';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import type { SupportInfoService } from '../../infra/support/SupportInfoService';
import {
  RESET_COMMAND,
  SET_COMMAND,
  spyReadonlyCommands,
  waitUntil,
} from './support/editorTabsHarness';
import { disposeTempRoot, makeTempRoot } from './support/supportUpdateFixtures';

function fakeRepository(overrides: Partial<RepositoryService> = {}): RepositoryService {
  return {
    isEditRestricted: () => false,
    onDidChangeLocks: () => ({ dispose: () => undefined }),
    ...overrides,
  } as unknown as RepositoryService;
}

function fakeSupport(isLocked: (filePath: string) => boolean): SupportInfoService {
  return { isLocked } as unknown as SupportInfoService;
}

const fakeGuard = {
  forget: () => undefined,
  onDidSkipDirty: () => ({ dispose: () => undefined }),
} as unknown as BslReadonlyGuard;

suite('EditorReadonlyController.refreshRoot — пересчёт readonly после поддержки/обновления', () => {
  let configRoot: string;

  setup(() => {
    configRoot = makeTempRoot('onecdev-support-readonly-');
  });

  teardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    disposeTempRoot(configRoot);
  });

  test('видимая вкладка переключается между readonly и редактированием', async function () {
    this.timeout(15_000);
    const file = path.join(configRoot, 'Catalogs', 'Объект', 'Ext', 'ObjectModule.bsl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'Процедура А()\nКонецПроцедуры\n', 'utf-8');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc, { preview: false });

    let locked = true;
    const controller = new EditorReadonlyController(
      fakeRepository(),
      fakeSupport(() => locked),
      fakeGuard,
      { appendLine: () => undefined } as unknown as vscode.OutputChannel
    );
    const spy = spyReadonlyCommands();
    try {
      controller.refreshRoot(configRoot);
      await waitUntil(() => spy.calls.some((call) => call.command === SET_COMMAND && call.activeUri === doc.uri.toString()));

      locked = false;
      controller.refreshRoot(configRoot);
      await waitUntil(() => spy.calls.some((call) => call.command === RESET_COMMAND && call.activeUri === doc.uri.toString()));
    } finally {
      spy.restore();
    }
  });

  test('файлы .onecdev не переключаются, dispose отключает refreshRoot, ошибка логируется', async function () {
    this.timeout(15_000);
    const hiddenFile = path.join(configRoot, '.onecdev', 'support', 'Hidden.bsl');
    fs.mkdirSync(path.dirname(hiddenFile), { recursive: true });
    fs.writeFileSync(hiddenFile, 'Служебный()\n', 'utf-8');
    const hiddenDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(hiddenFile));
    await vscode.window.showTextDocument(hiddenDoc, { preview: false });

    const logLines: string[] = [];
    const controller = new EditorReadonlyController(
      fakeRepository(),
      fakeSupport(() => true),
      fakeGuard,
      { appendLine: (line: string) => logLines.push(line) } as unknown as vscode.OutputChannel
    );
    const spy = spyReadonlyCommands();
    try {
      controller.refreshRoot(configRoot);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepStrictEqual(spy.calls, [], 'служебный .onecdev не должен становиться readonly');

      const registration = controller.register();
      registration.dispose();
      controller.refreshRoot(configRoot);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepStrictEqual(spy.calls, [], 'после dispose refreshRoot ничего не делает');
    } finally {
      spy.restore();
    }

    const normalFile = path.join(configRoot, 'Normal.bsl');
    fs.writeFileSync(normalFile, 'Обычный()\n', 'utf-8');
    const normalDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(normalFile));
    await vscode.window.showTextDocument(normalDoc, { preview: false });
    const failingController = new EditorReadonlyController(
      fakeRepository({
        isEditRestricted: () => {
          throw new Error('boom');
        },
      }),
      fakeSupport(() => false),
      fakeGuard,
      { appendLine: (line: string) => logLines.push(line) } as unknown as vscode.OutputChannel
    );
    assert.doesNotThrow(() => failingController.refreshRoot(configRoot));
    assert.ok(logLines.some((line) => line.includes('[readonly][error] boom')));
  });
});
