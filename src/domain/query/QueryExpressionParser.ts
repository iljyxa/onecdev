/**
 * Разбор выражений языка запросов 1С в AST с сохранением комментариев.
 * Чистый домен: работает по токенам QueryTokenizer, без vscode/fs/path.
 */
import type {
  QueryBinaryOperator,
  QueryCaseBranch,
  QueryCaseExpression,
  QueryComment,
  QueryExpression,
  QueryExpressionList,
  QuerySelectQuery,
  QueryTypeReference,
} from './QueryModel';
import {
  addComments,
  appendTrailingComments,
  mapComments,
  prependComments,
  prependQueryHeadComments,
} from './QueryExpressionComments';
import {
  canonicalAggregateName,
  canonicalFunctionName,
  canonicalQueryKeyword,
  isContextualQueryKeyword,
} from './QueryKeywords';
import {
  parseFieldAccessChainAt,
  parseTypeReferenceAt,
} from './QueryExpressionParserSupport';
import { MAX_QUERY_DEPTH, MAX_QUERY_FLAT_CHAIN } from './QuerySelectParserShared';
import type { QueryToken } from './QueryTokenizer';

export type QueryExpressionParseResult =
  | { readonly ok: true; readonly expression: QueryExpression }
  | { readonly ok: false; readonly reason: string; readonly kind?: 'unsupported' };

export type ParsedRange<T> =
  | { readonly ok: true; readonly value: T; readonly next: number }
  | { readonly ok: false; readonly reason: string; readonly kind?: 'unsupported' };

export interface QueryExpressionParserHost {
  parseSubquery(tokens: readonly QueryToken[], openParenIndex: number): ParsedRange<QuerySelectQuery>;
}

export { formatQueryExpression, type QueryExpressionFormatterOptions } from './QueryExpressionFormatter';

interface ParseFailure {
  readonly ok: false;
  readonly reason: string;
  readonly kind?: 'unsupported';
}
type Parsed<T> = { readonly ok: true; readonly value: T } | ParseFailure;

const ADDITIVE_OPERATORS: ReadonlyMap<string, QueryBinaryOperator> = new Map([['+', '+'], ['-', '-']]);
const MULTIPLICATIVE_OPERATORS: ReadonlyMap<string, QueryBinaryOperator> = new Map([['*', '*'], ['/', '/'], ['%', '%']]);
const COMPARISON_OPERATORS: ReadonlyMap<string, QueryBinaryOperator> = new Map([
  ['=', '='], ['<>', '<>'], ['!=', '<>'], ['<', '<'], ['<=', '<='], ['>', '>'], ['>=', '>='],
]);

function failure(reason: string, kind?: 'unsupported'): ParseFailure {
  return kind === undefined ? { ok: false, reason } : { ok: false, reason, kind };
}

function makeInExpression(
  value: QueryExpression,
  target: QueryExpressionList | QuerySelectQuery,
  hierarchy: boolean,
  negated: boolean
): QueryExpression {
  return { kind: 'in', value, target, hierarchy, negated };
}

function makeInValuesExpression(
  values: readonly QueryExpression[],
  target: QueryExpressionList | QuerySelectQuery,
  hierarchy: boolean,
  negated: boolean
): QueryExpression {
  return { kind: 'in', values, target, hierarchy, negated };
}

function ok<T>(value: T): Parsed<T> {
  return { ok: true, value };
}

export function parseExpressionRange(
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  host?: QueryExpressionParserHost
): QueryExpressionParseResult {
  if (start < 0 || end > tokens.length || start > end) {
    return failure('Некорректный диапазон выражения.');
  }
  if (start === end) {
    return failure('Пустое выражение.');
  }
  return new ExpressionParser(tokens, start, end, host).parse();
}

class ExpressionParser {
  private index: number;
  private nesting = 0;

  constructor(
    private readonly tokens: readonly QueryToken[],
    start: number,
    private readonly end: number,
    private readonly host: QueryExpressionParserHost | undefined
  ) {
    this.index = start;
  }

  private parseNestedOr(): Parsed<QueryExpression> {
    if (this.nesting >= MAX_QUERY_DEPTH) {
      return failure(
        `Превышен лимит вложенности выражения (${String(MAX_QUERY_DEPTH)}).`,
        'unsupported'
      );
    }
    this.nesting++;
    const parsed = this.parseOr();
    this.nesting--;
    return parsed;
  }

