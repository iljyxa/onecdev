import * as assert from 'assert';
import type {
  QueryDocument,
  QueryExpression,
  QuerySelectBranch,
  QuerySelectQuery,
  QuerySelectStatement,
  QueryTableSource,
} from '../../domain/query/QueryModel';
import {
  parseQueryBuilderUiMessage,
  parseQueryDocumentDto,
} from '../../ui/views/queryBuilder/queryDocumentMessageParser';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { queryDocumentBudgetViolation } from '../../domain/query/QueryDocumentBudget';

const LINE: { readonly kind: 'line'; readonly raw: string } = { kind: 'line', raw: '// комментарий' };
const SECOND: { readonly kind: 'line'; readonly raw: string } = { kind: 'line', raw: '// второй' };

const NAME: QueryExpression = { kind: 'name', parts: ['Т', 'Поле'] };
const LITERAL: QueryExpression = { kind: 'literal', literalKind: 'string', raw: '"x"', comments: [LINE] };
const PARAM: QueryExpression = { kind: 'parameter', name: 'П', comments: [SECOND] };
const NUMBER: QueryExpression = { kind: 'literal', literalKind: 'number', raw: '1' };

function minimalBranch(): QuerySelectBranch {
  return {
    distinct: false,
    select: [{ expression: NAME }],
    from: null,
    groupBy: [],
  };
}

function minimalQuery(): QuerySelectQuery {
  return {
    head: minimalBranch(),
    unions: [],
    orderBy: [],
    autoOrder: false,
  };
}

function buildFullDocument(): QueryDocument {
  const subquerySource: QueryTableSource = {
    kind: 'table',
    table: 'Справочник.У',
    alias: 'У',
  };
  const selectQuery: QuerySelectQuery = {
    head: {
      allowed: true,
      distinct: true,
      top: { count: '10', comments: [LINE] },
      select: [
        { expression: LITERAL, alias: 'Литерал', comments: [SECOND] },
        { expression: PARAM },
        { expression: NAME, alias: 'Поле' },
        {
          expression: { kind: 'unary', operator: 'NOT', operand: NAME, comments: [LINE] },
        },
        {
          expression: {
            kind: 'binary',
            operator: '=',
            left: NAME,
            right: LITERAL,
            comments: [SECOND],
          },
        },
        {
          expression: {
            kind: 'between',
            value: NAME,
            low: NUMBER,
            high: { kind: 'literal', literalKind: 'number', raw: '2' },
            negated: true,
          },
        },
        {
          expression: {
            kind: 'in',
            value: NAME,
            target: {
              items: [
                NAME,
                { kind: 'literal', literalKind: 'boolean', raw: 'ИСТИНА' },
              ],
            },
            hierarchy: false,
            negated: false,
          },
        },
        {
          expression: {
            kind: 'in',
            value: NAME,
            target: minimalQuery(),
            hierarchy: true,
            negated: true,
            comments: [SECOND],
          },
        },
        {
          expression: {
            kind: 'like',
            value: NAME,
            pattern: { kind: 'literal', literalKind: 'string', raw: '"%a%"' },
            negated: false,
          },
        },
        {
          expression: { kind: 'isNull', value: NAME, negated: true, comments: [LINE] },
        },
        {
          expression: {
            kind: 'cast',
            value: NAME,
            type: {
              parts: ['Справочник', 'Номенклатура'],
              parameters: ['10', '2'],
              comments: [LINE],
            },
            comments: [SECOND],
          },
        },
        {
          expression: {
            kind: 'case',
            operand: NAME,
            branches: [
              {
                when: { kind: 'binary', operator: '=', left: NAME, right: NUMBER },
                then: LITERAL,
                comments: [LINE],
              },
            ],
            otherwise: { kind: 'literal', literalKind: 'null', raw: 'NULL' },
            comments: [SECOND],
          },
        },
        {
          expression: {
            kind: 'call',
            name: 'СУММА',
            distinct: true,
            star: false,
            arguments: [NAME],
            comments: [LINE],
          },
        },
        {
          expression: {
            kind: 'call',
            name: 'КОЛИЧЕСТВО',
            distinct: false,
            star: true,
            arguments: [],
            comments: [SECOND],
          },
        },
        { expression: { kind: 'subquery', query: minimalQuery(), comments: [LINE] } },
        { expression: { kind: 'paren', expression: NAME, comments: [SECOND] } },
        {
          expression: {
            kind: 'refs',
            value: NAME,
            type: {
              parts: ['Справочник', 'Товары'],
              parameters: ['10'],
              comments: [LINE],
            },
            negated: true,
            comments: [SECOND],
          },
        },
        {
          expression: {
            kind: 'like',
            value: NAME,
            pattern: LITERAL,
            escape: { kind: 'literal', literalKind: 'string', raw: '"!"' },
            negated: false,
            comments: [LINE],
          },
        },
        {
          expression: {
            kind: 'fieldAccess',
            value: {
              kind: 'cast',
              value: NAME,
              type: { parts: ['Документ', 'Заказ'] },
            },
            field: 'Номер',
            comments: [SECOND],
          },
        },
        {
          expression: { kind: 'name', parts: ['Т', 'Товары'] },
          nestedFields: [
            { name: 'Номенклатура', alias: 'Номенклатура' },
            { name: 'Количество', comments: [LINE] },
          ],
          alias: 'Строки',
          comments: [SECOND],
        },
      ],
      from: {
        source: {
          kind: 'table',
          table: 'Справочник.Т',
          parameters: [LITERAL, null, PARAM],
          alias: 'Т',
          comments: [SECOND],
        },
        joins: [
          {
            kind: 'left',
            source: { kind: 'subquery', query: minimalQuery(), alias: 'П', comments: [LINE] },
            condition: { kind: 'binary', operator: '=', left: NAME, right: NAME },
            comments: [SECOND],
          },
          {
            kind: 'inner',
            source: subquerySource,
            condition: { kind: 'isNull', value: NAME, negated: false },
          },
          {
            kind: 'right',
            source: subquerySource,
            condition: { kind: 'isNull', value: NAME, negated: false },
          },
          {
            kind: 'full',
            source: subquerySource,
            condition: { kind: 'isNull', value: NAME, negated: false },
          },
          {
            kind: 'cross',
            source: { kind: 'table', table: 'Справочник.Крест' },
          },
        ],
      },
      where: { kind: 'binary', operator: 'AND', left: NAME, right: LITERAL },
      groupBy: [NAME],
      having: { kind: 'call', name: 'ЕСТЬNULL', distinct: false, star: false, arguments: [NAME, NUMBER] },
      comments: [SECOND],
    },
    unions: [
      {
        all: true,
        branch: minimalBranch(),
        comments: [LINE],
      },
    ],
    orderBy: [
      { expression: NAME, direction: 'desc', comments: [SECOND] },
      { expression: NAME },
    ],
    autoOrder: true,
    totals: {
      aggregates: [
        { expression: NAME, alias: 'Итого', comments: [LINE] },
        { expression: { kind: 'name', parts: ['*'] } },
      ],
      groupBy: [
        { kind: 'overall', comments: [SECOND] },
        {
          kind: 'field',
          expression: NAME,
          hierarchy: 'onlyHierarchy',
          periods: { periodicity: { kind: 'name', parts: ['Неделя'] } },
          comments: [LINE],
        },
        { kind: 'field', expression: NAME, hierarchy: 'none' },
        {
          kind: 'field',
          expression: NAME,
          hierarchy: 'hierarchy',
          periods: {
            periodicity: { kind: 'name', parts: ['Месяц'] },
            start: { kind: 'parameter', name: 'Нач' },
            end: { kind: 'literal', literalKind: 'number', raw: '1' },
            comments: [SECOND],
          },
        },
      ],
      comments: [SECOND],
    },
    forUpdate: {
      tables: [
        { name: 'Т', comments: [LINE] },
        { name: 'Справочник.У' },
      ],
      comments: [SECOND],
    },
  };
  const selectStatement: QuerySelectStatement = {
    kind: 'select',
    into: 'Вт',
    query: selectQuery,
    indexBy: [
      { kind: 'name', parts: ['Поле'], comments: [LINE] },
      { kind: 'name', parts: ['Т', 'Поле'] },
    ],
    terminated: true,
    comments: [LINE],
  };
  return {
    statements: [
      selectStatement,
      { kind: 'drop', table: 'Вт', terminated: true, comments: [SECOND] },
    ],
    trailingComments: [LINE, SECOND],
  };
}

