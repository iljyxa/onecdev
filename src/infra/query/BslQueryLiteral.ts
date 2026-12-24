/**
 * Поиск и замена статического BSL-литерала с текстом запроса 1С.
 * Чистый модуль: без vscode, fs и path.
 */
import type { QueryModel } from '../../domain/query/QueryModel';
import { parseQuery } from '../../domain/query/QueryParser';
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
  | { readonly kind: 'ok'; readonly target: QueryLiteralTarget; readonly model: QueryModel }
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
  if (isBslStringTemplateCall(scan, literal) || hasBslQueryPlaceholders(queryText)) {
    return {
      kind: 'rejected',
      reason: 'Шаблоны и плейсхолдеры (%1, %2, ...) не поддерживаются: текст запроса должен быть статическим.',
    };
  }
  if (!looksLikeQuery(queryText)) {
    if (/^\s*(?:\/\/|\/\*)/.test(queryText)) {
      return {
        kind: 'rejected',
        reason: 'Комментарии в тексте запроса не поддерживаются.',
      };
    }
    return {
      kind: 'not-found',
      reason: 'Строковый литерал не содержит запроса 1С (ожидается ВЫБРАТЬ).',
    };
  }
  const parsed = parseQuery(queryText);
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
    model: parsed.model,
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

function looksLikeQuery(text: string): boolean {
  return /^(?:ВЫБРАТЬ|SELECT)(?![\p{L}\p{N}_])/iu.test(text.trimStart());
}
