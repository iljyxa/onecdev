/**
 * Чистое состояние UI конструктора запросов 1С: не зависит от Vue и vscode.
 * Vue-приложение использует эти функции, а поведенческие тесты проверяют их напрямую.
 */
import {
  createEmptySelectStatement,
  type QueryDocument,
  type QueryExpression,
  type QuerySelectBranch,
  type QuerySelectQuery,
  type QuerySelectStatement,
  type QueryStatement,
  type QueryTableSource,
  type QueryTopClause,
} from './QueryModel';
import {
  collectQueryMetadataTables,
  resolveQueryDocumentFields,
  resolveQuerySelectQuerySources,
  type QueryResolvedSource,
  type QueryStatementSources,
} from './QueryFieldResolver';
import type {
  QueryBuilderHostMessage,
  QueryBuilderStateDto,
  QueryBuilderStatusKind,
  QueryBuilderUiMessage,
} from './QueryBuilderProtocol';
import { queryDocumentBudgetViolation } from './QueryDocumentBudget';

export interface QueryBuilderFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface QueryBuilderAvailableFields {
  /** Поля основной ветви активной инструкции. */
  readonly head: readonly QueryBuilderFieldOption[];
  /** Поля ветвей ОБЪЕДИНИТЬ по индексу ветви. */
  readonly unions: readonly (readonly QueryBuilderFieldOption[])[];
  /** Объединённый список для секций уровня инструкции: УПОРЯДОЧИТЬ ПО, ИТОГИ. */
  readonly statement: readonly QueryBuilderFieldOption[];
}

export interface QueryBuilderUiState {
  state: QueryBuilderStateDto;
  document: QueryDocument;
  activeStatementIndex: number;
  selectedField: string;
  statusMessage: string;
  statusKind: QueryBuilderStatusKind;
  /** Ошибки разбора выражений в открытых редакторах: id экземпляра → текст ошибки. */
  expressionErrors: Record<string, string>;
}

export interface QueryBuilderUiSink {
  send(message: QueryBuilderUiMessage): void;
}

export const QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE =
  'Запрос слишком большой для конструктора: уменьшите количество элементов или вложенность, затем повторите.';
export const QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE =
  'Исправьте ошибки в выражениях перед переключением или изменением инструкций.';
export const QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE =
  'Исправьте ошибки в выражениях перед подтверждением.';

export type QueryBuilderStateHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderState' }>;
export type QueryBuilderPreviewHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderPreview' }>;
export type QueryBuilderStatusHostMessage = Extract<QueryBuilderHostMessage, { type: 'queryBuilderStatus' }>;

function clampActiveIndex(document: QueryDocument, index: number): number {
  if (document.statements.length === 0) {
    return 0;
  }
  if (!Number.isInteger(index) || index < 0) {
    return 0;
  }
  if (index >= document.statements.length) {
    return document.statements.length - 1;
  }
  return index;
}

function isStatementIndex(document: QueryDocument, index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < document.statements.length;
}

export function createQueryBuilderUiState(initialState: QueryBuilderStateDto): QueryBuilderUiState {
  return {
    state: initialState,
    document: cloneQueryDocument(initialState.document),
    activeStatementIndex: clampActiveIndex(initialState.document, initialState.activeStatementIndex),
    selectedField: '',
    statusMessage: '',
    statusKind: 'idle',
    expressionErrors: {},
  };
}

export function setQueryBuilderExpressionError(
  ui: QueryBuilderUiState,
  id: string,
  message: string
): void {
  if (message === '') {
    clearQueryBuilderExpressionError(ui, id);
    return;
  }
  if (ui.expressionErrors[id] === message) {
    return;
  }
  ui.expressionErrors = { ...ui.expressionErrors, [id]: message };
}

export function clearQueryBuilderExpressionError(
  ui: QueryBuilderUiState,
  id: string
): void {
  if (!(id in ui.expressionErrors)) {
    return;
  }
  const next: Record<string, string> = {};
  for (const [key, message] of Object.entries(ui.expressionErrors)) {
    if (key !== id) {
      next[key] = message;
    }
  }
  ui.expressionErrors = next;
  // Статус блокировки выставлялся только из-за ошибок выражений: как только
  // исправлена последняя, он устарел. Чужие ошибки (валидация, хост, бюджет) не трогаем.
  if (
    Object.keys(next).length === 0 &&
    (ui.statusMessage === QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE ||
      ui.statusMessage === QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE)
  ) {
    ui.statusKind = 'idle';
    ui.statusMessage = '';
  }
}

export function queryBuilderExpressionErrors(ui: QueryBuilderUiState): readonly string[] {
  return Object.values(ui.expressionErrors);
}

export function hasQueryBuilderExpressionErrors(ui: QueryBuilderUiState): boolean {
  return Object.keys(ui.expressionErrors).length > 0;
}

