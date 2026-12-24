import * as assert from 'assert';
import {
  applyQueryBuilderHostPreview,
  applyQueryBuilderHostState,
  applyQueryBuilderHostStatus,
  applyQueryBuilderModel,
  availableQueryBuilderFields,
  createQueryBuilderUiState,
  requestInitialQueryBuilderFields,
  requestQueryBuilderTableFields,
  setQueryBuilderAutoOrder,
  setQueryBuilderDistinct,
  setQueryBuilderTrailingSemicolon,
} from '../../domain/query/QueryBuilderUiState';
import type {
  QueryBuilderHostMessage,
  QueryBuilderStateDto,
  QueryBuilderUiMessage,
} from '../../domain/query/QueryBuilderProtocol';
import { createEmptyQueryModel, type QueryModel } from '../../domain/query/QueryModel';

function initialState(model: QueryModel = createEmptyQueryModel()): QueryBuilderStateDto {
  return {
    mode: 'create',
    model,
    previewQuery: 'ВЫБРАТЬ',
    validationErrors: ['Не выбрана таблица источника (ИЗ).'],
    tables: [{ name: 'Справочник.Т', kind: 'Catalog', objectName: 'Т' }],
    fields: {},
  };
}

function baseModel(): QueryModel {
  return {
    ...createEmptyQueryModel(),
    select: [{ expression: 'Т.Код' }],
    from: { table: 'Справочник.Т', alias: 'Т' },
  };
}

function createSink(): { messages: QueryBuilderUiMessage[]; send: (message: QueryBuilderUiMessage) => void } {
  const messages: QueryBuilderUiMessage[] = [];
  return { messages, send: (message) => messages.push(message) };
}

