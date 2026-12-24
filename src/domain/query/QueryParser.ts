/**
 * Разбор статического текста запроса 1С в модель конструктора.
 * Поддерживаются одиночные запросы ВЫБРАТЬ/SELECT с полями, псевдонимами,
 * соединениями, условиями, группировкой, агрегатами и сортировкой.
 * Неподдерживаемые конструкции отклоняются с причиной: исходный текст не меняется.
 */
import type {
  QueryAggregateFunction,
  QueryJoinKind,
  QueryModel,
  QueryOrderItem,
  QuerySelectItem,
  QuerySortDirection,
  QuerySource,
} from './QueryModel';
import { type QueryToken, tokenizeQuery } from './QueryTokenizer';

export interface QueryParseFailure {
  readonly ok: false;
  readonly kind: 'unsupported' | 'invalid';
  readonly reason: string;
}

export type QueryParseResult =
  | { readonly ok: true; readonly model: QueryModel }
  | QueryParseFailure;

type Parsed<T> = { readonly ok: true; readonly value: T } | QueryParseFailure;

const AGGREGATE_BY_KEYWORD: ReadonlyMap<string, QueryAggregateFunction> = new Map([
  ['СУММА', 'СУММА'], ['SUM', 'СУММА'],
  ['КОЛИЧЕСТВО', 'КОЛИЧЕСТВО'], ['COUNT', 'КОЛИЧЕСТВО'],
  ['МИН', 'МИН'], ['MIN', 'МИН'],
  ['МАКС', 'МАКС'], ['MAX', 'МАКС'],
  ['СРЕДНЕЕ', 'СРЕДНЕЕ'], ['AVG', 'СРЕДНЕЕ'],
]);

const SORT_DIRECTION_BY_KEYWORD: ReadonlyMap<string, QuerySortDirection> = new Map([
  ['ВОЗР', 'asc'], ['ASC', 'asc'], ['УБЫВ', 'desc'], ['DESC', 'desc'],
]);

const JOIN_START_WORDS = new Set([
  'ЛЕВОЕ', 'LEFT', 'ПРАВОЕ', 'RIGHT', 'ПОЛНОЕ', 'FULL',
  'ВНУТРЕННЕЕ', 'INNER', 'ВНЕШНЕЕ', 'OUTER', 'СОЕДИНЕНИЕ', 'JOIN',
]);

const CLAUSE_STOP_WORDS = new Set([
  'ГДЕ', 'WHERE', 'СГРУППИРОВАТЬ', 'GROUP', 'ИМЕЮЩИЕ', 'HAVING',
  'УПОРЯДОЧИТЬ', 'ORDER', 'АВТОУПОРЯДОЧИВАНИЕ', 'AUTOORDER',
  'ИТОГИ', 'TOTALS', 'ОБЪЕДИНИТЬ', 'UNION', 'ПОМЕСТИТЬ', 'INTO',
  'УНИЧТОЖИТЬ', 'DROP',
]);

const SOURCE_STOP_WORDS = new Set([...JOIN_START_WORDS, ...CLAUSE_STOP_WORDS, 'ПО', 'ON']);

