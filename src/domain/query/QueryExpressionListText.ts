/**
 * Разбор и форматирование текстовых списков конструктора запросов:
 * `ИНДЕКСИРОВАТЬ ПО` (выражения через запятую), `nestedFields`
 * (`Поле1, Поле2 КАК П, *`) и список таблиц `ДЛЯ ИЗМЕНЕНИЯ`
 * (`parseQueryForUpdateTablesText`/`formatQueryForUpdateTablesText`).
 * Чистый домен: без vscode/fs/path.
 */
import type {
  QueryComment,
  QueryExpression,
  QueryForUpdateTable,
  QuerySelectNestedField,
} from './QueryModel';
import { formatQueryExpression } from './QueryExpressionFormatter';
import { canonicalQueryKeyword, isReservedAliasWord } from './QueryKeywords';
import { parseQueryExpression } from './QueryParser';
import {
  tokenizeQueryStream,
  type QueryCommentTrivia,
} from './QueryTokenizer';

export type QueryExpressionListTextParseResult =
  | { readonly ok: true; readonly expressions: readonly QueryExpression[] }
  | { readonly ok: false; readonly reason: string };

export type QueryNestedFieldsTextParseResult =
  | { readonly ok: true; readonly fields: readonly QuerySelectNestedField[] }
  | { readonly ok: false; readonly reason: string };

export type QueryForUpdateTablesTextParseResult =
  | { readonly ok: true; readonly tables: readonly QueryForUpdateTable[] }
  | { readonly ok: false; readonly reason: string };

type TextListSplitResult =
  | { readonly ok: true; readonly items: readonly string[] }
  | { readonly ok: false; readonly reason: string };

type NestedFieldItemParseResult =
  | { readonly ok: true; readonly field: QuerySelectNestedField }
  | { readonly ok: false; readonly reason: string };

/**
 * Делит текст по запятым верхнего уровня: запятые внутри строк, комментариев
 * и скобок (аргументы функций, подзапросы) не являются разделителями списка.
 */
function splitQueryTextList(text: string): TextListSplitResult {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let inLineComment = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inLineComment) {
      if (char === '\n' || char === '\r') {
        inLineComment = false;
      }
      continue;
    }
    if (quote !== null) {
      if (char === quote) {
        if (text[index + 1] === quote) {
          index++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      inLineComment = true;
      index++;
      continue;
    }
    if (char === '(') {
      depth++;
      continue;
    }
    if (char === ')') {
      if (depth > 0) {
        depth--;
      }
      continue;
    }
    if (char === ',' && depth === 0) {
      items.push(text.slice(start, index));
      start = index + 1;
    }
  }
  items.push(text.slice(start));
  const trimmed = items.map((item) => item.trim());
  if (trimmed.some((item) => item === '')) {
    return { ok: false, reason: 'Пустая часть списка.' };
  }
  return { ok: true, items: trimmed };
}

export function formatQueryExpressionListText(
  expressions: readonly QueryExpression[]
): string {
  return expressions.map((expression) => formatQueryExpression(expression)).join(', ');
}

export function parseQueryExpressionListText(
  text: string
): QueryExpressionListTextParseResult {
  if (text.trim() === '') {
    return { ok: true, expressions: [] };
  }
  const split = splitQueryTextList(text);
  if (!split.ok) {
    return split;
  }
  const expressions: QueryExpression[] = [];
  for (const item of split.items) {
    const parsed = parseQueryExpression(item);
    if (!parsed.ok) {
      return { ok: false, reason: parsed.reason };
    }
    expressions.push(parsed.expression);
  }
  return { ok: true, expressions };
}

function formatFieldComments(comments: readonly QueryComment[] | undefined): string {
  if (comments === undefined) {
    return '';
  }
  return comments.map((comment) => `${comment.raw}\n`).join('');
}

export function formatQueryNestedFieldsText(
  fields: readonly QuerySelectNestedField[]
): string {
  return fields
    .map((field) => {
      const alias = field.alias === undefined ? '' : ` КАК ${field.alias}`;
      return `${formatFieldComments(field.comments)}${field.name}${alias}`;
    })
    .join(', ');
}

function collectFieldComments(
  tokens: readonly { readonly leadingComments?: readonly QueryCommentTrivia[] }[],
  trailingComments: readonly QueryCommentTrivia[]
): QueryComment[] {
  const comments: QueryComment[] = [];
  const push = (trivia: readonly QueryCommentTrivia[] | undefined): void => {
    if (trivia === undefined) {
      return;
    }
    for (const item of trivia) {
      comments.push({ kind: item.kind, raw: item.raw });
    }
  };
  for (const token of tokens) {
    push(token.leadingComments);
  }
  push(trailingComments);
  return comments;
}

export function parseQueryNestedFieldsText(
  text: string,
  previous?: readonly QuerySelectNestedField[]
): QueryNestedFieldsTextParseResult {
  if (text.trim() === '') {
    return { ok: true, fields: [] };
  }
  const split = splitQueryTextList(text);
  if (!split.ok) {
    return split;
  }
  const fields: QuerySelectNestedField[] = [];
  const usedPrevious = new Set<number>();
  for (const item of split.items) {
    const parsed = parseNestedFieldItem(item);
    if (!parsed.ok) {
      return parsed;
    }
    fields.push(mergeCommentsFromPrevious(parsed.field, previous, usedPrevious));
  }
  return { ok: true, fields };
}

export function formatQueryForUpdateTablesText(
  tables: readonly QueryForUpdateTable[]
): string {
  return tables
    .map((table) => `${formatFieldComments(table.comments)}${table.name}`)
    .join(', ');
}

