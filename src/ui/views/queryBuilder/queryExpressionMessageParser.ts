/**
 * Строгий разбор AST выражений из сообщений webview конструктора запросов.
 * Подзапросы разбираются через хост, чтобы не заводить циклический импорт
 * с разбором структуры запроса.
 */
import type {
  QueryCallExpression,
  QueryCaseExpression,
  QueryComment,
  QueryExpression,
  QueryExpressionList,
  QueryInExpression,
  QuerySelectQuery,
  QueryTypeReference,
} from '../../../domain/query/QueryModel';
import { MAX_QUERY_DEPTH } from '../../../domain/query/QuerySelectParserShared';
import {
  BINARY_OPERATORS,
  LITERAL_KINDS,
  UNARY_OPERATORS,
  asBoolean,
  asRecord,
  hasOnlyKeys,
  parseEnum,
  parseList,
  parseOptionalComments,
  parseRequiredString,
  parseStringList,
  withOptionalComments,
  withinDepth,
  type BinaryOperator,
  type LiteralKind,
  type UnaryOperator,
} from './queryMessageParserPrimitives';

export interface ExpressionMessageParseHost {
  parseSelectQuery(raw: unknown, depth: number): QuerySelectQuery | undefined;
}

export function parseExpressionMessage(
  raw: unknown,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!withinDepth(depth)) {
    return undefined;
  }
  const obj = asRecord(raw);
  if (obj === undefined) {
    return undefined;
  }
  const kind = parseRequiredString(obj, 'kind');
  switch (kind) {
    case 'literal':
      return parseLiteralExpression(obj, depth);
    case 'parameter':
      return parseParameterExpression(obj, depth);
    case 'name':
      return parseNameExpression(obj, depth);
    case 'unary':
      return parseUnaryExpression(obj, depth, host);
    case 'binary':
      return parseBinaryExpression(obj, depth, host);
    case 'between':
      return parseBetweenExpression(obj, depth, host);
    case 'in':
      return parseInExpression(obj, depth, host);
    case 'like':
      return parseLikeExpression(obj, depth, host);
    case 'isNull':
      return parseIsNullExpression(obj, depth, host);
    case 'refs':
      return parseRefsExpression(obj, depth, host);
    case 'cast':
      return parseCastExpression(obj, depth, host);
    case 'case':
      return parseCaseExpression(obj, depth, host);
    case 'call':
      return parseCallExpression(obj, depth, host);
    case 'fieldAccess':
      return parseFieldAccessExpression(obj, depth, host);
    case 'subquery':
      return parseSubqueryExpression(obj, depth, host);
    case 'paren':
      return parseParenExpression(obj, depth, host);
    default:
      return undefined;
  }
}

function parseExpressionComments(
  obj: Record<string, unknown>,
  depth: number
): readonly QueryComment[] | undefined | null {
  return parseOptionalComments(obj.comments, depth);
}

function parseLiteralExpression(obj: Record<string, unknown>, depth: number): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'literalKind', 'raw', 'comments'])) {
    return undefined;
  }
  const literalKind = parseEnum<LiteralKind>(obj.literalKind, LITERAL_KINDS);
  const raw = parseRequiredString(obj, 'raw');
  const comments = parseExpressionComments(obj, depth);
  if (literalKind === undefined || raw === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'literal', literalKind, raw }, comments);
}

function parseParameterExpression(obj: Record<string, unknown>, depth: number): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'name', 'comments'])) {
    return undefined;
  }
  const name = parseRequiredString(obj, 'name');
  const comments = parseExpressionComments(obj, depth);
  if (name === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'parameter', name }, comments);
}

function parseNameExpression(obj: Record<string, unknown>, depth: number): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'parts', 'comments'])) {
    return undefined;
  }
  const parts = parseStringList(obj.parts);
  const comments = parseExpressionComments(obj, depth);
  if (parts === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'name', parts }, comments);
}

function parseUnaryExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  // Цепочка унарных операторов плоская и не считается вложением: идём
  // итеративно, чтобы глубокая цепочка не переполняла стек и не упиралась в
  // лимит DTO. Для НЕ повторяем доменный предел MAX_QUERY_DEPTH; цепочку
  // + и - DTO принимает без этого предела, глубина проверяется у основания.
  const chain: {
    readonly operator: UnaryOperator;
    readonly comments: readonly QueryComment[] | undefined;
  }[] = [];
  let notCount = 0;
  let current: unknown = obj;
  for (;;) {
    const node = asRecord(current);
    if (node === undefined) {
      return undefined;
    }
    if (node.kind !== 'unary') {
      break;
    }
    if (!hasOnlyKeys(node, ['kind', 'operator', 'operand', 'comments'])) {
      return undefined;
    }
    const operator = parseEnum<UnaryOperator>(node.operator, UNARY_OPERATORS);
    const comments = parseExpressionComments(node, depth);
    if (operator === undefined || comments === null) {
      return undefined;
    }
    if (operator === 'NOT') {
      notCount++;
      if (notCount > MAX_QUERY_DEPTH) {
        return undefined;
      }
    }
    chain.push({ operator, comments });
    current = node.operand;
  }
  // Переход unary → binary считается уровнем вложенности, иначе
  // чередование unary/binary обходит лимит глубины и переполняет стек.
  const baseDepth = asRecord(current)?.kind === 'binary' ? depth + 1 : depth;
  const base = parseExpressionMessage(current, baseDepth, host);
  if (base === undefined) {
    return undefined;
  }
  let expression = base;
  for (let index = chain.length - 1; index >= 0; index--) {
    const node = chain[index];
    expression = withOptionalComments(
      { kind: 'unary', operator: node.operator, operand: expression },
      node.comments
    );
  }
  return expression;
}

function parseBinaryExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  // Плоская левая цепочка `1 + 1 + …` строится парсером циклом, поэтому
  // разбираем её итеративно и не увеличиваем синтаксическую глубину.
  const chain: {
    readonly operator: BinaryOperator;
    readonly right: unknown;
    readonly comments: readonly QueryComment[] | undefined;
  }[] = [];
  let current: unknown = obj;
  let base: QueryExpression | undefined;
  for (;;) {
    const node = asRecord(current);
    if (node === undefined) {
      return undefined;
    }
    if (node.kind !== 'binary') {
      // Обратный переход binary → unary тоже расходует уровень вложенности.
      const baseDepth = asRecord(current)?.kind === 'unary' ? depth + 1 : depth;
      base = parseExpressionMessage(current, baseDepth, host);
      break;
    }
    if (!hasOnlyKeys(node, ['kind', 'operator', 'left', 'right', 'comments'])) {
      return undefined;
    }
    const operator = parseEnum<BinaryOperator>(node.operator, BINARY_OPERATORS);
    const comments = parseExpressionComments(node, depth);
    if (operator === undefined || comments === null) {
      return undefined;
    }
    chain.push({ operator, right: node.right, comments });
    current = node.left;
  }
  if (base === undefined) {
    return undefined;
  }
  let expression = base;
  for (let index = chain.length - 1; index >= 0; index--) {
    const node = chain[index];
    const right = parseExpressionMessage(node.right, depth + 1, host);
    if (right === undefined) {
      return undefined;
    }
    expression = withOptionalComments(
      { kind: 'binary', operator: node.operator, left: expression, right },
      node.comments
    );
  }
  return expression;
}

function parseBetweenExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'low', 'high', 'negated', 'comments'])) {
    return undefined;
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  const low = parseExpressionMessage(obj.low, depth + 1, host);
  const high = parseExpressionMessage(obj.high, depth + 1, host);
  const negated = asBoolean(obj.negated);
  const comments = parseExpressionComments(obj, depth);
  if (
    value === undefined ||
    low === undefined ||
    high === undefined ||
    negated === undefined ||
    comments === null
  ) {
    return undefined;
  }
  return withOptionalComments(
    { kind: 'between', value, low, high, negated },
    comments
  );
}

function parseInExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'values', 'target', 'hierarchy', 'negated', 'comments'])) {
    return undefined;
  }
  if (obj.value !== undefined && obj.values !== undefined) {
    return undefined;
  }
  const target = parseInTarget(obj.target, depth + 1, host);
  const hierarchy = asBoolean(obj.hierarchy);
  const negated = asBoolean(obj.negated);
  const comments = parseExpressionComments(obj, depth);
  if (
    target === undefined ||
    hierarchy === undefined ||
    negated === undefined ||
    comments === null
  ) {
    return undefined;
  }
  if (obj.values !== undefined) {
    const values = parseList(obj.values, depth, (item, itemDepth) => parseExpressionMessage(item, itemDepth, host));
    if (values === undefined || values.length < 2) {
      return undefined;
    }
    return withOptionalComments(
      { kind: 'in', values, target, hierarchy, negated },
      comments
    );
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  if (value === undefined) {
    return undefined;
  }
  const expression: QueryInExpression = {
    kind: 'in',
    value,
    target,
    hierarchy,
    negated,
  };
  return withOptionalComments(expression, comments);
}

function parseInTarget(
  raw: unknown,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpressionList | QuerySelectQuery | undefined {
  if (isRecordWithKey(raw, 'items')) {
    return parseExpressionList(raw, depth, host);
  }
  return host.parseSelectQuery(raw, depth);
}

function isRecordWithKey(value: unknown, key: string): boolean {
  const obj = asRecord(value);
  return obj !== undefined && key in obj;
}

function parseExpressionList(
  raw: unknown,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpressionList | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['items'])) {
    return undefined;
  }
  const items = parseList(obj.items, depth, (item, itemDepth) =>
    parseExpressionMessage(item, itemDepth, host)
  );
  return items === undefined ? undefined : { items };
}

function parseLikeExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'pattern', 'escape', 'negated', 'comments'])) {
    return undefined;
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  const pattern = parseExpressionMessage(obj.pattern, depth + 1, host);
  const negated = asBoolean(obj.negated);
  const comments = parseExpressionComments(obj, depth);
  if (value === undefined || pattern === undefined || negated === undefined || comments === null) {
    return undefined;
  }
  if (obj.escape === undefined) {
    return withOptionalComments({ kind: 'like', value, pattern, negated }, comments);
  }
  const escape = parseExpressionMessage(obj.escape, depth + 1, host);
  if (escape === undefined) {
    return undefined;
  }
  return withOptionalComments({ kind: 'like', value, pattern, escape, negated }, comments);
}

function parseIsNullExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'negated', 'comments'])) {
    return undefined;
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  const negated = asBoolean(obj.negated);
  const comments = parseExpressionComments(obj, depth);
  if (value === undefined || negated === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'isNull', value, negated }, comments);
}

function parseRefsExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'type', 'negated', 'comments'])) {
    return undefined;
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  const type = parseTypeReference(obj.type, depth + 1);
  const negated = asBoolean(obj.negated);
  const comments = parseExpressionComments(obj, depth);
  if (
    value === undefined ||
    type === undefined ||
    negated === undefined ||
    comments === null
  ) {
    return undefined;
  }
  return withOptionalComments({ kind: 'refs', value, type, negated }, comments);
}

function parseFieldAccessExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  // Цепочка `.Поле.Поле...` плоская, как и бинарная: разбираем её циклом,
  // а глубину DTO считаем только для выражения-основания.
  const chain: {
    readonly field: string;
    readonly comments: readonly QueryComment[] | undefined;
  }[] = [];
  let current: unknown = obj;
  for (;;) {
    const node = asRecord(current);
    if (node === undefined) {
      return undefined;
    }
    if (node.kind !== 'fieldAccess') {
      break;
    }
    if (!hasOnlyKeys(node, ['kind', 'value', 'field', 'comments'])) {
      return undefined;
    }
    const field = parseRequiredString(node, 'field');
    const comments = parseExpressionComments(node, depth);
    if (field === undefined || comments === null) {
      return undefined;
    }
    chain.push({ field, comments });
    current = node.value;
  }
  const base = parseExpressionMessage(current, depth + 1, host);
  if (base === undefined) {
    return undefined;
  }
  let expression: QueryExpression = base;
  for (let index = chain.length - 1; index >= 0; index--) {
    const node = chain[index];
    expression = withOptionalComments(
      { kind: 'fieldAccess', value: expression, field: node.field },
      node.comments
    );
  }
  return expression;
}

function parseCastExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'value', 'type', 'comments'])) {
    return undefined;
  }
  const value = parseExpressionMessage(obj.value, depth + 1, host);
  const type = parseTypeReference(obj.type, depth + 1);
  const comments = parseExpressionComments(obj, depth);
  if (value === undefined || type === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'cast', value, type }, comments);
}

