/**
 * Строгий разбор структуры QueryDocument (инструкции, запросы, источники,
 * итоги) из сообщений webview. Выражения делегируются отдельному модулю
 * через хост разбора подзапросов, чтобы не было циклического импорта.
 */
import type {
  QueryDocument,
  QueryDropStatement,
  QueryExpression,
  QueryForUpdate,
  QueryForUpdateTable,
  QueryFromClause,
  QueryJoin,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectNestedField,
  QuerySelectQuery,
  QuerySelectStatement,
  QuerySource,
  QueryStatement,
  QueryTableSource,
  QueryTopClause,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
  QueryTotalsPeriods,
  QueryUnionBranch,
} from '../../../domain/query/QueryModel';
import {
  parseExpressionMessage,
  type ExpressionMessageParseHost,
} from './queryExpressionMessageParser';
import {
  HIERARCHY_KINDS,
  JOIN_KINDS,
  SORT_DIRECTIONS,
  asBoolean,
  asRecord,
  hasOnlyKeys,
  parseEnum,
  parseList,
  parseNullableAlias,
  parseOptionalComments,
  parseOptionalString,
  parseRequiredString,
  withOptionalComments,
  withinDepth,
  withinDocumentSize,
  type HierarchyKind,
} from './queryMessageParserPrimitives';

const expressionHost: ExpressionMessageParseHost = {
  parseSelectQuery: (raw, depth) => parseSelectQuery(raw, depth),
};

function parseSelectQuery(raw: unknown, depth: number): QuerySelectQuery | undefined {
  if (!withinDepth(depth)) {
    return undefined;
  }
  const obj = asRecord(raw);
  if (
    obj === undefined ||
    !hasOnlyKeys(obj, ['head', 'unions', 'orderBy', 'autoOrder', 'totals', 'forUpdate'])
  ) {
    return undefined;
  }
  const head = parseSelectBranch(obj.head, depth + 1);
  const unions = parseList(obj.unions, depth, parseUnionBranch);
  const orderBy = parseList(obj.orderBy, depth, parseOrderItem);
  const autoOrder = asBoolean(obj.autoOrder);
  if (head === undefined || unions === undefined || orderBy === undefined || autoOrder === undefined) {
    return undefined;
  }
  let totals: QueryTotals | undefined;
  if (obj.totals !== undefined) {
    totals = parseTotals(obj.totals, depth + 1);
    if (totals === undefined) {
      return undefined;
    }
  }
  let forUpdate: QueryForUpdate | undefined;
  if (obj.forUpdate !== undefined) {
    forUpdate = parseForUpdate(obj.forUpdate, depth + 1);
    if (forUpdate === undefined) {
      return undefined;
    }
  }
  return {
    head,
    unions,
    orderBy,
    autoOrder,
    ...(totals === undefined ? {} : { totals }),
    ...(forUpdate === undefined ? {} : { forUpdate }),
  };
}

function parseForUpdate(raw: unknown, depth: number): QueryForUpdate | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['tables', 'comments'])) {
    return undefined;
  }
  const tables = parseList(obj.tables, depth, parseForUpdateTable);
  const comments = parseOptionalComments(obj.comments, depth);
  if (tables === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ tables }, comments);
}

function parseForUpdateTable(raw: unknown, depth: number): QueryForUpdateTable | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['name', 'comments'])) {
    return undefined;
  }
  const name = parseRequiredString(obj, 'name');
  const comments = parseOptionalComments(obj.comments, depth);
  if (name === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ name }, comments);
}

export function parseQueryDocumentDto(raw: unknown): QueryDocument | undefined {
  if (!withinDocumentSize(raw)) {
    return undefined;
  }
  return parseDocument(raw, 0);
}

function parseDocument(raw: unknown, depth: number): QueryDocument | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['statements', 'trailingComments'])) {
    return undefined;
  }
  const statements = parseList(obj.statements, depth, parseStatement);
  if (statements === undefined) {
    return undefined;
  }
  const trailing = parseOptionalComments(obj.trailingComments, depth);
  if (trailing === null) {
    return undefined;
  }
  return trailing === undefined ? { statements } : { statements, trailingComments: trailing };
}