export function parseQuery(source: string): QueryParseResult {
  const tokens = tokenizeQuery(source);
  if (tokens.some((item) => item.kind === 'comment')) {
    return fail('unsupported', 'Комментарии в тексте запроса не поддерживаются.');
  }
  if (tokens.some((item) => item.kind === 'string' && item.closed === false)) {
    return fail('invalid', 'Незакрытый строковый литерал в запросе.');
  }
  if (tokens.length === 0) {
    return fail('invalid', 'Пустой текст запроса.');
  }
  if (!hasBalancedParentheses(tokens)) {
    return fail('invalid', 'Несбалансированные скобки в запросе.');
  }
  const first = tokens[0];
  if (!isWord(first, 'ВЫБРАТЬ', 'SELECT')) {
    if (isWord(first, 'УНИЧТОЖИТЬ', 'DROP')) {
      return fail('unsupported', 'Пакетные запросы не поддерживаются.');
    }
    return fail('invalid', 'Запрос должен начинаться с ВЫБРАТЬ.');
  }
  if (tokens.some((item, position) => position > 0 && !isQualified(tokens, position) && isWord(item, 'ВЫБРАТЬ', 'SELECT'))) {
    return fail('unsupported', 'Вложенные запросы не поддерживаются.');
  }

  let index = 1;
  let distinct = false;
  if (matchWord(tokens, index, 'РАЗЛИЧНЫЕ', 'DISTINCT')) {
    distinct = true;
    index++;
  }

  const fromIndex = findTopLevelKeyword(tokens, index, tokens.length, ['ИЗ', 'FROM']);
  if (fromIndex === -1) {
    if (matchWord(tokens, index, 'ПОМЕСТИТЬ', 'INTO') || hasKeyword(tokens, index, tokens.length, ['ПОМЕСТИТЬ', 'INTO'])) {
      return fail('unsupported', 'Временные таблицы (ПОМЕСТИТЬ) не поддерживаются.');
    }
    return fail('invalid', 'Не найдена секция ИЗ.');
  }
  const headerFailure = checkSelectHeader(tokens, index, fromIndex);
  if (headerFailure) {
    return headerFailure;
  }
  const selectResult = parseSelectList(source, tokens, index, fromIndex);
  if (!selectResult.ok) {
    return selectResult;
  }

  index = fromIndex + 1;
  const fromResult = parseSource(tokens, index);
  if (!fromResult.ok) {
    return fromResult;
  }
  const from = fromResult.value.source;
  index = fromResult.value.next;

  const joins = [];
  while (index < tokens.length && isJoinStart(tokens[index])) {
    const header = parseJoinHeader(tokens, index);
    if (!header.ok) {
      return header;
    }
    const joinSource = parseSource(tokens, header.value.next);
    if (!joinSource.ok) {
      return joinSource;
    }
    index = joinSource.value.next;
    if (!matchWord(tokens, index, 'ПО', 'ON')) {
      return fail('invalid', 'После соединения ожидается условие ПО.');
    }
    index++;
    const conditionEnd = findClauseBoundary(tokens, index, true);
    if (conditionEnd === index) {
      return fail('invalid', 'Пустое условие соединения (ПО).');
    }
    joins.push({
      kind: header.value.kind,
      source: joinSource.value.source,
      condition: normalizeTokens(source, tokens, index, conditionEnd),
    });
    index = conditionEnd;
  }

  let where = '';
  let having = '';
  let groupBy: readonly string[] = [];
  let orderBy: readonly QueryOrderItem[] = [];
  let autoOrder = false;
  let trailingSemicolon = false;

  while (index < tokens.length) {
    const current = tokens[index];
    if (current.raw === ';') {
      if (index + 1 < tokens.length) {
        return fail('unsupported', 'Пакетные запросы не поддерживаются.');
      }
      trailingSemicolon = true;
      index++;
      continue;
    }
    if (isWord(current, 'ОБЪЕДИНИТЬ', 'UNION')) {
      return fail('unsupported', 'Объединения запросов не поддерживаются.');
    }
    if (isWord(current, 'ИТОГИ', 'TOTALS')) {
      return fail('unsupported', 'Итоги (ИТОГИ) не поддерживаются.');
    }
    if (isWord(current, 'ПОМЕСТИТЬ', 'INTO')) {
      return fail('unsupported', 'Временные таблицы (ПОМЕСТИТЬ) не поддерживаются.');
    }
    if (isWord(current, 'УНИЧТОЖИТЬ', 'DROP')) {
      return fail('unsupported', 'Пакетные запросы не поддерживаются.');
    }
    if (isWord(current, 'АВТОУПОРЯДОЧИВАНИЕ', 'AUTOORDER')) {
      autoOrder = true;
      index++;
      continue;
    }
    if (isWord(current, 'ГДЕ', 'WHERE')) {
      index++;
      const end = findClauseBoundary(tokens, index, false);
      if (end === index) {
        return fail('invalid', 'Пустое условие отбора (ГДЕ).');
      }
      where = normalizeTokens(source, tokens, index, end);
      index = end;
      continue;
    }
    if (isWord(current, 'СГРУППИРОВАТЬ', 'GROUP')) {
      index++;
      if (!matchWord(tokens, index, 'ПО', 'BY')) {
        return fail('invalid', 'После СГРУППИРОВАТЬ ожидается ПО.');
      }
      index++;
      const end = findClauseBoundary(tokens, index, false);
      if (end === index) {
        return fail('invalid', 'Пустой список группировки.');
      }
      const parsed = parseExpressionList(source, tokens, index, end, 'группировки');
      if (!parsed.ok) {
        return parsed;
      }
      groupBy = parsed.value;
      index = end;
      continue;
    }
    if (isWord(current, 'ИМЕЮЩИЕ', 'HAVING')) {
      index++;
      const end = findClauseBoundary(tokens, index, false);
      if (end === index) {
        return fail('invalid', 'Пустое условие ИМЕЮЩИЕ.');
      }
      having = normalizeTokens(source, tokens, index, end);
      index = end;
      continue;
    }
    if (isWord(current, 'УПОРЯДОЧИТЬ', 'ORDER')) {
      index++;
      if (!matchWord(tokens, index, 'ПО', 'BY')) {
        return fail('invalid', 'После УПОРЯДОЧИТЬ ожидается ПО.');
      }
      index++;
      const end = findClauseBoundary(tokens, index, false);
      if (end === index) {
        return fail('invalid', 'Пустой список сортировки.');
      }
      const parsed = parseOrderList(source, tokens, index, end);
      if (!parsed.ok) {
        return parsed;
      }
      orderBy = parsed.value;
      index = end;
      continue;
    }
    return fail('unsupported', `Неподдерживаемая конструкция запроса: ${current.raw}`);
  }

  const model: QueryModel = {
    distinct,
    select: selectResult.value,
    from,
    joins,
    where,
    groupBy,
    having,
    orderBy,
    autoOrder,
    trailingSemicolon,
  };
  return { ok: true, model };
}

