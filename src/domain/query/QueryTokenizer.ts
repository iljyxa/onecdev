/**
 * Лексер языка запросов 1С. Хранит позиции и исходное написание токенов,
 * чтобы выражения можно было вернуть в модель без потери семантики.
 * Комментарии в потоке токенов живут как тривия перед следующим токеном
 * и в хвосте, чтобы парсеры могли сохранить их в AST.
 */

export type QueryTokenKind = 'word' | 'parameter' | 'string' | 'number' | 'symbol' | 'comment';

export interface QueryCommentTrivia {
  readonly kind: 'line' | 'block';
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

export interface QueryToken {
  readonly kind: QueryTokenKind;
  readonly raw: string;
  readonly upper: string;
  readonly start: number;
  readonly end: number;
  /** Для строковых литералов: встретилась ли закрывающая кавычка. */
  readonly closed?: boolean;
  /** Комментарии, идущие перед значимым токеном. */
  readonly leadingComments?: readonly QueryCommentTrivia[];
}

export interface QueryTokenStream {
  readonly tokens: readonly QueryToken[];
  readonly trailingComments: readonly QueryCommentTrivia[];
}

const TWO_CHAR_OPERATORS = new Set(['<=', '>=', '<>', '!=']);
const IDENT_START = /[\p{L}_]/u;
const IDENT_PART = /[\p{L}\p{N}_]/u;
const DIGIT = /\d/;

/**
 * Прежний контракт лексера: комментарии остаются отдельными токенами
 * в исходном порядке — им пользуется SdblEditing и существующие тесты.
 */
export function tokenizeQuery(text: string): QueryToken[] {
  const stream = tokenizeQueryStream(text);
  const result: QueryToken[] = [];
  for (const token of stream.tokens) {
    if (token.leadingComments !== undefined) {
      for (const comment of token.leadingComments) {
        result.push(commentToken(comment));
      }
    }
    result.push(plainToken(token));
  }
  for (const comment of stream.trailingComments) {
    result.push(commentToken(comment));
  }
  return result;
}

/**
 * Поток значимых токенов с комментариями-тривией: сам комментарий не является
 * значимым токеном, но привязан к следующему за ним или к хвосту текста.
 */
export function tokenizeQueryStream(text: string): QueryTokenStream {
  const tokens: QueryToken[] = [];
  let pendingComments: QueryCommentTrivia[] = [];
  const pushToken = (item: QueryToken): void => {
    if (pendingComments.length === 0) {
      tokens.push(item);
      return;
    }
    tokens.push({ ...item, leadingComments: pendingComments });
    pendingComments = [];
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    const start = index;
    if (text.startsWith('//', index)) {
      index = lineCommentEnd(text, index + 2);
      pendingComments.push({
        kind: 'line',
        raw: text.slice(start, index),
        start,
        end: index,
      });
      continue;
    }
    if (text.startsWith('/*', index)) {
      const blockEnd = text.indexOf('*/', index + 2);
      index = blockEnd === -1 ? text.length : blockEnd + 2;
      pendingComments.push({
        kind: 'block',
        raw: text.slice(start, index),
        start,
        end: index,
      });
      continue;
    }
    if (char === '"' || char === "'") {
      index++;
      let closed = false;
      while (index < text.length) {
        if (text[index] === char) {
          if (text[index + 1] === char) {
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        index++;
      }
      const raw = text.slice(start, index);
      pushToken({ ...token('string', raw, start, index), closed });
      continue;
    }
    if (char === '&') {
      let next = index + 1;
      while (next < text.length && IDENT_PART.test(text[next])) {
        next++;
      }
      if (next > index + 1) {
        index = next;
        pushToken(token('parameter', text.slice(start, index), start, index));
        continue;
      }
    }
    if (DIGIT.test(char)) {
      let next = index + 1;
      while (next < text.length && DIGIT.test(text[next])) {
        next++;
      }
      if (text[next] === '.' && DIGIT.test(text[next + 1] ?? '')) {
        next++;
        while (next < text.length && DIGIT.test(text[next])) {
          next++;
        }
      }
      index = next;
      pushToken(token('number', text.slice(start, index), start, index));
      continue;
    }
    if (IDENT_START.test(char)) {
      let next = index + 1;
      while (next < text.length && IDENT_PART.test(text[next])) {
        next++;
      }
      index = next;
      pushToken(token('word', text.slice(start, index), start, index));
      continue;
    }
    const pair = text.slice(index, index + 2);
    index += TWO_CHAR_OPERATORS.has(pair) ? 2 : 1;
    pushToken(token('symbol', text.slice(start, index), start, index));
  }
  return { tokens, trailingComments: pendingComments };
}

function lineCommentEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length && text[index] !== '\n' && text[index] !== '\r') {
    index++;
  }
  return index;
}

function token(kind: QueryTokenKind, raw: string, start: number, end: number): QueryToken {
  return { kind, raw, upper: raw.toUpperCase(), start, end };
}

function commentToken(comment: QueryCommentTrivia): QueryToken {
  return {
    kind: 'comment',
    raw: comment.raw,
    upper: comment.raw.toUpperCase(),
    start: comment.start,
    end: comment.end,
  };
}

function plainToken(item: QueryToken): QueryToken {
  const base: QueryToken = {
    kind: item.kind,
    raw: item.raw,
    upper: item.upper,
    start: item.start,
    end: item.end,
  };
  return item.closed === undefined ? base : { ...base, closed: item.closed };
}
