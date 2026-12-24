/**
 * Подсказки полей для редактора выражения: находит текущий фрагмент имени
 * поля перед курсором и подставляет выбранное поле. Чистый домен.
 */
import type { QueryBuilderFieldOption } from './QueryBuilderUiState';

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
  const fragmentText = text.slice(start, end);
  const normalized = fragmentText.toLowerCase();
  const suggestions = fields.filter((field) =>
    field.value.toLowerCase().includes(normalized)
  );
  return {
    fragment: { start, end, text: fragmentText },
    suggestions,
  };
}

export function applyQueryExpressionSuggestion(
  text: string,
  fragment: QueryExpressionSuggestionFragment,
  value: string
): { readonly text: string; readonly caret: number } {
  return {
    text: `${text.slice(0, fragment.start)}${value}${text.slice(fragment.end)}`,
    caret: fragment.start + value.length,
  };
}
