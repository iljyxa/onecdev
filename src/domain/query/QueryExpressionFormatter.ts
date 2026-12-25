/**
 * Каноническое форматирование AST выражений обратно в текст запроса.
 * Сохраняет комментарии и литералы в исходном написании.
 */
import type {
  QueryBinaryExpression,
  QueryBinaryOperator,
  QueryCaseExpression,
  QueryComment,
  QueryExpression,
  QueryExpressionList,
  QueryFieldAccessExpression,
  QueryForUpdate,
  QueryJoinKind,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectNestedField,
  QuerySelectQuery,
  QuerySource,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
  QueryTotalsPeriods,
  QueryTypeReference,
  QueryUnaryExpression,
} from './QueryModel';

export interface QueryExpressionFormatterOptions {
  /** Позволяет генератору документа подставить своё форматирование подзапроса. */
  readonly formatSubquery?: (query: QuerySelectQuery) => string;
  /** Отступ продолжения строк после строчных комментариев внутри выражения. */
  readonly indent?: string;
}

const BINARY_OPERATOR_TEXT: Readonly<Record<QueryBinaryOperator, string>> = {
  '+': '+',
  '-': '-',
  '*': '*',
  '/': '/',
  '%': '%',
  '=': '=',
  '<>': '<>',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
  AND: 'И',
  OR: 'ИЛИ',
};

const JOIN_TITLES: Readonly<Record<Exclude<QueryJoinKind, 'cross'>, string>> = {
  inner: 'ВНУТРЕННЕЕ СОЕДИНЕНИЕ',
  left: 'ЛЕВОЕ СОЕДИНЕНИЕ',
  right: 'ПРАВОЕ СОЕДИНЕНИЕ',
  full: 'ПОЛНОЕ СОЕДИНЕНИЕ',
};

// Приоритеты повторяют грамматику QueryExpressionParser: чем выше число,
// тем крепче связывает конструкция. Скобки добавляются только там, где без
// них изменилась бы структура AST при повторном разборе.
const PRECEDENCE_OR = 1;
const PRECEDENCE_AND = 2;
const PRECEDENCE_NOT = 3;
const PRECEDENCE_COMPARISON = 4;
const PRECEDENCE_ADDITIVE = 5;
const PRECEDENCE_MULTIPLICATIVE = 6;
const PRECEDENCE_UNARY = 7;
const PRECEDENCE_PRIMARY = 8;

const NON_ASSOCIATIVE_OPERATORS: ReadonlySet<QueryBinaryOperator> = new Set([
  '=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
]);

function binaryPrecedence(operator: QueryBinaryOperator): number {
  switch (operator) {
    case 'OR':
      return PRECEDENCE_OR;
    case 'AND':
      return PRECEDENCE_AND;
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return PRECEDENCE_COMPARISON;
    case '+':
    case '-':
      return PRECEDENCE_ADDITIVE;
    case '*':
    case '/':
    case '%':
      return PRECEDENCE_MULTIPLICATIVE;
  }
}

function expressionPrecedence(expression: QueryExpression): number {
  switch (expression.kind) {
    case 'binary':
      return binaryPrecedence(expression.operator);
    case 'unary':
      return expression.operator === 'NOT' ? PRECEDENCE_NOT : PRECEDENCE_UNARY;
    case 'between':
    case 'in':
    case 'like':
    case 'isNull':
    case 'refs':
      return PRECEDENCE_COMPARISON;
    default:
      return PRECEDENCE_PRIMARY;
  }
}

function wrapInParentheses(expression: QueryExpression, options: QueryExpressionFormatterOptions | undefined): string {
  return `(${formatExpression(expression, options)})`;
}

/**
 * Операнд предиката (`ЕСТЬ NULL`, `МЕЖДУ`, `В`, `ПОДОБНО`, `ССЫЛКА`)
 * разбирается парсером на уровне аддитивных выражений: унарный `НЕ` и
 * сравнения ниже этого приоритета требуют скобок, иначе структура AST
 * изменится при повторном разборе.
 */
function formatPredicateOperand(
  expression: QueryExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  return expressionPrecedence(expression) < PRECEDENCE_ADDITIVE
    ? wrapInParentheses(expression, options)
    : formatExpression(expression, options);
}

function formatBinaryRightOperand(
  expression: QueryExpression,
  parentPrecedence: number,
  options: QueryExpressionFormatterOptions | undefined
): string {
  return expressionPrecedence(expression) <= parentPrecedence
    ? wrapInParentheses(expression, options)
    : formatExpression(expression, options);
}

