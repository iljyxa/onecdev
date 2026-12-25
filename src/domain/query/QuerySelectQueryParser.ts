/**
 * Разбор одиночного запроса ВЫБРАТЬ: ветви, список выбора, объединения.
 * Источники, соединения, сортировка и итоги вынесены в базовый
 * SelectQueryStructureParser. Чистый домен: без vscode/fs/path.
 */
import type {
  QueryComment,
  QueryExpression,
  QueryForUpdate,
  QueryForUpdateTable,
  QueryFromClause,
  QueryJoin,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectNestedField,
  QuerySelectQuery,
  QueryTopClause,
  QueryUnionBranch,
} from './QueryModel';
import {
  appendExpressionComments,
  appendQueryPreTotalsComments,
  appendQueryTrailingComments,
  appendSelectItemTrailingComments,
  appendSourceComments,
  prependSourceComments,
} from './QueryDocumentComments';
import type {
  ParsedRange,
  QueryExpressionParserHost,
} from './QueryExpressionParser';
import { isReservedAliasWord } from './QueryKeywords';
import type { QueryToken } from './QueryTokenizer';
import {
  CLAUSE_STOP,
  CLAUSE_STOP_COMMA,
  SELECT_LIST_BOUNDARY_KEYWORDS,
  applyPrepend,
  commentsOf,
  fail,
  keywordOf,
  QuerySyntaxFailure,
  type SelectQueryParseResult,
} from './QuerySelectParserShared';
import { SelectQueryStructureParser } from './QuerySelectStructureParser';

export {
  MAX_QUERY_DEPTH,
  type SelectQueryParserOptions,
  type SelectQueryParseResult,
} from './QuerySelectParserShared';

interface BranchResult {
  readonly branch: QuerySelectBranch;
  readonly into?: string;
}

interface NestedSelectParse {
  readonly expression: QueryExpression;
  readonly nestedFields: readonly QuerySelectNestedField[];
  readonly next: number;
}

const SELECT_ITEM_END_SYMBOLS: ReadonlySet<string> = new Set(['.', ',', ';', ')']);

export class QuerySubqueryHost implements QueryExpressionParserHost {
  parseSubquery(
    tokens: readonly QueryToken[],
    openParenIndex: number
  ): ParsedRange<QuerySelectQuery> {
    const parser = new SelectQueryParser(tokens, new QuerySubqueryHost(), openParenIndex + 1, {
      allowInto: false,
      captureHeadComments: true,
    });
    const parsed = parser.parse();
    if (!parsed.ok) {
      const kind = parsed.kind === 'unsupported' ? 'unsupported' : undefined;
      return { ok: false, reason: parsed.reason, kind };
    }
    const closeIndex = parsed.next;
    const closeToken = closeIndex < tokens.length ? tokens[closeIndex] : undefined;
    if (closeToken?.raw !== ')') {
      return { ok: false, reason: 'Не закрыта скобка подзапроса.' };
    }
    const closeComments = commentsOf(closeToken);
    const query = appendQueryTrailingComments(parsed.query, closeComments);
    return { ok: true, value: query, next: parsed.next + 1 };
  }
}

export class SelectQueryParser extends SelectQueryStructureParser {
  parse(): SelectQueryParseResult {
    try {
      const result = this.parseQuery();
      return {
        ok: true,
        query: result.query,
        ...(result.into === undefined ? {} : { into: result.into }),
        ...(result.indexBy === undefined ? {} : { indexBy: result.indexBy }),
        next: this.index,
      };
    } catch (error) {
      if (error instanceof QuerySyntaxFailure) {
        return error.kind === 'unsupported'
          ? { ok: false, reason: error.reason, kind: 'unsupported' }
          : { ok: false, reason: error.reason };
      }
      throw error;
    }
  }

  protected createSubqueryParser(start: number): SelectQueryParseResult {
    return new SelectQueryParser(this.tokens, new QuerySubqueryHost(), start, {
      allowInto: false,
      captureHeadComments: true,
    }).parse();
  }

