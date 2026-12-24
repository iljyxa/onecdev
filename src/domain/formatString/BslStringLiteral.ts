/**
 * Поиск/замена строкового литерала BSL для команды конструктора форматной строки.
 * Чистая логика без vscode: работает по тексту документа и смещениям.
 */

export type FormatStringTargetMode = 'literal' | 'callArgument' | 'selection' | 'create';

export interface FormatStringTarget {
  readonly mode: FormatStringTargetMode;
  /** Диапазон замены в тексте документа (включает кавычки литерала). */
  readonly replaceStart: number;
  readonly replaceEnd: number;
  readonly value: string;
}

export interface BslStringLiteralRange {
  readonly start: number;
  readonly end: number;
  /** Смещение первого символа содержимого (после открывающей кавычки). */
  readonly valueStart: number;
  /** Смещение закрывающей кавычки. */
  readonly valueEnd: number;
  /** Декодированное значение литерала. */
  readonly value: string;
}

interface ScannedBslStringLiteral extends BslStringLiteralRange {
  readonly terminated: boolean;
}

function readStringLiteral(source: string, start: number): ScannedBslStringLiteral {
  let i = start + 1;
  let value = '';
  const valueStart = i;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') {
      if (source[i + 1] === '"') {
        value += '"';
        i += 2;
        continue;
      }
      return { start, end: i + 1, valueStart, valueEnd: i, value, terminated: true };
    }
    if (ch === '\r' || ch === '\n') {
      let next = i + 1;
      if (ch === '\r' && source[next] === '\n') {
        next += 1;
      }
      let afterIndent = next;
      while (source[afterIndent] === ' ' || source[afterIndent] === '\t') {
        afterIndent += 1;
      }
      if (source[afterIndent] === '|') {
        value += '\n';
        i = afterIndent + 1;
        continue;
      }
    }
    value += ch;
    i += 1;
  }
  return { start, end: source.length, valueStart, valueEnd: source.length, value, terminated: false };
}

/** Возвращает все строковые литералы BSL вне строчных комментариев. */
export function scanBslStringLiterals(source: string): BslStringLiteralRange[] {
  const literals: BslStringLiteralRange[] = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (source[i] === '"') {
      const literal = readStringLiteral(source, i);
      if (!literal.terminated) {
        break;
      }
      literals.push(literal);
      i = literal.end;
      continue;
    }
    i += 1;
  }
  return literals;
}

/** Кодирует значение в строковый литерал BSL с удвоением кавычек и `|` в многострочном. */
export function encodeBslStringLiteral(value: string, eol = '\n'): string {
  const normalized = value.replace(/\r\n?/g, '\n').replace(/"/g, '""');
  if (!normalized.includes('\n')) {
    return `"${normalized}"`;
  }
  return `"${normalized.split('\n').join(`${eol}|`)}"`;
}

function readCalleeName(source: string, parenIndex: number): string {
  let i = parenIndex - 1;
  while (i >= 0 && /\s/.test(source[i])) {
    i -= 1;
  }
  const end = i + 1;
  while (i >= 0 && /[\p{L}\p{N}_]/u.test(source[i])) {
    i -= 1;
  }
  return source.slice(i + 1, end).toLowerCase();
}

function isFormatCallSecondArgument(source: string, targetStart: number): boolean {
  const stack: { callee: string; commas: number }[] = [];
  let i = 0;
  while (i < targetStart) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      while (source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      // До целевого литерала все строки завершены: иначе сканер не нашёл бы его.
      const literal = readStringLiteral(source, i);
      i = literal.end;
      continue;
    }
    if (ch === '(') {
      stack.push({ callee: readCalleeName(source, i), commas: 0 });
      i += 1;
      continue;
    }
    if (ch === ',') {
      if (stack.length > 0) {
        stack[stack.length - 1].commas += 1;
      }
      i += 1;
      continue;
    }
    if (ch === ')') {
      stack.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
  if (stack.length === 0) {
    return false;
  }
  const top = stack[stack.length - 1];
  return (top.callee === 'формат' || top.callee === 'format') && top.commas === 1;
}

function targetForLiteral(source: string, literal: BslStringLiteralRange): FormatStringTarget {
  const inFormatCall = isFormatCallSecondArgument(source, literal.start);
  return {
    mode: inFormatCall ? 'callArgument' : 'literal',
    replaceStart: literal.start,
    replaceEnd: literal.end,
    value: literal.value,
  };
}

/** Находит литерал/выделение или позицию вставки для команды конструктора. */
export function findFormatStringTarget(
  source: string,
  selectionStart: number,
  selectionEnd: number
): FormatStringTarget {
  const literals = scanBslStringLiterals(source);
  if (selectionStart !== selectionEnd) {
    const containing = literals.find((literal) =>
      literal.start < selectionStart && literal.end > selectionStart
    );
    const overlapping = containing ?? literals.find((literal) =>
      literal.start < selectionEnd && literal.end > selectionStart
    );
    if (overlapping) {
      return targetForLiteral(source, overlapping);
    }
    const selectedText = source.slice(selectionStart, selectionEnd);
    if (selectedText.trim() !== '') {
      return { mode: 'selection', replaceStart: selectionStart, replaceEnd: selectionEnd, value: selectedText };
    }
    return { mode: 'create', replaceStart: selectionStart, replaceEnd: selectionStart, value: '' };
  }
  const current = literals.find((literal) => literal.start < selectionStart && literal.end > selectionStart);
  if (current) {
    return targetForLiteral(source, current);
  }
  return { mode: 'create', replaceStart: selectionStart, replaceEnd: selectionStart, value: '' };
}
