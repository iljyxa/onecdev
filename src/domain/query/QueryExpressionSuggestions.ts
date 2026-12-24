/**
 * Подсказки полей для редактора выражения: находит текущий фрагмент имени
 * поля вокруг курсора и подставляет выбранное поле. Лексический контекст
 * определяется токенизатором: внутри строк, комментариев `//` и параметров
 * `&Имя` поля не предлагаются и не заменяются. Если комментарий разделяет
 * части квалифицированного имени, подсказка отключается, чтобы не собрать
 * ссылку из трёх частей. После постфиксной точки (после `)`, вызова или
 * `ВЫРАЗИТЬ`) полное имя источника не предлагается и не подставляется.
 * Чистый домен.
 */
import type { QueryBuilderFieldOption } from './QueryBuilderUiState';
import { tokenizeQueryStream, type QueryToken } from './QueryTokenizer';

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

function isWordToken(token: QueryToken | undefined): boolean {
  return token?.kind === 'word';
}

function isDotToken(token: QueryToken | undefined): boolean {
  return token?.kind === 'symbol' && token.raw === '.';
}

function isChainToken(token: QueryToken | undefined): boolean {
  return isWordToken(token) || isDotToken(token);
}

function isAlternatingChainPair(left: QueryToken, right: QueryToken): boolean {
  return (
    (isWordToken(left) && isDotToken(right)) ||
    (isDotToken(left) && isWordToken(right))
  );
}

function hasLeadingComments(token: QueryToken): boolean {
  return token.leadingComments !== undefined && token.leadingComments.length > 0;
}

/**
 * Находит всё квалифицированное имя вокруг курсора, включая пробелы вокруг
 * точек (`Т. На`): замена подсказки должна убрать их целиком, иначе перед
 * выбранным полем останется префикс `Т.`.
 */
function findQualifiedNameSpan(
  text: string,
  caret: number
): { readonly start: number; readonly end: number } | undefined {
  const tokens = tokenizeQueryStream(text).tokens;
  let anchor = -1;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (isChainToken(token) && token.start <= caret && caret <= token.end) {
      anchor = index;
      break;
    }
  }
  if (anchor === -1) {
    let left = -1;
    let right = -1;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.end <= caret && isChainToken(token)) {
        left = index;
      }
    }
    for (let index = tokens.length - 1; index >= 0; index--) {
      const token = tokens[index];
      if (token.start >= caret && isChainToken(token)) {
        right = index;
      }
    }
    if (
      left !== -1 &&
      right !== -1 &&
      left + 1 === right &&
      isAlternatingChainPair(tokens[left], tokens[right]) &&
      !hasLeadingComments(tokens[right]) &&
      /^\s*$/u.test(text.slice(tokens[left].end, tokens[right].start))
    ) {
      anchor = left;
    } else {
      return undefined;
    }
  }
  let startIndex = anchor;
  let endIndex = anchor;
  while (startIndex > 0) {
    const previous = tokens[startIndex - 1];
    const current = tokens[startIndex];
    if (
      !isChainToken(previous) ||
      !isAlternatingChainPair(previous, current) ||
      hasLeadingComments(current)
    ) {
      break;
    }
    startIndex--;
  }
  while (endIndex + 1 < tokens.length) {
    const current = tokens[endIndex];
    const next = tokens[endIndex + 1];
    if (
      !isChainToken(next) ||
      !isAlternatingChainPair(current, next) ||
      hasLeadingComments(next)
    ) {
      break;
    }
    endIndex++;
  }
  while (startIndex < endIndex && isDotToken(tokens[startIndex])) {
    startIndex++;
  }
  let hasWord = false;
  for (let index = startIndex; index <= endIndex; index++) {
    if (isWordToken(tokens[index])) {
      hasWord = true;
      break;
    }
  }
  if (!hasWord) {
    return undefined;
  }
  return { start: tokens[startIndex].start, end: tokens[endIndex].end };
}

/**
 * Комментарий внутри квалифицированного имени (`Т. //c\nКод`) не даёт
 * заменить его часть: иначе получится имя из лишних частей. Разрешаем
 * подсказку только для цельного имени без комментария внутри цепочки.
 */
