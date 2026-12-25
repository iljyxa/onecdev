/**
 * Разбор текста из поля редактора выражения: поддерживает комментарии `//`
 * и звёздочку списка выбора. Чистый домен: без vscode/fs/path.
 */
import type { QueryComment, QueryExpression } from './QueryModel';
import { mapComments } from './QueryExpressionComments';
import { parseQueryExpression } from './QueryParser';
import { tokenizeQueryStream } from './QueryTokenizer';

export interface QueryExpressionEditorOptions {
  readonly allowStar?: boolean;
}

export type QueryExpressionEditorResult =
  | { readonly ok: true; readonly expression: QueryExpression }
  | { readonly ok: false; readonly reason: string };

export function parseQueryExpressionEditorText(
  text: string,
  options: QueryExpressionEditorOptions = {}
): QueryExpressionEditorResult {
  if (text.trim() === '') {
    return { ok: false, reason: 'Пустое выражение.' };
  }
  if (options.allowStar === true) {
    const star = parseStarExpression(text);
    if (star !== undefined) {
      return { ok: true, expression: star };
    }
  }
  return parseQueryExpression(text);
}

function parseStarExpression(source: string): QueryExpression | undefined {
  const stream = tokenizeQueryStream(source);
  const tokens = stream.tokens;
  const last = tokens[tokens.length - 1];
  if (
    tokens.length % 2 === 0 ||
    last.kind !== 'symbol' ||
    last.raw !== '*'
  ) {
    return undefined;
  }
  const parts: string[] = [];
  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index];
    if (index % 2 === 0) {
      if (token.kind !== 'word') {
        return undefined;
      }
      parts.push(token.raw);
    } else if (token.kind !== 'symbol' || token.raw !== '.') {
      return undefined;
    }
  }
  const comments: QueryComment[] = [];
  for (const token of tokens) {
    comments.push(...mapComments(token.leadingComments));
  }
  comments.push(...mapComments(stream.trailingComments));
  parts.push('*');
  return {
    kind: 'name',
    parts,
    ...(comments.length === 0 ? {} : { comments }),
  };
}
