import * as assert from 'assert';
import * as path from 'path';
import {
  MCP_PINNED_PROJECT_STATE_KEY,
  describeMcpProjectBinding,
  resolveMcpPinnedProjectPath,
} from '../../infra/mcp/McpProjectPin';
import {
  McpWindowCoordinator,
  type McpConflictActionResult,
} from '../../ui/mcp/McpWindowCoordinator';
import type { McpOperationGuard, McpStartResult, V8McpServerOptions } from '../../ui/mcp/V8McpServer';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

suite('MCP — закрепление проекта и ограничения топологии', () => {
  test('ключ workspaceState: закрепляется первая папка, сохранённый ключ не меняется', () => {
    assert.strictEqual(MCP_PINNED_PROJECT_STATE_KEY, 'onecdev.mcp.pinnedProject');
    assert.deepStrictEqual(resolveMcpPinnedProjectPath(undefined, []), { persist: false });
    assert.deepStrictEqual(
      resolveMcpPinnedProjectPath(undefined, ['', '/first', '/second']),
      { path: '/first', persist: true }
    );
    assert.deepStrictEqual(
      resolveMcpPinnedProjectPath('  /pinned  ', ['/new-first']),
      { path: '/pinned', persist: false }
    );
  });

  test('описание привязки: отсутствие, соседние папки, вложенный корень', () => {
    const empty = describeMcpProjectBinding(undefined, ['/a']);
    assert.strictEqual(empty.present, false);
    assert.strictEqual(empty.bindingAllowed, false);
    assert.match(empty.reason ?? '', /не определён/);

    const root = path.resolve('/projects/pinned');
    const sibling = path.resolve('/projects/other');
    const missing = describeMcpProjectBinding(root, [sibling]);
    assert.strictEqual(missing.present, false);
    assert.strictEqual(missing.bindingAllowed, false);
    assert.strictEqual(missing.pinnedPath, root);
    assert.match(missing.reason ?? '', /не открыт/);

    const allowed = describeMcpProjectBinding(root, [sibling, root]);
    assert.deepStrictEqual(allowed, {
      pinnedPath: root,
      present: true,
      bindingAllowed: true,
      nestedRoots: [],
    });

    const nested = path.join(root, 'nested-project');
    const blocked = describeMcpProjectBinding(root, [root, sibling, nested]);
    assert.strictEqual(blocked.present, true);
    assert.strictEqual(blocked.bindingAllowed, false);
    assert.deepStrictEqual(blocked.nestedRoots, [nested]);
    assert.match(blocked.reason ?? '', /вложенная папка-проект/);
  });
});

