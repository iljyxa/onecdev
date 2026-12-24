/**
 * Привязка комментариев-тривии к узлам AST выражений.
 * Вынесено из парсера, чтобы парсер не разрастался и правила привязки
 * можно было читать отдельно от грамматики.
 */
import type {
  QueryComment,
  QueryExpression,
  QuerySelectQuery,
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
export function prependComments(expression: QueryExpression, extra: readonly QueryComment[]): QueryExpression {
  if (extra.length === 0) {
    return expression;
  }
  switch (expression.kind) {
    case 'binary':
      return { ...expression, left: prependComments(expression.left, extra) };
    case 'between':
      return { ...expression, value: prependComments(expression.value, extra) };
    case 'in':
      return { ...expression, value: prependComments(expression.value, extra) };
    case 'like':
      return { ...expression, value: prependComments(expression.value, extra) };
    case 'isNull':
      return { ...expression, value: prependComments(expression.value, extra) };
    default:
      return { ...expression, comments: [...extra, ...(expression.comments ?? [])] };
  }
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
      return { ...expression, target: appendQueryHeadComments(target, extra) };
    }
    case 'like':
      return { ...expression, pattern: appendTrailingComments(expression.pattern, extra) };
    case 'isNull':
      return { ...expression, value: appendTrailingComments(expression.value, extra) };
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
      return { ...expression, query: appendQueryHeadComments(expression.query, extra) };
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

function appendQueryHeadComments(query: QuerySelectQuery, extra: readonly QueryComment[]): QuerySelectQuery {
  const head = query.head;
  return { ...query, head: { ...head, comments: [...(head.comments ?? []), ...extra] } };
}
