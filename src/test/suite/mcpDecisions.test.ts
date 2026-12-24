import * as assert from 'assert';
import {
  isMcpDecision,
  type McpDecision,
  type McpDecisionKind,
} from '../../domain/McpDecisions';

const KINDS: readonly McpDecisionKind[] = [
  'confirmation',
  'conflict-resolution',
  'full-sync-fallback',
  'agent-question',
  'state-changed',
];

function minimalDecision(kind: McpDecisionKind): McpDecision {
  return {
    kind,
    reason: 'причина',
    message: 'сообщение',
    options: ['continue'],
    required: true,
  };
}

suite('McpDecisions: контракт структурированных решений', () => {
  for (const kind of KINDS) {
    test(`isMcpDecision принимает минимальное решение kind=${kind} и переживает сериализацию`, () => {
      const decision = minimalDecision(kind);
      assert.strictEqual(isMcpDecision(decision), true);

      const restored: unknown = JSON.parse(JSON.stringify(decision));
      assert.strictEqual(isMcpDecision(restored), true);
      assert.deepStrictEqual(restored, decision);
    });
  }

  test('isMcpDecision принимает options=[], required=false, data и continueWith', () => {
    const decision: McpDecision = {
      kind: 'conflict-resolution',
      reason: 'конфликт версий',
      message: 'Выберите действие для файла',
      options: [],
      required: false,
      data: {
        conflict: {
          path: 'Catalogs/Товары.xml',
          localHash: 'aaa',
          repositoryHash: 'bbb',
        },
        writable: true,
      },
      continueWith: {
        tool: 'onecdev_repository_update',
        arguments: {
          path: 'Catalogs/Товары.xml',
          conflictDecisionId: 'decision-1',
          conflictResolution: 'replace',
          nested: { values: [1, 'два', null] },
        },
      },
    };

    assert.strictEqual(isMcpDecision(decision), true);

    const restored: unknown = JSON.parse(JSON.stringify(decision));
    assert.strictEqual(isMcpDecision(restored), true);
    assert.deepStrictEqual(restored, decision);
  });

  test('isMcpDecision принимает пустые аргументы continueWith', () => {
    const decision: McpDecision = {
      ...minimalDecision('full-sync-fallback'),
      options: ['full-sync', 'cancel'],
      continueWith: { tool: 'onecdev_import_configurations', arguments: {} },
    };

    assert.strictEqual(isMcpDecision(decision), true);
  });

  test('isMcpDecision отклоняет значения, не являющиеся объектом решения', () => {
    for (const value of [undefined, null, 'решение', 42, true, [], () => undefined]) {
      assert.strictEqual(isMcpDecision(value), false);
    }
  });

  test('isMcpDecision отклоняет неизвестный или отсутствующий kind', () => {
    const base = minimalDecision('confirmation') as unknown as Record<string, unknown>;
    assert.strictEqual(isMcpDecision({ ...base, kind: undefined }), false);
    assert.strictEqual(isMcpDecision({ ...base, kind: 'unknown' }), false);
    assert.strictEqual(isMcpDecision({ ...base, kind: 1 }), false);
  });

  test('isMcpDecision отклоняет неверные reason/message/options/required', () => {
    const base = minimalDecision('agent-question') as unknown as Record<string, unknown>;
    assert.strictEqual(isMcpDecision({ ...base, reason: undefined }), false);
    assert.strictEqual(isMcpDecision({ ...base, reason: 1 }), false);
    assert.strictEqual(isMcpDecision({ ...base, message: undefined }), false);
    assert.strictEqual(isMcpDecision({ ...base, message: false }), false);
    assert.strictEqual(isMcpDecision({ ...base, options: undefined }), false);
    assert.strictEqual(isMcpDecision({ ...base, options: 'continue' }), false);
    assert.strictEqual(isMcpDecision({ ...base, options: ['continue', 2] }), false);
    assert.strictEqual(isMcpDecision({ ...base, options: ['continue', null] }), false);
    assert.strictEqual(isMcpDecision({ ...base, required: undefined }), false);
    assert.strictEqual(isMcpDecision({ ...base, required: 'true' }), false);
  });

  test('isMcpDecision отклоняет неверные data и continueWith', () => {
    const base = minimalDecision('state-changed') as unknown as Record<string, unknown>;
    assert.strictEqual(isMcpDecision({ ...base, data: null }), false);
    assert.strictEqual(isMcpDecision({ ...base, data: [] }), false);
    assert.strictEqual(isMcpDecision({ ...base, data: 'строка' }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: null }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: [] }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: 'tool' }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: { tool: 'x' } }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: { tool: 1, arguments: {} } }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: { tool: 'x', arguments: null } }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: { tool: 'x', arguments: [] } }), false);
    assert.strictEqual(isMcpDecision({ ...base, continueWith: { tool: 'x', arguments: 'a=1' } }), false);
  });
});
