import * as assert from 'assert';
import * as vscode from 'vscode';
import { UiInteractionGuard } from './support/uiInteractionGuard';

const WINDOW_DIALOG_METHODS = [
  'showInformationMessage',
  'showWarningMessage',
  'showErrorMessage',
  'showQuickPick',
  'showInputBox',
  'showOpenDialog',
  'showSaveDialog',
  'showWorkspaceFolderPick',
] as const;

const UI_COMMANDS = [
  'vscode.diff',
  'workbench.action.openSettings',
  'onecdev.configureEnvironment',
] as const;

type DialogMethod = (typeof WINDOW_DIALOG_METHODS)[number];
type MutableWindow = Record<DialogMethod | 'createQuickPick' | 'createInputBox', unknown>;
interface MutableCommands { executeCommand: unknown }
type Originals = ReadonlyMap<string, unknown>;

function captureOriginals(): Originals {
  const windowRef = vscode.window as unknown as MutableWindow;
  const commandsRef = vscode.commands as unknown as MutableCommands;
  const originals = new Map<string, unknown>();
  for (const method of WINDOW_DIALOG_METHODS) {
    originals.set(method, windowRef[method]);
  }
  originals.set('createQuickPick', windowRef.createQuickPick);
  originals.set('createInputBox', windowRef.createInputBox);
  originals.set('executeCommand', commandsRef.executeCommand);
  return originals;
}

function assertRestored(originals: Originals): void {
  const windowRef = vscode.window as unknown as MutableWindow;
  const commandsRef = vscode.commands as unknown as MutableCommands;
  for (const method of WINDOW_DIALOG_METHODS) {
    assert.strictEqual(windowRef[method], originals.get(method), `метод ${method} не восстановлен`);
  }
  assert.strictEqual(windowRef.createQuickPick, originals.get('createQuickPick'));
  assert.strictEqual(windowRef.createInputBox, originals.get('createInputBox'));
  assert.strictEqual(commandsRef.executeCommand, originals.get('executeCommand'));
}

function invokeDialog(method: DialogMethod, ...args: unknown[]): Promise<unknown> {
  const windowRef = vscode.window as unknown as Record<DialogMethod, (...params: unknown[]) => Promise<unknown>>;
  return windowRef[method](...args);
}

suite('uiInteractionGuard: перехват UI API VS Code', () => {
  let originals: Originals;

  suiteSetup(() => {
    originals = captureOriginals();
  });

  teardown(() => {
    assertRestored(originals);
  });

  test('перехватывает все диалоги window, возвращает undefined и фиксирует аргументы', async () => {
    const guard = new UiInteractionGuard();
    try {
      for (const method of WINDOW_DIALOG_METHODS) {
        const args: unknown[] = ['сообщение', { modal: true }, 'Да'];
        await invokeDialog(method, ...args);
        assert.strictEqual(guard.violations.length, 1, `не записан вызов ${method}`);
        const violation = guard.violations[0];
        assert.ok(violation);
        assert.strictEqual(violation.api, method);
        assert.strictEqual(violation.command, undefined);
        assert.deepStrictEqual(violation.args, args);
        guard.reset();
      }
    } finally {
      guard.dispose();
    }
  });

  test('перехватывает createQuickPick/createInputBox и возвращает пассивные объекты без показа UI', () => {
    const guard = new UiInteractionGuard();
    try {
      const quickPick = vscode.window.createQuickPick();
      assert.strictEqual(typeof quickPick.show, 'function');
      assert.strictEqual(typeof quickPick.hide, 'function');
      assert.strictEqual(typeof quickPick.dispose, 'function');
      assert.strictEqual(typeof quickPick.onDidAccept, 'function');
      assert.strictEqual(guard.violations.length, 1);
      assert.strictEqual(guard.violations[0]?.api, 'createQuickPick');

      const inputBox = vscode.window.createInputBox();
      assert.strictEqual(typeof inputBox.show, 'function');
      assert.strictEqual(typeof inputBox.hide, 'function');
      assert.strictEqual(typeof inputBox.dispose, 'function');
      assert.strictEqual(typeof inputBox.onDidAccept, 'function');
      assert.strictEqual(guard.violations.length, 2);
      assert.strictEqual(guard.violations[1]?.api, 'createInputBox');

      quickPick.dispose();
      inputBox.dispose();
    } finally {
      guard.dispose();
    }
  });

  for (const command of UI_COMMANDS) {
    test(`перехватывает UI-команду executeCommand(${command}) без выполнения`, async () => {
      const guard = new UiInteractionGuard();
      try {
        const result = await vscode.commands.executeCommand(command, 'arg-1', { arg: 2 });
        assert.strictEqual(result, undefined);
        assert.strictEqual(guard.violations.length, 1);
        const violation = guard.violations[0];
        assert.ok(violation);
        assert.strictEqual(violation.api, 'executeCommand');
        assert.strictEqual(violation.command, command);
        assert.deepStrictEqual(violation.args, [command, 'arg-1', { arg: 2 }]);
      } finally {
        guard.dispose();
      }
    });
  }

  test('пропускает не-UI команды executeCommand без фиксации нарушения', async () => {
    const guard = new UiInteractionGuard();
    const registration = vscode.commands.registerCommand('onecdev.test.uiGuard.passthrough', (value: unknown) => value);
    try {
      const result = await vscode.commands.executeCommand('onecdev.test.uiGuard.passthrough', 'ok');
      assert.strictEqual(result, 'ok');
      assert.strictEqual(guard.violations.length, 0);
      guard.assertNoUi();
    } finally {
      registration.dispose();
      guard.dispose();
    }
  });

  test('пассивный withProgress допустим и не считается нарушением', async () => {
    const guard = new UiInteractionGuard();
    try {
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Проверка прогресса' },
        (progress) => {
          progress.report({ message: 'шаг' });
          return Promise.resolve(7);
        }
      );
      assert.strictEqual(result, 7);
      assert.strictEqual(guard.violations.length, 0);
      guard.assertNoUi();
    } finally {
      guard.dispose();
    }
  });

  test('assertNoUi падает с описанием нарушений, reset очищает список, не снимая перехват', async () => {
    const guard = new UiInteractionGuard();
    try {
      await vscode.window.showInformationMessage('первое', 'Да');
      await vscode.commands.executeCommand('vscode.diff', 'a', 'b');

      assert.throws(
        () => { guard.assertNoUi(); },
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /showInformationMessage/);
          assert.match(error.message, /vscode\.diff/);
          return true;
        }
      );

      guard.reset();
      assert.strictEqual(guard.violations.length, 0);
      guard.assertNoUi();

      await vscode.window.showWarningMessage('после сброса');
      assert.strictEqual(guard.violations.length, 1);
      assert.strictEqual(guard.violations[0]?.api, 'showWarningMessage');
      assert.notStrictEqual(
        vscode.window.showWarningMessage,
        originals.get('showWarningMessage'),
        'reset не должен снимать подмену метода'
      );
    } finally {
      guard.dispose();
    }
  });

  test('dispose восстанавливает методы и идемпотентен', async () => {
    const guard = new UiInteractionGuard();
    await vscode.window.showErrorMessage('ошибка');
    assert.strictEqual(guard.violations.length, 1);

    guard.dispose();
    assertRestored(originals);

    guard.dispose();
    assertRestored(originals);
    assert.strictEqual(guard.violations.length, 1);
  });
});
