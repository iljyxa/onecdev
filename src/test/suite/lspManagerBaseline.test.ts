import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DocumentSymbolRequest, State } from 'vscode-languageclient/node';
import {
  BSL_BASELINE_REFRESH_ATTEMPTS,
  refreshBaselineDiagnostics,
} from '../../lsp/BslBaselineRefresh';
import { LspManager } from '../../lsp/LspManager';

suite('LspManager — обновление диагностик после изменения baseline BSL Analyzer', () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-lsp-manager-'));
  const logs: string[] = [];
  const context = {
    subscriptions: [],
    globalStorageUri: vscode.Uri.file(path.join(storage, 'global-storage')),
  } as unknown as vscode.ExtensionContext;
  const output = {
    appendLine: (line: string) => { logs.push(line); },
  } as unknown as vscode.OutputChannel;
  const documentUri = vscode.Uri.file(path.join(storage, 'src', 'Main.bsl')).toString();

  suiteTeardown(() => {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  setup(() => {
    logs.length = 0;
  });

  test('меню BSL Analyzer вызывает настройку baseline', async () => {
    const calls: string[] = [];
    const menuOutput = { ...output, show: () => { calls.push('log'); } };
    const manager = new LspManager(context, menuOutput);
    const originalPick = vscode.window.showQuickPick;
    const originalExecute = vscode.commands.executeCommand;
    let choice = 'baseline';
    try {
      vscode.window.showQuickPick = ((items: readonly vscode.QuickPickItem[]) =>
        Promise.resolve(items.find(item => item.label.includes(choice)))) as unknown as typeof vscode.window.showQuickPick;
      vscode.commands.executeCommand = ((command: string) => {
        calls.push(command);
        return Promise.resolve(undefined);
      }) as typeof vscode.commands.executeCommand;
      await (manager as unknown as { showMenu(): Promise<void> }).showMenu();
      assert.deepStrictEqual(calls, ['onecdev.bslBaseline.configure']);
      choice = 'лог';
      await (manager as unknown as { showMenu(): Promise<void> }).showMenu();
      assert.deepStrictEqual(calls, ['onecdev.bslBaseline.configure', 'log']);
    } finally {
      vscode.window.showQuickPick = originalPick;
      vscode.commands.executeCommand = originalExecute;
      manager.dispose();
    }
  });

  test('describeAnalyzerBinary и isAnalyzerRunning без запуска сервера', async () => {
    const manager = new LspManager(context, output);
    try {
      const binary = manager.describeAnalyzerBinary();
      assert.ok(binary.execPath.length > 0);
      assert.strictEqual(manager.isAnalyzerRunning(), false);
      await manager.notifyBaselineChanged(documentUri);
      assert.deepStrictEqual(logs, []);
    } finally {
      manager.dispose();
    }
  });

  test('notifyConfigChanged без клиента ничего не делает, с клиентом шлёт didSave конфига и пробуждает documentSymbol', async () => {
    const manager = new LspManager(context, output);
    const requests: { type: unknown; params: unknown }[] = [];
    const notifications: { method: string; params: unknown }[] = [];
    const configPath = path.join(storage, 'bsl-analyzer.toml');
    try {
      await manager.notifyConfigChanged(documentUri, configPath);
      assert.strictEqual(requests.length, 0);
      const client = {
        state: State.Running,
        isRunning: () => true,
        needsStop: () => false,
        sendNotification: (type: unknown, params: unknown) => {
          notifications.push({ method: (type as { method: string }).method, params });
          return Promise.resolve();
        },
        sendRequest: (type: unknown, params: unknown) => {
          requests.push({ type, params });
          return Promise.resolve([]);
        },
      };
      (manager as unknown as { client: unknown }).client = client;
      await manager.notifyConfigChanged(documentUri, configPath);
      assert.deepStrictEqual(notifications, [{
        method: 'textDocument/didSave',
        params: { textDocument: { uri: vscode.Uri.file(configPath).toString() } },
      }]);
      assert.strictEqual(requests.length, BSL_BASELINE_REFRESH_ATTEMPTS);
      assert.deepStrictEqual(requests[0].params, { textDocument: { uri: documentUri } });
      assert.deepStrictEqual(logs, []);
    } finally {
      manager.dispose();
    }
  });

  test('notifyConfigChanged логирует отказ didSave и всё равно пробуждает диагностики', async () => {
    for (const failure of [new Error('канал закрыт'), 'строка-ошибка']) {
      logs.length = 0;
      const manager = new LspManager(context, output);
      let requests = 0;
      const client = {
        state: State.Running,
        isRunning: () => true,
        needsStop: () => false,
        sendNotification: () => new Promise((_resolve, reject) => {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяется ветка не-Error причины
          reject(failure);
        }),
        sendRequest: () => {
          requests++;
          return Promise.resolve([]);
        },
      };
      (manager as unknown as { client: unknown }).client = client;
      try {
        await manager.notifyConfigChanged(documentUri, path.join(storage, 'bsl-analyzer.toml'));
        assert.ok(logs.some((line) => line.includes('Не удалось уведомить bsl-analyzer о сохранении bsl-analyzer.toml')));
        assert.ok(logs.some((line) => line.includes(failure instanceof Error ? failure.message : failure)));
        assert.strictEqual(requests, BSL_BASELINE_REFRESH_ATTEMPTS);
      } finally {
        manager.dispose();
      }
    }
  });

  test('notifyBaselineChanged повторяет documentSymbol с интервалом и не зависит от одного пробуждения', async () => {
    const manager = new LspManager(context, output);
    const requests: { type: unknown; params: unknown }[] = [];
    const client = {
      state: State.Running,
      isRunning: () => true,
      needsStop: () => false,
      sendRequest: (type: unknown, params: unknown) => {
        requests.push({ type, params });
        return Promise.resolve([]);
      },
    };
    (manager as unknown as { client: unknown }).client = client;
    try {
      assert.strictEqual(manager.isAnalyzerRunning(), true);
      await manager.notifyBaselineChanged(documentUri);
      assert.strictEqual(requests.length, BSL_BASELINE_REFRESH_ATTEMPTS);
      for (const request of requests) {
        assert.strictEqual(request.type, DocumentSymbolRequest.type);
        assert.deepStrictEqual(request.params, {
          textDocument: { uri: documentUri },
        });
      }
      assert.deepStrictEqual(logs, []);
    } finally {
      manager.dispose();
    }
  });

  test('notifyBaselineChanged перекрывает окно FLOOR пропущенного первого пробуждения', async () => {
    const manager = new LspManager(context, output);
    let lastCheck = Date.now();
    let refreshed = false;
    let calls = 0;
    const client = {
      state: State.Running,
      isRunning: () => true,
      needsStop: () => false,
      sendRequest: () => {
        calls++;
        const now = Date.now();
        if (now - lastCheck < 250) {
          return Promise.resolve([]);
        }
        lastCheck = now;
        refreshed = true;
        return Promise.resolve([]);
      },
    };
    (manager as unknown as { client: unknown }).client = client;
    try {
      await manager.notifyBaselineChanged(documentUri);
      assert.strictEqual(refreshed, true);
      assert.ok(calls >= 2);
    } finally {
      manager.dispose();
    }
  });

  test('notifyBaselineChanged прекращает повторы, если клиент остановлен между попытками', async () => {
    const manager = new LspManager(context, output);
    const requests: unknown[] = [];
    let running = true;
    const client = {
      state: State.Running,
      isRunning: () => running,
      needsStop: () => false,
      sendRequest: (type: unknown, params: unknown) => {
        requests.push({ type, params });
        return Promise.resolve([]);
      },
    };
    (manager as unknown as { client: unknown }).client = client;
    try {
      const pending = manager.notifyBaselineChanged(documentUri);
      await new Promise((resolve) => setTimeout(resolve, 50));
      running = false;
      await pending;
      assert.strictEqual(requests.length, 1);
    } finally {
      manager.dispose();
    }
  });

  test('notifyBaselineChanged логирует отказ запросов обновления', async () => {
    for (const failure of [new Error('канал закрыт'), 'строка-ошибка']) {
      logs.length = 0;
      const manager = new LspManager(context, output);
      const client = {
        state: State.Running,
        isRunning: () => true,
        needsStop: () => false,
        sendRequest: () => new Promise((_resolve, reject) => {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяется ветка не-Error причины
          reject(failure);
        }),
      };
      (manager as unknown as { client: unknown }).client = client;
      try {
        await manager.notifyBaselineChanged(documentUri);
        const warning = logs.find((line) =>
          line.includes('Не удалось запросить обновление диагностик bsl-analyzer после изменения baseline')
        );
        assert.ok(warning);
        assert.ok(warning.includes(failure instanceof Error ? failure.message : failure));
      } finally {
        manager.dispose();
      }
    }
  });
});

suite('refreshBaselineDiagnostics — протокол обновления baseline', () => {
  test('делает несколько попыток с интервалом и переживает разовый сбой', async () => {
    const sent: string[] = [];
    const sleeps: number[] = [];
    let calls = 0;
    await refreshBaselineDiagnostics(
      {
        sendDocumentSymbol: (uri) => {
          sent.push(uri);
          calls++;
          return calls === 1 ? Promise.reject(new Error('разовый сбой')) : Promise.resolve();
        },
      },
      'file:///Main.bsl',
      {
        attempts: 3,
        intervalMs: 250,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }
    );
    assert.deepStrictEqual(sent, ['file:///Main.bsl', 'file:///Main.bsl', 'file:///Main.bsl']);
    assert.deepStrictEqual(sleeps, [250, 250]);
  });

  test('останавливается при отмене и пробрасывает последнюю ошибку, если не было успеха', async () => {
    let cancelled = false;
    const sent: string[] = [];
    await refreshBaselineDiagnostics(
      {
        sendDocumentSymbol: () => {
          sent.push('sent');
          return Promise.resolve();
        },
      },
      'file:///Main.bsl',
      {
        attempts: 3,
        sleep: () => {
          cancelled = true;
          return Promise.resolve();
        },
        isCancelled: () => cancelled,
      }
    );
    assert.deepStrictEqual(sent, ['sent']);

    await assert.rejects(
      refreshBaselineDiagnostics(
        {
          sendDocumentSymbol: () => Promise.reject(new Error('последняя ошибка')),
        },
        'file:///Main.bsl',
        {
          attempts: 2,
          sleep: () => Promise.resolve(),
        }
      ),
      /последняя ошибка/
    );
  });
});
