import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { DebugSessionState } from '../../infra/debug/DebugSessionState';
import { DebugHandoffRegistry } from '../../infra/debug/DebugHandoffRegistry';
import { resolveDebugSources, type DebugSources } from '../../infra/debug/DebugSources';
import type { ChangedConfiguration } from '../../infra/fs/ConfigurationChangeDetector';
import { DebugBreakpoints, type DebugBreakpointProxy } from '../../ui/debug/DebugBreakpoints';
import {
  DebugHandoffCoordinator,
  type ManualDebugSession,
} from '../../ui/debug/DebugHandoffCoordinator';
import type { DebugProtocolObservation } from '../../ui/debug/DebugSessionController';
import { McpDebugService } from '../../ui/mcp/McpDebugService';
import type { DebugSourceLocation } from '../../ui/mcp/McpDebugSources';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { UiInteractionGuard } from './support/uiInteractionGuard';

interface Snapshot {
  debugId: string;
  state: string;
  revision: number;
  access: string;
  origin?: string;
  threads: { threadId: number; stopId?: string; reason?: string }[];
  breakpoints: { requestedLine: number }[];
}

interface BreakpointsPacket {
  seq: number;
  arguments: { breakpoints: { line: number; condition?: string }[] };
}

interface ManualFixture {
  manual: ManualDebugSession;
  points: DebugBreakpoints;
  proxy: DebugBreakpointProxy;
  sent: BreakpointsPacket[];
  calls: { command: string; args?: Record<string, unknown> }[];
  control: { failResponse: boolean; paused: boolean; pending: (() => void)[] };
}

const configuration = 'Configuration';
const canonical = 'ОбщиеМодули.Проверка';