  private parseQuery(): {
    query: QuerySelectQuery;
    into?: string;
    indexBy?: readonly QueryExpression[];
  } {
    const headResult = this.parseBranch(
      this.options.allowInto,
      this.options.captureHeadComments
    );
    const unions: QueryUnionBranch[] = [];
    while (this.isKeywordHere('ОБЪЕДИНИТЬ')) {
      const unionToken = this.current();
      const unionComments = commentsOf(unionToken);
      this.index++;
      let all = false;
      if (this.isKeywordHere('ВСЕ')) {
        const allToken = this.current();
        unionComments.push(...commentsOf(allToken));
        this.index++;
        all = true;
      }
      const unionBranch = this.parseBranch(false, true);
      unions.push({
        all,
        branch: unionBranch.branch,
        ...(unionComments.length === 0 ? {} : { comments: unionComments }),
      });
    }

    let query: QuerySelectQuery = {
      head: headResult.branch,
      unions,
      orderBy: [],
      autoOrder: false,
    };

    if (this.isKeywordHere('УПОРЯДОЧИТЬ')) {
      const orderBy = this.parseOrderBy();
      query = { ...query, orderBy };
    }

    if (this.isKeywordHere('АВТОУПОРЯДОЧИВАНИЕ')) {
      const autoToken = this.current();
      query = appendQueryPreTotalsComments(query, commentsOf(autoToken));
      this.index++;
      query = { ...query, autoOrder: true };
    }

    if (this.isKeywordHere('ИТОГИ')) {
      const totals = this.parseTotals();
      query = { ...query, totals };
    }

    let indexBy: readonly QueryExpression[] | undefined;
    if (this.isKeywordHere('ИНДЕКСИРОВАТЬ')) {
      if (headResult.into === undefined) {
        throw fail('ИНДЕКСИРОВАТЬ ПО допустимо только в инструкции с ПОМЕСТИТЬ.');
      }
      indexBy = this.parseIndexBy();
    }

    if (this.isKeywordHere('ДЛЯ')) {
      query = { ...query, forUpdate: this.parseForUpdate() };
    }

    const leftover = this.currentKeyword();
    if (leftover === 'ОБЪЕДИНИТЬ') {
      throw fail('ОБЪЕДИНИТЬ должно идти до УПОРЯДОЧИТЬ ПО, АВТОУПОРЯДОЧИВАНИЕ и ИТОГИ.');
    }
    if (leftover === 'УПОРЯДОЧИТЬ') {
      throw fail('УПОРЯДОЧИТЬ ПО должно идти после всех ветвей ОБЪЕДИНИТЬ и до ИТОГИ.');
    }
    if (leftover === 'АВТОУПОРЯДОЧИВАНИЕ') {
      throw fail('АВТОУПОРЯДОЧИВАНИЕ указано повторно или в неверном месте.');
    }
    if (leftover === 'ИТОГИ') {
      throw fail('ИТОГИ указаны повторно или в неверном месте.');
    }
    if (leftover === 'ИНДЕКСИРОВАТЬ') {
      throw fail('ИНДЕКСИРОВАТЬ ПО должно идти до ДЛЯ ИЗМЕНЕНИЯ.');
    }
    if (leftover === 'ДЛЯ') {
      throw fail('ДЛЯ ИЗМЕНЕНИЯ указано повторно или в неверном месте.');
    }

    return {
      query,
      ...(headResult.into === undefined ? {} : { into: headResult.into }),
      ...(indexBy === undefined ? {} : { indexBy }),
    };
  }

