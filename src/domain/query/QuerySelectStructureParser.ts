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
  QueryTotalsPeriods,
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
  TOTALS_ITEM_STOP,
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
      throw fail(`Ошибка в выражении (${context}): ${parsed.reason}`, parsed.kind);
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
      throw fail(parsed.reason, parsed.kind);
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
    if (first.kind === 'parameter') {
      // Параметр-таблица (например, `ИЗ &Таблица КАК Т`) — источник из
      // таблицы значений или результата запроса, переданного из BSL.
      const comments = commentsOf(first);
      this.index++;
      let parameterSource: QueryTableSource = {
        kind: 'table',
        table: first.raw,
        ...(comments.length === 0 ? {} : { comments }),
      };
      const aliasResult = this.parseOptionalAlias();
      if (aliasResult.comments.length > 0) {
        parameterSource = appendTableSourceComments(parameterSource, aliasResult.comments);
      }
      if (aliasResult.alias !== undefined) {
        parameterSource = { ...parameterSource, alias: aliasResult.alias };
      }
      return parameterSource;
    }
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
    const parameters: (QueryExpression | null)[] = [];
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
      if (this.currentRaw() === ',' || this.currentRaw() === ')') {
        // Пустой слот позиционного параметра: в 1С допустимо, например,
        // `Остатки(, Условие = &Условие)`. Между запятыми он сохраняет позицию.
        parameters.push(null);
        if (this.currentRaw() === ',') {
          pendingComments.push(...commentsOf(this.current()));
          this.index++;
          continue;
        }
        break;
      }
      const start = this.index;
      const end = this.scanExpressionEnd(start, CLAUSE_STOP_COMMA);
      if (end === start) {
        throw fail('Пустой параметр таблицы.');
      }
      let expression = this.parseExpressionRangeWithContext(start, end, 'параметр таблицы');
      this.index = end;
      if (pendingComments.length > 0) {
        expression = prependComments(expression, pendingComments);
        pendingComments = [];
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
      break;
    }
    const closeToken = this.tokens[this.index];
    const trailingComments = [...pendingComments, ...commentsOf(closeToken)];
    if (trailingComments.length > 0) {
      let lastIndex = parameters.length - 1;
      while (lastIndex >= 0 && parameters[lastIndex] === null) {
        lastIndex--;
      }
      if (lastIndex >= 0) {
        const last = parameters[lastIndex];
        if (last !== null) {
          parameters[lastIndex] = appendExpressionComments(last, trailingComments);
        }
      } else {
        source = {
          ...source,
          comments: [...(source.comments ?? []), ...trailingComments],
        };
      }
    }
    this.index++;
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
    // Список агрегатов необязателен: платформа допускает `ИТОГИ ПО ...`
    // с итоговыми полями из списка выбора.
    if (!this.isKeywordHere('ПО')) {
      for (;;) {
        const start = this.index;
        const end = this.scanExpressionEnd(start, TOTALS_ITEM_STOP);
        if (end === start) {
          throw fail('в ИТОГИ ожидается выражение.');
        }
        let expression = this.parseExpressionRangeWithContext(start, end, 'ИТОГИ');
        this.index = end;
        expression = applyPrepend(expression, pendingItemComments);
        let alias: string | undefined;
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
          expression = appendExpressionComments(expression, gapComments);
          alias = aliasToken.raw;
        }
        aggregates.push({
          expression,
          ...(alias === undefined ? {} : { alias }),
        });
        if (this.currentRaw() !== ',') {
          break;
        }
        pendingItemComments = commentsOf(this.current());
        this.index++;
      }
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
        let hierarchySeen = false;
        let periods: QueryTotalsPeriods | undefined;
        // Модификаторы группировки могут дополнять друг друга; генератор печатает
        // их в каноническом порядке ИЕРАРХИЯ → ПЕРИОДАМИ.
        for (;;) {
          if (this.isKeywordHere('ТОЛЬКО')) {
            if (hierarchySeen) {
              throw fail('модификатор ИЕРАРХИЯ указан повторно.');
            }
            const hierarchyComments = commentsOf(this.current());
            this.index++;
            if (!this.isKeywordHere('ИЕРАРХИЯ')) {
              throw fail('после ТОЛЬКО в ИТОГИ ожидается ИЕРАРХИЯ.');
            }
            hierarchyComments.push(...commentsOf(this.current()));
            this.index++;
            if (periods === undefined) {
              expression = appendExpressionComments(expression, hierarchyComments);
            } else {
              periods = this.appendPeriodsComments(periods, hierarchyComments);
            }
            hierarchy = 'onlyHierarchy';
            hierarchySeen = true;
          } else if (this.isKeywordHere('ИЕРАРХИЯ')) {
            if (hierarchySeen) {
              throw fail('модификатор ИЕРАРХИЯ указан повторно.');
            }
            const hierarchyComments = commentsOf(this.current());
            this.index++;
            if (periods === undefined) {
              expression = appendExpressionComments(expression, hierarchyComments);
            } else {
              // Генератор печатает ИЕРАРХИЯ раньше ПЕРИОДАМИ, поэтому
              // комментарий после ПЕРИОДАМИ должен остаться внутри последнего
              // присутствующего аргумента, иначе порядок комментариев поменяется.
              periods = this.appendPeriodsComments(periods, hierarchyComments);
            }
            hierarchy = 'hierarchy';
            hierarchySeen = true;
          } else if (this.isKeywordHere('ПЕРИОДАМИ')) {
            if (periods !== undefined) {
              throw fail('модификатор ПЕРИОДАМИ указан повторно.');
            }
            periods = this.parseTotalsPeriods();
          } else {
            break;
          }
        }
        groups.push({
          kind: 'field',
          expression,
          hierarchy,
          ...(periods === undefined ? {} : { periods }),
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

  private appendPeriodsComments(
    periods: QueryTotalsPeriods,
    extra: readonly QueryComment[]
  ): QueryTotalsPeriods {
    if (extra.length === 0) {
      return periods;
    }
    if (periods.end !== undefined) {
      return { ...periods, end: appendExpressionComments(periods.end, extra) };
    }
    if (periods.start !== undefined) {
      return { ...periods, start: appendExpressionComments(periods.start, extra) };
    }
    return { ...periods, periodicity: appendExpressionComments(periods.periodicity, extra) };
  }

  /**
   * `ПЕРИОДАМИ(периодичность, начало, конец)`: обязательна только
   * периодичность, пропущенные границы остаются отсутствующими слотами.
   * Комментарии у запятых и закрывающей скобки привязываются к ближайшему
   * выражению слева, чтобы не потерять их при генерации.
   */
  protected parseTotalsPeriods(): QueryTotalsPeriods {
    const clauseComments = commentsOf(this.current());
    this.index++;
    const openToken = this.current();
    if (openToken?.raw !== '(') {
      throw fail('после ПЕРИОДАМИ ожидается «(».');
    }
    clauseComments.push(...commentsOf(openToken));
    this.index++;
    if (this.currentRaw() === ',' || this.currentRaw() === ')') {
      throw fail('в ПЕРИОДАМИ ожидается периодичность.');
    }
    let periodicity = this.parseTotalsPeriodArgument('периодичность');
    let start: QueryExpression | undefined;
    let end: QueryExpression | undefined;
    // Комментарии у запятых и закрывающей скобки относятся к последнему
    // реально присутствующему аргументу, поэтому «прилипают» к нему.
    const appendLastComments = (extra: readonly QueryComment[]): void => {
      if (end !== undefined) {
        end = appendExpressionComments(end, extra);
      } else if (start !== undefined) {
        start = appendExpressionComments(start, extra);
      } else {
        periodicity = appendExpressionComments(periodicity, extra);
      }
    };
    let argCount = 1;
    while (this.currentRaw() === ',') {
      const commaComments = commentsOf(this.current());
      if (commaComments.length > 0) {
        appendLastComments(commaComments);
      }
      this.index++;
      argCount++;
      if (argCount > 3) {
        throw fail('в ПЕРИОДАМИ допускается не более трёх аргументов.');
      }
      const value =
        this.currentRaw() === ',' || this.currentRaw() === ')'
          ? undefined
          : this.parseTotalsPeriodArgument(
              argCount === 2 ? 'начало периода' : 'конец периода'
            );
      if (argCount === 2) {
        start = value;
      } else {
        end = value;
      }
    }
    if (this.currentRaw() !== ')') {
      throw fail('Не закрыта скобка ПЕРИОДАМИ.');
    }
    const closeComments = commentsOf(this.current());
    if (closeComments.length > 0) {
      appendLastComments(closeComments);
    }
    this.index++;
    return {
      periodicity,
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
      ...(clauseComments.length === 0 ? {} : { comments: clauseComments }),
    };
  }

  private parseTotalsPeriodArgument(label: string): QueryExpression {
    const start = this.index;
    const end = this.scanExpressionEnd(start, NO_KEYWORD_STOP_COMMA);
    if (end === start) {
      throw fail(`Пустое выражение (${label}) в ПЕРИОДАМИ.`);
    }
    const expression = this.parseExpressionRangeWithContext(start, end, `ПЕРИОДАМИ (${label})`);
    this.index = end;
    return expression;
  }
}