function formatComments(
  comments: readonly QueryComment[] | undefined,
  options: QueryExpressionFormatterOptions | undefined
): string {
  if (comments === undefined) {
    return '';
  }
  const indent = options?.indent ?? '';
  let text = '';
  for (const comment of comments) {
    text += `${comment.raw}\n${indent}`;
  }
  return text;
}

export function formatQueryExpression(
  expression: QueryExpression,
  options?: QueryExpressionFormatterOptions
): string {
  return formatExpression(expression, options);
}

function formatExpression(
  expression: QueryExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  switch (expression.kind) {
    case 'fieldAccess':
      return formatFieldAccessChain(expression, options);
    case 'binary':
      return formatBinaryChain(expression, options);
    case 'unary':
      return formatUnaryChain(expression, options);
    default:
      return formatComments(expression.comments, options) + formatSimpleExpression(expression, options);
  }
}

/**
 * Плоская левая цепочка бинарных операторов строится парсером и может
 * прийти из DTO циклами: форматируем её явным стеком, сохраняя приоритеты,
 * скобки и комментарии на узлах/операндах.
 */
function formatBinaryChain(
  expression: QueryBinaryExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const frames: QueryBinaryExpression[] = [];
  let current: QueryExpression = expression;
  while (current.kind === 'binary') {
    frames.push(current);
    current = current.left;
  }
  let text = formatExpression(current, options);
  let childPrecedence = expressionPrecedence(current);
  for (let index = frames.length - 1; index >= 0; index--) {
    const node = frames[index];
    const precedence = binaryPrecedence(node.operator);
    const nonAssociative = NON_ASSOCIATIVE_OPERATORS.has(node.operator);
    const leftNeedsParens =
      childPrecedence < precedence || (nonAssociative && childPrecedence === precedence);
    const leftText = leftNeedsParens ? `(${text})` : text;
    const rightText = formatBinaryRightOperand(node.right, precedence, options);
    text =
      formatComments(node.comments, options) +
      `${leftText} ${BINARY_OPERATOR_TEXT[node.operator]} ${rightText}`;
    childPrecedence = precedence;
  }
  return text;
}

function formatUnaryChain(
  expression: QueryUnaryExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const frames: QueryUnaryExpression[] = [];
  let current: QueryExpression = expression;
  while (current.kind === 'unary') {
    frames.push(current);
    current = current.operand;
  }
  let text = formatExpression(current, options);
  let childPrecedence = expressionPrecedence(current);
  for (let index = frames.length - 1; index >= 0; index--) {
    const node = frames[index];
    const precedence = node.operator === 'NOT' ? PRECEDENCE_NOT : PRECEDENCE_UNARY;
    const operator = node.operator === 'NOT' ? 'НЕ' : node.operator;
    const operandText = childPrecedence < precedence ? `(${text})` : text;
    text = formatComments(node.comments, options) + `${operator} ${operandText}`;
    childPrecedence = precedence;
  }
  return text;
}

function formatFieldAccessChain(
  expression: QueryFieldAccessExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const frames: QueryFieldAccessExpression[] = [];
  let current: QueryExpression = expression;
  while (current.kind === 'fieldAccess') {
    frames.push(current);
    current = current.value;
  }
  let text = formatExpression(current, options);
  if (expressionPrecedence(current) < PRECEDENCE_PRIMARY) {
    text = `(${text})`;
  }
  // Комментарии доступа к полю печатаются после точки, перед именем поля.
  for (let index = frames.length - 1; index >= 0; index--) {
    const node = frames[index];
    text = `${text}.${formatComments(node.comments, options)}${node.field}`;
  }
  return text;
}