function isSplitQualifiedNameFragment(
  text: string,
  fragment: QueryExpressionSuggestionFragment
): boolean {
  const tokens = tokenizeQueryStream(text).tokens;
  let anchor = -1;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (isChainToken(token) && token.start < fragment.end && token.end > fragment.start) {
      anchor = index;
      break;
    }
  }
  if (anchor === -1) {
    return false;
  }
  let left = anchor;
  let right = anchor;
  while (
    left > 0 &&
    isChainToken(tokens[left - 1]) &&
    isAlternatingChainPair(tokens[left - 1], tokens[left])
  ) {
    left--;
  }
  while (
    right + 1 < tokens.length &&
    isChainToken(tokens[right + 1]) &&
    isAlternatingChainPair(tokens[right], tokens[right + 1])
  ) {
    right++;
  }
  for (let index = left; index <= right; index++) {
    const token = tokens[index];
    if (
      hasLeadingComments(token) &&
      index > 0 &&
      isAlternatingChainPair(tokens[index - 1], token)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Точка после выражения в скобках, вызова функции или ВЫРАЗИТЬ открывает
 * постфиксный доступ к полю результата (`(Т.Ссылка).Код`). Полное имя
 * источника здесь недопустимо: после замены получилось бы лишнее звено
 * `(Т.Ссылка).Т.Код`, поэтому подсказки после такой точки отключаются.
 */
function isPostfixFieldAccess(
  text: string,
  fragment: QueryExpressionSuggestionFragment
): boolean {
  const tokens = tokenizeQueryStream(text).tokens;
  let anchor = -1;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.start >= fragment.end) {
      break;
    }
    if (token.end > fragment.start) {
      anchor = index;
      break;
    }
  }
  let dotIndex = -1;
  if (anchor !== -1 && isDotToken(tokens[anchor])) {
    dotIndex = anchor;
  } else if (anchor > 0 && isDotToken(tokens[anchor - 1])) {
    dotIndex = anchor - 1;
  } else if (anchor === -1) {
    for (let index = tokens.length - 1; index >= 0; index--) {
      if (tokens[index].end <= fragment.start && isDotToken(tokens[index])) {
        dotIndex = index;
        break;
      }
      if (tokens[index].end <= fragment.start) {
        break;
      }
    }
  }
  if (dotIndex <= 0) {
    return false;
  }
  const beforeDot = tokens[dotIndex - 1];
  return beforeDot.kind === 'symbol' && beforeDot.raw === ')';
}

export function findQueryExpressionAutocomplete(
  text: string,
  caret: number,
  fields: readonly QueryBuilderFieldOption[]
): QueryExpressionAutocomplete {
  const end = Math.max(0, Math.min(caret, text.length));
  const span = findQualifiedNameSpan(text, end);
  let start: number;
  let fragmentEnd: number;
  if (span !== undefined) {
    start = span.start;
    fragmentEnd = span.end;
  } else {
    start = end;
    while (start > 0 && FIELD_FRAGMENT_CHAR.test(text[start - 1])) {
      start--;
    }
    fragmentEnd = end;
    while (fragmentEnd < text.length && FIELD_FRAGMENT_CHAR.test(text[fragmentEnd])) {
      fragmentEnd++;
    }
  }
  const fragmentText = text.slice(start, fragmentEnd);
  const fragment: QueryExpressionSuggestionFragment = {
    start,
    end: fragmentEnd,
    text: fragmentText,
  };
  if (
    isSuppressedAt(text, end) ||
    isSplitQualifiedNameFragment(text, fragment) ||
    isPostfixFieldAccess(text, fragment)
  ) {
    return { fragment, suggestions: [] };
  }
  // Фильтруем по части слева от курсора: курсор может стоять внутри
  // существующего имени, а заменяется весь фрагмент целиком. Пробелы
  // вокруг точек в квалифицированном имени на фильтрацию не влияют.
  const normalized = text.slice(start, end).replace(/\s+/gu, '').toLowerCase();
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
  if (
    isSuppressedAt(text, fragment.start) ||
    isSplitQualifiedNameFragment(text, fragment) ||
    isPostfixFieldAccess(text, fragment)
  ) {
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
