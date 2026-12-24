/**
 * Подсказки полей для редактора выражения: находит текущий фрагмент имени
 * поля вокруг курсора и подставляет выбранное поле. Лексический контекст
 * определяется токенизатором: внутри строк, комментариев `//` и параметров
 * `&Имя` поля не предлагаются и не заменяются. Чистый домен.
 */
import type { QueryBuilderFieldOption } from './QueryBuilderUiState';
import { tokenizeQueryStream } from './QueryTokenizer';

export interface QueryExpressionSuggestionFragment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface QueryExpressionAutocomplete {
  readonly fragment: QueryExpressionSuggestionFragment;
  readonly suggestions: readonly QueryBuilderFieldOption[];
}

const FIELD_FRAGMENT_CHAR = /[\p{L}\p{N}_.]/u;

function isInsideComment(
  comment: { readonly start: number; readonly end: number },
  position: number
): boolean {
  // Строчный комментарий не имеет закрывающего маркера: позиция в конце
  // строки (до перевода строки) всё ещё относится к комментарию.
  return position > comment.start && position <= comment.end;
}

function isSuppressedAt(text: string, position: number): boolean {
  const stream = tokenizeQueryStream(text);
  for (const token of stream.tokens) {
    for (const comment of token.leadingComments ?? []) {
      if (isInsideComment(comment, position)) {
        return true;
      }
    }
    if (token.kind === 'string') {
      if (position <= token.start) {
        continue;
      }
      if (position < token.end || (token.closed === false && position <= token.end)) {
        return true;
      }
    }
    if (token.kind === 'parameter' && position > token.start && position <= token.end) {
      return true;
    }
  }
  for (const comment of stream.trailingComments) {
    if (isInsideComment(comment, position)) {
      return true;
    }
  }
  return false;
}

export function findQueryExpressionAutocomplete(
  text: string,
  caret: number,
  fields: readonly QueryBuilderFieldOption[]
): QueryExpressionAutocomplete {
  const end = Math.max(0, Math.min(caret, text.length));
  let start = end;
  while (start > 0 && FIELD_FRAGMENT_CHAR.test(text[start - 1])) {
    start--;
  }
  let fragmentEnd = end;
  while (fragmentEnd < text.length && FIELD_FRAGMENT_CHAR.test(text[fragmentEnd])) {
    fragmentEnd++;
  }
  const fragmentText = text.slice(start, fragmentEnd);
  const fragment: QueryExpressionSuggestionFragment = {
    start,
    end: fragmentEnd,
    text: fragmentText,
  };
  if (isSuppressedAt(text, end)) {
    return { fragment, suggestions: [] };
  }
  // Фильтруем по части слева от курсора: курсор может стоять внутри
  // существующего имени, а заменяется весь фрагмент целиком.
  const normalized = text.slice(start, end).toLowerCase();
  const suggestions = fields.filter((field) =>
    field.value.toLowerCase().includes(normalized)
  );
  return { fragment, suggestions };
}

export function applyQueryExpressionSuggestion(
  text: string,
  fragment: QueryExpressionSuggestionFragment,
  value: string
): { readonly text: string; readonly caret: number } {
  if (isSuppressedAt(text, fragment.start)) {
    return {
      text,
      caret: Math.max(0, Math.min(fragment.end, text.length)),
    };
  }
  return {
    text: `${text.slice(0, fragment.start)}${value}${text.slice(fragment.end)}`,
    caret: fragment.start + value.length,
  };
}
