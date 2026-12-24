/**
 * Чистое состояние UI конструктора запросов 1С: не зависит от Vue и vscode.
 * Vue-приложение использует эти функции, а поведенческие тесты проверяют их напрямую.
 */
import type { QueryModel, QuerySource } from './QueryModel';
import type {
  QueryBuilderHostMessage,
  QueryBuilderStateDto,
  QueryBuilderStatusKind,
  QueryBuilderUiMessage,
} from './QueryBuilderProtocol';

export interface QueryBuilderFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface QueryBuilderUiState {
  state: QueryBuilderStateDto;
  model: QueryModel;
  selectedField: string;
  statusMessage: string;
  statusKind: QueryBuilderStatusKind;
}

export interface QueryBuilderUiSink {
  send(message: QueryBuilderUiMessage): void;
}

export type QueryBuilderStateHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }>;
export type QueryBuilderPreviewHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderPreview' }>;
export type QueryBuilderStatusHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderStatus' }>;

export function createQueryBuilderUiState(initialState: QueryBuilderStateDto): QueryBuilderUiState {
  return {
    state: initialState,
    model: cloneQueryModel(initialState.model),
    selectedField: '',
    statusMessage: '',
    statusKind: 'idle',
  };
}

export function cloneQueryModel(model: QueryModel): QueryModel {
  return JSON.parse(JSON.stringify(model)) as QueryModel;
}

export function availableQueryBuilderFields(ui: QueryBuilderUiState): readonly QueryBuilderFieldOption[] {
  const options: QueryBuilderFieldOption[] = [];
  const sources: QuerySource[] = [];
  if (ui.model.from !== null) {
    sources.push(ui.model.from);
  }
  for (const join of ui.model.joins) {
    sources.push(join.source);
  }
  for (const source of sources) {
    if (source.table.trim() === '') {
      continue;
    }
    const alias = source.alias && source.alias.trim() !== '' ? source.alias : source.table;
    const fields = ui.state.fields[source.table] ?? [];
    for (const field of fields) {
      options.push({
        value: `${alias}.${field.name}`,
        label: field.synonym ? `${alias}.${field.name} — ${field.synonym}` : `${alias}.${field.name}`,
      });
    }
  }
  return options;
}

export function applyQueryBuilderModel(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, next: QueryModel): void {
  ui.model = next;
  sink.send({ type: 'update', model: cloneQueryModel(next) });
}

export function setQueryBuilderDistinct(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void {
  applyQueryBuilderModel(ui, sink, { ...ui.model, distinct: value });
}

export function setQueryBuilderAutoOrder(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void {
  applyQueryBuilderModel(ui, sink, { ...ui.model, autoOrder: value });
}

export function setQueryBuilderTrailingSemicolon(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void {
  applyQueryBuilderModel(ui, sink, { ...ui.model, trailingSemicolon: value });
}

export function requestQueryBuilderTableFields(sink: QueryBuilderUiSink, table: string): void {
  const name = table.trim();
  if (name === '') {
    return;
  }
  sink.send({ type: 'requestTableFields', table: name });
}

export function applyQueryBuilderHostState(ui: QueryBuilderUiState, message: QueryBuilderStateHostMessage): void {
  ui.state = message.state;
  if (message.replaceModel) {
    ui.model = cloneQueryModel(message.state.model);
  }
}

export function applyQueryBuilderHostPreview(ui: QueryBuilderUiState, message: QueryBuilderPreviewHostMessage): void {
  ui.state = {
    ...ui.state,
    previewQuery: message.previewQuery,
    validationErrors: message.validationErrors,
  };
}

export function applyQueryBuilderHostStatus(ui: QueryBuilderUiState, message: QueryBuilderStatusHostMessage): void {
  ui.statusKind = message.kind;
  ui.statusMessage = message.message;
}

export function requestInitialQueryBuilderFields(ui: QueryBuilderUiState, sink: QueryBuilderUiSink): void {
  const tables = new Set<string>();
  if (ui.model.from !== null) {
    tables.add(ui.model.from.table);
  }
  for (const join of ui.model.joins) {
    tables.add(join.source.table);
  }
  for (const table of tables) {
    if (!(table in ui.state.fields)) {
      requestQueryBuilderTableFields(sink, table);
    }
  }
}