function formatSimpleExpression(
  expression: Exclude<QueryExpression, QueryUnaryExpression | QueryBinaryExpression | QueryFieldAccessExpression>,
  options: QueryExpressionFormatterOptions | undefined
): string {
  switch (expression.kind) {
    case 'literal':
      return expression.raw;
    case 'parameter':
      return `&${expression.name}`;
    case 'name':
      return expression.parts.join('.');
    case 'between':
      return `${formatPredicateOperand(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}МЕЖДУ ${formatPredicateOperand(expression.low, options)} И ${formatPredicateOperand(expression.high, options)}`;
    case 'in': {
      const negated = expression.negated ? 'НЕ ' : '';
      const keyword = expression.hierarchy ? 'В ИЕРАРХИИ' : 'В';
      const left = 'values' in expression
        ? `(${expression.values.map((item) => formatExpression(item, options)).join(', ')})`
        : formatPredicateOperand(expression.value, options);
      return `${left} ${negated}${keyword} ${formatInTarget(expression.target, options)}`;
    }
    case 'like': {
      const escape =
        expression.escape === undefined
          ? ''
          : ` СПЕЦСИМВОЛ ${formatPredicateOperand(expression.escape, options)}`;
      return `${formatPredicateOperand(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}ПОДОБНО ${formatPredicateOperand(expression.pattern, options)}${escape}`;
    }
    case 'isNull':
      return `${formatPredicateOperand(expression.value, options)} ${expression.negated ? 'ЕСТЬ НЕ NULL' : 'ЕСТЬ NULL'}`;
    case 'refs':
      return `${formatPredicateOperand(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}ССЫЛКА ${formatTypeReference(expression.type, options)}`;
    case 'cast':
      return `ВЫРАЗИТЬ(${formatExpression(expression.value, options)} КАК ${formatTypeReference(expression.type, options)})`;
    case 'case':
      return formatCaseExpression(expression, options);
    case 'call': {
      const prefix = expression.distinct ? 'РАЗЛИЧНЫЕ ' : '';
      const args = expression.star
        ? '*'
        : expression.arguments.map((argument) => formatExpression(argument, options)).join(', ');
      return `${expression.name}(${prefix}${args})`;
    }
    case 'subquery':
      return `(${formatSubqueryText(expression.query, options)})`;
    case 'paren':
      return `(${formatExpression(expression.expression, options)})`;
  }
}

function formatInTarget(
  target: QueryExpressionList | QuerySelectQuery,
  options: QueryExpressionFormatterOptions | undefined
): string {
  if ('items' in target) {
    const items = target.items.map((item) => formatExpression(item, options)).join(', ');
    return `(${items})`;
  }
  return `(${formatSubqueryText(target, options)})`;
}

function formatSubqueryText(
  query: QuerySelectQuery,
  options: QueryExpressionFormatterOptions | undefined
): string {
  if (options?.formatSubquery !== undefined) {
    return options.formatSubquery(query);
  }
  return formatQuerySelectQuery(query, options);
}

function formatTypeReference(
  type: QueryTypeReference,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const parameters = type.parameters !== undefined ? `(${type.parameters.join(', ')})` : '';
  return `${formatComments(type.comments, options)}${type.parts.join('.')}${parameters}`;
}

function formatCaseExpression(
  expression: QueryCaseExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  let text = 'ВЫБОР';
  if (expression.operand !== undefined) {
    text += ` ${formatExpression(expression.operand, options)}`;
  }
  for (const branch of expression.branches) {
    text += ` ${formatComments(branch.comments, options)}КОГДА ${formatExpression(branch.when, options)} ТОГДА ${formatExpression(branch.then, options)}`;
  }
  if (expression.otherwise !== undefined) {
    text += ` ИНАЧЕ ${formatExpression(expression.otherwise, options)}`;
  }
  return `${text} КОНЕЦ`;
}

function formatQuerySelectQuery(
  query: QuerySelectQuery,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const parts: string[] = [formatSelectBranch(query.head, options)];
  for (const union of query.unions) {
    const all = union.all ? ' ВСЕ' : '';
    parts.push(
      `${formatComments(union.comments, options)}ОБЪЕДИНИТЬ${all} ${formatSelectBranch(union.branch, options)}`
    );
  }
  if (query.orderBy.length > 0) {
    const items = query.orderBy.map((item) => formatOrderItem(item, options)).join(', ');
    parts.push(`УПОРЯДОЧИТЬ ПО ${items}`);
  }
  if (query.autoOrder) {
    parts.push('АВТОУПОРЯДОЧИВАНИЕ');
  }
  if (query.totals !== undefined) {
    parts.push(formatTotals(query.totals, options));
  }
  if (query.forUpdate !== undefined) {
    parts.push(formatForUpdate(query.forUpdate, options));
  }
  return parts.join(' ');
}

function formatForUpdate(
  forUpdate: QueryForUpdate,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const tables = forUpdate.tables
    .map((table) => `${formatComments(table.comments, options)}${table.name}`)
    .join(', ');
  return `${formatComments(forUpdate.comments, options)}ДЛЯ ИЗМЕНЕНИЯ${tables === '' ? '' : ` ${tables}`}`;
}