  parse(): QueryExpressionParseResult {
    const parsed = this.parseOr();
    if (!parsed.ok) {
      return parsed;
    }
    if (this.index < this.end) {
      return failure(`ожидается оператор перед «${this.tokens[this.index].raw}»`);
    }
    return { ok: true, expression: parsed.value };
  }

  private peek(): QueryToken | undefined {
    return this.index < this.end ? this.tokens[this.index] : undefined;
  }

  private peekAt(offset: number): QueryToken | undefined {
    const position = this.index + offset;
    return position < this.end ? this.tokens[position] : undefined;
  }

  private keywordAt(index: number): string | undefined {
    if (index >= this.end) {
      return undefined;
    }
    const token = this.tokens[index];
    if (token.kind !== 'word') {
      return undefined;
    }
    return canonicalQueryKeyword(token.raw);
  }

  private takeKeyword(keyword: string): QueryComment[] | undefined {
    const token = this.peek();
    if (token?.kind !== 'word' || canonicalQueryKeyword(token.raw) !== keyword) {
      return undefined;
    }
    this.index++;
    return mapComments(token.leadingComments);
  }

  private consumeKeyword(keyword: string): QueryComment[] {
    void keyword;
    const token = this.tokens[this.index];
    this.index++;
    return mapComments(token.leadingComments);
  }

  private parseOr(): Parsed<QueryExpression> {
    const leftResult = this.parseAnd();
    if (!leftResult.ok) {
      return leftResult;
    }
    let expression = leftResult.value;
    let chainLength = 0;
    while (this.keywordAt(this.index) === 'ИЛИ') {
      if (chainLength >= MAX_QUERY_FLAT_CHAIN) {
        return this.flatChainFailure();
      }
      chainLength++;
      const comments = this.consumeKeyword('ИЛИ');
      const right = this.parseAnd();
      if (!right.ok) {
        return right;
      }
      expression = { kind: 'binary', operator: 'OR', left: expression, right: prependComments(right.value, comments) };
    }
    return ok(expression);
  }

  private parseAnd(): Parsed<QueryExpression> {
    const leftResult = this.parseNot();
    if (!leftResult.ok) {
      return leftResult;
    }
    let expression = leftResult.value;
    let chainLength = 0;
    while (this.keywordAt(this.index) === 'И') {
      if (chainLength >= MAX_QUERY_FLAT_CHAIN) {
        return this.flatChainFailure();
      }
      chainLength++;
      const comments = this.consumeKeyword('И');
      const right = this.parseNot();
      if (!right.ok) {
        return right;
      }
      expression = { kind: 'binary', operator: 'AND', left: expression, right: prependComments(right.value, comments) };
    }
    return ok(expression);
  }

  private flatChainFailure(): ParseFailure {
    return failure(
      `Превышен лимит длины цепочки бинарных операторов (${String(MAX_QUERY_FLAT_CHAIN)}).`,
      'unsupported'
    );
  }

  private parseNot(): Parsed<QueryExpression> {
    // Итеративный разбор вместо рекурсии: длинная цепочка НЕ без скобок не
    // должна приводить к переполнению стека, а лимит даёт понятный отказ.
    const commentGroups: QueryComment[][] = [];
    for (;;) {
      const comments = this.takeKeyword('НЕ');
      if (comments === undefined) {
        break;
      }
      if (commentGroups.length >= MAX_QUERY_DEPTH) {
        return failure(`Превышен лимит вложенности цепочки НЕ (${String(MAX_QUERY_DEPTH)}).`);
      }
      commentGroups.push(comments);
    }
    const operand = this.parseComparison();
    if (!operand.ok) {
      return operand;
    }
    let expression = operand.value;
    for (let index = commentGroups.length - 1; index >= 0; index--) {
      expression = addComments<QueryExpression>(
        { kind: 'unary', operator: 'NOT', operand: expression },
        commentGroups[index]
      );
    }
    return ok(expression);
  }

