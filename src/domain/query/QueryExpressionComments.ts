/**
 * Привязка комментариев-тривии к узлам AST выражений и запросов.
 * Правило хвостовых комментариев: комментарий после фрагмента относится
 * к правому крайнему узлу этого фрагмента; у подзапроса таким узлом является
 * конец его запроса, а не голова `ВЫБРАТЬ`, чтобы не переставлять комментарии.
 */
import type {
  QueryBetweenExpression,
  QueryBinaryExpression,
  QueryComment,
  QueryExpression,
  QueryFieldAccessExpression,
  QueryForUpdate,
  QueryFromClause,
  QueryInExpression,
  QueryIsNullExpression,
  QueryJoin,
  QueryLikeExpression,
  QueryOrderItem,
  QueryRefsExpression,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectQuery,
  QuerySource,
  QueryTableSource,
  QueryTotals,
  QueryTotalsGroup,
  QueryUnionBranch,
} from './QueryModel';
import type { QueryCommentTrivia } from './QueryTokenizer';

export function mapComments(trivia: readonly QueryCommentTrivia[] | undefined): QueryComment[] {
  if (trivia === undefined) {
    return [];
  }
  return trivia.map((item) => ({ kind: item.kind, raw: item.raw }));
}

export function addComments<T extends QueryExpression>(expression: T, comments: readonly QueryComment[]): T {
  if (comments.length === 0) {
    return expression;
  }
  return { ...expression, comments };
}

/**
 * Комментарий перед оператором/разделителем относится к тексту следующего
 * операнда: при печати он остаётся перед тем же первичным узлом и roundtrip
 * сохраняет структуру AST.
 */
type LeftSpineNode =
  | QueryBinaryExpression
  | QueryBetweenExpression
  | QueryLikeExpression
  | QueryIsNullExpression
  | QueryRefsExpression
  | QueryFieldAccessExpression
  | QueryInExpression;

interface LeftmostStep {
  readonly frame: LeftSpineNode;
  readonly child: QueryExpression;
}

function leftmostStep(expression: QueryExpression): LeftmostStep | undefined {
  switch (expression.kind) {
    case 'binary':
      return { frame: expression, child: expression.left };
    case 'between':
    case 'like':
    case 'isNull':
    case 'refs':
    case 'fieldAccess':
      return { frame: expression, child: expression.value };
    case 'in':
      return 'values' in expression
        ? { frame: expression, child: expression.values[0] }
        : { frame: expression, child: expression.value };
    default:
      return undefined;
  }
}

export function prependComments(expression: QueryExpression, extra: readonly QueryComment[]): QueryExpression {
  if (extra.length === 0) {
    return expression;
  }
  // Крайний левый узел ищем циклом: длинная цепочка fieldAccess или
  // бинарных операторов не должна переполнять стек при комментарии перед ГДЕ.
  const frames: LeftSpineNode[] = [];
  let current = expression;
  for (;;) {
    const step = leftmostStep(current);
    if (step === undefined) {
      break;
    }
    frames.push(step.frame);
    current = step.child;
  }
  let result: QueryExpression = {
    ...current,
    comments: [...extra, ...(current.comments ?? [])],
  };
  for (let index = frames.length - 1; index >= 0; index--) {
    const node = frames[index];
    if (node.kind === 'binary') {
      result = { ...node, left: result };
    } else if (node.kind === 'in') {
      result = 'values' in node
        ? { ...node, values: [result, ...node.values.slice(1)] }
        : { ...node, value: result };
    } else {
      result = { ...node, value: result };
    }
  }
  return result;
}

function appendToNode<T extends QueryExpression>(expression: T, extra: readonly QueryComment[]): T {
  return { ...expression, comments: [...(expression.comments ?? []), ...extra] };
}

/**
 * Комментарий перед закрывающей скобкой/концом конструкции цепляется
 * к правому крайнему первичному узлу, чтобы при печати не переставить
 * комментарии относительно вложенных выражений.
 */