function formatSelectBranch(
  branch: QuerySelectBranch,
  options: QueryExpressionFormatterOptions | undefined
): string {
  let text = `${formatComments(branch.comments, options)}ВЫБРАТЬ${branch.allowed === true ? ' РАЗРЕШЕННЫЕ' : ''}${branch.distinct ? ' РАЗЛИЧНЫЕ' : ''}`;
  if (branch.top !== undefined) {
    text += ` ПЕРВЫЕ ${formatComments(branch.top.comments, options)}${branch.top.count}`;
  }
  text += ` ${branch.select.map((item) => formatSelectItem(item, options)).join(', ')}`;
  if (branch.from !== null) {
    text += ` ИЗ ${formatSource(branch.from.source, options)}`;
    for (const join of branch.from.joins) {
      if (join.kind === 'cross') {
        text += `, ${formatComments(join.comments, options)}${formatSource(join.source, options)}`;
        continue;
      }
      text += ` ${formatComments(join.comments, options)}${JOIN_TITLES[join.kind]} ${formatSource(join.source, options)} ПО ${formatExpression(join.condition, options)}`;
    }
  }
  if (branch.where !== undefined) {
    text += ` ГДЕ ${formatExpression(branch.where, options)}`;
  }
  if (branch.groupBy.length > 0) {
    const groupBy = branch.groupBy.map((item) => formatExpression(item, options)).join(', ');
    text += ` СГРУППИРОВАТЬ ПО ${groupBy}`;
  }
  if (branch.having !== undefined) {
    text += ` ИМЕЮЩИЕ ${formatExpression(branch.having, options)}`;
  }
  return text;
}

function formatSelectItem(
  item: QuerySelectItem,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const expression =
    item.nestedFields === undefined
      ? formatExpression(item.expression, options)
      : formatNestedSelectItem(item, item.nestedFields, options);
  const alias = item.alias !== undefined ? ` КАК ${item.alias}` : '';
  return `${formatComments(item.comments, options)}${expression}${alias}`;
}

function formatNestedSelectItem(
  item: QuerySelectItem,
  nestedFields: readonly QuerySelectNestedField[],
  options: QueryExpressionFormatterOptions | undefined
): string {
  const fields = nestedFields
    .map((field) => {
      const fieldAlias = field.alias !== undefined ? ` КАК ${field.alias}` : '';
      return `${formatComments(field.comments, options)}${field.name}${fieldAlias}`;
    })
    .join(', ');
  return `${formatExpression(item.expression, options)}.(${fields})`;
}

function formatOrderItem(
  item: QueryOrderItem,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const direction = item.direction === undefined ? '' : item.direction === 'asc' ? ' ВОЗР' : ' УБЫВ';
  return `${formatComments(item.comments, options)}${formatExpression(item.expression, options)}${direction}`;
}

function formatSource(
  source: QuerySource,
  options: QueryExpressionFormatterOptions | undefined
): string {
  if (source.kind === 'table') {
    const parameters =
      source.parameters !== undefined
        ? `(${source.parameters
            .map((item) => (item === null ? '' : formatExpression(item, options)))
            .join(', ')})`
        : '';
    const alias = source.alias !== undefined ? ` КАК ${source.alias}` : '';
    return `${formatComments(source.comments, options)}${source.table}${parameters}${alias}`;
  }
  return `${formatComments(source.comments, options)}(${formatQuerySelectQuery(source.query, options)}) КАК ${source.alias}`;
}

function formatTotals(
  totals: QueryTotals,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const aggregates = totals.aggregates
    .map((item) => formatTotalItem(item, options))
    .join(', ');
  const groups = totals.groupBy.map((group) => formatTotalsGroup(group, options)).join(', ');
  const header = aggregates === '' ? 'ИТОГИ' : `ИТОГИ ${aggregates}`;
  return `${formatComments(totals.comments, options)}${header} ПО ${groups}`;
}

function formatTotalItem(
  item: QueryTotalItem,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const alias = item.alias !== undefined ? ` КАК ${item.alias}` : '';
  return `${formatComments(item.comments, options)}${formatExpression(item.expression, options)}${alias}`;
}

function formatTotalsGroup(
  group: QueryTotalsGroup,
  options: QueryExpressionFormatterOptions | undefined
): string {
  if (group.kind === 'overall') {
    return `${formatComments(group.comments, options)}ОБЩИЕ`;
  }
  const hierarchy =
    group.hierarchy === 'onlyHierarchy'
      ? ' ТОЛЬКО ИЕРАРХИЯ'
      : group.hierarchy === 'hierarchy'
        ? ' ИЕРАРХИЯ'
        : '';
  const periods =
    group.periods === undefined
      ? ''
      : ` ${formatComments(group.periods.comments, options)}${formatPeriodsGroup(group.periods, options)}`;
  return `${formatComments(group.comments, options)}${formatExpression(group.expression, options)}${hierarchy}${periods}`;
}

function formatPeriodsGroup(
  periods: QueryTotalsPeriods,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const args = [
    formatExpression(periods.periodicity, options),
    periods.start === undefined ? '' : formatExpression(periods.start, options),
    periods.end === undefined ? '' : formatExpression(periods.end, options),
  ];
  return `ПЕРИОДАМИ(${args.join(', ')})`;
}