export function parseQueryForUpdateTablesText(
  text: string,
  previous?: readonly QueryForUpdateTable[]
): QueryForUpdateTablesTextParseResult {
  if (text.trim() === '') {
    return { ok: true, tables: [] };
  }
  const split = splitQueryTextList(text);
  if (!split.ok) {
    return split;
  }
  const tables: QueryForUpdateTable[] = [];
  const usedPrevious = new Set<number>();
  for (const item of split.items) {
    const parsed = parseForUpdateTableItem(item);
    if (!parsed.ok) {
      return parsed;
    }
    tables.push(mergeCommentsFromPrevious(parsed.table, previous, usedPrevious));
  }
  return { ok: true, tables };
}

function parseNestedFieldItem(item: string): NestedFieldItemParseResult {
  const stream = tokenizeQueryStream(item);
  const tokens = stream.tokens;
  if (tokens.length === 0) {
    return { ok: false, reason: 'Пустое поле вложенной таблицы.' };
  }
  const nameToken = tokens[0];
  let name: string;
  if (nameToken.kind === 'word') {
    if (isReservedAliasWord(nameToken.raw)) {
      return { ok: false, reason: `Недопустимое имя поля «${nameToken.raw}».` };
    }
    name = nameToken.raw;
  } else if (nameToken.kind === 'symbol' && nameToken.raw === '*') {
    name = '*';
  } else {
    return { ok: false, reason: 'Ожидается имя поля вложенной таблицы или «*».' };
  }
  let cursor = 1;
  let alias: string | undefined;
  if (cursor < tokens.length) {
    const aliasKeyword = tokens[cursor];
    if (
      aliasKeyword.kind !== 'word' ||
      canonicalQueryKeyword(aliasKeyword.raw) !== 'КАК'
    ) {
      return { ok: false, reason: 'Ожидается «КАК» и псевдоним поля.' };
    }
    cursor++;
    if (cursor >= tokens.length) {
      return { ok: false, reason: 'После КАК ожидается псевдоним.' };
    }
    const aliasToken = tokens[cursor];
    if (aliasToken.kind !== 'word') {
      return { ok: false, reason: 'После КАК ожидается псевдоним.' };
    }
    if (isReservedAliasWord(aliasToken.raw)) {
      return { ok: false, reason: `Недопустимый псевдоним «${aliasToken.raw}».` };
    }
    alias = aliasToken.raw;
    cursor++;
  }
  if (cursor < tokens.length) {
    return { ok: false, reason: 'Лишние токены после поля вложенной таблицы.' };
  }
  const comments = collectFieldComments(tokens, stream.trailingComments);
  return {
    ok: true,
    field: {
      name,
      ...(alias === undefined ? {} : { alias }),
      ...(comments.length === 0 ? {} : { comments }),
    },
  };
}

type ForUpdateTableItemParseResult =
  | { readonly ok: true; readonly table: QueryForUpdateTable }
  | { readonly ok: false; readonly reason: string };

function parseForUpdateTableItem(item: string): ForUpdateTableItemParseResult {
  const stream = tokenizeQueryStream(item);
  const tokens = stream.tokens;
  if (tokens.length === 0) {
    return { ok: false, reason: 'Пустое имя таблицы ДЛЯ ИЗМЕНЕНИЯ.' };
  }
  const first = tokens[0];
  if (first.kind !== 'word' || isReservedAliasWord(first.raw)) {
    return { ok: false, reason: 'Ожидается имя таблицы ДЛЯ ИЗМЕНЕНИЯ.' };
  }
  const parts = [first.raw];
  let cursor = 1;
  while (cursor < tokens.length) {
    const separator = tokens[cursor];
    if (separator.kind !== 'symbol' || separator.raw !== '.') {
      return { ok: false, reason: 'Лишние токены после имени таблицы ДЛЯ ИЗМЕНЕНИЯ.' };
    }
    cursor++;
    if (cursor >= tokens.length) {
      return { ok: false, reason: 'Ожидается имя части таблицы после точки.' };
    }
    const part = tokens[cursor];
    if (part.kind !== 'word') {
      return { ok: false, reason: 'Ожидается имя части таблицы после точки.' };
    }
    parts.push(part.raw);
    cursor++;
  }
  const comments = collectFieldComments(tokens, stream.trailingComments);
  return {
    ok: true,
    table: {
      name: parts.join('.'),
      ...(comments.length === 0 ? {} : { comments }),
    },
  };
}

/**
 * Комментарии, введённые в новом тексте, сохраняются как есть; от прежнего
 * элемента комментарии наследуются только при их отсутствии, причём
 * повторения имени сопоставляются по порядку вхождений и одна запись не
 * переиспользуется. Псевдоним вложенного поля берём только из разобранного
 * текста: его отсутствие означает явное удаление, и старый возвращать нельзя.
 */
function mergeCommentsFromPrevious<T extends {
  readonly name: string;
  readonly comments?: readonly QueryComment[];
}>(
  item: T,
  previous: readonly T[] | undefined,
  usedPrevious: Set<number>
): T {
  if (previous === undefined) {
    return item;
  }
  let matchIndex = -1;
  for (let index = 0; index < previous.length; index++) {
    if (!usedPrevious.has(index) && previous[index].name === item.name) {
      matchIndex = index;
      break;
    }
  }
  if (matchIndex === -1) {
    return item;
  }
  usedPrevious.add(matchIndex);
  if (item.comments !== undefined) {
    return item;
  }
  const match = previous[matchIndex];
  return match.comments === undefined ? item : { ...item, comments: match.comments };
}
