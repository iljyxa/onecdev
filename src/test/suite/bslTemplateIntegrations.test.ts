import * as assert from 'assert';
import { promises as fs } from 'fs';
import { createServer } from 'http';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as delay } from 'timers/promises';
import * as vscode from 'vscode';
import { createBslTemplateIntegrations, registerBslTemplateIntegrationCommands } from '../../ui/commands/snippets/BslTemplateIntegrations';
import type { JiraSource } from '../../infra/bslTemplates/JiraIssueSearch';
import { FileTemplateCatalogStore } from '../../infra/bslTemplates/TemplateCatalogStore';

suite('Шаблоны BSL — настройка и импорт', () => {
  const commands = vscode.window as Pick<typeof vscode.window, 'showOpenDialog' | 'showQuickPick' | 'showInputBox'>;
  const original = {
    showOpenDialog: commands.showOpenDialog, showQuickPick: commands.showQuickPick, showInputBox: commands.showInputBox
  };
  let dir: string;
  let catalogUri: vscode.Uri;
  let integrations: ReturnType<typeof createBslTemplateIntegrations>;
  let state: Map<string, unknown>;
  let secrets: Map<string, string>;
  let refreshes: string[];
  let subscriptions: vscode.Disposable[];
  let stateWriteError: Error | undefined;
  let onCatalogRefresh: (() => void) | undefined;

  setup(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bsl-templates-import-'));
    catalogUri = vscode.Uri.file(path.join(dir, 'storage', 'templates.json'));
    state = new Map();
    secrets = new Map();
    refreshes = [];
    stateWriteError = undefined;
    onCatalogRefresh = undefined;
    const secretChanges = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
    subscriptions = [secretChanges];
    integrations = createBslTemplateIntegrations({
      subscriptions,
      globalState: {
        get: <T>(key: string, fallback?: T) => state.get(key) as T | undefined ?? fallback,
        update(key, value) {
          if (stateWriteError) {
            return Promise.reject(stateWriteError);
          }
          state.set(key, value);
          return Promise.resolve();
        },
        keys: () => [...state.keys()],
        setKeysForSync: () => undefined,
      },
      secrets: {
        onDidChange: secretChanges.event,
        get: key => Promise.resolve(secrets.get(key)),
        store(key, value) {
          secrets.set(key, value);
          secretChanges.fire({ key });
          return Promise.resolve();
        },
        delete(key) {
          secrets.delete(key);
          secretChanges.fire({ key });
          return Promise.resolve();
        },
        keys: () => Promise.resolve([...secrets.keys()]),
      },
    }, {
      personalUri: catalogUri,
      refresh(uri) {
        refreshes.push(uri.fsPath);
        onCatalogRefresh?.();
        return Promise.resolve();
      }
    });
  });

  teardown(async () => {
    integrations.dispose();
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
    Object.assign(commands, original);
    const active = vscode.window.activeTextEditor;
    if (active?.document.isUntitled && active.document.getText().startsWith('Шаблоны (')) {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  function pick(indices: number[]): void {
    // Подменяется ответ нативного диалога, каталог и документы остаются реальными.
    commands.showQuickPick = ((items: readonly unknown[]) => {
      const index = indices.shift();
      return Promise.resolve(index === undefined ? undefined : items[index]);
    }) as typeof commands.showQuickPick;
  }

  test('отмена на любом шаге настройки Cloud не сохраняет источник или секрет', async () => {
    const stages = [
      ['Настроить источник Jira', 0], ['Название источника Jira', 'Работа'],
      ['Тип Jira', 0], ['Базовый адрес Jira', 'https://example.com'],
      ['JQL', 'project = WORK'], ['Почта аккаунта', 'dev@example.com'],
      ['TTL', '0'], ['Таймаут', '2'], ['Автообновление', 0], ['Токен Jira', 'token'],
    ] as const;
    for (const stop of stages.keys()) {
      let step = 0;
      const advance = (label: string | undefined) => {
        const [expected, value] = stages[step];
        assert.ok(label?.startsWith(expected), `На шаге ${String(step)} ожидался диалог «${expected}»`);
        return step++ === stop ? undefined : value;
      };
      commands.showQuickPick = ((items: readonly unknown[], options?: vscode.QuickPickOptions) => {
        const choice = advance(options?.placeHolder);
        assert.ok(choice === undefined || typeof choice === 'number');
        return Promise.resolve(choice === undefined ? undefined : items[choice]);
      }) as typeof commands.showQuickPick;
      commands.showInputBox = options => {
        const value = advance(options?.prompt);
        assert.ok(value === undefined || typeof value === 'string');
        return Promise.resolve(value);
      };
      await integrations.commands.configureJira();
      assert.strictEqual(step, stop + 1);
      assert.strictEqual(state.size, 0);
      assert.strictEqual(secrets.size, 0);
    }
  });

  test('отклоняет некорректные данные Jira и сохраняет старый токен при пустом вводе', async () => {
    pick([0, 0, 1]);
    const answers = ['Работа', 'https://example.com/jira', 'project = WORK', 'dev@example.com', '5', '2', 'new-token'];
    const invalid = new Map<string, string[]>([
      ['Базовый адрес', ['не URL', 'file:///jira', 'https://user@example.com', 'https://:pass@example.com', 'http://jira.example.com']],
      ['JQL', [' ']], ['Почта', [' ']], ['TTL', [' ', '0.5', '-2']], ['Таймаут', ['0']], ['Токен', [' ']],
    ]);
    commands.showInputBox = async options => {
      for (const [prefix, values] of invalid) {
        if (options?.prompt?.startsWith(prefix)) {
          for (const value of values) {
            assert.ok(await options.validateInput?.(value), `Диалог «${prefix}» принял ${JSON.stringify(value)}`);
          }
        }
      }
      return answers.shift();
    };
    await integrations.commands.configureJira();
    assert.deepStrictEqual([...secrets.values()], ['new-token']);

    pick([1, 0, 1]);
    answers.push('Рабочая', 'https://example.com/jira', 'project = WORK AND resolved IS EMPTY', 'dev@example.com', '5', '2', '');
    commands.showInputBox = async options => {
      if (options?.password) {
        assert.strictEqual(await options.validateInput?.(''), undefined);
      }
      return answers.shift();
    };
    await integrations.commands.configureJira();
    assert.deepStrictEqual([...secrets.values()], ['new-token']);
    const [stored] = state.get('bslTemplates.jira.sources') as readonly JiraSource[];
    assert.strictEqual(stored.name, 'Рабочая');
    assert.match(stored.jql, /resolved/);

    pick([1, 0, 1]);
    answers.push('Рабочая', 'https://example.com/jira', 'project = WORK', 'dev@example.com', '5', '2', 'rotated-token');
    await integrations.commands.configureJira();
    assert.deepStrictEqual([...secrets.values()], ['rotated-token']);
  });

  test('отмена импорта, пустой экспорт и отчёт с одним пропуском оставляют каталог без изменений', async () => {
    commands.showOpenDialog = () => Promise.resolve(undefined);
    await integrations.commands.importHotkeys();
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    await integrations.commands.importHotkeys();
    await fs.writeFile(path.join(dir, 'comments.json'), JSON.stringify([{ name: 'LLM', template: '{@llm}текст{@end}' }]));
    await integrations.commands.importHotkeys();
    assert.match(vscode.window.activeTextEditor?.document.getText() ?? '', /Пропуск — LLM:/);
    await fs.writeFile(path.join(dir, 'comments.json'), JSON.stringify([{ name: 'Отменённый', template: 'Код' }]));
    pick([]);
    await integrations.commands.importHotkeys();
    assert.strictEqual(await new FileTemplateCatalogStore().read(catalogUri.fsPath), undefined);
    assert.deepStrictEqual(refreshes, []);
  });

  test('импорт сохраняет повреждённый или несохранённый каталог без изменений', async () => {
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    await fs.writeFile(path.join(dir, 'comments.json'), JSON.stringify([{ name: 'Новый', template: 'Код' }]));
    await fs.mkdir(path.dirname(catalogUri.fsPath), { recursive: true });
    await fs.writeFile(catalogUri.fsPath, '{oops');
    await assert.rejects(integrations.commands.importHotkeys(), /Исправьте ошибки личного каталога/);
    assert.strictEqual(await fs.readFile(catalogUri.fsPath, 'utf8'), '{oops');
    const saved = '{"version":1,"templates":[]}';
    await fs.writeFile(catalogUri.fsPath, saved);
    const catalogDocument = await vscode.workspace.openTextDocument(catalogUri);
    const editor = await vscode.window.showTextDocument(catalogDocument);
    assert.ok(await editor.edit(edit => edit.insert(new vscode.Position(0, 0), ' ')));
    try {
      pick([0]);
      await assert.rejects(integrations.commands.importHotkeys(), /Сохраните изменения личного каталога/);
      assert.strictEqual(await fs.readFile(catalogUri.fsPath, 'utf8'), saved);
    } finally {
      await vscode.window.showTextDocument(catalogDocument);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  test('отмена привязки не сохраняет псевдоним или новый источник', async () => {
    pick([1]);
    await integrations.commands.configureJira();
    pick([1, 0]);
    commands.showInputBox = () => Promise.resolve(' ');
    await integrations.commands.configureJira();
    pick([]);
    assert.strictEqual(await integrations.resolveIssue('jira'), undefined);
    pick([0]);
    commands.showInputBox = () => Promise.resolve(undefined);
    assert.strictEqual(await integrations.resolveIssue('jira'), undefined);
    assert.strictEqual(state.size, 0);
    assert.strictEqual(secrets.size, 0);
  });

  test('проектный Jira-шаблон требует доверенной рабочей области', async () => {
    const workspace = vscode.workspace;
    const trust = Object.getOwnPropertyDescriptor(workspace, 'isTrusted');
    assert.ok(trust);
    try {
      Object.defineProperty(workspace, 'isTrusted', { configurable: true, value: false });
      await assert.rejects(integrations.resolveIssue('jira', { uri: vscode.Uri.file(dir), name: 'Проект', index: 0 }),
        /ограниченном режиме/);
      assert.strictEqual(state.size, 0);
    } finally {
      Object.defineProperty(workspace, 'isTrusted', trust);
    }
  });

  test('список Jira повторяет запрос после ошибки и показывает устаревшие задачи при сбое обновления', async () => {
    let available = false;
    const server = createServer((_request, response) => {
      if (!available) {
        response.writeHead(503).end();
        return;
      }
      response.end(JSON.stringify({ issues: [{ key: 'WORK-1' }], total: 1 }));
    });
    const folder = { uri: vscode.Uri.file(dir), name: 'Проект', index: 0 };
    const quickPicks = vscode.window as Pick<typeof vscode.window, 'createQuickPick'>;
    const createQuickPick = quickPicks.createQuickPick;
    const refresh = new vscode.EventEmitter<vscode.QuickInputButton>();
    let observed: vscode.QuickPick<vscode.QuickPickItem> | undefined;
    // VS Code показывает реальный список, а тест доставляет событие кнопки обновления через API.
    quickPicks.createQuickPick = <T extends vscode.QuickPickItem>() => {
      const actual = createQuickPick<T>();
      observed = actual;
      const hooked = Object.create(null) as vscode.QuickPick<T>;
      return new Proxy(hooked, {
        get: (_target, key) => {
          if (key === 'onDidTriggerButton') {
            return refresh.event;
          }
          const value: unknown = Reflect.get(actual, key, actual);
          return typeof value === 'function' ? (...args: unknown[]): unknown => Reflect.apply(value, actual, args) : value;
        },
        set: (_target, key, value: unknown) => Reflect.set(actual, key, value, actual),
      });
    };
    async function waitForPicker(match: (view: vscode.QuickPick<vscode.QuickPickItem>) => boolean) {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (observed && !observed.busy && match(observed)) {
          return observed;
        }
        await delay(20);
      }
      throw new Error('Список Jira не обновился');
    }

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      pick([0, 1, 0]);
      const values = ['Работа', `http://127.0.0.1:${String(address.port)}`, 'project = WORK', '5', '2', 'test-token'];
      commands.showInputBox = () => Promise.resolve(values.shift());
      const outcome = integrations.resolveIssue('jira', folder);
      const view = await waitForPicker(picker => picker.placeholder?.includes('HTTP 503') === true);
      assert.deepStrictEqual(view.items, []);
      assert.strictEqual(Object.keys(state.get('bslTemplates.jira.bindings') as Record<string, string>)[0],
        JSON.stringify([folder.uri.toString(), 'jira']));
      refresh.fire(view.buttons[0]);
      refresh.fire(view.buttons[0]);
      await waitForPicker(picker => picker.placeholder?.includes('HTTP 503') === true);
      available = true;
      refresh.fire(view.buttons[0]);
      refresh.fire(view.buttons[0]);
      await waitForPicker(picker => picker.items[0]?.label === 'WORK-1');
      available = false;
      refresh.fire(view.buttons[0]);
      const staleView = await waitForPicker(picker => picker.placeholder?.startsWith('Устаревший список') === true);
      assert.strictEqual(staleView.items[0]?.label, 'WORK-1');
      view.hide();
      assert.strictEqual(await outcome, undefined);
      pick([]);
      await integrations.commands.refreshJira();
    } finally {
      observed?.hide();
      quickPicks.createQuickPick = createQuickPick;
      refresh.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('команда импорта обрабатывает несовместимый JSON и сообщает об ошибке чтения экспорта', async () => {
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    const orgWindow = vscode.window as Pick<typeof vscode.window, 'showErrorMessage'>;
    const showError = orgWindow.showErrorMessage;
    const errors: string[] = [];
    orgWindow.showErrorMessage = (message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    };
    try {
      registerBslTemplateIntegrationCommands({ subscriptions }, integrations,
        (id, callback) => vscode.commands.registerCommand('test.issue261.' + id, callback));
      const sourceFile = path.join(dir, 'comments.json');
      await fs.writeFile(sourceFile, '{"version":42,"templates":[]}');
      await vscode.commands.executeCommand('test.issue261.onecdev.bslTemplates.importHotkeys');
      assert.deepStrictEqual(errors, ['comments.json: ожидался массив записей']);
      await fs.unlink(sourceFile);
      await fs.mkdir(sourceFile);
      await vscode.commands.executeCommand('test.issue261.onecdev.bslTemplates.importHotkeys');
      assert.strictEqual(errors.length, 2);
      commands.showOpenDialog = () => {
        AbortSignal.abort('Диалог выбора прерван').throwIfAborted();
        return Promise.resolve(undefined);
      };
      await vscode.commands.executeCommand('test.issue261.onecdev.bslTemplates.importHotkeys');
      assert.strictEqual(errors.at(-1), 'Диалог выбора прерван');
      assert.strictEqual(await new FileTemplateCatalogStore().read(catalogUri.fsPath), undefined);
    } finally {
      orgWindow.showErrorMessage = showError;
    }
  });

  test('импорт только Jira не меняет каталог, проверяет состояние источников и сообщает о сбое записи', async () => {
    const sourcePath = path.join(dir, 'jira_sources.json');
    await fs.writeFile(sourcePath, JSON.stringify([{ name: 'Работа', url: 'https://example.com/issues?jql=project%20%3D%20WORK' }]));
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    commands.showQuickPick = ((items: readonly unknown[]) => {
      state.set('bslTemplates.jira.sources', [{ id: 'concurrent', name: 'Из другого окна' }]);
      return Promise.resolve(items[0]);
    }) as typeof commands.showQuickPick;
    await assert.rejects(integrations.commands.importHotkeys(), /Источники Jira изменились/);
    state.clear();
    stateWriteError = new Error('Временный сбой записи');
    pick([0]);
    await assert.rejects(integrations.commands.importHotkeys(), /^Error: Сохранить источники Jira не удалось/);
    assert.strictEqual(await new FileTemplateCatalogStore().read(catalogUri.fsPath), undefined);
    await fs.writeFile(path.join(dir, 'comments.json'), JSON.stringify([{ name: 'Новый', template: 'Код' }]));
    pick([0]);
    await assert.rejects(integrations.commands.importHotkeys(), /^Error: Шаблоны записаны, сохранить источники Jira не удалось/);
    assert.ok((await new FileTemplateCatalogStore().read(catalogUri.fsPath))?.result.ok);
    stateWriteError = undefined;
    pick([0]);
    await integrations.commands.importHotkeys();
    assert.strictEqual((state.get('bslTemplates.jira.sources') as readonly JiraSource[]).length, 1);
  });

  test('смешанный импорт сохраняет каталог и оставляет новую редакцию источника Jira', async () => {
    const sourcePath = path.join(dir, 'jira_sources.json');
    await fs.writeFile(sourcePath, JSON.stringify([{ name: 'Работа', url: 'https://example.com/issues?jql=project%20%3D%20WORK' }]));
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    pick([0]);
    await integrations.commands.importHotkeys();
    const [existing] = state.get('bslTemplates.jira.sources') as readonly JiraSource[];
    const changed = { ...existing, jql: 'project = CHANGED' };
    await fs.writeFile(path.join(dir, 'comments.json'), JSON.stringify([{ name: 'Шаблон', template: 'Код' }]));
    onCatalogRefresh = () => { state.set('bslTemplates.jira.sources', [changed]); };
    pick([1]);
    await assert.rejects(integrations.commands.importHotkeys(), /Шаблоны записаны, источники Jira изменились/);
    assert.ok((await new FileTemplateCatalogStore().read(catalogUri.fsPath))?.result.ok);
    assert.deepStrictEqual(state.get('bslTemplates.jira.sources'), [changed]);
  });

  test('импорт пишет реальный каталог и пропускает LLM, при повторе соблюдает выбор конфликта', async () => {
    commands.showOpenDialog = () => Promise.resolve([vscode.Uri.file(dir)]);
    pick([0, 0, 1]);
    const commentsPath = path.join(dir, 'comments.json');
    await fs.writeFile(commentsPath, JSON.stringify([
      { name: 'Шаблон', template: 'Первая версия', hotkey: 'ctrl+1' },
      { name: 'LLM', template: '{@llm}текст{@end}' },
    ]));
    const store = new FileTemplateCatalogStore();
    await integrations.commands.importHotkeys();
    assert.match(vscode.window.activeTextEditor?.document.getText() ?? '', /Пропуск — LLM:/);
    assert.match(vscode.window.activeTextEditor?.document.getText() ?? '', /ctrl\+1/);
    const first = await store.read(catalogUri.fsPath);
    assert.ok(first?.result.ok);
    assert.strictEqual(first.result.value.file.templates.length, 1);
    assert.strictEqual(secrets.size, 0);
    await fs.writeFile(commentsPath, JSON.stringify([{ name: 'Шаблон', template: 'Вторая версия' }]));
    await fs.writeFile(path.join(dir, 'jira_sources.json'), JSON.stringify([
      { name: 'Шаблон', url: 'https://example.com/issues?jql=project%20%3D%20WORK', token: 'legacy-token' },
    ]));
    await integrations.commands.importHotkeys();
    const report = vscode.window.activeTextEditor?.document.getText() ?? '';
    assert.strictEqual((report.match(/Совпадение — Шаблон/g) ?? []).length, 1);
    assert.ok(!JSON.stringify([...state]).includes('legacy-token'));
    assert.strictEqual((await store.read(catalogUri.fsPath))?.revision, first.revision);
    await integrations.commands.importHotkeys();
    assert.match((await fs.readFile(catalogUri.fsPath, 'utf8')), /Вторая версия/);
    assert.deepStrictEqual(refreshes, [catalogUri.fsPath, catalogUri.fsPath, catalogUri.fsPath]);
  });

  test('настраивает Jira Cloud, разбирает URL фильтра и хранит токен отдельно', async () => {
    pick([0, 0, 1]);
    const answers = ['Работа', 'https://example.com/jira/issues?jql=project%20%3D%20WORK', 'project = WORK', 'dev@example.com', '5', '2', 'new-token'];
    commands.showInputBox = options => {
      const answer = answers.shift();
      if (answer !== undefined) {
        assert.strictEqual(options?.validateInput?.(answer), undefined);
      }
      return Promise.resolve(answer);
    };
    await integrations.commands.configureJira();
    const [stored] = state.get('bslTemplates.jira.sources') as readonly JiraSource[];
    assert.ok(stored.kind === 'cloud');
    assert.strictEqual(stored.email, 'dev@example.com');
    assert.strictEqual(stored.baseUrl, 'https://example.com/jira');
    assert.strictEqual(stored.jql, 'project = WORK');
    assert.strictEqual(stored.autoRefresh, true);
    const [[key, token]] = [...secrets];
    assert.ok(key.startsWith('onecdev.bslTemplates.jira.' + stored.id + '.'));
    assert.strictEqual(token, 'new-token');
    assert.ok(!JSON.stringify(stored).includes('new-token'));

    pick([1, 0, 1]);
    answers.push('Работа', 'https://other.example.com/jira', 'project = WORK', 'dev@example.com', '5', '2', 'other-token');
    let required = false;
    const accept = commands.showInputBox;
    commands.showInputBox = options => {
      if (options?.password) {
        required = options.validateInput?.('') === 'Введите токен Jira';
      }
      return accept(options);
    };
    await integrations.commands.configureJira();
    assert.ok(required);
    assert.ok(!secrets.has(key));
    assert.deepStrictEqual([...secrets.values()], ['other-token']);

    pick([2, 0, 0]);
    answers.push('jira');
    await integrations.commands.configureJira();
    assert.deepStrictEqual(state.get('bslTemplates.jira.bindings'), { '["","jira"]': stored.id });
  });

  test('список Jira открывается из настроенного источника и возвращает выбранный ключ', async () => {
    let responses = 0;
    let unavailable = false;
    const server = createServer((_request, response) => {
      responses++;
      if (unavailable) {
        response.writeHead(503).end();
        return;
      }
      const selected = { key: 'WORK-1', fields: { summary: 'Задача' } };
      const issues = responses === 1 ? [selected] : [{ key: 'WORK-2', fields: { summary: 'Другая задача' } }, selected];
      response.end(JSON.stringify({ issues, total: issues.length }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      pick([0, 1, 0]);
      const values = ['Работа', `http://127.0.0.1:${String(address.port)}`, 'project = WORK', '5', '2', 'test-token'];
      commands.showInputBox = () => Promise.resolve(values.shift());
      await integrations.commands.configureJira();
      async function pickFirst() {
        const resolved = integrations.resolveIssue('Работа');
        let completed = false;
        const isCompleted = () => completed;
        void resolved.finally(() => { completed = true; }).catch(() => undefined);
        for (let attempt = 0; attempt < 30 && !isCompleted(); attempt++) {
          await delay(30);
          await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        }
        if (!isCompleted()) {
          await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
        }
        return resolved;
      }
      assert.deepStrictEqual(await pickFirst(), { key: 'WORK-1', summary: 'Задача' });
      assert.strictEqual(responses, 1);
      pick([0]);
      await integrations.commands.refreshJira();
      assert.deepStrictEqual(await pickFirst(), { key: 'WORK-1', summary: 'Задача' });
      assert.strictEqual(responses, 2);

      const notifications = vscode.window as Pick<typeof vscode.window, 'showWarningMessage'>;
      const showWarning = notifications.showWarningMessage;
      const warnings: string[] = [];
      notifications.showWarningMessage = (message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      };
      try {
        unavailable = true;
        pick([0]);
        await integrations.commands.refreshJira();
        assert.deepStrictEqual(warnings, ['Jira вернула HTTP 503']);
        assert.strictEqual(responses, 3);
      } finally {
        notifications.showWarningMessage = showWarning;
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