  private parseForUpdate(): QueryForUpdate {
    const clauseComments = commentsOf(this.current());
    this.index++;
    if (!this.isKeywordHere('ИЗМЕНЕНИЯ')) {
      throw fail('после ДЛЯ ожидается ИЗМЕНЕНИЯ.');
    }
    clauseComments.push(...commentsOf(this.current()));
    this.index++;
    const tables: QueryForUpdateTable[] = [];
    if (this.currentRaw() === ',') {
      throw fail('после ДЛЯ ИЗМЕНЕНИЯ ожидается имя таблицы.');
    }
    if (this.canStartForUpdateTable()) {
      for (;;) {
        tables.push(this.parseForUpdateTable());
        const separator = this.current();
        if (separator?.raw !== ',') {
          break;
        }
        const commaComments = commentsOf(separator);
        if (commaComments.length > 0) {
          const last = tables[tables.length - 1];
          tables[tables.length - 1] = {
            ...last,
            comments: [...(last.comments ?? []), ...commaComments],
          };
        }
        this.index++;
        if (!this.canStartForUpdateTable()) {
          throw fail('после ДЛЯ ИЗМЕНЕНИЯ ожидается имя таблицы.');
        }
      }
    }
    return {
      tables,
      ...(clauseComments.length === 0 ? {} : { comments: clauseComments }),
    };
  }

  private canStartForUpdateTable(): boolean {
    const token = this.current();
    if (token?.kind !== 'word') {
      return false;
    }
    const keyword = keywordOf(token);
    return keyword === undefined || !CLAUSE_STOP.keywords.has(keyword);
  }

  private parseForUpdateTable(): QueryForUpdateTable {
    const first = this.current();
    if (
      first?.kind !== 'word' ||
      isReservedAliasWord(first.raw)
    ) {
      throw fail('после ДЛЯ ИЗМЕНЕНИЯ ожидается имя таблицы.');
    }
    const comments = commentsOf(first);
    const parts = [first.raw];
    this.index++;
    while (this.currentRaw() === '.') {
      const dot = this.current();
      comments.push(...commentsOf(dot));
      this.index++;
      const part = this.current();
      if (part?.kind !== 'word') {
        throw fail('ожидается имя части таблицы после точки.');
      }
      comments.push(...commentsOf(part));
      parts.push(part.raw);
      this.index++;
    }
    return {
      name: parts.join('.'),
      ...(comments.length === 0 ? {} : { comments }),
    };
  }

  private parseIndexBy(): readonly QueryExpression[] {
    const keywordComments = commentsOf(this.current());
    this.index++;
    if (!this.isKeywordHere('ПО')) {
      throw fail('после ИНДЕКСИРОВАТЬ ожидается ПО.');
    }
    keywordComments.push(...commentsOf(this.current()));
    this.index++;
    return this.parseExpressionList(
      CLAUSE_STOP_COMMA,
      'Пустой список индексирования.',
      'Пустое поле индексирования.',
      keywordComments
    );
  }

