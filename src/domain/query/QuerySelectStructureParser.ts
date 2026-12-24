/**
 * Разбор источников, соединений, сортировки и итогов запроса ВЫБРАТЬ.
 * Вынесено из SelectQueryParser, чтобы грамматика источников и секций
 * читалась отдельно от разбора ветвей и списка выбора.
 * Чистый домен: без vscode/fs/path.
 */
import type {
  QueryComment,
  QueryExpression,
  QueryJoin,
  QueryJoinKind,
  QueryOrderItem,
  QuerySortDirection,
  QuerySource,
  QuerySubquerySource,
  QueryTableSource,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
} from './QueryModel';
import {
  appendExpressionComments,
  appendQueryTrailingComments,
  appendTableSourceComments,
} from './QueryDocumentComments';
import { prependComments } from './QueryExpressionComments';
import {
  parseExpressionRange,
  type QueryExpressionParserHost,
} from './QueryExpressionParser';
import {
  canonicalAggregateName,
  canonicalQueryKeyword,
  isReservedAliasWord,
  joinKindByKeywords,
  sortDirectionByKeyword,
} from './QueryKeywords';
import type { QueryToken } from './QueryTokenizer';
import {
  CLAUSE_STOP_COMMA,
  JOIN_KEYWORDS,
  NO_KEYWORD_STOP_COMMA,
  TOTALS_GROUP_STOP,
  applyPrepend,
  commentsOf,
  fail,
  keywordOf,
  type SelectQueryParseResult,
  type SelectQueryParserOptions,
  type StopRules,
} from './QuerySelectParserShared';

interface RequiredAliasResult {
  readonly alias: string;
  readonly comments: readonly QueryComment[];
}

interface AliasResult {
  readonly alias?: string;
  readonly comments: QueryComment[];
}

export abstract class SelectQueryStructureParser {
  protected index: number;

  constructor(
    protected readonly tokens: readonly QueryToken[],
    protected readonly host: QueryExpressionParserHost,
    start: number,
    protected readonly options: SelectQueryParserOptions
  ) {
    this.index = start;
  }

  protected abstract createSubqueryParser(start: number): SelectQueryParseResult;

  protected current(): QueryToken | undefined {
    return this.tokenAt(this.index);
  }

  protected tokenAt(index: number): QueryToken | undefined {
    return index < this.tokens.length ? this.tokens[index] : undefined;
  }

  protected currentRaw(): string | undefined {
    return this.current()?.raw;
  }

  protected currentKeyword(): string | undefined {
    return keywordOf(this.current());
  }

  protected isKeywordHere(keyword: string): boolean {
    return this.currentKeyword() === keyword;
  }

  protected parseExpressionList(
    stop: StopRules,
    emptyListMessage: string,
    emptyItemMessage: string,
    prefixComments: readonly QueryComment[]
  ): readonly QueryExpression[] {
    const items: QueryExpression[] = [];
    let pending = [...prefixComments];
    for (;;) {
      const start = this.index;
      const end = this.scanExpressionEnd(start, stop);
      if (end === start) {
        throw fail(items.length === 0 ? emptyListMessage : emptyItemMessage);
      }
      const expression = this.parseExpressionRangeWithContext(start, end, 'список выражений');
      this.index = end;
      items.push(applyPrepend(expression, pending));
      if (this.currentRaw() !== ',') {
        break;
      }
      pending = commentsOf(this.current());
      this.index++;
    }
    return items;
  }

  protected parseClauseExpression(stop: StopRules, emptyMessage: string): QueryExpression {
    const start = this.index;
    const end = this.scanExpressionEnd(start, stop);
    if (end === start) {
      throw fail(emptyMessage);
    }
    const expression = this.parseExpressionRangeWithContext(start, end, 'условие');
    this.index = end;
    return expression;
  }

  protected parseExpressionRangeWithContext(
    start: number,
    end: number,
    context: string
  ): QueryExpression {
    const parsed = parseExpressionRange(this.tokens, start, end, this.host);
    if (!parsed.ok) {
      throw fail(`Ошибка в выражении (${context}): ${parsed.reason}`);
    }
    return parsed.expression;
  }

  protected scanExpressionEnd(start: number, stop: StopRules): number {
    let index = start;
    let depth = 0;
    while (index < this.tokens.length) {
      const token = this.tokens[index];
      if (depth === 0 && token.kind === 'symbol') {
        if (token.raw === ')' || token.raw === ';') {
          break;
        }
        if (stop.comma && token.raw === ',') {
          break;
        }
      }
      if (token.raw === '(') {
        depth++;
        index++;
        continue;
      }
      if (token.raw === ')') {
        depth--;
        index++;
        continue;
      }
      if (depth === 0) {
        const keyword = keywordOf(token);
        const previous = index > 0 ? this.tokens[index - 1] : undefined;
        const afterDot = previous?.raw === '.';
        if (keyword !== undefined && !afterDot && stop.keywords.has(keyword)) {
          break;
        }
        if (stop.extra !== undefined && !afterDot && stop.extra(token, previous)) {
          break;
        }
      }
      index++;
    }
    return index;
  }

