// Входящие сообщения панели конструктора запросов. Webview — недоверенная сторона,
// поэтому сообщение приходит как unknown и строго сводится к модели запроса.
import {
  QUERY_AGGREGATE_FUNCTIONS,
  type QueryAggregateFunction,
  type QueryJoin,
  type QueryJoinKind,
  type QueryModel,
  type QueryOrderItem,
  type QuerySelectItem,
  type QuerySortDirection,
  type QuerySource,
} from '../../../domain/query/QueryModel';
import type { QueryBuilderUiMessage } from '../../../domain/query/QueryBuilderProtocol';

export type QueryBuilderIncoming = QueryBuilderUiMessage;

const JOIN_KINDS: readonly QueryJoinKind[] = ['inner', 'left', 'right', 'full'];
const SORT_DIRECTIONS: readonly QuerySortDirection[] = ['asc', 'desc'];

export function parseQueryBuilderUiMessage(raw: unknown): QueryBuilderIncoming | undefined {
  const message = asRecord(raw);
  if (message === undefined) {
    return undefined;
  }
  const type = asString(message.type);
  if (type === 'ready') {
    return { type: 'ready' };
  }
  if (type === 'cancel') {
    return { type: 'cancel' };
  }
  if (type === 'requestTableFields') {
    const table = asString(message.table);
    if (table === undefined || table.trim() === '') {
      return undefined;
    }
    return { type: 'requestTableFields', table };
  }
  if (type === 'update' || type === 'confirm') {
    const model = parseQueryModel(message.model);
    if (model === undefined) {
      return undefined;
    }
    return { type, model };
  }
  return undefined;
}

function parseQueryModel(raw: unknown): QueryModel | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const distinct = asBoolean(obj.distinct);
  if (distinct === undefined) {
    return undefined;
  }
  const select = parseArray(obj.select, parseSelectItem);
  if (select === undefined) {
    return undefined;
  }
  const from = parseFrom(obj.from);
  if (from === undefined) {
    return undefined;
  }
  const joins = parseArray(obj.joins, parseJoin);
  if (joins === undefined) {
    return undefined;
  }
  const where = asString(obj.where);
  if (where === undefined) {
    return undefined;
  }
  const groupBy = asStringArray(obj.groupBy);
  if (groupBy === undefined) {
    return undefined;
  }
  const having = asString(obj.having);
  if (having === undefined) {
    return undefined;
  }
  const orderBy = parseArray(obj.orderBy, parseOrderItem);
  if (orderBy === undefined) {
    return undefined;
  }
  const autoOrder = asBoolean(obj.autoOrder);
  if (autoOrder === undefined) {
    return undefined;
  }
  const trailingSemicolon = asBoolean(obj.trailingSemicolon);
  if (trailingSemicolon === undefined) {
    return undefined;
  }
  return {
    distinct,
    select,
    from,
    joins,
    where,
    groupBy,
    having,
    orderBy,
    autoOrder,
    trailingSemicolon,
  };
}

function parseSelectItem(raw: unknown): QuerySelectItem | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const expression = asString(obj.expression);
  if (expression === undefined) {
    return undefined;
  }
  const alias = asOptionalString(obj.alias);
  if (alias === null) {
    return undefined;
  }
  const aggregate = parseAggregate(obj.aggregate);
  if (aggregate === null) {
    return undefined;
  }
  return {
    expression,
    ...(alias === undefined ? {} : { alias }),
    ...(aggregate === undefined ? {} : { aggregate }),
  };
}

function parseAggregate(value: unknown): QueryAggregateFunction | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  const text = asString(value);
  if (text === undefined || !QUERY_AGGREGATE_FUNCTIONS.includes(text as QueryAggregateFunction)) {
    return null;
  }
  return text as QueryAggregateFunction;
}

function parseFrom(raw: unknown): QuerySource | null | undefined {
  if (raw === null) {
    return null;
  }
  return parseSource(raw);
}

function parseSource(raw: unknown): QuerySource | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const table = asString(obj.table);
  if (table === undefined) {
    return undefined;
  }
  const alias = asOptionalString(obj.alias);
  if (alias === null) {
    return undefined;
  }
  return alias === undefined ? { table } : { table, alias };
}

function parseJoin(raw: unknown): QueryJoin | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const kind = asJoinKind(obj.kind);
  if (kind === undefined) {
    return undefined;
  }
  const source = parseSource(obj.source);
  if (source === undefined) {
    return undefined;
  }
  const condition = asString(obj.condition);
  if (condition === undefined) {
    return undefined;
  }
  return { kind, source, condition };
}

function asJoinKind(value: unknown): QueryJoinKind | undefined {
  return typeof value === 'string' && JOIN_KINDS.includes(value as QueryJoinKind)
    ? value as QueryJoinKind
    : undefined;
}

function parseOrderItem(raw: unknown): QueryOrderItem | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const expression = asString(obj.expression);
  if (expression === undefined) {
    return undefined;
  }
  const direction = parseDirection(obj.direction);
  if (direction === null) {
    return undefined;
  }
  return direction === undefined ? { expression } : { expression, direction };
}

function parseDirection(value: unknown): QuerySortDirection | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' && SORT_DIRECTIONS.includes(value as QuerySortDirection)
    ? value as QuerySortDirection
    : null;
}

function parseArray<T>(raw: unknown, parseItem: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: T[] = [];
  for (const item of raw) {
    const parsed = parseItem(item);
    if (parsed === undefined) {
      return undefined;
    }
    result.push(parsed);
  }
  return result;
}

function asStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of raw) {
    const text = asString(item);
    if (text === undefined) {
      return undefined;
    }
    result.push(text);
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptionalString(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  return asString(value) ?? null;
}
