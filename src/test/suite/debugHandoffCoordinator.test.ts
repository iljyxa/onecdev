import * as assert from 'assert';
import * as vscode from 'vscode';
import type { DebugSources } from '../../infra/debug/DebugSources';
import { DebugSessionState } from '../../infra/debug/DebugSessionState';
import { DebugHandoffError, DebugHandoffRegistry } from '../../infra/debug/DebugHandoffRegistry';
import { DebugBreakpoints } from '../../ui/debug/DebugBreakpoints';
import {
  DebugHandoffCoordinator,
  type ManualDebugSession,
} from '../../ui/debug/DebugHandoffCoordinator';

function createManual(id: string): ManualDebugSession {
  const session = { id, type: 'onecdev-bsl', name: id } as unknown as vscode.DebugSession;
  return {
    session,
    sources: {} as unknown as DebugSources,
    state: new DebugSessionState(id),
    breakpoints: new DebugBreakpoints(),
  };
}

interface CoordinatorFixture {
  coordinator: DebugHandoffCoordinator;
  registry: DebugHandoffRegistry;
  manuals: Map<string, ManualDebugSession>;
  resolveCalls: (vscode.DebugSession | undefined)[];
  diagnostics: string[];
}

function createCoordinator(options: {
  manuals?: ManualDebugSession[];
  registry?: DebugHandoffRegistry;
  resolveManual?: (active: vscode.DebugSession | undefined) => ManualDebugSession | undefined;
  withDiagnostics?: boolean;
} = {}): CoordinatorFixture {
  const manuals = new Map<string, ManualDebugSession>();
  for (const manual of options.manuals ?? []) {
    manuals.set(manual.session.id, manual);
  }
  const registry = options.registry ?? new DebugHandoffRegistry();
  const resolveCalls: (vscode.DebugSession | undefined)[] = [];
  const diagnostics: string[] = [];
  const resolveManual = options.resolveManual ?? ((active: vscode.DebugSession | undefined) => {
    resolveCalls.push(active);
    if (active) {
      return manuals.get(active.id);
    }
    return manuals.size === 1 ? [...manuals.values()][0] : undefined;
  });
  const coordinator = new DebugHandoffCoordinator(
    sessionId => manuals.get(sessionId),
    resolveManual,
    registry,
    options.withDiagnostics === false ? undefined : { appendLine: line => diagnostics.push(line) },
  );
  return { coordinator, registry, manuals, resolveCalls, diagnostics };
}