  private parseComparison(): Parsed<QueryExpression> {
    // Групповое вхождение начинается со списка в скобках; обычное выражение
    // в скобках сюда не попадает, чтобы сохранить AST `(А) В (...)`.
    if (this.isLeftInListAhead()) {
      const valuesResult = this.parseLeftInValues();
      if (!valuesResult.ok) {
        return valuesResult;
      }
      const negatedComments = this.takeKeyword('НЕ');
      const negated = negatedComments !== undefined;
      if (this.keywordAt(this.index) !== 'В') {
        return failure('после списка выражений ожидается В');
      }
      return this.parseInValues(valuesResult.value, negated, negatedComments ?? []);
    }
    const valueResult = this.parseAdditive();
    if (!valueResult.ok) {
      return valueResult;
    }
    const value = valueResult.value;
    const token = this.peek();
    if (token?.kind === 'symbol') {
      const operator = COMPARISON_OPERATORS.get(token.raw);
      if (operator !== undefined) {
        const comments = mapComments(token.leadingComments);
        this.index++;
        const right = this.parseAdditive();
        if (!right.ok) {
          return right;
        }
        return ok<QueryExpression>({ kind: 'binary', operator, left: value, right: prependComments(right.value, comments) });
      }
    }
    const negatedComments = this.takeKeyword('НЕ');
    const negated = negatedComments !== undefined;
    const keyword = this.keywordAt(this.index);
    if (keyword === 'В') {
      return this.parseIn(value, negated, negatedComments ?? []);
    }
    if (keyword === 'МЕЖДУ') {
      return this.parseBetween(value, negated, negatedComments ?? []);
    }
    if (keyword === 'ПОДОБНО') {
      return this.parseLike(value, negated, negatedComments ?? []);
    }
    if (keyword === 'ССЫЛКА') {
      return this.parseRefs(value, negated, negatedComments ?? []);
    }
    if (negated) {
      return failure('после НЕ ожидается В, МЕЖДУ, ПОДОБНО или ССЫЛКА');
    }
    if (keyword === 'ЕСТЬ') {
      return this.parseIsNull(value);
    }
    return ok(value);
  }

  private isLeftInListAhead(): boolean {
    const open = this.peek();
    if (open?.raw !== '(') {
      return false;
    }
    const afterOpen = this.peekAt(1);
    if (afterOpen?.kind === 'word' && canonicalQueryKeyword(afterOpen.raw) === 'ВЫБРАТЬ') {
      return false;
    }
    if (afterOpen?.raw === ')') {
      return true;
    }
    let depth = 0;
    let hasComma = false;
    for (let position = this.index; position < this.end; position++) {
      const token = this.tokens[position];
      if (token.raw === '(') {
        depth++;
        continue;
      }
      if (token.raw === ')') {
        depth--;
        if (depth !== 0) {
          continue;
        }
        return hasComma;
      }
      if (depth === 1 && token.raw === ',') {
        hasComma = true;
      }
    }
    return false;
  }

  private parseLeftInValues(): Parsed<QueryExpression[]> {
    const openToken = this.tokens[this.index];
    const openComments = mapComments(openToken.leadingComments);
    this.index++;
    const firstToken = this.tokens[this.index];
    if (firstToken.raw === ')' || firstToken.raw === ',') {
      return failure('пустой список выражений слева от В');
    }
    const first = this.parseNestedOr();
    if (!first.ok) {
      return first;
    }
    const items: QueryExpression[] = [prependComments(first.value, openComments)];
    for (;;) {
      const commaToken = this.peek();
      if (commaToken?.raw !== ',') {
        break;
      }
      const commaComments = mapComments(commaToken.leadingComments);
      this.index++;
      const nextToken = this.tokens[this.index];
      if (nextToken.raw === ')' || nextToken.raw === ',') {
        return failure('ожидается выражение после запятой слева от В');
      }
      const next = this.parseNestedOr();
      if (!next.ok) {
        return next;
      }
      items.push(prependComments(next.value, commaComments));
    }
    const closeToken = this.tokens[this.index];
    if (closeToken.raw !== ')') {
      return failure('не закрыт список выражений слева от В');
    }
    const closeComments = mapComments(closeToken.leadingComments);
    this.index++;
    if (closeComments.length > 0) {
      items[items.length - 1] = appendTrailingComments(items[items.length - 1], closeComments);
    }
    return ok(items);
  }

  private parseIn(value: QueryExpression, negated: boolean, prefixComments: readonly QueryComment[]): Parsed<QueryExpression> {
    return this.parseInCore(
      prefixComments,
      (target, hierarchy) => makeInExpression(value, target, hierarchy, negated)
    );
  }