suite('Конструктор запросов 1С: чистая UI-логика (#256)', () => {
  test('начальное состояние клонирует модель и задаёт значения по умолчанию', () => {
    const model = baseModel();
    const input = initialState(model);
    const ui = createQueryBuilderUiState(input);
    assert.notStrictEqual(ui.model, model);
    assert.deepStrictEqual(ui.model, model);
    assert.strictEqual(ui.state, input);
    assert.strictEqual(ui.selectedField, '');
    assert.strictEqual(ui.statusMessage, '');
    assert.strictEqual(ui.statusKind, 'idle');
  });

  test('availableFields учитывает источники, псевдонимы, синонимы и пустые таблицы', () => {
    const model: QueryModel = {
      ...baseModel(),
      joins: [
        { kind: 'left', source: { table: 'Справочник.У' }, condition: 'Т.Код = У.Код' },
        { kind: 'inner', source: { table: '   ' }, condition: 'Т.Код = 1' },
        { kind: 'inner', source: { table: 'Справочник.В', alias: '  ' }, condition: 'Т.Код = В.Код' },
        { kind: 'inner', source: { table: 'Справочник.БезПолей' }, condition: 'Т.Код = 1' },
      ],
    };
    const state = {
      ...initialState(model),
      fields: {
        'Справочник.Т': [
          { name: 'Код', synonym: 'Код' },
          { name: 'Наименование', synonym: 'Наименование' },
        ],
        'Справочник.У': [{ name: 'Код' }, { name: 'Сумма', synonym: 'Сумма' }],
        'Справочник.В': [{ name: 'Код', synonym: 'Код валюты' }],
      },
    };
    const ui = createQueryBuilderUiState(state);
    assert.deepStrictEqual(availableQueryBuilderFields(ui), [
      { value: 'Т.Код', label: 'Т.Код — Код' },
      { value: 'Т.Наименование', label: 'Т.Наименование — Наименование' },
      { value: 'Справочник.У.Код', label: 'Справочник.У.Код' },
      { value: 'Справочник.У.Сумма', label: 'Справочник.У.Сумма — Сумма' },
      { value: 'Справочник.В.Код', label: 'Справочник.В.Код — Код валюты' },
    ]);

    ui.model = { ...ui.model, from: null, joins: [] };
    assert.deepStrictEqual(availableQueryBuilderFields(ui), []);
  });

  test('изменение модели и переключатели отправляют update с копией модели', () => {
    const ui = createQueryBuilderUiState(initialState(baseModel()));
    const sink = createSink();
    const next: QueryModel = { ...ui.model, where: 'Т.Код = &Код' };
    applyQueryBuilderModel(ui, sink, next);
    assert.strictEqual(ui.model, next);
    assert.deepStrictEqual(sink.messages, [{ type: 'update', model: next }]);
    assert.notStrictEqual((sink.messages[0] as { model: QueryModel }).model, next);

    setQueryBuilderDistinct(ui, sink, true);
    setQueryBuilderAutoOrder(ui, sink, true);
    setQueryBuilderTrailingSemicolon(ui, sink, true);
    assert.strictEqual(ui.model.distinct, true);
    assert.strictEqual(ui.model.autoOrder, true);
    assert.strictEqual(ui.model.trailingSemicolon, true);
    const trailing = sink.messages[sink.messages.length - 1] as { type: string; model: QueryModel };
    assert.strictEqual(trailing.type, 'update');
    assert.strictEqual(trailing.model.trailingSemicolon, true);

    requestQueryBuilderTableFields(sink, '  Справочник.Т  ');
    requestQueryBuilderTableFields(sink, '   ');
    assert.deepStrictEqual(sink.messages[sink.messages.length - 1], {
      type: 'requestTableFields',
      table: 'Справочник.Т',
    });
    assert.strictEqual(
      sink.messages.filter((message) => message.type === 'requestTableFields').length,
      1
    );
  });

  test('обработчики host-сообщений не откатывают локальную модель без replaceModel', () => {
    const ui = createQueryBuilderUiState(initialState(baseModel()));
    const localModel: QueryModel = { ...ui.model, where: 'Т.Код = 1' };
    ui.model = localModel;
    const hostState: QueryBuilderStateDto = {
      ...initialState({ ...baseModel(), where: 'Т.Старое = 1' }),
      fields: { 'Справочник.Т': [{ name: 'Код' }] },
    };
    const stateMessage: Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }> = {
      type: 'queryBuilderState',
      state: hostState,
      replaceModel: false,
    };
    applyQueryBuilderHostState(ui, stateMessage);
    assert.strictEqual(ui.state, hostState);
    assert.strictEqual(ui.model, localModel);

    const replaceMessage: Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }> = {
      type: 'queryBuilderState',
      state: hostState,
      replaceModel: true,
    };
    applyQueryBuilderHostState(ui, replaceMessage);
    assert.deepStrictEqual(ui.model, hostState.model);
    assert.notStrictEqual(ui.model, hostState.model);

    const modelBeforePreview = ui.model;
    applyQueryBuilderHostPreview(ui, {
      type: 'queryBuilderPreview',
      previewQuery: 'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т',
      validationErrors: [],
    });
    assert.strictEqual(ui.state.previewQuery, 'ВЫБРАТЬ\n\tТ.Код\nИЗ\n\tСправочник.Т КАК Т');
    assert.deepStrictEqual(ui.state.validationErrors, []);
    assert.strictEqual(ui.model, modelBeforePreview);

    applyQueryBuilderHostStatus(ui, {
      type: 'queryBuilderStatus',
      kind: 'error',
      message: 'Ошибка проверки',
    });
    assert.strictEqual(ui.statusKind, 'error');
    assert.strictEqual(ui.statusMessage, 'Ошибка проверки');
  });

  test('requestInitialQueryBuilderFields запрашивает только недостающие таблицы', () => {
    const model: QueryModel = {
      ...baseModel(),
      joins: [
        { kind: 'left', source: { table: 'Справочник.У' }, condition: 'Т.Код = У.Код' },
        { kind: 'inner', source: { table: 'Справочник.Т' }, condition: 'Т.Код = 1' },
        { kind: 'inner', source: { table: '   ' }, condition: 'Т.Код = 1' },
      ],
    };
    const state = {
      ...initialState(model),
      fields: { 'Справочник.Т': [{ name: 'Код' }] },
    };
    const ui = createQueryBuilderUiState(state);
    const sink = createSink();
    requestInitialQueryBuilderFields(ui, sink);
    assert.deepStrictEqual(sink.messages, [{ type: 'requestTableFields', table: 'Справочник.У' }]);

    const joinOnly = createQueryBuilderUiState({
      ...initialState({ ...createEmptyQueryModel(), from: null, joins: [{ kind: 'left', source: { table: 'Справочник.У' }, condition: '1 = 1' }] }),
    });
    const joinSink = createSink();
    requestInitialQueryBuilderFields(joinOnly, joinSink);
    assert.deepStrictEqual(joinSink.messages, [{ type: 'requestTableFields', table: 'Справочник.У' }]);
  });
});
