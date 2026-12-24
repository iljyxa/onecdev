import * as assert from 'assert';
import * as vscode from 'vscode';
import type { CommandServices } from '../../ui/commands/_shared';
import { runWithStandaloneServerStopped } from '../../ui/commands/ext/configurationOperation';

suite('configurationOperation — runWithStandaloneServerStopped', () => {
  type WindowRef = Pick<typeof vscode.window, 'showWarningMessage' | 'showErrorMessage'>;
  let windowRef: WindowRef;
  let originalWarning: WindowRef['showWarningMessage'];
  let originalError: WindowRef['showErrorMessage'];
  let warnings: string[];
  let errors: string[];

  suiteSetup(() => {
    windowRef = vscode.window;
    originalWarning = windowRef.showWarningMessage;
    originalError = windowRef.showErrorMessage;
  });

  suiteTeardown(() => {
    windowRef.showWarningMessage = originalWarning;
    windowRef.showErrorMessage = originalError;
  });

  setup(() => {
    warnings = [];
    errors = [];
    windowRef.showWarningMessage = (message: string) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    };
    windowRef.showErrorMessage = (message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    };
  });

  function makeServices(startResult: () => Promise<{ state: string; message?: string; pid?: number; url?: string }>): {
    services: CommandServices;
    lines: string[];
    reportEvents: unknown[];
  } {
    const lines: string[] = [];
    const reportEvents: unknown[] = [];
    const services = {
      outputChannel: { appendLine: (line: string) => { lines.push(line); } } as unknown as vscode.OutputChannel,
      standaloneServerService: {
        refreshHealth: () => Promise.resolve({ configured: true, state: 'running', pid: 42 }),
        stop: () => Promise.resolve(),
        start: startResult,
      },
      refreshActionsView: () => undefined,
    } as unknown as CommandServices;
    return { services, lines, reportEvents };
  }

  test('без onNotice предупреждение показывается через showWarningMessage', async () => {
    const { services, lines, reportEvents } = makeServices(() => Promise.resolve({
      state: 'stopped',
      message: 'Сервер остановлен',
    }));
    const outcome = await runWithStandaloneServerStopped(
      services,
      'Импорт конфигураций',
      () => Promise.resolve(true),
      (event) => { reportEvents.push(event); }
    );
    assert.strictEqual(outcome.ok, true);
    assert.strictEqual(outcome.warnings.length, 1);
    assert.match(outcome.warnings[0], /не перешёл в состояние "запущен": Сервер остановлен/);
    assert.deepStrictEqual(outcome.errors, []);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /не перешёл в состояние "запущен": Сервер остановлен/);
    assert.deepStrictEqual(errors, []);
    assert.ok(lines.some((line) => line.includes('state=stopped')));
    assert.strictEqual(reportEvents.length, 2);
  });

  test('без onNotice ошибка запуска показывается через showErrorMessage', async () => {
    const { services, lines } = makeServices(() => Promise.reject(new Error('Сбой запуска')));
    const outcome = await runWithStandaloneServerStopped(
      services,
      'Импорт конфигураций',
      () => Promise.resolve(true),
      () => undefined
    );
    assert.strictEqual(outcome.ok, true);
    assert.deepStrictEqual(outcome.warnings, []);
    assert.strictEqual(outcome.errors.length, 1);
    assert.match(outcome.errors[0], /автономный сервер не запустился\.\nСбой запуска/);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /автономный сервер не запустился\.\nСбой запуска/);
    assert.deepStrictEqual(warnings, []);
    assert.ok(lines.some((line) => line.includes('[standalone][error] Не удалось запустить сервер')));
  });

  test('decision-required (ok=false, restartServer=true) перезапускает остановленный сервер', async () => {
    let startCalls = 0;
    const { services, lines, reportEvents } = makeServices(() => {
      startCalls += 1;
      return Promise.resolve({ state: 'running', pid: 43 });
    });
    const outcome = await runWithStandaloneServerStopped(
      services,
      'Импорт конфигураций',
      () => Promise.resolve({ ok: false, restartServer: true }),
      (event) => { reportEvents.push(event); }
    );
    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(startCalls, 1);
    assert.strictEqual(reportEvents.length, 2);
    assert.deepStrictEqual(outcome.warnings, []);
    assert.ok(lines.some((line) => line.includes('требуется решение')));
    assert.ok(lines.some((line) => line.includes('ожидает решения, запускаю автономный сервер')));
  });

  test('неуспешная операция без decision-required не перезапускает сервер', async () => {
    let startCalls = 0;
    const { services, lines } = makeServices(() => {
      startCalls += 1;
      return Promise.resolve({ state: 'running' });
    });
    const outcome = await runWithStandaloneServerStopped(
      services,
      'Импорт конфигураций',
      () => Promise.resolve(false),
      () => undefined
    );
    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(startCalls, 0);
    assert.ok(lines.some((line) => line.includes('завершилась неуспешно, автономный сервер не запускается')));
  });

  test('сервер не настроен: объектный результат операции разворачивается в ok без stop/start', async () => {
    const lines: string[] = [];
    let stopCalls = 0;
    const services = {
      outputChannel: { appendLine: (line: string) => { lines.push(line); } } as unknown as vscode.OutputChannel,
      standaloneServerService: {
        refreshHealth: () => Promise.resolve({ configured: false, state: 'stopped' }),
        stop: () => { stopCalls += 1; return Promise.resolve(); },
        start: () => Promise.reject(new Error('не должен вызываться')),
      },
      refreshActionsView: () => undefined,
    } as unknown as CommandServices;
    const outcome = await runWithStandaloneServerStopped(
      services,
      'Импорт конфигураций',
      () => Promise.resolve({ ok: false, restartServer: true }),
      () => undefined
    );
    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(stopCalls, 0);
    assert.ok(lines.some((line) => line.includes('restart=no')));
  });
});
