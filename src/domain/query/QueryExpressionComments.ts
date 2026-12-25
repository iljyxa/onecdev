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

type TrailingFrame =
  | { readonly kind: 'binary'; readonly node: QueryBinaryExpression }
  | { readonly kind: 'between'; readonly node: QueryBetweenExpression }
  | { readonly kind: 'inValues'; readonly node: QueryInExpression; readonly items: readonly QueryExpression[] }
  | { readonly kind: 'likePattern'; readonly node: QueryLikeExpression }
  | { readonly kind: 'likeEscape'; readonly node: QueryLikeExpression }
  | { readonly kind: 'isNull'; readonly node: QueryIsNullExpression }
  | { readonly kind: 'unary'; readonly node: QueryExpression & { readonly kind: 'unary' } }
  | { readonly kind: 'paren'; readonly node: QueryExpression & { readonly kind: 'paren' } }
  | { readonly kind: 'caseOtherwise'; readonly node: QueryExpression & { readonly kind: 'case' } }
  | { readonly kind: 'caseThen'; readonly node: QueryExpression & { readonly kind: 'case' } }
  | { readonly kind: 'call'; readonly node: QueryExpression & { readonly kind: 'call' } };

function rebuildTrailingFrames(
  frames: readonly TrailingFrame[],
  base: QueryExpression
): QueryExpression {
  let result = base;
  for (let index = frames.length - 1; index >= 0; index--) {
    const frame = frames[index];
    switch (frame.kind) {
      case 'binary':
        result = { ...frame.node, right: result };
        break;
      case 'between':
        result = { ...frame.node, high: result };
        break;
      case 'inValues':
        result = { ...frame.node, target: { items: [...frame.items.slice(0, -1), result] } };
        break;
      case 'likePattern':
        result = { ...frame.node, pattern: result };
        break;
      case 'likeEscape':
        result = { ...frame.node, escape: result };
        break;
      case 'isNull':
        result = { ...frame.node, value: result };
        break;
      case 'unary':
        result = { ...frame.node, operand: result };
        break;
      case 'paren':
        result = { ...frame.node, expression: result };
        break;
      case 'caseOtherwise':
        result = { ...frame.node, otherwise: result };
        break;
      case 'caseThen': {
        const branches = frame.node.branches;
        const last = branches[branches.length - 1];
        result = {
          ...frame.node,
          branches: [...branches.slice(0, -1), { ...last, then: result }],
        };
        break;
      }
      case 'call': {
        const args = frame.node.arguments;
        result = {
          ...frame.node,
          arguments: [...args.slice(0, -1), result],
        };
        break;
      }
    }
  }
  return result;
}

/**
 * Комментарий перед закрывающей скобкой/концом конструкции цепляется
 * к правому крайнему первичному узлу, чтобы при печати не переставить
 * комментарии относительно вложенных выражений. Спуск и сборка идут
 * итеративно: глубокое выражение (вложенные скобки/унарные/ВЫБОР)
 * не должно переполнять стек при добавлении комментария.
 */
export function appendTrailingComments(expression: QueryExpression, extra: readonly QueryComment[]): QueryExpression {
  if (extra.length === 0) {
    return expression;
  }
  const frames: TrailingFrame[] = [];
  let current = expression;
  for (;;) {
    switch (current.kind) {
      case 'binary':
        frames.push({ kind: 'binary', node: current });
        current = current.right;
        continue;
      case 'between':
        frames.push({ kind: 'between', node: current });
        current = current.high;
        continue;
      case 'in': {
        const target = current.target;
        if (!('head' in target)) {
          frames.push({ kind: 'inValues', node: current, items: target.items });
          current = target.items[target.items.length - 1];
          continue;
        }
        return rebuildTrailingFrames(frames, {
          ...current,
          target: appendQueryTrailingComments(target, extra),
        });
      }
      case 'like':
        if (current.escape === undefined) {
          frames.push({ kind: 'likePattern', node: current });
          current = current.pattern;
        } else {
          frames.push({ kind: 'likeEscape', node: current });
          current = current.escape;
        }
        continue;
      case 'isNull':
        frames.push({ kind: 'isNull', node: current });
        current = current.value;
        continue;
      case 'refs':
      case 'cast': {
        const type = current.type;
        return rebuildTrailingFrames(frames, {
          ...current,
          type: { ...type, comments: [...(type.comments ?? []), ...extra] },
        });
      }
      case 'case': {
        if (current.otherwise !== undefined) {
          frames.push({ kind: 'caseOtherwise', node: current });
          current = current.otherwise;
          continue;
        }
        const branches = current.branches;
        const last = branches[branches.length - 1];
        frames.push({ kind: 'caseThen', node: current });
        current = last.then;
        continue;
      }
      case 'call': {
        const args = current.arguments;
        if (args.length === 0) {
          return rebuildTrailingFrames(frames, appendToNode(current, extra));
        }
        frames.push({ kind: 'call', node: current });
        current = args[args.length - 1];
        continue;
      }
      case 'subquery':
        return rebuildTrailingFrames(frames, {
          ...current,
          query: appendQueryTrailingComments(current.query, extra),
        });
      case 'unary':
        frames.push({ kind: 'unary', node: current });
        current = current.operand;
        continue;
      case 'paren':
        frames.push({ kind: 'paren', node: current });
        current = current.expression;
        continue;
      default:
        return rebuildTrailingFrames(frames, appendToNode(current, extra));
    }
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