  private parseBranch(allowInto: boolean, captureHeadComments: boolean): BranchResult {
    const selectToken = this.current();
    if (keywordOf(selectToken) !== 'ВЫБРАТЬ') {
      throw fail(
        selectToken === undefined
          ? 'Ожидается ВЫБРАТЬ.'
          : `Ожидается ВЫБРАТЬ, найдено «${selectToken.raw}».`
      );
    }
    const branchComments = captureHeadComments ? commentsOf(selectToken) : [];
    this.index++;

    let deferredSelectComments: QueryComment[] = [];
    // Порядок модификаторов платформы: РАЗРЕШЕННЫЕ, РАЗЛИЧНЫЕ, ПЕРВЫЕ.
    let allowed = false;
    if (this.isModifierHere('РАЗРЕШЕННЫЕ')) {
      deferredSelectComments.push(...commentsOf(this.current()));
      this.index++;
      allowed = true;
    }
    let distinct = false;
    if (this.isModifierHere('РАЗЛИЧНЫЕ')) {
      deferredSelectComments.push(...commentsOf(this.current()));
      this.index++;
      distinct = true;
    }
    if (this.isModifierHere('РАЗРЕШЕННЫЕ')) {
      throw fail('РАЗРЕШЕННЫЕ должно идти до РАЗЛИЧНЫЕ и ПЕРВЫЕ.');
    }

    let top: QueryTopClause | undefined;
    if (this.isModifierHere('ПЕРВЫЕ')) {
      deferredSelectComments.push(...commentsOf(this.current()));
      this.index++;
      const countToken = this.current();
      if (
        countToken === undefined ||
        (countToken.kind !== 'number' && countToken.kind !== 'parameter')
      ) {
        throw fail('после ПЕРВЫЕ ожидается число.');
      }
      deferredSelectComments.push(...commentsOf(countToken));
      this.index++;
      top = {
        count: countToken.raw,
        ...(deferredSelectComments.length === 0
          ? {}
          : { comments: deferredSelectComments }),
      };
      deferredSelectComments = [];
    }
    if (this.isModifierHere('РАЗРЕШЕННЫЕ')) {
      throw fail('РАЗРЕШЕННЫЕ должно идти до РАЗЛИЧНЫЕ и ПЕРВЫЕ.');
    }

    const selectItems: QuerySelectItem[] = [];
    if (this.isSelectListEnd()) {
      throw fail('Пустой список выбора.');
    }
    let pendingItemComments = deferredSelectComments;
    for (;;) {
      selectItems.push(this.parseSelectItem(pendingItemComments));
      if (this.currentRaw() === ',') {
        const commaToken = this.current();
        pendingItemComments = commentsOf(commaToken);
        this.index++;
        if (this.isSelectListEnd()) {
          throw fail('Пустое поле списка выбора.');
        }
        continue;
      }
      break;
    }

    let into: string | undefined;
    if (this.isKeywordHere('ПОМЕСТИТЬ')) {
      if (!allowInto) {
        throw fail('ПОМЕСТИТЬ допустимо только в первой ветви инструкции ВЫБРАТЬ.');
      }
      const intoComments = commentsOf(this.current());
      this.index++;
      const nameToken = this.current();
      if (
        nameToken?.kind !== 'word' ||
        isReservedAliasWord(nameToken.raw)
      ) {
        throw fail('после ПОМЕСТИТЬ ожидается имя временной таблицы.');
      }
      intoComments.push(...commentsOf(nameToken));
      this.index++;
      const lastSelectItem = selectItems[selectItems.length - 1];
      selectItems[selectItems.length - 1] =
        appendSelectItemTrailingComments(lastSelectItem, intoComments);
      into = nameToken.raw;
    }

    let from: QueryFromClause | null = null;
    if (this.isKeywordHere('ИЗ')) {
      const fromComments = commentsOf(this.current());
      this.index++;
      let source = this.parseSource();
      source = prependSourceComments(source, fromComments);
      const joins: QueryJoin[] = [];
      while (this.isJoinStart() || this.currentRaw() === ',') {
        if (this.isJoinStart()) {
          joins.push(this.parseJoin());
          continue;
        }
        // Запятая перечисляет источник в ИЗ (декартово произведение). Комментарий
        // перед запятой относится к хвосту предыдущего источника, после запятой —
        // к ведущим комментариям следующего (их забирает parseSource).
        const commaComments = commentsOf(this.current());
        this.index++;
        const nextSource = this.parseSource();
        if (commaComments.length > 0) {
          if (joins.length === 0) {
            source = appendSourceComments(source, commaComments);
          } else {
            const last = joins[joins.length - 1];
            // После явного соединения хвост фрагмента — это условие ПО,
            // а у cross join условия нет, поэтому комментарий остаётся у источника.
            joins[joins.length - 1] =
              last.kind === 'cross'
                ? { ...last, source: appendSourceComments(last.source, commaComments) }
                : { ...last, condition: appendExpressionComments(last.condition, commaComments) };
          }
        }
        joins.push({ kind: 'cross', source: nextSource });
      }
      from = { source, joins };
    }

    let where: QueryExpression | undefined;
    if (this.isKeywordHere('ГДЕ')) {
      const keywordComments = commentsOf(this.current());
      this.index++;
      const expression = this.parseClauseExpression(CLAUSE_STOP, 'Пустое условие ГДЕ.');
      where = applyPrepend(expression, keywordComments);
    }

    let groupBy: readonly QueryExpression[] = [];
    if (this.isKeywordHere('СГРУППИРОВАТЬ')) {
      const keywordComments = commentsOf(this.current());
      this.index++;
      if (!this.isKeywordHere('ПО')) {
        throw fail('после СГРУППИРОВАТЬ ожидается ПО.');
      }
      keywordComments.push(...commentsOf(this.current()));
      this.index++;
      groupBy = this.parseExpressionList(
        CLAUSE_STOP_COMMA,
        'Пустой список группировки.',
        'Пустое выражение группировки.',
        keywordComments
      );
    }

    let having: QueryExpression | undefined;
    if (this.isKeywordHere('ИМЕЮЩИЕ')) {
      const keywordComments = commentsOf(this.current());
      this.index++;
      const expression = this.parseClauseExpression(
        CLAUSE_STOP,
        'Пустое условие ИМЕЮЩИЕ.'
      );
      having = applyPrepend(expression, keywordComments);
    }

    const branch: QuerySelectBranch = {
      ...(allowed ? { allowed: true } : {}),
      distinct,
      ...(top === undefined ? {} : { top }),
      select: selectItems,
      from,
      ...(where === undefined ? {} : { where }),
      groupBy,
      ...(having === undefined ? {} : { having }),
      ...(branchComments.length === 0 ? {} : { comments: branchComments }),
    };
    return {
      branch,
      ...(into === undefined ? {} : { into }),
    };
  }

