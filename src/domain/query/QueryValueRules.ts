/**
 * Лексические и структурные проверки значений AST запроса: комментарии,
 * литералы и ссылки на типы. Вынесено из QueryValidation, чтобы валидация
 * документа не разрасталась. Чистый домен: без vscode/fs/path.
 */
import type { QueryLiteralExpression } from './QueryModel';
import { isValidQueryCommentRaw } from './QueryModel';
import { canonicalQueryKeyword } from './QueryKeywords';
import { tokenizeQueryStream } from './QueryTokenizer';

const LITERAL_KINDS = new Set<string>(['string', 'number', 'boolean', 'null']);
export const QUERY_IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? (value as readonly unknown[]) : undefined;
}

function describeValue(value: unknown): string {
  return typeof value === 'string' ? value : '<не строка>';
}

export function validateQueryComments(
  errors: string[],
  comments: unknown,
  where: string
): void {
  if (comments === undefined) {
    return;
  }
  const list = asArray(comments);
  if (list === undefined) {
    errors.push(`${where}: некорректные комментарии.`);
    return;
  }
  for (const comment of list) {
    if (
      !isRecord(comment) ||
      typeof comment.raw !== 'string' ||
      !isValidQueryCommentRaw(comment.raw) ||
      comment.kind !== 'line'
    ) {
      errors.push(`${where}: некорректные комментарии.`);
    }
  }
}

export function isQueryLiteralKind(
  value: unknown
): value is QueryLiteralExpression['literalKind'] {
  return typeof value === 'string' && LITERAL_KINDS.has(value);
}

function isValidLiteralRaw(
  literalKind: QueryLiteralExpression['literalKind'],
  raw: string
): boolean {
  const stream = tokenizeQueryStream(raw);
  if (stream.tokens.length !== 1 || stream.trailingComments.length > 0) {
    return false;
  }
  const token = stream.tokens[0];
  if (token.leadingComments !== undefined && token.leadingComments.length > 0) {
    return false;
  }
  // Исходное написание сохраняется, поэтому raw обязан совпасть с токеном
  // без окружающих пробелов и без склеенных конструкций.
  if (token.raw !== raw) {
    return false;
  }
  if (literalKind === 'number') {
    return token.kind === 'number';
  }
  if (literalKind === 'string') {
    return token.kind === 'string' && token.closed !== false;
  }
  if (literalKind === 'boolean') {
    if (token.kind !== 'word') {
      return false;
    }
    const keyword = canonicalQueryKeyword(token.raw);
    return keyword === 'ИСТИНА' || keyword === 'ЛОЖЬ';
  }
  return token.kind === 'word' && canonicalQueryKeyword(token.raw) === 'NULL';
}

export function validateQueryLiteral(
  errors: string[],
  expression: Record<string, unknown>,
  where: string
): void {
  const literalKind = expression.literalKind;
  const kindValid = isQueryLiteralKind(literalKind);
  if (!kindValid) {
    errors.push(`${where}: некорректный вид литерала «${describeValue(literalKind)}».`);
  }
  if (typeof expression.raw !== 'string' || expression.raw.trim() === '') {
    errors.push(`${where}: пустой или некорректный литерал.`);
    return;
  }
  if (kindValid && !isValidLiteralRaw(literalKind, expression.raw)) {
    errors.push(`${where}: некорректный литерал «${expression.raw}».`);
  }
}

export function validateQueryTypeReference(
  errors: string[],
  type: unknown,
  where: string,
  context = 'ВЫРАЗИТЬ'
): void {
  if (!isRecord(type)) {
    errors.push(`${where}: некорректный тип в ${context}.`);
    return;
  }
  validateQueryComments(errors, type.comments, `${where}: тип`);
  const parts = asArray(type.parts);
  if (parts === undefined || parts.length === 0) {
    errors.push(`${where}: пустое имя типа в ${context}.`);
  } else if (parts.some((part) => typeof part !== 'string' || !QUERY_IDENTIFIER.test(part))) {
    errors.push(`${where}: некорректное имя типа в ${context}.`);
  }
  const parameters = type.parameters;
  if (parameters !== undefined) {
    const parameterList = asArray(parameters);
    if (
      parameterList === undefined ||
      parameterList.length === 0 ||
      parameterList.some(
        (parameter) =>
          typeof parameter !== 'string' ||
          (!QUERY_IDENTIFIER.test(parameter) && !/^\d+$/u.test(parameter))
      )
    ) {
      errors.push(`${where}: некорректные параметры типа в ${context}.`);
    }
  }
}