suite('McpWindowCoordinator — сериализация, поколения и конфликты', () => {
  const options: V8McpServerOptions = { host: '127.0.0.1', port: 38481 };

  interface Harness {
    coordinator: McpWindowCoordinator;
    readonly logs: string[];
    readonly calls: string[];
    autoStart: boolean;
    allowed: boolean;
    interactive: boolean;
    reason?: string;
    startResult: (guard: McpOperationGuard) => Promise<McpStartResult>;
    forceResult: (guard: McpOperationGuard) => Promise<McpStartResult>;
    stopImpl: () => Promise<void>;
    conflictAction: (isCurrent: () => boolean) => Promise<McpConflictActionResult>;
    stateChanges: number;
  }

  function createHarness(): Harness {
    const logs: string[] = [];
    const calls: string[] = [];
    const harness = {
      autoStart: true,
      allowed: true,
      interactive: true,
      reason: undefined as string | undefined,
      stateChanges: 0,
      startResult: (): Promise<McpStartResult> => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' }),
      forceResult: (): Promise<McpStartResult> => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' }),
      stopImpl: () => Promise.resolve(),
      conflictAction: (): Promise<McpConflictActionResult> => Promise.resolve(undefined),
      logs,
      calls,
    } as unknown as Harness;
    harness.coordinator = new McpWindowCoordinator({
      getOptions: () => options,
      isAutoStartEnabled: () => harness.autoStart,
      isBindingAllowed: () => harness.allowed,
      bindingUnavailableReason: () => harness.reason,
      startServer: (opts, guard) => {
        calls.push(`start:${String(opts.port)}`);
        return harness.startResult(guard);
      },
      forceRestartServer: (opts, guard) => {
        calls.push(`force:${String(opts.port)}`);
        return harness.forceResult(guard);
      },
      stopServer: () => {
        calls.push('stop');
        return harness.stopImpl();
      },
      askConflictAction: (_result, _opts, isCurrent) => {
        calls.push('ask');
        return harness.conflictAction(isCurrent);
      },
      openSettings: () => {
        calls.push('settings');
      },
      isInteractive: () => harness.interactive,
      log: (line) => logs.push(line),
      onStateChanged: () => {
        harness.stateChanges += 1;
      },
    });
    return harness;
  }

  test('requestStart: отключённый автозапуск, недоступная привязка, блокировка и закрытый координатор', async () => {
    const harness = createHarness();
    harness.autoStart = false;
    await harness.coordinator.requestStart();
    assert.deepStrictEqual(harness.calls, []);
    assert.ok(harness.logs.some((line) => line.includes('Автозапуск отключён')));

    harness.logs.length = 0;
    harness.allowed = false;
    harness.reason = 'нет папки';
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, []);
    assert.ok(harness.logs.some((line) => line.includes('нет папки')));
    assert.ok(harness.stateChanges >= 1);

    harness.logs.length = 0;
    harness.reason = undefined;
    await harness.coordinator.requestStart(true);
    assert.ok(harness.logs.some((line) => line.includes('Привязка к проекту недоступна')));

    harness.allowed = true;
    harness.coordinator.beginTopologyChange(false);
    harness.logs.length = 0;
    await harness.coordinator.requestStart();
    assert.ok(harness.logs.some((line) => line.includes('запуск отложен')));
    await harness.coordinator.endTopologyChange(false);
    await harness.coordinator.deactivate();
    harness.coordinator.beginTopologyChange(false);
    await harness.coordinator.endTopologyChange(false);
    await harness.coordinator.requestStart(true);
    await harness.coordinator.requestStop();
    await harness.coordinator.requestSettingsChange();
  });

  test('requestStart: started/reuse/stale и конфликтные действия диалога', async () => {
    const harness = createHarness();
    await harness.coordinator.requestStart();
    assert.deepStrictEqual(harness.calls, ['start:38481']);

    harness.calls.length = 0;
    harness.startResult = () => Promise.resolve({ kind: 'reuse', endpoint: 'http://127.0.0.1:38481/mcp' });
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481']);

    harness.calls.length = 0;
    harness.startResult = () => Promise.resolve({ kind: 'stale' });
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481']);

    harness.calls.length = 0;
    harness.startResult = () => Promise.resolve({ kind: 'conflict-unknown' });
    harness.conflictAction = () => Promise.resolve('force-restart');
    harness.forceResult = () => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' });
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481', 'ask', 'force:38481']);

    harness.calls.length = 0;
    harness.conflictAction = () => Promise.resolve('change-port');
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481', 'ask', 'settings']);

    harness.calls.length = 0;
    harness.conflictAction = () => Promise.resolve(undefined);
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481', 'ask']);
  });

  test('неинтерактивный конфликт: причина пишется сразу, диалог не открывается', async () => {
    const harness = createHarness();
    harness.interactive = false;
    harness.startResult = () => Promise.resolve({
      kind: 'conflict-foreign',
      occupant: {
        product: 'onecdev-mcp',
        protocol: 1,
        pid: 42,
        projectRoot: '/other/project',
        version: '1',
        endpoint: 'http://127.0.0.1:38481/mcp',
      },
    });
    await harness.coordinator.requestStart(true);

    assert.deepStrictEqual(harness.calls, ['start:38481']);
    assert.ok(harness.logs.some((line) =>
      line.includes('[mcp][warn]')
      && line.includes('/other/project')
      && line.includes('onecdev.mcp.port')));
    assert.ok(harness.stateChanges >= 1, 'смена состояния должна обновить панель ИИ и MCP');
  });

  test('без isInteractive конфликт разрешается диалогом как в интерактивном окне', async () => {
    const logs: string[] = [];
    const calls: string[] = [];
    const coordinator = new McpWindowCoordinator({
      getOptions: () => options,
      isAutoStartEnabled: () => true,
      isBindingAllowed: () => true,
      bindingUnavailableReason: () => undefined,
      startServer: () => Promise.resolve({ kind: 'conflict-unknown' }),
      forceRestartServer: () => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' }),
      stopServer: () => Promise.resolve(),
      askConflictAction: () => {
        calls.push('ask');
        return Promise.resolve(undefined);
      },
      openSettings: () => undefined,
      log: (line) => logs.push(line),
    });
    await coordinator.requestStart(true);
    assert.deepStrictEqual(calls, ['ask']);
    assert.ok(logs.some((line) => line.includes('[mcp][warn]')));
  });

  test('устаревший guard после start и после диалога не запускает forceRestart', async () => {
    const harness = createHarness();
    harness.startResult = (guard) => {
      assert.strictEqual(guard.isCurrent(), true);
      return Promise.resolve({
        kind: 'conflict-foreign',
        occupant: {
          product: 'onecdev-mcp',
          protocol: 1,
          pid: 1,
          projectRoot: '/other',
          version: '1',
          endpoint: 'http://127.0.0.1:1/mcp',
        },
      });
    };
    // Guard замыкается на состояние координатора: имитируем смену топологии
    // во время startServer через beginTopologyChange.
    const originalStart = harness.startResult;
    harness.startResult = (guard) => originalStart(guard).then((result) => {
      harness.coordinator.beginTopologyChange(false);
      return result;
    });
    await harness.coordinator.requestStart(true);
    assert.deepStrictEqual(harness.calls, ['start:38481']);
    assert.strictEqual(harness.calls.includes('force:38481'), false);

    const harness2 = createHarness();
    const dialog = deferred<McpConflictActionResult>();
    harness2.startResult = () => Promise.resolve({ kind: 'conflict-unknown' });
    harness2.conflictAction = () => dialog.promise;
    const startPromise = harness2.coordinator.requestStart(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepStrictEqual(harness2.calls, ['start:38481', 'ask']);
    harness2.coordinator.beginTopologyChange(false);
    dialog.resolve('force-restart');
    await startPromise;
    assert.deepStrictEqual(harness2.calls, ['start:38481', 'ask']);
    assert.strictEqual(harness2.calls.includes('force:38481'), false);
  });

  test('guard становится устаревшим до очереди requestStart', async () => {
    const harness = createHarness();
    const blocker = deferred<undefined>();
    harness.stopImpl = () => blocker.promise;
    const stopPromise = harness.coordinator.requestStop();
    const startPromise = harness.coordinator.requestStart(true);
    harness.coordinator.beginTopologyChange(false);
    blocker.resolve(undefined);
    await stopPromise;
    await startPromise;
    assert.deepStrictEqual(harness.calls, ['stop']);
  });

  test('requestStop инвалидирует поколение и останавливает сервер; ошибки записи логируются', async () => {
    const harness = createHarness();
    const pendingStart = deferred<McpStartResult>();
    harness.startResult = () => pendingStart.promise;
    const starting = harness.coordinator.requestStart(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopping = harness.coordinator.requestStop();
    pendingStart.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' });
    await Promise.all([starting, stopping]);
    assert.deepStrictEqual(harness.calls, ['start:38481', 'stop']);

    harness.calls.length = 0;
    harness.stopImpl = () => Promise.resolve().then(() => {
      const reason: unknown = 'строковая ошибка';
      throw reason;
    });
    await harness.coordinator.requestStop();
    assert.ok(harness.logs.some((line) => line.includes('строковая ошибка')));

    harness.stopImpl = () => Promise.reject(new Error('сбой остановки'));
    await harness.coordinator.requestStop();
    assert.ok(harness.logs.some((line) => line.includes('сбой остановки')));
  });

  test('requestSettingsChange: стоп/старт по настройкам, автозапуск и запрет привязки', async () => {
    const harness = createHarness();
    await harness.coordinator.requestSettingsChange();
    assert.deepStrictEqual(harness.calls, ['stop', 'start:38481']);

    harness.calls.length = 0;
    harness.autoStart = false;
    await harness.coordinator.requestSettingsChange();
    assert.deepStrictEqual(harness.calls, ['stop']);

    harness.calls.length = 0;
    harness.autoStart = true;
    harness.allowed = false;
    harness.reason = 'нельзя';
    await harness.coordinator.requestSettingsChange();
    assert.deepStrictEqual(harness.calls, ['stop']);
    assert.ok(harness.logs.some((line) => line.includes('нельзя')));

    harness.calls.length = 0;
    harness.allowed = false;
    harness.reason = undefined;
    await harness.coordinator.requestSettingsChange();
    assert.deepStrictEqual(harness.calls, ['stop']);
    assert.ok(harness.logs.some((line) => line.includes('Привязка к проекту недоступна')));

    harness.calls.length = 0;
    harness.allowed = true;
    harness.stopImpl = () => {
      harness.coordinator.beginTopologyChange(false);
      return Promise.resolve();
    };
    await harness.coordinator.requestSettingsChange();
    assert.deepStrictEqual(harness.calls, ['stop']);
  });

  test('топология: блокировка входа, остановка, снятие ограничения и автоперезапуск', async () => {
    const harness = createHarness();
    const startGuard = deferred<McpStartResult>();
    harness.startResult = () => startGuard.promise;
    const starting = harness.coordinator.requestStart(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.coordinator.beginTopologyChange(true);
    startGuard.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' });
    await starting;
    await harness.coordinator.endTopologyChange(false);
    assert.ok(harness.calls.includes('stop'));
    assert.strictEqual(harness.calls.includes('start:38481'), true);
    const startsBefore = harness.calls.filter((call) => call === 'start:38481').length;
    assert.strictEqual(startsBefore, 1);

    harness.calls.length = 0;
    harness.allowed = false;
    await harness.coordinator.endTopologyChange(true);
    assert.deepStrictEqual(harness.calls, []);

    harness.calls.length = 0;
    harness.allowed = true;
    harness.coordinator.beginTopologyChange(false);
    await harness.coordinator.endTopologyChange(true);
    assert.deepStrictEqual(harness.calls, ['start:38481']);

    harness.calls.length = 0;
    await harness.coordinator.requestStop();
    harness.calls.length = 0;
    harness.coordinator.beginTopologyChange(false);
    await harness.coordinator.endTopologyChange(true);
    assert.deepStrictEqual(harness.calls, []);

    harness.calls.length = 0;
    harness.coordinator.beginTopologyChange(false);
    const end = harness.coordinator.endTopologyChange(true);
    harness.coordinator.beginTopologyChange(false);
    await end;
    assert.deepStrictEqual(harness.calls, []);

    // Пока шло изменение топологии, поколение устарело: запуск после
    // разрешения не выполняется, хотя привязка снова доступна.
    harness.calls.length = 0;
    await harness.coordinator.requestStart(true);
    harness.calls.length = 0;
    harness.coordinator.beginTopologyChange(false);
    const staleEnd = harness.coordinator.endTopologyChange(true);
    harness.coordinator.beginTopologyChange(false);
    await staleEnd;
    assert.deepStrictEqual(harness.calls, []);
  });

  test('endTopologyChange после закрытия координатора и deactivate идемпотентен', async () => {
    const harness = createHarness();
    const blocker = deferred<undefined>();
    harness.stopImpl = () => blocker.promise;
    harness.allowed = true;
    await harness.coordinator.requestStart(true);
    harness.calls.length = 0;
    harness.coordinator.beginTopologyChange(true);
    const end = harness.coordinator.endTopologyChange(true);
    const deactivating = harness.coordinator.deactivate();
    blocker.resolve(undefined);
    await Promise.all([end, deactivating]);
    await harness.coordinator.deactivate();
    assert.strictEqual(harness.calls.filter((call) => call === 'stop').length >= 1, true);
  });

  test('без onStateChanged уведомления не требуют обработчика', async () => {
    const logs: string[] = [];
    const coordinator = new McpWindowCoordinator({
      getOptions: () => options,
      isAutoStartEnabled: () => true,
      isBindingAllowed: () => true,
      bindingUnavailableReason: () => undefined,
      startServer: () => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' }),
      forceRestartServer: () => Promise.resolve({ kind: 'started', endpoint: 'http://127.0.0.1:38481/mcp' }),
      stopServer: () => Promise.resolve(),
      askConflictAction: () => Promise.resolve(undefined),
      openSettings: () => undefined,
      log: (line) => logs.push(line),
    });
    await coordinator.requestStart(true);
    await coordinator.deactivate();
    assert.deepStrictEqual(logs, []);
  });
});