function fail(kind: 'unsupported' | 'invalid', reason: string): QueryParseFailure {
  return { ok: false, kind, reason };
}

function isWord(token: QueryToken, ...keywords: string[]): boolean {
  return token.kind === 'word' && keywords.includes(token.upper);
}

function isQualified(tokens: readonly QueryToken[], index: number): boolean {
  return index > 0 && tokens[index - 1].raw === '.';
}

function matchWord(tokens: readonly QueryToken[], index: number, ...keywords: string[]): boolean {
  return index < tokens.length && isWord(tokens[index], ...keywords);
}

function hasKeyword(tokens: readonly QueryToken[], start: number, end: number, keywords: readonly string[]): boolean {
  for (let index = start; index < end; index++) {
    if (!isQualified(tokens, index) && isWord(tokens[index], ...keywords)) {
      return true;
    }
  }
  return false;
}

function hasBalancedParentheses(tokens: readonly QueryToken[]): boolean {
  let depth = 0;
  for (const item of tokens) {
    if (item.raw === '(') {
      depth++;
    } else if (item.raw === ')') {
      depth--;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
}

function findTopLevelKeyword(
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  keywords: readonly string[]
): number {
  let depth = 0;
  for (let index = start; index < end; index++) {
    const item = tokens[index];
    if (item.raw === '(') {
      depth++;
    } else if (item.raw === ')') {
      depth--;
    } else if (depth === 0 && !isQualified(tokens, index) && isWord(item, ...keywords)) {
      return index;
    }
  }
  return -1;
}

function checkSelectHeader(tokens: readonly QueryToken[], start: number, end: number): QueryParseFailure | undefined {
  const keywordIndex = findTopLevelKeyword(tokens, start, end, ['ПОМЕСТИТЬ', 'INTO', 'ПЕРВЫЕ', 'TOP', 'ОБЪЕДИНИТЬ', 'UNION']);
  if (keywordIndex === -1) {
    return undefined;
  }
  const keyword = tokens[keywordIndex].upper;
  if (keyword === 'ПОМЕСТИТЬ' || keyword === 'INTO') {
    return fail('unsupported', 'Временные таблицы (ПОМЕСТИТЬ) не поддерживаются.');
  }
  if (keyword === 'ПЕРВЫЕ' || keyword === 'TOP') {
    return fail('unsupported', 'Ограничение ПЕРВЫЕ не поддерживается.');
  }
  return fail('unsupported', 'Объединения запросов не поддерживаются.');
}

function parseSelectList(source: string, tokens: readonly QueryToken[], start: number, end: number): Parsed<QuerySelectItem[]> {
  if (start >= end) {
    return fail('invalid', 'Список полей запроса пуст.');
  }
  const items: QuerySelectItem[] = [];
  for (const range of splitTopLevel(tokens, start, end)) {
    const item = parseSelectItem(source, tokens, range.start, range.end);
    if (!item.ok) {
      return item;
    }
    items.push(item.value);
  }
  return { ok: true, value: items };
}

function splitTopLevel(tokens: readonly QueryToken[], start: number, end: number): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let itemStart = start;
  let depth = 0;
  for (let index = start; index < end; index++) {
    const item = tokens[index];
    if (item.raw === '(') {
      depth++;
    } else if (item.raw === ')') {
      depth--;
    } else if (depth === 0 && item.raw === ',') {
      ranges.push({ start: itemStart, end: index });
      itemStart = index + 1;
    }
  }
  ranges.push({ start: itemStart, end });
  return ranges;
}

function parseSelectItem(source: string, tokens: readonly QueryToken[], start: number, end: number): Parsed<QuerySelectItem> {
  if (start >= end) {
    return fail('invalid', 'Пустой элемент списка выбора.');
  }
  const aliasIndex = findTopLevelKeyword(tokens, start, end, ['КАК', 'AS']);
  let expressionEnd = end;
  let alias: string | undefined;
  if (aliasIndex !== -1) {
    if (aliasIndex + 2 !== end || tokens[aliasIndex + 1].kind !== 'word') {
      return fail('invalid', 'Некорректный псевдоним поля.');
    }
    alias = tokens[aliasIndex + 1].raw;
    expressionEnd = aliasIndex;
    if (expressionEnd <= start) {
      return fail('invalid', 'Не задано выражение поля.');
    }
  }

  const aggregateFunction = tokens[start].kind === 'word'
    ? AGGREGATE_BY_KEYWORD.get(tokens[start].upper)
    : undefined;
  let aggregate: QueryAggregateFunction | undefined;
  let expressionStart = start;
  if (aggregateFunction !== undefined && expressionEnd > start + 2 && tokens[start + 1].raw === '(') {
    const close = matchingParen(tokens, start + 1);
    if (close === expressionEnd - 1) {
      if (close === start + 2) {
        return fail('invalid', 'Пустой аргумент агрегатной функции.');
      }
      aggregate = aggregateFunction;
      expressionStart = start + 2;
      expressionEnd = close;
    }
  }
  const expression = normalizeTokens(source, tokens, expressionStart, expressionEnd);
  return {
    ok: true,
    value: {
      expression,
      ...(alias === undefined ? {} : { alias }),
      ...(aggregate === undefined ? {} : { aggregate }),
    },
  };
}

function matchingParen(tokens: readonly QueryToken[], openIndex: number): number {
  let depth = 0;
  let index = openIndex;
  do {
    if (tokens[index].raw === '(') {
      depth++;
    } else if (tokens[index].raw === ')') {
      depth--;
    }
    index++;
  } while (depth > 0);
  return index - 1;
}

function normalizeTokens(source: string, tokens: readonly QueryToken[], start: number, end: number): string {
  let result = '';
  for (let index = start; index < end; index++) {
    if (index > start && tokens[index].start > tokens[index - 1].end) {
      result += ' ';
    }
    result += tokens[index].raw;
  }
  return result;
}

function parseSource(tokens: readonly QueryToken[], start: number): Parsed<{ source: QuerySource; next: number }> {
  if (start >= tokens.length) {
    return fail('invalid', 'Ожидается имя таблицы после ИЗ.');
  }
  const first = tokens[start];
  if (first.raw === '(') {
    return fail('unsupported', 'Вложенные запросы не поддерживаются.');
  }
  if (first.kind !== 'word') {
    return fail('invalid', 'Ожидается имя таблицы.');
  }
  const parts = [first.raw];
  let next = start + 1;
  while (next + 1 < tokens.length && tokens[next].raw === '.' && tokens[next + 1].kind === 'word') {
    parts.push(tokens[next + 1].raw);
    next += 2;
  }
  if (next < tokens.length && tokens[next].raw === '(') {
    return fail('unsupported', 'Виртуальные таблицы и табличные функции не поддерживаются.');
  }
  let alias: string | undefined;
  if (matchWord(tokens, next, 'КАК', 'AS')) {
    if (next + 1 >= tokens.length || tokens[next + 1].kind !== 'word') {
      return fail('invalid', 'Ожидается псевдоним таблицы.');
    }
    alias = tokens[next + 1].raw;
    next += 2;
  } else if (next < tokens.length && tokens[next].kind === 'word' && !SOURCE_STOP_WORDS.has(tokens[next].upper)) {
    alias = tokens[next].raw;
    next++;
  }
  const table = parts.join('.');
  const source: QuerySource = alias === undefined ? { table } : { table, alias };
  return { ok: true, value: { source, next } };
}

function isJoinStart(token: QueryToken): boolean {
  return token.kind === 'word' && JOIN_START_WORDS.has(token.upper);
}

function parseJoinHeader(tokens: readonly QueryToken[], start: number): Parsed<{ kind: QueryJoinKind; next: number }> {
  let index = start;
  let kind: QueryJoinKind = 'inner';
  if (matchWord(tokens, index, 'ЛЕВОЕ', 'LEFT')) {
    kind = 'left';
    index++;
  } else if (matchWord(tokens, index, 'ПРАВОЕ', 'RIGHT')) {
    kind = 'right';
    index++;
  } else if (matchWord(tokens, index, 'ПОЛНОЕ', 'FULL')) {
    kind = 'full';
    index++;
  } else if (matchWord(tokens, index, 'ВНУТРЕННЕЕ', 'INNER')) {
    index++;
  }
  if (matchWord(tokens, index, 'ВНЕШНЕЕ', 'OUTER')) {
    index++;
  }
  if (!matchWord(tokens, index, 'СОЕДИНЕНИЕ', 'JOIN')) {
    return fail('invalid', 'Ожидается слово СОЕДИНЕНИЕ после типа соединения.');
  }
  return { ok: true, value: { kind, next: index + 1 } };
}

function findClauseBoundary(tokens: readonly QueryToken[], start: number, includeJoins: boolean): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const item = tokens[index];
    if (item.raw === '(') {
      depth++;
    } else if (item.raw === ')') {
      depth--;
    } else if (depth === 0 && isClauseBoundary(tokens, index, includeJoins)) {
      return index;
    }
  }
  return tokens.length;
}

