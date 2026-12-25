/**
 * Разбор постфиксного доступа к полю и ссылки на тип в выражениях запроса.
 * Вынесено из QueryExpressionParser, чтобы парсер выражений не разрастался.
 * Чистый домен: без vscode/fs/path.
 */
import type { QueryComment, QueryExpression, QueryTypeReference } from './QueryModel';
import { addComments, mapComments } from './QueryExpressionComments';
import type { QueryToken } from './QueryTokenizer';

export type CursorParseResult<T> =
  | { readonly ok: true; readonly value: T; readonly next: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Доступ к полю после результата выражения (`ВЫРАЗИТЬ(...).Номер`,
 * `Функция(...).Поле`, `(…).Поле`). Обычные квалифицированные имена
 * разбираются в parseQualifiedName и сюда не попадают.
 */
export function parseFieldAccessChainAt(
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  base: QueryExpression
): CursorParseResult<QueryExpression> {
  if (
    base.kind !== 'cast' &&
    base.kind !== 'call' &&
    base.kind !== 'paren' &&
    base.kind !== 'case' &&
    base.kind !== 'subquery'
  ) {
    return { ok: true, value: base, next: start };
  }
  let index = start;
  const peek = (): QueryToken | undefined => (index < end ? tokens[index] : undefined);
  let expression: QueryExpression = base;
  for (;;) {
    const dot = peek();
    if (dot?.raw !== '.') {
      break;
    }
    let comments = mapComments(dot.leadingComments);
    index++;
    const field = peek();
    if (field?.kind !== 'word') {
      return { ok: false, reason: 'ожидается имя поля после точки' };
    }
    comments = [...comments, ...mapComments(field.leadingComments)];
    index++;
    expression = addComments<QueryExpression>(
      { kind: 'fieldAccess', value: expression, field: field.raw },
      comments
    );
  }
  return { ok: true, value: expression, next: index };
}

export function parseTypeReferenceAt(
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  leadingComments: readonly QueryComment[]
): CursorParseResult<QueryTypeReference> {
  let index = start;
  const peek = (): QueryToken | undefined => (index < end ? tokens[index] : undefined);
  const comments = [...leadingComments];
  const first = peek();
  if (first?.kind !== 'word') {
    return { ok: false, reason: 'ожидается имя типа' };
  }
  comments.push(...mapComments(first.leadingComments));
  const parts = [first.raw];
  index++;
  for (;;) {
    const dot = peek();
    if (dot?.raw !== '.') {
      break;
    }
    comments.push(...mapComments(dot.leadingComments));
    index++;
    const part = peek();
    if (part?.kind !== 'word') {
      return { ok: false, reason: 'ожидается имя типа после точки' };
    }
    comments.push(...mapComments(part.leadingComments));
    parts.push(part.raw);
    index++;
  }
  let parameters: string[] | undefined;
  const openParams = peek();
  if (openParams?.raw === '(') {
    comments.push(...mapComments(openParams.leadingComments));
    index++;
    const closeEmpty = peek();
    if (closeEmpty?.raw === ')') {
      return { ok: false, reason: 'пустые параметры типа' };
    }
    parameters = [];
    for (;;) {
      const param = peek();
      if (param === undefined || (param.kind !== 'number' && param.kind !== 'word')) {
        return { ok: false, reason: 'некорректный параметр типа' };
      }
      comments.push(...mapComments(param.leadingComments));
      parameters.push(param.raw);
      index++;
      const separator = peek();
      if (separator?.raw !== ',') {
        break;
      }
      comments.push(...mapComments(separator.leadingComments));
      index++;
    }
    const closeParams = peek();
    if (closeParams?.raw !== ')') {
      return { ok: false, reason: 'не закрыта скобка параметров типа' };
    }
    comments.push(...mapComments(closeParams.leadingComments));
    index++;
  }
  const type: QueryTypeReference = {
    parts,
    ...(parameters === undefined ? {} : { parameters }),
    ...(comments.length === 0 ? {} : { comments }),
  };
  return { ok: true, value: type, next: index };
}
