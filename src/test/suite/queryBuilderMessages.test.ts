import * as assert from 'assert';
import {
  parseQueryBuilderUiMessage,
  parseQueryDocumentDto,
} from '../../ui/views/queryBuilder/queryBuilderMessages';
import { parseQueryBuilderUiMessage as parseStrictMessage } from '../../ui/views/queryBuilder/queryDocumentMessageParser';
import type { QueryDocument } from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';

function validDocument(): QueryDocument {
  const result = parseQueryDocument(
    '// ведёт\nВЫБРАТЬ Т.Код КАК Код ИЗ Справочник.Т КАК Т ГДЕ Т.Код = &Код;'
  );
  if (!result.ok) {
    assert.fail(result.reason);
  }
  return result.document;
}

suite('Конструктор запросов 1С: протокол webview (#256, #328)', () => {
  test('валидные сообщения панели с QueryDocument', () => {
    assert.strictEqual(parseQueryBuilderUiMessage, parseStrictMessage);
    const sessionId = 7;
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'ready', sessionId }),
      { type: 'ready', sessionId }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'cancel', sessionId }),
      { type: 'cancel', sessionId }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'requestTableFields', sessionId, table: 'Справочник.Т' }),
      { type: 'requestTableFields', sessionId, table: 'Справочник.Т' }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'expressionErrors', sessionId, errors: ['Ожидалось выражение.'] }),
      { type: 'expressionErrors', sessionId, errors: ['Ожидалось выражение.'] }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'expressionErrors', sessionId, errors: [] }),
      { type: 'expressionErrors', sessionId, errors: [] }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'documentPending', sessionId }),
      { type: 'documentPending', sessionId }
    );
    const document = validDocument();
    const update = parseQueryBuilderUiMessage({ type: 'update', sessionId, document });
    if (update?.type !== 'update') {
      assert.fail('Ожидалось сообщение update');
    }
    assert.deepStrictEqual(update.document, document);
    assert.strictEqual(update.sessionId, sessionId);
    const confirm = parseQueryBuilderUiMessage({ type: 'confirm', sessionId, document });
    if (confirm?.type !== 'confirm') {
      assert.fail('Ожидалось сообщение confirm');
    }
    assert.deepStrictEqual(confirm.document, document);
    assert.strictEqual(confirm.sessionId, sessionId);
    assert.deepStrictEqual(parseQueryDocumentDto(JSON.parse(JSON.stringify(document))), document);
    assert.deepStrictEqual(
      parseQueryDocumentDto({ statements: [], trailingComments: [] }),
      { statements: [], trailingComments: [] }
    );

    const packageResult = parseQueryDocument([
      '// пакет',
      'ВЫБРАТЬ Т.Код ПОМЕСТИТЬ Вт ИЗ Справочник.Т КАК Т;',
      'ВЫБРАТЬ * ИЗ Вт ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1;',
      'УНИЧТОЖИТЬ Вт',
    ].join('\n'));
    if (!packageResult.ok) {
      assert.fail(packageResult.reason);
    }
    const packageMessage = parseQueryBuilderUiMessage({
      type: 'confirm',
      sessionId,
      document: packageResult.document,
    });
    if (packageMessage?.type !== 'confirm') {
      assert.fail('Ожидалось сообщение confirm пакета');
    }
    assert.deepStrictEqual(packageMessage.document, packageResult.document);
  });

  test('мусорные сообщения и неверные поля таблиц отбрасываются', () => {
    for (const raw of [
      null,
      'ready',
      42,
      [],
      {},
      { type: 'unknown', sessionId: 1 },
      { type: 'ready' },
      { type: 'ready', sessionId: 0 },
      { type: 'ready', sessionId: 1.5 },
      { type: 'ready', sessionId: '1' },
      { type: 'cancel' },
      { type: 'requestTableFields' },
      { type: 'requestTableFields', sessionId: 1 },
      { type: 'requestTableFields', sessionId: 1, table: '   ' },
      { type: 'requestTableFields', sessionId: 1, table: 1 },
      { type: 'expressionErrors' },
      { type: 'expressionErrors', sessionId: 1 },
      { type: 'expressionErrors', sessionId: 1, errors: 'нет' },
      { type: 'expressionErrors', sessionId: 1, errors: [1] },
      { type: 'expressionErrors', sessionId: 1, errors: [''] },
      { type: 'expressionErrors', sessionId: 1, errors: ['   '] },
      { type: 'expressionErrors', sessionId: 1, errors: [], extra: true },
      { type: 'documentPending' },
      { type: 'documentPending', sessionId: 1, extra: true },
      { type: 'documentPending', sessionId: 1, document: validDocument() },
      { type: 'ready', sessionId: 1, extra: true },
      { type: 'cancel', sessionId: 1, extra: true },
      { type: 'requestTableFields', sessionId: 1, table: 'Т', extra: true },
      { type: 'update' },
      { type: 'update', sessionId: 1 },
      { type: 'update', sessionId: 1, document: null },
      { type: 'update', sessionId: 1, document: validDocument(), extra: true },
      { type: 'update', sessionId: 1, document: { statements: 'нет' } },
      { type: 'confirm', sessionId: 1, document: null },
      { type: 'confirm', sessionId: 1, document: [], extra: true },
      { type: 'confirm', sessionId: 1, document: validDocument(), extra: true },
    ]) {
      assert.strictEqual(parseQueryBuilderUiMessage(raw), undefined, JSON.stringify(raw));
    }
    assert.strictEqual(parseQueryDocumentDto(null), undefined);
  });
});
