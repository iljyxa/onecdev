import * as assert from 'assert';
import { parseSkdEditorUiMessage } from '../../domain/skd/SkdEditorProtocol';

suite('Протокол webview визуального редактора СКД (#431)', () => {
  test('некорректные сообщения отклоняются', () => {
    for (const raw of [undefined, null, 'ready', 42, [], {}, { type: 1 }, { type: 'unknown' }, { type: 'unknown', sessionId: 1 }, { type: 'undo' }]) {
      assert.strictEqual(parseSkdEditorUiMessage(raw), undefined, JSON.stringify(raw));
    }
  });

  test('ready принимает отсутствующий и корректный sessionId, отклоняет битый', () => {
    assert.deepStrictEqual(parseSkdEditorUiMessage({ type: 'ready' }), { type: 'ready' });
    assert.deepStrictEqual(parseSkdEditorUiMessage({ type: 'ready', sessionId: 0 }), { type: 'ready', sessionId: 0 });
    for (const sessionId of ['1', 1.5, -1]) {
      assert.strictEqual(parseSkdEditorUiMessage({ type: 'ready', sessionId }), undefined);
    }
  });

  test('команды undo/redo/save/revert требуют числовой sessionId', () => {
    for (const type of ['undo', 'redo', 'save', 'revert'] as const) {
      assert.deepStrictEqual(parseSkdEditorUiMessage({ type, sessionId: 5 }), { type, sessionId: 5 });
      assert.strictEqual(parseSkdEditorUiMessage({ type }), undefined);
    }
  });

  test('applyEdit: обязательные поля и необязательные dataSet/variant/index', () => {
    assert.deepStrictEqual(
      parseSkdEditorUiMessage({ type: 'applyEdit', sessionId: 3, operation: 'add-field', value: 'Поле: string' }),
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: 'Поле: string' }
    );
    assert.deepStrictEqual(
      parseSkdEditorUiMessage({
        type: 'applyEdit',
        sessionId: 3,
        operation: 'modify-filter',
        value: 'Поле = 1',
        dataSet: 'Набор',
        variant: 'Основной',
        index: 0,
      }),
      {
        type: 'applyEdit',
        sessionId: 3,
        operation: 'modify-filter',
        value: 'Поле = 1',
        dataSet: 'Набор',
        variant: 'Основной',
        index: 0,
      }
    );
    const invalid: unknown[] = [
      { type: 'applyEdit', sessionId: 3, operation: '', value: '' },
      { type: 'applyEdit', sessionId: 3, operation: '   ', value: '' },
      { type: 'applyEdit', sessionId: 3, operation: 1, value: '' },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field' },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: 1 },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: '', dataSet: 1 },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: '', variant: 1 },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: '', index: '1' },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: '', index: 1.5 },
      { type: 'applyEdit', sessionId: 3, operation: 'add-field', value: '', index: -1 },
    ];
    for (const raw of invalid) {
      assert.strictEqual(parseSkdEditorUiMessage(raw), undefined, JSON.stringify(raw));
    }
  });
});
