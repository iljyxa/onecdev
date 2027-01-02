import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { PlatformCheckError, type PlatformCheckRunOptions, type PlatformCheckRunResult } from '../../infra/platform';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import type { CommandServices, NodeArg } from '../../ui/commands/_shared';
import {
  executePlatformCheck,
  registerPlatformCheckCommands,
  type PlatformCheckCommandDeps,
} from '../../ui/commands/configuration/PlatformCheckCommands';
import type { PlatformDiagnosticsPublisher } from '../../ui/diagnostics/PlatformDiagnosticsPublisher';
import {
  CONFIGURATION_OPERATION_BUSY_MESSAGE,
} from '../../ui/commands/ext/configurationOperationBusy';

type WindowMethod = 'showInformationMessage' | 'showWarningMessage' | 'showErrorMessage' | 'showQuickPick' | 'withProgress';

function stubWindow(overrides: Partial<Record<WindowMethod, (...args: never[]) => unknown>>): () => void {
  const target = vscode.window as unknown as Record<WindowMethod, unknown>;
  const originals = new Map<WindowMethod, unknown>();
  for (const [key, value] of Object.entries(overrides) as [WindowMethod, ((...args: never[]) => unknown)][]) {
    originals.set(key, target[key]);
    target[key] = value;
  }
  return () => {
    for (const [key, value] of originals) {
      target[key] = value;
    }
  };
}

interface PublisherSpy {
  readonly publisher: PlatformDiagnosticsPublisher;
  readonly clears: number[];
  readonly published: { root: string; diagnostics: PlatformCheckRunResult['diagnostics'] }[];
}

function createPublisherSpy(): PublisherSpy {
  const clears: number[] = [];
  const published: { root: string; diagnostics: PlatformCheckRunResult['diagnostics'] }[] = [];
  const publisher = {
    clear: () => {
      clears.push(1);
    },
    publish: (root: string, diagnostics: PlatformCheckRunResult['diagnostics']) => {
      published.push({ root, diagnostics });
    },
    dispose: () => undefined,
  } as unknown as PlatformDiagnosticsPublisher;
  return { publisher, clears, published };
}

interface ServicesFixture {
  readonly services: CommandServices;
  readonly logs: string[];
  readonly shown: boolean[];
}

function createServices(
  root: string,
  options: {
    readonly guard?: ConfigurationOperationGuard;
    readonly platformPath?: string;
    readonly v8Version?: string;
    readonly throwSettings?: { readonly value: unknown };
    readonly publisher?: PlatformDiagnosticsPublisher;
  } = {}
): ServicesFixture {
  const logs: string[] = [];
  const shown: boolean[] = [];
  const settings = {
    ibConnection: '',
    dbUser: '',
    dbPasswordSet: false,
    platformPath: options.platformPath ?? '',
    v8Version: options.v8Version ?? '',
  };
  const services = {
    workspaceFolder: { uri: vscode.Uri.file(root), name: 'platform-check', index: 0 },
    outputChannel: {
      appendLine: (line: string) => {
        logs.push(line);
      },
      show: (preserve?: boolean) => {
        shown.push(preserve === true);
      },
    },
    configurationOperationGuard: options.guard ?? new ConfigurationOperationGuard(),
    projectEnvironmentService: {
      getLaunchSettings: () => {
        if (options.throwSettings) {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяем ветку не-Error значения
          return Promise.reject(options.throwSettings.value);
        }
        return Promise.resolve(settings);
      },
    },
    platformDiagnosticsPublisher: options.publisher ?? createPublisherSpy().publisher,
  } as unknown as CommandServices;
  return { services, logs, shown };
}

function writeConfig(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const xmlPath = path.join(dir, 'Configuration.xml');
  fs.writeFileSync(xmlPath, '<Configuration/>', 'utf-8');
  return xmlPath;
}

