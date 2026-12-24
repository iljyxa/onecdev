import type { QueryComment } from '../../../src/domain/query/QueryModel';

/** Текст комментариев для textarea: по одному комментарию на строку. */
export function commentsToText(comments: readonly QueryComment[] | undefined): string {
  return comments?.map((comment) => comment.raw).join('\n') ?? '';
}

/** Разбор textarea обратно в комментарии модели без потери блочных комментариев. */
export function parseCommentsText(text: string): QueryComment[] | undefined {
  const result: QueryComment[] = [];
  let block: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (block !== undefined) {
      block.push(line);
      if (line.includes('*/')) {
        result.push({ kind: 'block', raw: block.join('\n') });
        block = undefined;
      }
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (trimmed.includes('*/')) {
        result.push({ kind: 'block', raw: trimmed });
      } else {
        block = [trimmed];
      }
      continue;
    }
    result.push({ kind: 'line', raw: trimmed.startsWith('//') ? trimmed : `// ${trimmed}` });
  }
  if (block !== undefined) {
    result.push({ kind: 'block', raw: block.join('\n') });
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
