import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ActiveTemplateEntry } from '../../domain/bslTemplates/TemplateModel';
import { registerBslTemplateCommands } from '../../ui/commands/snippets/BslTemplateCommands';
import { BslTemplateCatalogWatcher } from '../../ui/support/BslTemplateCatalogWatcher';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { registerBslTemplateCompletionProvider } from '../../lsp/BslTemplateCompletionProvider';
import { createRenderContext, runBslTemplate, snapshotEditor } from '../../ui/commands/snippets/BslTemplateSession';
import { toSnippetString } from '../../ui/commands/snippets/BslSnippetAdapter';

function withEditorEol(editor: vscode.TextEditor, text: string): string {
  return text.replace(/\n/g, editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
}

suite('Шаблоны BSL в редакторе', () => {
  test('сохраняет буквальные подстановки и связывает повторы поля средствами VS Code', async () => {
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: '' });
    const editor = await vscode.window.showTextDocument(document);
    const literal = '$1 \\ } ';
    const suffix = ' / ';
    const snippet = toSnippetString({
      segments: [
        { kind: 'text', value: literal },
        { kind: 'tabStop', index: 1, initialValue: 'Имя' },
        { kind: 'text', value: suffix },
        { kind: 'tabStop', index: 1 },
        { kind: 'tabStop', index: 0 }
      ],
      previewText: literal + 'Имя' + suffix + 'Имя'
    });
    try {
      assert.strictEqual(await editor.insertSnippet(snippet), true);
      assert.strictEqual(document.getText(), literal + 'Имя' + suffix + 'Имя');
      assert.strictEqual(editor.selections.length, 2);
      await vscode.commands.executeCommand('type', { text: 'Новый' });
      assert.strictEqual(document.getText(), literal + 'Новый' + suffix + 'Новый');
      await vscode.commands.executeCommand('jumpToNextSnippetPlaceholder');
      assert.strictEqual(editor.selection.active.character, document.getText().length);
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
});

suite('Автодополнение шаблонов BSL', () => {
  test('считает префикс кириллицы и разделяет синхронные и интерактивные шаблоны', async () => {
    const direct = compileTemplate({
      id: 'editor.direct', name: 'Печать', prefix: ['Испытание', 'Trial'], mode: 'insert', body: 'Сообщить($0);'
    });
    const interactive = compileTemplate({
      id: 'editor.jira', name: 'Задача', prefix: 'Испытать', mode: 'insert', jiraSource: 'sample',
      body: '// {issue_key}'
    });
    const candidates: ActiveTemplateEntry[] = [
      { id: 'editor.surround', name: 'Фрагмент', prefix: 'ИспытатьФрагмент', mode: 'surround', body: '{text}' },
      { id: 'editor.author', name: 'Автор', prefix: 'ИспытатьАвтора', mode: 'insert', body: '// {author}' },
      { id: 'editor.file', name: 'Файл', prefix: 'ИспытатьФайл', mode: 'insert', body: '// {file_basename}' },
      { id: 'editor.selection', name: 'Выделение', prefix: 'ИспытатьВыделение', mode: 'insert', body: '{text}' },
      { id: 'editor.palette', name: 'Палитра', mode: 'insert', body: 'Возврат;' }
    ];
    assert.ok(direct.ok && interactive.ok);
    const provider = registerBslTemplateCompletionProvider({
      list: () => [
        { id: 'editor.direct', source: 'personal', revision: 'direct', compiled: direct.value },
        { id: 'editor.jira', source: 'project', revision: 'jira', compiled: interactive.value },
        ...candidates.map(entry => {
          const compiled = compileTemplate(entry);
          assert.ok(compiled.ok);
          return { id: entry.id, source: 'personal' as const, revision: entry.id, compiled: compiled.value };
        })
      ],
      renderContext(document, range) {
        const context = createRenderContext(document, range);
        return { ...context, author: undefined, fileBaseName: undefined };
      },
      toSnippet: toSnippetString,
      interactiveCommand: 'onecdev.test.bslTemplates.acceptCompletion'
    });
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: '  Исп' });
    const position = new vscode.Position(0, 5);
    const labelOf = (item: vscode.CompletionItem) => typeof item.label === 'string' ? item.label : item.label.label;
    try {
      const result = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', document.uri, position);
      const directItem = result.items.find((item) => labelOf(item) === 'Испытание');
      const interactiveItem = result.items.find((item) => labelOf(item) === 'Испытать');
      assert.ok(directItem && interactiveItem);
      assert.strictEqual(directItem.insertText instanceof vscode.SnippetString && directItem.insertText.value, 'Сообщить($0);');
      assert.strictEqual(interactiveItem.insertText, 'Исп');
      assert.deepStrictEqual(interactiveItem.command?.arguments, [{
        id: 'editor.jira', source: 'project', revision: 'jira', uri: document.uri.toString(),
        version: document.version, line: 0, start: 2, end: 5, text: 'Исп'
      }]);
      const rejected = ['ИспытатьФрагмент', 'ИспытатьАвтора', 'ИспытатьФайл'];
      assert.ok(result.items.every(item => !rejected.includes(labelOf(item))));
      const noPrefix = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider',
        document.uri, new vscode.Position(0, 0));
      assert.ok(noPrefix.items.every(item => labelOf(item) !== 'Испытание'));
      const editor = await vscode.window.showTextDocument(document);
      editor.selection = new vscode.Selection(0, 2, 0, 5);
      const selection = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider',
        document.uri, position);
      assert.ok(selection.items.every(item => labelOf(item) !== 'Испытание'));
      editor.selections = [new vscode.Selection(0, 2, 0, 2), new vscode.Selection(0, 5, 0, 5)];
      const multiple = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider',
        document.uri, position);
      assert.ok(multiple.items.every(item => labelOf(item) !== 'Испытание'));
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } finally {
      provider.dispose();
    }
  });

  test('перезапрашивает интерактивную подсказку после допечатывания и сохраняет префикс при отмене', async () => {
    const compiled = compileTemplate({
      id: 'editor.jira.retrigger', name: 'Задача Jira', mode: 'insert', prefix: 'zqjira',
      jiraSource: 'sample', body: '// {issue_key}'
    });
    assert.ok(compiled.ok);
    const requests: string[] = [];
    const accepted: string[] = [];
    const id = 'onecdev.test.bslTemplates.cancelRetypedCompletion';
    const command = vscode.commands.registerCommand(id, (request: { text: string }) => {
      accepted.push(request.text);
    });
    const provider = registerBslTemplateCompletionProvider({
      list: () => [{ id: 'editor.jira.retrigger', source: 'personal', revision: 'v1', compiled: compiled.value }],
      renderContext(document, range) {
        requests.push(document.getText(range));
        return createRenderContext(document, range);
      },
      toSnippet: toSnippetString,
      interactiveCommand: id
    });
    try {
      const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'zqj' });
      const editor = await vscode.window.showTextDocument(document);
      editor.selection = new vscode.Selection(0, 3, 0, 3);
      await vscode.commands.executeCommand('editor.action.triggerSuggest');
      await waitFor(() => requests.includes('zqj'), 'Подсказка запрошена по исходному префиксу');
      await vscode.commands.executeCommand('type', { text: 'i' });
      await waitFor(() => requests.includes('zqji'), 'Подсказка обновилась после допечатывания');
      await vscode.commands.executeCommand('acceptSelectedSuggestion');
      await waitFor(() => accepted.length === 1, 'Интерактивная подсказка принята');
      assert.deepStrictEqual(accepted, ['zqji']);
      assert.strictEqual(document.getText(), 'zqji');
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      provider.dispose();
      command.dispose();
    }
  });
});

