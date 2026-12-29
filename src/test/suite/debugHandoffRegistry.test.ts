import * as assert from 'assert';
import {
  DebugHandoffError,
  DebugHandoffRegistry,
  type DebugHandoffErrorCode,
} from '../../infra/debug/DebugHandoffRegistry';

function rejectsWithCode(run: () => unknown, code: DebugHandoffErrorCode): void {
  assert.throws(run, (error: unknown) => error instanceof DebugHandoffError && error.code === code && error.name === 'DebugHandoffError');
}

suite('DebugHandoffRegistry', () => {
  test('параметры по умолчанию, лимит заявок и уникальные коды без неоднозначных символов', () => {
    const registry = new DebugHandoffRegistry();
    assert.equal(registry.ttlMs, 300000);
    const first = registry.request('owner-1');
    assert.equal(first.ownerId, 'owner-1');
    assert.match(first.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.ok(first.id.length > 0);
    assert.equal(first.expiresAt - first.createdAt, 300000);
    assert.ok(first.expiresAt > Date.now() - 1000);
    for (let index = 2; index <= 8; index += 1) {
      const pending = registry.request(`owner-${String(index)}`);
      assert.notEqual(pending.code, first.code);
    }
    assert.equal(registry.pending().length, 8);
    rejectsWithCode(() => registry.request('owner-9'), 'HANDOFF_LIMIT');
    assert.equal(registry.pending().length, 8);
  });

  test('инъекция времени, TTL, замена заявки владельцем и истечение срока', () => {
    let now = 5000;
    const registry = new DebugHandoffRegistry({
      ttlMs: 1000,
      maxPending: 1,
      now: () => now,
      generateCode: () => 'code1111',
      generateId: () => 'request-1',
    });
    const first = registry.request('owner-a');
    assert.deepStrictEqual(first, {
      id: 'request-1',
      code: 'CODE1111',
      ownerId: 'owner-a',
      createdAt: 5000,
      expiresAt: 6000,
    });
    const replaced = registry.request('owner-a');
    assert.equal(replaced.code, 'CODE1111');
    assert.equal(registry.pending().length, 1);
    rejectsWithCode(() => registry.request('owner-b'), 'HANDOFF_LIMIT');
    now = 5999;
    assert.equal(registry.pending().length, 1);
    now = 6000;
    assert.deepStrictEqual(registry.pending(), []);
    rejectsWithCode(() => registry.grant('CODE1111', 'session-1'), 'HANDOFF_NOT_FOUND');
    const fresh = registry.request('owner-b');
    assert.equal(fresh.expiresAt, 7000);
    assert.equal(registry.pending().length, 1);
  });

  test('коллизия кодов повторно генерируется, а pending возвращает копии', () => {
    const codes = ['abcdefgh', ' ABCDEFGH ', 'qr234567'];
    const ids = ['id-1', 'id-2'];
    let codeIndex = 0;
    let idIndex = 0;
    const registry = new DebugHandoffRegistry({
      now: () => 100,
      generateCode: () => codes[codeIndex++] ?? 'zz234567',
      generateId: () => ids[idIndex++] ?? `id-${String(idIndex)}`,
    });
    const first = registry.request('owner-a');
    const second = registry.request('owner-b');
    assert.equal(first.code, 'ABCDEFGH');
    assert.equal(second.code, 'QR234567');
    assert.equal(second.id, 'id-2');
    const view = registry.pending();
    assert.deepStrictEqual(view.map(item => item.code), ['ABCDEFGH', 'QR234567']);
    (view[0] as { code: string }).code = 'MUTATED';
    assert.equal(registry.pending()[0].code, 'ABCDEFGH');
  });

  test('grant нормализует код, проверяет конфликты сеанса и владельца, отдаёт копии', () => {
    let now = 2000;
    const codes = ['AAAA2222', 'BBBB3333', 'CCCC4444'];
    let index = 0;
    const registry = new DebugHandoffRegistry({
      now: () => now,
      generateCode: () => codes[index++] ?? 'DDDD5555',
      generateId: () => `id-${String(index)}`,
    });
    const first = registry.request('owner-a');
    const second = registry.request('owner-b');
    const grant = registry.grant('  aaaa2222 ', 'session-1');
    assert.deepStrictEqual(grant, {
      requestId: first.id,
      ownerId: 'owner-a',
      sessionId: 'session-1',
      grantedAt: 2000,
    });
    assert.equal(registry.pending().some(item => item.code === first.code), false);
    rejectsWithCode(() => registry.grant(first.code, 'session-2'), 'HANDOFF_NOT_FOUND');
    rejectsWithCode(() => registry.grant(second.code, 'session-1'), 'HANDOFF_CONFLICT');
    assert.ok(registry.pending().some(item => item.code === second.code));
    const another = registry.request('owner-a');
    rejectsWithCode(() => registry.grant(another.code, 'session-3'), 'HANDOFF_CONFLICT');
    assert.ok(registry.pending().some(item => item.code === another.code));
    const sessionGrant = registry.grantForSession('session-1');
    assert.deepStrictEqual(sessionGrant, grant);
    (sessionGrant as { ownerId: string }).ownerId = 'MUTATED';
    assert.equal(registry.grantForSession('session-1')?.ownerId, 'owner-a');
    assert.equal(registry.grantForSession('missing'), undefined);
    rejectsWithCode(() => registry.grant('UNKNOWN1', 'session-4'), 'HANDOFF_NOT_FOUND');
    const next = registry.grant(second.code, 'session-2');
    assert.equal(next.ownerId, 'owner-b');
    now = 2001;
    assert.equal(registry.grantForSession('session-2')?.ownerId, 'owner-b');
  });

  test('истёкший код не выдаётся, revoke, revokeOwner и terminate очищают выдачи и заявки', () => {
    let now = 1000;
    let counter = 0;
    const registry = new DebugHandoffRegistry({
      ttlMs: 500,
      now: () => now,
      generateCode: () => `CODE${String(++counter).padStart(4, '0')}`,
      generateId: () => `id-${String(counter)}`,
    });
    const expired = registry.request('owner-expired');
    now = 1500;
    rejectsWithCode(() => registry.grant(expired.code, 'session-expired'), 'HANDOFF_NOT_FOUND');
    assert.deepStrictEqual(registry.pending(), []);
    const grantA = registry.grant(registry.request('owner-a').code, 'session-a');
    const grantB = registry.grant(registry.request('owner-b').code, 'session-b');
    const grantD = registry.grant(registry.request('owner-d').code, 'session-d');
    const pendingA = registry.request('owner-a');
    const pendingB = registry.request('owner-b');
    const revokedD = registry.revoke('session-d');
    assert.deepStrictEqual(revokedD, grantD);
    assert.equal(registry.grantForSession('session-d'), undefined);
    assert.equal(registry.revoke('session-d'), undefined);
    const revokedA = registry.revokeOwner('owner-a');
    assert.deepStrictEqual(revokedA, [grantA]);
    assert.equal(registry.pending().some(item => item.code === pendingA.code), false);
    assert.equal(registry.grantForSession('session-b')?.ownerId, 'owner-b');
    assert.ok(registry.pending().some(item => item.code === pendingB.code));
    const revokedB = registry.revokeOwner('owner-b');
    assert.deepStrictEqual(revokedB, [grantB]);
    assert.equal(registry.pending().some(item => item.code === pendingB.code), false);
    assert.equal(registry.grantForSession('session-b'), undefined);
    const grantC = registry.grant(registry.request('owner-c').code, 'session-c');
    assert.equal(grantC.ownerId, 'owner-c');
    registry.terminate('session-c');
    assert.equal(registry.grantForSession('session-c'), undefined);
    registry.terminate('session-unknown');
    assert.deepStrictEqual(registry.revokeOwner('owner-b'), []);
    assert.deepStrictEqual(registry.revokeOwner('owner-unknown'), []);
  });

  test('исчерпание попыток генерации уникального кода отвергается', () => {
    const registry = new DebugHandoffRegistry({
      generateCode: () => 'SAMESAME',
      generateId: () => 'same-id',
    });
    registry.request('owner-a');
    assert.throws(() => registry.request('owner-b'), /уникальный код/);
    assert.equal(registry.pending().length, 1);
  });
});
