/**
 * Каноническое форматирование AST выражений обратно в текст запроса.
 * Сохраняет комментарии и литералы в исходном написании.
 */
import type {
  QueryBinaryOperator,
  QueryCaseExpression,
  QueryComment,
  QueryExpression,
  QueryExpressionList,
  QueryJoinKind,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectQuery,
  QuerySource,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
  QueryTypeReference,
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

function formatBinaryOperand(
  expression: QueryExpression,
  parentPrecedence: number,
  side: 'left' | 'right',
  nonAssociative: boolean,
  options: QueryExpressionFormatterOptions | undefined
): string {
  const precedence = expressionPrecedence(expression);
  const needsParentheses =
    side === 'left'
      ? precedence < parentPrecedence || (nonAssociative && precedence === parentPrecedence)
      : precedence <= parentPrecedence;
  return needsParentheses
    ? wrapInParentheses(expression, options)
    : formatExpression(expression, options);
}

function formatUnaryOperand(
  expression: QueryExpression,
  parentPrecedence: number,
  options: QueryExpressionFormatterOptions | undefined
): string {
  return expressionPrecedence(expression) < parentPrecedence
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
  // Комментарии доступа к полю печатаются после точки, перед именем поля.
  if (expression.kind === 'fieldAccess') {
    return formatExpressionBody(expression, options);
  }
  return formatComments(expression.comments, options) + formatExpressionBody(expression, options);
}

function formatExpressionBody(
  expression: QueryExpression,
  options: QueryExpressionFormatterOptions | undefined
): string {
  switch (expression.kind) {
    case 'literal':
      return expression.raw;
    case 'parameter':
      return `&${expression.name}`;
    case 'name':
      return expression.parts.join('.');
    case 'unary': {
      const operator = expression.operator === 'NOT' ? 'НЕ' : expression.operator;
      const precedence = expression.operator === 'NOT' ? PRECEDENCE_NOT : PRECEDENCE_UNARY;
      return `${operator} ${formatUnaryOperand(expression.operand, precedence, options)}`;
    }
    case 'binary': {
      const precedence = binaryPrecedence(expression.operator);
      const nonAssociative = NON_ASSOCIATIVE_OPERATORS.has(expression.operator);
      const left = formatBinaryOperand(expression.left, precedence, 'left', nonAssociative, options);
      const right = formatBinaryOperand(expression.right, precedence, 'right', nonAssociative, options);
      return `${left} ${BINARY_OPERATOR_TEXT[expression.operator]} ${right}`;
    }
    case 'between':
      return `${formatExpression(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}МЕЖДУ ${formatExpression(expression.low, options)} И ${formatExpression(expression.high, options)}`;
    case 'in': {
      const negated = expression.negated ? 'НЕ ' : '';
      const keyword = expression.hierarchy ? 'В ИЕРАРХИИ' : 'В';
      return `${formatExpression(expression.value, options)} ${negated}${keyword} ${formatInTarget(expression.target, options)}`;
    }
    case 'like': {
      const escape =
        expression.escape === undefined
          ? ''
          : ` СПЕЦСИМВОЛ ${formatExpression(expression.escape, options)}`;
      return `${formatExpression(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}ПОДОБНО ${formatExpression(expression.pattern, options)}${escape}`;
    }
    case 'isNull':
      return `${formatExpression(expression.value, options)} ${expression.negated ? 'ЕСТЬ НЕ NULL' : 'ЕСТЬ NULL'}`;
    case 'refs':
      return `${formatExpression(expression.value, options)} ${expression.negated ? 'НЕ ' : ''}ССЫЛКА ${formatTypeReference(expression.type, options)}`;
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
    case 'fieldAccess': {
      const receiver = formatUnaryOperand(expression.value, PRECEDENCE_PRIMARY, options);
      return `${receiver}.${formatComments(expression.comments, options)}${expression.field}`;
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
  return parts.join(' ');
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
  const expression = formatExpression(item.expression, options);
  const alias = item.alias !== undefined ? ` КАК ${item.alias}` : '';
  return `${formatComments(item.comments, options)}${expression}${alias}`;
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
  return `${formatComments(totals.comments, options)}ИТОГИ ${aggregates} ПО ${groups}`;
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
  return `${formatComments(group.comments, options)}${formatExpression(group.expression, options)}${hierarchy}`;
}