suite('Сессия шаблона BSL', () => {
  test('оборачивает выбранный диапазон за один Undo и сохраняет CRLF', async () => {
    const initial = '    Сообщить("Строка");\r\n    Возврат;';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: initial });
    const editor = await vscode.window.showTextDocument(document);
    editor.options = { tabSize: 4, insertSpaces: true };
    const compiled = compileTemplate({
      id: 'editor.wrap', name: 'Блок', mode: 'surround', body: ['Если Истина Тогда', '\t{text}', 'КонецЕсли;']
    });
    assert.ok(compiled.ok);
    editor.selection = new vscode.Selection(0, 4, 1, 12);
    try {
      await runBslTemplate({
        template: { id: 'editor.wrap', source: 'personal', revision: 'wrap', compiled: compiled.value },
        target: snapshotEditor(editor)
      }, {
        isCurrent: () => true,
        resolveIssue() { return Promise.reject(new Error('В этом шаблоне Jira не вызывается')); },
        showPreview() { return Promise.reject(new Error('Предпросмотр не запрашивали')); }
      });
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      assert.strictEqual(document.getText(), [
        '    Если Истина Тогда', '        Сообщить("Строка");', '        Возврат;', '    КонецЕсли;'
      ].join(eol));
      await vscode.commands.executeCommand('undo');
      assert.strictEqual(document.getText(), initial.replace('\r\n', eol));
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
});

function poll(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 40);
  });
}

async function waitFor(check: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
  if (!await poll(check, timeoutMs)) {
    throw new Error(description);
  }
}

function personalTemplate(name: string): string {
  return JSON.stringify({ version: 1, templates: [
    { id: 'outside.editor', mode: 'insert', name, body: 'Возврат;' }
  ] });
}

