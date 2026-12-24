/**
 * Привязка комментариев к QuerySelectQuery и его частям.
 * Правило: комментарий, попавший в конец уже напечатанного фрагмента, цепляется
 * к правому крайнему выражению этого фрагмента — так при повторном разборе
 * сгенерированного текста он вернётся в тот же узел AST без потери порядка.
 */
import type {
  QueryComment,
  QueryExpression,
  QueryFromClause,
  QueryJoin,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectQuery,
  QuerySource,
  QueryTableSource,
  QueryTotals,
  QueryTotalsGroup,
  QueryUnionBranch,
} from './QueryModel';
import { appendTrailingComments } from './QueryExpressionComments';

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
  if (expression.kind === 'subquery') {
    return { ...expression, query: appendQueryTrailingComments(expression.query, extra) };
  }
  if (expression.kind === 'in' && !('items' in expression.target)) {
    return { ...expression, target: appendQueryTrailingComments(expression.target, extra) };
  }
  return appendTrailingComments(expression, extra);
}

export function appendTableSourceComments(
  source: QueryTableSource,
  extra: readonly QueryComment[]
): QueryTableSource {
  const parameters = source.parameters;
  if (parameters !== undefined && parameters.length > 0) {
    const last = parameters[parameters.length - 1];
    return {
      ...source,
      parameters: [...parameters.slice(0, -1), appendExpressionComments(last, extra)],
    };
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

function appendSelectItemComments(
  select: readonly QuerySelectItem[],
  extra: readonly QueryComment[]
): readonly QuerySelectItem[] {
  if (select.length === 0) {
    return select;
  }
  const last = select[select.length - 1];
  return [...select.slice(0, -1), { ...last, expression: appendExpressionComments(last.expression, extra) }];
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
  const updated: QueryTotalsGroup =
    last.kind === 'overall'
      ? { ...last, comments: appendComments(last.comments, extra) }
      : { ...last, expression: appendExpressionComments(last.expression, extra) };
  return { ...totals, groupBy: [...groups.slice(0, -1), updated] };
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
  if (query.totals !== undefined) {
    return { ...query, totals: appendTotalsComments(query.totals, extra) };
  }
  return appendQueryPreTotalsComments(query, extra);
}