function parseStatement(raw: unknown, depth: number): QueryStatement | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const kind = parseRequiredString(obj, 'kind');
  if (kind === 'select') {
    return parseSelectStatement(obj, depth);
  }
  if (kind === 'drop') {
    return parseDropStatement(obj, depth);
  }
  return undefined;
}

function parseSelectStatement(obj: Record<string, unknown>, depth: number): QuerySelectStatement | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'into', 'query', 'indexBy', 'terminated', 'comments'])) {
    return undefined;
  }
  const into = parseOptionalString(obj, 'into');
  if (into === null) {
    return undefined;
  }
  const query = parseSelectQuery(obj.query, depth + 1);
  let indexBy: readonly QueryExpression[] | undefined;
  if (obj.indexBy !== undefined) {
    indexBy = parseList(obj.indexBy, depth, parseExpressionItem);
    if (indexBy === undefined) {
      return undefined;
    }
  }
  const terminated = asBoolean(obj.terminated);
  const comments = parseOptionalComments(obj.comments, depth);
  if (query === undefined || terminated === undefined || comments === null) {
    return undefined;
  }
  const statement: QuerySelectStatement = {
    kind: 'select',
    ...(into === undefined ? {} : { into }),
    query,
    ...(indexBy === undefined ? {} : { indexBy }),
    terminated,
  };
  return withOptionalComments(statement, comments);
}

function parseDropStatement(obj: Record<string, unknown>, depth: number): QueryDropStatement | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'table', 'terminated', 'comments'])) {
    return undefined;
  }
  const table = parseRequiredString(obj, 'table');
  const terminated = asBoolean(obj.terminated);
  const comments = parseOptionalComments(obj.comments, depth);
  if (table === undefined || terminated === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'drop', table, terminated }, comments);
}

function parseUnionBranch(raw: unknown, depth: number): QueryUnionBranch | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['all', 'branch', 'comments'])) {
    return undefined;
  }
  const all = asBoolean(obj.all);
  const branch = parseSelectBranch(obj.branch, depth + 1);
  const comments = parseOptionalComments(obj.comments, depth);
  if (all === undefined || branch === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ all, branch }, comments);
}

function parseSelectBranch(raw: unknown, depth: number): QuerySelectBranch | undefined {
  const obj = asRecord(raw);
  if (
    obj === undefined ||
    !hasOnlyKeys(obj, [
      'allowed', 'distinct', 'top', 'select', 'from', 'where', 'groupBy', 'having', 'comments',
    ])
  ) {
    return undefined;
  }
  const allowedRaw = obj.allowed;
  const allowed = allowedRaw === undefined ? undefined : asBoolean(allowedRaw);
  const distinct = asBoolean(obj.distinct);
  const select = parseList(obj.select, depth, parseSelectItem);
  const from = parseFromClause(obj.from, depth + 1);
  const groupBy = parseList(obj.groupBy, depth, parseExpressionItem);
  const comments = parseOptionalComments(obj.comments, depth);
  if (
    (allowedRaw !== undefined && allowed === undefined) ||
    distinct === undefined ||
    select === undefined ||
    from === undefined ||
    groupBy === undefined ||
    comments === null
  ) {
    return undefined;
  }
  let top: QueryTopClause | undefined;
  if (obj.top !== undefined) {
    top = parseTopClause(obj.top, depth + 1);
    if (top === undefined) {
      return undefined;
    }
  }
  let where: QueryExpression | undefined;
  if (obj.where !== undefined) {
    where = parseExpressionMessage(obj.where, depth + 1, expressionHost);
    if (where === undefined) {
      return undefined;
    }
  }
  let having: QueryExpression | undefined;
  if (obj.having !== undefined) {
    having = parseExpressionMessage(obj.having, depth + 1, expressionHost);
    if (having === undefined) {
      return undefined;
    }
  }
  const branch: QuerySelectBranch = {
    ...(allowed === true ? { allowed: true } : {}),
    distinct,
    ...(top === undefined ? {} : { top }),
    select,
    from,
    ...(where === undefined ? {} : { where }),
    groupBy,
    ...(having === undefined ? {} : { having }),
  };
  return withOptionalComments(branch, comments);
}

function parseExpressionItem(raw: unknown, depth: number): QueryExpression | undefined {
  return parseExpressionMessage(raw, depth, expressionHost);
}