  protected parseSource(): QuerySource {
    const token = this.current();
    if (token === undefined) {
      throw fail('ожидается источник данных.');
    }
    if (token.kind === 'symbol' && token.raw === '(') {
      return this.parseSubquerySource();
    }
    return this.parseTableSource(token);
  }

  protected parseSubquerySource(): QuerySubquerySource {
    const openToken = this.current();
    const sourceComments = commentsOf(openToken);
    this.index++;
    const parsed = this.createSubqueryParser(this.index);
    if (!parsed.ok) {
      throw fail(parsed.reason);
    }
    this.index = parsed.next;
    const closeToken = this.current();
    if (closeToken?.raw !== ')') {
      throw fail('Не закрыта скобка подзапроса.');
    }
    let query = appendQueryTrailingComments(parsed.query, commentsOf(closeToken));
    this.index++;
    const aliasResult = this.parseRequiredAlias(
      'Подзапрос в ИЗ требует псевдоним (КАК имя)'
    );
    query = appendQueryTrailingComments(query, aliasResult.comments);
    return {
      kind: 'subquery',
      query,
      alias: aliasResult.alias,
      ...(sourceComments.length === 0 ? {} : { comments: sourceComments }),
    };
  }

  protected parseTableSource(first: QueryToken): QueryTableSource {
    if (first.kind !== 'word' || isReservedAliasWord(first.raw)) {
      throw fail('ожидается имя таблицы-источника.');
    }
    const comments = commentsOf(first);
    const parts = [first.raw];
    this.index++;
    while (this.currentRaw() === '.') {
      const dotToken = this.current();
      comments.push(...commentsOf(dotToken));
      this.index++;
      const part = this.current();
      if (part?.kind !== 'word') {
        throw fail('ожидается имя части таблицы после точки.');
      }
      comments.push(...commentsOf(part));
      parts.push(part.raw);
      this.index++;
    }
    let source: QueryTableSource = {
      kind: 'table',
      table: parts.join('.'),
      ...(comments.length === 0 ? {} : { comments }),
    };

    if (this.currentRaw() === '(') {
      source = this.parseTableParameters(source);
    }

    const aliasResult = this.parseOptionalAlias();
    if (aliasResult.comments.length > 0) {
      source = appendTableSourceComments(source, aliasResult.comments);
    }
    if (aliasResult.alias !== undefined) {
      source = { ...source, alias: aliasResult.alias };
    }
    return source;
  }

  protected parseTableParameters(source: QueryTableSource): QueryTableSource {
    const openToken = this.current();
    let pendingComments = commentsOf(openToken);
    this.index++;
    const parameters: QueryExpression[] = [];
    if (this.currentRaw() === ')') {
      const closeToken = this.current();
      const extra = [...pendingComments, ...commentsOf(closeToken)];
      this.index++;
      const comments = [...(source.comments ?? []), ...extra];
      return {
        ...source,
        parameters,
        ...(comments.length === 0 ? {} : { comments }),
      };
    }
    for (;;) {
      const start = this.index;
      const end = this.scanExpressionEnd(start, CLAUSE_STOP_COMMA);
      if (end === start) {
        throw fail('Пустой параметр таблицы.');
      }
      let expression = this.parseExpressionRangeWithContext(start, end, 'параметр таблицы');
      this.index = end;
      if (pendingComments.length > 0) {
        expression = prependComments(expression, pendingComments);
      }
      parameters.push(expression);
      if (this.currentRaw() === ',') {
        pendingComments = commentsOf(this.current());
        this.index++;
        continue;
      }
      if (this.currentRaw() !== ')') {
        throw fail('Не закрыта скобка параметров таблицы.');
      }
      const closeToken = this.tokens[this.index];
      const closeComments = commentsOf(closeToken);
      if (closeComments.length > 0) {
        const last = parameters[parameters.length - 1];
        parameters[parameters.length - 1] = appendExpressionComments(last, closeComments);
      }
      this.index++;
      break;
    }
    return { ...source, parameters };
  }

  protected parseRequiredAlias(message: string): RequiredAliasResult {
    const result = this.parseOptionalAlias();
    if (result.alias === undefined) {
      throw fail(`${message}.`);
    }
    return { alias: result.alias, comments: result.comments };
  }