function rawClone(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(buildFullDocument())) as Record<string, unknown>;
}

function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('ожидался объект');
  }
  return value as Record<string, unknown>;
}

function asList(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error('ожидался массив');
  }
  return value as unknown[];
}

function statement(doc: Record<string, unknown>, index = 0): Record<string, unknown> {
  return asObj(asList(doc.statements)[index]);
}

function queryOf(doc: Record<string, unknown>): Record<string, unknown> {
  return asObj(statement(doc).query);
}

function headOf(doc: Record<string, unknown>): Record<string, unknown> {
  return asObj(queryOf(doc).head);
}

function fromOf(doc: Record<string, unknown>): Record<string, unknown> {
  return asObj(headOf(doc).from);
}

function itemOf(doc: Record<string, unknown>, index: number): Record<string, unknown> {
  return asObj(asList(headOf(doc).select)[index]);
}

function exprOf(doc: Record<string, unknown>, index: number): Record<string, unknown> {
  return asObj(itemOf(doc, index).expression);
}

function withMutation(mutator: (doc: Record<string, unknown>) => void): unknown {
  const doc = rawClone();
  mutator(doc);
  return doc;
}

suite('Конструктор запросов 1С: строгий разбор QueryDocument из webview (#328)', () => {
  test('валидный полный документ проходит без потерь, минимальный документ сохраняет структуру', () => {
    const full = buildFullDocument();
    const parsedFull = parseQueryDocumentDto(JSON.parse(JSON.stringify(full)));
    assert.deepStrictEqual(parsedFull, full);

    const minimal: QueryDocument = {
      statements: [
        {
          kind: 'select',
          query: minimalQuery(),
          terminated: false,
        },
        { kind: 'drop', table: 'Вт', terminated: false },
      ],
    };
    assert.deepStrictEqual(parseQueryDocumentDto(JSON.parse(JSON.stringify(minimal))), minimal);

    const mediumQuery: QuerySelectQuery = {
      head: {
        distinct: false,
        top: { count: '1' },
        select: [
          { expression: { kind: 'literal', literalKind: 'number', raw: '1' } },
          { expression: { kind: 'name', parts: [] } },
          { expression: { kind: 'unary', operator: '+', operand: NAME } },
          {
            expression: {
              kind: 'cast',
              value: NAME,
              type: { parts: ['ЧИСЛО'] },
            },
          },
          {
            expression: {
              kind: 'case',
              branches: [{ when: NUMBER, then: NAME }],
            },
          },
          { expression: { kind: 'subquery', query: minimalQuery() } },
          { expression: { kind: 'paren', expression: NAME } },
        ],
        from: {
          source: { kind: 'table', table: 'Справочник.Т' },
          joins: [
            {
              kind: 'inner',
              source: { kind: 'subquery', query: minimalQuery(), alias: 'П' },
              condition: NUMBER,
            },
            {
              kind: 'cross',
              source: { kind: 'table', table: 'Справочник.У' },
            },
          ],
        },
        where: NUMBER,
        groupBy: [],
        having: NUMBER,
      },
      unions: [{ all: false, branch: minimalBranch() }],
      orderBy: [{ expression: NUMBER }],
      autoOrder: false,
      totals: {
        aggregates: [{ expression: NUMBER, alias: 'Мин' }],
        groupBy: [{ kind: 'overall' }],
      },
    };
    const medium: QueryDocument = {
      statements: [
        { kind: 'select', query: mediumQuery, terminated: false },
        {
          kind: 'select',
          query: {
            head: {
              distinct: false,
              select: [{ expression: NAME }],
              from: { source: { kind: 'table', table: 'Справочник.Пусто' }, joins: [] },
              groupBy: [],
            },
            unions: [],
            orderBy: [],
            autoOrder: false,
          },
          terminated: true,
        },
      ],
    };
    assert.deepStrictEqual(parseQueryDocumentDto(JSON.parse(JSON.stringify(medium))), medium);

    const parameterSource: QueryDocument = {
      statements: [
        {
          kind: 'select',
          query: {
            head: {
              distinct: false,
              select: [{ expression: NAME }],
              from: {
                source: { kind: 'table', table: '&Таблица', alias: 'Т' },
                joins: [],
              },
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
    assert.deepStrictEqual(
      parseQueryDocumentDto(JSON.parse(JSON.stringify(parameterSource))),
      parameterSource
    );

    const emptyStatements: QueryDocument = { statements: [] };
    assert.deepStrictEqual(parseQueryDocumentDto({ statements: [] }), emptyStatements);

    const emptyComments = withMutation((doc) => {
      itemOf(doc, 0).comments = [];
    });
    const parsedEmptyComments = parseQueryDocumentDto(emptyComments);
    assert.ok(parsedEmptyComments !== undefined);
    assert.deepStrictEqual(parsedEmptyComments.statements[0].kind === 'select'
      ? parsedEmptyComments.statements[0].query.head.select[0].comments
      : null, []);
  });

  test('мусор на верхнем уровне и неверные типы обязательных полей отклоняются', () => {
    const invalidRoots: readonly unknown[] = [
      null,
      undefined,
      1,
      'документ',
      [],
      {},
      { statements: null },
      { statements: {}, trailingComments: [] },
      { statements: [] , extra: true },
      { statements: [], trailingComments: {} },
      { statements: [], trailingComments: [null] },
      { statements: [null] },
      { statements: [{}] },
      { statements: [{ kind: 1 }] },
      { statements: [{ kind: 'unknown' }] },
    ];
    for (const raw of invalidRoots) {
      assert.strictEqual(parseQueryDocumentDto(raw), undefined, JSON.stringify(raw));
    }

    const invalidDocs: readonly [string, (doc: Record<string, unknown>) => void][] = [
      ['select extra key', (d) => { statement(d).extra = 1; }],
      ['select into type', (d) => { statement(d).into = 1; }],
      ['select query null', (d) => { statement(d).query = null; }],
      ['select indexBy type', (d) => { statement(d).indexBy = {}; }],
      ['select indexBy null item', (d) => { asList(statement(d).indexBy)[0] = null; }],
      ['select indexBy invalid expression', (d) => { asList(statement(d).indexBy)[0] = { kind: 'literal' }; }],
      ['select terminated type', (d) => { statement(d).terminated = 'да'; }],
      ['select comments type', (d) => { statement(d).comments = {}; }],
      ['select comments item null', (d) => { statement(d).comments = [null]; }],
      ['drop extra key', (d) => { statement(d, 1).extra = 1; }],
      ['drop table type', (d) => { statement(d, 1).table = 1; }],
      ['drop terminated type', (d) => { statement(d, 1).terminated = 1; }],
      ['drop comments invalid kind', (d) => { statement(d, 1).comments = [{ kind: 'other', raw: 'x' }]; }],
      ['drop comments block kind rejected', (d) => { statement(d, 1).comments = [{ kind: 'block', raw: '/*x*/' }]; }],
      ['comment extra key', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: 'x', extra: 1 }]; }],
      ['comment raw type', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: 1 }]; }],
      ['comment empty raw', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: '' }]; }],
      ['comment missing slashes', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: 'ВЫБРАТЬ 2;' }]; }],
      ['comment extra line', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: '//a\nВЫБРАТЬ 2;' }]; }],
      ['comment cr', (d) => { statement(d, 1).comments = [{ kind: 'line', raw: '//a\rВЫБРАТЬ 2;' }]; }],
      ['query extra key', (d) => { queryOf(d).extra = 1; }],
      ['query head null', (d) => { queryOf(d).head = null; }],
      ['query unions type', (d) => { queryOf(d).unions = {}; }],
      ['query orderBy type', (d) => { queryOf(d).orderBy = {}; }],
      ['query autoOrder type', (d) => { queryOf(d).autoOrder = 'нет'; }],
      ['query totals null', (d) => { queryOf(d).totals = null; }],
      ['query forUpdate null', (d) => { queryOf(d).forUpdate = null; }],
      ['forUpdate extra', (d) => { asObj(queryOf(d).forUpdate).extra = 1; }],
      ['forUpdate tables type', (d) => { asObj(queryOf(d).forUpdate).tables = {}; }],
      ['forUpdate table null', (d) => { asList(asObj(queryOf(d).forUpdate).tables)[0] = null; }],
      ['forUpdate table extra', (d) => { asObj(asList(asObj(queryOf(d).forUpdate).tables)[0]).extra = 1; }],
      ['forUpdate table name type', (d) => { asObj(asList(asObj(queryOf(d).forUpdate).tables)[0]).name = 1; }],
      ['forUpdate table comments type', (d) => { asObj(asList(asObj(queryOf(d).forUpdate).tables)[0]).comments = 1; }],
      ['forUpdate table comments invalid', (d) => { asObj(asList(asObj(queryOf(d).forUpdate).tables)[0]).comments = [{ kind: 'block', raw: '/*x*/' }]; }],
      ['forUpdate comments type', (d) => { asObj(queryOf(d).forUpdate).comments = 1; }],
      ['union item null', (d) => { asList(queryOf(d).unions)[0] = null; }],
      ['union extra key', (d) => { asObj(asList(queryOf(d).unions)[0]).extra = 1; }],
      ['union all type', (d) => { asObj(asList(queryOf(d).unions)[0]).all = 'да'; }],
      ['union branch null', (d) => { asObj(asList(queryOf(d).unions)[0]).branch = null; }],
      ['union comments type', (d) => { asObj(asList(queryOf(d).unions)[0]).comments = 1; }],
      ['branch extra key', (d) => { headOf(d).extra = 1; }],
      ['branch allowed type', (d) => { headOf(d).allowed = 'да'; }],
      ['branch allowed number', (d) => { headOf(d).allowed = 1; }],
      ['branch distinct type', (d) => { headOf(d).distinct = 1; }],
      ['branch select type', (d) => { headOf(d).select = {}; }],
      ['branch select null item', (d) => { asList(headOf(d).select)[0] = null; }],
      ['branch from null?', (d) => { headOf(d).from = 'нет'; }],
      ['branch groupBy type', (d) => { headOf(d).groupBy = {}; }],
      ['branch top null', (d) => { headOf(d).top = null; }],
      ['branch top count type', (d) => { asObj(headOf(d).top).count = 1; }],
      ['branch top comments type', (d) => { asObj(headOf(d).top).comments = 1; }],
      ['branch top extra', (d) => { asObj(headOf(d).top).extra = 1; }],
      ['branch where null', (d) => { headOf(d).where = null; }],
      ['branch having type', (d) => { headOf(d).having = 1; }],
      ['branch comments type', (d) => { headOf(d).comments = 1; }],
      ['from extra key', (d) => { fromOf(d).extra = 1; }],
      ['from source null', (d) => { fromOf(d).source = null; }],
      ['from joins type', (d) => { fromOf(d).joins = {}; }],
      ['source unknown kind', (d) => { asObj(fromOf(d).source).kind = 'unknown'; }],
      ['table source extra', (d) => { asObj(fromOf(d).source).extra = 1; }],
      ['table source table type', (d) => { asObj(fromOf(d).source).table = 1; }],
      ['table source alias type', (d) => { asObj(fromOf(d).source).alias = 1; }],
      ['table source parameters type', (d) => { asObj(fromOf(d).source).parameters = {}; }],
      ['table source parameter invalid', (d) => { asList(asObj(fromOf(d).source).parameters)[0] = 'x'; }],
      ['table source comments type', (d) => { asObj(fromOf(d).source).comments = 1; }],
      ['join extra key', (d) => { asObj(asList(fromOf(d).joins)[0]).extra = 1; }],
      ['join kind invalid', (d) => { asObj(asList(fromOf(d).joins)[0]).kind = 'bad'; }],
      ['join source null', (d) => { asObj(asList(fromOf(d).joins)[0]).source = null; }],
      ['join condition null', (d) => { asObj(asList(fromOf(d).joins)[0]).condition = null; }],
      ['join condition missing', (d) => { delete asObj(asList(fromOf(d).joins)[0]).condition; }],
      ['cross join with condition', (d) => { asObj(asList(fromOf(d).joins)[0]).kind = 'cross'; }],
      ['join comments type', (d) => { asObj(asList(fromOf(d).joins)[0]).comments = 1; }],
      ['subquery source extra', (d) => { asObj(asObj(asList(fromOf(d).joins)[0]).source).extra = 1; }],
      ['subquery source alias type', (d) => { asObj(asObj(asList(fromOf(d).joins)[0]).source).alias = 1; }],
      ['subquery source comments type', (d) => { asObj(asObj(asList(fromOf(d).joins)[0]).source).comments = 1; }],
      ['subquery source missing alias', (d) => { asObj(asList(fromOf(d).joins)[0]).source = { kind: 'subquery', query: minimalQuery() }; }],
      ['subquery source query invalid', (d) => { asObj(asList(fromOf(d).joins)[0]).source = { kind: 'subquery', query: null, alias: 'П' }; }],
      ['select item extra', (d) => { itemOf(d, 0).extra = 1; }],
      ['select item expression null', (d) => { itemOf(d, 0).expression = null; }],
      ['select item alias type', (d) => { itemOf(d, 0).alias = 1; }],
      ['select item comments type', (d) => { itemOf(d, 0).comments = 1; }],
      ['select item nestedFields type', (d) => { itemOf(d, 19).nestedFields = {}; }],
      ['select item nestedFields null item', (d) => { itemOf(d, 19).nestedFields = [null]; }],
      ['select item nestedFields extra key', (d) => { asObj(asList(itemOf(d, 19).nestedFields)[0]).extra = 1; }],
      ['select item nestedFields name type', (d) => { asObj(asList(itemOf(d, 19).nestedFields)[0]).name = 1; }],
      ['select item nestedFields missing name', (d) => { delete asObj(asList(itemOf(d, 19).nestedFields)[0]).name; }],
      ['select item nestedFields alias type', (d) => { asObj(asList(itemOf(d, 19).nestedFields)[0]).alias = 1; }],
      ['select item nestedFields comments type', (d) => { asObj(asList(itemOf(d, 19).nestedFields)[0]).comments = 1; }],
      ['order item extra', (d) => { asObj(asList(queryOf(d).orderBy)[0]).extra = 1; }],
      ['order item expression null', (d) => { asObj(asList(queryOf(d).orderBy)[0]).expression = null; }],
      ['order item direction invalid', (d) => { asObj(asList(queryOf(d).orderBy)[0]).direction = 'вверх'; }],
      ['order item direction type', (d) => { asObj(asList(queryOf(d).orderBy)[0]).direction = 1; }],
      ['order item comments type', (d) => { asObj(asList(queryOf(d).orderBy)[0]).comments = 1; }],
      ['totals extra', (d) => { asObj(queryOf(d).totals).extra = 1; }],
      ['totals aggregates type', (d) => { asObj(queryOf(d).totals).aggregates = {}; }],
      ['totals aggregates item null', (d) => { asList(asObj(queryOf(d).totals).aggregates)[0] = null; }],
      ['totals aggregate alias type', (d) => { asObj(asList(asObj(queryOf(d).totals).aggregates)[0]).alias = 1; }],
      ['totals aggregate expression null', (d) => { asObj(asList(asObj(queryOf(d).totals).aggregates)[0]).expression = null; }],
      ['totals aggregate comments type', (d) => { asObj(asList(asObj(queryOf(d).totals).aggregates)[0]).comments = 1; }],
      ['totals aggregate extra', (d) => { asObj(asList(asObj(queryOf(d).totals).aggregates)[0]).extra = 1; }],
      ['totals legacy aggregate key', (d) => { asObj(asList(asObj(queryOf(d).totals).aggregates)[0]).aggregate = 'СУММА'; }],
      ['totals groupBy type', (d) => { asObj(queryOf(d).totals).groupBy = {}; }],
      ['totals group null', (d) => { asList(asObj(queryOf(d).totals).groupBy)[0] = null; }],
      ['totals group unknown kind', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[0]).kind = 'bad'; }],
      ['totals overall extra', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[0]).extra = 1; }],
      ['totals overall comments type', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[0]).comments = 1; }],
      ['totals field expression null', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).expression = null; }],
      ['totals field hierarchy invalid', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).hierarchy = 'wrong'; }],
      ['totals field hierarchy type', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).hierarchy = 1; }],
      ['totals field comments type', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).comments = 1; }],
      ['totals field extra', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).extra = 1; }],
      ['totals field periods extra', (d) => { asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).periods = null; }],
      ['totals periods extra key', (d) => { asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).periods).extra = 1; }],
      ['totals periods periodicity missing', (d) => { delete asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).periods).periodicity; }],
      ['totals periods periodicity invalid', (d) => { asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[1]).periods).periodicity = null; }],
      ['totals periods start invalid', (d) => { asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[3]).periods).start = 'x'; }],
      ['totals periods end invalid', (d) => { asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[3]).periods).end = null; }],
      ['totals periods comments type', (d) => { asObj(asObj(asList(asObj(queryOf(d).totals).groupBy)[3]).periods).comments = 1; }],
    ];
    for (const [label, mutator] of invalidDocs) {
      const raw = withMutation(mutator);
      assert.strictEqual(parseQueryDocumentDto(raw), undefined, label);
    }
  });

  test('все варианты AST выражений отклоняют лишние поля и неверные типы', () => {
    const invalidExpressions: readonly [string, (doc: Record<string, unknown>) => void][] = [
      ['expression non-object', (d) => { itemOf(d, 0).expression = 'x'; }],
      ['expression without kind', (d) => { itemOf(d, 0).expression = {}; }],
      ['expression unknown kind', (d) => { exprOf(d, 2).kind = 'unknown'; }],
      ['literal extra', (d) => { exprOf(d, 0).extra = 1; }],
      ['literal kind invalid', (d) => { exprOf(d, 0).literalKind = 'date'; }],
      ['literal kind type', (d) => { exprOf(d, 0).literalKind = 1; }],
      ['literal raw type', (d) => { exprOf(d, 0).raw = 1; }],
      ['literal comments type', (d) => { exprOf(d, 0).comments = 1; }],
      ['parameter extra', (d) => { exprOf(d, 1).extra = 1; }],
      ['parameter name type', (d) => { exprOf(d, 1).name = 1; }],
      ['parameter comments type', (d) => { exprOf(d, 1).comments = 1; }],
      ['name extra', (d) => { exprOf(d, 2).extra = 1; }],
      ['name parts type', (d) => { exprOf(d, 2).parts = 'Т'; }],
      ['name part type', (d) => { exprOf(d, 2).parts = [1]; }],
      ['name comments type', (d) => { exprOf(d, 2).comments = 1; }],
      ['unary extra', (d) => { exprOf(d, 3).extra = 1; }],
      ['unary operator invalid', (d) => { exprOf(d, 3).operator = '*'; }],
      ['unary operand null', (d) => { exprOf(d, 3).operand = null; }],
      ['unary comments type', (d) => { exprOf(d, 3).comments = 1; }],
      ['binary extra', (d) => { exprOf(d, 4).extra = 1; }],
      ['binary operator invalid', (d) => { exprOf(d, 4).operator = '=='; }],
      ['binary left null', (d) => { exprOf(d, 4).left = null; }],
      ['binary left invalid object', (d) => { exprOf(d, 4).left = { kind: 'literal' }; }],
      ['binary right null', (d) => { exprOf(d, 4).right = null; }],
      ['binary comments type', (d) => { exprOf(d, 4).comments = 1; }],
      ['between extra', (d) => { exprOf(d, 5).extra = 1; }],
      ['between value null', (d) => { exprOf(d, 5).value = null; }],
      ['between low null', (d) => { exprOf(d, 5).low = null; }],
      ['between high null', (d) => { exprOf(d, 5).high = null; }],
      ['between negated type', (d) => { exprOf(d, 5).negated = 'да'; }],
      ['between comments type', (d) => { exprOf(d, 5).comments = 1; }],
      ['in list extra', (d) => { exprOf(d, 6).extra = 1; }],
      ['in value null', (d) => { exprOf(d, 6).value = null; }],
      ['in value and values', (d) => { exprOf(d, 6).values = [NAME, NUMBER]; }],
      ['in values not array', (d) => { delete exprOf(d, 6).value; exprOf(d, 6).values = 'нет'; }],
      ['in values empty', (d) => { delete exprOf(d, 6).value; exprOf(d, 6).values = []; }],
      ['in values one', (d) => { delete exprOf(d, 6).value; exprOf(d, 6).values = [NAME]; }],
      ['in values null item', (d) => { delete exprOf(d, 6).value; exprOf(d, 6).values = [NAME, null]; }],
      ['in value and values missing', (d) => { delete exprOf(d, 6).value; }],
      ['in target non-object', (d) => { exprOf(d, 6).target = 1; }],
      ['in target items type', (d) => { exprOf(d, 6).target = { items: {} }; }],
      ['in target item null', (d) => { exprOf(d, 6).target = { items: [null] }; }],
      ['in target list extra', (d) => { exprOf(d, 6).target = { items: [], extra: 1 }; }],
      ['in target subquery invalid', (d) => { exprOf(d, 6).target = { head: null }; }],
      ['in hierarchy type', (d) => { exprOf(d, 6).hierarchy = 1; }],
      ['in negated type', (d) => { exprOf(d, 6).negated = 1; }],
      ['in comments type', (d) => { exprOf(d, 6).comments = 1; }],
      ['in subquery target invalid', (d) => { exprOf(d, 7).target = null; }],
      ['like extra', (d) => { exprOf(d, 8).extra = 1; }],
      ['like value null', (d) => { exprOf(d, 8).value = null; }],
      ['like pattern null', (d) => { exprOf(d, 8).pattern = null; }],
      ['like negated type', (d) => { exprOf(d, 8).negated = 1; }],
      ['like comments type', (d) => { exprOf(d, 8).comments = 1; }],
      ['isNull extra', (d) => { exprOf(d, 9).extra = 1; }],
      ['isNull value null', (d) => { exprOf(d, 9).value = null; }],
      ['isNull negated type', (d) => { exprOf(d, 9).negated = 1; }],
      ['isNull comments type', (d) => { exprOf(d, 9).comments = 1; }],
      ['cast extra', (d) => { exprOf(d, 10).extra = 1; }],
      ['cast value null', (d) => { exprOf(d, 10).value = null; }],
      ['cast type null', (d) => { exprOf(d, 10).type = null; }],
      ['cast type extra', (d) => { asObj(exprOf(d, 10).type).extra = 1; }],
      ['cast type parts type', (d) => { asObj(exprOf(d, 10).type).parts = 'x'; }],
      ['cast type part type', (d) => { asObj(exprOf(d, 10).type).parts = [1]; }],
      ['cast type parameters type', (d) => { asObj(exprOf(d, 10).type).parameters = '10'; }],
      ['cast type parameter type', (d) => { asObj(exprOf(d, 10).type).parameters = [1]; }],
      ['cast type comments type', (d) => { asObj(exprOf(d, 10).type).comments = 1; }],
      ['cast comments type', (d) => { exprOf(d, 10).comments = 1; }],
      ['case extra', (d) => { exprOf(d, 11).extra = 1; }],
      ['case operand invalid', (d) => { exprOf(d, 11).operand = 1; }],
      ['case branches type', (d) => { exprOf(d, 11).branches = {}; }],
      ['case branch null', (d) => { exprOf(d, 11).branches = [null]; }],
      ['case branch extra', (d) => { asObj(asList(exprOf(d, 11).branches)[0]).extra = 1; }],
      ['case branch when null', (d) => { asObj(asList(exprOf(d, 11).branches)[0]).when = null; }],
      ['case branch then null', (d) => { asObj(asList(exprOf(d, 11).branches)[0]).then = null; }],
      ['case branch comments type', (d) => { asObj(asList(exprOf(d, 11).branches)[0]).comments = 1; }],
      ['case otherwise invalid', (d) => { exprOf(d, 11).otherwise = 1; }],
      ['case comments type', (d) => { exprOf(d, 11).comments = 1; }],
      ['call extra', (d) => { exprOf(d, 12).extra = 1; }],
      ['call name type', (d) => { exprOf(d, 12).name = 1; }],
      ['call distinct type', (d) => { exprOf(d, 12).distinct = 1; }],
      ['call star type', (d) => { exprOf(d, 12).star = 1; }],
      ['call arguments type', (d) => { exprOf(d, 12).arguments = {}; }],
      ['call argument null', (d) => { exprOf(d, 12).arguments = [null]; }],
      ['call comments type', (d) => { exprOf(d, 12).comments = 1; }],
      ['subquery extra', (d) => { exprOf(d, 14).extra = 1; }],
      ['subquery query null', (d) => { exprOf(d, 14).query = null; }],
      ['subquery comments type', (d) => { exprOf(d, 14).comments = 1; }],
      ['paren extra', (d) => { exprOf(d, 15).extra = 1; }],
      ['paren expression null', (d) => { exprOf(d, 15).expression = null; }],
      ['paren comments type', (d) => { exprOf(d, 15).comments = 1; }],
      ['refs extra', (d) => { exprOf(d, 16).extra = 1; }],
      ['refs value null', (d) => { exprOf(d, 16).value = null; }],
      ['refs type null', (d) => { exprOf(d, 16).type = null; }],
      ['refs type extra', (d) => { asObj(exprOf(d, 16).type).extra = 1; }],
      ['refs type parts type', (d) => { asObj(exprOf(d, 16).type).parts = 'x'; }],
      ['refs negated type', (d) => { exprOf(d, 16).negated = 1; }],
      ['refs comments type', (d) => { exprOf(d, 16).comments = 1; }],
      ['like escape extra', (d) => { exprOf(d, 17).extra = 1; }],
      ['like escape value null', (d) => { exprOf(d, 17).value = null; }],
      ['like escape pattern null', (d) => { exprOf(d, 17).pattern = null; }],
      ['like escape null', (d) => { exprOf(d, 17).escape = null; }],
      ['like escape invalid', (d) => { exprOf(d, 17).escape = { kind: 'literal' }; }],
      ['like escape negated type', (d) => { exprOf(d, 17).negated = 1; }],
      ['like escape comments type', (d) => { exprOf(d, 17).comments = 1; }],
      ['fieldAccess extra', (d) => { exprOf(d, 18).extra = 1; }],
      ['fieldAccess value null', (d) => { exprOf(d, 18).value = null; }],
      ['fieldAccess field type', (d) => { exprOf(d, 18).field = 1; }],
      ['fieldAccess comments type', (d) => { exprOf(d, 18).comments = 1; }],
    ];
    for (const [label, mutator] of invalidExpressions) {
      assert.strictEqual(parseQueryDocumentDto(withMutation(mutator)), undefined, label);
    }
  });

  test('валидная для домена глубина подзапросов проходит DTO-парсер, глубже лимита — отказ', () => {
    const nestedFrom = (depth: number): string => {
      let source = 'Таблица';
      for (let index = 1; index <= depth; index++) {
        source = `(ВЫБРАТЬ 1 ИЗ ${source}) КАК В${String(index)}`;
      }
      return `ВЫБРАТЬ 1 ИЗ ${source}`;
    };
    const nestedIn = (depth: number): string => {
      let query = 'ВЫБРАТЬ 1';
      for (let index = 1; index <= depth; index++) {
        query = `ВЫБРАТЬ 1 ГДЕ 1 В (${query})`;
      }
      return query;
    };
    for (const depth of [15, 16, 64]) {
      for (const build of [nestedFrom, nestedIn]) {
        const result = parseQueryDocument(build(depth));
        if (!result.ok) {
          assert.fail(`доменный парсер отклонил глубину ${String(depth)}: ${result.reason}`);
        }
        const raw = JSON.parse(JSON.stringify(result.document)) as unknown;
        assert.deepStrictEqual(parseQueryDocumentDto(raw), result.document);
        const message = parseQueryBuilderUiMessage({ type: 'update', sessionId: 1, document: raw });
        if (message?.type !== 'update') {
          assert.fail(`UI-сообщение отклонено на глубине ${String(depth)}`);
        }
        assert.deepStrictEqual(message.document, result.document);
      }
    }
    assert.strictEqual(parseQueryDocument(nestedFrom(65)).ok, false);
    assert.strictEqual(parseQueryDocument(nestedIn(65)).ok, false);
  });

  test('групповое вхождение со значениями проходит DTO-разбор без потерь', () => {
    const result = parseQueryDocument(
      'ВЫБРАТЬ 1 ИЗ Т КАК Т ГДЕ (Т.А, Т.Б) В (ВЫБРАТЬ 1 КАК А, 2 КАК Б)'
    );
    if (!result.ok) {
      assert.fail(result.reason);
    }
    const raw = JSON.parse(JSON.stringify(result.document)) as unknown;
    assert.deepStrictEqual(parseQueryDocumentDto(raw), result.document);
    const message = parseQueryBuilderUiMessage({ type: 'update', sessionId: 1, document: raw });
    if (message?.type !== 'update') {
      assert.fail('ожидалось сообщение update');
    }
    assert.deepStrictEqual(message.document, result.document);
  });

  test('бюджет глубины совпадает с DTO-парсером на плоских цепочках и настоящей вложенности', () => {
    const parsedDocument = parseQueryDocument(
      `ВЫБРАТЬ ${Array.from({ length: 600 }, () => '1').join(' + ')}`
    );
    if (!parsedDocument.ok) {
      assert.fail(parsedDocument.reason);
    }
    const raw = JSON.parse(JSON.stringify(parsedDocument.document)) as unknown;
    assert.strictEqual(queryDocumentBudgetViolation(raw), undefined);
    assert.deepStrictEqual(parseQueryDocumentDto(raw), parsedDocument.document);

    const fieldAccessChain = (count: number): unknown => {
      let expression: unknown = { kind: 'paren', expression: { kind: 'name', parts: ['А'] } };
      for (let index = 0; index < count; index++) {
        expression = { kind: 'fieldAccess', value: expression, field: `П${String(index)}` };
      }
      return expression;
    };
    const fieldAccessRaw = withMutation((doc) => {
      itemOf(doc, 0).expression = fieldAccessChain(600);
    });
    assert.strictEqual(queryDocumentBudgetViolation(fieldAccessRaw), undefined);
    assert.notStrictEqual(parseQueryDocumentDto(fieldAccessRaw), undefined);

    const alternating = (levels: number): unknown => {
      let expression: unknown = { kind: 'name', parts: ['А'] };
      for (let index = 0; index < levels; index++) {
        expression =
          index % 2 === 0
            ? { kind: 'unary', operator: '-', operand: expression }
            : {
                kind: 'binary',
                operator: '+',
                left: expression,
                right: { kind: 'literal', literalKind: 'number', raw: '1' },
              };
      }
      return expression;
    };
    const alternatingRaw = withMutation((doc) => {
      itemOf(doc, 0).expression = alternating(600);
    });
    assert.strictEqual(queryDocumentBudgetViolation(alternatingRaw), 'depth');
    assert.strictEqual(parseQueryDocumentDto(alternatingRaw), undefined);

    let deep: unknown = { kind: 'name', parts: ['А'] };
    for (let index = 0; index < 600; index++) {
      deep = { kind: 'paren', expression: deep };
    }
    const deepRaw = withMutation((doc) => {
      itemOf(doc, 0).expression = deep;
    });
    assert.strictEqual(queryDocumentBudgetViolation(deepRaw), 'depth');
    assert.strictEqual(parseQueryDocumentDto(deepRaw), undefined);
  });

  test('бюджет глубины: ветви узлов случая, комментарии и нестандартные значения', () => {
    assert.strictEqual(queryDocumentBudgetViolation(rawClone()), undefined);
    const caseDoc = withMutation((doc) => {
      itemOf(doc, 0).expression = {
        kind: 'case',
        operand: { kind: 'name', parts: ['А'] },
        branches: [
          {
            when: { kind: 'binary', operator: '+', left: { kind: 'name', parts: ['А'] }, right: { kind: 'literal', literalKind: 'number', raw: '1' }, comments: [LINE] },
            then: { kind: 'unary', operator: '-', operand: { kind: 'name', parts: ['А'] }, comments: [SECOND] },
            comments: [LINE],
            extra: { nested: true },
          },
          null,
        ],
        otherwise: { kind: 'fieldAccess', value: { kind: 'name', parts: ['А'] }, field: 'П', comments: [LINE] },
      };
    });
    assert.strictEqual(queryDocumentBudgetViolation(caseDoc), undefined);
    const nonArrayCase = withMutation((doc) => {
      itemOf(doc, 0).expression = { kind: 'case', branches: {} };
    });
    assert.strictEqual(queryDocumentBudgetViolation(nonArrayCase), undefined);
  });

  test('чередование unary/binary ограничено глубиной DTO: 1000 и 4000 уровней дают undefined', () => {
    const alternating = (levels: number): unknown => {
      let expression: unknown = { kind: 'name', parts: ['А'] };
      for (let index = 0; index < levels; index++) {
        expression =
          index % 2 === 0
            ? { kind: 'unary', operator: '-', operand: expression }
            : {
                kind: 'binary',
                operator: '+',
                left: expression,
                right: { kind: 'literal', literalKind: 'number', raw: '1' },
              };
      }
      return expression;
    };
    for (const levels of [1000, 4000]) {
      const raw = withMutation((doc) => {
        itemOf(doc, 0).expression = alternating(levels);
      });
      assert.strictEqual(parseQueryDocumentDto(raw), undefined, String(levels));
    }

    let paired: unknown = { kind: 'name', parts: ['А'] };
    for (let index = 0; index < 64; index++) {
      paired = { kind: 'paren', expression: paired };
    }
    const parsed = parseQueryDocumentDto(
      withMutation((doc) => {
        itemOf(doc, 0).expression = paired;
      })
    );
    assert.ok(parsed !== undefined);
  });

  test('граница глубины DTO согласована с доменом: 64 JOIN-обёртки и вложенный ВЫБОР', () => {
    const nestedCase = (depth: number): string => {
      let inner = '1';
      for (let index = 0; index < depth; index++) {
        inner = `ВЫБОР КОГДА 1 ТОГДА ${inner} ИНАЧЕ 0 КОНЕЦ`;
      }
      return inner;
    };
    const wrapped = (wrapperCount: number, caseDepth: number): string => {
      let query = `ВЫБРАТЬ ${nestedCase(caseDepth)}`;
      for (let index = 0; index < wrapperCount; index++) {
        query = `ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т${String(index)} ЛЕВОЕ СОЕДИНЕНИЕ (${query}) КАК П${String(index)} ПО Т${String(index)}.А = П${String(index)}.А`;
      }
      return `ВЫБРАТЬ 1 ОБЪЕДИНИТЬ ВСЕ ${query}`;
    };
    for (const depth of [61, 62, 64]) {
      const source = wrapped(64, depth);
      const domain = parseQueryDocument(source);
      if (!domain.ok) {
        assert.fail(`доменный парсер отклонил глубину ${String(depth)}: ${domain.reason}`);
      }
      const raw = JSON.parse(JSON.stringify(domain.document)) as unknown;
      assert.deepStrictEqual(
        parseQueryDocumentDto(raw),
        domain.document,
        `DTO-парсер отклонил глубину ${String(depth)}`
      );
    }
  });

  test('цепочка унарных операторов идёт итеративно: НЕ до 64, минус/плюс без глубины', () => {
    const unaryChain = (operator: string, count: number): unknown => {
      let expression: unknown = { kind: 'name', parts: ['А'] };
      for (let index = 0; index < count; index++) {
        expression = { kind: 'unary', operator, operand: expression };
      }
      return expression;
    };
    const parseExpressionDto = (expression: unknown): QueryExpression | undefined => {
      const parsed = parseQueryDocumentDto(
        withMutation((doc) => {
          itemOf(doc, 0).expression = expression;
        })
      );
      const statement = parsed?.statements[0];
      if (statement?.kind !== 'select') {
        return undefined;
      }
      return statement.query.head.select[0].expression;
    };

    const not64 = parseExpressionDto(unaryChain('NOT', 64));
    assert.ok(not64);
    let notDepth = 0;
    let current: QueryExpression = not64;
    while (current.kind === 'unary') {
      assert.strictEqual(current.operator, 'NOT');
      notDepth++;
      current = current.operand;
    }
    assert.strictEqual(notDepth, 64);
    assert.deepStrictEqual(current, { kind: 'name', parts: ['А'] });

    assert.strictEqual(parseExpressionDto(unaryChain('NOT', 600)), undefined);
    assert.strictEqual(parseExpressionDto(unaryChain('NOT', 65)), undefined);
    assert.strictEqual(
      parseExpressionDto({
        kind: 'unary',
        operator: '+',
        operand: { kind: 'unknown' },
      }),
      undefined
    );

    const signs = parseExpressionDto(unaryChain('-', 600));
    assert.ok(signs);
    let signDepth = 0;
    let signCurrent: QueryExpression = signs;
    while (signCurrent.kind === 'unary') {
      assert.strictEqual(signCurrent.operator, '-');
      signDepth++;
      signCurrent = signCurrent.operand;
    }
    assert.strictEqual(signDepth, 600);
    assert.deepStrictEqual(signCurrent, { kind: 'name', parts: ['А'] });

    const mixed = parseExpressionDto(
      {
        kind: 'unary',
        operator: '+',
        operand: {
          kind: 'unary',
          operator: '-',
          operand: { kind: 'name', parts: ['А'] },
          comments: [SECOND],
        },
        comments: [LINE],
      }
    );
    assert.deepStrictEqual(mixed, {
      kind: 'unary',
      operator: '+',
      operand: {
        kind: 'unary',
        operator: '-',
        operand: { kind: 'name', parts: ['А'] },
        comments: [SECOND],
      },
      comments: [LINE],
    });
  });

  test('плоская бинарная цепочка любой длины и общий лимит размера DTO', () => {
    let expression: Record<string, unknown> = {
      kind: 'literal',
      literalKind: 'number',
      raw: '1',
    };
    for (let index = 0; index < 1000; index++) {
      expression = {
        kind: 'binary',
        operator: '+',
        left: expression,
        right: { kind: 'literal', literalKind: 'number', raw: '1' },
        ...(index === 500 ? { comments: [SECOND] } : {}),
      };
    }
    const raw = withMutation((doc) => {
      itemOf(doc, 0).expression = expression;
    });
    const parsed = parseQueryDocumentDto(raw);
    assert.ok(parsed !== undefined);
    const firstStatement = parsed.statements[0];
    assert.strictEqual(firstStatement.kind, 'select');
    assert.strictEqual(firstStatement.query.head.select[0].expression.kind, 'binary');

    const huge = {
      statements: [],
      trailingComments: Array.from({ length: 20_000 }, () => ({ kind: 'line', raw: '//x' })),
    };
    assert.strictEqual(parseQueryDocumentDto(huge), undefined);
  });

  test('цепочка fieldAccess идёт итеративно, глубина считается от выражения-основания', () => {
    const fieldAccessChain = (count: number, base: unknown): Record<string, unknown> => {
      let expression: unknown = base;
      for (let index = 0; index < count; index++) {
        expression = {
          kind: 'fieldAccess',
          value: expression,
          field: `П${String(index)}`,
          ...(index === 300 ? { comments: [SECOND] } : {}),
        };
      }
      return expression as Record<string, unknown>;
    };
    const parsed = parseQueryDocumentDto(
      withMutation((doc) => {
        itemOf(doc, 0).expression = fieldAccessChain(600, {
          kind: 'paren',
          expression: { kind: 'name', parts: ['А'] },
        });
      })
    );
    assert.ok(parsed !== undefined);
    const statement = parsed.statements[0];
    assert.strictEqual(statement.kind, 'select');
    let current = statement.query.head.select[0].expression;
    let depth = 0;
    while (current.kind === 'fieldAccess') {
      depth++;
      if (current.field === 'П300') {
        assert.deepStrictEqual(current.comments, [SECOND]);
      }
      current = current.value;
    }
    assert.strictEqual(depth, 600);
    assert.strictEqual(current.kind, 'paren');

    let deepBase: unknown = { kind: 'name', parts: ['А'] };
    for (let index = 0; index < 600; index++) {
      deepBase = { kind: 'paren', expression: deepBase };
    }
    assert.strictEqual(
      parseQueryDocumentDto(
        withMutation((doc) => {
          itemOf(doc, 0).expression = fieldAccessChain(5, deepBase);
        })
      ),
      undefined
    );
    assert.strictEqual(
      parseQueryDocumentDto(
        withMutation((doc) => {
          itemOf(doc, 0).expression = {
            kind: 'fieldAccess',
            value: { kind: 'name', parts: ['А'] },
            field: 'П',
            extra: 1,
          };
        })
      ),
      undefined
    );
  });

  test('слишком глубокая вложенность выражений и подзапросов отклоняется без исключения', () => {
    let expression: unknown = { kind: 'name', parts: ['А'] };
    for (let index = 0; index < 600; index++) {
      expression = { kind: 'paren', expression };
    }
    const raw = withMutation((doc) => {
      itemOf(doc, 0).expression = expression;
    });
    assert.strictEqual(parseQueryDocumentDto(raw), undefined);

    let nested: QuerySelectQuery = minimalQuery();
    for (let index = 0; index < 200; index++) {
      nested = {
        head: {
          distinct: false,
          select: [{ expression: { kind: 'literal', literalKind: 'number', raw: '1' } }],
          from: { source: { kind: 'subquery', query: nested, alias: `П${String(index)}` }, joins: [] },
          groupBy: [],
        },
        unions: [],
        orderBy: [],
        autoOrder: false,
      };
    }
    const deepSource: QueryDocument = {
      statements: [{ kind: 'select', query: nested, terminated: false }],
    };
    assert.strictEqual(parseQueryDocumentDto(JSON.parse(JSON.stringify(deepSource))), undefined);
  });

  test('РАЗРЕШЕННЫЕ=false нормализуется, комментарии // без переводов строк валидны', () => {
    const withoutAllowed = parseQueryDocumentDto(
      withMutation((doc) => {
        headOf(doc).allowed = false;
      })
    );
    const statement = withoutAllowed?.statements[0];
    assert.ok(statement?.kind === 'select');
    assert.strictEqual('allowed' in statement.query.head, false);
    assert.strictEqual(statement.query.head.distinct, true);

    const comments = {
      statements: [],
      trailingComments: [
        { kind: 'line', raw: '//' },
        { kind: 'line', raw: '// обычный комментарий' },
      ],
    };
    assert.deepStrictEqual(parseQueryDocumentDto(comments), comments);
  });

  test('сообщения webview: строгие ключи, типы, пустые таблицы и валидный документ', () => {
    const minimal: QueryDocument = {
      statements: [{ kind: 'select', query: minimalQuery(), terminated: false }],
    };
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'ready', sessionId: 1 }), { type: 'ready', sessionId: 1 });
    assert.deepStrictEqual(parseQueryBuilderUiMessage({ type: 'cancel', sessionId: 1 }), { type: 'cancel', sessionId: 1 });
    assert.deepStrictEqual(
      parseQueryBuilderUiMessage({ type: 'requestTableFields', sessionId: 1, table: ' Справочник.Т ' }),
      { type: 'requestTableFields', sessionId: 1, table: ' Справочник.Т ' }
    );
    const update = parseQueryBuilderUiMessage({ type: 'update', sessionId: 1, document: minimal });
    if (update?.type !== 'update') {
      assert.fail('ожидалось сообщение update');
    }
    assert.deepStrictEqual(update.document, minimal);
    const confirm = parseQueryBuilderUiMessage({ type: 'confirm', sessionId: 1, document: minimal });
    if (confirm?.type !== 'confirm') {
      assert.fail('ожидалось сообщение confirm');
    }
    assert.deepStrictEqual(confirm.document, minimal);

    const invalidMessages: readonly unknown[] = [
      null,
      'ready',
      1,
      [],
      {},
      { type: 1 },
      { type: 'unknown', sessionId: 1 },
      { type: 'ready', extra: 1 },
      { type: 'ready' },
      { type: 'ready', sessionId: 0 },
      { type: 'ready', sessionId: 1, extra: 1 },
      { type: 'cancel', extra: 1 },
      { type: 'cancel' },
      { type: 'requestTableFields' },
      { type: 'requestTableFields', sessionId: 1 },
      { type: 'requestTableFields', sessionId: 1, table: '' },
      { type: 'requestTableFields', sessionId: 1, table: '   ' },
      { type: 'requestTableFields', sessionId: 1, table: 1 },
      { type: 'requestTableFields', sessionId: 1, table: 'Т', extra: 1 },
      { type: 'update' },
      { type: 'update', sessionId: 1 },
      { type: 'update', sessionId: 1, document: null },
      { type: 'update', sessionId: 1, document: minimal, extra: 1 },
      { type: 'confirm' },
      { type: 'confirm', sessionId: 1 },
      { type: 'confirm', sessionId: 1, document: {} },
      { type: 'confirm', sessionId: 1, document: minimal, extra: 1 },
    ];
    for (const raw of invalidMessages) {
      assert.strictEqual(parseQueryBuilderUiMessage(raw), undefined, JSON.stringify(raw));
    }
  });
});