  /**
   * Контекстное `РАЗРЕШЕННЫЕ`/`ALLOWED` (и остальные модификаторы заголовка)
   * распознаются только перед началом списка выбора: иначе `ALLOWED.A`,
   * `ALLOWED, 1` или `ALLOWED КАК П` — обычные имена/квалификаторы полей.
   * Цепочка допустимых следующих модификаторов продолжает заголовок, только
   * если после неё действительно начинается элемент списка.
   */
  private isModifierHere(keyword: string): boolean {
    if (!this.isKeywordHere(keyword)) {
      return false;
    }
    let currentKeyword = keyword;
    let cursor = this.index + 1;
    for (;;) {
      const token = this.tokenAt(cursor);
      if (this.canStartSelectItem(token)) {
        return true;
      }
      const nextKeyword = keywordOf(token);
      if (
        nextKeyword === undefined ||
        !(
          (currentKeyword === 'РАЗРЕШЕННЫЕ' &&
            (nextKeyword === 'РАЗЛИЧНЫЕ' || nextKeyword === 'ПЕРВЫЕ')) ||
          (currentKeyword === 'РАЗЛИЧНЫЕ' && nextKeyword === 'ПЕРВЫЕ')
        )
      ) {
        return false;
      }
      currentKeyword = nextKeyword;
      cursor++;
    }
  }

  private canStartSelectItem(token: QueryToken | undefined): boolean {
    if (token === undefined) {
      return false;
    }
    if (token.kind === 'symbol' && SELECT_ITEM_END_SYMBOLS.has(token.raw)) {
      return false;
    }
    const keyword = keywordOf(token);
    return (
      keyword !== 'КАК' &&
      (keyword === undefined || !SELECT_LIST_BOUNDARY_KEYWORDS.has(keyword))
    );
  }

  private isSelectListEnd(): boolean {
    const token = this.current();
    if (token === undefined) {
      return true;
    }
    if (token.kind === 'symbol' && (token.raw === ',' || token.raw === ';' || token.raw === ')')) {
      return true;
    }
    const keyword = keywordOf(token);
    return keyword !== undefined && SELECT_LIST_BOUNDARY_KEYWORDS.has(keyword);
  }