  protected parseOptionalAlias(): AliasResult {
    if (!this.isKeywordHere('КАК')) {
      // В 1С псевдоним источника можно опустить: «ИЗ Справочник.Т КАК Т»
      // и «ИЗ Справочник.Т Т» равнозначны; зарезервированные слова началом
      // псевдонима не являются и остаются ключевыми словами секции.
      const implicit = this.current();
      if (implicit?.kind === 'word' && !isReservedAliasWord(implicit.raw)) {
        this.index++;
        return { alias: implicit.raw, comments: commentsOf(implicit) };
      }
      return { comments: [] };
    }
    const comments = commentsOf(this.current());
    this.index++;
    const aliasToken = this.current();
    if (aliasToken?.kind !== 'word') {
      throw fail('после КАК ожидается псевдоним.');
    }
    if (isReservedAliasWord(aliasToken.raw)) {
      throw fail(`Недопустимый псевдоним «${aliasToken.raw}».`);
    }
    comments.push(...commentsOf(aliasToken));
    this.index++;
    return { alias: aliasToken.raw, comments };
  }

  protected isJoinStart(): boolean {
    const keyword = this.currentKeyword();
    return keyword !== undefined && JOIN_KEYWORDS.has(keyword);
  }

  protected parseJoin(): QueryJoin {
    const words: string[] = [];
    const joinComments: QueryComment[] = [];
    let sawJoin = false;
    while (!sawJoin) {
      const token = this.current();
      if (token?.kind !== 'word') {
        throw fail('ожидается слово вида соединения.');
      }
      const keyword = canonicalQueryKeyword(token.raw);
      if (keyword === undefined || !JOIN_KEYWORDS.has(keyword)) {
        throw fail(`неожиданное слово «${token.raw}» в соединении.`);
      }
      joinComments.push(...commentsOf(token));
      words.push(token.raw);
      this.index++;
      if (keyword === 'СОЕДИНЕНИЕ') {
        sawJoin = true;
      } else if (words.length >= 4) {
        throw fail('в соединении ожидается СОЕДИНЕНИЕ.');
      }
    }
    const kind: QueryJoinKind | undefined = joinKindByKeywords(...words);
    if (kind === undefined) {
      throw fail('некорректный вид соединения.');
    }
    const source = this.parseSource();
    if (!this.isKeywordHere('ПО')) {
      throw fail('после источника соединения ожидается ПО.');
    }
    const onComments = commentsOf(this.current());
    this.index++;
    const start = this.index;
    // Запятая на верхнем уровне завершает условие ПО и начинает
    // следующий источник (cross join), как и в списке ИЗ.
    const end = this.scanExpressionEnd(start, CLAUSE_STOP_COMMA);
    if (end === start) {
      throw fail('Пустое условие ПО в соединении.');
    }
    let condition = this.parseExpressionRangeWithContext(start, end, 'условие ПО');
    this.index = end;
    condition = applyPrepend(condition, onComments);
    return {
      kind,
      source,
      condition,
      ...(joinComments.length === 0 ? {} : { comments: joinComments }),
    };
  }

  protected parseOrderBy(): readonly QueryOrderItem[] {
    const prefixComments = commentsOf(this.current());
    this.index++;
    if (!this.isKeywordHere('ПО')) {
      throw fail('после УПОРЯДОЧИТЬ ожидается ПО.');
    }
    prefixComments.push(...commentsOf(this.current()));
    this.index++;
    const items: QueryOrderItem[] = [];
    let pending = prefixComments;
    for (;;) {
      const start = this.index;
      const end = this.scanExpressionEnd(start, CLAUSE_STOP_COMMA);
      if (end === start) {
        throw fail(
          items.length === 0 ? 'Пустой список сортировки.' : 'Пустой элемент сортировки.'
        );
      }
      let expression = this.parseExpressionRangeWithContext(start, end, 'сортировка');
      this.index = end;
      expression = applyPrepend(expression, pending);
      let direction: QuerySortDirection | undefined;
      const directionToken = this.current();
      if (directionToken?.kind === 'word') {
        const parsedDirection = sortDirectionByKeyword(directionToken.raw);
        if (parsedDirection !== undefined) {
          const directionComments = commentsOf(directionToken);
          expression = appendExpressionComments(expression, directionComments);
          direction = parsedDirection;
          this.index++;
        }
      }
      items.push({
        expression,
        ...(direction === undefined ? {} : { direction }),
      });
      if (this.currentRaw() !== ',') {
        break;
      }
      pending = commentsOf(this.current());
      this.index++;
    }
    return items;
  }