suite('DebugHandoffCoordinator', () => {
  let terminateSubscriptions: { listener: (session: vscode.DebugSession) => unknown; disposed: boolean }[];
  const originalOnTerminate = Object.getOwnPropertyDescriptor(vscode.debug, 'onDidTerminateDebugSession');
  const originalPick = vscode.window.showQuickPick;
  const originalInfo = vscode.window.showInformationMessage;
  const originalError = vscode.window.showErrorMessage;
  let quickPickMode: 'first' | 'cancel' = 'first';
  let quickPickItems: readonly unknown[] | undefined;
  let pickCalls = 0;
  let infoMessages: string[] = [];
  let errorMessages: string[] = [];

  setup(() => {
    terminateSubscriptions = [];
    quickPickMode = 'first';
    quickPickItems = undefined;
    pickCalls = 0;
    infoMessages = [];
    errorMessages = [];
    Object.defineProperty(vscode.debug, 'onDidTerminateDebugSession', {
      configurable: true,
      value: (listener: (session: vscode.DebugSession) => unknown) => {
        const record = { listener, disposed: false };
        terminateSubscriptions.push(record);
        return { dispose: () => { record.disposed = true; } };
      },
    });
    vscode.window.showQuickPick = ((items: readonly unknown[]) => {
      pickCalls += 1;
      quickPickItems = items;
      return Promise.resolve(quickPickMode === 'cancel' ? undefined : items[0]);
    }) as typeof vscode.window.showQuickPick;
    vscode.window.showInformationMessage = (message: string) => {
      infoMessages.push(message);
      return Promise.resolve(undefined);
    };
    vscode.window.showErrorMessage = (message: string) => {
      errorMessages.push(message);
      return Promise.resolve(undefined);
    };
  });

  teardown(() => {
    assert.ok(originalOnTerminate);
    Object.defineProperty(vscode.debug, 'onDidTerminateDebugSession', originalOnTerminate);
    vscode.window.showQuickPick = originalPick;
    vscode.window.showInformationMessage = originalInfo;
    vscode.window.showErrorMessage = originalError;
  });

  test('координатор по умолчанию создаёт реестр с TTL 5 минут', () => {
    const coordinator = new DebugHandoffCoordinator(() => undefined, () => undefined);
    const registration = coordinator.register({ onGrant: () => undefined, onRevoke: () => undefined });
    const request = registration.request();
    assert.equal(request.expiresInSeconds, 300);
    assert.equal(coordinator.currentHandoffAvailability(), 'none');
    assert.equal(coordinator.listPending().length, 1);
    assert.deepStrictEqual(Object.keys(coordinator.listPending()[0]), ['code', 'expiresAt']);
    registration.dispose();
    coordinator.dispose();
  });

  test('регистрация владельца, request, listPending без ownerId, замена и подтверждение срока', () => {
    let now = 1000;
    const codes = ['CODE1111', 'CODE2222'];
    let index = 0;
    const registry = new DebugHandoffRegistry({
      ttlMs: 60000,
      now: () => now,
      generateCode: () => codes[index++] ?? 'CODE3333',
      generateId: () => `req-${String(index)}`,
    });
    const { coordinator } = createCoordinator({ registry });
    const registration = coordinator.register({ onGrant: () => undefined, onRevoke: () => undefined });
    const first = registration.request();
    assert.deepStrictEqual(first, { code: 'CODE1111', expiresInSeconds: 60 });
    const pending = coordinator.listPending();
    assert.deepStrictEqual(pending, [{ code: 'CODE1111', expiresAt: 61000 }]);
    assert.equal('ownerId' in pending[0], false);
    (pending[0] as { code: string }).code = 'MUTATED';
    assert.equal(coordinator.listPending()[0].code, 'CODE1111');
    const replaced = registration.request();
    assert.equal(replaced.code, 'CODE2222');
    assert.deepStrictEqual(coordinator.listPending().map(item => item.code), ['CODE2222']);
    now = 61000;
    assert.deepStrictEqual(coordinator.listPending(), []);
    registration.dispose();
    coordinator.dispose();
  });

  test('release снимает только выданную этому владельцу заявку и не уведомляет его', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry } = createCoordinator({ manuals: [manual] });
    const events: string[] = [];
    const ownerA = coordinator.register({
      onGrant: session => events.push(`grant-a:${session.id}`),
      onRevoke: sessionId => { events.push(`revoke-a:${sessionId}`); },
    });
    const ownerB = coordinator.register({
      onGrant: session => events.push(`grant-b:${session.id}`),
      onRevoke: sessionId => { events.push(`revoke-b:${sessionId}`); },
    });
    const code = ownerA.request().code;
    assert.equal(coordinator.currentHandoffAvailability(), 'available');
    await coordinator.grant(manual.session, code);
    assert.equal(coordinator.currentHandoffAvailability(), 'granted');
    assert.deepStrictEqual(events, ['grant-a:manual-1']);
    ownerB.release(manual.session.id);
    assert.ok(registry.grantForSession(manual.session.id));
    ownerB.release('missing');
    ownerA.release(manual.session.id);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.deepStrictEqual(events, ['grant-a:manual-1']);
    ownerA.release(manual.session.id);
    coordinator.dispose();
  });

  test('dispose регистрации снимает заявки и выдачи владельца, повтор и запрос после закрытия', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry } = createCoordinator({ manuals: [manual] });
    const events: string[] = [];
    const ownerA = coordinator.register({
      onGrant: () => events.push('grant-a'),
      onRevoke: () => { events.push('revoke-a'); },
    });
    const ownerB = coordinator.register({ onGrant: () => undefined, onRevoke: () => undefined });
    const code = ownerA.request().code;
    await coordinator.grant(manual.session, code);
    ownerA.request();
    const pendingB = ownerB.request();
    ownerA.dispose();
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.deepStrictEqual(coordinator.listPending().map(item => item.code), [pendingB.code]);
    assert.deepStrictEqual(events, ['grant-a']);
    ownerA.dispose();
    ownerA.release(manual.session.id);
    assert.throws(() => ownerA.request(), /закрыт/);
    ownerB.dispose();
    coordinator.dispose();
  });

  test('grant требует ручной сеанс, различает ошибки реестра и откатывает выдачу при сбое onGrant', async () => {
    const manual = createManual('manual-1');
    const other = createManual('manual-2');
    const foreignSession = { id: 'foreign-session' } as unknown as vscode.DebugSession;
    const { coordinator, registry, diagnostics } = createCoordinator({ manuals: [manual, other] });
    await assert.rejects(
      () => coordinator.grant(foreignSession, 'UNKNOWN1'),
      /ручн/,
    );
    let failOnGrant = false;
    let granted = 0;
    const owner = coordinator.register({
      onGrant: () => {
        granted += 1;
        if (failOnGrant) { throw new Error('Сбой onGrant'); }
      },
      onRevoke: () => undefined,
    });
    const code = owner.request().code;
    await assert.rejects(
      () => coordinator.grant(manual.session, 'UNKNOWN1'),
      (error: unknown) => error instanceof DebugHandoffError && error.code === 'HANDOFF_NOT_FOUND',
    );
    assert.equal(coordinator.listPending()[0].code, code);
    failOnGrant = true;
    await assert.rejects(() => coordinator.grant(manual.session, code), /Сбой onGrant/);
    assert.equal(granted, 1);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.ok(diagnostics.length > 0);
    assert.equal(diagnostics.join('\n').includes(code), false);
    failOnGrant = false;
    const retryCode = owner.request().code;
    await coordinator.grant(manual.session, retryCode);
    assert.equal(granted, 2);
    assert.ok(registry.grantForSession(manual.session.id));
    const second = coordinator.register({ onGrant: () => undefined, onRevoke: () => undefined });
    const codeSecond = second.request().code;
    await assert.rejects(
      () => coordinator.grant(manual.session, codeSecond),
      (error: unknown) => error instanceof DebugHandoffError && error.code === 'HANDOFF_CONFLICT',
    );
    const retryOwnerCode = owner.request().code;
    await assert.rejects(
      () => coordinator.grant(other.session, retryOwnerCode),
      (error: unknown) => error instanceof DebugHandoffError && error.code === 'HANDOFF_CONFLICT',
    );
    const external = registry.request('external-owner');
    await assert.rejects(
      () => coordinator.grant(other.session, external.code),
      (error: unknown) => error instanceof DebugHandoffError && error.code === 'HANDOFF_NOT_FOUND',
    );
    assert.equal(registry.grantForSession(other.session.id), undefined);
    assert.equal(diagnostics.join('\n').includes(retryOwnerCode), false);
    coordinator.dispose();
  });

  test('revoke и handleSessionTerminated уведомляют владельца и идемпотентны, ошибки onRevoke не всплывают', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry, diagnostics } = createCoordinator({ manuals: [manual] });
    const revoked: string[] = [];
    let rejectRevoke = false;
    const owner = coordinator.register({
      onGrant: () => undefined,
      onRevoke: sessionId => {
        revoked.push(sessionId);
        if (rejectRevoke) { return Promise.reject(new Error('Сбой onRevoke')); }
        return undefined;
      },
    });
    await coordinator.grant(manual.session, owner.request().code);
    await coordinator.revoke(manual.session.id);
    assert.deepStrictEqual(revoked, [manual.session.id]);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    await coordinator.revoke(manual.session.id);
    assert.deepStrictEqual(revoked, [manual.session.id]);

    await coordinator.grant(manual.session, owner.request().code);
    rejectRevoke = true;
    await coordinator.revoke(manual.session.id);
    assert.deepStrictEqual(revoked, [manual.session.id, manual.session.id]);
    assert.ok(diagnostics.some(line => line.includes('onRevoke') || line.includes('отзыв')));
    rejectRevoke = false;

    await coordinator.grant(manual.session, owner.request().code);
    await coordinator.handleSessionTerminated(manual.session.id);
    await coordinator.handleSessionTerminated(manual.session.id);
    assert.deepStrictEqual(revoked, [manual.session.id, manual.session.id, manual.session.id]);
    assert.equal(registry.grantForSession(manual.session.id), undefined);

    const foreign = registry.request('foreign-owner');
    registry.grant(foreign.code, 'foreign-session');
    await coordinator.revoke('foreign-session');
    assert.equal(registry.grantForSession('foreign-session'), undefined);
    coordinator.dispose();
  });

  test('grant во время незавершённого отзыва отклоняется без расхода кода заявки', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry } = createCoordinator({ manuals: [manual] });
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>(resolve => { releaseRevoke = resolve; });
    const granted: string[] = [];
    let revokeStarted = false;
    const owner = coordinator.register({
      onGrant: session => { granted.push(session.id); },
      onRevoke: () => { revokeStarted = true; return revokeGate; },
    });
    await coordinator.grant(manual.session, owner.request().code);
    const retryCode = owner.request().code;
    const revoking = coordinator.revoke(manual.session.id);
    assert.equal(revokeStarted, true);
    assert.equal(coordinator.currentHandoffAvailability(), 'none');
    let settled = false;
    const attempt = coordinator.grant(manual.session, retryCode).then(
      () => { settled = true; },
      (error: unknown) => { settled = true; throw error; },
    );
    await assert.rejects(attempt, (error: unknown) => error instanceof DebugHandoffError && error.code === 'HANDOFF_CONFLICT');
    assert.equal(settled, true);
    assert.deepStrictEqual(granted, [manual.session.id]);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.deepStrictEqual(coordinator.listPending().map(item => item.code), [retryCode]);

    releaseRevoke();
    await revoking;
    await coordinator.grant(manual.session, retryCode);
    assert.deepStrictEqual(granted, [manual.session.id, manual.session.id]);
    assert.ok(registry.grantForSession(manual.session.id));
    coordinator.dispose();
  });

  test('подписка на завершение сеанса уведомляет владельца, dispose снимает её и очищает состояние', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry } = createCoordinator({ manuals: [manual], withDiagnostics: false });
    const revoked: string[] = [];
    const owner = coordinator.register({
      onGrant: () => undefined,
      onRevoke: sessionId => { revoked.push(sessionId); },
    });
    await coordinator.grant(manual.session, owner.request().code);
    assert.strictEqual(terminateSubscriptions.length, 1);
    const subscription = terminateSubscriptions[0];
    subscription.listener(manual.session);
    await Promise.resolve();
    assert.deepStrictEqual(revoked, [manual.session.id]);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    await coordinator.grant(manual.session, owner.request().code);
    coordinator.dispose();
    assert.equal(subscription.disposed, true);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.deepStrictEqual(coordinator.listPending(), []);
    assert.throws(() => owner.request(), /закрыт/);
    coordinator.dispose();
    assert.equal(subscription.disposed, true);
  });

  test('UI-команда передачи: нет сеанса, несколько без активного, нет заявок, отмена и ошибка выдачи', async () => {
    const empty = createCoordinator();
    await empty.coordinator.handOffCurrent();
    assert.equal(pickCalls, 0);
    assert.equal(infoMessages.length, 1);
    assert.match(infoMessages[0], /ручн/i);
    empty.coordinator.dispose();

    const first = createManual('manual-1');
    const second = createManual('manual-2');
    const multiple = createCoordinator({ manuals: [first, second] });
    await multiple.coordinator.handOffCurrent();
    assert.equal(pickCalls, 0);
    assert.equal(infoMessages.length, 2);
    assert.match(infoMessages[1], /ручн/i);
    multiple.coordinator.dispose();

    const manual = createManual('manual-1');
    const single = createCoordinator({ manuals: [manual] });
    await single.coordinator.handOffCurrent();
    assert.equal(pickCalls, 0);
    assert.equal(infoMessages.length, 3);
    assert.match(infoMessages[2], /заявок/i);
    single.coordinator.dispose();

    const noGrant = createCoordinator({ manuals: [manual] });
    let failed = false;
    const owner = noGrant.coordinator.register({
      onGrant: () => { failed = true; },
      onRevoke: () => undefined,
    });
    const code = owner.request().code;
    quickPickMode = 'cancel';
    await noGrant.coordinator.handOffCurrent();
    assert.equal(pickCalls, 1);
    assert.ok(quickPickItems && JSON.stringify(quickPickItems[0]).includes(code));
    assert.equal(failed, false);
    assert.equal(noGrant.registry.grantForSession(manual.session.id), undefined);
    assert.equal(infoMessages.length, 3);
    assert.equal(errorMessages.length, 0);

    const failing = createCoordinator({ manuals: [manual] });
    const failingOwner = failing.coordinator.register({
      onGrant: () => { throw new Error('Сбой выдачи'); },
      onRevoke: () => undefined,
    });
    failingOwner.request();
    quickPickMode = 'first';
    await failing.coordinator.handOffCurrent();
    assert.equal(pickCalls, 2);
    assert.deepStrictEqual(errorMessages, ['Не удалось передать управление отладкой агенту']);
    assert.equal(failing.registry.grantForSession(manual.session.id), undefined);
    failing.coordinator.dispose();
    noGrant.coordinator.dispose();
  });

  test('UI-команда передачи: успешная выдача выбранного кода', async () => {
    const manual = createManual('manual-1');
    const { coordinator, registry, diagnostics } = createCoordinator({ manuals: [manual] });
    const granted: string[] = [];
    const owner = coordinator.register({
      onGrant: session => granted.push(session.id),
      onRevoke: () => undefined,
    });
    const code = owner.request().code;
    quickPickMode = 'first';
    await coordinator.handOffCurrent();
    assert.equal(pickCalls, 1);
    assert.ok(quickPickItems && JSON.stringify(quickPickItems[0]).includes(code));
    assert.deepStrictEqual(granted, [manual.session.id]);
    assert.ok(registry.grantForSession(manual.session.id));
    assert.equal(infoMessages.length, 1);
    assert.match(infoMessages[0], /передан/i);
    assert.equal(errorMessages.length, 0);
    assert.equal(diagnostics.join('\n').includes(code), false);
    coordinator.dispose();
  });

  test('UI-команда отзыва: нет сеанса, нечего отзывать, успешный отзыв', async () => {
    const empty = createCoordinator();
    await empty.coordinator.revokeCurrent();
    assert.equal(infoMessages.length, 1);
    assert.match(infoMessages[0], /ручн/i);
    empty.coordinator.dispose();

    const manual = createManual('manual-1');
    const { coordinator, registry } = createCoordinator({ manuals: [manual] });
    await coordinator.revokeCurrent();
    assert.equal(infoMessages.length, 2);
    assert.match(infoMessages[1], /не передан/i);
    const revoked: string[] = [];
    const owner = coordinator.register({
      onGrant: () => undefined,
      onRevoke: sessionId => { revoked.push(sessionId); },
    });
    await coordinator.grant(manual.session, owner.request().code);
    await coordinator.revokeCurrent();
    assert.deepStrictEqual(revoked, [manual.session.id]);
    assert.equal(registry.grantForSession(manual.session.id), undefined);
    assert.equal(infoMessages.length, 3);
    assert.match(infoMessages[2], /возвращено/i);
    coordinator.dispose();
  });
});