export function appendTrailingComments(expression: QueryExpression, extra: readonly QueryComment[]): QueryExpression {
  if (extra.length === 0) {
    return expression;
  }
  switch (expression.kind) {
    case 'binary':
      return { ...expression, right: appendTrailingComments(expression.right, extra) };
    case 'between':
      return { ...expression, high: appendTrailingComments(expression.high, extra) };
    case 'in': {
      const target = expression.target;
      if (!('head' in target)) {
        const items = target.items;
        const last = items[items.length - 1];
        return {
          ...expression,
          target: { items: [...items.slice(0, -1), appendTrailingComments(last, extra)] },
        };
      }
      return { ...expression, target: appendQueryTrailingComments(target, extra) };
    }
    case 'like':
      return expression.escape === undefined
        ? { ...expression, pattern: appendTrailingComments(expression.pattern, extra) }
        : { ...expression, escape: appendTrailingComments(expression.escape, extra) };
    case 'isNull':
      return { ...expression, value: appendTrailingComments(expression.value, extra) };
    case 'refs':
    case 'cast': {
      const type = expression.type;
      return {
        ...expression,
        type: { ...type, comments: [...(type.comments ?? []), ...extra] },
      };
    }
    case 'case': {
      if (expression.otherwise !== undefined) {
        return {
          ...expression,
          otherwise: appendTrailingComments(expression.otherwise, extra),
        };
      }
      const branches = expression.branches;
      const last = branches[branches.length - 1];
      const updated = { ...last, then: appendTrailingComments(last.then, extra) };
      return { ...expression, branches: [...branches.slice(0, -1), updated] };
    }
    case 'call': {
      const args = expression.arguments;
      if (args.length > 0) {
        const last = args[args.length - 1];
        return {
          ...expression,
          arguments: [...args.slice(0, -1), appendTrailingComments(last, extra)],
        };
      }
      return appendToNode(expression, extra);
    }
    case 'subquery':
      return { ...expression, query: appendQueryTrailingComments(expression.query, extra) };
    case 'unary':
      return { ...expression, operand: appendTrailingComments(expression.operand, extra) };
    case 'paren':
      return { ...expression, expression: appendTrailingComments(expression.expression, extra) };
    default:
      return appendToNode(expression, extra);
  }
}

export function prependQueryHeadComments(
  query: QuerySelectQuery,
  extra: readonly QueryComment[]
): QuerySelectQuery {
  if (extra.length === 0) {
    return query;
  }
  const head = query.head;
  return { ...query, head: { ...head, comments: [...extra, ...(head.comments ?? [])] } };
}

function appendComments(
  existing: readonly QueryComment[] | undefined,
  extra: readonly QueryComment[]
): readonly QueryComment[] {
  return [...(existing ?? []), ...extra];
}

export function appendExpressionComments(
  expression: QueryExpression,
  extra: readonly QueryComment[]
): QueryExpression {
  if (extra.length === 0) {
    return expression;
  }
  return appendTrailingComments(expression, extra);
}

export function appendTableSourceComments(
  source: QueryTableSource,
  extra: readonly QueryComment[]
): QueryTableSource {
  const parameters = source.parameters;
  if (parameters !== undefined) {
    // Последние слоты могут быть пропущены (null), поэтому ищем крайний
    // заданный параметр: комментарий должен остаться внутри его выражения.
    for (let index = parameters.length - 1; index >= 0; index--) {
      const parameter = parameters[index];
      if (parameter === null) {
        continue;
      }
      return {
        ...source,
        parameters: [
          ...parameters.slice(0, index),
          appendExpressionComments(parameter, extra),
          ...parameters.slice(index + 1),
        ],
      };
    }
  }
  return { ...source, comments: appendComments(source.comments, extra) };
}

export function appendSourceComments(
  source: QuerySource,
  extra: readonly QueryComment[]
): QuerySource {
  if (extra.length === 0) {
    return source;
  }
  if (source.kind === 'subquery') {
    return { ...source, query: appendQueryTrailingComments(source.query, extra) };
  }
  return appendTableSourceComments(source, extra);
}

export function prependSourceComments(
  source: QuerySource,
  extra: readonly QueryComment[]
): QuerySource {
  if (extra.length === 0) {
    return source;
  }
  return { ...source, comments: [...extra, ...(source.comments ?? [])] };
}

function appendJoinConditions(from: QueryFromClause, extra: readonly QueryComment[]): QueryFromClause {
  const joins = from.joins;
  if (joins.length === 0) {
    return { ...from, source: appendSourceComments(from.source, extra) };
  }
  const last = joins[joins.length - 1];
  const updated: QueryJoin = last.kind === 'cross'
    ? { ...last, source: appendSourceComments(last.source, extra) }
    : { ...last, condition: appendExpressionComments(last.condition, extra) };
  return { ...from, joins: [...joins.slice(0, -1), updated] };
}

/**
 * Хвостовые комментарии элемента выбора: у элемента с вложенными полями
 * генератор печатает путь раньше списка полей, поэтому комментарий после
 * элемента должен идти к последнему вложенному полю, иначе порядок комментариев
 * поменяется при печати.
 */
export function appendSelectItemTrailingComments(
  item: QuerySelectItem,
  extra: readonly QueryComment[]
): QuerySelectItem {
  if (extra.length === 0) {
    return item;
  }
  const nested = item.nestedFields;
  if (nested === undefined || nested.length === 0) {
    return { ...item, expression: appendExpressionComments(item.expression, extra) };
  }
  const last = nested[nested.length - 1];
  return {
    ...item,
    nestedFields: [
      ...nested.slice(0, -1),
      { ...last, comments: [...(last.comments ?? []), ...extra] },
    ],
  };
}