  protected parseTotals(): QueryTotals {
    const totalsComments = commentsOf(this.current());
    this.index++;
    const aggregates: QueryTotalItem[] = [];
    let pendingItemComments: QueryComment[] = [];
    for (;;) {
      if (this.isKeywordHere('ПО')) {
        throw fail('Пустой список агрегатов ИТОГИ.');
      }
      const aggregateToken = this.current();
      if (aggregateToken?.kind !== 'word') {
        throw fail('в ИТОГИ ожидается агрегатная функция.');
      }
      const aggregate = canonicalAggregateName(aggregateToken.raw);
      if (aggregate === undefined) {
        throw fail(`неизвестная агрегатная функция «${aggregateToken.raw}» в ИТОГИ.`);
      }
      const itemComments = [...pendingItemComments, ...commentsOf(aggregateToken)];
      this.index++;
      if (this.currentRaw() !== '(') {
        throw fail(`после агрегатной функции ${aggregate} ожидается «(».`);
      }
      const openToken = this.tokens[this.index];
      const openComments = commentsOf(openToken);
      this.index++;
      let expression: QueryExpression;
      const starToken = this.tokens[this.index];
      const afterStar = this.tokens[this.index + 1];
      if (
        aggregate === 'КОЛИЧЕСТВО' &&
        starToken.kind === 'symbol' &&
        starToken.raw === '*' &&
        afterStar.raw === ')'
      ) {
        const comments = [...openComments, ...commentsOf(starToken)];
        expression = {
          kind: 'name',
          parts: ['*'],
          ...(comments.length === 0 ? {} : { comments }),
        };
        this.index++;
      } else {
        const start = this.index;
        const end = this.scanExpressionEnd(start, NO_KEYWORD_STOP_COMMA);
        if (end === start) {
          throw fail(`пустой аргумент агрегатной функции ${aggregate}.`);
        }
        expression = this.parseExpressionRangeWithContext(start, end, 'ИТОГИ');
        this.index = end;
        expression = prependComments(expression, openComments);
      }
      if (this.currentRaw() !== ')') {
        throw fail(`не закрыта скобка агрегатной функции ${aggregate}.`);
      }
      const closeToken = this.tokens[this.index];
      expression = appendExpressionComments(expression, commentsOf(closeToken));
      this.index++;
      aggregates.push({
        aggregate,
        expression,
        ...(itemComments.length === 0 ? {} : { comments: itemComments }),
      });
      if (this.currentRaw() !== ',') {
        break;
      }
      pendingItemComments = commentsOf(this.current());
      this.index++;
    }
    if (!this.isKeywordHere('ПО')) {
      throw fail('в ИТОГИ ожидается ПО.');
    }
    const poComments = commentsOf(this.current());
    this.index++;
    const groupBy = this.parseTotalsGroups(poComments);
    return {
      aggregates,
      groupBy,
      ...(totalsComments.length === 0 ? {} : { comments: totalsComments }),
    };
  }

  protected parseTotalsGroups(prefixComments: readonly QueryComment[]): readonly QueryTotalsGroup[] {
    const groups: QueryTotalsGroup[] = [];
    let pending = [...prefixComments];
    for (;;) {
      if (this.isKeywordHere('ОБЩИЕ')) {
        const token = this.current();
        const comments = [...pending, ...commentsOf(token)];
        this.index++;
        groups.push({
          kind: 'overall',
          ...(comments.length === 0 ? {} : { comments }),
        });
      } else {
        const start = this.index;
        const end = this.scanExpressionEnd(start, TOTALS_GROUP_STOP);
        if (end === start) {
          throw fail(
            groups.length === 0
              ? 'Пустой список группировок ИТОГИ.'
              : 'Пустой элемент группировки ИТОГИ.'
          );
        }
        let expression = this.parseExpressionRangeWithContext(start, end, 'ИТОГИ');
        this.index = end;
        expression = applyPrepend(expression, pending);
        let hierarchy: 'none' | 'hierarchy' | 'onlyHierarchy' = 'none';
        if (this.isKeywordHere('ТОЛЬКО')) {
          const hierarchyComments = commentsOf(this.current());
          this.index++;
          if (!this.isKeywordHere('ИЕРАРХИЯ')) {
            throw fail('после ТОЛЬКО в ИТОГИ ожидается ИЕРАРХИЯ.');
          }
          hierarchyComments.push(...commentsOf(this.current()));
          this.index++;
          expression = appendExpressionComments(expression, hierarchyComments);
          hierarchy = 'onlyHierarchy';
        } else if (this.isKeywordHere('ИЕРАРХИЯ')) {
          const hierarchyComments = commentsOf(this.current());
          this.index++;
          expression = appendExpressionComments(expression, hierarchyComments);
          hierarchy = 'hierarchy';
        }
        groups.push({
          kind: 'field',
          expression,
          hierarchy,
        });
      }
      if (this.currentRaw() !== ',') {
        break;
      }
      pending = commentsOf(this.current());
      this.index++;
    }
    return groups;
  }
}