function errorCode(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

suite('McpDebugService: передача ручного сеанса и изоляция подключений', () => {
  let root: string;
  let cf: string;
  let file: string;
  let tree: MetadataTreeProvider;
  let sources: DebugSources;
  let events: vscode.EventEmitter<DebugProtocolObservation>;
  let terminated: vscode.EventEmitter<vscode.DebugSession>;
  let manuals: Map<string, ManualDebugSession>;
  let manualCleanups: (() => void)[];
  let coordinator: DebugHandoffCoordinator;
  let registry: DebugHandoffRegistry;
  let serviceA: McpDebugService;
  let serviceB: McpDebugService;
  let logsA: string[];
  let logsB: string[];
  let storage: ProjectSecretStorage;
  let guard: UiInteractionGuard;
  let trusted: boolean;
  let accessAllowed: boolean;
  let sourceChanged: boolean;
  let starts: number;
  let stops: number;
  let manualSeq: number;

  function fireProtocol(fixture: ManualFixture, direction: 'request' | 'response', message: unknown): void {
    fixture.manual.state.observe(direction, message);
    if (direction === 'response') {
      fixture.manual.state.markRunning();
    }
    events.fire({ session: fixture.manual.session, direction, message });
  }

  async function createManual(id: string, stopped = false): Promise<ManualFixture> {
    const control: ManualFixture['control'] = { failResponse: false, paused: false, pending: [] };
    const sent: BreakpointsPacket[] = [];
    const calls: ManualFixture['calls'] = [];
    const state = new DebugSessionState(id);
    const points = new DebugBreakpoints(() => state.touch());
    const fixture = { control, sent, calls } as ManualFixture;
    const session = {
      id,
      customRequest: async (command: string, args?: Record<string, unknown>) => {
        await Promise.resolve();
        calls.push({ command, args });
        if (command === 'threads') {
          return { threads: [{ id: 1, name: 'Поток' }] };
        }
        if (command === 'stackTrace') {
          return { stackFrames: [{ id: 10, name: 'Метод', line: 5, column: 1, source: { path: file } }] };
        }
        if (command === 'scopes') {
          return { scopes: [{ name: 'Локальные', expensive: false, variablesReference: 3 }] };
        }
        if (command === 'variables') {
          return {
            variables: [
              { name: 'Result', value: '42', type: 'Число', variablesReference: 4 },
              { name: 'Пароль', value: 'hidden', variablesReference: 5 },
            ],
          };
        }
        const requestSeq = ++manualSeq;
        fireProtocol(fixture, 'request', { type: 'request', command, seq: requestSeq, arguments: args });
        fireProtocol(fixture, 'response', { type: 'response', request_seq: requestSeq, success: true, command });
        return {};
      },
    } as unknown as vscode.DebugSession;
    const manual: ManualDebugSession = { session, sources, state, breakpoints: points };
    fixture.manual = manual;
    fixture.points = points;
    const proxy = points.bind(id, raw => {
      const packet = raw as BreakpointsPacket;
      sent.push(packet);
      const respond = () => {
        proxy.response({
          type: 'response',
          command: 'setBreakpoints',
          request_seq: packet.seq,
          success: !control.failResponse,
          body: {
            breakpoints: packet.arguments.breakpoints.map((point, index) => ({
              id: index + 50,
              verified: true,
              line: point.line,
            })),
          },
        });
      };
      if (control.paused) {
        control.pending.push(respond);
      } else {
        queueMicrotask(respond);
      }
    });
    fixture.proxy = proxy;
    manuals.set(id, manual);
    proxy.response({ type: 'event', event: 'initialized' });
    // Пользовательская точка из редактора VS Code сохраняется прокси до передачи.
    const userRequest = proxy.request({
      type: 'request',
      command: 'setBreakpoints',
      seq: 1,
      arguments: { source: { path: file }, breakpoints: [{ line: 1 }] },
    }) as BreakpointsPacket;
    queueMicrotask(() => {
      proxy.response({
        type: 'response',
        command: 'setBreakpoints',
        request_seq: userRequest.seq,
        success: true,
        body: { breakpoints: userRequest.arguments.breakpoints.map((point, index) => ({ id: index + 1, verified: true, line: point.line })) },
      });
    });
    await new Promise(resolve => setImmediate(resolve));
    manualCleanups.push(() => { points.dispose(); });
    state.markRunning();
    if (stopped) {
      fireProtocol(fixture, 'response', { type: 'event', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } });
    }
    return fixture;
  }

  function createService(logs: string[]): McpDebugService {
    const controller = {
      onDidProtocolMessage: events.event,
      start: () => { starts += 1; return Promise.resolve(undefined); },
      stop: () => { stops += 1; return Promise.resolve(); },
      hasSourceChanged: () => sourceChanged,
      getManualSession: (id: string) => manuals.get(id),
      handoff: coordinator,
    };
    const services = {
      treeProvider: tree,
      workspaceFolder: { uri: vscode.Uri.file(root), name: 'test', index: 0 },
      getChangedConfigurations: () => sourceChanged ? [{} as ChangedConfiguration] : [],
      projectSecretStorage: storage,
      outputChannel: { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    };
    return new McpDebugService(controller, services, new McpMetadataPathService(tree), {
      adapter: () => ({ available: true, custom: false, managed: true, installedVersion: '0.4.1', offlineImportRequired: false }),
      isVariableAccessAllowed: () => accessAllowed,
      isTrusted: () => trusted,
      onTerminate: terminated.event,
    });
  }

  async function requestCode(service: McpDebugService): Promise<string> {
    const capabilities = await service.capabilities({ configuration, requestHandoff: true }) as {
      handoffRequest?: { code: string };
    };
    assert.ok(capabilities.handoffRequest);
    return capabilities.handoffRequest.code;
  }

  async function grantTo(service: McpDebugService, fixture: ManualFixture): Promise<void> {
    await coordinator.grant(fixture.manual.session, await requestCode(service));
  }

  setup(async () => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'onec-mcp-debug-sessions-')));
    cf = path.join(root, 'cf');
    fs.cpSync(path.resolve(__dirname, '../../../src/test/fixtures/debug-probe'), cf, { recursive: true });
    file = path.join(cf, 'CommonModules', 'Проверка', 'Ext', 'Module.bsl');
    const db = path.join(root, 'db');
    fs.mkdirSync(db);
    const versionRoot = path.join(root, '8.3.27.2342');
    const bin = process.platform === 'win32' ? path.join(versionRoot, 'bin') : versionRoot;
    const suffix = process.platform === 'win32' ? '.exe' : '';
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['1cv8', '1cv8c', 'dbgs']) {
      fs.writeFileSync(path.join(bin, name + suffix), '', { mode: 0o700 });
    }
    fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({
      default: { '--ibconnection': `/F${db}`, '--path': path.join(bin, `1cv8${suffix}`) },
    }));
    tree = new MetadataTreeProvider([{ rootPath: cf, kind: 'cf' }], vscode.Uri.file(root), path.join(root, 'cache'));
    sources = await resolveDebugSources(tree.getEntries(), undefined, cf);
    events = new vscode.EventEmitter<DebugProtocolObservation>();
    terminated = new vscode.EventEmitter<vscode.DebugSession>();
    manuals = new Map();
    manualCleanups = [];
    trusted = true;
    accessAllowed = false;
    sourceChanged = false;
    starts = 0;
    stops = 0;
    manualSeq = 0;
    logsA = [];
    logsB = [];
    registry = new DebugHandoffRegistry();
    coordinator = new DebugHandoffCoordinator(
      id => manuals.get(id),
      active => active ? manuals.get(active.id) : [...manuals.values()][0],
      registry,
    );
    const secrets = new Map<string, string>();
    storage = new ProjectSecretStorage({
      get: key => Promise.resolve(secrets.get(key)),
      store: (key, value) => { secrets.set(key, value); return Promise.resolve(); },
      delete: key => { secrets.delete(key); return Promise.resolve(); },
    }, root);
    await storage.setDbPassword('control-secret');
    serviceA = createService(logsA);
    serviceB = createService(logsB);
    guard = new UiInteractionGuard();
  });

  teardown(async () => {
    try {
      await serviceA.dispose();
      await serviceB.dispose();
      guard.assertNoUi();
    } finally {
      guard.dispose();
      coordinator.dispose();
      for (const cleanup of manualCleanups) { cleanup(); }
      events.dispose();
      terminated.dispose();
      tree.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('ручной сеанс не виден до выдачи; grant открывает его только владельцу заявки', async () => {
    const fixture = await createManual('manual-1');
    assert.deepStrictEqual((serviceA.status({}) as { sessions: Snapshot[] }).sessions, []);
    assert.deepStrictEqual((serviceB.status({}) as { sessions: Snapshot[] }).sessions, []);
    assert.throws(() => serviceA.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceB.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    const capabilities = await serviceA.capabilities({ configuration, requestHandoff: true }) as {
      attach?: boolean;
      handoff?: boolean;
      handoffRequest?: { code: string; expiresInSeconds: number };
      debugId?: string;
    };
    assert.equal(capabilities.attach, false);
    assert.equal(capabilities.handoff, true);
    assert.ok(capabilities.handoffRequest);
    assert.match(capabilities.handoffRequest.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(capabilities.handoffRequest.expiresInSeconds, 300);
    assert.deepStrictEqual(Object.keys(capabilities.handoffRequest).sort(), ['code', 'expiresInSeconds']);
    assert.equal(capabilities.debugId, undefined);
    assert.equal(JSON.stringify(capabilities).includes('manual-1'), false);
    assert.throws(() => serviceA.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceB.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    const codeB = await requestCode(serviceB);
    assert.equal(coordinator.listPending().length, 2);
    await coordinator.grant(fixture.manual.session, capabilities.handoffRequest.code);
    const visibleA = serviceA.status({}) as { sessions: Snapshot[] };
    assert.equal(visibleA.sessions.length, 1);
    const handed = visibleA.sessions[0];
    assert.equal(handed.debugId, 'manual-1');
    assert.equal(handed.origin, 'handoff');
    assert.equal(handed.state, 'running');
    assert.deepStrictEqual((serviceB.status({}) as { sessions: Snapshot[] }).sessions, []);
    assert.throws(() => serviceB.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    await assert.rejects(serviceB.threads({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceB.stop({ debugId: 'manual-1', requestId: 'foreign-stop' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceB.targets({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceA.targets({ debugId: 'manual-1' }), errorCode('UNSUPPORTED'));
    assert.equal((serviceA.status({ debugId: 'manual-1' }) as Snapshot).state, 'running');
    assert.ok(coordinator.listPending().some(item => item.code === codeB));
    assert.equal(stops, 0);
    assert.equal(starts, 0);
  });

  test('состояние stopped и stopId переносятся в момент выдачи; stack/scopes работают без новой остановки', async () => {
    const fixture = await createManual('manual-1', true);
    const stopId = fixture.manual.state.snapshot().threads.find(thread => thread.threadId === 1)?.stopId;
    assert.ok(stopId);
    await grantTo(serviceA, fixture);
    const snapshot = serviceA.status({ debugId: 'manual-1' }) as Snapshot;
    assert.equal(snapshot.origin, 'handoff');
    assert.equal(snapshot.state, 'stopped');
    assert.equal(snapshot.threads.find(thread => thread.threadId === 1)?.stopId, stopId);
    assert.equal(snapshot.threads.find(thread => thread.threadId === 1)?.reason, 'breakpoint');
    assert.equal(fixture.calls.length, 0);
    const frames = await serviceA.stack({ debugId: 'manual-1', threadId: 1, stopId }) as {
      frames: { frameRef: string; path?: string; line: number }[];
    };
    assert.equal(frames.frames[0]?.path, canonical);
    assert.equal(frames.frames[0]?.line, 5);
    const scopes = await serviceA.scopes({
      debugId: 'manual-1', stopId, frameRef: frames.frames[0].frameRef,
    }) as { scopes: { variablesRef: string }[] };
    assert.ok(scopes.scopes[0]?.variablesRef);
    assert.deepStrictEqual(fixture.calls.map(call => call.command).slice(0, 2), ['stackTrace', 'scopes']);
    const stepped = await serviceA.step({
      debugId: 'manual-1', requestId: 'step-hand', threadId: 1, stopId, kind: 'over',
    }) as Snapshot;
    assert.equal(stepped.state, 'running');
    assert.equal(stepped.threads.find(thread => thread.threadId === 1)?.stopId, undefined);
    assert.ok(fixture.calls.some(call => call.command === 'next' && call.args?.__onecdevStopId === stopId));
    fireProtocol(fixture, 'response', { type: 'event', event: 'stopped', body: { threadId: 1, reason: 'step' } });
    const nextStopId = (serviceA.status({ debugId: 'manual-1' }) as Snapshot).threads.find(thread => thread.threadId === 1)?.stopId;
    assert.ok(nextStopId && nextStopId !== stopId);
    const nextFrames = await serviceA.stack({ debugId: 'manual-1', threadId: 1, stopId: nextStopId }) as {
      frames: { frameRef: string }[];
    };
    assert.ok(nextFrames.frames[0]?.frameRef);
  });

  test('доступ к переменным фиксируется в момент передачи', async () => {
    accessAllowed = true;
    trusted = true;
    const granted = await createManual('manual-granted', true);
    await grantTo(serviceA, granted);
    const snapshot = serviceA.status({ debugId: 'manual-granted' }) as Snapshot;
    assert.equal(snapshot.access, 'granted');
    const stopId = snapshot.threads.find(thread => thread.threadId === 1)?.stopId;
    assert.ok(stopId);
    const frames = await serviceA.stack({ debugId: 'manual-granted', threadId: 1, stopId }) as {
      frames: { frameRef: string }[];
    };
    const scopes = await serviceA.scopes({
      debugId: 'manual-granted', stopId, frameRef: frames.frames[0].frameRef,
    }) as { scopes: { variablesRef: string }[] };
    const variables = await serviceA.variables({
      debugId: 'manual-granted', stopId, variablesRef: scopes.scopes[0].variablesRef,
    }) as { variables: { name: string; masked: boolean; value?: string }[] };
    assert.equal(variables.variables[0]?.value, '42');
    assert.equal(variables.variables[1]?.masked, true);
    accessAllowed = false;
    assert.equal((serviceA.status({ debugId: 'manual-granted' }) as Snapshot).access, 'granted');
    await coordinator.revoke('manual-granted');
    accessAllowed = true;
    const code = await requestCode(serviceA);
    const untrusted = await createManual('manual-untrusted', true);
    trusted = false;
    await coordinator.grant(untrusted.manual.session, code);
    trusted = true;
    assert.equal((serviceA.status({ debugId: 'manual-untrusted' }) as Snapshot).access, 'denied');
    await coordinator.revoke('manual-untrusted');
    accessAllowed = false;
    trusted = true;
    const disabled = await createManual('manual-disabled', true);
    await grantTo(serviceA, disabled);
    assert.equal((serviceA.status({ debugId: 'manual-disabled' }) as Snapshot).access, 'denied');
    await coordinator.revoke('manual-disabled');
    accessAllowed = true;
    assert.equal((serviceA.status({ debugId: 'manual-disabled' }) as Snapshot).access, 'denied');
  });

  test('set_breakpoints на переданном сеансе объединяет точки с пользовательскими и не меняет глобальный список VS Code', async () => {
    const fixture = await createManual('manual-1', true);
    await grantTo(serviceA, fixture);
    fixture.sent.length = 0;
    const globalBefore = vscode.debug.breakpoints.map(point => point.id);
    const before = serviceA.status({ debugId: 'manual-1' }) as Snapshot;
    const updated = await serviceA.set_breakpoints({
      debugId: 'manual-1', requestId: 'hand-bp', configuration, path: canonical, lines: [5],
    }) as Snapshot;
    assert.ok(updated.revision > before.revision);
    assert.deepStrictEqual(updated.breakpoints.map(point => point.requestedLine), [5]);
    const setPacket = fixture.sent.at(-1);
    assert.ok(setPacket);
    assert.deepStrictEqual(setPacket.arguments.breakpoints.map(point => point.line), [1, 5]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(vscode.debug.breakpoints.map(point => point.id), globalBefore);
    fixture.sent.length = 0;
    const stopped = await serviceA.stop({ debugId: 'manual-1', requestId: 'stop-hand' }) as Snapshot;
    assert.equal(stopped.state, 'terminated');
    assert.equal(stopped.access, 'denied');
    assert.equal(stopped.origin, 'handoff');
    assert.deepStrictEqual(stopped.breakpoints, []);
    const restorePacket = fixture.sent.at(-1);
    assert.ok(restorePacket);
    assert.deepStrictEqual(restorePacket.arguments.breakpoints.map(point => point.line), [1]);
    assert.deepStrictEqual(vscode.debug.breakpoints.map(point => point.id), globalBefore);
    assert.equal(stops, 0);
    assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    assert.equal(registry.grantForSession('manual-1'), undefined);
    const retry = await requestCode(serviceB);
    await coordinator.grant(fixture.manual.session, retry);
    const visibleB = serviceB.status({ debugId: 'manual-1' }) as Snapshot;
    assert.equal(visibleB.origin, 'handoff');
    assert.equal(visibleB.state, 'stopped');
    assert.deepStrictEqual(visibleB.breakpoints, []);
  });

  test('отзыв и ручной Stop освобождают управление; после отзыва возможна выдача другому клиенту', async () => {
    const fixture = await createManual('manual-1', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-1', requestId: 'revoke-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.sent.length = 0;
    await coordinator.revoke('manual-1');
    const revokedA = serviceA.status({ debugId: 'manual-1' }) as Snapshot;
    assert.equal(revokedA.state, 'terminated');
    assert.equal(revokedA.access, 'denied');
    assert.equal(revokedA.origin, 'handoff');
    assert.equal(stops, 0);
    assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    const restorePacket = fixture.sent.at(-1);
    assert.ok(restorePacket);
    assert.deepStrictEqual(restorePacket.arguments.breakpoints.map(point => point.line), [1]);
    assert.equal(registry.grantForSession('manual-1'), undefined);
    await assert.rejects(serviceA.threads({ debugId: 'manual-1' }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.set_breakpoints({
      debugId: 'manual-1', requestId: 'after-revoke', configuration, path: canonical, lines: [7],
    }), errorCode('ADAPTER_EXITED'));
    const codeB = await requestCode(serviceB);
    await coordinator.grant(fixture.manual.session, codeB);
    const grantedB = serviceB.status({ debugId: 'manual-1' }) as Snapshot;
    assert.equal(grantedB.origin, 'handoff');
    assert.equal(grantedB.state, 'stopped');
    assert.equal(grantedB.access, 'denied');
    assert.equal((serviceA.status({ debugId: 'manual-1' }) as Snapshot).state, 'terminated');
    assert.equal(stops, 0);
    terminated.fire(fixture.manual.session);
    await new Promise(resolve => setImmediate(resolve));
    const stoppedB = serviceB.status({ debugId: 'manual-1' }) as Snapshot;
    assert.equal(stoppedB.state, 'terminated');
    assert.equal(stoppedB.access, 'denied');
    assert.equal(stops, 0);
    assert.equal(registry.grantForSession('manual-1'), undefined);
    const terminalCode = await requestCode(serviceA);
    fixture.manual.state.finish();
    await assert.rejects(coordinator.grant(fixture.manual.session, terminalCode), /Состояние сеанса нельзя передать/);
    assert.equal(registry.grantForSession('manual-1'), undefined);
    assert.equal((serviceA.status({ debugId: 'manual-1' }) as Snapshot).state, 'terminated');
  });

  test('терминальное DAP-событие сбрасывает access granted до onTerminate', async () => {
    accessAllowed = true;
    trusted = true;
    const fixture = await createManual('manual-dap-terminated', true);
    await grantTo(serviceA, fixture);
    assert.equal((serviceA.status({ debugId: 'manual-dap-terminated' }) as Snapshot).access, 'granted');
    events.fire({ session: fixture.manual.session, direction: 'response', message: { type: 'event', event: 'terminated' } });
    const byProtocol = serviceA.status({ debugId: 'manual-dap-terminated' }) as Snapshot;
    assert.equal(byProtocol.state, 'terminated');
    assert.equal(byProtocol.access, 'denied');
    assert.ok(registry.grantForSession('manual-dap-terminated'));
    terminated.fire(fixture.manual.session);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((serviceA.status({ debugId: 'manual-dap-terminated' }) as Snapshot).access, 'denied');
    assert.equal(registry.grantForSession('manual-dap-terminated'), undefined);
  });

  test('снимок отозванного handoff не показывает точки нового владельца', async () => {
    const fixture = await createManual('manual-points', true);
    await grantTo(serviceA, fixture);
    await coordinator.revoke('manual-points');
    const revokedA = serviceA.status({ debugId: 'manual-points' }) as Snapshot;
    assert.equal(revokedA.state, 'terminated');
    assert.deepStrictEqual(revokedA.breakpoints, []);
    await grantTo(serviceB, fixture);
    const pointsB = await serviceB.set_breakpoints({
      debugId: 'manual-points', requestId: 'points-b', configuration, path: canonical, lines: [7],
    }) as Snapshot;
    assert.deepStrictEqual(pointsB.breakpoints.map(point => point.requestedLine), [7]);
    const oldA = serviceA.status({ debugId: 'manual-points' }) as Snapshot;
    assert.equal(oldA.state, 'terminated');
    assert.deepStrictEqual(oldA.breakpoints, []);
    const currentB = serviceB.status({ debugId: 'manual-points' }) as Snapshot;
    assert.deepStrictEqual(currentB.breakpoints.map(point => point.requestedLine), [7]);
    await coordinator.revoke('manual-points');
  });

  test('повторная передача во время отзыва отклоняется, а старая очистка не портит новую передачу', async () => {
    const fixture = await createManual('manual-regrant', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-regrant', requestId: 'regrant-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.sent.length = 0;
    fixture.control.paused = true;
    const revoking = coordinator.revoke('manual-regrant');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.control.pending.length, 1);
    const nextCode = await requestCode(serviceB);
    await assert.rejects(coordinator.grant(fixture.manual.session, nextCode), errorCode('HANDOFF_CONFLICT'));
    assert.deepStrictEqual(coordinator.listPending().map(item => item.code), [nextCode]);
    assert.equal(registry.grantForSession('manual-regrant'), undefined);
    assert.deepStrictEqual((serviceB.status({}) as { sessions: Snapshot[] }).sessions, []);

    fixture.control.paused = false;
    for (const release of fixture.control.pending.splice(0)) { release(); }
    await revoking;
    assert.equal((serviceA.status({ debugId: 'manual-regrant' }) as Snapshot).state, 'terminated');
    await coordinator.grant(fixture.manual.session, nextCode);
    const grantedB = serviceB.status({ debugId: 'manual-regrant' }) as Snapshot;
    assert.equal(grantedB.origin, 'handoff');
    assert.equal(grantedB.state, 'stopped');

    await serviceA.dispose();
    const beforeEvent = serviceB.status({ debugId: 'manual-regrant' }) as Snapshot;
    fireProtocol(fixture, 'response', { type: 'event', event: 'thread', body: { threadId: 2, reason: 'started' } });
    const afterEvent = serviceB.status({ debugId: 'manual-regrant' }) as Snapshot;
    assert.ok(afterEvent.revision > beforeEvent.revision);
    assert.ok(afterEvent.threads.some(thread => thread.threadId === 2));

    fixture.sent.length = 0;
    await coordinator.revoke('manual-regrant');
    const revokedB = serviceB.status({ debugId: 'manual-regrant' }) as Snapshot;
    assert.equal(revokedB.state, 'terminated');
    assert.equal(revokedB.access, 'denied');
    assert.equal(revokedB.origin, 'handoff');
    assert.equal(registry.grantForSession('manual-regrant'), undefined);
    assert.deepStrictEqual(fixture.points.snapshot('manual-regrant'), []);
  });

  test('закрытие MCP-подключения с активным переданным сеансом оставляет отладку живой и восстанавливает точки', async () => {
    const fixture = await createManual('manual-1', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-1', requestId: 'close-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.sent.length = 0;
    logsA.length = 0;
    logsB.length = 0;
    await serviceA.dispose();
    assert.equal(stops, 0);
    assert.equal(starts, 0);
    assert.equal(registry.grantForSession('manual-1'), undefined);
    assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    const restorePacket = fixture.sent.at(-1);
    assert.ok(restorePacket);
    assert.deepStrictEqual(restorePacket.arguments.breakpoints.map(point => point.line), [1]);
    assert.ok(logsA.some(line => line.includes('остаётся под управлением VS Code')));
    assert.ok(logsA.every(line => !line.includes('control-secret')));
    assert.equal(logsB.length, 0);
    assert.throws(() => serviceA.status({ debugId: 'manual-1' }), errorCode('NOT_FOUND'));
    assert.throws(() => serviceA.stop({ debugId: 'manual-1', requestId: 'after-close' }), errorCode('NOT_FOUND'));
    await grantTo(serviceB, fixture);
    assert.equal((serviceB.status({ debugId: 'manual-1' }) as Snapshot).origin, 'handoff');
    await coordinator.revoke('manual-1');
    const failing = await createManual('manual-fail', true);
    await grantTo(serviceB, failing);
    await serviceB.set_breakpoints({
      debugId: 'manual-fail', requestId: 'fail-bp', configuration, path: canonical, lines: [9],
    });
    await new Promise(resolve => setImmediate(resolve));
    failing.control.failResponse = true;
    logsB.length = 0;
    const failed = await serviceB.stop({ debugId: 'manual-fail', requestId: 'stop-fail' }) as Snapshot;
    assert.equal(failed.state, 'terminated');
    assert.equal(failed.access, 'denied');
    assert.equal(stops, 0);
    assert.ok(logsB.some(line => line.includes('Не удалось восстановить точки пользователя')));
  });

  test('вызовы во время незавершённого восстановления отвергаются, повторный stop не запускает восстановление дважды', async () => {
    accessAllowed = true;
    const fixture = await createManual('manual-race', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-race', requestId: 'race-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((serviceA.status({ debugId: 'manual-race' }) as Snapshot).access, 'granted');
    const stopId = (serviceA.status({ debugId: 'manual-race' }) as Snapshot).threads.find(thread => thread.threadId === 1)?.stopId;
    assert.ok(stopId);
    fixture.sent.length = 0;
    fixture.calls.length = 0;
    fixture.control.paused = true;

    const revoke = coordinator.revoke('manual-race');
    const stopDuringRestore = serviceA.stop({ debugId: 'manual-race', requestId: 'stop-during-restore' });
    await new Promise(resolve => setImmediate(resolve));

    const stopping = serviceA.status({ debugId: 'manual-race' }) as Snapshot & { nextActions?: string[] };
    assert.equal(stopping.state, 'stopping');
    assert.equal(stopping.access, 'denied');
    assert.equal(stopping.origin, 'handoff');
    assert.deepStrictEqual(stopping.breakpoints, []);
    assert.deepStrictEqual(stopping.nextActions, ['wait']);
    assert.equal(stopping.threads.find(thread => thread.threadId === 1)?.stopId, undefined);
    assert.equal(stopping.threads.find(thread => thread.threadId === 1)?.reason, undefined);
    const waited = await serviceA.wait({ debugId: 'manual-race', afterRevision: 0 }, new AbortController().signal) as Snapshot & { timedOut: boolean };
    assert.equal(waited.state, 'stopping');
    assert.equal(waited.access, 'denied');
    assert.equal(waited.timedOut, false);
    assert.deepStrictEqual(waited.breakpoints, []);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.control.pending.length, 1);
    assert.deepStrictEqual(fixture.sent[0]?.arguments.breakpoints.map(point => point.line), [1]);

    const callsBefore = fixture.calls.length;
    await assert.rejects(serviceA.threads({ debugId: 'manual-race' }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.stack({ debugId: 'manual-race', threadId: 1, stopId }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.scopes({ debugId: 'manual-race', stopId, frameRef: 'frame' }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.step({ debugId: 'manual-race', requestId: 'race-step', threadId: 1, stopId, kind: 'over' }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.continue({ debugId: 'manual-race', requestId: 'race-continue', threadId: 1, stopId, scope: 'all' }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.set_breakpoints({ debugId: 'manual-race', requestId: 'race-set', configuration, path: canonical, lines: [7] }), errorCode('ADAPTER_EXITED'));
    await assert.rejects(serviceA.variables({ debugId: 'manual-race', stopId, variablesRef: 'vars' }), errorCode('ACCESS_DENIED'));
    assert.equal(fixture.calls.length, callsBefore);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.control.pending.length, 1);

    const secondStop = serviceA.stop({ debugId: 'manual-race', requestId: 'stop-during-restore-again' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.control.pending.length, 1);

    fixture.control.paused = false;
    for (const release of fixture.control.pending.splice(0)) { release(); }
    await Promise.all([revoke, stopDuringRestore, secondStop]);

    const terminated = serviceA.status({ debugId: 'manual-race' }) as Snapshot & { nextActions?: string[] };
    assert.equal(terminated.state, 'terminated');
    assert.equal(terminated.access, 'denied');
    assert.deepStrictEqual(terminated.breakpoints, []);
    assert.deepStrictEqual(terminated.nextActions, []);
    assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.calls.length, 0);
    assert.equal(stops, 0);
    await assert.rejects(serviceA.threads({ debugId: 'manual-race' }), errorCode('ADAPTER_EXITED'));
  });

  test('закрытие MCP во время незавершённого отзыва переиспользует восстановление точек', async () => {
    const fixture = await createManual('manual-close-race', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-close-race', requestId: 'close-race-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.sent.length = 0;
    fixture.control.paused = true;
    const revoke = coordinator.revoke('manual-close-race');
    const closed = serviceA.dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.control.pending.length, 1);
    fixture.control.paused = false;
    for (const release of fixture.control.pending.splice(0)) { release(); }
    await Promise.all([revoke, closed]);
    assert.equal(fixture.sent.length, 1);
    assert.deepStrictEqual(fixture.points.snapshot('manual-close-race'), []);
    assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    assert.equal(stops, 0);
  });

  test('set_breakpoints, начатый до отзыва, не возвращает агентские точки после восстановления', async () => {
    const fixture = await createManual('manual-inflight', true);
    await grantTo(serviceA, fixture);
    await serviceA.set_breakpoints({
      debugId: 'manual-inflight', requestId: 'initial-bp', configuration, path: canonical, lines: [5],
    });
    await new Promise(resolve => setImmediate(resolve));
    fixture.sent.length = 0;
    fixture.control.paused = true;
    let enteredResolve!: () => void;
    let gateResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const gate = new Promise<void>(resolve => { gateResolve = resolve; });
    const internals = serviceA as unknown as {
      sources: {
        resolve: (configuration: string, canonicalPath: string, lines: readonly number[], sources?: DebugSources) => Promise<DebugSourceLocation>;
      };
    };
    const originalResolve = internals.sources.resolve;
    internals.sources.resolve = async (...args) => {
      enteredResolve();
      await gate;
      return originalResolve.apply(internals.sources, args);
    };
    try {
      const pendingSet = serviceA.set_breakpoints({
        debugId: 'manual-inflight', requestId: 'inflight-bp', configuration, path: canonical, lines: [7],
      });
      await entered;
      const revoke = coordinator.revoke('manual-inflight');
      assert.equal(fixture.sent.length, 1);
      assert.equal(fixture.control.pending.length, 1);
      gateResolve();
      await assert.rejects(pendingSet, errorCode('ADAPTER_EXITED'));
      assert.equal(fixture.sent.length, 1);
      assert.deepStrictEqual(fixture.sent[0]?.arguments.breakpoints.map(point => point.line), [1]);
      assert.deepStrictEqual(fixture.points.snapshot('manual-inflight'), []);
      assert.equal((serviceA.status({ debugId: 'manual-inflight' }) as Snapshot).state, 'stopping');

      fixture.control.paused = false;
      for (const release of fixture.control.pending.splice(0)) { release(); }
      await revoke;
      const terminated = serviceA.status({ debugId: 'manual-inflight' }) as Snapshot;
      assert.equal(terminated.state, 'terminated');
      assert.equal(terminated.access, 'denied');
      assert.deepStrictEqual(terminated.breakpoints, []);
      assert.deepStrictEqual(fixture.points.snapshot('manual-inflight'), []);
      assert.equal(fixture.manual.state.snapshot().state, 'stopped');
    } finally {
      internals.sources.resolve = originalResolve;
      fixture.control.paused = false;
      for (const release of fixture.control.pending.splice(0)) { release(); }
    }
  });
});