function parseTypeReference(raw: unknown, depth: number): QueryTypeReference | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['parts', 'parameters', 'comments'])) {
    return undefined;
  }
  const parts = parseStringList(obj.parts);
  const comments = parseOptionalComments(obj.comments, depth);
  if (parts === undefined || comments === null) {
    return undefined;
  }
  let parameters: readonly string[] | undefined;
  if (obj.parameters !== undefined) {
    parameters = parseStringList(obj.parameters);
    if (parameters === undefined) {
      return undefined;
    }
  }
  const type: QueryTypeReference = {
    parts,
    ...(parameters === undefined ? {} : { parameters }),
  };
  return withOptionalComments(type, comments);
}

function parseCaseExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'operand', 'branches', 'otherwise', 'comments'])) {
    return undefined;
  }
  const branches = parseList(obj.branches, depth, (item, itemDepth) =>
    parseCaseBranch(item, itemDepth, host)
  );
  const comments = parseExpressionComments(obj, depth);
  if (branches === undefined || comments === null) {
    return undefined;
  }
  let operand: QueryExpression | undefined;
  if (obj.operand !== undefined) {
    operand = parseExpressionMessage(obj.operand, depth + 1, host);
    if (operand === undefined) {
      return undefined;
    }
  }
  let otherwise: QueryExpression | undefined;
  if (obj.otherwise !== undefined) {
    otherwise = parseExpressionMessage(obj.otherwise, depth + 1, host);
    if (otherwise === undefined) {
      return undefined;
    }
  }
  const expression: QueryCaseExpression = {
    kind: 'case',
    ...(operand === undefined ? {} : { operand }),
    branches,
    ...(otherwise === undefined ? {} : { otherwise }),
  };
  return withOptionalComments(expression, comments);
}

function parseCaseBranch(
  raw: unknown,
  depth: number,
  host: ExpressionMessageParseHost
): QueryCaseExpression['branches'][number] | undefined {
  const obj = asRecord(raw);
  if (obj === undefined || !hasOnlyKeys(obj, ['when', 'then', 'comments'])) {
    return undefined;
  }
  // parseList уже добавил уровень ветви: выражения КОГДА/ТОГДА считаем
  // от него же, как доменный парсер считает один уровень для ВЫБОР.
  const when = parseExpressionMessage(obj.when, depth, host);
  const then = parseExpressionMessage(obj.then, depth, host);
  const comments = parseOptionalComments(obj.comments, depth);
  if (when === undefined || then === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ when, then }, comments);
}

function parseCallExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'name', 'distinct', 'star', 'arguments', 'comments'])) {
    return undefined;
  }
  const name = parseRequiredString(obj, 'name');
  const distinct = asBoolean(obj.distinct);
  const star = asBoolean(obj.star);
  const argumentsList = parseList(obj.arguments, depth, (item, itemDepth) =>
    parseExpressionMessage(item, itemDepth, host)
  );
  const comments = parseExpressionComments(obj, depth);
  if (
    name === undefined ||
    distinct === undefined ||
    star === undefined ||
    argumentsList === undefined ||
    comments === null
  ) {
    return undefined;
  }
  const expression: QueryCallExpression = {
    kind: 'call',
    name,
    distinct,
    star,
    arguments: argumentsList,
  };
  return withOptionalComments(expression, comments);
}

function parseSubqueryExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'query', 'comments'])) {
    return undefined;
  }
  const query = host.parseSelectQuery(obj.query, depth + 1);
  const comments = parseExpressionComments(obj, depth);
  if (query === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'subquery', query }, comments);
}

function parseParenExpression(
  obj: Record<string, unknown>,
  depth: number,
  host: ExpressionMessageParseHost
): QueryExpression | undefined {
  if (!hasOnlyKeys(obj, ['kind', 'expression', 'comments'])) {
    return undefined;
  }
  const expression = parseExpressionMessage(obj.expression, depth + 1, host);
  const comments = parseExpressionComments(obj, depth);
  if (expression === undefined || comments === null) {
    return undefined;
  }
  return withOptionalComments({ kind: 'paren', expression }, comments);
}
