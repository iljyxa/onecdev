/**
 * Общие примитивы строгого разбора QueryDocument и сообщений webview:
 * проверка формы объектов, допустимых ключей, enum и комментариев.
 * Webview — недоверенная сторона, поэтому любой мусор даёт undefined.
 */
import { isValidQueryCommentRaw } from '../../../domain/query/QueryModel';
import type {
  QueryComment,
  QueryJoinKind,
  QuerySortDirection,
} from '../../../domain/query/QueryModel';
import {
  MAX_DOCUMENT_DEPTH,
  MAX_DOCUMENT_NODES,
  withinDocumentSize,
} from '../../../domain/query/QueryDocumentBudget';

// Общий бюджет DTO живёт в домене: те же лимиты и подсчёт узлов использует
// webview перед отправкой update/confirm, чтобы не слать заведомо отклонённый документ.
export { MAX_DOCUMENT_DEPTH, MAX_DOCUMENT_NODES, withinDocumentSize };
export const JOIN_KINDS: readonly QueryJoinKind[] = ['inner', 'left', 'right', 'full', 'cross'];
export const SORT_DIRECTIONS: readonly QuerySortDirection[] = ['asc', 'desc'];
export const LITERAL_KINDS = ['string', 'number', 'boolean', 'null'] as const;
export const UNARY_OPERATORS = ['+', '-', 'NOT'] as const;
export const BINARY_OPERATORS = [
  '+', '-', '*', '/', '%', '=', '<>', '<', '<=', '>', '>=', 'AND', 'OR',
] as const;
export const HIERARCHY_KINDS = ['none', 'hierarchy', 'onlyHierarchy'] as const;

export type LiteralKind = (typeof LITERAL_KINDS)[number];
export type UnaryOperator = (typeof UNARY_OPERATORS)[number];
export type BinaryOperator = (typeof BINARY_OPERATORS)[number];
export type HierarchyKind = (typeof HIERARCHY_KINDS)[number];

export function withinDepth(depth: number): boolean {
  return depth <= MAX_DOCUMENT_DEPTH;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      return false;
    }
  }
  return true;
}

export function parseList<T>(
  raw: unknown,
  depth: number,
  parseItem: (item: unknown, depth: number) => T | undefined
): T[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: T[] = [];
  for (const item of raw) {
    const parsed = parseItem(item, depth + 1);
    if (parsed === undefined) {
      return undefined;
    }
    result.push(parsed);
  }
  return result;
}

export function parseStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return undefined;
    }
    result.push(item);
  }
  return result;
}

export function parseOptionalComments(
  raw: unknown,
  depth: number
): readonly QueryComment[] | undefined | null {
  if (raw === undefined) {
    return undefined;
  }
  return parseList(raw, depth, (item) => parseComment(item)) ?? null;
}

function parseComment(raw: unknown): QueryComment | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['kind', 'raw'])) {
    return undefined;
  }
  const text = asString(obj.raw);
  if (obj.kind !== 'line' || text === undefined || !isValidQueryCommentRaw(text)) {
    return undefined;
  }
  return { kind: 'line', raw: text };
}

export function parseEnum<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === 'string' && values.includes(value as T) ? (value as T) : undefined;
}

export function parseOptionalString(
  obj: Record<string, unknown>,
  key: string
): string | undefined | null {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value : null;
}

export function parseRequiredString(obj: Record<string, unknown>, key: string): string | undefined {
  return asString(obj[key]);
}

export function parseNullableAlias(obj: Record<string, unknown>): { alias?: string } | undefined {
  const alias = parseOptionalString(obj, 'alias');
  if (alias === null) {
    return undefined;
  }
  return alias === undefined ? {} : { alias };
}

export function withOptionalComments<const T extends object>(
  target: T,
  comments: readonly QueryComment[] | undefined
): T {
  return comments === undefined ? target : { ...target, comments };
}
