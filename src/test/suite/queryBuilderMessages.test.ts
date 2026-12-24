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
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'ready' }), { type: 'ready' });
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'cancel' }), { type: 'cancel' });
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'requestTableFields', table: 'Справочник.Т' }),
      { type: 'requestTableFields', table: 'Справочник.Т' }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'expressionErrors', errors: ['Ожидалось выражение.'] }),
      { type: 'expressionErrors', errors: ['Ожидалось выражение.'] }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'expressionErrors', errors: [] }),
      { type: 'expressionErrors', errors: [] }
    );
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'documentPending' }),
      { type: 'documentPending' }
    );
    const document = validDocument();
    const update = parseQueryBuilderUiMessage({ type: 'update', document });
    if (update?.type !== 'update') {
      assert.fail('Ожидалось сообщение update');
    }
    assert.deepStrictEqual(update.document, document);
    const confirm = parseQueryBuilderUiMessage({ type: 'confirm', document });
    if (confirm?.type !== 'confirm') {
      assert.fail('Ожидалось сообщение confirm');
    }
    assert.deepStrictEqual(confirm.document, document);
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
      { type: 'unknown' },
      { type: 'requestTableFields' },
      { type: 'requestTableFields', table: '   ' },
      { type: 'requestTableFields', table: 1 },
      { type: 'expressionErrors' },
      { type: 'expressionErrors', errors: 'нет' },
      { type: 'expressionErrors', errors: [1] },
      { type: 'expressionErrors', errors: [''] },
      { type: 'expressionErrors', errors: ['   '] },
      { type: 'expressionErrors', errors: [], extra: true },
      { type: 'documentPending', extra: true },
      { type: 'documentPending', document: validDocument() },
      { type: 'ready', extra: true },
      { type: 'cancel', extra: true },
      { type: 'requestTableFields', table: 'Т', extra: true },
      { type: 'update' },
      { type: 'update', document: null },
      { type: 'update', document: validDocument(), extra: true },
      { type: 'update', document: { statements: 'нет' } },
      { type: 'confirm', document: null },
      { type: 'confirm', document: [], extra: true },
      { type: 'confirm', document: validDocument(), extra: true },
    ]) {
      assert.strictEqual(parseQueryBuilderUiMessage(raw), undefined, JSON.stringify(raw));
    }
    assert.strictEqual(parseQueryDocumentDto(null), undefined);
  });
});
