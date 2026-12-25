/**
 * Общие константы и примитивы разбора запроса ВЫБРАТЬ: границы секций,
 * ключевые слова остановки выражений, ошибки и привязка комментариев.
 * Чистый домен: без vscode/fs/path.
 */
import type { QueryComment, QueryExpression, QuerySelectQuery } from './QueryModel';
import { mapComments, prependComments } from './QueryExpressionComments';
import { canonicalQueryKeyword } from './QueryKeywords';
import type { QueryToken } from './QueryTokenizer';

export const MAX_QUERY_DEPTH = 64;
/** Лимит плоской цепочки бинарных операторов: защищает форматтер и валидатор от огромного AST. */
export const MAX_QUERY_FLAT_CHAIN = 1024;

export type QuerySyntaxFailureKind = 'unsupported' | 'invalid';

export interface SelectQueryParserOptions {
  readonly allowInto: boolean;
  readonly captureHeadComments: boolean;
}

export type SelectQueryParseResult =
  | {
      readonly ok: true;
      readonly query: QuerySelectQuery;
      readonly into?: string;
      readonly indexBy?: readonly QueryExpression[];
      readonly next: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly kind?: QuerySyntaxFailureKind;
    };

export class QuerySyntaxFailure extends Error {
  readonly reason: string;
  readonly kind: QuerySyntaxFailureKind;

  constructor(reason: string, kind: QuerySyntaxFailureKind) {
    super(reason);
    this.reason = reason;
    this.kind = kind;
  }
}

export function fail(reason: string, kind: QuerySyntaxFailureKind = 'invalid'): QuerySyntaxFailure {
  return new QuerySyntaxFailure(reason, kind);
}

export function commentsOf(token: QueryToken | undefined): QueryComment[] {
  if (token === undefined) {
    return [];
  }
  return mapComments(token.leadingComments);
}

export function keywordOf(token: QueryToken | undefined): string | undefined {
  if (token?.kind !== 'word') {
    return undefined;
  }
  return canonicalQueryKeyword(token.raw);
}

export const CLAUSE_KEYWORDS: ReadonlySet<string> = new Set([
  'ВЫБРАТЬ',
  'ИЗ',
  'ПОМЕСТИТЬ',
  'ИНДЕКСИРОВАТЬ',
  'ГДЕ',
  'СГРУППИРОВАТЬ',
  'ПО',
  'ИМЕЮЩИЕ',
  'УПОРЯДОЧИТЬ',
  'АВТОУПОРЯДОЧИВАНИЕ',
  'ИТОГИ',
  'ОБЪЕДИНИТЬ',
  'УНИЧТОЖИТЬ',
  'ДЛЯ',
  'ИЗМЕНЕНИЯ',
  'СОЕДИНЕНИЕ',
  'ВНУТРЕННЕЕ',
  'ЛЕВОЕ',
  'ПРАВОЕ',
  'ПОЛНОЕ',
  'ВНЕШНЕЕ',
  'ВОЗР',
  'УБЫВ',
  'ПЕРВЫЕ',
  'РАЗЛИЧНЫЕ',
  'КАК',
]);

export const SELECT_LIST_BOUNDARY_KEYWORDS: ReadonlySet<string> = new Set([
  'ИЗ',
  'ПОМЕСТИТЬ',
  'ИНДЕКСИРОВАТЬ',
  'ГДЕ',
  'СГРУППИРОВАТЬ',
  'ИМЕЮЩИЕ',
  'УПОРЯДОЧИТЬ',
  'АВТОУПОРЯДОЧИВАНИЕ',
  'ИТОГИ',
  'ОБЪЕДИНИТЬ',
  'ВЫБРАТЬ',
  'УНИЧТОЖИТЬ',
  'ДЛЯ',
  'ИЗМЕНЕНИЯ',
  'РАЗЛИЧНЫЕ',
  'ПЕРВЫЕ',
  'ПО',
]);

export interface StopRules {
  readonly keywords: ReadonlySet<string>;
  readonly comma: boolean;
  readonly extra?: (token: QueryToken, previous: QueryToken | undefined) => boolean;
}

export const CLAUSE_STOP: StopRules = { keywords: CLAUSE_KEYWORDS, comma: false };
export const CLAUSE_STOP_COMMA: StopRules = { keywords: CLAUSE_KEYWORDS, comma: true };
export const NO_KEYWORD_STOP_COMMA: StopRules = { keywords: new Set<string>(), comma: true };
/** Элемент ИТОГИ — выражение с необязательным псевдонимом перед `ПО`. */
export const TOTALS_ITEM_STOP: StopRules = {
  keywords: new Set<string>(['ПО', 'КАК']),
  comma: true,
};
export const TOTALS_GROUP_STOP: StopRules = {
  keywords: CLAUSE_KEYWORDS,
  comma: true,
  extra: (token, previous) => {
    const keyword = keywordOf(token);
    if (keyword === 'ТОЛЬКО') {
      return true;
    }
    if (keyword === 'ИЕРАРХИЯ') {
      // В ИЕРАРХИИ — часть выражения, а не признак группировки ИТОГИ.
      return keywordOf(previous) !== 'В';
    }
    if (keyword === 'ПЕРИОДАМИ') {
      return true;
    }
    return false;
  },
};

export const JOIN_KEYWORDS: ReadonlySet<string> = new Set([
  'ВНУТРЕННЕЕ',
  'ЛЕВОЕ',
  'ПРАВОЕ',
  'ПОЛНОЕ',
  'ВНЕШНЕЕ',
  'СОЕДИНЕНИЕ',
]);

export function applyPrepend(
  expression: QueryExpression,
  comments: readonly QueryComment[]
): QueryExpression {
  return comments.length === 0 ? expression : prependComments(expression, comments);
}
