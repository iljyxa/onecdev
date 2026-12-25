import type { QueryComment } from '../../../src/domain/query/QueryModel';

/** Текст комментариев для textarea: по одному комментарию на строку. */
export function commentsToText(comments: readonly QueryComment[] | undefined): string {
  return comments?.map((comment) => comment.raw).join('\n') ?? '';
}

/** Разбор textarea обратно в комментарии модели: в 1С комментарии только `//`. */
export function parseCommentsText(text: string): QueryComment[] | undefined {
  const result: QueryComment[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    result.push({ kind: 'line', raw: trimmed.startsWith('//') ? trimmed : `// ${trimmed}` });
  }
  return result.length === 0 ? undefined : result;
}

/** Возвращает копию узла с обновлёнными комментариями (или без поля comments). */
export function withComments<T extends { readonly comments?: readonly QueryComment[] }>(
  node: T,
  text: string
): T {
  const comments = parseCommentsText(text);
  if (comments === undefined) {
    const rest = { ...node };
    Reflect.deleteProperty(rest, 'comments');
    return rest;
  }
  return { ...node, comments };
}