  private parseInValues(
    values: readonly QueryExpression[],
    negated: boolean,
    prefixComments: readonly QueryComment[]
  ): Parsed<QueryExpression> {
    return this.parseInCore(
      prefixComments,
      (target, hierarchy) => makeInValuesExpression(values, target, hierarchy, negated)
    );
  }

  private parseInCore(
    prefixComments: readonly QueryComment[],
    build: (
      target: QueryExpressionList | QuerySelectQuery,
      hierarchy: boolean
    ) => QueryExpression
  ): Parsed<QueryExpression> {
    const inComments = this.consumeKeyword('В');
    let keywordComments = [...prefixComments, ...inComments];
    let hierarchy = false;
    if (this.keywordAt(this.index) === 'ИЕРАРХИЯ') {
      keywordComments = [...keywordComments, ...this.consumeKeyword('ИЕРАРХИЯ')];
      hierarchy = true;
    }
    const openToken = this.peek();
    if (openToken?.raw !== '(') {
      return failure('после В ожидается (');
    }
    const target = this.parseInTarget(keywordComments);
    if (!target.ok) {
      return target;
    }
    return ok(build(target.value, hierarchy));
  }

  private parseInTarget(keywordComments: readonly QueryComment[]): Parsed<QueryExpressionList | QuerySelectQuery> {
    const openIndex = this.index;
    const openToken = this.tokens[openIndex];
    const openComments = mapComments(openToken.leadingComments);
    this.index++;
    const comments = [...keywordComments, ...openComments];
    if (this.keywordAt(this.index) === 'ВЫБРАТЬ') {
      if (this.host === undefined) {
        return failure('Для разбора подзапроса нужен хост.');
      }
      const subquery = this.host.parseSubquery(this.tokens, openIndex);
      if (!subquery.ok) {
        return failure(subquery.reason, subquery.kind);
      }
      if (subquery.next <= openIndex + 1 || subquery.next > this.end) {
        return failure('Некорректный диапазон подзапроса.');
      }
      this.index = subquery.next;
      return ok<QueryExpressionList | QuerySelectQuery>(prependQueryHeadComments(subquery.value, comments));
    }
    const closeCandidate = this.peek();
    if (closeCandidate?.raw === ')') {
      return failure('пустой список после В');
    }
    const items: QueryExpression[] = [];
    const first = this.parseNestedOr();
    if (!first.ok) {
      return first;
    }
    items.push(prependComments(first.value, comments));
    for (;;) {
      const commaToken = this.peek();
      if (commaToken?.raw !== ',') {
        break;
      }
      const commaComments = mapComments(commaToken.leadingComments);
      this.index++;
      const next = this.parseNestedOr();
      if (!next.ok) {
        return next;
      }
      items.push(prependComments(next.value, commaComments));
    }
    const closeToken = this.peek();
    if (closeToken?.raw !== ')') {
      return failure('не закрыт список после В');
    }
    const closeComments = mapComments(closeToken.leadingComments);
    this.index++;
    if (closeComments.length > 0) {
      items[items.length - 1] = appendTrailingComments(items[items.length - 1], closeComments);
    }
    return ok<QueryExpressionList>({ items });
  }

  private parseBetween(value: QueryExpression, negated: boolean, prefixComments: readonly QueryComment[]): Parsed<QueryExpression> {
    const betweenComments = this.consumeKeyword('МЕЖДУ');
    const low = this.parseAdditive();
    if (!low.ok) {
      return low;
    }
    const lowValue = prependComments(low.value, [...prefixComments, ...betweenComments]);
    if (this.keywordAt(this.index) !== 'И') {
      return failure('после МЕЖДУ ожидается И');
    }
    const andComments = this.consumeKeyword('И');
    const high = this.parseAdditive();
    if (!high.ok) {
      return high;
    }
    return ok<QueryExpression>({ kind: 'between', value, low: lowValue, high: prependComments(high.value, andComments), negated });
  }

