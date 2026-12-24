/**
 * Разбор документа языка запросов 1С в QueryDocument.
 * Чистый домен: без vscode/fs/path.
 */
import type {
  QueryComment,
  QueryDocument,
  QueryDropStatement,
  QuerySelectQuery,
  QuerySelectStatement,
  QueryStatement,
} from './QueryModel';
import {
  appendExpressionComments,
  appendQueryTrailingComments,
} from './QueryDocumentComments';
import { mapComments } from './QueryExpressionComments';
import {
  parseExpressionRange,
  type QueryExpressionParseResult,
} from './QueryExpressionParser';
import {
  canonicalQueryKeyword,
  isReservedAliasWord,
} from './QueryKeywords';
import {
  MAX_QUERY_DEPTH,
  QuerySubqueryHost,
  SelectQueryParser,
} from './QuerySelectQueryParser';
import {
  tokenizeQueryStream,
  type QueryCommentTrivia,
  type QueryToken,
} from './QueryTokenizer';

export interface QueryParseFailure {
  readonly ok: false;
  readonly kind: 'unsupported' | 'invalid';
  readonly reason: string;
}

export type QueryDocumentParseResult =
  | { readonly ok: true; readonly document: QueryDocument }
  | QueryParseFailure;

function invalid(reason: string): QueryParseFailure {
  return { ok: false, kind: 'invalid', reason };
}

function unsupported(reason: string): QueryParseFailure {
  return { ok: false, kind: 'unsupported', reason };
}

function isUnclosedBlockComment(comment: QueryCommentTrivia): boolean {
  return comment.kind === 'block' && (comment.raw.length < 4 || !comment.raw.endsWith('*/'));
}

/**
 * Глобальные проверки до грамматики: незакрытые строки/комментарии и баланс
 * скобок дают явный отказ раньше, чем рекурсивный парсер выражений.
 */
function precheckTokens(
  tokens: readonly QueryToken[],
  trailingComments: readonly QueryCommentTrivia[]
): QueryParseFailure | undefined {
  for (const token of tokens) {
    if (token.kind === 'string' && token.closed === false) {
      return invalid('Незакрытый строковый литерал.');
    }
  }
  // Незакрытый блочный комментарий лексер дочитывает до конца текста,
  // поэтому он всегда попадает в хвост, а не в leadingComments токена.
  for (const comment of trailingComments) {
    if (isUnclosedBlockComment(comment)) {
      return invalid('Незакрытый блочный комментарий.');
    }
  }
  let depth = 0;
  for (const token of tokens) {
    if (token.kind !== 'symbol') {
      continue;
    }
    if (token.raw === '(') {
      depth++;
      if (depth > MAX_QUERY_DEPTH) {
        return unsupported(`Превышен лимит вложенности запроса (${String(MAX_QUERY_DEPTH)}).`);
      }
    } else if (token.raw === ')') {
      depth--;
      if (depth < 0) {
        return invalid('Несбалансированные скобки: лишняя закрывающая скобка.');
      }
    }
  }
  if (depth !== 0) {
    return invalid('Несбалансированные скобки: не закрыта скобка.');
  }
  return undefined;
}

function commentsOf(token: QueryToken | undefined): QueryComment[] {
  /* c8 ignore next 3 -- защитный guard: вызывается только с токенами после проверки индекса/типа */
  if (token === undefined) {
    return [];
  }
  return mapComments(token.leadingComments);
}

function keywordOf(token: QueryToken | undefined): string | undefined {
  if (token?.kind !== 'word') {
    return undefined;
  }
  return canonicalQueryKeyword(token.raw);
}

function tokenAt(tokens: readonly QueryToken[], index: number): QueryToken | undefined {
  return index < tokens.length ? tokens[index] : undefined;
}