interface QueryDocumentCloneFrame {
  readonly source: object;
  readonly target: Record<string, unknown> | unknown[];
}

function isCloneableObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function createQueryDocumentCloneTarget(source: object): Record<string, unknown> | unknown[] {
  if (Array.isArray(source)) {
    return new Array<unknown>(source.length);
  }
  // Сохраняем прототип: Object.create(null) в документе должен остаться без
  // прототипа, а обычный объект — с Object.prototype.
  return Object.create(Object.getPrototypeOf(source) as object | null) as Record<string, unknown>;
}

function assignQueryDocumentCloneProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  // defineProperty, а не присваивание: собственный ключ __proto__ из JSON
  // должен попасть в клон как обычное свойство, не меняя его прототип.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Итеративный клон DTO: JSON.stringify переполняет стек на разрешённых
 * бюджетом плоских цепочках fieldAccess и бинарных операторов. Явный стек
 * читает свойства через Object.keys/индексы, поэтому reactive Proxy Vue
 * тоже клонируется без structuredClone.
 */
export function cloneQueryDocument(document: QueryDocument): QueryDocument {
  const rootTarget = createQueryDocumentCloneTarget(document);
  const stack: QueryDocumentCloneFrame[] = [{ source: document, target: rootTarget }];
  // Итератор массива видит кадры, добавленные в хвост stack во время обхода.
  for (const frame of stack) {
    if (Array.isArray(frame.source)) {
      const target = frame.target as unknown[];
      const source = frame.source as readonly unknown[];
      for (let index = 0; index < source.length; index++) {
        const value: unknown = source[index];
        if (!isCloneableObject(value)) {
          target[index] = value;
          continue;
        }
        const childTarget = createQueryDocumentCloneTarget(value);
        target[index] = childTarget;
        stack.push({ source: value, target: childTarget });
      }
      continue;
    }
    const source = frame.source as Record<string, unknown>;
    const target = frame.target as Record<string, unknown>;
    for (const key of Object.keys(source)) {
      const value: unknown = source[key];
      if (!isCloneableObject(value)) {
        assignQueryDocumentCloneProperty(target, key, value);
        continue;
      }
      const childTarget = createQueryDocumentCloneTarget(value);
      assignQueryDocumentCloneProperty(target, key, childTarget);
      stack.push({ source: value, target: childTarget });
    }
  }
  return rootTarget as unknown as QueryDocument;
}

export function activeQueryStatement(ui: QueryBuilderUiState): QueryStatement | undefined {
  return isStatementIndex(ui.document, ui.activeStatementIndex)
    ? ui.document.statements[ui.activeStatementIndex]
    : undefined;
}

/**
 * Пока в открытом редакторе есть невалидное выражение, переключение и изменение
 * инструкций размонтировали бы редактор и потеряли черновик с ошибкой.
 */
function blockStatementMutationOnExpressionErrors(ui: QueryBuilderUiState): boolean {
  if (!hasQueryBuilderExpressionErrors(ui)) {
    return false;
  }
  ui.statusKind = 'error';
  ui.statusMessage = QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE;
  return true;
}

export function selectQueryBuilderStatement(ui: QueryBuilderUiState, index: number): void {
  if (blockStatementMutationOnExpressionErrors(ui)) {
    return;
  }
  if (!isStatementIndex(ui.document, index)) {
    return;
  }
  ui.activeStatementIndex = index;
}

/**
 * Документ сверх бюджета DTO host всё равно отклонит при разборе сообщения.
 * Блокируем отправку, но оставляем локальный документ, чтобы пользователь мог
 * уменьшить запрос и повторить отправку.
 */
function blockQueryBuilderDocumentBudget(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink
): boolean {
  if (queryDocumentBudgetViolation(ui.document) === undefined) {
    return false;
  }
  ui.statusKind = 'error';
  ui.statusMessage = QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE;
  // Документ сверх бюджета не уходит хосту, но признак нужен, чтобы после
  // перезагрузки панели хост не принял прежний валидный AST за актуальный.
  sink.send({ type: 'documentPending' });
  return true;
}

export function applyQueryBuilderDocument(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  next: QueryDocument
): void {
  ui.document = next;
  ui.activeStatementIndex = clampActiveIndex(next, ui.activeStatementIndex);
  if (blockQueryBuilderDocumentBudget(ui, sink)) {
    return;
  }
  if (
    ui.statusKind === 'error' &&
    ui.statusMessage === QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE
  ) {
    ui.statusKind = 'idle';
    ui.statusMessage = '';
  }
  sink.send({ type: 'update', document: cloneQueryDocument(next) });
}

