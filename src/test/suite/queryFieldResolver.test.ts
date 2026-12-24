import * as assert from 'assert';
import type {
  QueryDocument,
  QueryExpression,
  QuerySelectBranch,
  QuerySelectQuery,
  QuerySelectItem,
  QueryTableSource,
} from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import {
  collectQueryMetadataTables,
  inferQuerySelectItemName,
  resolveQueryDocumentFields,
} from '../../domain/query/QueryFieldResolver';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source} (${result.reason})`);
  }
  return result.document;
}

function tableSource(table: string, alias = 'И'): QueryTableSource {
  return { kind: 'table', table, alias };
}

function minimalQuery(table?: string): QuerySelectQuery {
  const source = table === undefined ? null : { source: tableSource(table), joins: [] };
  return {
    head: {
      distinct: false,
      select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '1' } }],
      from: source,
      groupBy: [],
    },
    unions: [],
    orderBy: [],
    autoOrder: false,
  };
}

function subquery(table: string): QueryExpression {
  return { kind: 'subquery', query: minimalQuery(table) };
}

function name(part: string): QueryExpression {
  return { kind: 'name', parts: [part] };
}

function fullQuery(): QuerySelectQuery {
  const head: QuerySelectBranch = {
    distinct: false,
    select: [
      { expression: { kind: 'literal', literalKind: 'number', raw: '1' } },
      { expression: { kind: 'parameter', name: 'П' } },
      { expression: name('Т.А') },
      { expression: { kind: 'unary', operator: '-', operand: subquery('Справочник.Один') } },
      {
        expression: {
          kind: 'binary',
          operator: '+',
          left: { kind: 'paren', expression: subquery('Справочник.Два') },
          right: { kind: 'literal', literalKind: 'number', raw: '2' },
        },
      },
      {
        expression: {
          kind: 'between',
          value: name('Т.А'),
          low: subquery('Справочник.Три'),
          high: { kind: 'literal', literalKind: 'number', raw: '9' },
          negated: false,
        },
      },
      {
        expression: {
          kind: 'in',
          value: name('Т.А'),
          target: { items: [subquery('Справочник.Четыре'), name('Т.Б')] },
          hierarchy: false,
          negated: false,
        },
      },
      {
        expression: {
          kind: 'in',
          value: name('Т.А'),
          target: minimalQuery('Справочник.Пять'),
          hierarchy: false,
          negated: true,
        },
      },
      {
        expression: {
          kind: 'like',
          value: name('Т.А'),
          pattern: subquery('Справочник.Шесть'),
          negated: false,
        },
      },
      {
        expression: {
          kind: 'isNull',
          value: subquery('Справочник.Семь'),
          negated: true,
        },
      },
      {
        expression: {
          kind: 'cast',
          value: subquery('Справочник.Восемь'),
          type: { parts: ['СТРОКА'], parameters: ['10'] },
        },
      },
      {
        expression: {
          kind: 'case',
          operand: subquery('Справочник.Девять'),
          branches: [
            {
              when: subquery('Справочник.Десять'),
              then: { kind: 'literal', literalKind: 'number', raw: '1' },
            },
          ],
          otherwise: subquery('Справочник.Одиннадцать'),
        },
      },
      {
        expression: {
          kind: 'case',
          branches: [
            {
              when: { kind: 'literal', literalKind: 'number', raw: '1' },
              then: name('Т.А'),
            },
          ],
        },
      },
      {
        expression: {
          kind: 'call',
          name: 'ЕСТЬNULL',
          distinct: false,
          star: false,
          arguments: [subquery('Справочник.Двенадцать'), name('Т.А')],
        },
      },
      { expression: subquery('Справочник.Тринадцать') },
      {
        expression: {
          kind: 'paren',
          expression: subquery('Справочник.Четырнадцать'),
        },
      },
    ],
    from: {
      source: {
        kind: 'table',
        table: 'Справочник.Источник',
        parameters: [null, subquery('Справочник.Парам')],
        alias: 'И',
      },
      joins: [
        {
          kind: 'inner',
          source: { kind: 'subquery', query: minimalQuery('Справочник.Соединение'), alias: 'С' },
          condition: subquery('Справочник.Условие'),
        },
        {
          kind: 'left',
          source: tableSource('Справочник.Источник'),
          condition: { kind: 'isNull', value: name('Т.А'), negated: false },
        },
        {
          kind: 'cross',
          source: tableSource('Справочник.Крест'),
        },
      ],
    },
    where: subquery('Справочник.Где'),
    groupBy: [subquery('Справочник.Групп')],
    having: subquery('Справочник.Имеющие'),
  };
  return {
    head,
    unions: [{ all: false, branch: minimalQuery('Справочник.Объединение').head }],
    orderBy: [{ expression: subquery('Справочник.Сортировка') }],
    autoOrder: false,
    totals: {
      aggregates: [
        {
          expression: {
            kind: 'call',
            name: 'СУММА',
            distinct: false,
            star: false,
            arguments: [subquery('Справочник.ИтогАгр')],
          },
        },
      ],
      groupBy: [
        { kind: 'overall' },
        { kind: 'field', expression: subquery('Справочник.ИтогГрупп'), hierarchy: 'none' },
      ],
    },
  };
}

suite('Конструктор запросов 1С: сбор таблиц документа (#328)', () => {
  test('рекурсивно собирает квалифицированные таблицы без дублей и ВТ', () => {
    const document: QueryDocument = {
      statements: [
        { kind: 'select', query: fullQuery(), terminated: true },
        {
          kind: 'select',
          query: {
            head: {
              distinct: false,
              select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '1' } }],
              from: { source: tableSource('  Справочник.Пробел  '), joins: [] },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
          terminated: true,
        },
        { kind: 'select', query: minimalQuery('Вт'), terminated: false },
        { kind: 'drop', table: 'Вт', terminated: false },
      ],
    };
    assert.deepStrictEqual(collectQueryMetadataTables(document), [
      'Справочник.Один',
      'Справочник.Два',
      'Справочник.Три',
      'Справочник.Четыре',
      'Справочник.Пять',
      'Справочник.Шесть',
      'Справочник.Семь',
      'Справочник.Восемь',
      'Справочник.Девять',
      'Справочник.Десять',
      'Справочник.Одиннадцать',
      'Справочник.Двенадцать',
      'Справочник.Тринадцать',
      'Справочник.Четырнадцать',
      'Справочник.Источник',
      'Справочник.Парам',
      'Справочник.Соединение',
      'Справочник.Условие',
      'Справочник.Крест',
      'Справочник.Где',
      'Справочник.Групп',
      'Справочник.Имеющие',
      'Справочник.Объединение',
      'Справочник.Сортировка',
      'Справочник.ИтогАгр',
      'Справочник.ИтогГрупп',
      'Справочник.Пробел',
    ]);
  });

  test('пустой документ и документ без таблиц дают пустой список', () => {
    assert.deepStrictEqual(collectQueryMetadataTables({ statements: [] }), []);
    assert.deepStrictEqual(
      collectQueryMetadataTables({
        statements: [{ kind: 'select', query: minimalQuery(), terminated: false }],
      }),
      []
    );
  });
});

const metadataFields = {
  'Справочник.Товары': [
    { name: 'Код', synonym: 'Код товара', type: 'Строка' },
    { name: 'Наименование' },
  ],
  'Справочник.Склады': [
    { name: 'Товар' },
    { name: 'Поле', type: 'Число' },
  ],
  'Справочник.Прочее': [{ name: 'В' }],
  'РегистрНакопления.ТоварыНаСкладах.Остатки': [
    { name: 'Товар', type: 'Справочник.Товары' },
    { name: 'КоличествоОстаток', type: 'Число' },
  ],
  'РегистрСведений.Курсы.СрезПоследних': [{ name: 'Валюта' }, { name: 'Курс', type: 'Число' }],
} as const;

suite('Конструктор запросов 1С: резолвер полей ВТ, подзапросов и таблиц (#328, этап 6)', () => {
  test('inferQuerySelectItemName: псевдоним, имя, квалифицированное имя, вызов и пустые случаи', () => {
    const literal: QueryExpression = { kind: 'literal', literalKind: 'number', raw: '1' };
    const call: QueryExpression = {
      kind: 'call',
      name: 'КОЛИЧЕСТВО',
      distinct: false,
      star: true,
      arguments: [],
    };
    const name = (parts: readonly string[]): QuerySelectItem => ({
      expression: { kind: 'name', parts },
    });
    assert.strictEqual(inferQuerySelectItemName({ expression: literal, alias: ' Псевдоним ' }), 'Псевдоним');
    assert.strictEqual(inferQuerySelectItemName({ expression: literal, alias: '  ' }), undefined);
    assert.strictEqual(inferQuerySelectItemName(name(['Поле'])), 'Поле');
    assert.strictEqual(inferQuerySelectItemName(name(['Т', 'Поле'])), 'Поле');
    assert.strictEqual(inferQuerySelectItemName(name(['*'])), undefined);
    assert.strictEqual(inferQuerySelectItemName(name(['Т', '*'])), undefined);
    assert.strictEqual(inferQuerySelectItemName(name([])), undefined);
    assert.strictEqual(inferQuerySelectItemName({ expression: call }), 'КОЛИЧЕСТВО');
    assert.strictEqual(
      inferQuerySelectItemName({
        expression: { kind: 'call', name: '', distinct: false, star: false, arguments: [] },
      }),
      undefined
    );
    assert.strictEqual(inferQuerySelectItemName({ expression: literal }), undefined);
  });

  test('пустой документ и документ без источников', () => {
    assert.deepStrictEqual(resolveQueryDocumentFields({ statements: [] }, { metadataFields }), {
      tempTables: {},
      statementSources: [],
    });
    assert.deepStrictEqual(
      resolveQueryDocumentFields(
        {
          statements: [
            { kind: 'select', query: minimalQuery(), terminated: false },
            { kind: 'drop', table: 'Вт', terminated: false },
          ],
        },
        { metadataFields }
      ),
      {
        tempTables: {},
        statementSources: [
          { head: [], unions: [] },
          { head: [], unions: [] },
        ],
      }
    );
  });

  test('ВТ из ПОМЕСТИТЬ: псевдонимы, имена, вызовы, известные/неизвестные *, использование и соединения', () => {
    const document = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Код КАК Код,',
      '\tТ.Наименование,',
      '\tКОЛИЧЕСТВО(*) КАК Кол,',
      '\t"x" КАК Стр,',
      '\t1',
      'ПОМЕСТИТЬ Вт',
      'ИЗ Справочник.Товары КАК Т',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Склады КАК Ск ПО Т.Код = Ск.Товар',
      ';',
      'ВЫБРАТЬ',
      '\tВт.Код,',
      '\tП.Поле',
      'ИЗ Вт КАК Вр',
      'ЛЕВОЕ СОЕДИНЕНИЕ (ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск) КАК П ПО Вр.Код = П.Поле',
      ';',
      'УНИЧТОЖИТЬ Вт',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(result.tempTables, {
      Вт: [
        { name: 'Код', synonym: 'Код товара', type: 'Строка' },
        { name: 'Наименование' },
        { name: 'Кол' },
        { name: 'Стр' },
      ],
    });
    assert.strictEqual(result.statementSources.length, 3);
    assert.deepStrictEqual(result.statementSources[2], { head: [], unions: [] });
    assert.deepStrictEqual(result.statementSources[0], {
      head: [
        {
          alias: 'Т',
          table: 'Справочник.Товары',
          fields: [
            {
              name: 'Код',
              synonym: 'Код товара',
              type: 'Строка',
              qualifiedName: 'Т.Код',
              origin: 'metadata',
            },
            { name: 'Наименование', qualifiedName: 'Т.Наименование', origin: 'metadata' },
          ],
        },
        {
          alias: 'Ск',
          table: 'Справочник.Склады',
          fields: [
            { name: 'Товар', qualifiedName: 'Ск.Товар', origin: 'metadata' },
            { name: 'Поле', type: 'Число', qualifiedName: 'Ск.Поле', origin: 'metadata' },
          ],
        },
      ],
      unions: [],
    });
    assert.deepStrictEqual(result.statementSources[1], {
      head: [
        {
          alias: 'Вр',
          table: 'Вт',
          fields: [
            {
              name: 'Код',
              synonym: 'Код товара',
              type: 'Строка',
              qualifiedName: 'Вр.Код',
              origin: 'temp',
            },
            { name: 'Наименование', qualifiedName: 'Вр.Наименование', origin: 'temp' },
            { name: 'Кол', qualifiedName: 'Вр.Кол', origin: 'temp' },
            { name: 'Стр', qualifiedName: 'Вр.Стр', origin: 'temp' },
          ],
        },
        {
          alias: 'П',
          table: '',
          fields: [{ name: 'Поле', type: 'Число', qualifiedName: 'П.Поле', origin: 'subquery' }],
        },
      ],
      unions: [],
    });
  });

  test('раскрытие * по известным и неизвестным полям, квалифицированная звёздочка и подзапрос', () => {
    const document = parseOk([
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтЗвёзды ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ * ИЗ ВтЗвёзды КАК Вр;',
      'ВЫБРАТЬ Ск.* ПОМЕСТИТЬ ВтЧасть ИЗ Справочник.Склады КАК Ск;',
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтНеизвестная ИЗ Справочник.Неизвестная КАК Неизв;',
      'ВЫБРАТЬ * ИЗ (ВЫБРАТЬ * ИЗ Справочник.Товары КАК Т) КАК П;',
      'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК ПустойПодзапрос',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(result.tempTables['ВтЗвёзды'], [
      { name: 'Код', synonym: 'Код товара', type: 'Строка' },
      { name: 'Наименование' },
    ]);
    assert.deepStrictEqual(result.tempTables['ВтЧасть'], [{ name: 'Товар' }, { name: 'Поле', type: 'Число' }]);
    assert.deepStrictEqual(result.tempTables['ВтНеизвестная'], [{ name: '*' }]);
    assert.deepStrictEqual(result.statementSources[1].head, [
      {
        alias: 'Вр',
        table: 'ВтЗвёзды',
        fields: [
          {
            name: 'Код',
            synonym: 'Код товара',
            type: 'Строка',
            qualifiedName: 'Вр.Код',
            origin: 'temp',
          },
          { name: 'Наименование', qualifiedName: 'Вр.Наименование', origin: 'temp' },
        ],
      },
    ]);
    assert.deepStrictEqual(result.statementSources[4].head, [
      {
        alias: 'П',
        table: '',
        fields: [
          { name: 'Код', synonym: 'Код товара', type: 'Строка', qualifiedName: 'П.Код', origin: 'subquery' },
          { name: 'Наименование', qualifiedName: 'П.Наименование', origin: 'subquery' },
        ],
      },
    ]);
    assert.deepStrictEqual(result.statementSources[5].head, [
      { alias: 'ПустойПодзапрос', table: '', fields: [] },
    ]);
  });

  test('вложенные подзапросы, объединения без смешивания полей и пустые/безымянные источники', () => {
    const nested = parseOk([
      'ВЫБРАТЬ П.Поле',
      'ИЗ (ВЫБРАТЬ П2.Поле ИЗ (ВЫБРАТЬ Т.Код КАК Поле ИЗ Справочник.Товары КАК Т) КАК П2) КАК П',
    ].join('\n'));
    assert.deepStrictEqual(resolveQueryDocumentFields(nested, { metadataFields }).statementSources[0].head, [
      {
        alias: 'П',
        table: '',
        fields: [
          {
            name: 'Поле',
            synonym: 'Код товара',
            type: 'Строка',
            qualifiedName: 'П.Поле',
            origin: 'subquery',
          },
        ],
      },
    ]);

    const union = parseOk([
      'ВЫБРАТЬ Т.Код ПОМЕСТИТЬ ВтИзОбъединения ИЗ Справочник.Товары КАК Т',
      'ОБЪЕДИНИТЬ ВСЕ',
      'ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск;',
      'ВЫБРАТЬ * ИЗ ВтИзОбъединения;',
      'ВЫБРАТЬ О.В ИЗ Справочник.Прочее КАК О',
    ].join('\n'));
    const unionResult = resolveQueryDocumentFields(union, { metadataFields });
    assert.deepStrictEqual(unionResult.tempTables['ВтИзОбъединения'], [
      { name: 'Код', synonym: 'Код товара', type: 'Строка' },
    ]);
    assert.deepStrictEqual(
      unionResult.statementSources[0].head.map((source) => [source.alias, source.table]),
      [['Т', 'Справочник.Товары']]
    );
    assert.deepStrictEqual(
      unionResult.statementSources[0].unions.map((branch) =>
        branch.map((source) => [source.alias, source.table])
      ),
      [[['Ск', 'Справочник.Склады']]]
    );
    assert.deepStrictEqual(
      unionResult.statementSources[1].head.map((source) => [source.alias, source.table]),
      [['ВтИзОбъединения', 'ВтИзОбъединения']]
    );
    assert.deepStrictEqual(unionResult.statementSources[1].unions, []);
    assert.deepStrictEqual(
      unionResult.statementSources[2].head.map((source) => [source.alias, source.table]),
      [['О', 'Справочник.Прочее']]
    );

    const manual: QueryDocument = {
      statements: [
        {
          kind: 'select',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '1' } }],
              from: {
                source: { kind: 'table', table: '   ' },
                joins: [
                  {
                    kind: 'inner',
                    source: { kind: 'subquery', query: minimalQuery(), alias: '  ' },
                    condition: { kind: 'isNull', value: name('Т.А'), negated: false },
                  },
                ],
              },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
        },
      ],
    };
    assert.deepStrictEqual(resolveQueryDocumentFields(manual, { metadataFields }).statementSources, [
      { head: [], unions: [] },
    ]);
  });

  test('источники отдельно по ветвям объединения сохраняют контекст ранее созданных ВТ', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК Код ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ Вр.Код ИЗ Вт КАК Вр',
      'ОБЪЕДИНИТЬ ВСЕ',
      'ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск',
      'ОБЪЕДИНИТЬ',
      'ВЫБРАТЬ Пр.В ИЗ Справочник.Прочее КАК Пр',
    ].join('\n'));
    const statement = resolveQueryDocumentFields(document, { metadataFields }).statementSources[1];
    assert.strictEqual(statement.head.length, 1);
    assert.strictEqual(statement.head[0].alias, 'Вр');
    assert.strictEqual(statement.head[0].table, 'Вт');
    assert.deepStrictEqual(statement.head[0].fields.map((field) => field.qualifiedName), [
      'Вр.Код',
    ]);
    assert.strictEqual(statement.head[0].fields[0].origin, 'temp');
    assert.deepStrictEqual(
      statement.unions.map((branch) => branch.map((source) => source.alias)),
      [['Ск'], ['Пр']]
    );
    assert.deepStrictEqual(
      statement.unions[0][0].fields.map((field) => field.qualifiedName),
      ['Ск.Товар', 'Ск.Поле']
    );
    assert.deepStrictEqual(
      statement.unions[1][0].fields.map((field) => field.qualifiedName),
      ['Пр.В']
    );
  });

  test('неизвестные поля и звёздочки, пустые имена, табличная часть и выражения без имени', () => {
    const extendedMetadata = {
      ...metadataFields,
      'Справочник.Товары.ТЧ': [{ name: 'Кол' }],
    };
    const document = parseOk([
      'ВЫБРАТЬ Неизв.* ПОМЕСТИТЬ ВтЗвёздочкаНеизв ИЗ Справочник.Неизвестная КАК Неизв;',
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтБезИсточника;',
      [
        'ВЫБРАТЬ Код, НеизвестноеПоле, Отсутствует.Поле, Т.Неизведанное КАК Синоним',
        'ПОМЕСТИТЬ ВтПоля ИЗ Справочник.Товары КАК Т;',
      ].join('\n'),
      'ВЫБРАТЬ ТЧ.Кол ИЗ Справочник.Товары.ТЧ КАК ТЧ;',
      'ВЫБРАТЬ Справочник.Товары.* ПОМЕСТИТЬ ВтЗвездаПоИмени ИЗ Справочник.Товары КАК Т',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields: extendedMetadata });
    assert.deepStrictEqual(result.tempTables['ВтЗвёздочкаНеизв'], [{ name: '*' }]);
    assert.deepStrictEqual(result.tempTables['ВтБезИсточника'], [{ name: '*' }]);
    assert.deepStrictEqual(result.tempTables['ВтЗвездаПоИмени'], [
      { name: 'Код', synonym: 'Код товара', type: 'Строка' },
      { name: 'Наименование' },
    ]);
    assert.deepStrictEqual(result.tempTables['ВтПоля'], [
      { name: 'Код', synonym: 'Код товара', type: 'Строка' },
      { name: 'НеизвестноеПоле' },
      { name: 'Поле' },
      { name: 'Синоним' },
    ]);
    assert.deepStrictEqual(result.statementSources[3].head, [
      {
        alias: 'ТЧ',
        table: 'Справочник.Товары.ТЧ',
        fields: [
          { name: 'Кол', qualifiedName: 'ТЧ.Кол', origin: 'metadata' },
        ],
      },
    ]);

    const weird: QueryDocument = {
      statements: [
        {
          kind: 'select',
          into: 'ВтСтранная',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [
                { expression: { kind: 'name', parts: [] } },
                { expression: { kind: 'name', parts: [''] } },
                { expression: { kind: 'name', parts: ['Т', ''] } },
                {
                  expression: {
                    kind: 'call',
                    name: '',
                    distinct: false,
                    star: false,
                    arguments: [],
                  },
                },
                { expression: { kind: 'name', parts: ['Отсутствует', 'Поле'] }, alias: 'Псевдоним' },
                { expression: { kind: 'name', parts: [] }, alias: 'ПустойПсевдоним' },
                {
                  expression: {
                    kind: 'call',
                    name: 'СУММА',
                    distinct: false,
                    star: false,
                    arguments: [],
                  },
                },
              ],
              from: null,
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
        },
      ],
    };
    const weirdResult = resolveQueryDocumentFields(weird, { metadataFields: extendedMetadata });
    assert.deepStrictEqual(weirdResult.tempTables, {
      ВтСтранная: [{ name: 'Псевдоним' }, { name: 'ПустойПсевдоним' }, { name: 'СУММА' }],
    });
    assert.deepStrictEqual(weirdResult.statementSources[0], { head: [], unions: [] });
  });

  test('УНИЧТОЖИТЬ убирает ВТ из доступных полей последующих инструкций', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК Код ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'УНИЧТОЖИТЬ Вт;',
      'ВЫБРАТЬ * ИЗ Вт КАК Вр',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(result.statementSources[2].head, [
      { alias: 'Вр', table: 'Вт', fields: [] },
    ]);
  });

  test('регистр без учёта регистра, псевдоним по умолчанию, виртуальные таблицы по полному имени', () => {
    const document = parseOk([
      'ВЫБРАТЬ 1 ИЗ справочник.товары',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О ПО 1 = 1',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ РегистрСведений.Курсы.СрезПоследних КАК КурсТ ПО 1 = 1',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(result.statementSources[0].head, [
      {
        alias: 'справочник.товары',
        table: 'справочник.товары',
        fields: [
          {
            name: 'Код',
            synonym: 'Код товара',
            type: 'Строка',
            qualifiedName: 'справочник.товары.Код',
            origin: 'metadata',
          },
          {
            name: 'Наименование',
            qualifiedName: 'справочник.товары.Наименование',
            origin: 'metadata',
          },
        ],
      },
      {
        alias: 'О',
        table: 'РегистрНакопления.ТоварыНаСкладах.Остатки',
        fields: [
          {
            name: 'Товар',
            type: 'Справочник.Товары',
            qualifiedName: 'О.Товар',
            origin: 'virtual',
          },
          {
            name: 'КоличествоОстаток',
            type: 'Число',
            qualifiedName: 'О.КоличествоОстаток',
            origin: 'virtual',
          },
        ],
      },
      {
        alias: 'КурсТ',
        table: 'РегистрСведений.Курсы.СрезПоследних',
        fields: [
          { name: 'Валюта', qualifiedName: 'КурсТ.Валюта', origin: 'virtual' },
          { name: 'Курс', type: 'Число', qualifiedName: 'КурсТ.Курс', origin: 'virtual' },
        ],
      },
    ]);
  });
});