  private parseLike(value: QueryExpression, negated: boolean, prefixComments: readonly QueryComment[]): Parsed<QueryExpression> {
    const likeComments = this.consumeKeyword('ПОДОБНО');
    const pattern = this.parseAdditive();
    if (!pattern.ok) {
      return pattern;
    }
    let escape: QueryExpression | undefined;
    if (this.keywordAt(this.index) === 'СПЕЦСИМВОЛ') {
      const escapeComments = this.consumeKeyword('СПЕЦСИМВОЛ');
      const escapeResult = this.parseAdditive();
      if (!escapeResult.ok) {
        return escapeResult;
      }
      escape = prependComments(escapeResult.value, escapeComments);
    }
    const expression: QueryExpression = {
      kind: 'like',
      value,
      pattern: prependComments(pattern.value, [...prefixComments, ...likeComments]),
      ...(escape === undefined ? {} : { escape }),
      negated,
    };
    return ok(expression);
  }

  private parseRefs(value: QueryExpression, negated: boolean, prefixComments: readonly QueryComment[]): Parsed<QueryExpression> {
    const refsComments = this.consumeKeyword('ССЫЛКА');
    const type = this.parseTypeReference([...prefixComments, ...refsComments]);
    if (!type.ok) {
      return type;
    }
    return ok<QueryExpression>({ kind: 'refs', value, type: type.value, negated });
  }

  private parseIsNull(value: QueryExpression): Parsed<QueryExpression> {
    let trailing = this.consumeKeyword('ЕСТЬ');
    const notComments = this.takeKeyword('НЕ');
    let negated = false;
    if (notComments !== undefined) {
      negated = true;
      trailing = [...trailing, ...notComments];
    }
    if (this.keywordAt(this.index) !== 'NULL') {
      return failure('после ЕСТЬ ожидается NULL');
    }
    trailing = [...trailing, ...this.consumeKeyword('NULL')];
    return ok<QueryExpression>({ kind: 'isNull', value: appendTrailingComments(value, trailing), negated });
  }

  private parseAdditive(): Parsed<QueryExpression> {
    const leftResult = this.parseMultiplicative();
    if (!leftResult.ok) {
      return leftResult;
    }
    let expression = leftResult.value;
    let chainLength = 0;
    for (;;) {
      const token = this.peek();
      if (token?.kind !== 'symbol') {
        break;
      }
      const operator = ADDITIVE_OPERATORS.get(token.raw);
      if (operator === undefined) {
        break;
      }
      if (chainLength >= MAX_QUERY_FLAT_CHAIN) {
        return this.flatChainFailure();
      }
      chainLength++;
      const comments = mapComments(token.leadingComments);
      this.index++;
      const right = this.parseMultiplicative();
      if (!right.ok) {
        return right;
      }
      expression = { kind: 'binary', operator, left: expression, right: prependComments(right.value, comments) };
    }
    return ok(expression);
  }

  private parseMultiplicative(): Parsed<QueryExpression> {
    const leftResult = this.parseUnary();
    if (!leftResult.ok) {
      return leftResult;
    }
    let expression = leftResult.value;
    let chainLength = 0;
    for (;;) {
      const token = this.peek();
      if (token?.kind !== 'symbol') {
        break;
      }
      const operator = MULTIPLICATIVE_OPERATORS.get(token.raw);
      if (operator === undefined) {
        break;
      }
      if (chainLength >= MAX_QUERY_FLAT_CHAIN) {
        return this.flatChainFailure();
      }
      chainLength++;
      const comments = mapComments(token.leadingComments);
      this.index++;
      const right = this.parseUnary();
      if (!right.ok) {
        return right;
      }
      expression = { kind: 'binary', operator, left: expression, right: prependComments(right.value, comments) };
    }
    return ok(expression);
  }

  private parseUnary(): Parsed<QueryExpression> {
    // Итеративный разбор цепочки унарных +/-: длинная цепочка не должна
    // переполнять стек, а лимит даёт понятный отказ.
    const operators: { readonly operator: '+' | '-'; readonly comments: readonly QueryComment[] }[] = [];
    for (;;) {
      const token = this.peek();
      if (token?.kind !== 'symbol' || (token.raw !== '+' && token.raw !== '-')) {
        break;
      }
      if (operators.length >= MAX_QUERY_DEPTH) {
        return failure(
          `Превышен лимит вложенности унарных операторов (${String(MAX_QUERY_DEPTH)}).`,
          'unsupported'
        );
      }
      const comments = mapComments(token.leadingComments);
      const operator: '+' | '-' = token.raw === '+' ? '+' : '-';
      this.index++;
      operators.push({ operator, comments });
    }
    const operand = this.parsePrimary();
    if (!operand.ok) {
      return operand;
    }
    let expression = operand.value;
    for (let index = operators.length - 1; index >= 0; index--) {
      const item = operators[index];
      expression = addComments<QueryExpression>(
        { kind: 'unary', operator: item.operator, operand: expression },
        item.comments
      );
    }
    return ok(expression);
  }