export function parseQueryDocument(source: string): QueryDocumentParseResult {
  const stream = tokenizeQueryStream(source);
  const precheck = precheckTokens(stream.tokens, stream.trailingComments);
  if (precheck !== undefined) {
    return precheck;
  }
  if (stream.tokens.length === 0) {
    return invalid('Текст запроса пуст: нет инструкций.');
  }

  const tokens = stream.tokens;
  const host = new QuerySubqueryHost();
  const statements: QueryStatement[] = [];
  let index = 0;

  while (index < tokens.length) {
    const head = tokens[index];
    if (head.raw === ';') {
      return invalid('Пустая инструкция перед «;».');
    }
    const keyword = keywordOf(head);
    if (keyword === 'ВЫБРАТЬ') {
      const leading = commentsOf(head);
      const parser = new SelectQueryParser(tokens, host, index, {
        allowInto: true,
        captureHeadComments: false,
      });
      const parsed = parser.parse();
      if (!parsed.ok) {
        return invalid(parsed.reason);
      }
      let query: QuerySelectQuery = parsed.query;
      const into = parsed.into;
      if (into !== undefined && query.totals !== undefined) {
        return invalid('ИТОГИ не допускаются в запросе с ПОМЕСТИТЬ.');
      }
      index = parsed.next;
      let terminated = false;
      if (index < tokens.length && tokens[index].raw === ';') {
        const semicolonComments = commentsOf(tokens[index]);
        query = appendQueryTrailingComments(query, semicolonComments);
        terminated = true;
        index++;
      } else if (index < tokens.length) {
        return invalid(
          `Ожидается «;» между инструкциями (найдено «${tokens[index].raw}»).`
        );
      }
      const statement: QuerySelectStatement = {
        kind: 'select',
        ...(into === undefined ? {} : { into }),
        query,
        terminated,
        ...(leading.length === 0 ? {} : { comments: leading }),
      };
      statements.push(statement);
      continue;
    }
    if (keyword === 'УНИЧТОЖИТЬ') {
      const leading = commentsOf(head);
      let cursor = index + 1;
      const first = tokenAt(tokens, cursor);
      if (
        first?.kind !== 'word' ||
        isReservedAliasWord(first.raw)
      ) {
        return invalid('после УНИЧТОЖИТЬ ожидается имя таблицы.');
      }
      const extraComments = commentsOf(first);
      const parts = [first.raw];
      cursor++;
      while (cursor < tokens.length && tokens[cursor].raw === '.') {
        const dotToken = tokens[cursor];
        extraComments.push(...commentsOf(dotToken));
        cursor++;
        const part = tokenAt(tokens, cursor);
        if (part?.kind !== 'word') {
          return invalid('ожидается имя таблицы после точки.');
        }
        extraComments.push(...commentsOf(part));
        parts.push(part.raw);
        cursor++;
      }
      const table = parts.join('.');
      let terminated = false;
      const semicolonComments: QueryComment[] = [];
      if (cursor < tokens.length && tokens[cursor].raw === ';') {
        semicolonComments.push(...commentsOf(tokens[cursor]));
        terminated = true;
        cursor++;
      } else if (cursor < tokens.length) {
        return invalid(
          `Ожидается «;» после инструкции УНИЧТОЖИТЬ (найдено «${tokens[cursor].raw}»).`
        );
      }
      const comments = [...leading, ...extraComments, ...semicolonComments];
      const statement: QueryDropStatement = {
        kind: 'drop',
        table,
        terminated,
        ...(comments.length === 0 ? {} : { comments }),
      };
      statements.push(statement);
      index = cursor;
      continue;
    }
    return invalid(
      `Ожидается ВЫБРАТЬ или УНИЧТОЖИТЬ, найдено «${head.raw}».`
    );
  }

  const trailingComments = mapComments(stream.trailingComments);
  const document: QueryDocument = {
    statements,
    ...(trailingComments.length === 0 ? {} : { trailingComments }),
  };
  return { ok: true, document };
}

export function parseQueryExpression(source: string): QueryExpressionParseResult {
  const stream = tokenizeQueryStream(source);
  const precheck = precheckTokens(stream.tokens, stream.trailingComments);
  if (precheck !== undefined) {
    return { ok: false, reason: precheck.reason };
  }
  if (stream.tokens.length === 0) {
    return { ok: false, reason: 'Пустое выражение.' };
  }
  const host = new QuerySubqueryHost();
  const result = parseExpressionRange(stream.tokens, 0, stream.tokens.length, host);
  if (!result.ok) {
    return result;
  }
  const trailingComments = mapComments(stream.trailingComments);
  if (trailingComments.length === 0) {
    return result;
  }
  return { ok: true, expression: appendExpressionComments(result.expression, trailingComments) };
}
