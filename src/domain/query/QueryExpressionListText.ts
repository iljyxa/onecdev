/**
 * Разбор и форматирование текстовых списков конструктора запросов:
 * `ИНДЕКСИРОВАТЬ ПО` (выражения через запятую) и `nestedFields`
 * (`Поле1, Поле2 КАК П, *`). Чистый домен: без vscode/fs/path.
 */
import type {
  QueryExpression,
  QuerySelectNestedField,
} from './QueryModel';
import { formatQueryExpression } from './QueryExpressionFormatter';
import { canonicalQueryKeyword, isReservedAliasWord } from './QueryKeywords';
import { parseQueryExpression } from './QueryParser';
import { tokenizeQueryStream } from './QueryTokenizer';

export type QueryExpressionListTextParseResult =
  | { readonly ok: true; readonly expressions: readonly QueryExpression[] }
  | { readonly ok: false; readonly reason: string };

export type QueryNestedFieldsTextParseResult =
  | { readonly ok: true; readonly fields: readonly QuerySelectNestedField[] }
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

export function formatQueryNestedFieldsText(
  fields: readonly QuerySelectNestedField[]
): string {
  return fields
    .map((field) =>
      field.alias === undefined ? field.name : `${field.name} КАК ${field.alias}`
    )
    .join(', ');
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
  for (const item of split.items) {
    const parsed = parseNestedFieldItem(item);
    if (!parsed.ok) {
      return parsed;
    }
    fields.push(mergeNestedFieldMetadata(parsed.field, previous));
  }
  return { ok: true, fields };
}

function parseNestedFieldItem(item: string): NestedFieldItemParseResult {
  const tokens = tokenizeQueryStream(item).tokens;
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
  return { ok: true, field: { name, ...(alias === undefined ? {} : { alias }) } };
}

/**
 * Комментарии и псевдоним в текстовом списке не редактируются явно:
 * сохраняем их от прежнего поля с тем же именем, чтобы правка списка
 * не теряла метаданные строки.
 */
function mergeNestedFieldMetadata(
  field: QuerySelectNestedField,
  previous: readonly QuerySelectNestedField[] | undefined
): QuerySelectNestedField {
  if (previous === undefined) {
    return field;
  }
  const match = previous.find((item) => item.name === field.name);
  if (match === undefined) {
    return field;
  }
  const alias = field.alias ?? match.alias;
  return {
    name: field.name,
    ...(alias === undefined ? {} : { alias }),
    ...(match.comments === undefined ? {} : { comments: match.comments }),
  };
}