  private parsePrimary(): Parsed<QueryExpression> {
    const token = this.peek();
    if (token === undefined) {
      return failure('ожидается операнд');
    }
    if (token.kind === 'number' || token.kind === 'string' || token.kind === 'parameter') {
      if (token.kind === 'string' && token.closed === false) {
        return failure('Незакрытый строковый литерал.');
      }
      const comments = mapComments(token.leadingComments);
      this.index++;
      if (token.kind === 'number') {
        return ok(addComments<QueryExpression>({ kind: 'literal', literalKind: 'number', raw: token.raw }, comments));
      }
      if (token.kind === 'string') {
        return ok(addComments<QueryExpression>({ kind: 'literal', literalKind: 'string', raw: token.raw }, comments));
      }
      return ok(addComments<QueryExpression>({ kind: 'parameter', name: token.raw.slice(1) }, comments));
    }
    if (token.raw === '(') {
      const primary = this.parseParenOrSubquery(token);
      return primary.ok ? this.parseFieldAccessChain(primary.value) : primary;
    }
    if (token.kind !== 'word') {
      return failure(`неожиданный символ «${token.raw}»`);
    }
    const primary = this.parseWordPrimary(token);
    return primary.ok ? this.parseFieldAccessChain(primary.value) : primary;
  }

  private parseFieldAccessChain(base: QueryExpression): Parsed<QueryExpression> {
    const result = parseFieldAccessChainAt(this.tokens, this.index, this.end, base);
    if (!result.ok) {
      return failure(result.reason);
    }
    this.index = result.next;
    return ok(result.value);
  }

  private isSubqueryAt(openIndex: number): boolean {
    const next = openIndex + 1 < this.end ? this.tokens[openIndex + 1] : undefined;
    if (next?.kind !== 'word') {
      return false;
    }
    return canonicalQueryKeyword(next.raw) === 'ВЫБРАТЬ';
  }

  private parseParenOrSubquery(openToken: QueryToken): Parsed<QueryExpression> {
    const openIndex = this.index;
    if (this.isSubqueryAt(openIndex)) {
      const openComments = mapComments(openToken.leadingComments);
      if (this.host === undefined) {
        return failure('Для разбора подзапроса нужен хост.');
      }
      const subquery = this.host.parseSubquery(this.tokens, openIndex);
      if (!subquery.ok) {
        return failure(subquery.reason, subquery.kind);
      }
      if (subquery.next <= openIndex + 1 || subquery.next > this.end) {
        return failure('Некорректный диапазон подзапроса.');
      }
      this.index = subquery.next;
      return ok(addComments<QueryExpression>({ kind: 'subquery', query: subquery.value }, openComments));
    }
    const comments = mapComments(openToken.leadingComments);
    this.index++;
    const inner = this.parseNestedOr();
    if (!inner.ok) {
      return inner;
    }
    const closeToken = this.peek();
    if (closeToken?.raw !== ')') {
      return failure('не закрыта скобка');
    }
    const closeComments = mapComments(closeToken.leadingComments);
    this.index++;
    const innerValue = closeComments.length > 0 ? appendTrailingComments(inner.value, closeComments) : inner.value;
    return ok(addComments<QueryExpression>({ kind: 'paren', expression: innerValue }, comments));
  }

  private parseWordPrimary(token: QueryToken): Parsed<QueryExpression> {
    const keyword = canonicalQueryKeyword(token.raw);
    if (keyword === 'ВЫБОР') {
      return this.parseCase(token);
    }
    const next = this.peekAt(1);
    if (next?.raw === '.') {
      return this.parseQualifiedName(token);
    }
    if (next?.raw === '(') {
      if (keyword === 'ВЫРАЗИТЬ') {
        return this.parseCast(token);
      }
      return this.parseFunctionCall(token);
    }
    const comments = mapComments(token.leadingComments);
    if (keyword === 'ИСТИНА' || keyword === 'ЛОЖЬ') {
      this.index++;
      return ok(addComments<QueryExpression>({ kind: 'literal', literalKind: 'boolean', raw: token.raw }, comments));
    }
    if (keyword === 'NULL') {
      this.index++;
      return ok(addComments<QueryExpression>({ kind: 'literal', literalKind: 'null', raw: token.raw }, comments));
    }
    if (keyword !== undefined && !isContextualQueryKeyword(token.raw)) {
      return failure(`неожиданное ключевое слово «${token.raw}»`);
    }
    this.index++;
    return ok(addComments<QueryExpression>({ kind: 'name', parts: [token.raw] }, comments));
  }