  private parseSelectItem(pendingComments: readonly QueryComment[]): QuerySelectItem {
    const star = this.tryParseStarItem();
    let expression: QueryExpression;
    let nestedFields: readonly QuerySelectNestedField[] | undefined;

    if (star !== undefined) {
      const allComments = [...pendingComments, ...star.comments];
      expression = {
        kind: 'name',
        parts: star.parts,
        ...(allComments.length === 0 ? {} : { comments: allComments }),
      };
    } else {
      const nested = this.tryParseNestedSelectItem();
      if (nested !== undefined) {
        expression = applyPrepend(nested.expression, pendingComments);
        nestedFields = nested.nestedFields;
        this.index = nested.next;
      } else {
        const start = this.index;
        const end = this.scanExpressionEnd(start, CLAUSE_STOP_COMMA);
        if (end === start) {
          throw fail('Пустое поле выбора.');
        }
        expression = this.parseExpressionRangeWithContext(start, end, 'поле выбора');
        this.index = end;
        expression = applyPrepend(expression, pendingComments);
      }
    }

    let alias: string | undefined;
    let aliasComments: readonly QueryComment[] = [];
    if (this.isKeywordHere('КАК')) {
      const gapComments = commentsOf(this.current());
      this.index++;
      const aliasToken = this.current();
      if (aliasToken?.kind !== 'word') {
        throw fail('после КАК ожидается псевдоним.');
      }
      if (isReservedAliasWord(aliasToken.raw)) {
        throw fail(`Недопустимый псевдоним «${aliasToken.raw}».`);
      }
      gapComments.push(...commentsOf(aliasToken));
      this.index++;
      aliasComments = gapComments;
      alias = aliasToken.raw;
    }
    const item: QuerySelectItem = {
      expression,
      ...(nestedFields === undefined ? {} : { nestedFields }),
      ...(alias === undefined ? {} : { alias }),
    };
    return appendSelectItemTrailingComments(item, aliasComments);
  }

  /**
   * Выборка полей вложенной таблицы `Т.Товары.(Поле1, Поле2)`.
   * Парсер выражений не принимает `(` после точки, поэтому путь и список
   * полей разбираются здесь до его вызова. Комментарии пути остаются в
   * выражении-имени, комментарии полей — в самих полях.
   */
  private tryParseNestedSelectItem(): NestedSelectParse | undefined {
    const start = this.index;
    const first = this.tokenAt(start);
    if (first?.kind !== 'word') {
      return undefined;
    }
    const parts = [first.raw];
    const pathComments = commentsOf(first);
    let cursor = start + 1;
    for (;;) {
      const dot = this.tokenAt(cursor);
      if (dot?.raw !== '.') {
        return undefined;
      }
      const next = this.tokenAt(cursor + 1);
      if (next?.kind === 'word') {
        pathComments.push(...commentsOf(dot), ...commentsOf(next));
        parts.push(next.raw);
        cursor += 2;
        continue;
      }
      if (next?.kind === 'symbol' && next.raw === '(') {
        pathComments.push(...commentsOf(dot), ...commentsOf(next));
        cursor += 2;
        const nestedFields = this.parseNestedFieldList(cursor);
        cursor = nestedFields.next;
        return {
          expression: {
            kind: 'name',
            parts,
            ...(pathComments.length === 0 ? {} : { comments: pathComments }),
          },
          nestedFields: nestedFields.fields,
          next: cursor,
        };
      }
      return undefined;
    }
  }