function parseTopClause(raw: unknown, depth: number): QueryTopClause | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['count', 'comments'])) {
    return undefined;
  }
  const count = parseRequiredString(obj, 'count');
  const comments = parseOptionalComments(obj.comments, depth);
  if (count === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ count }, comments);
}

function parseFromClause(raw: unknown, depth: number): QueryFromClause | null | undefined {
  if (raw === null) {
    return null;
  }
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['source', 'joins'])) {
    return undefined;
  }
  const source = parseSource(obj.source, depth + 1);
  const joins = parseList(obj.joins, depth, parseJoin);
  if (source === undefined || joins === undefined) {
    return undefined;
  }
  return { source, joins };
}

function parseSelectItem(raw: unknown, depth: number): QuerySelectItem | undefined {
  const obj = asRecord(raw);
  if (
    obj === undefined ||
    !hasOnlyKeys(obj, ['expression', 'nestedFields', 'alias', 'comments'])
  ) {
    return undefined;
  }
  const expression = parseExpressionMessage(obj.expression, depth + 1, expressionHost);
  let nestedFields: readonly QuerySelectNestedField[] | undefined;
  if (obj.nestedFields !== undefined) {
    nestedFields = parseList(obj.nestedFields, depth, parseNestedField);
    if (nestedFields === undefined) {
      return undefined;
    }
  }
  const alias = parseNullableAlias(obj);
  const comments = parseOptionalComments(obj.comments, depth);
  if (expression === undefined || alias === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments(
    {
      expression,
      ...(nestedFields === undefined ? {} : { nestedFields }),
      ...alias,
    },
    comments
  );
}

function parseNestedField(raw: unknown, depth: number): QuerySelectNestedField | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['name', 'alias', 'comments'])) {
    return undefined;
  }
  const name = parseRequiredString(obj, 'name');
  const alias = parseNullableAlias(obj);
  const comments = parseOptionalComments(obj.comments, depth);
  if (name === undefined || alias === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ name, ...alias }, comments);
}

function parseOrderItem(raw: unknown, depth: number): QueryOrderItem | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['expression', 'direction', 'comments'])) {
    return undefined;
  }
  const expression = parseExpressionMessage(obj.expression, depth + 1, expressionHost);
  const directionRaw = obj.direction;
  const direction = directionRaw === undefined
    ? undefined
    : parseEnum(directionRaw, SORT_DIRECTIONS);
  const comments = parseOptionalComments(obj.comments, depth);
  if (
    expression === undefined ||
    directionRaw !== undefined && direction === undefined ||
    comments === null
  ) {
    return undefined;
  }
  const item: QueryOrderItem = {
    expression,
    ...(direction === undefined ? {} : { direction }),
  };
  return withOptionalComments(item, comments);
}

function parseJoin(raw: unknown, depth: number): QueryJoin | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['kind', 'source', 'condition', 'comments'])) {
    return undefined;
  }
  const kind = parseEnum(obj.kind, JOIN_KINDS);
  const source = parseSource(obj.source, depth + 1);
  const comments = parseOptionalComments(obj.comments, depth);
  if (kind === undefined || source === undefined || comments === null) {
    return undefined;
  }
  if (kind === 'cross') {
    if (obj.condition !== undefined) {
      return undefined;
    }
    return withOptionalComments({ kind, source }, comments);
  }
  const condition = parseExpressionMessage(obj.condition, depth + 1, expressionHost);
  if (condition === undefined) {
    return undefined;
  }
  return withOptionalComments({ kind, source, condition }, comments);
}

function parseSource(raw: unknown, depth: number): QuerySource | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const kind = parseRequiredString(obj, 'kind');
  if (kind === 'table') {
    return parseTableSource(obj, depth);
  }
  if (kind === 'subquery') {
    return parseSubquerySource(obj, depth);
  }
  return undefined;
}