function isClauseBoundary(tokens: readonly QueryToken[], index: number, includeJoins: boolean): boolean {
  const token = tokens[index];
  if (token.raw === ';') {
    return true;
  }
  if (token.kind !== 'word' || isQualified(tokens, index)) {
    return false;
  }
  return CLAUSE_STOP_WORDS.has(token.upper) || (includeJoins && JOIN_START_WORDS.has(token.upper));
}

function parseExpressionList(
  source: string,
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  label: string
): Parsed<string[]> {
  const result: string[] = [];
  for (const range of splitTopLevel(tokens, start, end)) {
    if (range.start >= range.end) {
      return fail('invalid', `Пустой элемент списка ${label}.`);
    }
    result.push(normalizeTokens(source, tokens, range.start, range.end));
  }
  return { ok: true, value: result };
}

function parseOrderList(source: string, tokens: readonly QueryToken[], start: number, end: number): Parsed<QueryOrderItem[]> {
  const result: QueryOrderItem[] = [];
  for (const range of splitTopLevel(tokens, start, end)) {
    if (range.start >= range.end) {
      return fail('invalid', 'Пустой элемент списка сортировки.');
    }
    let expressionEnd = range.end;
    let direction: QuerySortDirection | undefined;
    const lastIndex = expressionEnd - 1;
    const last = tokens[lastIndex];
    if (last.kind === 'word' && !isQualified(tokens, lastIndex)) {
      const parsedDirection = SORT_DIRECTION_BY_KEYWORD.get(last.upper);
      if (parsedDirection !== undefined) {
        direction = parsedDirection;
        expressionEnd--;
      }
    }
    if (range.start >= expressionEnd) {
      return fail('invalid', 'Не задано выражение сортировки.');
    }
    const expression = normalizeTokens(source, tokens, range.start, expressionEnd);
    result.push(direction === undefined ? { expression } : { expression, direction });
  }
  return { ok: true, value: result };
}
