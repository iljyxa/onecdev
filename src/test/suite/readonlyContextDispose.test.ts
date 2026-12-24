import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import type { SupportInfoService } from '../../infra/support/SupportInfoService';
import { BslReadonlyGuard } from '../../ui/readonly/BslReadonlyGuard';
import { EditorReadonlyController } from '../../ui/readonly/EditorReadonlyController';
import { collectOpenTabs, SET_READONLY_COMMAND, type OpenTab } from '../../ui/readonly/sessionReadonly';
import { spyReadonlyCommands, type ReadonlyCommandSpy } from './support/editorTabsHarness';

type ChangeLocksListener = (event: { target: { configRoot: string }; fullNames: readonly string[]; allObjects: readonly string[] }) => void;

suite('Readonly-подписки контекста папки отменяются при закрытии', () => {
  let tmpDir: string;
  let spy: ReadonlyCommandSpy | undefined;

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-readonly-dispose-'));
  });

  teardown(async () => {
    spy?.restore();
    spy = undefined;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function writeFile(name: string): vscode.Uri {
    const filePath = path.join(tmpDir, name);
    fs.writeFileSync(filePath, 'Процедура Тест()\nКонецПроцедуры\n', 'utf-8');
    return vscode.Uri.file(filePath);
  }

  test('BslReadonlyGuard после dispose не реагирует на открытие и не применяет readonly', async function () {
    this.timeout(10_000);
    const uri = writeFile('Module.bsl');
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const logLines: string[] = [];
    const log = { appendLine: (line: string) => logLines.push(line) } as unknown as vscode.OutputChannel;
    const guard = new BslReadonlyGuard(
      { isLocked: () => true } as unknown as SupportInfoService,
      { isEditRestricted: () => false } as unknown as RepositoryService,
      log
    );
    spy = spyReadonlyCommands();
    const disposable = guard.register();
    const applyReadonly = (
      guard as unknown as { applyReadonly: (editor: vscode.TextEditor) => Promise<void> }
    ).applyReadonly.bind(guard);
    disposable.dispose();

    await applyReadonly(editor);
    const uri2 = writeFile('ОткрытПосле.bsl');
    const doc2 = await vscode.workspace.openTextDocument(uri2);
    await vscode.window.showTextDocument(doc2, { preview: false });
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepStrictEqual(spy.calls, []);
    assert.ok(!logLines.some((line) => line.includes(uri2.fsPath)));
  });

  test('BslReadonlyGuard: поздний вызов обработчика открытия после dispose игнорируется', async () => {
    const logLines: string[] = [];
    const guard = new BslReadonlyGuard(
      { isLocked: () => true } as unknown as SupportInfoService,
      { isEditRestricted: () => false } as unknown as RepositoryService,
      { appendLine: (line: string) => logLines.push(line) } as unknown as vscode.OutputChannel
    );
    let listener: ((doc: vscode.TextDocument) => unknown) | undefined;
    const original = vscode.workspace.onDidOpenTextDocument;
    (vscode.workspace as { onDidOpenTextDocument: typeof vscode.workspace.onDidOpenTextDocument }).onDidOpenTextDocument = ((callback: (doc: vscode.TextDocument) => unknown) => {
      listener = callback;
      return { dispose: () => undefined };
    }) as typeof vscode.workspace.onDidOpenTextDocument;
    try {
      const disposable = guard.register();
      disposable.dispose();
      assert.ok(listener);
      const filePath = path.join(tmpDir, 'Late.bsl');
      await listener({
        uri: vscode.Uri.file(filePath),
        fileName: filePath,
      } as unknown as vscode.TextDocument);
    } finally {
      (vscode.workspace as { onDidOpenTextDocument: typeof vscode.workspace.onDidOpenTextDocument }).onDidOpenTextDocument = original;
    }
    assert.deepStrictEqual(logLines, []);
  });

  test('dispose во время showTextDocument прерывает применение readonly и снимает fallback', async function () {
    this.timeout(10_000);
    const uri = writeFile('Во_время.bin.bsl');
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const log = { appendLine: () => undefined } as unknown as vscode.OutputChannel;
    const guard = new BslReadonlyGuard(
      { isLocked: () => true } as unknown as SupportInfoService,
      { isEditRestricted: () => false } as unknown as RepositoryService,
      log
    );
    spy = spyReadonlyCommands();
    let disposable: vscode.Disposable | undefined;
    const originalShow = vscode.window.showTextDocument;
    (vscode.window as { showTextDocument: typeof vscode.window.showTextDocument }).showTextDocument = ((
      document: vscode.TextDocument,
      options?: vscode.TextDocumentShowOptions
    ) => {
      disposable?.dispose();
      return originalShow(document, options);
    }) as typeof vscode.window.showTextDocument;
    try {
      disposable = guard.register();
      const applyReadonly = (
        guard as unknown as { applyReadonly: (editor: vscode.TextEditor) => Promise<void> }
      ).applyReadonly.bind(guard);
      await applyReadonly(editor);
      assert.deepStrictEqual(spy.calls, []);

      // Fallback-наблюдатель за видимостью тоже освобождается закрытием контекста.
      const fallbackUri = writeFile('Fallback.bin.bsl');
      const reopened = guard.register();
      const fallbackDoc = await vscode.workspace.openTextDocument(fallbackUri);
      reopened.dispose();
      await vscode.window.showTextDocument(fallbackDoc, { preview: false });
    } finally {
      (vscode.window as { showTextDocument: typeof vscode.window.showTextDocument }).showTextDocument = originalShow;
      disposable?.dispose();
    }
    assert.deepStrictEqual(spy.calls, []);
  });

  test('EditorReadonlyController после dispose игнорирует события и отложенные переходы', async function () {
    this.timeout(10_000);
    const uri = writeFile('Hidden.bsl');
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    let listener: ChangeLocksListener | undefined;
    const repositoryService = {
      isEditRestricted: () => false,
      onDidChangeLocks: (callback: ChangeLocksListener) => {
        listener = callback;
        return { dispose: () => { listener = undefined; } };
      },
    } as unknown as RepositoryService;
    const supportService = { isLocked: () => false } as unknown as SupportInfoService;
    const guard = new BslReadonlyGuard(supportService, repositoryService, { appendLine: () => undefined } as unknown as vscode.OutputChannel);
    const controller = new EditorReadonlyController(
      repositoryService,
      supportService,
      guard,
      { appendLine: () => undefined } as unknown as vscode.OutputChannel
    );
    spy = spyReadonlyCommands();
    const disposable = controller.register();
    assert.ok(listener);
    const event: { target: { configRoot: string }; fullNames: readonly string[]; allObjects: readonly string[] } = {
      target: { configRoot: tmpDir },
      fullNames: ['Справочник.А'],
      allObjects: [],
    };

    const internals = controller as unknown as {
      onLocksChanged: (event: {
        target: { configRoot: string };
        fullNames: readonly string[];
        allObjects: readonly string[];
      }) => void;
      onActiveEditorChanged: (editor: vscode.TextEditor | undefined) => void;
      onDocumentChanged: (document: vscode.TextDocument) => void;
      enqueue: (task: () => Promise<void>) => void;
      applyToVisibleTabs: (tabs: readonly OpenTab[], transitions: readonly { path: string; readonly: boolean }[]) => Promise<void>;
    };
    // Несохранённая правка откладывает переход readonly до следующего события.
    internals.onDocumentChanged({
      uri: vscode.Uri.file(path.join(tmpDir, 'Dirty.bsl')),
      isDirty: true,
    } as unknown as vscode.TextDocument);

    // Событие захвата ставит переход в очередь; закрытие контекста отменяет его до исполнения.
    listener(event);
    disposable.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(spy.calls, []);

    internals.onLocksChanged(event);
    internals.onActiveEditorChanged(undefined);
    internals.onActiveEditorChanged(vscode.window.activeTextEditor);
    internals.onDocumentChanged(doc);
    internals.enqueue(() => Promise.resolve());
    await internals.applyToVisibleTabs([], []);
    await internals.applyToVisibleTabs(collectOpenTabs(), [{ path: uri.fsPath, readonly: true }]);

    // Закрытие посреди очереди переходов не применяет оставшиеся.
    const reopened = controller.register();
    const tabs = collectOpenTabs();
    const transitions = [
      { path: uri.fsPath, readonly: true },
      { path: uri.fsPath, readonly: false },
    ];
    const originalExecute = vscode.commands.executeCommand;
    (vscode.commands as { executeCommand: typeof vscode.commands.executeCommand }).executeCommand = ((
      command: string,
      ...rest: unknown[]
    ) => {
      if (command === SET_READONLY_COMMAND) {
        reopened.dispose();
      }
      return (originalExecute as (c: string, ...r: unknown[]) => Thenable<unknown>)(command, ...rest);
    }) as typeof vscode.commands.executeCommand;
    try {
      await internals.applyToVisibleTabs(tabs, transitions);
    } finally {
      (vscode.commands as { executeCommand: typeof vscode.commands.executeCommand }).executeCommand = originalExecute;
    }
    assert.strictEqual(spy.calls.length, 1);
  });
});