suite('Наблюдатель каталогов шаблонов BSL', () => {
  test('сохраняет последний корректный снимок, замечает внешнее создание и удаление', async function () {
    // Готовность FileSystemWatcher VS Code асинхронна: до неё события могут теряться.
    // После ручной синхронизации каждое последовательное событие ожидается до 10 секунд.
    const watcherTimeout = 10_000;
    this.timeout(120_000);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-bsl-watcher-'));
    const hidden = new Map<string, unknown>();
    const watcher = new BslTemplateCatalogWatcher({
      globalStorageUri: vscode.Uri.file(path.join(directory, 'storage')),
      extensionUri: vscode.Uri.file(directory),
      globalState: {
        get: <T>(key: string, defaultValue?: T): T | undefined => (hidden.get(key) as T | undefined) ?? defaultValue,
        update(key: string, value: unknown) {
          hidden.set(key, value);
          return Promise.resolve();
        }
      }
    } as unknown as vscode.ExtensionContext);
    const uri = watcher.personalUri;
    const find = () => watcher.snapshot().entries.find(entry => entry.id === 'outside.editor');
    try {
      await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
      await fs.writeFile(uri.fsPath, personalTemplate('Первая запись'));
      watcher.start();
      await waitFor(() => find()?.compiled.entry.name === 'Первая запись', 'Внешний каталог появился', watcherTimeout);
      // У FileSystemWatcher нет события готовности: перезаписываем файл, пока наблюдатель
      // не доставит внешнее изменение. Это исключает потерю первого события на старте Windows-watcher.
      const readinessDeadline = Date.now() + watcherTimeout;
      let watcherReady = false;
      while (!watcherReady && Date.now() < readinessDeadline) {
        await fs.writeFile(uri.fsPath, personalTemplate('Проверка наблюдателя'));
        watcherReady = await poll(() => find()?.compiled.entry.name === 'Проверка наблюдателя', 500);
      }
      assert.ok(watcherReady, 'Наблюдатель доставляет внешние изменения');
      await fs.writeFile(uri.fsPath, personalTemplate('Первая запись'));
      await waitFor(() => find()?.compiled.entry.name === 'Первая запись', 'Каталог перечитан после проверки наблюдателя', watcherTimeout);
      const first = find();
      assert.ok(first);
      const directoryUri = vscode.Uri.file(directory);
      await Promise.all([watcher.refresh(directoryUri), watcher.refresh(directoryUri)]);
      assert.ok(vscode.languages.getDiagnostics(directoryUri).some(diagnostic => diagnostic.code === 'read'));
      await Promise.all([watcher.refresh(uri), watcher.refresh(uri)]);
      assert.strictEqual(watcher.isCurrent(first), true);
      await watcher.setHidden(first.id, true);
      assert.deepStrictEqual(watcher.hidden(), [first.id]);
      assert.strictEqual(watcher.isCurrent(first), false);
      assert.strictEqual(find(), undefined);
      await watcher.setHidden(first.id, false);
      assert.strictEqual(watcher.isCurrent(first), true);
      await fs.writeFile(uri.fsPath, '{invalid');
      await waitFor(() => vscode.languages.getDiagnostics(uri).length > 0, 'Ошибка JSON отмечена диагностикой', watcherTimeout);
      assert.deepStrictEqual(find(), first);
      await fs.writeFile(uri.fsPath, personalTemplate('Следующая запись'));
      await waitFor(() => find()?.compiled.entry.name === 'Следующая запись', 'Каталог перечитан без перезапуска', watcherTimeout);
      assert.strictEqual(watcher.isCurrent(first), false);
      assert.deepStrictEqual(vscode.languages.getDiagnostics(uri), []);
      const doc = await vscode.workspace.openTextDocument(uri);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(new vscode.Position(0, 0), doc.positionAt(doc.getText().length)), personalTemplate('Запись через сохранение'));
      assert.strictEqual(await vscode.workspace.applyEdit(edit), true);
      assert.strictEqual(await doc.save(), true);
      await waitFor(() => find()?.compiled.entry.name === 'Запись через сохранение', 'Сохранённый каталог перечитан', watcherTimeout);
      await fs.unlink(uri.fsPath);
      await waitFor(() => find() === undefined, 'Удалённый каталог исключён', watcherTimeout);
      await fs.writeFile(uri.fsPath, personalTemplate('Каталог создан снова'));
      await waitFor(() => find()?.compiled.entry.name === 'Каталог создан снова', 'Внешнее создание каталога замечено', watcherTimeout);
      const folders: vscode.WorkspaceFolder[] = ['a', 'b'].map((name, index) => ({
        name, index, uri: vscode.Uri.file(path.join(directory, name))
      }));
      for (const folder of folders) {
        const projectUri = watcher.projectUri(folder);
        await fs.mkdir(path.dirname(projectUri.fsPath), { recursive: true });
        await fs.writeFile(projectUri.fsPath, personalTemplate(folder.name));
      }
      watcher.syncWorkspaceFolders(folders);
      await waitFor(() => folders.every(folder => watcher.snapshot(folder).entries[0]?.compiled.entry.name === folder.name),
        'Проектный каталог определяется по папке', watcherTimeout);
      watcher.syncWorkspaceFolders(folders.slice(0, 1));
      assert.strictEqual(watcher.snapshot(folders[0]).entries[0]?.compiled.entry.name, 'a');
      assert.strictEqual(watcher.snapshot(folders[1]).entries[0]?.compiled.entry.name, 'Каталог создан снова');
    } finally {
      watcher.dispose();
      // Несколько повторов: на Windows FileSystemWatcher отпускает дескриптор каталога асинхронно.
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

let pendingQuickPicks = 0;
let pendingQuickPickWaiters: (() => void)[] = [];

function signalQuickPickReady(): void {
  const waiters = pendingQuickPickWaiters;
  pendingQuickPickWaiters = [];
  for (const resolve of waiters) {
    resolve();
  }
}

function waitForQuickPickReady(): { promise: Promise<void>; cancel: () => void } {
  if (pendingQuickPicks > 0) {
    return { promise: Promise.resolve(), cancel: () => undefined };
  }
  let waiter: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    waiter = () => resolve();
    pendingQuickPickWaiters.push(waiter);
  });
  return {
    promise,
    cancel: () => { pendingQuickPickWaiters = pendingQuickPickWaiters.filter(item => item !== waiter); }
  };
}

function installQuickPickTracking(): () => void {
  const windowApi = vscode.window as Pick<typeof vscode.window, 'showQuickPick' | 'showInputBox' | 'createQuickPick'>;
  const originalShowQuickPick = windowApi.showQuickPick;
  const originalShowInputBox = windowApi.showInputBox;
  const originalCreateQuickPick = windowApi.createQuickPick;
  const trackQuickInput = (original: (...args: unknown[]) => Thenable<unknown>, args: unknown[]): Thenable<unknown> => {
    const result = original.apply(windowApi, args);
    pendingQuickPicks++;
    signalQuickPickReady();
    const settle = () => { pendingQuickPicks = Math.max(0, pendingQuickPicks - 1); };
    void Promise.resolve(result).then(settle, settle);
    return result;
  };
  windowApi.showQuickPick = ((...args: unknown[]) =>
    trackQuickInput(originalShowQuickPick as (...input: unknown[]) => Thenable<unknown>, args)) as typeof vscode.window.showQuickPick;
  windowApi.showInputBox = ((...args: unknown[]) =>
    trackQuickInput(originalShowInputBox as (...input: unknown[]) => Thenable<unknown>, args)) as typeof vscode.window.showInputBox;
  windowApi.createQuickPick = <T extends vscode.QuickPickItem>() => {
    const pick = originalCreateQuickPick<T>();
    let active = false;
    let signaled = false;
    pick.onDidHide(() => {
      if (active) {
        active = false;
        pendingQuickPicks = Math.max(0, pendingQuickPicks - 1);
      }
    });
    return new Proxy(pick, {
      get(target, property, receiver) {
        if (property === 'show') {
          return () => {
            const show: () => void = Reflect.get(target, property, receiver);
            Reflect.apply(show, receiver, []);
            if (!active) {
              active = true;
              pendingQuickPicks++;
            }
            if (!signaled) {
              signaled = true;
              signalQuickPickReady();
            }
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      }
    });
  };
  return () => {
    windowApi.showQuickPick = originalShowQuickPick;
    windowApi.showInputBox = originalShowInputBox;
    windowApi.createQuickPick = originalCreateQuickPick;
  };
}

async function driveQuickPick<T>(result: Thenable<T>, accept: boolean): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let rejectAction: ((error: unknown) => void) | undefined;
  const state = { settled: false, active: true };
  const command = accept ? 'workbench.action.acceptSelectedQuickOpenItem' : 'workbench.action.closeQuickOpen';
  const waiter = waitForQuickPickReady();
  const resultPromise = Promise.resolve(result);
  void resultPromise.then(() => { state.settled = true; }, () => { state.settled = true; });
  void (async () => {
    await waiter.promise;
    while (!state.settled && state.active) {
      await vscode.commands.executeCommand(command);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  })().catch((error: unknown) => rejectAction?.(error));
  try {
    return await Promise.race([
      resultPromise,
      new Promise<never>((_, reject) => {
        rejectAction = reject;
        timeout = setTimeout(() => reject(new Error('Палитра не завершила ожидаемое действие.')), 5_000);
      })
    ]);
  } finally {
    state.active = false;
    waiter.cancel();
    clearTimeout(timeout);
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
  }
}

suite('Команды встроенного каталога BSL', () => {
  let fixture: string;
  let issueAvailable: boolean;
  let watcher: BslTemplateCatalogWatcher;
  let subscriptions: vscode.Disposable[];
  let catalogContext: vscode.ExtensionContext;
  let restoreQuickPickTracking: () => void;
  const fixturePrefix = 'onecdev.test.editor:';

  setup(async () => {
    pendingQuickPicks = 0;
    pendingQuickPickWaiters = [];
    restoreQuickPickTracking = installQuickPickTracking();
    issueAvailable = true;
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-bsl-commands-'));
    const snippetFolder = path.join(fixture, 'snippets');
    await fs.mkdir(snippetFolder);
    await fs.writeFile(path.join(snippetFolder, 'onecdev-bsl-templates.json'), JSON.stringify({
      version: 1,
      templates: [
        { id: 'builtin.extension-insert', name: 'Вставка', mode: 'surround', body: ['#Вставка', '{text}', '#КонецВставки'] },
        { id: 'builtin.extension-delete', name: 'Удаление', mode: 'surround', body: ['#Удаление', '{text}', '#КонецУдаления'] },
        { id: 'editor.interactive', name: 'Задача', prefix: 'jira', mode: 'insert', body: '// {issue_key}', jiraSource: 'sample' }
      ]
    }));
    subscriptions = [];
    const hidden = new Map<string, unknown>();
    catalogContext = {
      subscriptions,
      globalStorageUri: vscode.Uri.file(path.join(fixture, 'storage')),
      extensionUri: vscode.Uri.file(fixture),
      globalState: {
        get: <T>(key: string, defaultValue?: T): T | undefined => (hidden.get(key) as T | undefined) ?? defaultValue,
        update(key: string, value: unknown) {
          hidden.set(key, value);
          return Promise.resolve();
        }
      }
    } as unknown as vscode.ExtensionContext;
    watcher = new BslTemplateCatalogWatcher(catalogContext);
    watcher.start();
    await waitFor(() => watcher.snapshot().entries.length === 3, 'Встроенный каталог загружен');
    registerBslTemplateCommands(catalogContext, watcher, () => issueAvailable
      ? Promise.resolve({ key: 'BUG-1', summary: 'Задача' })
      : Promise.reject(new Error('Источник Jira недоступен')),
      (id, callback, thisArg) => vscode.commands.registerCommand(fixturePrefix + id, callback, thisArg), 'test-bsl-preview');
  });

  teardown(async () => {
    restoreQuickPickTracking();
    pendingQuickPicks = 0;
    pendingQuickPickWaiters = [];
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
    watcher.dispose();
    // Несколько повторов: на Windows FileSystemWatcher отпускает дескриптор storage/bsl-templates асинхронно.
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function createEditor() {
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Возврат;' });
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(0, 8));
    return editor;
  }

  test('запускает команду с идентификатором, копирует результат и позволяет отменить вставку', async () => {
    const editor = await createEditor();
    const clipboard = await vscode.env.clipboard.readText();
    const expected = withEditorEol(editor, '#Вставка\nВозврат;\n#КонецВставки');
    const command = fixturePrefix + 'onecdev.bslTemplates.run';
    try {
      await vscode.commands.executeCommand(command, { id: 'builtin.extension-insert', action: 'copy' });
      assert.strictEqual(await vscode.env.clipboard.readText(), expected);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      await vscode.commands.executeCommand(command, { id: 'builtin.extension-insert' });
      assert.strictEqual(editor.document.getText(), expected);
      await vscode.commands.executeCommand('undo');
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      await driveQuickPick(vscode.commands.executeCommand(command), false);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
    } finally {
      await vscode.env.clipboard.writeText(clipboard);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('показывает неизменённый предпросмотр перед вставкой', async () => {
    const editor = await createEditor();
    const expected = withEditorEol(editor, '#Удаление\nВозврат;\n#КонецУдаления');
    let preview: string | undefined;
    const subscription = vscode.workspace.onDidOpenTextDocument(doc => {
      if (doc.uri.scheme === 'test-bsl-preview') {
        preview = doc.getText();
      }
    });
    const windowApi = vscode.window as Pick<typeof vscode.window, 'showTextDocument'>;
    const originalShowTextDocument = windowApi.showTextDocument;
    // Команда открывает предпросмотр с preserveFocus; переводим фокус в него до показа
    // выбора действия, чтобы детерминированно проверить возврат к целевому редактору.
    windowApi.showTextDocument = ((document: vscode.TextDocument, options?: vscode.TextDocumentShowOptions) =>
      originalShowTextDocument(document, document.uri.scheme === 'test-bsl-preview'
        ? { ...options, preserveFocus: false }
        : options)) as typeof vscode.window.showTextDocument;
    try {
      const result = vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run', {
        id: 'builtin.extension-delete', action: 'preview'
      });
      await waitFor(() => preview !== undefined, 'Открыт read-only предпросмотр');
      assert.strictEqual(preview, expected);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      const previewDocument = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'test-bsl-preview');
      assert.ok(previewDocument);
      await waitFor(() => vscode.window.activeTextEditor?.document === previewDocument, 'Фокус в предпросмотре');
      await driveQuickPick(result, true);
      assert.strictEqual(editor.document.getText(), expected);
      assert.strictEqual(previewDocument.getText(), expected);
    } finally {
      subscription.dispose();
      windowApi.showTextDocument = originalShowTextDocument;
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      if (vscode.window.activeTextEditor?.document.uri.scheme === 'test-bsl-preview') {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      }
    }
  });

  test('скрывает и возвращает запись, принятую из списка шаблонов', async () => {
    const editor = await createEditor();
    try {
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.hide'), true);
      assert.deepStrictEqual(watcher.hidden(), ['builtin.extension-insert']);
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run'), true);
      assert.strictEqual(editor.document.getText(), withEditorEol(editor, '#Удаление\nВозврат;\n#КонецУдаления'));
      await vscode.commands.executeCommand('undo');
      assert.strictEqual(editor.document.getText(), 'Возврат;');
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('создаёт отсутствующий личный каталог после подтверждения', async () => {
    await vscode.commands.executeCommand('notifications.clearAll');
    const result = vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openPersonal');
    let timer: ReturnType<typeof setInterval> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve(result),
        new Promise<never>((_, reject) => {
          timer = setInterval(() => {
            void vscode.commands.executeCommand('notifications.focusFirstToast').then(
              () => vscode.commands.executeCommand('notification.acceptPrimaryAction'));
          }, 60);
          timeout = setTimeout(() => reject(new Error('Не удалось подтвердить создание каталога.')), 5_000);
        })
      ]);
      assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), watcher.personalUri.toString());
      assert.deepStrictEqual(JSON.parse(await fs.readFile(watcher.personalUri.fsPath, 'utf8')), { version: 1, templates: [] });
    } finally {
      clearInterval(timer);
      clearTimeout(timeout);
      await vscode.commands.executeCommand('notifications.clearAll');
      if (vscode.window.activeTextEditor?.document.uri.toString() === watcher.personalUri.toString()) {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      }
    }
  });

  test('открывает личный каталог и показывает несохранённый вариант в предпросмотре', async () => {
    await fs.mkdir(path.dirname(watcher.personalUri.fsPath), { recursive: true });
    await fs.writeFile(watcher.personalUri.fsPath, personalTemplate('Первая запись'));
    await watcher.refresh(watcher.personalUri);
    await waitFor(() => watcher.snapshot().entries.some(entry => entry.id === 'outside.editor'), 'Исходная запись загружена в каталог');
    await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openPersonal');
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.strictEqual(editor.document.uri.toString(), watcher.personalUri.toString());
    const clipboard = await vscode.env.clipboard.readText();
    try {
      const entireDocument = () => new vscode.Range(new vscode.Position(0, 0), editor.document.positionAt(editor.document.getText().length));
      await editor.edit(builder => builder.replace(entireDocument(), '{invalid'));
      await waitFor(() => vscode.languages.getDiagnostics(watcher.personalUri).length > 0, 'Ошибка черновика видна до сохранения');
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.previewCatalog');
      assert.strictEqual(await vscode.env.clipboard.readText(), clipboard);
      const invalid = JSON.stringify({ version: 1, templates: [
        { id: 'outside.editor', mode: 'insert', name: 'Черновик', body: '{неизвестно}' },
        { id: 'outside.invalid', mode: 'insert', name: 'Формат', body: '{@unknown}' }
      ] });
      await editor.edit(builder => builder.replace(entireDocument(), invalid));
      await watcher.refresh(watcher.personalUri);
      assert.strictEqual(watcher.snapshot().entries.find(entry => entry.id === 'outside.editor')?.compiled.entry.name, 'Первая запись');
      await waitFor(() => vscode.languages.getDiagnostics(watcher.personalUri)
        .some(diagnostic => diagnostic.message.includes('outside.invalid')), 'Ошибка указывает идентификатор записи');
      const diagnostic = vscode.languages.getDiagnostics(watcher.personalUri)
        .find(item => item.message.includes('outside.invalid'));
      assert.ok(diagnostic);
      assert.strictEqual(editor.document.getText(diagnostic.range), '"outside.invalid"');
      assert.match(diagnostic.message, /позиция в теле: 1/);
      const escapedJson = invalid.replace('outside.invalid', 'outside.\\u0069nvalid');
      await editor.edit(builder => builder.replace(entireDocument(), escapedJson));
      await watcher.refresh(watcher.personalUri);
      await waitFor(() => vscode.languages.getDiagnostics(watcher.personalUri)
        .some(item => item.message.includes('outside.invalid') && item.range.isEmpty), 'Идентификатор с экранированием даёт начальный диапазон');

      const replacement = JSON.stringify({ version: 1, templates: [
        { id: 'outside.editor', mode: 'insert', name: 'Черновик', body: 'Возврат 2;' },
        { id: 'editor.disabled', enabled: false }
      ] });
      await editor.edit(builder => builder.replace(entireDocument(), replacement));
      assert.strictEqual(editor.document.isDirty, true);
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.previewCatalog'), true);
      assert.strictEqual(await vscode.env.clipboard.readText(), 'Возврат 2;');
      assert.strictEqual(await fs.readFile(watcher.personalUri.fsPath, 'utf8'), personalTemplate('Первая запись'));
    } finally {
      await vscode.env.clipboard.writeText(clipboard);
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      if (vscode.window.activeTextEditor?.document.uri.scheme === 'test-bsl-preview') {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      }
    }
  });

  test('отмена предварительного ввода и устаревший снимок сохраняют буфер', async () => {
    const editor = await createEditor();
    const compiled = compileTemplate({
      id: 'editor.input', name: 'Процедура', mode: 'insert', body: 'Процедура {field:name}()',
      fields: { name: { kind: 'input', label: 'Имя процедуры', default: 'Результат' } }
    });
    const surround = compileTemplate({ id: 'editor.surround', name: 'Блок', mode: 'surround', body: '{text}' });
    const author = compileTemplate({ id: 'editor.author', name: 'Автор', mode: 'insert', body: '// {author}' });
    assert.ok(compiled.ok && surround.ok && author.ok);
    const template = { id: 'editor.input', source: 'personal' as const, revision: 'v1', compiled: compiled.value };
    const services = {
      isCurrent: () => true,
      resolveIssue: () => Promise.resolve(undefined),
      showPreview: () => Promise.resolve(editor.document.uri)
    };
    try {
      editor.selection = new vscode.Selection(0, 0, 0, 0);
      const target = snapshotEditor(editor);
      await driveQuickPick(runBslTemplate({ template, target }, services), false);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      await driveQuickPick(runBslTemplate({ template, target }, services), true);
      assert.strictEqual(editor.document.getText(), 'Процедура Результат()Возврат;');
      await vscode.commands.executeCommand('undo');
      await runBslTemplate({ template, target }, services);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      await runBslTemplate({ template: { ...template, compiled: surround.value }, target: snapshotEditor(editor) }, services);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      await runBslTemplate({ template: { ...template, compiled: author.value }, target: snapshotEditor(editor) }, services);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('запуск через кнопку копирования и отсутствующий документ предпросмотра', async () => {
    const editor = await createEditor();
    const clipboard = await vscode.env.clipboard.readText();
    const windowPicks = vscode.window as Pick<typeof vscode.window, 'createQuickPick'>;
    const original = windowPicks.createQuickPick;
    const events: vscode.EventEmitter<vscode.QuickPickItemButtonEvent<vscode.QuickPickItem>> =
      new vscode.EventEmitter<vscode.QuickPickItemButtonEvent<vscode.QuickPickItem>>();
    let tooltip = 'Скопировать результат';
    windowPicks.createQuickPick = (<T extends vscode.QuickPickItem>() => {
      const pick = original<T>();
      return new Proxy(pick, {
        get(object, property, receiver) {
          if (property === 'onDidTriggerItemButton') {
            return events.event;
          }
          if (property === 'show') {
            return () => {
              pick.show();
              const [item] = pick.items;
              const button = item.buttons?.find(value => value.tooltip === tooltip);
              assert.ok(button);
              events.fire({ item, button });
            };
          }
          return Reflect.get(object, property, receiver) as unknown;
        }
      });
    });
    try {
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run');
      assert.strictEqual(await vscode.env.clipboard.readText(), withEditorEol(editor, '#Вставка\nВозврат;\n#КонецВставки'));
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      tooltip = 'Предпросмотр шаблона';
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run'), false);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      windowPicks.createQuickPick = original;
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run', { action: 'copy' }), true);
      assert.strictEqual(await vscode.env.clipboard.readText(), withEditorEol(editor, '#Вставка\nВозврат;\n#КонецВставки'));
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      const emptyPreview = await vscode.workspace.openTextDocument(vscode.Uri.parse('test-bsl-preview:/unknown.bsl'));
      assert.strictEqual(emptyPreview.getText(), '');
    } finally {
      events.dispose();
      windowPicks.createQuickPick = original;
      await vscode.env.clipboard.writeText(clipboard);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('отмена предпросмотра, несколько курсоров и неизвестный ID сохраняют BSL', async () => {
    const editor = await createEditor();
    const command = fixturePrefix + 'onecdev.bslTemplates.run';
    try {
      await driveQuickPick(vscode.commands.executeCommand(command, { id: 'builtin.extension-insert', action: 'preview' }), false);
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      editor.selections = [new vscode.Selection(0, 0, 0, 0), new vscode.Selection(0, 8, 0, 8)];
      await vscode.commands.executeCommand(command, { id: 'builtin.extension-insert' });
      editor.selection = new vscode.Selection(0, 0, 0, 8);
      await vscode.commands.executeCommand(command, { id: 'unknown' });
      assert.strictEqual(editor.document.getText(), 'Возврат;');
    } finally {
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      if (vscode.window.activeTextEditor?.document.uri.scheme === 'test-bsl-preview') {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      }
    }
  });

  test('выбор проектного каталога или отмена при активном файле JSON', async () => {
    const folder: vscode.WorkspaceFolder = { name: 'Проект', index: 0, uri: vscode.Uri.file(fixture) };
    const catalogUri = watcher.projectUri(folder);
    await fs.mkdir(path.dirname(catalogUri.fsPath), { recursive: true });
    await fs.writeFile(catalogUri.fsPath, JSON.stringify({ version: 1, templates: [
      { id: 'outside.editor', mode: 'insert', name: 'Проектный каталог', body: '{issue_key}', jiraSource: 'sample' }
    ] }));
    watcher.syncWorkspaceFolders([folder]);
    const file = await vscode.workspace.openTextDocument({ language: 'json', content: '{}' });
    await vscode.window.showTextDocument(file);
    const workspace = vscode.workspace as { workspaceFolders: typeof vscode.workspace.workspaceFolders; getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder };
    const restoreFolders = Object.getOwnPropertyDescriptor(workspace, 'workspaceFolders');
    assert.ok(restoreFolders);
    const originalGetFolder = workspace.getWorkspaceFolder;
    const windowDialogs = vscode.window as Pick<typeof vscode.window, 'showQuickPick' | 'showWorkspaceFolderPick'>;
    const originalPick = windowDialogs.showQuickPick;
    const originalFolderPick = windowDialogs.showWorkspaceFolderPick;
    const clipboard = await vscode.env.clipboard.readText();
    try {
      Object.defineProperty(workspace, 'workspaceFolders', { configurable: true, value: [folder] });
      workspace.getWorkspaceFolder = () => undefined;
      assert.equal(BslTemplateCatalogWatcher.isCatalogUri(catalogContext, catalogUri), false);
      workspace.getWorkspaceFolder = () => folder;
      assert.equal(BslTemplateCatalogWatcher.isCatalogUri(catalogContext, catalogUri), true);
      assert.equal(BslTemplateCatalogWatcher.isCatalogUri(catalogContext, watcher.personalUri), true);
      assert.equal(BslTemplateCatalogWatcher.isCatalogUri(catalogContext, folder.uri), false);
      await waitFor(() => watcher.snapshot(folder).entries.some(entry => entry.id === 'outside.editor'), 'Проектный каталог загружен');
      const command = fixturePrefix + 'onecdev.bslTemplates.run';
      const calls: string[] = [];
      windowDialogs.showQuickPick = ((items: readonly { label: string }[]) => {
        calls.push(...items.map(item => item.label));
        return Promise.resolve(undefined);
      }) as unknown as typeof vscode.window.showQuickPick;
      await vscode.commands.executeCommand(command, { id: 'outside.editor', action: 'copy' });
      assert.deepStrictEqual(calls, ['Личные и встроенные шаблоны', folder.name]);
      assert.strictEqual(await vscode.env.clipboard.readText(), clipboard);
      windowDialogs.showQuickPick = ((items: readonly { label: string }[]) =>
        Promise.resolve(items.find(item => item.label === folder.name))) as unknown as typeof vscode.window.showQuickPick;
      await vscode.commands.executeCommand(command, { id: 'outside.editor' });
      assert.strictEqual(await vscode.env.clipboard.readText(), 'BUG-1');
      windowDialogs.showWorkspaceFolderPick = () => Promise.resolve(undefined);
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openProject');
      assert.strictEqual(vscode.window.activeTextEditor?.document, file);
      windowDialogs.showWorkspaceFolderPick = () => Promise.resolve(folder);
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openProject');
      assert.strictEqual(vscode.window.activeTextEditor.document.uri.toString(), catalogUri.toString());
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openProject', folder.uri);
      windowDialogs.showQuickPick = originalPick;
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.hide', folder.uri), false);
      await driveQuickPick(vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.previewCatalog'), true);
      assert.strictEqual(await vscode.env.clipboard.readText(), 'BUG-1');
      await createEditor();
      const errorWindow = vscode.window as Pick<typeof vscode.window, 'showErrorMessage'>;
      const originalError = errorWindow.showErrorMessage;
      try {
        let reported: string | undefined;
        errorWindow.showErrorMessage = (message: string) => {
          reported = message;
          return Promise.resolve(undefined);
        };
        workspace.getWorkspaceFolder = () => {
          AbortSignal.abort('Редактор прервал выбор папки').throwIfAborted();
          return undefined;
        };
        await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openProject');
        assert.strictEqual(reported, 'Операция с шаблоном не выполнена.');
      } finally {
        errorWindow.showErrorMessage = originalError;
        workspace.getWorkspaceFolder = () => folder;
      }
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.openProject');
      assert.strictEqual(vscode.window.activeTextEditor.document.uri.toString(), catalogUri.toString());
    } finally {
      Object.defineProperty(workspace, 'workspaceFolders', restoreFolders);
      workspace.getWorkspaceFolder = originalGetFolder;
      windowDialogs.showQuickPick = originalPick;
      windowDialogs.showWorkspaceFolderPick = originalFolderPick;
      await vscode.env.clipboard.writeText(clipboard);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('отмена создания личного каталога и отказ редактора оставляют файл отсутствующим', async () => {
    const dialogs = vscode.window as Pick<typeof vscode.window, 'showInformationMessage'>;
    const workspace = vscode.workspace as Pick<typeof vscode.workspace, 'applyEdit'>;
    const info = dialogs.showInformationMessage;
    const apply = workspace.applyEdit;
    try {
      const expectedPath = watcher.personalUri.fsPath;
      dialogs.showInformationMessage = () => Promise.resolve(undefined);
      await watcher.open(watcher.personalUri);
      await assert.rejects(fs.stat(expectedPath), { code: 'ENOENT' });
      dialogs.showInformationMessage = ((_message: string, label: string) => Promise.resolve(label)) as unknown as typeof dialogs.showInformationMessage;
      workspace.applyEdit = () => Promise.resolve(false);
      await assert.rejects(watcher.open(watcher.personalUri), /Редактор не создал каталог/);
      await assert.rejects(fs.stat(expectedPath), { code: 'ENOENT' });
      const unhandled = vscode.Uri.parse('onecdev-missing-fs:/catalog.json');
      await assert.rejects(watcher.open(unhandled));
    } finally {
      workspace.applyEdit = apply;
      dialogs.showInformationMessage = info;
    }
  });

  test('ошибка открытия предпросмотра оставляет исходный фрагмент, ложный target недоступен', async () => {
    const editor = await createEditor();
    const windowState = vscode.window as Pick<typeof vscode.window, 'showTextDocument'>;
    const show = windowState.showTextDocument;
    const active = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
    assert.ok(active);
    try {
      windowState.showTextDocument = () => Promise.reject(new Error('Не удалось открыть предпросмотр'));
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.run', {
        id: 'builtin.extension-insert', action: 'preview'
      });
      assert.strictEqual(editor.document.getText(), 'Возврат;');
      Object.defineProperty(vscode.window, 'activeTextEditor', { configurable: true, value: undefined });
      await vscode.commands.executeCommand(fixturePrefix + 'onecdev.bslTemplates.previewCatalog');
      assert.strictEqual(editor.document.getText(), 'Возврат;');
    } finally {
      Object.defineProperty(vscode.window, 'activeTextEditor', active);
      windowState.showTextDocument = show;
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('после интерактивного принятия заменяет префикс один раз', async () => {
    const editor = await createEditor();
    const original = 'jira';
    const currentRange = editor.document.lineAt(0).range;
    await editor.edit(builder => builder.replace(currentRange, original));
    editor.selection = new vscode.Selection(0, original.length, 0, original.length);
    const range = editor.document.lineAt(0).range;
    const template = watcher.snapshot().entries.find(entry => entry.id === 'editor.interactive');
    assert.ok(template);
    try {
      const command = fixturePrefix + 'onecdev.bslTemplates.acceptCompletion';
      const request = {
        id: template.id, source: template.source, revision: template.revision,
        uri: editor.document.uri.toString(), version: editor.document.version,
        line: 0, start: 0, end: original.length, text: original
      };
      await vscode.commands.executeCommand(command, request);
      assert.strictEqual(editor.document.getText(), original);
      await editor.edit(builder => builder.replace(range, original), { undoStopBefore: false, undoStopAfter: false });
      await vscode.commands.executeCommand(command, { ...request, revision: 'previous' });
      assert.strictEqual(editor.document.getText(), original);
      await vscode.commands.executeCommand(command, { ...request, text: 'другое' });
      assert.strictEqual(editor.document.getText(), original);
      issueAvailable = false;
      await vscode.commands.executeCommand(command, request);
      assert.strictEqual(editor.document.getText(), original);
      issueAvailable = true;
      await vscode.commands.executeCommand(command, request);
      assert.strictEqual(editor.document.getText(), '// BUG-1');
      await vscode.commands.executeCommand('undo');
      assert.strictEqual(editor.document.getText(), original);
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
});

suite('Отмена отложенного шаблона BSL', () => {
  test('отказывается менять документ после смены версии каталога и учитывает readonly', async () => {
    const uri = vscode.Uri.parse('test-bsl-readonly:/readonly.bsl');
    const provider = vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
      provideTextDocumentContent: () => 'Возврат;'
    });
    const compiled = compileTemplate({ id: 'editor.static', name: 'Шаблон', mode: 'insert', body: '({text})' });
    assert.ok(compiled.ok);
    const template = { id: 'editor.static', source: 'personal' as const, revision: 'v1', compiled: compiled.value };
    const services = {
      isCurrent: () => true,
      resolveIssue: () => Promise.resolve(undefined),
      showPreview: () => Promise.resolve(uri)
    };
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document);
      editor.selection = new vscode.Selection(0, 0, 0, 8);
      await runBslTemplate({ template, action: 'insert' }, services);
      await runBslTemplate({ template, target: snapshotEditor(editor) }, { ...services, isCurrent: () => false });
      assert.strictEqual(document.getText(), 'Возврат;');
      await runBslTemplate({ template, target: snapshotEditor(editor) }, services);
      assert.strictEqual(document.getText(), 'Возврат;');
      const notifications = vscode.window as Pick<typeof vscode.window, 'showWarningMessage'>;
      const originalWarning = notifications.showWarningMessage;
      const warnings: string[] = [];
      try {
        notifications.showWarningMessage = (message: string) => {
          warnings.push(message);
          return Promise.resolve(undefined);
        };
        const target = { ...snapshotEditor(editor), insert: () => Promise.resolve(false) };
        await runBslTemplate({ template, target }, services);
        assert.deepStrictEqual(warnings, ['Редактор не разрешил вставить шаблон.']);
        assert.strictEqual(document.getText(), 'Возврат;');
      } finally {
        notifications.showWarningMessage = originalWarning;
      }
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      provider.dispose();
    }
  });

  test('не теряет префикс при отказе от выбора Jira и защищает другой редактор', async () => {
    const original = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'jira' });
    const editor = await vscode.window.showTextDocument(original);
    editor.selection = new vscode.Selection(0, 4, 0, 4);
    const entry: ActiveTemplateEntry = {
      id: 'test.deferred', name: 'Задача', mode: 'insert', body: '// {issue_key}', jiraSource: 'sample'
    };
    const compiled = compileTemplate(entry);
    assert.ok(compiled.ok);
    const template = { id: entry.id, source: 'personal' as const, revision: 'v1', compiled: compiled.value };
    const target = snapshotEditor(editor, new vscode.Range(0, 0, 0, 4));
    const services = {
      isCurrent: () => true,
      showPreview: () => Promise.reject(new Error('Предпросмотр ещё не запрошен'))
    };
    try {
      await runBslTemplate({ template, target }, { ...services, resolveIssue: () => Promise.resolve(undefined) });
      assert.strictEqual(original.getText(), 'jira');
      assert.strictEqual(editor.selection.active.character, 4);
      const another = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Не менять' });
      await runBslTemplate({ template, target }, {
        ...services,
        async resolveIssue() {
          await vscode.window.showTextDocument(another, vscode.ViewColumn.Beside);
          return { key: 'BUG-1', summary: 'Задача' };
        }
      });
      assert.strictEqual(another.getText(), 'Не менять');
      assert.strictEqual(original.getText(), 'jira');
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } finally {
      await vscode.window.showTextDocument(original, editor.viewColumn);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });
});
