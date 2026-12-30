import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DocumentSymbolRequest, State } from 'vscode-languageclient/node';
import { BslDiagnosticsBaselineService } from '../../infra/bsl/BslDiagnosticsBaselineService';
import { BslAnalyzerConfigService } from '../../infra/environment/BslAnalyzerConfigService';
import {
  BSL_BASELINE_REFRESH_ATTEMPTS,
  refreshBaselineDiagnostics,
} from '../../lsp/BslBaselineRefresh';
import { LspManager } from '../../lsp/LspManager';
import {
  registerBslBaselineCommands,
  type BslBaselineCommandServices,
} from '../../ui/commands/bsl/BslBaselineCommands';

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

  test('меню BSL Analyzer вызывает реальную настройку baseline во временном проекте', async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-lsp-baseline-config-'));
    const configPath = path.join(projectRoot, 'bsl-analyzer.toml');
    fs.writeFileSync(configPath, '[source]\nroot = "src"\n');
    let logShown = 0;
    const menuOutput = { ...output, show: () => { logShown += 1; } };
    const manager = new LspManager(context, menuOutput);
    const originalPick = vscode.window.showQuickPick;
    const originalWarning = vscode.window.showWarningMessage;
    const originalInformation = vscode.window.showInformationMessage;
    const originalError = vscode.window.showErrorMessage;
    const commandContext = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const errors: string[] = [];
    let choice = 'baseline';
    try {
      const lspManager: BslBaselineCommandServices['lspManager'] = {
        mode: 'bsl-analyzer',
        isAnalyzerRunning: () => true,
        notifyBaselineChanged: () => Promise.resolve(),
        notifyConfigChanged: () => Promise.resolve(),
      };
      const services: BslBaselineCommandServices = {
        bslBaselineService: new BslDiagnosticsBaselineService(projectRoot, output, {
          describeBinary: () => ({ execPath: '', custom: false, installedVersion: undefined }),
        }),
        lspManager,
        bslAnalyzerConfigService: new BslAnalyzerConfigService(projectRoot, output),
        treeProvider: { getEntries: () => [] },
        outputChannel: output,
      };
      registerBslBaselineCommands(commandContext, services);
      vscode.window.showQuickPick = ((items: readonly vscode.QuickPickItem[], options?: vscode.QuickPickOptions) => {
        if (options?.title === 'BSL Language Server') {
          return Promise.resolve(items.find(item => item.label.includes(choice)));
        }
        return Promise.resolve(items[0]);
      }) as unknown as typeof vscode.window.showQuickPick;
      vscode.window.showWarningMessage = (...args: unknown[]) => Promise.resolve(args[2]);
      vscode.window.showInformationMessage = () => Promise.resolve(undefined);
      vscode.window.showErrorMessage = (message: unknown) => {
        errors.push(String(message));
        return Promise.resolve(undefined);
      };

      await (manager as unknown as { showMenu(): Promise<void> }).showMenu();
      assert.deepStrictEqual(errors, []);
      const configured = fs.readFileSync(configPath, 'utf8');
      assert.ok(configured.startsWith('[source]\nroot = "src"\n'));
      assert.ok(configured.includes('[diagnostics.baseline]\npath = "baseline.json"\n'));

      choice = 'лог';
      await (manager as unknown as { showMenu(): Promise<void> }).showMenu();
      assert.strictEqual(logShown, 1);
    } finally {
      vscode.window.showQuickPick = originalPick;
      vscode.window.showWarningMessage = originalWarning;
      vscode.window.showInformationMessage = originalInformation;
      vscode.window.showErrorMessage = originalError;
      for (const disposable of commandContext.subscriptions) {
        disposable.dispose();
      }
      manager.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
