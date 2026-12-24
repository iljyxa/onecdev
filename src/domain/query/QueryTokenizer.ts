/**
 * Лексер языка запросов 1С. Хранит позиции и исходное написание токенов,
 * чтобы выражения можно было вернуть в модель без потери семантики.
 */

export type QueryTokenKind = 'word' | 'parameter' | 'string' | 'number' | 'symbol' | 'comment';

export interface QueryToken {
  readonly kind: QueryTokenKind;
  readonly raw: string;
  readonly upper: string;
  readonly start: number;
  readonly end: number;
  /** Для строковых литералов: встретилась ли закрывающая кавычка. */
  readonly closed?: boolean;
}

const TWO_CHAR_OPERATORS = new Set(['<=', '>=', '<>', '!=']);
const IDENT_START = /[\p{L}_]/u;
const IDENT_PART = /[\p{L}\p{N}_]/u;
const DIGIT = /\d/;

export function tokenizeQuery(text: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    const start = index;
    if (text.startsWith('//', index)) {
      const lineEnd = text.indexOf('\n', index + 2);
      index = lineEnd === -1 ? text.length : lineEnd;
      tokens.push(token('comment', text.slice(start, index), start, index));
      continue;
    }
    if (text.startsWith('/*', index)) {
      const blockEnd = text.indexOf('*/', index + 2);
      index = blockEnd === -1 ? text.length : blockEnd + 2;
      tokens.push(token('comment', text.slice(start, index), start, index));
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
      tokens.push({ ...token('string', raw, start, index), closed });
      continue;
    }
    if (char === '&') {
      let next = index + 1;
      while (next < text.length && IDENT_PART.test(text[next])) {
        next++;
      }
      if (next > index + 1) {
        index = next;
        tokens.push(token('parameter', text.slice(start, index), start, index));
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
      tokens.push(token('number', text.slice(start, index), start, index));
      continue;
    }
    if (IDENT_START.test(char)) {
      let next = index + 1;
      while (next < text.length && IDENT_PART.test(text[next])) {
        next++;
      }
      index = next;
      tokens.push(token('word', text.slice(start, index), start, index));
      continue;
    }
    const pair = text.slice(index, index + 2);
    index += TWO_CHAR_OPERATORS.has(pair) ? 2 : 1;
    tokens.push(token('symbol', text.slice(start, index), start, index));
  }
  return tokens;
}

function token(kind: QueryTokenKind, raw: string, start: number, end: number): QueryToken {
  return { kind, raw, upper: raw.toUpperCase(), start, end };
}
