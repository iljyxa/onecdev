import * as assert from 'assert';
import { reactive } from 'vue';
import {
  activeQueryStatement,
  addQueryBuilderDropStatement,
  addQueryBuilderSelectStatement,
  applyQueryBuilderDocument,
  applyQueryBuilderHostPreview,
  applyQueryBuilderHostState,
  applyQueryBuilderHostStatus,
  availableQueryBuilderFields,
  availableQueryBuilderFieldsForQuery,
  clearQueryBuilderExpressionError,
  clearQueryTableSourceParameter,
  cloneQueryDocument,
  confirmQueryBuilderDocument,
  createQueryBuilderUiState,
  QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE,
  QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE,
  QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE,
  hasQueryBuilderExpressionErrors,
  moveQueryBuilderStatement,
  queryBuilderExpressionErrors,
  removeQueryBuilderStatement,
  requestInitialQueryBuilderFields,
  requestQueryBuilderTableFields,
  selectQueryBuilderStatement,
  setQueryBuilderAllowed,
  setQueryBuilderAutoOrder,
  setQueryBuilderDistinct,
  setQueryBuilderExpressionError,
  setQueryBuilderTop,
  setQueryBuilderTrailingSemicolon,
  setQueryTableSourceParameter,
  updateQueryBuilderStatement,
} from '../../domain/query/QueryBuilderUiState';
import type {
  QueryBuilderHostMessage,
  QueryBuilderStateDto,
  QueryBuilderUiMessage,
} from '../../domain/query/QueryBuilderProtocol';
import {
  createEmptyQueryDocument,
  createEmptySelectStatement,
  type QueryDocument,
  type QueryExpression,
  type QueryStatement,
  type QueryTableSource,
} from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import {
  MAX_JSON_SERIALIZATION_DEPTH,
  queryDocumentBudgetViolation,
  withinJsonSerializationDepth,
} from '../../domain/query/QueryDocumentBudget';
import {
  convertSubquerySourceToTable,
  convertTableSourceToSubquery,
  createDefaultSubqueryQuery,
  createDefaultSubquerySource,
} from '../../domain/query/QuerySourceConversion';
import { parseQueryBuilderUiMessage } from '../../ui/views/queryBuilder/queryBuilderMessages';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source} (${result.reason})`);
  }
  return result.document;
}

function initialState(
  document: QueryDocument = createEmptyQueryDocument(),
  activeStatementIndex = 0,
  fields: Readonly<Record<string, readonly { name: string; synonym?: string; type?: string }[]>> = {}
): QueryBuilderStateDto {
  return {
    sessionId: 1,
    mode: 'create',
    document,
    activeStatementIndex,
    previewQuery: 'ВЫБРАТЬ',
    validationErrors: ['Инструкция 1: основная ветвь: список выбора пуст.'],
    tables: [{ name: 'Справочник.Т', kind: 'Catalog', objectName: 'Т' }],
    fields,
  };
}

function baseDocument(): QueryDocument {
  return parseOk('ВЫБРАТЬ Т.Код ИЗ Справочник.Т КАК Т');
}

function createSink(): { messages: QueryBuilderUiMessage[]; send: (message: QueryBuilderUiMessage) => void } {
  const messages: QueryBuilderUiMessage[] = [];
  return { messages, send: (message) => messages.push(message) };
}

function lastUpdate(messages: readonly QueryBuilderUiMessage[]): QueryDocument {
  const message = messages[messages.length - 1];
  if (message.type !== 'update') {
    assert.fail(`ожидалось сообщение update, получено ${message.type}`);
  }
  return message.document;
}

function dropTableAt(document: QueryDocument, index: number): string | undefined {
  const statement = document.statements[index];
  return statement.kind === 'drop' ? statement.table : undefined;
}

function tableSourceOf(document: QueryDocument, index = 0): QueryTableSource {
  const statement = document.statements[index];
  if (statement.kind !== 'select' || statement.query.head.from === null) {
    assert.fail('Ожидалась инструкция ВЫБРАТЬ с источником ИЗ');
  }
  const source = statement.query.head.from.source;
  if (source.kind !== 'table') {
    assert.fail('Ожидался табличный источник');
  }
  return source;
}

function withSingleExpression(document: QueryDocument, expression: QueryExpression): QueryDocument {
  const statement = document.statements[0];
  if (statement.kind !== 'select') {
    assert.fail('Ожидалась инструкция ВЫБРАТЬ');
  }
  return {
    ...document,
    statements: [
      {
        ...statement,
        query: {
          ...statement.query,
          head: {
            ...statement.query.head,
            select: [{ expression }],
          },
        },
      },
    ],
  };
}

function exceedingNodesDocument(): QueryDocument {
  return {
    statements: [
      {
        kind: 'select',
        terminated: false,
        query: {
          head: {
            distinct: false,
            select: Array.from({ length: 12_000 }, () => ({
              expression: { kind: 'literal' as const, literalKind: 'number' as const, raw: '1' },
            })),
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
}

function exceedingDepthDocument(): QueryDocument {
  let expression: QueryExpression = { kind: 'name', parts: ['А'] };
  for (let index = 0; index < 600; index++) {
    expression = { kind: 'paren', expression };
  }
  return withSingleExpression(baseDocument(), expression);
}

function withTableSource(
  document: QueryDocument,
  source: QueryTableSource,
  index = 0
): QueryDocument {
  return {
    ...document,
    statements: document.statements.map((statement, position) => {
      if (position !== index || statement.kind !== 'select' || statement.query.head.from === null) {
        return statement;
      }
      return {
        ...statement,
        query: {
          ...statement.query,
          head: {
            ...statement.query.head,
            from: { ...statement.query.head.from, source },
          },
        },
      };
    }),
  };
}

suite('Конструктор запросов 1С: чистая UI-логика документа (#328)', () => {
  test('начальное состояние клонирует документ, нормализует активную инструкцию и задаёт значения по умолчанию', () => {
    const document = baseDocument();
    const input = initialState(document, 99);
    const ui = createQueryBuilderUiState(input);
    assert.notStrictEqual(ui.document, document);
    assert.deepStrictEqual(ui.document, document);
    assert.strictEqual(ui.activeStatementIndex, 0);
    assert.strictEqual(ui.state, input);
    assert.strictEqual(ui.selectedField, '');
    assert.strictEqual(ui.statusMessage, '');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.deepStrictEqual(ui.expressionErrors, {});

    const empty = createQueryBuilderUiState(initialState({ statements: [] }, -5));
    assert.strictEqual(empty.activeStatementIndex, 0);
    assert.strictEqual(activeQueryStatement(empty), undefined);
    assert.strictEqual(createQueryBuilderUiState(initialState(document, 1.5)).activeStatementIndex, 0);
    assert.deepStrictEqual(cloneQueryDocument(document), document);
  });

  test('выбор активной инструкции: границы и активная инструкция', () => {
    const document = parseOk('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Вт');
    const ui = createQueryBuilderUiState(initialState(document));
    assert.strictEqual(activeQueryStatement(ui)?.kind, 'select');
    selectQueryBuilderStatement(ui, 1);
    assert.strictEqual(ui.activeStatementIndex, 1);
    assert.strictEqual(activeQueryStatement(ui)?.kind, 'drop');
    selectQueryBuilderStatement(ui, 2);
    selectQueryBuilderStatement(ui, -1);
    selectQueryBuilderStatement(ui, 1.5);
    assert.strictEqual(ui.activeStatementIndex, 1);
  });

  test('applyQueryBuilderDocument и updateQueryBuilderStatement отправляют копию и учитывают границы', () => {
    const ui = createQueryBuilderUiState(initialState(parseOk('ВЫБРАТЬ 1; ВЫБРАТЬ 2')));
    selectQueryBuilderStatement(ui, 1);
    const sink = createSink();
    const next = parseOk('ВЫБРАТЬ 3');
    applyQueryBuilderDocument(ui, sink, next);
    assert.strictEqual(ui.document, next);
    assert.strictEqual(ui.activeStatementIndex, 0);
    assert.deepStrictEqual(sink.messages, [{ type: 'update', document: next }]);
    assert.notStrictEqual((sink.messages[0] as { document: QueryDocument }).document, next);

    updateQueryBuilderStatement(ui, sink, 0, (statement) =>
      statement.kind === 'select' ? { ...statement, terminated: true } : statement
    );
    assert.strictEqual(ui.document.statements[0].terminated, true);
    assert.strictEqual(sink.messages.length, 2);
    updateQueryBuilderStatement(ui, sink, 5, (statement) => statement);
    updateQueryBuilderStatement(ui, sink, -1, (statement) => statement);
    assert.strictEqual(sink.messages.length, 2);
  });

  test('переключатели активной инструкции: distinct, top, autoOrder и завершающая ;', () => {
    const document = parseOk('ВЫБРАТЬ ПЕРВЫЕ 10 Т.Код ИЗ Справочник.Т КАК Т; ВЫБРАТЬ 2');
    const ui = createQueryBuilderUiState(initialState(document));
    const sink = createSink();
    setQueryBuilderDistinct(ui, sink, true);
    setQueryBuilderAutoOrder(ui, sink, true);
    setQueryBuilderTop(ui, sink, ' 5 ');
    setQueryBuilderTop(ui, sink, '5');
    setQueryBuilderTrailingSemicolon(ui, sink, true);
    assert.strictEqual(ui.document.statements.map((statement) => statement.kind)[0], 'select');
    if (ui.document.statements[0].kind === 'select') {
      assert.strictEqual(ui.document.statements[0].query.head.distinct, true);
      assert.strictEqual(ui.document.statements[0].query.autoOrder, true);
      assert.strictEqual(ui.document.statements[0].query.head.top?.count, '5');
    }
    assert.strictEqual(ui.document.statements[1].terminated, true);
    assert.strictEqual(lastUpdate(sink.messages).statements[1].terminated, true);

    setQueryBuilderTop(ui, sink, undefined);
    assert.strictEqual(
      ui.document.statements[0].kind === 'select'
        ? ui.document.statements[0].query.head.top
        : 'unexpected',
      undefined
    );
    setQueryBuilderTop(ui, sink, undefined);
    updateQueryBuilderStatement(ui, sink, 0, (statement) =>
      statement.kind === 'select'
        ? {
            ...statement,
            query: {
              ...statement.query,
              head: {
                ...statement.query.head,
                top: { count: '7', comments: [{ kind: 'line', raw: '// про топ' }] },
              },
            },
          }
        : statement
    );
    setQueryBuilderTop(ui, sink, '  ');
    assert.strictEqual(
      ui.document.statements[0].kind === 'select'
        ? ui.document.statements[0].query.head.top
        : 'unexpected',
      undefined
    );
    updateQueryBuilderStatement(ui, sink, 0, (statement) =>
      statement.kind === 'select'
        ? {
            ...statement,
            query: {
              ...statement.query,
              head: {
                ...statement.query.head,
                top: { count: '7', comments: [{ kind: 'line', raw: '// про топ' }] },
              },
            },
          }
        : statement
    );
    setQueryBuilderTop(ui, sink, '8');
    const top = ui.document.statements[0].kind === 'select'
      ? ui.document.statements[0].query.head.top
      : undefined;
    assert.strictEqual(top?.count, '8');
    assert.deepStrictEqual(top.comments, [{ kind: 'line', raw: '// про топ' }]);

    const withoutTop = createQueryBuilderUiState(initialState(parseOk('ВЫБРАТЬ 1')));
    const withoutTopSink = createSink();
    setQueryBuilderTop(withoutTop, withoutTopSink, ' 3 ');
    assert.strictEqual(
      withoutTop.document.statements[0].kind === 'select'
        ? withoutTop.document.statements[0].query.head.top?.count
        : undefined,
      '3'
    );

    const drop = parseOk('УНИЧТОЖИТЬ Вт');
    const dropUi = createQueryBuilderUiState(initialState(drop));
    const dropSink = createSink();
    setQueryBuilderDistinct(dropUi, dropSink, true);
    setQueryBuilderTop(dropUi, dropSink, '1');
    setQueryBuilderAutoOrder(dropUi, dropSink, true);
    assert.strictEqual(dropSink.messages.length, 0);

    const emptyUi = createQueryBuilderUiState(initialState({ statements: [] }));
    const emptySink = createSink();
    setQueryBuilderDistinct(emptyUi, emptySink, true);
    setQueryBuilderAutoOrder(emptyUi, emptySink, true);
    setQueryBuilderTop(emptyUi, emptySink, '1');
    setQueryBuilderTrailingSemicolon(emptyUi, emptySink, true);
    assert.strictEqual(emptySink.messages.length, 0);
  });

  test('добавление, удаление и перемещение инструкций пакета сохраняют границы и активную', () => {
    const ui = createQueryBuilderUiState(initialState({ statements: [] }));
    const sink = createSink();
    addQueryBuilderSelectStatement(ui, sink, ' Вт1 ');
    assert.strictEqual(ui.document.statements.length, 1);
    assert.strictEqual(ui.document.statements.map((statement) => statement.kind)[0], 'select');
    assert.strictEqual(
      ui.document.statements[0].kind === 'select' ? ui.document.statements[0].into : undefined,
      'Вт1'
    );
    assert.strictEqual(ui.activeStatementIndex, 0);

    addQueryBuilderSelectStatement(ui, sink);
    assert.strictEqual(ui.document.statements.length, 2);
    assert.strictEqual(ui.document.statements[0].terminated, true);
    assert.strictEqual(ui.document.statements[1].terminated, false);
    assert.strictEqual(
      ui.document.statements[1].kind === 'select' ? ui.document.statements[1].into : 'unexpected',
      undefined
    );
    assert.strictEqual(ui.activeStatementIndex, 1);

    addQueryBuilderDropStatement(ui, sink, ' Вт2 ');
    assert.strictEqual(ui.document.statements.length, 3);
    assert.strictEqual(ui.document.statements[1].terminated, true);
    assert.strictEqual(ui.document.statements[2].kind, 'drop');
    assert.strictEqual(dropTableAt(ui.document, 2), 'Вт2');
    addQueryBuilderDropStatement(ui, sink);
    assert.strictEqual(
      ui.document.statements[3].kind === 'drop' ? ui.document.statements[3].table : 'unexpected',
      ''
    );
    assert.strictEqual(ui.activeStatementIndex, 3);

    selectQueryBuilderStatement(ui, 2);
    removeQueryBuilderStatement(ui, sink, 1);
    assert.strictEqual(ui.document.statements.length, 3);
    assert.strictEqual(ui.activeStatementIndex, 1);
    removeQueryBuilderStatement(ui, sink, 10);
    removeQueryBuilderStatement(ui, sink, -1);
    assert.strictEqual(ui.document.statements.length, 3);

    selectQueryBuilderStatement(ui, 1);
    moveQueryBuilderStatement(ui, sink, 1, -1);
    assert.strictEqual(ui.document.statements.length, 3);
    assert.strictEqual(ui.activeStatementIndex, 0);
    assert.strictEqual(ui.document.statements[0].kind, 'drop');
    moveQueryBuilderStatement(ui, sink, 0, 1);
    assert.strictEqual(ui.activeStatementIndex, 1);
    assert.strictEqual(ui.document.statements[1].kind, 'drop');
    moveQueryBuilderStatement(ui, sink, 0, -1);
    moveQueryBuilderStatement(ui, sink, 2, 1);
    assert.strictEqual(ui.activeStatementIndex, 1);

    selectQueryBuilderStatement(ui, 0);
    moveQueryBuilderStatement(ui, sink, 2, -1);
    assert.strictEqual(ui.activeStatementIndex, 0);
    assert.strictEqual(ui.document.statements.map((statement) => statement.kind)[0], 'select');

    const two = createQueryBuilderUiState(initialState(parseOk('ВЫБРАТЬ 1; ВЫБРАТЬ 2')));
    selectQueryBuilderStatement(two, 0);
    const twoSink = createSink();
    moveQueryBuilderStatement(two, twoSink, 1, 1);
    assert.strictEqual(two.activeStatementIndex, 0);
    removeQueryBuilderStatement(two, twoSink, 0);
    assert.strictEqual(two.document.statements.length, 1);
    assert.strictEqual(two.activeStatementIndex, 0);

    const targetActive = createQueryBuilderUiState(initialState(parseOk('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 2')));
    selectQueryBuilderStatement(targetActive, 1);
    const targetActiveSink = createSink();
    moveQueryBuilderStatement(targetActive, targetActiveSink, 0, 1);
    assert.strictEqual(targetActive.activeStatementIndex, 0);
    assert.strictEqual(targetActive.document.statements[0].kind, 'drop');
  });

  test('availableFields учитывает источники активной инструкции, псевдонимы, синонимы и пустые таблицы', () => {
    const parsedDocument = parseOk([
      'ВЫБРАТЬ Т.Код',
      'ИЗ Справочник.Т КАК Т',
      'ЛЕВОЕ СОЕДИНЕНИЕ Справочник.У КАК У ПО Т.Код = У.Код',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Пустая ПО Т.Код = 1',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.БезПолей ПО Т.Код = 1',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Пробел ПО Т.Код = 1',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.НетПолей ПО Т.Код = 1',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Белый ПО Т.Код = 1',
    ].join('\n'));
    const document: QueryDocument = {
      ...parsedDocument,
      statements: parsedDocument.statements.map((statement) => {
        if (statement.kind !== 'select' || statement.query.head.from === null) {
          return statement;
        }
        return {
          ...statement,
          query: {
            ...statement.query,
            head: {
              ...statement.query.head,
              from: {
                ...statement.query.head.from,
                joins: statement.query.head.from.joins.map((join) => {
                  if (join.source.kind !== 'table') {
                    return join;
                  }
                  if (join.source.table === 'Справочник.Пробел') {
                    return { ...join, source: { ...join.source, alias: '  ' } };
                  }
                  if (join.source.table === 'Справочник.Белый') {
                    return { ...join, source: { ...join.source, table: '   ' } };
                  }
                  return join;
                }),
              },
            },
          },
        };
      }),
    };
    const state = {
      ...initialState(document, 0, {
        'Справочник.Т': [
          { name: 'Код', synonym: 'Код' },
          { name: 'Наименование', synonym: 'Наименование' },
        ],
        'Справочник.У': [{ name: 'Код' }, { name: 'Сумма', synonym: 'Сумма' }],
        'Справочник.Пустая': [],
        'Справочник.БезПолей': [],
        'Справочник.Пробел': [{ name: 'Код', synonym: 'Код пробел' }],
      }),
    };
    const ui = createQueryBuilderUiState(state);
    const headFields = [
      { value: 'Т.Код', label: 'Т.Код — Код' },
      { value: 'Т.Наименование', label: 'Т.Наименование — Наименование' },
      { value: 'У.Код', label: 'У.Код' },
      { value: 'У.Сумма', label: 'У.Сумма — Сумма' },
      { value: 'Справочник.Пробел.Код', label: 'Справочник.Пробел.Код — Код пробел' },
    ];
    assert.deepStrictEqual(availableQueryBuilderFields(ui), {
      head: headFields,
      unions: [],
      statement: headFields,
    });

    const emptyFields = { head: [], unions: [], statement: [] };
    const noFrom = parseOk('ВЫБРАТЬ 1');
    const noFromUi = createQueryBuilderUiState({ ...state, document: noFrom });
    assert.deepStrictEqual(availableQueryBuilderFields(noFromUi), emptyFields);
    const dropUi = createQueryBuilderUiState({ ...state, document: parseOk('УНИЧТОЖИТЬ Вт') });
    assert.deepStrictEqual(availableQueryBuilderFields(dropUi), emptyFields);
    const emptyUi = createQueryBuilderUiState({ ...state, document: { statements: [] } });
    assert.deepStrictEqual(availableQueryBuilderFields(emptyUi), emptyFields);
    const subquery = parseOk('ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П');
    const subqueryUi = createQueryBuilderUiState({ ...state, document: subquery });
    assert.deepStrictEqual(availableQueryBuilderFields(subqueryUi), emptyFields);
    const starTemp = parseOk([
      'ВЫБРАТЬ * ПОМЕСТИТЬ ВтЗвёздочка ИЗ Справочник.Неизвестная КАК Т;',
      'ВЫБРАТЬ * ИЗ ВтЗвёздочка КАК Вр',
    ].join('\n'));
    const starTempUi = createQueryBuilderUiState({
      ...state,
      document: starTemp,
      activeStatementIndex: 1,
    });
    assert.deepStrictEqual(availableQueryBuilderFields(starTempUi), emptyFields);
  });

  test('availableFields не дублирует одинаковые поля источников', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код',
      'ИЗ Справочник.Т КАК Т',
      'ВНУТРЕННЕЕ СОЕДИНЕНИЕ Справочник.Т КАК Т ПО Т.Код = Т.Код',
    ].join('\n'));
    const ui = createQueryBuilderUiState(
      initialState(document, 0, { 'Справочник.Т': [{ name: 'Код' }] })
    );
    const fields = [{ value: 'Т.Код', label: 'Т.Код' }];
    assert.deepStrictEqual(availableQueryBuilderFields(ui), {
      head: fields,
      unions: [],
      statement: fields,
    });
  });

  test('запрос полей: таблицы, нормализация и рекурсивный сбор по всему документу', () => {
    const sink = createSink();
    requestQueryBuilderTableFields(sink, '  Справочник.Т  ');
    requestQueryBuilderTableFields(sink, '   ');
    assert.deepStrictEqual(sink.messages, [{ type: 'requestTableFields', table: 'Справочник.Т' }]);

    const document = parseOk([
      'ВЫБРАТЬ Т.А ПОМЕСТИТЬ Вт',
      'ИЗ Справочник.Т КАК Т',
      'ЛЕВОЕ СОЕДИНЕНИЕ Справочник.У КАК У ПО Т.А = У.А;',
      'ВЫБРАТЬ П.А',
      'ИЗ (ВЫБРАТЬ Б.А ИЗ Справочник.Б КАК Б) КАК П',
      'ОБЪЕДИНИТЬ',
      'ВЫБРАТЬ В2.А ИЗ Справочник.В КАК В2;',
      'ВЫБРАТЬ * ИЗ Вт',
    ].join('\n'));
    const ui = createQueryBuilderUiState(
      initialState(document, 0, { 'Справочник.Т': [{ name: 'А' }] })
    );
    const initialSink = createSink();
    requestInitialQueryBuilderFields(ui, initialSink);
    assert.deepStrictEqual(initialSink.messages, [
      { type: 'requestTableFields', table: 'Справочник.У' },
      { type: 'requestTableFields', table: 'Справочник.Б' },
      { type: 'requestTableFields', table: 'Справочник.В' },
    ]);
    const repeated = createSink();
    requestInitialQueryBuilderFields(ui, repeated);
    assert.deepStrictEqual(repeated.messages, initialSink.messages);
    const emptySink = createSink();
    requestInitialQueryBuilderFields(createQueryBuilderUiState(initialState()), emptySink);
    assert.deepStrictEqual(emptySink.messages, []);
  });

  test('requestInitialQueryBuilderFields видит таблицы из подзапроса в ПЕРИОДАМИ', () => {
    const document = parseOk(
      'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Месяц, (ВЫБРАТЬ МИН(Д.Дата) ИЗ Документ.Другой КАК Д))'
    );
    const ui = createQueryBuilderUiState(initialState(document));
    const sink = createSink();
    requestInitialQueryBuilderFields(ui, sink);
    assert.deepStrictEqual(sink.messages, [
      { type: 'requestTableFields', table: 'Справочник.Т' },
      { type: 'requestTableFields', table: 'Документ.Другой' },
    ]);
  });

  test('обработчики host-сообщений не откатывают локальный документ без replaceDocument', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    const local = parseOk('ВЫБРАТЬ Т.Код ИЗ Справочник.Т КАК Т ГДЕ Т.Код = 1');
    ui.document = local;
    const hostDocument = parseOk('ВЫБРАТЬ 1; ВЫБРАТЬ 2');
    const hostState: QueryBuilderStateDto = {
      ...initialState(hostDocument, 1),
      fields: { 'Справочник.Т': [{ name: 'Код' }] },
    };
    const stateMessage: Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }> = {
      type: 'queryBuilderState',
      state: hostState,
      replaceDocument: false,
    };
    applyQueryBuilderHostState(ui, stateMessage);
    assert.strictEqual(ui.state, hostState);
    assert.strictEqual(ui.document, local);
    assert.strictEqual(ui.activeStatementIndex, 0);

    const replaceMessage: Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }> = {
      type: 'queryBuilderState',
      state: hostState,
      replaceDocument: true,
    };
    applyQueryBuilderHostState(ui, replaceMessage);
    assert.deepStrictEqual(ui.document, hostDocument);
    assert.notStrictEqual(ui.document, hostDocument);
    assert.strictEqual(ui.activeStatementIndex, 1);

    const beforePreview = ui.document;
    applyQueryBuilderHostPreview(ui, {
      type: 'queryBuilderPreview',
      previewQuery: 'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т',
      validationErrors: [],
    });
    assert.strictEqual(ui.state.previewQuery, 'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т');
    assert.deepStrictEqual(ui.state.validationErrors, []);
    assert.strictEqual(ui.document, beforePreview);

    applyQueryBuilderHostStatus(ui, {
      type: 'queryBuilderStatus',
      kind: 'error',
      message: 'Ошибка проверки',
    });
    assert.strictEqual(ui.statusKind, 'error');
    assert.strictEqual(ui.statusMessage, 'Ошибка проверки');
  });

  test('createEmptySelectStatement и updateQueryBuilderStatement работают с drop-инструкцией', () => {
    const statement: QueryStatement = createEmptySelectStatement();
    assert.strictEqual(statement.kind, 'select');
    const ui = createQueryBuilderUiState(initialState({ statements: [statement, { kind: 'drop', table: 'Вт', terminated: false }] }));
    selectQueryBuilderStatement(ui, 1);
    const sink = createSink();
    updateQueryBuilderStatement(ui, sink, 1, (current) =>
      current.kind === 'drop' ? { ...current, table: 'Другая' } : current
    );
    assert.strictEqual(ui.document.statements[1].kind, 'drop');
    assert.strictEqual(dropTableAt(ui.document, 1), 'Другая');
  });

  test('availableFields: ВТ предыдущей инструкции, виртуальные таблицы, подзапросы и активная УНИЧТОЖИТЬ', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК Код, Т.Наименование КАК Наим ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      [
        'ВЫБРАТЬ Вр.Код, П.Поле',
        'ИЗ Вт КАК Вр',
        'ЛЕВОЕ СОЕДИНЕНИЕ (ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск) КАК П ПО Вр.Код = П.Поле;',
      ].join('\n'),
      'ВЫБРАТЬ Ос.Количество ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК Ос;',
      'УНИЧТОЖИТЬ Вт',
    ].join('\n'));
    const fields = {
      'Справочник.Товары': [
        { name: 'Код', synonym: 'Код товара', type: 'Строка' },
        { name: 'Наименование', synonym: 'Наименование товара' },
      ],
      'Справочник.Склады': [{ name: 'Поле', synonym: 'Поле склада', type: 'Число' }],
      'РегистрНакопления.ТоварыНаСкладах.Остатки': [
        { name: 'Количество', synonym: 'Количество остаток', type: 'Число' },
      ],
    };
    const ui = createQueryBuilderUiState(initialState(document, 1, fields));
    const secondFields = [
      { value: 'Вр.Код', label: 'Вр.Код — Код товара' },
      { value: 'Вр.Наим', label: 'Вр.Наим — Наименование товара' },
      { value: 'П.Поле', label: 'П.Поле — Поле склада' },
    ];
    assert.deepStrictEqual(availableQueryBuilderFields(ui), {
      head: secondFields,
      unions: [],
      statement: secondFields,
    });
    selectQueryBuilderStatement(ui, 2);
    const thirdFields = [{ value: 'Ос.Количество', label: 'Ос.Количество — Количество остаток' }];
    assert.deepStrictEqual(availableQueryBuilderFields(ui), {
      head: thirdFields,
      unions: [],
      statement: thirdFields,
    });
    selectQueryBuilderStatement(ui, 3);
    assert.deepStrictEqual(availableQueryBuilderFields(ui), { head: [], unions: [], statement: [] });
  });

  test('availableFields разделяет ветви ОБЪЕДИНИТЬ и сохраняет контекст ВТ в объединённом списке', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК Код ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ Вр.Код ИЗ Вт КАК Вр',
      'ОБЪЕДИНИТЬ ВСЕ',
      'ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск',
      'ОБЪЕДИНИТЬ',
      'ВЫБРАТЬ Пр.В ИЗ Справочник.Прочее КАК Пр',
    ].join('\n'));
    const ui = createQueryBuilderUiState(
      initialState(document, 1, {
        'Справочник.Товары': [
          { name: 'Код', synonym: 'Код товара', type: 'Строка' },
          { name: 'Наименование', synonym: 'Наименование товара' },
        ],
        'Справочник.Склады': [{ name: 'Поле', synonym: 'Поле склада', type: 'Число' }],
        'Справочник.Прочее': [{ name: 'В' }],
      })
    );
    assert.deepStrictEqual(availableQueryBuilderFields(ui), {
      head: [{ value: 'Вр.Код', label: 'Вр.Код — Код товара' }],
      unions: [
        [{ value: 'Ск.Поле', label: 'Ск.Поле — Поле склада' }],
        [{ value: 'Пр.В', label: 'Пр.В' }],
      ],
      statement: [
        { value: 'Вр.Код', label: 'Вр.Код — Код товара' },
        { value: 'Ск.Поле', label: 'Ск.Поле — Поле склада' },
        { value: 'Пр.В', label: 'Пр.В' },
      ],
    });
  });

  test('availableFields подзапроса: поля внутренней области и ВТ, без полей внешней ветви', () => {
    const document = parseOk([
      'ВЫБРАТЬ Т.Код КАК X ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      'ВЫБРАТЬ Q.X ИЗ (ВЫБРАТЬ T.X ИЗ Вт КАК T) КАК Q',
    ].join('\n'));
    const fields = {
      'Справочник.Товары': [{ name: 'Код', synonym: 'Код товара', type: 'Строка' }],
      'Справочник.Склады': [{ name: 'Поле', synonym: 'Поле склада', type: 'Число' }],
    };
    const ui = createQueryBuilderUiState(initialState(document, 1, fields));
    const outer = document.statements[1];
    if (outer.kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    const source = outer.query.head.from?.source;
    if (source?.kind !== 'subquery') {
      assert.fail('Ожидался подзапрос в ИЗ');
    }
    const nestedFields = [{ value: 'T.X', label: 'T.X — Код товара' }];
    assert.deepStrictEqual(availableQueryBuilderFieldsForQuery(ui, source.query), {
      head: nestedFields,
      unions: [],
      statement: nestedFields,
    });

    const unionDocument = parseOk([
      'ВЫБРАТЬ Т.Код КАК X ПОМЕСТИТЬ Вт ИЗ Справочник.Товары КАК Т;',
      [
        'ВЫБРАТЬ Q.X ИЗ (',
        '  ВЫБРАТЬ T.X ИЗ Вт КАК T',
        '  ОБЪЕДИНИТЬ ВСЕ',
        '  ВЫБРАТЬ Ск.Поле ИЗ Справочник.Склады КАК Ск',
        ') КАК Q',
      ].join('\n'),
    ].join('\n'));
    const unionUi = createQueryBuilderUiState(initialState(unionDocument, 1, fields));
    const unionOuter = unionDocument.statements[1];
    if (unionOuter.kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    const unionSource = unionOuter.query.head.from?.source;
    if (unionSource?.kind !== 'subquery') {
      assert.fail('Ожидался подзапрос в ИЗ');
    }
    assert.deepStrictEqual(availableQueryBuilderFieldsForQuery(unionUi, unionSource.query), {
      head: nestedFields,
      unions: [[{ value: 'Ск.Поле', label: 'Ск.Поле — Поле склада' }]],
      statement: [
        { value: 'T.X', label: 'T.X — Код товара' },
        { value: 'Ск.Поле', label: 'Ск.Поле — Поле склада' },
      ],
    });

    const emptyUi = createQueryBuilderUiState(initialState({ statements: [] }, 0, fields));
    const noTempQuery = parseOk('ВЫБРАТЬ T.X ИЗ Вт КАК T');
    if (noTempQuery.statements[0].kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    assert.deepStrictEqual(
      availableQueryBuilderFieldsForQuery(emptyUi, noTempQuery.statements[0].query),
      { head: [], unions: [], statement: [] }
    );
  });

  test('переключатель РАЗРЕШЕННЫЕ: установка, снятие и предпросмотр', () => {
    const document = parseOk('ВЫБРАТЬ Т.Код ИЗ Справочник.Т КАК Т');
    const ui = createQueryBuilderUiState(initialState(document));
    const sink = createSink();
    setQueryBuilderAllowed(ui, sink, false);
    if (ui.document.statements[0].kind !== 'select') {
      assert.fail('Ожидалась инструкция ВЫБРАТЬ');
    }
    assert.strictEqual('allowed' in ui.document.statements[0].query.head, false);

    setQueryBuilderAllowed(ui, sink, true);
    const head = ui.document.statements[0].query.head;
    assert.strictEqual(head.allowed, true);
    assert.ok(generateQueryDocument(ui.document).startsWith('ВЫБРАТЬ РАЗРЕШЕННЫЕ'));
    setQueryBuilderAllowed(ui, sink, true);
    assert.strictEqual(head.allowed, true);

    setQueryBuilderAllowed(ui, sink, false);
    assert.strictEqual('allowed' in ui.document.statements[0].query.head, false);
    assert.strictEqual(generateQueryDocument(ui.document).startsWith('ВЫБРАТЬ РАЗРЕШЕННЫЕ'), false);
    setQueryBuilderAllowed(ui, sink, false);

    const dropUi = createQueryBuilderUiState(initialState(parseOk('УНИЧТОЖИТЬ Вт')));
    const dropSink = createSink();
    setQueryBuilderAllowed(dropUi, dropSink, true);
    setQueryBuilderAllowed(dropUi, dropSink, false);
    const emptyUi = createQueryBuilderUiState(initialState({ statements: [] }));
    const emptySink = createSink();
    setQueryBuilderAllowed(emptyUi, emptySink, true);
    assert.strictEqual(dropSink.messages.length, 0);
    assert.strictEqual(emptySink.messages.length, 0);
  });

  test('реестр ошибок выражений: установка, повтор, сообщения и очистка', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    assert.strictEqual(hasQueryBuilderExpressionErrors(ui), false);
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), []);

    setQueryBuilderExpressionError(ui, 'expression-1', 'Ожидалось выражение.');
    assert.strictEqual(hasQueryBuilderExpressionErrors(ui), true);
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), ['Ожидалось выражение.']);
    const firstState = ui.expressionErrors;
    setQueryBuilderExpressionError(ui, 'expression-1', 'Ожидалось выражение.');
    assert.strictEqual(ui.expressionErrors, firstState);

    setQueryBuilderExpressionError(ui, 'expression-1', 'Не хватает операнда.');
    setQueryBuilderExpressionError(ui, 'expression-2', 'Неверный оператор.');
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), [
      'Не хватает операнда.',
      'Неверный оператор.',
    ]);
    setQueryBuilderExpressionError(ui, 'expression-1', '');
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), ['Неверный оператор.']);

    clearQueryBuilderExpressionError(ui, 'missing');
    setQueryBuilderExpressionError(ui, 'missing', '');
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), ['Неверный оператор.']);
    clearQueryBuilderExpressionError(ui, 'expression-2');
    assert.strictEqual(hasQueryBuilderExpressionErrors(ui), false);
    assert.deepStrictEqual(queryBuilderExpressionErrors(ui), []);
  });

  test('добавление, удаление и перемещение сохраняют комментарии и завершающие ;', () => {
    const document = parseOk([
      '// первый',
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт;',
      '// второй',
      'УНИЧТОЖИТЬ Вт;',
    ].join('\n'));
    const firstComments = document.statements[0].comments;
    const secondComments = document.statements[1].comments;
    assert.ok(firstComments !== undefined && secondComments !== undefined);
    const ui = createQueryBuilderUiState(initialState(document));
    const sink = createSink();
    addQueryBuilderSelectStatement(ui, sink, 'Вт2');
    assert.deepStrictEqual(ui.document.statements[0].comments, firstComments);
    assert.deepStrictEqual(ui.document.statements[1].comments, secondComments);
    assert.strictEqual(ui.document.statements[0].terminated, true);
    assert.strictEqual(ui.document.statements[1].terminated, true);
    assert.strictEqual(ui.document.statements[2].terminated, false);

    moveQueryBuilderStatement(ui, sink, 2, -1);
    assert.deepStrictEqual(ui.document.statements[2].comments, secondComments);
    assert.strictEqual(ui.document.statements[2].terminated, true);
    assert.strictEqual(ui.activeStatementIndex, 1);

    removeQueryBuilderStatement(ui, sink, 1);
    assert.deepStrictEqual(ui.document.statements[0].comments, firstComments);
    assert.deepStrictEqual(ui.document.statements[1].comments, secondComments);
    assert.strictEqual(ui.document.statements.length, 2);

    setQueryBuilderTrailingSemicolon(ui, sink, false);
    assert.strictEqual(ui.document.statements[1].terminated, false);
    assert.deepStrictEqual(ui.document.statements[0].comments, firstComments);
    setQueryBuilderTrailingSemicolon(ui, sink, true);
    assert.strictEqual(ui.document.statements[1].terminated, true);
  });

  test('при ошибках выражений переключение и изменение инструкций блокируются со статусом', () => {
    const document = parseOk('ВЫБРАТЬ 1; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 2');
    const ui = createQueryBuilderUiState(initialState(document, 0));
    setQueryBuilderExpressionError(ui, 'expression-1', 'Не хватает операнда.');
    const sink = createSink();
    const originalDocument = ui.document;
    const originalStatements = ui.document.statements;
    const expectedMessage = 'Исправьте ошибки в выражениях перед переключением или изменением инструкций.';
    const assertBlocked = (action: () => void): void => {
      ui.statusKind = 'idle';
      ui.statusMessage = '';
      const beforeActive = ui.activeStatementIndex;
      const beforeMessages = sink.messages.length;
      action();
      assert.strictEqual(ui.document, originalDocument);
      assert.strictEqual(ui.document.statements, originalStatements);
      assert.strictEqual(ui.activeStatementIndex, beforeActive);
      assert.strictEqual(ui.statusKind, 'error');
      assert.strictEqual(ui.statusMessage, expectedMessage);
      assert.strictEqual(sink.messages.length, beforeMessages);
    };

    assertBlocked(() => selectQueryBuilderStatement(ui, 1));
    assertBlocked(() => addQueryBuilderSelectStatement(ui, sink, 'Вт1'));
    assertBlocked(() => addQueryBuilderDropStatement(ui, sink, 'Вт2'));
    assertBlocked(() => removeQueryBuilderStatement(ui, sink, 0));
    assertBlocked(() => moveQueryBuilderStatement(ui, sink, 0, 1));

    clearQueryBuilderExpressionError(ui, 'expression-1');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');
    selectQueryBuilderStatement(ui, 1);
    assert.strictEqual(ui.activeStatementIndex, 1);
    moveQueryBuilderStatement(ui, sink, 1, -1);
    assert.strictEqual(ui.activeStatementIndex, 0);
    addQueryBuilderSelectStatement(ui, sink, 'Вт3');
    assert.strictEqual(ui.document.statements.length, 4);
    addQueryBuilderDropStatement(ui, sink, 'Вт4');
    assert.strictEqual(ui.document.statements.length, 5);
    removeQueryBuilderStatement(ui, sink, 4);
    assert.strictEqual(ui.document.statements.length, 4);
    assert.strictEqual(sink.messages.length, 4);
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');
  });

  test('исправление последней ошибки выражения очищает статус блокировки, но не чужой статус', () => {
    const ui = createQueryBuilderUiState(initialState(parseOk('ВЫБРАТЬ 1; ВЫБРАТЬ 2')));
    const sink = createSink();

    setQueryBuilderExpressionError(ui, 'expression-1', 'Ошибка 1.');
    setQueryBuilderExpressionError(ui, 'expression-2', 'Ошибка 2.');
    selectQueryBuilderStatement(ui, 1);
    assert.strictEqual(ui.statusMessage, QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE);

    clearQueryBuilderExpressionError(ui, 'expression-1');
    assert.strictEqual(ui.statusKind, 'error');
    assert.strictEqual(ui.statusMessage, QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE);

    clearQueryBuilderExpressionError(ui, 'expression-2');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');

    setQueryBuilderExpressionError(ui, 'confirm-1', 'Ошибка подтверждения.');
    confirmQueryBuilderDocument(ui, sink);
    assert.strictEqual(ui.statusMessage, QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE);
    setQueryBuilderExpressionError(ui, 'confirm-1', '');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');

    setQueryBuilderExpressionError(ui, 'other-1', 'Ошибка.');
    applyQueryBuilderHostStatus(ui, {
      type: 'queryBuilderStatus',
      kind: 'error',
      message: 'Ошибка валидации',
    });
    clearQueryBuilderExpressionError(ui, 'other-1');
    assert.strictEqual(ui.statusKind, 'error');
    assert.strictEqual(ui.statusMessage, 'Ошибка валидации');

    applyQueryBuilderHostStatus(ui, {
      type: 'queryBuilderStatus',
      kind: 'success',
      message: '',
    });
    setQueryBuilderExpressionError(ui, 'other-2', 'Ошибка.');
    clearQueryBuilderExpressionError(ui, 'other-2');
    assert.strictEqual(ui.statusKind, 'success');
    assert.strictEqual(ui.statusMessage, '');
  });

  test('очистка параметра табличного источника оставляет null-слот без сдвига', () => {
    const document = parseOk([
      'ВЫБРАТЬ 1',
      'ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, Товар = &Товар) КАК О',
    ].join('\n'));
    const source = tableSourceOf(document);
    const sourceParameters = source.parameters;
    assert.ok(sourceParameters !== undefined);
    assert.strictEqual(sourceParameters.length, 2);

    const cleared = clearQueryTableSourceParameter(source, 0);
    assert.notStrictEqual(cleared, source);
    assert.notStrictEqual(cleared.parameters, source.parameters);
    assert.strictEqual(cleared.parameters?.[0], null);
    assert.strictEqual(sourceParameters[0] === null, false);
    const clearedQuery = generateQueryDocument(withTableSource(document, cleared));
    assert.ok(clearedQuery.includes('Остатки(, Товар = &Товар)'), clearedQuery);

    const restored = setQueryTableSourceParameter(cleared, 0, { kind: 'parameter', name: 'Дата' });
    assert.deepStrictEqual(restored.parameters?.[0], { kind: 'parameter', name: 'Дата' });
    const restoredQuery = generateQueryDocument(withTableSource(document, restored));
    assert.ok(restoredQuery.includes('Остатки(&Дата, Товар = &Товар)'), restoredQuery);

    assert.strictEqual(
      setQueryTableSourceParameter(source, 1.5, { kind: 'parameter', name: 'X' }),
      source
    );
    assert.strictEqual(
      setQueryTableSourceParameter(source, -1, { kind: 'parameter', name: 'X' }),
      source
    );
    assert.strictEqual(
      setQueryTableSourceParameter(source, 2, { kind: 'parameter', name: 'X' }),
      source
    );
    assert.strictEqual(clearQueryTableSourceParameter(source, -1), source);

    const withoutParameters: QueryTableSource = { kind: 'table', table: 'Справочник.Т' };
    assert.strictEqual(
      setQueryTableSourceParameter(withoutParameters, 0, { kind: 'parameter', name: 'X' }),
      withoutParameters
    );

    const tailDocument = parseOk(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, &Товар) КАК О'
    );
    const tailCleared = clearQueryTableSourceParameter(tableSourceOf(tailDocument), 1);
    assert.deepStrictEqual(tailCleared.parameters?.map((parameter) => parameter === null), [false, true]);
    const tailQuery = generateQueryDocument(withTableSource(tailDocument, tailCleared));
    assert.ok(tailQuery.includes('Остатки(&Дата, )'), tailQuery);
    const tailRoundtrip = tableSourceOf(parseOk(tailQuery));
    const tailParameters = tailRoundtrip.parameters;
    assert.ok(tailParameters !== undefined);
    assert.strictEqual(tailParameters.length, 2);
    assert.strictEqual(tailParameters[1], null);

    const singleDocument = parseOk('ВЫБРАТЬ 1 ИЗ Справочник.Т.Остатки(&Дата) КАК О');
    const singleCleared = clearQueryTableSourceParameter(tableSourceOf(singleDocument), 0);
    assert.deepStrictEqual(singleCleared.parameters, [null]);
    const singleQuery = generateQueryDocument(withTableSource(singleDocument, singleCleared));
    assert.ok(singleQuery.includes('Остатки()'), singleQuery);
  });

  test('предпросмотр с ошибками валидации показывает их и не откатывает локальный документ', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    const local = parseOk('ВЫБРАТЬ Т.Код ИЗ Справочник.Т КАК Т; УНИЧТОЖИТЬ Вт');
    ui.document = local;
    applyQueryBuilderHostPreview(ui, {
      type: 'queryBuilderPreview',
      previewQuery: 'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т;\nУНИЧТОЖИТЬ Вт',
      validationErrors: ['Инструкция 2: временная таблица «Вт» не существует.'],
    });
    assert.strictEqual(ui.document, local);
    assert.strictEqual(
      ui.state.previewQuery,
      'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т;\nУНИЧТОЖИТЬ Вт'
    );
    assert.deepStrictEqual(ui.state.validationErrors, [
      'Инструкция 2: временная таблица «Вт» не существует.',
    ]);
  });

  test('бюджет DTO: превышение по узлам и глубине блокирует update и confirm, сохраняя документ', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    const sink = createSink();
    const cases: readonly [QueryDocument, 'nodes' | 'depth'][] = [
      [exceedingNodesDocument(), 'nodes'],
      [exceedingDepthDocument(), 'depth'],
    ];
    for (const [document, violation] of cases) {
      assert.strictEqual(queryDocumentBudgetViolation(document), violation);
      const before = sink.messages.length;
      applyQueryBuilderDocument(ui, sink, document);
      assert.strictEqual(ui.document, document);
      assert.strictEqual(ui.statusKind, 'error');
      assert.strictEqual(ui.statusMessage, QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE);
      assert.deepStrictEqual(sink.messages.slice(before), [{ type: 'documentPending' }]);

      ui.statusKind = 'idle';
      ui.statusMessage = '';
      confirmQueryBuilderDocument(ui, sink);
      assert.strictEqual(ui.document, document);
      assert.strictEqual(ui.statusKind, 'error');
      assert.strictEqual(ui.statusMessage, QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE);
      assert.deepStrictEqual(sink.messages.slice(before + 1), [{ type: 'documentPending' }]);
    }

    const recovered = baseDocument();
    applyQueryBuilderDocument(ui, sink, recovered);
    assert.strictEqual(sink.messages.length, 5);
    assert.strictEqual(lastUpdate(sink.messages).statements[0].kind, 'select');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');
    confirmQueryBuilderDocument(ui, sink);
    assert.strictEqual(sink.messages.length, 6);
    assert.strictEqual(sink.messages[5].type, 'confirm');
    assert.deepStrictEqual(
      sink.messages.map((message) => message.type),
      [
        'documentPending',
        'documentPending',
        'documentPending',
        'documentPending',
        'update',
        'confirm',
      ]
    );
  });

  test('после блокировки бюджета валидный update не шлёт признак pending и снимает статус', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    const sink = createSink();
    applyQueryBuilderDocument(ui, sink, exceedingDepthDocument());
    assert.deepStrictEqual(sink.messages, [{ type: 'documentPending' }]);
    const reduced = parseOk('ВЫБРАТЬ Т.Код, Т.Наименование ИЗ Справочник.Т КАК Т');
    applyQueryBuilderDocument(ui, sink, reduced);
    assert.deepStrictEqual(sink.messages.map((message) => message.type), [
      'documentPending',
      'update',
    ]);
    assert.strictEqual(lastUpdate(sink.messages).statements.length, 1);
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');
  });

  test('преобразование вида источника сохраняет псевдоним и комментарии', () => {
    const defaultQuery = createDefaultSubqueryQuery();
    assert.deepStrictEqual(
      defaultQuery.head.select.map((item) => item.alias),
      ['Поле']
    );
    assert.strictEqual(
      generateQueryDocument({ statements: [{ kind: 'select', query: defaultQuery, terminated: false }] }),
      'ВЫБРАТЬ\n\t1 КАК Поле'
    );
    assert.deepStrictEqual(createDefaultSubquerySource(), {
      kind: 'subquery',
      alias: 'Подзапрос',
      query: defaultQuery,
    });
    assert.strictEqual(createDefaultSubquerySource('  ').alias, 'Подзапрос');
    assert.strictEqual(createDefaultSubquerySource(' П ').alias, 'П');

    const comment = { kind: 'line' as const, raw: '// источник' };
    assert.deepStrictEqual(convertTableSourceToSubquery({ kind: 'table', table: '' }), {
      kind: 'subquery',
      alias: 'Подзапрос',
      query: defaultQuery,
    });
    assert.deepStrictEqual(
      convertTableSourceToSubquery({ kind: 'table', table: 'Т', alias: ' Т1 ', comments: [comment] }),
      {
        kind: 'subquery',
        alias: 'Т1',
        query: defaultQuery,
        comments: [comment],
      }
    );
    assert.deepStrictEqual(
      convertTableSourceToSubquery({ kind: 'table', table: 'Т', alias: '   ' }),
      {
        kind: 'subquery',
        alias: 'Подзапрос',
        query: defaultQuery,
      }
    );
    assert.deepStrictEqual(
      convertSubquerySourceToTable({ kind: 'subquery', alias: ' П ', query: defaultQuery, comments: [comment] }),
      { kind: 'table', table: '', alias: 'П', comments: [comment] }
    );
    assert.deepStrictEqual(
      convertSubquerySourceToTable({ kind: 'subquery', alias: ' ', query: defaultQuery }),
      { kind: 'table', table: '' }
    );
  });

  test('withinJsonSerializationDepth ограничивает фактическую вложенность объектов и массивов', () => {
    assert.strictEqual(withinJsonSerializationDepth(null), true);
    assert.strictEqual(withinJsonSerializationDepth(42), true);
    assert.strictEqual(withinJsonSerializationDepth([1, 'а', null, {}]), true);

    let allowed: unknown = 1;
    for (let index = 0; index < MAX_JSON_SERIALIZATION_DEPTH; index++) {
      allowed = { next: allowed };
    }
    assert.strictEqual(withinJsonSerializationDepth(allowed), true);

    let arrayAllowed: unknown = 1;
    for (let index = 0; index < MAX_JSON_SERIALIZATION_DEPTH; index++) {
      arrayAllowed = [arrayAllowed];
    }
    assert.strictEqual(withinJsonSerializationDepth(arrayAllowed), true);

    let rejected: unknown = 1;
    for (let index = 0; index <= MAX_JSON_SERIALIZATION_DEPTH; index++) {
      rejected = { next: rejected };
    }
    assert.strictEqual(withinJsonSerializationDepth(rejected), false);

    const deepFieldAccess = parseOk(`ВЫБРАТЬ (1)${'.Поле'.repeat(MAX_JSON_SERIALIZATION_DEPTH + 10)}`);
    assert.strictEqual(withinJsonSerializationDepth(deepFieldAccess), false);
  });

  test('queryDocumentBudgetViolation принимает плоские значения и null в пределах лимита', () => {
    assert.strictEqual(queryDocumentBudgetViolation(null), undefined);
    assert.strictEqual(queryDocumentBudgetViolation({ statements: [], trailingComments: null }), undefined);
    assert.strictEqual(queryDocumentBudgetViolation({ list: [1, 'а', false, null, {}] }), undefined);

    let expression: QueryExpression = { kind: 'name', parts: ['А'] };
    for (let index = 0; index < 500; index++) {
      expression = { kind: 'paren', expression };
    }
    assert.strictEqual(
      queryDocumentBudgetViolation(withSingleExpression(baseDocument(), expression)),
      undefined
    );
  });

  test('плоская цепочка из 600 слагаемых проходит бюджет и подтверждение', () => {
    const terms = Array.from({ length: 600 }, () => '1').join(' + ');
    const document = parseOk(`ВЫБРАТЬ ${terms}`);
    assert.strictEqual(queryDocumentBudgetViolation(document), undefined);
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    const sink = createSink();
    applyQueryBuilderDocument(ui, sink, document);
    assert.strictEqual(sink.messages.length, 1);
    confirmQueryBuilderDocument(ui, sink);
    assert.strictEqual(sink.messages.length, 2);
    assert.strictEqual(sink.messages[1].type, 'confirm');
  });

  test('клон документа сохраняет прототип, собственный __proto__, undefined/null и работает с reactive Proxy', () => {
    const parsed = parseOk('ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т');
    const withParameters = withTableSource(parsed, {
      kind: 'table',
      table: 'Справочник.Т',
      parameters: [null, { kind: 'parameter', name: 'П' }],
    });
    const withUndefined = { ...withParameters, trailingComments: undefined } as QueryDocument;
    const cloned = cloneQueryDocument(withUndefined);
    assert.notStrictEqual(cloned, withUndefined);
    assert.notStrictEqual(cloned.statements, withUndefined.statements);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(cloned, 'trailingComments'), true);
    assert.strictEqual((cloned as unknown as Record<string, unknown>).trailingComments, undefined);
    const clonedSource = tableSourceOf(cloned);
    assert.deepStrictEqual(clonedSource.parameters, [null, { kind: 'parameter', name: 'П' }]);

    const proxied = reactive(parsed);
    const proxiedClone = cloneQueryDocument(proxied);
    assert.notStrictEqual(proxiedClone, parsed);
    assert.notStrictEqual(proxiedClone.statements, parsed.statements);
    assert.deepStrictEqual(proxiedClone, parsed);

    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, {
      statements: [],
    }) as unknown as QueryDocument;
    const nullPrototypeClone = cloneQueryDocument(nullPrototype);
    assert.strictEqual(Object.getPrototypeOf(nullPrototypeClone), null);
    assert.notStrictEqual(nullPrototypeClone, nullPrototype);
    assert.deepStrictEqual(nullPrototypeClone.statements, []);

    const ownProtoSource = JSON.parse(
      '{"statements":[],"__proto__":{"marker":true}}'
    ) as QueryDocument;
    const ownProtoClone = cloneQueryDocument(ownProtoSource);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(ownProtoClone, '__proto__'), {
      value: { marker: true },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    assert.strictEqual(Object.getPrototypeOf(ownProtoClone), Object.prototype);
  });

  test('плоские цепочки из 5000 узлов проходят клон, update и confirm без RangeError', () => {
    const fieldChain = parseOk(`ВЫБРАТЬ (А).${Array.from({ length: 5000 }, () => 'Б').join('.')}`);
    let sumExpression: QueryExpression = { kind: 'literal', literalKind: 'number', raw: '1' };
    for (let index = 1; index < 5000; index++) {
      sumExpression = {
        kind: 'binary',
        operator: '+',
        left: sumExpression,
        right: { kind: 'literal', literalKind: 'number', raw: '1' },
      };
    }
    const sumChain = withSingleExpression(baseDocument(), sumExpression);

    for (const document of [fieldChain, sumChain]) {
      assert.strictEqual(queryDocumentBudgetViolation(document), undefined);
      const cloned = cloneQueryDocument(document);
      assert.notStrictEqual(cloned, document);
      const expectedText = generateQueryDocument(document);
      assert.strictEqual(generateQueryDocument(cloned), expectedText);

      const initialUi = createQueryBuilderUiState(initialState(document));
      assert.notStrictEqual(initialUi.document, document);
      assert.strictEqual(generateQueryDocument(initialUi.document), expectedText);

      const ui = createQueryBuilderUiState(initialState(baseDocument()));
      const sink = createSink();
      applyQueryBuilderDocument(ui, sink, document);
      assert.strictEqual(ui.document, document);
      assert.strictEqual(sink.messages.length, 1);
      const updateMessage = sink.messages[0];
      if (updateMessage.type !== 'update') {
        assert.fail(`ожидалось update, получено ${updateMessage.type}`);
      }
      assert.notStrictEqual(updateMessage.document, document);
      assert.strictEqual(generateQueryDocument(updateMessage.document), expectedText);
      const parsedUpdate = parseQueryBuilderUiMessage({ ...updateMessage, sessionId: 1 });
      if (parsedUpdate?.type !== 'update') {
        assert.fail('хост должен принять update с глубокой плоской цепочкой');
      }
      assert.strictEqual(generateQueryDocument(parsedUpdate.document), expectedText);

      confirmQueryBuilderDocument(ui, sink);
      assert.strictEqual(sink.messages.length, 2);
      const confirmMessage = sink.messages[1];
      if (confirmMessage.type !== 'confirm') {
        assert.fail(`ожидалось confirm, получено ${confirmMessage.type}`);
      }
      assert.notStrictEqual(confirmMessage.document, document);
      assert.strictEqual(generateQueryDocument(confirmMessage.document), expectedText);
      const parsedConfirm = parseQueryBuilderUiMessage({ ...confirmMessage, sessionId: 1 });
      if (parsedConfirm?.type !== 'confirm') {
        assert.fail('хост должен принять confirm с глубокой плоской цепочкой');
      }
      assert.strictEqual(generateQueryDocument(parsedConfirm.document), expectedText);
    }
  });

  test('confirmQueryBuilderDocument блокируется при ошибках выражений', () => {
    const ui = createQueryBuilderUiState(initialState(baseDocument()));
    setQueryBuilderExpressionError(ui, 'expression-1', 'Не хватает операнда.');
    const sink = createSink();
    confirmQueryBuilderDocument(ui, sink);
    assert.strictEqual(sink.messages.length, 0);
    assert.strictEqual(ui.statusKind, 'error');
    assert.strictEqual(ui.statusMessage, QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE);
    setQueryBuilderExpressionError(ui, 'expression-1', '');
    assert.strictEqual(ui.statusKind, 'idle');
    assert.strictEqual(ui.statusMessage, '');
  });
});