function parseTableSource(obj: Record<string, unknown>, depth: number): QueryTableSource | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'table', 'parameters', 'alias', 'comments'])) {
    return undefined;
  }
  const table = parseRequiredString(obj, 'table');
  const alias = parseNullableAlias(obj);
  const comments = parseOptionalComments(obj.comments, depth);
  if (table === undefined || alias === undefined || comments === null) {
    return undefined;
  }
  let parameters: readonly (QueryExpression | null)[] | undefined;
  if (obj.parameters !== undefined) {
    parameters = parseList<QueryExpression | null>(
      obj.parameters,
      depth,
      (item, itemDepth) =>
        item === null ? null : parseExpressionMessage(item, itemDepth, expressionHost)
    );
    if (parameters === undefined) {
      return undefined;
    }
  }
  const source: QueryTableSource = {
    kind: 'table',
    table,
    ...(parameters === undefined ? {} : { parameters }),
    ...alias,
  };
  return withOptionalComments(source, comments);
}

function parseSubquerySource(obj: Record<string, unknown>, depth: number): QuerySource | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'query', 'alias', 'comments'])) {
    return undefined;
  }
  const query = parseSelectQuery(obj.query, depth + 1);
  const alias = parseRequiredString(obj, 'alias');
  const comments = parseOptionalComments(obj.comments, depth);
  if (query === undefined || alias === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'subquery', query, alias }, comments);
}

function parseTotalItem(raw: unknown, depth: number): QueryTotalItem | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['expression', 'alias', 'comments'])) {
    return undefined;
  }
  const expression = parseExpressionMessage(obj.expression, depth + 1, expressionHost);
  const alias = parseNullableAlias(obj);
  const comments = parseOptionalComments(obj.comments, depth);
  if (expression === undefined || alias === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ expression, ...alias }, comments);
}

function parseTotals(raw: unknown, depth: number): QueryTotals | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['aggregates', 'groupBy', 'comments'])) {
    return undefined;
  }
  const aggregates = parseList(obj.aggregates, depth, parseTotalItem);
  const groupBy = parseList(obj.groupBy, depth, parseTotalsGroup);
  const comments = parseOptionalComments(obj.comments, depth);
  if (aggregates === undefined || groupBy === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ aggregates, groupBy }, comments);
}

function parseTotalsGroup(raw: unknown, depth: number): QueryTotalsGroup | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const kind = parseRequiredString(obj, 'kind');
  if (kind === 'overall') {
    if (!hasOnlyKeys(obj, ['kind', 'comments'])) {
      return undefined;
    }
    const comments = parseOptionalComments(obj.comments, depth);
    if (comments === null) {
      return undefined;
    }
    return withOptionalComments({ kind: 'overall' }, comments);
  }
  if (
    kind !== 'field' ||
    !hasOnlyKeys(obj, ['kind', 'expression', 'hierarchy', 'periods', 'comments'])
  ) {
    return undefined;
  }
  const expression = parseExpressionMessage(obj.expression, depth + 1, expressionHost);
  const hierarchy = parseEnum<HierarchyKind>(obj.hierarchy, HIERARCHY_KINDS);
  const comments = parseOptionalComments(obj.comments, depth);
  if (expression === undefined || hierarchy === undefined || comments === null) {
    return undefined;
  }
  let periods: QueryTotalsPeriods | undefined;
  if (obj.periods !== undefined) {
    periods = parseTotalsPeriods(obj.periods, depth + 1);
    if (periods === undefined) {
      return undefined;
    }
  }
  return withOptionalComments(
    {
      kind: 'field',
      expression,
      hierarchy,
      ...(periods === undefined ? {} : { periods }),
    },
    comments
  );
}

function parseTotalsPeriods(raw: unknown, depth: number): QueryTotalsPeriods | undefined {
  const obj = asRecord(raw);
  if (
    obj === undefined ||
    !hasOnlyKeys(obj, ['periodicity', 'start', 'end', 'comments'])
  ) {
    return undefined;
  }
  const periodicity = parseExpressionMessage(obj.periodicity, depth, expressionHost);
  const comments = parseOptionalComments(obj.comments, depth);
  if (periodicity === undefined || comments === null) {
    return undefined;
  }
  let start: QueryExpression | undefined;
  if (obj.start !== undefined) {
    start = parseExpressionMessage(obj.start, depth, expressionHost);
    if (start === undefined) {
      return undefined;
    }
  }
  let end: QueryExpression | undefined;
  if (obj.end !== undefined) {
    end = parseExpressionMessage(obj.end, depth, expressionHost);
    if (end === undefined) {
      return undefined;
    }
  }
  return withOptionalComments(
    {
      periodicity,
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
    },
    comments
  );
}
