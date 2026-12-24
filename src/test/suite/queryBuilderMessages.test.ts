import * as assert from 'assert';
import { parseQueryBuilderUiMessage } from '../../ui/views/queryBuilder/queryBuilderMessages';

function validModel(): Record<string, unknown> {
  return {
    distinct: false,
    select: [
      { expression: 'Т.Ссылка', alias: 'Ссылка' },
      { expression: 'Т.Количество', aggregate: 'СУММА' },
      { expression: 'Т.Цена' },
    ],
    from: { table: 'Справочник.Т', alias: 'Т' },
    joins: [
      { kind: 'left', source: { table: 'Справочник.У' }, condition: 'Т.А = У.А' },
    ],
    where: 'Т.А = &А',
    groupBy: ['Т.Ссылка'],
    having: '',
    orderBy: [
      { expression: 'Т.Ссылка' },
      { expression: 'Т.Цена', direction: 'desc' },
    ],
    autoOrder: false,
    trailingSemicolon: false,
  };
}

function withField(name: string, value: unknown): Record<string, unknown> {
  return { ...validModel(), [name]: value };
}

suite('Конструктор запросов 1С: протокол webview (#256)', () => {
  test('валидные сообщения панели', () => {
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'ready' }), { type: 'ready' });
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'cancel' }), { type: 'cancel' });
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'requestTableFields', table: 'Справочник.Т' }),
      { type: 'requestTableFields', table: 'Справочник.Т' }
    );
    const update = parseQueryBuilderUiMessage({ type: 'update', model: validModel() });
    assert.strictEqual(update?.type, 'update');
    const confirm = parseQueryBuilderUiMessage({ type: 'confirm', model: validModel() });
    if (confirm?.type !== 'confirm') {
      assert.fail('Ожидалось сообщение confirm');
    }
    assert.strictEqual(confirm.model.select[0].alias, 'Ссылка');
    assert.strictEqual(confirm.model.select[1].aggregate, 'СУММА');
    assert.strictEqual(confirm.model.from?.alias, 'Т');
    assert.strictEqual(confirm.model.joins[0].source.alias, undefined);
    assert.strictEqual(confirm.model.orderBy[0].direction, undefined);
    assert.strictEqual(confirm.model.orderBy[1].direction, 'desc');
    const withSemicolon = parseQueryBuilderUiMessage({
      type: 'update',
      model: withField('trailingSemicolon', true),
    });
    if (withSemicolon?.type !== 'update') {
      assert.fail('Ожидалось сообщение update с завершающей ;');
    }
    assert.strictEqual(withSemicolon.model.trailingSemicolon, true);
    const nullFrom = parseQueryBuilderUiMessage({ type: 'update', model: withField('from', null) });
    if (nullFrom?.type !== 'update') {
      assert.fail('Ожидалось сообщение update');
    }
    assert.strictEqual(nullFrom.model.from, null);
    const asc = parseQueryBuilderUiMessage({
      type: 'update',
      model: withField('orderBy', [{ expression: 'А', direction: 'asc' }]),
    });
    if (asc?.type !== 'update') {
      assert.fail('Ожидалось сообщение update');
    }
    assert.strictEqual(asc.model.orderBy[0].direction, 'asc');
    const emptyAlias = parseQueryBuilderUiMessage({
      type: 'update',
      model: withField('select', [{ expression: 'А' }]),
    });
    if (emptyAlias?.type !== 'update') {
      assert.fail('Ожидалось сообщение update');
    }
    assert.strictEqual(emptyAlias.model.select[0].aggregate, undefined);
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
      { type: 'update' },
      { type: 'confirm', model: null },
    ]) {
      assert.strictEqual(parseQueryBuilderUiMessage(raw), undefined, JSON.stringify(raw));
    }
  });

  test('строгая проверка модели запроса', () => {
    const invalidModels: readonly unknown[] = [
      null,
      [],
      withField('distinct', 'да'),
      withField('select', 'не массив'),
      withField('select', [null]),
      withField('select', [{}]),
      withField('select', [{ expression: 'А', alias: 1 }]),
      withField('select', [{ expression: 'А', aggregate: 1 }]),
      withField('select', [{ expression: 'А', aggregate: 'НЕИЗВЕСТНО' }]),
      withField('from', { table: 1 }),
      withField('from', { table: 'Т', alias: 1 }),
      withField('joins', 'не массив'),
      withField('joins', [null]),
      withField('joins', [{ kind: 'cross', source: { table: 'У' }, condition: 'А=Б' }]),
      withField('joins', [{ kind: 'left', source: null, condition: 'А=Б' }]),
      withField('joins', [{ kind: 'left', source: { table: 'У' }, condition: 1 }]),
      withField('where', 1),
      withField('groupBy', 'не массив'),
      withField('groupBy', [1]),
      withField('having', 1),
      withField('orderBy', 'не массив'),
      withField('orderBy', [null]),
      withField('orderBy', [{ expression: 1 }]),
      withField('orderBy', [{ expression: 'А', direction: 1 }]),
      withField('orderBy', [{ expression: 'А', direction: 'вверх' }]),
      withField('autoOrder', 'нет'),
      withField('trailingSemicolon', 'нет'),
    ];
    for (const model of invalidModels) {
      assert.strictEqual(
        parseQueryBuilderUiMessage({ type: 'update', model }),
        undefined,
        JSON.stringify(model)
      );
    }
  });
});