  private parseQualifiedName(first: QueryToken): Parsed<QueryExpression> {
    let comments = mapComments(first.leadingComments);
    const parts = [first.raw];
    this.index++;
    for (;;) {
      const dot = this.peek();
      if (dot?.raw !== '.') {
        break;
      }
      comments = [...comments, ...mapComments(dot.leadingComments)];
      this.index++;
      const part = this.peek();
      if (part?.kind !== 'word') {
        return failure('ожидается имя поля после точки');
      }
      comments = [...comments, ...mapComments(part.leadingComments)];
      parts.push(part.raw);
      this.index++;
    }
    return ok(addComments<QueryExpression>({ kind: 'name', parts }, comments));
  }

  private parseFunctionCall(nameToken: QueryToken): Parsed<QueryExpression> {
    const nameComments = mapComments(nameToken.leadingComments);
    const aggregateName = canonicalAggregateName(nameToken.raw);
    const aggregate = aggregateName !== undefined;
    const name = aggregateName ?? canonicalFunctionName(nameToken.raw);
    this.index++;
    const openToken = this.tokens[this.index];
    let pendingComments = mapComments(openToken.leadingComments);
    this.index++;
    const firstAfterOpen = this.peek();
    if (firstAfterOpen?.raw === ')') {
      if (aggregate) {
        return failure(`пустой аргумент агрегатной функции ${nameToken.raw}`);
      }
      const closeComments = mapComments(firstAfterOpen.leadingComments);
      this.index++;
      return ok(addComments<QueryExpression>(
        { kind: 'call', name, distinct: false, star: false, arguments: [] },
        [...nameComments, ...pendingComments, ...closeComments]
      ));
    }
    let distinct = false;
    if (aggregate && this.keywordAt(this.index) === 'РАЗЛИЧНЫЕ') {
      distinct = true;
      pendingComments = [...pendingComments, ...this.consumeKeyword('РАЗЛИЧНЫЕ')];
      const starAfterDistinct = this.peek();
      if (starAfterDistinct?.raw === '*') {
        return failure('аргумент * не допускается с РАЗЛИЧНЫЕ');
      }
    }
    if (aggregate && name === 'КОЛИЧЕСТВО') {
      const starToken = this.peek();
      if (starToken?.raw === '*') {
        pendingComments = [...pendingComments, ...mapComments(starToken.leadingComments)];
        this.index++;
        const afterStar = this.peek();
        if (afterStar?.raw !== ')') {
          return failure('после * ожидается )');
        }
        const closeComments = mapComments(afterStar.leadingComments);
        this.index++;
        return ok(addComments<QueryExpression>(
          { kind: 'call', name, distinct: false, star: true, arguments: [] },
          [...nameComments, ...pendingComments, ...closeComments]
        ));
      }
    }
    const firstArg = this.parseNestedOr();
    if (!firstArg.ok) {
      return firstArg;
    }
    const args: QueryExpression[] = [prependComments(firstArg.value, pendingComments)];
    for (;;) {
      const commaToken = this.peek();
      if (commaToken?.raw !== ',') {
        break;
      }
      if (aggregate) {
        return failure(`агрегатная функция ${nameToken.raw} принимает один аргумент`);
      }
      const commaComments = mapComments(commaToken.leadingComments);
      this.index++;
      const nextArg = this.parseNestedOr();
      if (!nextArg.ok) {
        return nextArg;
      }
      args.push(prependComments(nextArg.value, commaComments));
    }
    const closeToken = this.peek();
    if (closeToken?.raw !== ')') {
      return failure(`не закрыта скобка функции ${nameToken.raw}`);
    }
    const closeComments = mapComments(closeToken.leadingComments);
    this.index++;
    if (closeComments.length > 0) {
      const last = args[args.length - 1];
      args[args.length - 1] = appendTrailingComments(last, closeComments);
    }
    return ok(addComments<QueryExpression>({ kind: 'call', name, distinct, star: false, arguments: args }, nameComments));
  }

