/**
 * Поиск и замена статического BSL-литерала с текстом запроса 1С.
 * Чистый модуль: без vscode, fs и path.
 */
import type { QueryDocument } from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { canonicalQueryKeyword } from '../../domain/query/QueryKeywords';
import { tokenizeQueryStream } from '../../domain/query/QueryTokenizer';
import {
  decodeBslString,
  detectSourceEol,
  encodeBslStringLiteral,
  hasBslQueryPlaceholders,
  isBslLiteralConcatenated,
  isBslStringTemplateCall,
  lineIndentAt,
  scanBslSource,
  type BslStringLiteral,
} from '../sdbl/BslLiterals';

export interface QueryLiteralTarget {
  readonly kind: 'literal';
  readonly start: number;
  readonly end: number;
  readonly literalText: string;
  readonly queryText: string;
  readonly indent: string;
  readonly eol: string;
}

export interface QueryInsertionTarget {
  readonly kind: 'insert';
  readonly offset: number;
  readonly indent: string;
  readonly eol: string;
}

export interface QueryTextEdit {
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

export type QueryTargetResult =
  | { readonly kind: 'ok'; readonly target: QueryLiteralTarget; readonly document: QueryDocument }
  | { readonly kind: 'not-found'; readonly reason: string }
  | { readonly kind: 'rejected'; readonly reason: string };

export function createQueryInsertionTarget(source: string, offset: number): QueryInsertionTarget {
  return {
    kind: 'insert',
    offset,
    indent: lineIndentAt(source, offset),
    eol: detectSourceEol(source),
  };
}

export function locateQueryLiteralTarget(source: string, selectionStart: number, selectionEnd: number): QueryTargetResult {
  const scan = scanBslSource(source);
  const from = Math.min(selectionStart, selectionEnd);
  const to = Math.max(selectionStart, selectionEnd);
  let literal: BslStringLiteral | undefined;
  if (from !== to) {
    const candidates = scan.literals.filter((item) => item.start < to && item.end > from);
    if (candidates.length === 0) {
      return { kind: 'not-found', reason: 'Выделение не содержит строкового литерала.' };
    }
    if (candidates.length > 1) {
      return {
        kind: 'rejected',
        reason: 'Выделение содержит несколько строковых литералов — выберите один запрос.',
      };
    }
    literal = candidates[0];
  } else {
    for (const item of scan.literals) {
      if (item.start <= from && from <= item.end) {
        literal = item;
        break;
      }
    }
    if (literal === undefined) {
      return { kind: 'not-found', reason: 'Курсор не находится внутри строкового литерала.' };
    }
  }

  const queryText = decodeBslString(literal.inner);
  if (isBslLiteralConcatenated(scan, literal)) {
    return {
      kind: 'rejected',
      reason: 'Конкатенация строк запроса не поддерживается.',
    };
  }
  if (isBslStringTemplateCall(scan, literal) || hasQueryPlaceholdersOutsideComments(queryText)) {
    return {
      kind: 'rejected',
      reason: 'Шаблоны и плейсхолдеры (%1, %2, ...) не поддерживаются: текст запроса должен быть статическим.',
    };
  }
  const startKeyword = firstQueryKeyword(queryText);
  if (startKeyword !== 'ВЫБРАТЬ' && startKeyword !== 'УНИЧТОЖИТЬ') {
    return {
      kind: 'not-found',
      reason: 'Строковый литерал не содержит запроса 1С (ожидается ВЫБРАТЬ).',
    };
  }
  const parsed = parseQueryDocument(queryText);
  if (!parsed.ok) {
    return { kind: 'rejected', reason: parsed.reason };
  }
  return {
    kind: 'ok',
    target: {
      kind: 'literal',
      start: literal.start,
      end: literal.end,
      literalText: literal.raw,
      queryText,
      indent: lineIndentAt(source, literal.start),
      eol: detectSourceEol(source),
    },
    document: parsed.document,
  };
}

export function renderQueryLiteralEdit(target: QueryLiteralTarget, queryText: string): QueryTextEdit {
  return {
    start: target.start,
    end: target.end,
    newText: encodeBslStringLiteral(queryText, target.indent, target.eol),
  };
}

export function renderQueryInsertion(target: QueryInsertionTarget, queryText: string): QueryTextEdit {
  return {
    start: target.offset,
    end: target.offset,
    newText: encodeBslStringLiteral(queryText, target.indent, target.eol),
  };
}

/**
 * Комментарии и пробелы пропускаются лексером потока: первым значимым словом
 * должен быть глагол запроса. Иначе литерал — обычная строка BSL, не запрос.
 */
function firstQueryKeyword(text: string): string | undefined {
  const tokens = tokenizeQueryStream(text).tokens;
  if (tokens.length === 0) {
    return undefined;
  }
  const first = tokens[0];
  return first.kind === 'word' ? canonicalQueryKeyword(first.raw) : undefined;
}

/**
 * Плейсхолдеры ищем только в значимой части запроса: текст `// %1` —
 * обычный комментарий, и повторное открытие такого литерала не должно
 * отклонять его как шаблон. Содержимое строковых токенов запроса при этом
 * проверяется (`hasBslQueryPlaceholders`), чтобы не пропустить `"%1"`.
 */
function hasQueryPlaceholdersOutsideComments(text: string): boolean {
  const stream = tokenizeQueryStream(text);
  const comments = [
    ...stream.tokens.flatMap((token) => token.leadingComments ?? []),
    ...stream.trailingComments,
  ].sort((left, right) => left.start - right.start);
  if (comments.length === 0) {
    return hasBslQueryPlaceholders(text);
  }
  let cleaned = '';
  let position = 0;
  for (const comment of comments) {
    if (comment.start > position) {
      cleaned += text.slice(position, comment.start);
    }
    cleaned += ' ';
    position = Math.max(position, comment.end);
  }
  cleaned += text.slice(position);
  return hasBslQueryPlaceholders(cleaned);
}