export function confirmQueryBuilderDocument(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink
): void {
  if (hasQueryBuilderExpressionErrors(ui)) {
    ui.statusKind = 'error';
    ui.statusMessage = QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE;
    return;
  }
  if (blockQueryBuilderDocumentBudget(ui, sink)) {
    return;
  }
  sink.send({ type: 'confirm', document: cloneQueryDocument(ui.document) });
}

export function updateQueryBuilderStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  index: number,
  update: (statement: QueryStatement) => QueryStatement
): void {
  if (!isStatementIndex(ui.document, index)) {
    return;
  }
  const statements = ui.document.statements.map((statement, position) =>
    position === index ? update(statement) : statement
  );
  applyQueryBuilderDocument(ui, sink, { ...ui.document, statements });
}

function updateActiveSelectStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  update: (statement: QuerySelectStatement) => QuerySelectStatement
): void {
  const statement = activeQueryStatement(ui);
  if (statement?.kind !== 'select') {
    return;
  }
  updateQueryBuilderStatement(ui, sink, ui.activeStatementIndex, () => update(statement));
}

function updateSelectHead(
  statement: QuerySelectStatement,
  update: (head: QuerySelectBranch) => QuerySelectBranch
): QuerySelectStatement {
  const query: QuerySelectQuery = { ...statement.query, head: update(statement.query.head) };
  return { ...statement, query };
}

export function setQueryBuilderDistinct(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  value: boolean
): void {
  updateActiveSelectStatement(ui, sink, (statement) =>
    updateSelectHead(statement, (head) => ({ ...head, distinct: value }))
  );
}

export function setQueryBuilderAllowed(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  value: boolean
): void {
  updateActiveSelectStatement(ui, sink, (statement) =>
    updateSelectHead(statement, (head) => {
      if (value) {
        return head.allowed === true ? head : { ...head, allowed: true };
      }
      if (head.allowed === undefined) {
        return head;
      }
      const rest = { ...head };
      Reflect.deleteProperty(rest, 'allowed');
      return rest;
    })
  );
}

export function setQueryBuilderTop(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  value: string | undefined
): void {
  const count = value?.trim() ?? '';
  updateActiveSelectStatement(ui, sink, (statement) =>
    updateSelectHead(statement, (head) => {
      if (count === '') {
        if (head.top === undefined) {
          return head;
        }
        const rest = { ...head };
        Reflect.deleteProperty(rest, 'top');
        return rest;
      }
      const top: QueryTopClause =
        head.top === undefined ? { count } : { ...head.top, count };
      return { ...head, top };
    })
  );
}

export function setQueryBuilderAutoOrder(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  value: boolean
): void {
  updateActiveSelectStatement(ui, sink, (statement) => ({
    ...statement,
    query: { ...statement.query, autoOrder: value },
  }));
}

export function setQueryBuilderTrailingSemicolon(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  value: boolean
): void {
  const lastIndex = ui.document.statements.length - 1;
  if (lastIndex < 0) {
    return;
  }
  updateQueryBuilderStatement(ui, sink, lastIndex, (statement) => ({
    ...statement,
    terminated: value,
  }));
}

export function addQueryBuilderSelectStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  into?: string
): void {
  const base = createEmptySelectStatement();
  const table = into?.trim() ?? '';
  const statement: QueryStatement = table === '' ? base : { ...base, into: table };
  appendStatement(ui, sink, statement);
}

export function addQueryBuilderDropStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  table?: string
): void {
  const statement: QueryStatement = {
    kind: 'drop',
    table: table?.trim() ?? '',
    terminated: false,
  };
  appendStatement(ui, sink, statement);
}

function appendStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  statement: QueryStatement
): void {
  // Общий путь для обеих add-функций: проверка до изменения последней инструкции и активного индекса.
  if (blockStatementMutationOnExpressionErrors(ui)) {
    return;
  }
  const statements = [...ui.document.statements];
  if (statements.length > 0) {
    const last = statements[statements.length - 1];
    statements[statements.length - 1] = { ...last, terminated: true };
  }
  statements.push(statement);
  applyQueryBuilderDocument(ui, sink, { ...ui.document, statements });
  ui.activeStatementIndex = statements.length - 1;
}

export function removeQueryBuilderStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  index: number
): void {
  if (blockStatementMutationOnExpressionErrors(ui)) {
    return;
  }
  if (!isStatementIndex(ui.document, index)) {
    return;
  }
  const nextActive = ui.activeStatementIndex > index
    ? ui.activeStatementIndex - 1
    : ui.activeStatementIndex;
  const statements = ui.document.statements.filter((_, position) => position !== index);
  ui.activeStatementIndex = nextActive;
  applyQueryBuilderDocument(ui, sink, { ...ui.document, statements });
}