function appendSelectItemComments(
  select: readonly QuerySelectItem[],
  extra: readonly QueryComment[]
): readonly QuerySelectItem[] {
  if (select.length === 0) {
    return select;
  }
  const last = select[select.length - 1];
  return [...select.slice(0, -1), appendSelectItemTrailingComments(last, extra)];
}

export function appendBranchComments(
  branch: QuerySelectBranch,
  extra: readonly QueryComment[]
): QuerySelectBranch {
  if (extra.length === 0) {
    return branch;
  }
  if (branch.having !== undefined) {
    return { ...branch, having: appendExpressionComments(branch.having, extra) };
  }
  if (branch.groupBy.length > 0) {
    const last = branch.groupBy[branch.groupBy.length - 1];
    return {
      ...branch,
      groupBy: [...branch.groupBy.slice(0, -1), appendExpressionComments(last, extra)],
    };
  }
  if (branch.where !== undefined) {
    return { ...branch, where: appendExpressionComments(branch.where, extra) };
  }
  if (branch.from !== null) {
    return { ...branch, from: appendJoinConditions(branch.from, extra) };
  }
  return { ...branch, select: appendSelectItemComments(branch.select, extra) };
}

function updateLastBranch(
  query: QuerySelectQuery,
  update: (branch: QuerySelectBranch) => QuerySelectBranch
): QuerySelectQuery {
  const unions = query.unions;
  if (unions.length === 0) {
    return { ...query, head: update(query.head) };
  }
  const last: QueryUnionBranch = unions[unions.length - 1];
  return {
    ...query,
    unions: [...unions.slice(0, -1), { ...last, branch: update(last.branch) }],
  };
}

function appendOrderItemComments(
  orderBy: readonly QueryOrderItem[],
  extra: readonly QueryComment[]
): readonly QueryOrderItem[] {
  const last = orderBy[orderBy.length - 1];
  return [...orderBy.slice(0, -1), { ...last, expression: appendExpressionComments(last.expression, extra) }];
}

function appendTotalsComments(totals: QueryTotals, extra: readonly QueryComment[]): QueryTotals {
  const groups = totals.groupBy;
  if (groups.length === 0) {
    return { ...totals, comments: appendComments(totals.comments, extra) };
  }
  const last = groups[groups.length - 1];
  let updated: QueryTotalsGroup;
  if (last.kind === 'overall') {
    updated = { ...last, comments: appendComments(last.comments, extra) };
  } else if (last.periods !== undefined) {
    const periods = last.periods;
    const updatedPeriods =
      periods.end !== undefined
        ? { ...periods, end: appendExpressionComments(periods.end, extra) }
        : periods.start !== undefined
          ? { ...periods, start: appendExpressionComments(periods.start, extra) }
          : { ...periods, periodicity: appendExpressionComments(periods.periodicity, extra) };
    updated = { ...last, periods: updatedPeriods };
  } else {
    updated = { ...last, expression: appendExpressionComments(last.expression, extra) };
  }
  return { ...totals, groupBy: [...groups.slice(0, -1), updated] };
}

export function appendForUpdateComments(
  forUpdate: QueryForUpdate,
  extra: readonly QueryComment[]
): QueryForUpdate {
  if (extra.length === 0) {
    return forUpdate;
  }
  const tables = forUpdate.tables;
  if (tables.length === 0) {
    return { ...forUpdate, comments: appendComments(forUpdate.comments, extra) };
  }
  const last = tables[tables.length - 1];
  return {
    ...forUpdate,
    tables: [
      ...tables.slice(0, -1),
      { ...last, comments: appendComments(last.comments, extra) },
    ],
  };
}

/**
 * Хвост запроса без ИТОГИ: комментарий стоит после последней ветви/сортировки,
 * но до ИТОГИ, поэтому ИТОГИ в этот узел не затягивается.
 */
export function appendQueryPreTotalsComments(
  query: QuerySelectQuery,
  extra: readonly QueryComment[]
): QuerySelectQuery {
  if (extra.length === 0) {
    return query;
  }
  if (query.orderBy.length > 0) {
    return { ...query, orderBy: appendOrderItemComments(query.orderBy, extra) };
  }
  return updateLastBranch(query, (branch) => appendBranchComments(branch, extra));
}

export function appendQueryTrailingComments(
  query: QuerySelectQuery,
  extra: readonly QueryComment[]
): QuerySelectQuery {
  if (extra.length === 0) {
    return query;
  }
  if (query.forUpdate !== undefined) {
    return { ...query, forUpdate: appendForUpdateComments(query.forUpdate, extra) };
  }
  if (query.totals !== undefined) {
    return { ...query, totals: appendTotalsComments(query.totals, extra) };
  }
  return appendQueryPreTotalsComments(query, extra);
}