  private parseNestedFieldList(start: number): {
    readonly fields: readonly QuerySelectNestedField[];
    readonly next: number;
  } {
    let cursor = start;
    const fields: QuerySelectNestedField[] = [];
    if (this.tokenAt(cursor)?.raw === ')') {
      throw fail('Пустой список полей вложенной таблицы.');
    }
    let pendingComments: QueryComment[] = [];
    for (;;) {
      const token = this.tokenAt(cursor);
      if (token === undefined) {
        throw fail('Не закрыта скобка полей вложенной таблицы.');
      }
      const fieldComments = [...pendingComments, ...commentsOf(token)];
      let name: string;
      if (token.kind === 'word') {
        name = token.raw;
        cursor++;
      } else if (token.kind === 'symbol' && token.raw === '*') {
        name = '*';
        cursor++;
      } else {
        throw fail(
          fields.length === 0
            ? 'Пустое поле списка полей вложенной таблицы.'
            : 'ожидается имя поля вложенной таблицы.'
        );
      }
      let alias: string | undefined;
      if (keywordOf(this.tokenAt(cursor)) === 'КАК') {
        fieldComments.push(...commentsOf(this.tokenAt(cursor)));
        cursor++;
        const aliasToken = this.tokenAt(cursor);
        if (aliasToken?.kind !== 'word') {
          throw fail('после КАК ожидается псевдоним.');
        }
        if (isReservedAliasWord(aliasToken.raw)) {
          throw fail(`Недопустимый псевдоним «${aliasToken.raw}».`);
        }
        fieldComments.push(...commentsOf(aliasToken));
        cursor++;
        alias = aliasToken.raw;
      }
      fields.push({
        name,
        ...(alias === undefined ? {} : { alias }),
        ...(fieldComments.length === 0 ? {} : { comments: fieldComments }),
      });
      const separator = this.tokenAt(cursor);
      if (separator?.kind === 'symbol' && separator.raw === ',') {
        pendingComments = commentsOf(separator);
        cursor++;
        if (this.tokenAt(cursor)?.raw === ')') {
          throw fail('Пустое поле списка полей вложенной таблицы.');
        }
        continue;
      }
      if (separator?.kind === 'symbol' && separator.raw === ')') {
        const closeComments = commentsOf(separator);
        if (closeComments.length > 0) {
          const last = fields[fields.length - 1];
          fields[fields.length - 1] = {
            ...last,
            comments: [...(last.comments ?? []), ...closeComments],
          };
        }
        cursor++;
        break;
      }
      if (separator === undefined) {
        throw fail('Не закрыта скобка полей вложенной таблицы.');
      }
      throw fail(
        `в списке полей вложенной таблицы ожидается «,» или «)», найдено «${separator.raw}».`
      );
    }
    return { fields, next: cursor };
  }

  private tryParseStarItem():
    | { readonly parts: readonly string[]; readonly comments: readonly QueryComment[] }
    | undefined {
    const start = this.index;
    const first = this.tokens[start];
    const comments: QueryComment[] = [];
    const parts: string[] = [];
    let cursor = start;
    if (first.kind === 'word') {
      comments.push(...commentsOf(first));
      parts.push(first.raw);
      cursor++;
      for (;;) {
        const dot = this.tokenAt(cursor);
        if (dot?.raw !== '.') {
          return undefined;
        }
        const part = this.tokenAt(cursor + 1);
        if (part === undefined) {
          return undefined;
        }
        if (part.raw === '*' && part.kind === 'symbol') {
          comments.push(...commentsOf(dot), ...commentsOf(part));
          parts.push('*');
          cursor += 2;
          break;
        }
        if (part.kind !== 'word') {
          return undefined;
        }
        comments.push(...commentsOf(dot), ...commentsOf(part));
        parts.push(part.raw);
        cursor += 2;
      }
    } else if (first.kind === 'symbol' && first.raw === '*') {
      comments.push(...commentsOf(first));
      parts.push('*');
      cursor++;
    } else {
      return undefined;
    }
    if (!this.isStarItemEnd(this.tokenAt(cursor))) {
      return undefined;
    }
    this.index = cursor;
    return { parts, comments };
  }

  private isStarItemEnd(token: QueryToken | undefined): boolean {
    if (token === undefined) {
      return true;
    }
    if (token.kind === 'symbol' && (token.raw === ',' || token.raw === ';' || token.raw === ')')) {
      return true;
    }
    const keyword = keywordOf(token);
    return (
      keyword === 'КАК' ||
      (keyword !== undefined && SELECT_LIST_BOUNDARY_KEYWORDS.has(keyword))
    );
  }
}