export function moveQueryBuilderStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  index: number,
  offset: -1 | 1
): void {
  if (blockStatementMutationOnExpressionErrors(ui)) {
    return;
  }
  const target = index + offset;
  if (!isStatementIndex(ui.document, index) || !isStatementIndex(ui.document, target)) {
    return;
  }
  const statements = [...ui.document.statements];
  const moved = statements[index];
  statements[index] = statements[target];
  statements[target] = moved;
  const active = ui.activeStatementIndex;
  if (active === index) {
    ui.activeStatementIndex = target;
  } else if (active === target) {
    ui.activeStatementIndex = index;
  }
  applyQueryBuilderDocument(ui, sink, { ...ui.document, statements });
}

export function setQueryTableSourceParameter(
  source: QueryTableSource,
  index: number,
  parameter: QueryExpression | null
): QueryTableSource {
  const parameters = source.parameters ?? [];
  if (!Number.isInteger(index) || index < 0 || index >= parameters.length) {
    return source;
  }
  return {
    ...source,
    parameters: parameters.map((item, position) => (position === index ? parameter : item)),
  };
}

/** Очистка слота оставляет `null` на месте, чтобы не сдвигать следующие позиционные параметры. */
export function clearQueryTableSourceParameter(
  source: QueryTableSource,
  index: number
): QueryTableSource {
  return setQueryTableSourceParameter(source, index, null);
}

function buildQueryBuilderFieldOptions(
  sources: readonly QueryResolvedSource[]
): readonly QueryBuilderFieldOption[] {
  const options: QueryBuilderFieldOption[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const field of source.fields) {
      const value = field.qualifiedName;
      if (seen.has(value)) {
        continue;
      }
      seen.add(value);
      options.push({
        value,
        label: field.synonym === undefined ? value : `${value} — ${field.synonym}`,
      });
    }
  }
  return options;
}

function buildAvailableFields(
  sources: QueryStatementSources
): QueryBuilderAvailableFields {
  const head = buildQueryBuilderFieldOptions(sources.head);
  const unions = sources.unions.map((branch) => buildQueryBuilderFieldOptions(branch));
  const statementFields = buildQueryBuilderFieldOptions([
    ...sources.head,
    ...sources.unions.flat(),
  ]);
  return { head, unions, statement: statementFields };
}

export function availableQueryBuilderFields(ui: QueryBuilderUiState): QueryBuilderAvailableFields {
  const statement = activeQueryStatement(ui);
  if (statement?.kind !== 'select') {
    return { head: [], unions: [], statement: [] };
  }
  const resolved = resolveQueryDocumentFields(ui.document, {
    metadataFields: ui.state.fields,
  });
  const sources = resolved.statementSources[ui.activeStatementIndex];
  return buildAvailableFields(sources);
}

/**
 * Поля для произвольного запроса внутри активной инструкции (подзапроса):
 * ВТ берутся из снимка перед активной инструкцией, поэтому подзапрос не
 * наследует псевдонимы внешней ветви, но видит ВТ предыдущих инструкций.
 */
export function availableQueryBuilderFieldsForQuery(
  ui: QueryBuilderUiState,
  query: QuerySelectQuery
): QueryBuilderAvailableFields {
  const resolved = resolveQueryDocumentFields(ui.document, {
    metadataFields: ui.state.fields,
  });
  const sources = resolveQuerySelectQuerySources(query, {
    metadataFields: ui.state.fields,
    tempTables: resolved.statementTempTables[ui.activeStatementIndex] ?? {},
  });
  return buildAvailableFields(sources);
}

export function requestQueryBuilderTableFields(sink: QueryBuilderUiSink, table: string): void {
  const name = table.trim();
  if (name === '') {
    return;
  }
  sink.send({ type: 'requestTableFields', table: name });
}

export function requestInitialQueryBuilderFields(ui: QueryBuilderUiState, sink: QueryBuilderUiSink): void {
  for (const table of collectQueryMetadataTables(ui.document)) {
    if (!(table in ui.state.fields)) {
      requestQueryBuilderTableFields(sink, table);
    }
  }
}

export function applyQueryBuilderHostState(
  ui: QueryBuilderUiState,
  message: QueryBuilderStateHostMessage
): void {
  ui.state = message.state;
  if (message.replaceDocument) {
    ui.document = cloneQueryDocument(message.state.document);
    ui.activeStatementIndex = clampActiveIndex(message.state.document, message.state.activeStatementIndex);
  }
}

export function applyQueryBuilderHostPreview(
  ui: QueryBuilderUiState,
  message: QueryBuilderPreviewHostMessage
): void {
  ui.state = {
    ...ui.state,
    previewQuery: message.previewQuery,
    validationErrors: message.validationErrors,
  };
}

export function applyQueryBuilderHostStatus(
  ui: QueryBuilderUiState,
  message: QueryBuilderStatusHostMessage
): void {
  ui.statusKind = message.kind;
  ui.statusMessage = message.message;
}