  private parseCast(castToken: QueryToken): Parsed<QueryExpression> {
    const castComments = mapComments(castToken.leadingComments);
    this.index++;
    const openToken = this.tokens[this.index];
    const openComments = mapComments(openToken.leadingComments);
    this.index++;
    const valueResult = this.parseNestedOr();
    if (!valueResult.ok) {
      return valueResult;
    }
    const value = prependComments(valueResult.value, openComments);
    if (this.keywordAt(this.index) !== 'КАК') {
      return failure('в ВЫРАЗИТЬ ожидается КАК');
    }
    const asComments = this.consumeKeyword('КАК');
    const typeResult = this.parseTypeReference(asComments);
    if (!typeResult.ok) {
      return typeResult;
    }
    const closeToken = this.peek();
    if (closeToken?.raw !== ')') {
      return failure('не закрыта скобка ВЫРАЗИТЬ');
    }
    const closeComments = mapComments(closeToken.leadingComments);
    this.index++;
    const type = closeComments.length > 0
      ? { ...typeResult.value, comments: [...(typeResult.value.comments ?? []), ...closeComments] }
      : typeResult.value;
    return ok(addComments<QueryExpression>({ kind: 'cast', value, type }, castComments));
  }

  private parseTypeReference(leadingComments: readonly QueryComment[]): Parsed<QueryTypeReference> {
    const result = parseTypeReferenceAt(this.tokens, this.index, this.end, leadingComments);
    if (!result.ok) {
      return failure(result.reason);
    }
    this.index = result.next;
    return ok(result.value);
  }

  private parseCase(caseToken: QueryToken): Parsed<QueryExpression> {
    const caseComments = mapComments(caseToken.leadingComments);
    this.index++;
    let operand: QueryExpression | undefined;
    if (this.keywordAt(this.index) !== 'КОГДА') {
      const operandResult = this.parseNestedOr();
      if (!operandResult.ok) {
        return operandResult;
      }
      operand = operandResult.value;
    }
    const branches: QueryCaseBranch[] = [];
    for (;;) {
      if (this.keywordAt(this.index) !== 'КОГДА') {
        break;
      }
      const whenComments = this.consumeKeyword('КОГДА');
      const whenResult = this.parseNestedOr();
      if (!whenResult.ok) {
        return whenResult;
      }
      if (this.keywordAt(this.index) !== 'ТОГДА') {
        return failure('в ВЫБОР ожидается ТОГДА');
      }
      const thenKeywordComments = mapComments(this.tokens[this.index].leadingComments);
      this.index++;
      const thenResult = this.parseNestedOr();
      if (!thenResult.ok) {
        return thenResult;
      }
      branches.push({
        when: whenResult.value,
        then: prependComments(thenResult.value, thenKeywordComments),
        ...(whenComments.length === 0 ? {} : { comments: whenComments }),
      });
    }
    if (branches.length === 0) {
      return failure('в ВЫБОР ожидается КОГДА');
    }
    let otherwise: QueryExpression | undefined;
    if (this.keywordAt(this.index) === 'ИНАЧЕ') {
      const elseComments = this.consumeKeyword('ИНАЧЕ');
      const elseResult = this.parseNestedOr();
      if (!elseResult.ok) {
        return elseResult;
      }
      otherwise = prependComments(elseResult.value, elseComments);
    }
    if (this.keywordAt(this.index) !== 'КОНЕЦ') {
      return failure('в ВЫБОР ожидается КОНЕЦ');
    }
    const endToken = this.tokens[this.index];
    const endComments = mapComments(endToken.leadingComments);
    this.index++;
    if (endComments.length > 0) {
      if (otherwise !== undefined) {
        otherwise = appendTrailingComments(otherwise, endComments);
      } else {
        const last = branches[branches.length - 1];
        branches[branches.length - 1] = {
          ...last,
          then: appendTrailingComments(last.then, endComments),
        };
      }
    }
    const expression: QueryCaseExpression = {
      kind: 'case',
      ...(operand === undefined ? {} : { operand }),
      branches,
      ...(otherwise === undefined ? {} : { otherwise }),
    };
    return ok(addComments<QueryExpression>(expression, caseComments));
  }
}
