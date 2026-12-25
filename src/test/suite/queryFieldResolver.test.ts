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
  MAX_QUERY_RESOLVED_FIELDS,
  collectQueryMetadataTables,
  inferQuerySelectItemName,
  resolveQueryDocumentFields,
  resolveQuerySelectQuerySources,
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

function collectTablesOf(source: string): readonly string[] {
  return collectQueryMetadataTables(parseOk(source));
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

  test('сбор таблиц обходит аргументы ПЕРИОДАМИ в ИТОГИ', () => {
    const source = [
      'ВЫБРАТЬ 1 ИЗ Справочник.Основной КАК Т',
      'ИТОГИ СУММА(1) ПО',
      '  Т.А ПЕРИОДАМИ((ВЫБРАТЬ 1 ИЗ Справочник.Периодичность КАК П)),',
      '  Т.Б ПЕРИОДАМИ(Месяц, (ВЫБРАТЬ 1 ИЗ Справочник.Начало КАК Н)),',
      '  Т.В ПЕРИОДАМИ(Месяц, &Н, (ВЫБРАТЬ 1 ИЗ Справочник.Конец КАК К))',
    ].join('\n');
    assert.deepStrictEqual(collectTablesOf(source), [
      'Справочник.Основной',
      'Справочник.Периодичность',
      'Справочник.Начало',
      'Справочник.Конец',
    ]);

    const exact = collectTablesOf(
      'ВЫБРАТЬ 1 ИЗ Справочник.Основной КАК Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Месяц, (ВЫБРАТЬ МИН(Д.Дата) ИЗ Документ.Другой КАК Д))'
    );
    assert.deepStrictEqual(exact, ['Справочник.Основной', 'Документ.Другой']);
    const resolved = resolveQueryDocumentFields(parseOk(
      'ВЫБРАТЬ 1 ИЗ Справочник.Основной КАК Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Месяц, (ВЫБРАТЬ МИН(Д.Дата) ИЗ Документ.Другой КАК Д))'
    ), { metadataFields });
    assert.strictEqual(resolved.statementSources[0].head[0].alias, 'Т');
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
  'РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты': [
    { name: 'Товар', type: 'Справочник.Товары' },
    { name: 'КоличествоНачальныйОстаток', type: 'Число' },
    { name: 'КоличествоОборот', type: 'Число' },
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
    assert.strictEqual(
      inferQuerySelectItemName({
        expression: {
          kind: 'fieldAccess',
          value: { kind: 'name', parts: ['Т', 'Ссылка'] },
          field: ' Код ',
        },
      }),
      'Код'
    );
    assert.strictEqual(
      inferQuerySelectItemName({
        expression: {
          kind: 'fieldAccess',
          value: { kind: 'name', parts: ['Т', 'Ссылка'] },
          field: '  ',
        },
      }),
      undefined
    );
    assert.strictEqual(inferQuerySelectItemName({ expression: literal }), undefined);
  });

  test('пустой документ и документ без источников', () => {
    assert.deepStrictEqual(resolveQueryDocumentFields({ statements: [] }, { metadataFields }), {
      tempTables: {},
      statementSources: [],
      statementTempTables: [],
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
        statementTempTables: [{}, {}],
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
      'ВЫБРАТЬ Справочник.Товары.* ПОМЕСТИТЬ ВтЗвездаПоИмени ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ * ИЗ ВтЗвёздочкаНеизв КАК З',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields: extendedMetadata });
    assert.deepStrictEqual(result.tempTables['ВтЗвёздочкаНеизв'], [{ name: '*' }]);
    assert.deepStrictEqual(result.tempTables['ВтБезИсточника'], [{ name: '*' }]);
    assert.deepStrictEqual(result.statementSources[5].head, [
      { alias: 'З', table: 'ВтЗвёздочкаНеизв', fields: [] },
    ]);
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

  test('таблицы базовых регистров расчёта получают происхождение virtual', () => {
    const dynamicMetadata = {
      ...metadataFields,
      'РегистрРасчета.Начисления.БазовыеБазовый': [
        { name: 'Сумма', type: 'Число' },
      ],
      'РегистрРасчета.Начисления.BaseAccruals': [
        { name: 'Организация', type: 'Справочник.Организации' },
      ],
    };
    const document = parseOk(
      'ВЫБРАТЬ * ИЗ РегистрРасчета.Начисления.БазовыеБазовый КАК Б ВНУТРЕННЕЕ СОЕДИНЕНИЕ РегистрРасчета.Начисления.BaseAccruals КАК А ПО 1 = 1'
    );
    const result = resolveQueryDocumentFields(document, { metadataFields: dynamicMetadata });
    assert.deepStrictEqual(result.statementSources[0].head, [
      {
        alias: 'Б',
        table: 'РегистрРасчета.Начисления.БазовыеБазовый',
        fields: [
          { name: 'Сумма', type: 'Число', qualifiedName: 'Б.Сумма', origin: 'virtual' },
        ],
      },
      {
        alias: 'А',
        table: 'РегистрРасчета.Начисления.BaseAccruals',
        fields: [
          {
            name: 'Организация',
            type: 'Справочник.Организации',
            qualifiedName: 'А.Организация',
            origin: 'virtual',
          },
        ],
      },
    ]);
  });

  test('бюджет раскрытия полей: 24 шага *, * не раздувают результат', () => {
    const statements = ['ВЫБРАТЬ 1 КАК Х ПОМЕСТИТЬ Вт0;'];
    for (let step = 1; step <= 24; step++) {
      statements.push(`ВЫБРАТЬ *, * ПОМЕСТИТЬ Вт${String(step)} ИЗ Вт${String(step - 1)};`);
    }
    const result = resolveQueryDocumentFields(parseOk(statements.join('\n')), { metadataFields });
    const totalTempFields = Object.values(result.tempTables).reduce(
      (sum, fields) => sum + fields.length,
      0
    );
    assert.ok(
      totalTempFields <= MAX_QUERY_RESOLVED_FIELDS + 32,
      `Суммарно полей ВТ: ${String(totalTempFields)}`
    );
    assert.deepStrictEqual(result.tempTables['Вт11'], [{ name: '*' }]);
    assert.deepStrictEqual(result.tempTables['Вт24'], [{ name: '*' }]);
  });

  test('бюджет раскрытия полей: квалифицированная Т.* и источник выше бюджета', () => {
    const mediumFields = Array.from({ length: 3000 }, (_, index) => ({
      name: `П${String(index + 1)}`,
    }));
    const qualified = parseOk(
      'ВЫБРАТЬ Т.* ПОМЕСТИТЬ ВтЧасть ИЗ Справочник.Средняя КАК Т'
    );
    const qualifiedResult = resolveQueryDocumentFields(qualified, {
      metadataFields: { 'Справочник.Средняя': mediumFields },
    });
    assert.deepStrictEqual(qualifiedResult.tempTables['ВтЧасть'], [{ name: '*' }]);
    assert.strictEqual(qualifiedResult.statementSources[0].head[0].fields.length, 3000);

    const hugeFields = Array.from(
      { length: MAX_QUERY_RESOLVED_FIELDS + 1 },
      (_, index) => ({ name: `П${String(index + 1)}` })
    );
    const huge = parseOk('ВЫБРАТЬ * ПОМЕСТИТЬ ВтОгромная ИЗ Справочник.Огромная КАК Т');
    const hugeResult = resolveQueryDocumentFields(huge, {
      metadataFields: { 'Справочник.Огромная': hugeFields },
    });
    assert.deepStrictEqual(hugeResult.tempTables['ВтОгромная'], [{ name: '*' }]);
    assert.deepStrictEqual(hugeResult.statementSources[0].head, [
      { alias: 'Т', table: 'Справочник.Огромная', fields: [] },
    ]);
  });

  test('виртуальная таблица регистра расчёта распознаётся по псевдониму', () => {
    const aliasMetadata = {
      'РегистрРасчета.Начисления.ФактическийПериодДействия': [
        { name: 'ПериодДействия', type: 'Дата' },
      ],
    };
    const document = parseOk([
      'ВЫБРАТЬ Ф.ПериодДействия',
      'ИЗ РегистрРасчета.Начисления.ФактическийПериодДействия КАК Ф',
    ].join('\n'));
    const result = resolveQueryDocumentFields(document, { metadataFields: aliasMetadata });
    assert.deepStrictEqual(result.statementSources[0].head, [
      {
        alias: 'Ф',
        table: 'РегистрРасчета.Начисления.ФактическийПериодДействия',
        fields: [
          {
            name: 'ПериодДействия',
            type: 'Дата',
            qualifiedName: 'Ф.ПериодДействия',
            origin: 'virtual',
          },
        ],
      },
    ]);
  });

  test('сбор таблиц обходит ССЫЛКА, ПОДОБНО с СПЕЦСИМВОЛ и доступ к полю', () => {
    const source = [
      'ВЫБРАТЬ 1',
      'ИЗ Справочник.Основной КАК Т',
      'ГДЕ Т.А ПОДОБНО "%" СПЕЦСИМВОЛ "!"',
      '  И Т.Ссылка ССЫЛКА Справочник.Товары',
      '  И ВЫРАЗИТЬ(Т.Регистратор КАК Документ.Заказ).Номер = 1',
    ].join('\n');
    assert.deepStrictEqual(collectTablesOf(source), ['Справочник.Основной']);
  });

  test('resolveQuerySelectQuerySources: подзапрос видит ВТ предыдущей инструкции, но не поля внешней ветви', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК X ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ Q.X ИЗ (ВЫБРАТЬ T.X ИЗ Вт КАК T) КАК Q',
    ].join('\n'));
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(resolved.statementTempTables[0], {});
    assert.deepStrictEqual(resolved.statementTempTables[1], {
      Вт: [{ name: 'X', synonym: 'Код товара', type: 'Строка' }],
    });
    const outer = document.statements[1];
    if (outer.kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    const source = outer.query.head.from?.source;
    if (source?.kind !== 'subquery') {
      assert.fail('Ожидался подзапрос в ИЗ');
    }
    const withTemp = resolveQuerySelectQuerySources(source.query, {
      metadataFields,
      tempTables: resolved.statementTempTables[1],
    });
    assert.deepStrictEqual(
      withTemp.head.map((item) => ({
        alias: item.alias,
        fields: item.fields.map((field) => field.qualifiedName),
      })),
      [{ alias: 'T', fields: ['T.X'] }]
    );
    assert.deepStrictEqual(withTemp.unions, []);
    const withoutTemp = resolveQuerySelectQuerySources(source.query, { metadataFields });
    assert.deepStrictEqual(
      withoutTemp.head.map((item) => ({
        alias: item.alias,
        fields: item.fields.map((field) => field.qualifiedName),
      })),
      [{ alias: 'T', fields: [] }]
    );
  });

  test('resolveQuerySelectQuerySources разделяет основную ветвь и ОБЪЕДИНИТЬ с контекстом ВТ', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК X ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      [
        'ВЫБРАТЬ Q.X ИЗ (',
        '  ВЫБРАТЬ T.X ИЗ Вт КАК T',
        '  ОБЪЕДИНИТЬ ВСЕ',
        '  ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск',
        ') КАК Q',
      ].join('\n'),
    ].join('\n'));
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    const outer = document.statements[1];
    if (outer.kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    const source = outer.query.head.from?.source;
    if (source?.kind !== 'subquery') {
      assert.fail('Ожидался подзапрос в ИЗ');
    }
    const sources = resolveQuerySelectQuerySources(source.query, {
      metadataFields,
      tempTables: resolved.statementTempTables[1],
    });
    assert.deepStrictEqual(
      sources.head.map((item) => ({
        alias: item.alias,
        fields: item.fields.map((field) => field.qualifiedName),
      })),
      [{ alias: 'T', fields: ['T.X'] }]
    );
    assert.deepStrictEqual(
      sources.unions.map((branch) =>
        branch.map((item) => ({
          alias: item.alias,
          fields: item.fields.map((field) => field.qualifiedName),
        }))
      ),
      [[{ alias: 'Ск', fields: ['Ск.Товар', 'Ск.Поле'] }]]
    );
  });

  test('снимок ВТ перед инструкцией не включает ВТ текущего ПОМЕСТИТЬ и сохраняет ВТ после УНИЧТОЖИТЬ', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК Код ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ Вр.Код ПОМЕСТИТЬ Вт2 ИЗ Вт КАК Вр;',
      'УНИЧТОЖИТЬ Вт;',
      'ВЫБРАТЬ 1 ИЗ Вт2 КАК Вр2',
    ].join('\n'));
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[0]), []);
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[1]), ['Вт']);
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[2]), ['Вт', 'Вт2']);
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[3]), ['Вт2']);
  });

  test('временная таблица __proto__ не подменяет прототип словарей и видна следующим инструкциям', () => {
    const document = parseOk([
      'ВЫБРАТЬ 1 КАК X ПОМЕСТИТЬ __proto__;',
      'ВЫБРАТЬ Q.X ИЗ (ВЫБРАТЬ X ИЗ __proto__) КАК Q;',
      'ВЫБРАТЬ X ИЗ __proto__ КАК П',
    ].join('\n'));
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    const protoKey = '__proto__';
    assert.deepStrictEqual(Object.keys(resolved.tempTables), [protoKey]);
    assert.deepStrictEqual(resolved.tempTables[protoKey], [{ name: 'X' }]);
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[1]), [protoKey]);
    assert.deepStrictEqual(resolved.statementTempTables[1][protoKey], [{ name: 'X' }]);
    assert.deepStrictEqual(resolved.statementSources[1].head[0].fields.map((field) => field.qualifiedName), [
      'Q.X',
    ]);

    const outer = document.statements[1];
    if (outer.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    const source = outer.query.head.from?.source;
    if (source?.kind !== 'subquery') {
      assert.fail('ожидался подзапрос в ИЗ');
    }
    const nested = resolveQuerySelectQuerySources(source.query, {
      metadataFields,
      tempTables: resolved.statementTempTables[1],
    });
    assert.deepStrictEqual(
      nested.head.map((item) => item.fields.map((field) => field.qualifiedName)),
      [['__proto__.X']]
    );
  });

  test('сбор таблиц и резолвер не падают на глубокой плоской цепочке бинарных операторов', () => {
    const deepSubquery: QueryExpression = {
      kind: 'subquery',
      query: minimalQuery('Справочник.Глубокая'),
    };
    let expression: QueryExpression = deepSubquery;
    for (let index = 0; index < 20_000; index++) {
      expression = {
        kind: 'binary',
        operator: '+',
        left: expression,
        right: { kind: 'literal', literalKind: 'number', raw: '1' },
      };
    }
    const document: QueryDocument = {
      statements: [
        {
          kind: 'select',
          query: {
            head: {
              distinct: false,
              select: [{ expression, alias: 'Итог' }],
              from: { source: tableSource('Справочник.Товары'), joins: [] },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
          terminated: false,
        },
      ],
    };
    assert.deepStrictEqual(collectQueryMetadataTables(document), [
      'Справочник.Глубокая',
      'Справочник.Товары',
    ]);
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    assert.strictEqual(resolved.statementSources[0].head[0].alias, 'И');
  });

  test('групповое вхождение: сбор таблиц и резолвер обходят левые выражения и цель', () => {
    const source =
      'ВЫБРАТЬ 1 ИЗ Справочник.Товары КАК Т ГДЕ (Т.Код, (ВЫБРАТЬ 1 ИЗ Справочник.Склады КАК С)) В (ВЫБРАТЬ 1 ИЗ Справочник.Контрагенты КАК К)';
    assert.deepStrictEqual(collectTablesOf(source), [
      'Справочник.Товары',
      'Справочник.Склады',
      'Справочник.Контрагенты',
    ]);
    const resolved = resolveQueryDocumentFields(parseOk(source), { metadataFields });
    assert.strictEqual(resolved.statementSources[0].head[0].alias, 'Т');
  });

  test('снимки ВТ для 2000 инструкций хранятся лениво, без квадратичного раздувания', () => {
    const count = 2000;
    const source = Array.from(
      { length: count },
      (_, index) => `ВЫБРАТЬ 1 КАК X ПОМЕСТИТЬ Вт${String(index + 1)}`
    ).join(';');
    const resolved = resolveQueryDocumentFields(parseOk(source), { metadataFields });
    assert.strictEqual(resolved.statementSources.length, count);
    assert.strictEqual(resolved.statementTempTables.length, count);
    // Снимок вычисляется только при чтении конкретного индекса.
    assert.strictEqual(
      typeof Object.getOwnPropertyDescriptor(resolved.statementTempTables, '0')?.get,
      'function'
    );
    assert.deepStrictEqual(resolved.statementTempTables[0], {});
    assert.deepStrictEqual(Object.keys(resolved.statementTempTables[0]), []);
    const lastSnapshot = resolved.statementTempTables[count - 1];
    assert.strictEqual(Object.keys(lastSnapshot).length, count - 1);
    assert.deepStrictEqual(lastSnapshot['Вт1'], [{ name: 'X' }]);
    assert.deepStrictEqual(lastSnapshot[`Вт${String(count - 1)}`], [{ name: 'X' }]);
    assert.strictEqual(resolved.statementTempTables[count - 1], lastSnapshot);
    assert.strictEqual(Object.keys(resolved.tempTables).length, count);
  });

  test('выборка вложенной таблицы: одна колонка по имени таблицы и поля подзапроса', () => {
    const document = parseOk(
      'ВЫБРАТЬ Т.Товары.(Номенклатура, Количество КАК Кол, *) ПОМЕСТИТЬ ВтВложенная ИЗ Документ.Заказ КАК Т'
    );
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(resolved.tempTables['ВтВложенная'], [{ name: 'Товары' }]);

    const aliased = resolveQueryDocumentFields(
      parseOk(
        'ВЫБРАТЬ Т.Товары.(Номенклатура, Количество КАК Кол) КАК Строки ПОМЕСТИТЬ ВтСтроки ИЗ Документ.Заказ КАК Т'
      ),
      { metadataFields }
    );
    assert.deepStrictEqual(aliased.tempTables['ВтСтроки'], [{ name: 'Строки' }]);

    const subquery = parseOk(
      'ВЫБРАТЬ Q.Товары ИЗ (ВЫБРАТЬ Т.Товары.(Номенклатура, Количество) ИЗ Документ.Заказ КАК Т) КАК Q'
    );
    const subqueryResolved = resolveQueryDocumentFields(subquery, { metadataFields });
    assert.deepStrictEqual(subqueryResolved.statementSources[0].head, [
      {
        alias: 'Q',
        table: '',
        fields: [
          {
            name: 'Товары',
            qualifiedName: 'Q.Товары',
            origin: 'subquery',
          },
        ],
      },
    ]);

    const nestedName = (nestedFields: QuerySelectItem['nestedFields']): QuerySelectItem => ({
      expression: { kind: 'name', parts: ['Т', 'Товары'] },
      nestedFields,
    });
    assert.strictEqual(inferQuerySelectItemName(nestedName([{ name: 'Поле' }])), 'Поле');
    assert.strictEqual(
      inferQuerySelectItemName(nestedName([{ name: 'Поле', alias: ' А ' }])),
      'А'
    );
    assert.strictEqual(inferQuerySelectItemName(nestedName([{ name: '*' }])), undefined);
    assert.strictEqual(inferQuerySelectItemName(nestedName([{ name: 'А' }, { name: 'Б' }])), undefined);
    assert.strictEqual(inferQuerySelectItemName(nestedName([{ name: '  ' }])), undefined);

    const malformed: QueryDocument = {
      statements: [
        {
          kind: 'select',
          into: 'ВтСтраннаяВложенная',
          terminated: false,
          query: {
            head: {
              distinct: false,
              select: [
                {
                  expression: { kind: 'literal', literalKind: 'number', raw: '1' },
                  nestedFields: [{ name: 'Поле' }],
                },
                {
                  expression: { kind: 'name', parts: ['Т', '  '] },
                  nestedFields: [{ name: 'Поле' }],
                },
                {
                  expression: { kind: 'name', parts: ['Т', '*'] },
                  nestedFields: [{ name: 'Поле' }],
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
    assert.deepStrictEqual(
      resolveQueryDocumentFields(malformed, { metadataFields }).tempTables['ВтСтраннаяВложенная'],
      []
    );
  });

  test('постфиксный доступ: колонка по последнему полю, псевдоним приоритетнее, подзапрос и ВТ', () => {
    const temp = resolveQueryDocumentFields(
      parseOk(
        'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Ссылка КАК Справочник.Товары).Код ПОМЕСТИТЬ ВтКод ИЗ Справочник.Товары КАК Т'
      ),
      { metadataFields }
    );
    assert.deepStrictEqual(temp.tempTables['ВтКод'], [{ name: 'Код' }]);

    const aliased = resolveQueryDocumentFields(
      parseOk(
        'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Ссылка КАК Справочник.Товары).Код КАК Номер ПОМЕСТИТЬ ВтНомер ИЗ Справочник.Товары КАК Т'
      ),
      { metadataFields }
    );
    assert.deepStrictEqual(aliased.tempTables['ВтНомер'], [{ name: 'Номер' }]);

    const subquery = resolveQueryDocumentFields(
      parseOk(
        'ВЫБРАТЬ Q.Код ИЗ (ВЫБРАТЬ ВЫРАЗИТЬ(Т.Ссылка КАК Справочник.Товары).Код ИЗ Справочник.Товары КАК Т) КАК Q'
      ),
      { metadataFields }
    );
    assert.deepStrictEqual(subquery.statementSources[0].head, [
      {
        alias: 'Q',
        table: '',
        fields: [
          {
            name: 'Код',
            qualifiedName: 'Q.Код',
            origin: 'subquery',
          },
        ],
      },
    ]);
  });

  test('ОстаткиИОбороты: поле КоличествоОборот раскрывается через * и переносится в ВТ', () => {
    const document = parseOk(
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтОбороты ИЗ РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты КАК О'
    );
    const resolved = resolveQueryDocumentFields(document, { metadataFields });
    assert.deepStrictEqual(resolved.tempTables['ВтОбороты'], [
      { name: 'Товар', type: 'Справочник.Товары' },
      { name: 'КоличествоНачальныйОстаток', type: 'Число' },
      { name: 'КоличествоОборот', type: 'Число' },
    ]);
  });

  test('ИНДЕКСИРОВАТЬ ПО: сбор таблиц обходит выражения индекса', () => {
    assert.deepStrictEqual(
      collectTablesOf(
        'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т ИНДЕКСИРОВАТЬ ПО (ВЫБРАТЬ 1 ИЗ Справочник.Склады КАК С)'
      ),
      ['Справочник.Товары', 'Справочник.Склады']
    );
  });
});
