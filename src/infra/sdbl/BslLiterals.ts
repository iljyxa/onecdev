/**
 * Сканирование строковых литералов BSL и кодирование многострочных строк
 * с продолжением через `|`. Чистый модуль: без vscode, fs и path.
 */
import { canonicalQueryKeyword } from '../../domain/query/QueryKeywords';
import { tokenizeQueryStream, type QueryToken } from '../../domain/query/QueryTokenizer';

export interface BslStringLiteral {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly inner: string;
  readonly tokenIndex: number;
}

export interface BslUnclosedLiteral {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly inner: string;
}

export interface BslLexToken {
  readonly kind: 'string' | 'word' | 'symbol';
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly literalIndex?: number;
  readonly upper?: string;
}

export interface BslSourceScan {
  readonly literals: readonly BslStringLiteral[];
  /** Незакрытые строки (до перевода строки без продолжения или до конца файла). */
  readonly unclosed: readonly BslUnclosedLiteral[];
  readonly tokens: readonly BslLexToken[];
}

const BSL_WORD_CHAR = /[\p{L}\p{N}_]/u;

export function scanBslSource(source: string): BslSourceScan {
  const literals: BslStringLiteral[] = [];
  const unclosed: BslUnclosedLiteral[] = [];
  const tokens: BslLexToken[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      const lineEnd = source.indexOf('\n', index + 2);
      index = lineEnd === -1 ? source.length : lineEnd + 1;
      continue;
    }
    if (char === '"') {
      const start = index;
      index++;
      let closed = false;
      while (index < source.length) {
        if (source[index] === '"') {
          if (source[index + 1] === '"') {
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        if (source[index] === '\r' || source[index] === '\n') {
          const continuation = /^\r?\n[ \t]*\|/.exec(source.slice(index));
          if (continuation !== null) {
            index += continuation[0].length;
            continue;
          }
          break;
        }
        index++;
      }
      if (closed) {
        const raw = source.slice(start, index);
        const literalIndex = literals.length;
        const tokenIndex = tokens.length;
        literals.push({ start, end: index, raw, inner: raw.slice(1, -1), tokenIndex });
        tokens.push({ kind: 'string', raw, start, end: index, literalIndex });
      } else {
        const raw = source.slice(start, index);
        unclosed.push({ start, end: index, raw, inner: raw.slice(1) });
      }
      continue;
    }
    if (BSL_WORD_CHAR.test(char)) {
      let end = index + 1;
      while (end < source.length && BSL_WORD_CHAR.test(source[end])) {
        end++;
      }
      const raw = source.slice(index, end);
      tokens.push({ kind: 'word', raw, upper: raw.toUpperCase(), start: index, end });
      index = end;
      continue;
    }
    tokens.push({ kind: 'symbol', raw: char, start: index, end: index + 1 });
    index++;
  }
  return { literals, unclosed, tokens };
}

export function decodeBslString(inner: string): string {
  return inner.replace(/\r?\n[ \t]*\|/g, '\n').replace(/""/g, '"');
}

export function encodeBslStringLiteral(text: string, indent: string, eol: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/"/g, '""'));
  if (lines.length === 1) {
    return `"${lines[0]}"`;
  }
  return `"${lines.map((line, index) => (index === 0 ? line : `${indent}|${line}`)).join(eol)}"`;
}

export function detectSourceEol(source: string): string {
  return source.includes('\r\n') ? '\r\n' : '\n';
}

export function lineIndentAt(source: string, offset: number): string {
  const lineStart = offset <= 0 ? 0 : source.lastIndexOf('\n', offset - 1) + 1;
  let end = lineStart;
  while (end < source.length && (source[end] === ' ' || source[end] === '\t')) {
    end++;
  }
  return source.slice(lineStart, end);
}

/** Конкатенация литерала с соседним выражением через `+` (в том числе в скобках). */
export function isBslLiteralConcatenated(scan: BslSourceScan, literal: BslStringLiteral): boolean {
  const index = literal.tokenIndex;
  let before = index - 1;
  while (before >= 0 && scan.tokens[before].raw === '(') {
    before--;
  }
  if (before >= 0 && scan.tokens[before].raw === '+') {
    return true;
  }
  let after = index + 1;
  while (after < scan.tokens.length && scan.tokens[after].raw === ')') {
    after++;
  }
  return after < scan.tokens.length && scan.tokens[after].raw === '+';
}

/**
 * Небезопасные границы литерала для форматирования: конкатенация, лишние
 * обёртывающие скобки или незакрытая обёртка после литерала.
 */
export function isBslLiteralBoundaryUnsafe(scan: BslSourceScan, literal: BslStringLiteral): boolean {
  if (isBslLiteralConcatenated(scan, literal)) {
    return true;
  }
  const index = literal.tokenIndex;
  let wrappers = 0;
  let before = index - 1;
  while (before >= 0 && scan.tokens[before].raw === '(') {
    wrappers++;
    before--;
  }
  let remaining = wrappers;
  for (let after = index + 1; after < scan.tokens.length; after++) {
    const raw = scan.tokens[after].raw;
    if (raw === ')') {
      remaining--;
      continue;
    }
    return remaining !== 0 || raw === '+';
  }
  return remaining !== 0;
}

/** Литерал передан аргументом в `СтрШаблон(...)`. */
export function isBslStringTemplateCall(scan: BslSourceScan, literal: BslStringLiteral): boolean {
  let index = literal.tokenIndex - 1;
  while (index >= 0 && scan.tokens[index].raw === '(') {
    index--;
  }
  return index >= 0 && scan.tokens[index].kind === 'word' && scan.tokens[index].upper === 'СТРШАБЛОН';
}

function isOperandToken(token: QueryToken | undefined): boolean {
  if (token === undefined) {
    return false;
  }
  if (token.kind === 'number' || token.kind === 'string' || token.kind === 'parameter') {
    return true;
  }
  if (token.kind === 'symbol') {
    return token.raw === ')';
  }
  return canonicalQueryKeyword(token.raw) === undefined;
}

function decodeQueryStringToken(token: QueryToken): string {
  const raw = token.raw;
  const quote = raw[0];
  const inner = token.closed === false ? raw.slice(1) : raw.slice(1, -1);
  return inner.split(quote + quote).join(quote);
}

/**
 * В тексте запроса есть плейсхолдеры шаблона `%1`, `%2`, ... Оператор
 * взятия остатка `%` отличается по контексту: после операнда (числа, имени,
 * строки, параметра или `)`) это бинарный оператор, а не плейсхолдер.
 * Комментарии лексер отбрасывает, поэтому `// %1` не срабатывает.
 * Строковые токены запроса раскрываются и проверяются тем же правилом:
 * `"%1"` — плейсхолдер внутри кавычек, а `"5 %2"` — текст с бинарным `%`.
 */
export function hasBslQueryPlaceholders(queryText: string): boolean {
  const pending = [queryText];
  while (pending.length > 0) {
    const text = pending[pending.length - 1];
    pending.length -= 1;
    const tokens = tokenizeQueryStream(text).tokens;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.kind === 'string') {
        pending.push(decodeQueryStringToken(token));
        continue;
      }
      if (token.kind !== 'symbol' || token.raw !== '%') {
        continue;
      }
      const next: QueryToken | undefined =
        index + 1 < tokens.length ? tokens[index + 1] : undefined;
      if (next?.kind !== 'number' || next.start !== token.end) {
        continue;
      }
      if (isOperandToken(tokens[index - 1])) {
        continue;
      }
      return true;
    }
  }
  return false;
}