function cleanResult(configRoot: string, mode: 'syntax' | 'configuration' = 'configuration'): PlatformCheckRunResult {
  return { mode, target: 'cf', configRoot, diagnostics: [], clean: true, checkLog: 'Ошибок не обнаружено' };
}

suite('PlatformCheckCommands — команды проверки платформой 1С', () => {
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-commands-'));
  });

  teardown(() => {
    removePathWithRetries(root);
  });

  test('регистрация команд: внешний publisher и publisher из сервисов Container', () => {
    const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
    const spy = createPublisherSpy();
    const first = createServices(root, { publisher: spy.publisher });
    registerPlatformCheckCommands(context, first.services, { publisher: spy.publisher });
    assert.strictEqual(context.subscriptions.length, 2, 'publisher не добавляется в subscriptions команды');
    for (const item of context.subscriptions) {
      item.dispose();
    }

    const contextWithServicePublisher = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
    const second = createServices(root, { publisher: spy.publisher });
    registerPlatformCheckCommands(contextWithServicePublisher, second.services);
    assert.strictEqual(contextWithServicePublisher.subscriptions.length, 2);
    for (const item of contextWithServicePublisher.subscriptions) {
      item.dispose();
    }
  });

  test('зарегистрированные команды исполняют проверку через общий обработчик', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const fixture = createServices(root);
    const restoreWindow = stubWindow({
      showInformationMessage: (() => Promise.resolve(undefined)),
      showWarningMessage: (() => Promise.resolve(undefined)),
      withProgress: ((_options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    const context = { subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
    const seenModes: string[] = [];
    try {
      registerPlatformCheckCommands(context, fixture.services, {
        publisher: spy.publisher,
        runCheck: (options) => {
          seenModes.push(options.mode);
          return Promise.resolve(cleanResult(configRoot, options.mode));
        },
      });
      await vscode.commands.executeCommand(
        'onecdev.platformCheck.syntax',
        { nodeKind: 'configuration', xmlPath }
      );
      await vscode.commands.executeCommand(
        'onecdev.platformCheck.configuration',
        { nodeKind: 'configuration', xmlPath }
      );
      assert.deepStrictEqual(seenModes, ['syntax', 'configuration']);
      assert.strictEqual(spy.published.length, 2);
      assert.strictEqual(spy.clears.length, 2);
    } finally {
      for (const item of context.subscriptions) {
        item.dispose();
      }
      restoreWindow();
    }
  });

  test('успешная проверка основной конфигурации из узла: прогресс, отчёт, очистка и публикация', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const fixture = createServices(root, { platformPath: 'C:/custom/1cv8' });
    const infos: string[] = [];
    const warnings: string[] = [];
    const progressReports: unknown[] = [];
    const progressTokens: unknown[] = [];
    const progressOptions: unknown[] = [];
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };
    const restore = stubWindow({
      showInformationMessage: ((message: string) => {
        infos.push(message);
        return Promise.resolve(undefined);
      }),
      showWarningMessage: ((message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      }),
      withProgress: ((options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) => {
        progressOptions.push(options);
        progressTokens.push(token);
        return Promise.resolve(task({ report: (value: unknown) => progressReports.push(value) }, token));
      }),
    });
    try {
      const seen: PlatformCheckRunOptions[] = [];
      const deps: PlatformCheckCommandDeps = {
        publisher: spy.publisher,
        runCheck: (options) => {
          seen.push(options);
          options.onStage?.({ stage: 'check', message: 'Проверка конфигурации...' });
          options.log?.('[test-log]');
          return Promise.resolve(cleanResult(configRoot));
        },
      };
      const outcome = await executePlatformCheck(
        fixture.services,
        'configuration',
        { nodeKind: 'configuration', xmlPath },
        deps,
        spy.publisher
      );

      assert.deepStrictEqual(outcome, { status: 'done', errors: 0, warnings: 0 });
      assert.strictEqual(fixture.services.configurationOperationGuard.isBusy, false);
      assert.deepStrictEqual(spy.clears, [1]);
      assert.strictEqual(spy.published.length, 1);
      assert.strictEqual(spy.published[0].root, configRoot);
      assert.deepStrictEqual(spy.published[0].diagnostics, []);

      assert.strictEqual(seen.length, 1);
      const options = seen[0];
      assert.strictEqual(options.v8Path, 'C:/custom/1cv8');
      assert.strictEqual(options.projectRoot, fixture.services.workspaceFolder.uri.fsPath);
      assert.strictEqual(options.configDir, configRoot);
      assert.strictEqual(options.target, 'cf');
      assert.strictEqual(options.mode, 'configuration');
      assert.strictEqual(options.cancellationToken, token);
      assert.strictEqual(options.extensionName, undefined);

      assert.deepStrictEqual(progressOptions, [{
        location: vscode.ProgressLocation.Notification,
        title: '1С: Проверка конфигурации',
        cancellable: true,
      }]);
      assert.deepStrictEqual(progressReports, [
        { message: 'подготовка временной базы...' },
        { message: 'Проверка конфигурации...' },
      ]);
      assert.ok(infos.includes('1С: Проверка конфигурации: ошибок не обнаружено.'));
      assert.deepStrictEqual(warnings, []);
      assert.ok(fixture.logs.includes('[test-log]'));
      assert.ok(fixture.logs.some((line) => line.includes('основной конфигурации, ошибок 0, предупреждений 0')));
      assert.ok(fixture.logs.includes('[platform-check] Ошибок не обнаружено.'));
    } finally {
      restore();
    }
  });

  test('расширение: диагностики в журнал и публикацию, предупреждения без координат', async () => {
    writeConfig(path.join(root, 'src', 'cf'));
    const extensionRoot = path.join(root, 'src', 'cfe', 'EVOLC');
    const xmlPath = writeConfig(extensionRoot);
    const spy = createPublisherSpy();
    const fixture = createServices(root, { v8Version: '8.3.27.2342' });
    const infos: string[] = [];
    const warnings: string[] = [];
    const restore = stubWindow({
      showInformationMessage: ((message: string) => {
        infos.push(message);
        return Promise.resolve(undefined);
      }),
      showWarningMessage: ((message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      }),
      withProgress: ((_options: unknown, task: (progress: { report: () => void }, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    try {
      const diagnostics: PlatformCheckRunResult['diagnostics'] = [
        {
          objectPath: 'Справочник.X.МодульОбъекта',
          extensionName: 'EVOLC',
          relativePath: path.join('Catalogs', 'X', 'Ext', 'ObjectModule.bsl'),
          line: 14,
          column: 2,
          severity: 'error',
          message: 'Ожидается выражение',
        },
        {
          objectPath: 'Справочник.Y.МодульОбъекта',
          line: 5,
          severity: 'warning',
          message: 'Предупреждение со строкой',
        },
        {
          objectPath: 'Справочник.Z.МодульОбъекта',
          severity: 'warning',
          message: 'Предупреждение без координат',
        },
      ];
      const deps: PlatformCheckCommandDeps = {
        publisher: spy.publisher,
        runCheck: (options) => {
          assert.strictEqual(options.target, 'cfe');
          assert.strictEqual(options.extensionName, 'EVOLC');
          assert.strictEqual(options.configDir, extensionRoot);
          assert.ok(options.v8Path.includes('8.3.27.2342'));
          return Promise.resolve({
            mode: 'syntax',
            target: 'cfe',
            extensionName: 'EVOLC',
            configRoot: extensionRoot,
            diagnostics,
            clean: false,
            checkLog: '',
          });
        },
      };
      const outcome = await executePlatformCheck(
        fixture.services,
        'syntax',
        { nodeKind: 'extension', xmlPath },
        deps,
        spy.publisher
      );

      assert.deepStrictEqual(outcome, { status: 'diagnostics', errors: 1, warnings: 2 });
      assert.strictEqual(spy.published.length, 1);
      assert.strictEqual(spy.published[0].diagnostics.length, 3);
      assert.ok(fixture.logs.some((line) => line.includes('расширения "EVOLC", ошибок 1, предупреждений 2')));
      assert.ok(fixture.logs.some((line) => line.includes('ObjectModule.bsl:14:2: Ожидается выражение')));
      assert.ok(fixture.logs.some((line) => line.includes('Справочник.Y.МодульОбъекта:5: Предупреждение со строкой')));
      assert.ok(fixture.logs.some((line) => line.includes('Справочник.Z.МодульОбъекта: Предупреждение без координат')));
      assert.ok(warnings.some((message) => message.includes('ошибок 1, предупреждений 2')));
      assert.deepStrictEqual(infos, []);
    } finally {
      restore();
    }
  });

  test('только предупреждения: статус done, предупреждающее уведомление', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const fixture = createServices(root);
    const warnings: string[] = [];
    const restore = stubWindow({
      showWarningMessage: ((message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      }),
      withProgress: ((_options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    try {
      const outcome = await executePlatformCheck(
        fixture.services,
        'configuration',
        { nodeKind: 'configuration', xmlPath },
        {
          runCheck: () => Promise.resolve({
            ...cleanResult(configRoot),
            clean: false,
            diagnostics: [{ objectPath: 'X', severity: 'warning', message: 'Предупреждение' }],
          }),
        },
        spy.publisher
      );
      assert.deepStrictEqual(outcome, { status: 'done', errors: 0, warnings: 1 });
      assert.ok(warnings.length === 1 && warnings[0].includes('ошибок 0, предупреждений 1'));
    } finally {
      restore();
    }
  });

  test('выбор цели без узла: нет целей, одна цель, несколько целей (выбор и отмена)', async () => {
    const spy = createPublisherSpy();
    const warnings: string[] = [];
    const pickedValues: unknown[] = [];
    let quickPickResult: ((items: readonly { label: string; target: unknown }[]) => unknown) | undefined;
    const restore = stubWindow({
      showWarningMessage: ((message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      }),
      showQuickPick: ((items: readonly { label: string; target: unknown }[]) => {
        pickedValues.push(items);
        return Promise.resolve(quickPickResult?.(items));
      }),
      withProgress: ((_options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    try {
      // Нет исходников — предупреждение и отмена без запуска.
      const emptyFixture = createServices(root);
      let runCalls = 0;
      const emptyOutcome = await executePlatformCheck(
        emptyFixture.services,
        'syntax',
        undefined,
        { runCheck: () => { runCalls += 1; return Promise.resolve(cleanResult(root)); } },
        spy.publisher
      );
      assert.deepStrictEqual(emptyOutcome, { status: 'canceled' });
      assert.strictEqual(runCalls, 0);
      assert.ok(warnings.some((message) => message.includes('не найдены исходники')));
      assert.strictEqual(spy.clears.length, 0);

      // Одна цель — выбор без QuickPick.
      writeConfig(path.join(root, 'src', 'cf'));
      const singleFixture = createServices(root);
      const singleOutcome = await executePlatformCheck(
        singleFixture.services,
        'syntax',
        undefined,
        {
          runCheck: (options) => {
            assert.strictEqual(options.target, 'cf');
            assert.strictEqual(options.mode, 'syntax');
            return Promise.resolve(cleanResult(path.join(root, 'src', 'cf'), 'syntax'));
          },
        },
        spy.publisher
      );
      assert.strictEqual(singleOutcome.status, 'done');
      assert.strictEqual(pickedValues.length, 0);

      // Несколько целей — QuickPick: отмена, затем выбор расширения.
      const extensionRoot = path.join(root, 'src', 'cfe', 'EVOLC');
      writeConfig(extensionRoot);
      const multiFixture = createServices(root);
      quickPickResult = () => undefined;
      const canceledOutcome = await executePlatformCheck(
        multiFixture.services,
        'configuration',
        undefined,
        { runCheck: () => Promise.resolve(cleanResult(root)) },
        spy.publisher
      );
      assert.deepStrictEqual(canceledOutcome, { status: 'canceled' });
      assert.strictEqual(pickedValues.length, 1);

      quickPickResult = (items) => items.find((item) => item.label === 'Расширение EVOLC');
      let selectedTarget: unknown;
      const pickedOutcome = await executePlatformCheck(
        multiFixture.services,
        'configuration',
        undefined,
        {
          runCheck: (options) => {
            selectedTarget = [options.target, options.extensionName, options.configDir];
            return Promise.resolve({
              mode: 'configuration',
              target: 'cfe',
              extensionName: 'EVOLC',
              configRoot: extensionRoot,
              diagnostics: [],
              clean: true,
              checkLog: '',
            });
          },
        },
        spy.publisher
      );
      assert.strictEqual(pickedOutcome.status, 'done');
      const workspacePath = vscode.Uri.file(root).fsPath;
      assert.deepStrictEqual(selectedTarget, ['cfe', 'EVOLC', path.join(workspacePath, 'src', 'cfe', 'EVOLC')]);
      assert.strictEqual(pickedValues.length, 2);
    } finally {
      restore();
    }
  });

  test('ConfigurationOperationGuard: занят до старта и занят после выбора цели', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const infos: string[] = [];
    const restore = stubWindow({
      showInformationMessage: ((message: string) => {
        infos.push(message);
        return Promise.resolve(undefined);
      }),
    });
    try {
      const guard = new ConfigurationOperationGuard();
      const lease = guard.tryAcquire('Другая операция');
      assert.ok(lease);
      const fixture = createServices(root, { guard });
      let pickCalls = 0;
      const busyOutcome = await executePlatformCheck(
        fixture.services,
        'configuration',
        { nodeKind: 'configuration', xmlPath },
        {
          publisher: spy.publisher,
          pickTarget: () => {
            pickCalls += 1;
            return Promise.resolve(undefined);
          },
          runCheck: () => Promise.resolve(cleanResult(configRoot)),
        },
        spy.publisher
      );
      assert.deepStrictEqual(busyOutcome, { status: 'busy' });
      assert.strictEqual(pickCalls, 0);
      assert.ok(infos.includes(CONFIGURATION_OPERATION_BUSY_MESSAGE));
      lease.release();
      assert.strictEqual(spy.clears.length, 0);

      // Guard захватывается между выбором цели и стартом проверки.
      let raceLease: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
      const raceOutcome = await executePlatformCheck(
        fixture.services,
        'configuration',
        undefined,
        {
          pickTarget: () => {
            raceLease = guard.tryAcquire('Параллельная операция');
            return Promise.resolve({ kind: 'cf', label: 'Основная конфигурация', configRoot });
          },
          runCheck: () => Promise.resolve(cleanResult(configRoot)),
        },
        spy.publisher
      );
      assert.deepStrictEqual(raceOutcome, { status: 'busy' });
      assert.ok(raceLease);
      raceLease.release();
      assert.strictEqual(guard.isBusy, false);
      assert.strictEqual(spy.clears.length, 0);
    } finally {
      restore();
    }
  });

  test('сбои и отмена: отмена, ошибка с открытием журнала, строка-ошибка, пустой результат', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const fixture = createServices(root);
    const infos: string[] = [];
    const errors: string[][] = [];
    let errorAction: string | undefined = 'Открыть журнал';
    const restore = stubWindow({
      showInformationMessage: ((message: string) => {
        infos.push(message);
        return Promise.resolve(undefined);
      }),
      showErrorMessage: ((...args: string[]) => {
        errors.push(args);
        return Promise.resolve(errorAction);
      }),
      withProgress: ((_options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    try {
      const node = { nodeKind: 'configuration', xmlPath } as NodeArg;
      const canceled = await executePlatformCheck(
        fixture.services,
        'syntax',
        node,
        {
          runCheck: () => Promise.reject(new PlatformCheckError('canceled', 'Проверка отменена пользователем.')),
        },
        spy.publisher
      );
      assert.deepStrictEqual(canceled, {
        status: 'canceled',
        message: 'Проверка отменена пользователем.',
      });
      assert.ok(infos.some((message) => message === '1С: Синтаксический контроль: Проверка отменена пользователем.'));
      assert.strictEqual(fixture.services.configurationOperationGuard.isBusy, false);
      assert.strictEqual(spy.published.length, 0);

      const failed = await executePlatformCheck(
        fixture.services,
        'configuration',
        node,
        {
          runCheck: () => Promise.reject(new PlatformCheckError('license', 'Ошибка лицензии платформы 1С.')),
        },
        spy.publisher
      );
      assert.deepStrictEqual(failed, { status: 'failed', message: 'Ошибка лицензии платформы 1С.' });
      assert.strictEqual(errors.length, 1);
      assert.deepStrictEqual(errors[0], [
        '1С: Проверка конфигурации: Ошибка лицензии платформы 1С.',
        'Открыть журнал',
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(fixture.shown, [true]);
      assert.ok(fixture.logs.some((line) => line.includes('[platform-check][error] Ошибка лицензии платформы 1С.')));

      errorAction = undefined;
      const stringFailure = await executePlatformCheck(
        fixture.services,
        'configuration',
        node,
        {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяем ветку не-Error значения
          runCheck: () => Promise.reject('строковый сбой'),
        },
        spy.publisher
      );
      assert.deepStrictEqual(stringFailure, { status: 'failed', message: 'строковый сбой' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(fixture.shown, [true], 'без действия журнал не открывается');

      const empty = await executePlatformCheck(
        fixture.services,
        'configuration',
        node,
        { runCheck: () => Promise.resolve(undefined as unknown as PlatformCheckRunResult) },
        spy.publisher
      );
      assert.deepStrictEqual(empty, { status: 'failed', message: 'Проверка не вернула результат.' });
    } finally {
      restore();
    }
  });

  test('сбой чтения env.json и путь по умолчанию к runPlatformCheck', async () => {
    const configRoot = path.join(root, 'src', 'cf');
    const xmlPath = writeConfig(configRoot);
    const spy = createPublisherSpy();
    const seenV8Paths: string[] = [];
    const restore = stubWindow({
      showErrorMessage: (() => Promise.resolve(undefined)),
      withProgress: ((_options: unknown, task: (progress: unknown, cancellationToken: unknown) => unknown) =>
        Promise.resolve(task({ report: () => undefined }, { isCancellationRequested: false }))),
    });
    try {
      for (const thrown of [new Error('env недоступен'), 'строковый env сбой']) {
        const fixture = createServices(root, { throwSettings: { value: thrown } });
        const outcome = await executePlatformCheck(
          fixture.services,
          'configuration',
          { nodeKind: 'configuration', xmlPath },
          {
            runCheck: (options) => {
              seenV8Paths.push(options.v8Path);
              return Promise.resolve(cleanResult(configRoot));
            },
          },
          spy.publisher
        );
        assert.strictEqual(outcome.status, 'done');
        const expected = thrown instanceof Error ? thrown.message : thrown;
        assert.ok(fixture.logs.some((line) => line.includes(`Не удалось прочитать настройки окружения: ${expected}`)));
      }
      assert.deepStrictEqual(seenV8Paths, ['', '']);

      // Без подмены runCheck вызывается настоящий runner; несуществующая платформа даёт явную ошибку.
      const fixture = createServices(root, { platformPath: path.join(root, 'missing-1cv8.exe') });
      const failed = await executePlatformCheck(
        fixture.services,
        'configuration',
        { nodeKind: 'configuration', xmlPath },
        {},
        spy.publisher
      );
      assert.strictEqual(failed.status, 'failed');
      assert.match(failed.message ?? '', /Не удалось запустить проверку платформой 1С/);
    } finally {
      restore();
    }
  });
});
