/**
 * Семантическая валидация QueryDocument перед генерацией.
 * Проверяет структуру модели (в том числе недоверенный AST из webview),
 * ссылки на временные таблицы, псевдонимы, звёздочки и агрегаты,
 * затем контрольный roundtrip через генератор и парсер.
 * Чистый домен: без vscode/fs/path.
 */
import type { QueryDocument } from './QueryModel';
import { QUERY_AGGREGATE_FUNCTIONS } from './QueryModel';
import type { QueryMetadataFieldDto } from './QueryBuilderProtocol';
import { generateQueryDocument } from './QueryGenerator';
import { parseQueryDocument } from './QueryParser';
import { isReservedAliasWord } from './QueryKeywords';
import {
  normalizeQueryTableName,
  normalizeQueryTempTableName,
  type QueryVirtualTableParameter,
} from './QueryTableCatalog';
import {
  QUERY_IDENTIFIER,
  validateQueryComments,
  validateQueryLiteral,
  validateQueryTypeReference,
} from './QueryValueRules';

export interface QueryValidationOptions {
  readonly metadataTables?: ReadonlySet<string>;
  readonly virtualTables?: Readonly<Record<string, readonly QueryVirtualTableParameter[]>>;
  /**
   * Поля таблиц метаданных (имя таблицы → поля) для оценки ширины `*` при
   * сравнении числа колонок ветвей `ОБЪЕДИНИТЬ`; без них ширина `*` неизвестна.
   */
  readonly metadataFields?: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
  readonly maxDepth?: number;
}

const DEFAULT_MAX_DEPTH = 64;
const NUMBER_OR_PARAMETER = /^(?:\d+(?:\.\d+)?|&[\p{L}_][\p{L}\p{N}_]*)$/u;
const UNARY_OPERATORS = new Set<string>(['+', '-', 'NOT']);
const BINARY_OPERATORS = new Set<string>([
  '+', '-', '*', '/', '%', '=', '<>', '<', '<=', '>', '>=', 'AND', 'OR',
]);
const JOIN_KINDS = new Set<string>(['inner', 'left', 'right', 'full', 'cross']);
const SORT_DIRECTIONS = new Set<string>(['asc', 'desc']);
const HIERARCHY_KINDS = new Set<string>(['none', 'hierarchy', 'onlyHierarchy']);

interface ValidationContext {
  readonly errors: string[];
  readonly metadataTables: ReadonlySet<string> | undefined;
  readonly virtualTables: ReadonlyMap<string, readonly QueryVirtualTableParameter[]> | undefined;
  readonly metadataFieldCounts: ReadonlyMap<string, number> | undefined;
  readonly maxDepth: number;
}

interface PackageState {
  readonly activeTempTables: Set<string>;
  readonly destroyedTempTables: Set<string>;
  /** Ширина временной таблицы; `undefined` — неизвестна (например, после `*`). */
  readonly tempTableColumns: Map<string, number | undefined>;
}

interface CachedBranchWidth {
  readonly width: number | undefined;
}

interface StatementContext {
  readonly number: number;
  readonly state: PackageState;
  /** Глубина вложенности запросов (подзапросов); выражения считаются отдельно с нуля. */
  readonly queryDepth: number;
  /** Ширина ветвей в рамках инструкции: каждый подзапрос считается один раз. */
  readonly branchWidths: Map<object, CachedBranchWidth>;
}

function createStatementContext(number: number, state: PackageState): StatementContext {
  return {
    number,
    state,
    queryDepth: 0,
    branchWidths: new Map<object, CachedBranchWidth>(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? (value as readonly unknown[]) : undefined;
}

function describeValue(value: unknown): string {
  return typeof value === 'string' ? value : '<не строка>';
}

function buildMetadataSet(
  tables: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  if (tables === undefined) {
    return undefined;
  }
  const normalized = new Set<string>();
  for (const table of tables) {
    normalized.add(normalizeQueryTableName(table));
  }
  return normalized;
}

function buildMetadataFieldCounts(
  fields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>> | undefined
): ReadonlyMap<string, number> | undefined {
  if (fields === undefined) {
    return undefined;
  }
  const counts = new Map<string, number>();
  for (const [name, list] of Object.entries(fields)) {
    counts.set(normalizeQueryTableName(name), list.length);
  }
  return counts;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && QUERY_IDENTIFIER.test(value);
}

function withinDepth(ctx: ValidationContext, depth: number): boolean {
  if (depth > ctx.maxDepth) {
    ctx.errors.push(`Превышен лимит вложенности запроса (${String(ctx.maxDepth)}).`);
    return false;
  }
  return true;
}

function validateComments(ctx: ValidationContext, comments: unknown, where: string): void {
  validateQueryComments(ctx.errors, comments, where);
}

function validateAlias(ctx: ValidationContext, alias: unknown, where: string): void {
  if (alias === undefined) {
    return;
  }
  if (!isIdentifier(alias) || isReservedAliasWord(alias)) {
    ctx.errors.push(`${where}: некорректный псевдоним «${describeValue(alias)}».`);
  }
}

function validateTableName(
  ctx: ValidationContext,
  table: unknown,
  where: string,
  allowParameter = false
): string[] | undefined {
  if (typeof table !== 'string' || table.trim() === '') {
    ctx.errors.push(`${where}: пустое или некорректное имя таблицы.`);
    return undefined;
  }
  const trimmed = table.trim();
  if (trimmed.startsWith('&')) {
    if (allowParameter && QUERY_IDENTIFIER.test(trimmed.slice(1))) {
      return undefined;
    }
    ctx.errors.push(`${where}: некорректное имя таблицы «${table}».`);
    return undefined;
  }
  const parts = table.split('.').map((part) => part.trim());
  if (parts.length > 3 || parts.some((part) => !QUERY_IDENTIFIER.test(part))) {
    ctx.errors.push(`${where}: некорректное имя таблицы «${table}».`);
    return undefined;
  }
  return parts;
}

export function validateQueryDocument(
  document: QueryDocument,
  options?: QueryValidationOptions
): string[] {
  const virtualTables = options?.virtualTables === undefined
    ? undefined
    : new Map(Object.entries(options.virtualTables).map(([name, parameters]) => [
        normalizeQueryTableName(name),
        parameters,
      ]));
  const ctx: ValidationContext = {
    errors: [],
    metadataTables: buildMetadataSet(options?.metadataTables),
    virtualTables,
    metadataFieldCounts: buildMetadataFieldCounts(options?.metadataFields),
    maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
  };
  const root: unknown = document;
  if (!isRecord(root)) {
    return ['Документ запроса имеет некорректную структуру.'];
  }
  validateComments(ctx, root.trailingComments, 'Документ запроса');
  const statements = asArray(root.statements);
  const state: PackageState = {
    activeTempTables: new Set<string>(),
    destroyedTempTables: new Set<string>(),
    tempTableColumns: new Map<string, number | undefined>(),
  };
  if (statements === undefined) {
    ctx.errors.push('Документ запроса: список инструкций отсутствует.');
  } else if (statements.length === 0) {
    ctx.errors.push('Документ запроса не содержит инструкций.');
  } else {
    for (let index = 0; index < statements.length; index++) {
      validateStatement(ctx, state, statements[index], index + 1);
    }
  }
  if (ctx.errors.length > 0) {
    return ctx.errors;
  }
  const generated = generateQueryDocument(document);
  const parsed = parseQueryDocument(generated);
  if (!parsed.ok) {
    ctx.errors.push(`Сгенерированный запрос не прошёл разбор: ${parsed.reason}`);
  }
  return ctx.errors;
}

function validateStatement(ctx: ValidationContext, state: PackageState, statement: unknown, number: number): void {
  const where = `Инструкция ${String(number)}`;
  if (!isRecord(statement)) {
    ctx.errors.push(`${where}: инструкция имеет некорректную структуру.`);
    return;
  }
  if (statement.kind === 'select') {
    validateSelectStatement(ctx, state, statement, number);
    return;
  }
  if (statement.kind === 'drop') {
    validateDropStatement(ctx, state, statement, number);
    return;
  }
  ctx.errors.push(`${where}: неизвестный вид инструкции «${describeValue(statement.kind)}».`);
}

function validateSelectStatement(ctx: ValidationContext, state: PackageState, statement: Record<string, unknown>, number: number): void {
  const where = `Инструкция ${String(number)}`;
  validateComments(ctx, statement.comments, where);
  let intoName: string | undefined;
  const into = statement.into;
  if (into !== undefined) {
    if (!isIdentifier(into) || isReservedAliasWord(into)) {
      ctx.errors.push(`${where}: некорректное имя временной таблицы «${describeValue(into)}».`);
    } else {
      intoName = into;
    }
  }
  const query = statement.query;
  if (into !== undefined && isRecord(query) && query.totals !== undefined) {
    ctx.errors.push(`${where}: ИТОГИ не допускаются в запросе с ПОМЕСТИТЬ.`);
  }
  validateIndexBy(ctx, state, statement.indexBy, into !== undefined, number, where);

  const stmt = createStatementContext(number, state);
  validateSelectQuery(ctx, stmt, query, 0, where);
  // ВТ из ПОМЕСТИТЬ становится доступной только последующим инструкциям.
  if (intoName !== undefined) {
    const normalized = normalizeQueryTempTableName(intoName);
    if (state.activeTempTables.has(normalized)) {
      ctx.errors.push(
        `${where}: временная таблица «${intoName}» уже создана (сначала выполните УНИЧТОЖИТЬ).`
      );
    } else {
      const width = isRecord(query)
        ? countBranchColumns(ctx, state, query.head, stmt.branchWidths)
        : undefined;
      state.activeTempTables.add(normalized);
      state.destroyedTempTables.delete(normalized);
      state.tempTableColumns.set(normalized, width);
    }
  }
}

function validateIndexBy(
  ctx: ValidationContext,
  state: PackageState,
  indexBy: unknown,
  hasInto: boolean,
  number: number,
  where: string
): void {
  if (indexBy === undefined) {
    return;
  }
  if (!hasInto) {
    ctx.errors.push(
      `${where}: ИНДЕКСИРОВАТЬ ПО допустимо только в инструкции с ПОМЕСТИТЬ.`
    );
  }
  const items = asArray(indexBy);
  if (items === undefined || items.length === 0) {
    ctx.errors.push(`${where}: список полей ИНДЕКСИРОВАТЬ ПО пуст или имеет неверный вид.`);
    return;
  }
  const stmt = createStatementContext(number, state);
  for (const item of items) {
    validateExpression(ctx, stmt, item, 0, `${where}: ИНДЕКСИРОВАТЬ ПО`, false);
  }
}

function validateDropStatement(ctx: ValidationContext, state: PackageState, statement: Record<string, unknown>, number: number): void {
  const where = `Инструкция ${String(number)}`;
  validateComments(ctx, statement.comments, where);
  const parts = validateTableName(ctx, statement.table, where);
  if (parts === undefined) {
    return;
  }
  const table = statement.table as string;
  if (parts.length !== 1) {
    ctx.errors.push(
      `${where}: УНИЧТОЖИТЬ допустимо только для временной таблицы (получено «${table}»).`
    );
    return;
  }
  const normalized = normalizeQueryTempTableName(parts[0]);
  if (state.destroyedTempTables.has(normalized)) {
    ctx.errors.push(
      `${where}: временная таблица «${table}» уже уничтожена.`
    );
    return;
  }
  if (state.activeTempTables.has(normalized)) {
    state.activeTempTables.delete(normalized);
  }
  state.tempTableColumns.delete(normalized);
  state.destroyedTempTables.add(normalized);
}

function validateSelectQuery(ctx: ValidationContext, stmt: StatementContext, query: unknown, queryDepth: number, where: string): void {
  if (!withinDepth(ctx, queryDepth)) {
    return;
  }
  if (!isRecord(query)) {
    ctx.errors.push(`${where}: запрос имеет некорректную структуру.`);
    return;
  }
  const scopedStmt: StatementContext = { ...stmt, queryDepth };
  validateSelectBranch(ctx, scopedStmt, query.head, `${where}: основная ветвь`);
  const headWidth = countBranchColumns(ctx, stmt.state, query.head, stmt.branchWidths);
  const unions = asArray(query.unions);
  if (unions === undefined) {
    ctx.errors.push(`${where}: список объединений имеет некорректный вид.`);
  } else {
    for (let index = 0; index < unions.length; index++) {
      const union = unions[index];
      const unionWhere = `${where}: объединение ${String(index + 1)}`;
      if (!isRecord(union)) {
        ctx.errors.push(`${unionWhere}: структура объединения некорректна.`);
        continue;
      }
      validateComments(ctx, union.comments, unionWhere);
      validateSelectBranch(ctx, scopedStmt, union.branch, `${unionWhere}: ветвь`);
      const branchWidth = countBranchColumns(ctx, stmt.state, union.branch, stmt.branchWidths);
      if (
        headWidth !== undefined &&
        branchWidth !== undefined &&
        headWidth !== branchWidth
      ) {
        ctx.errors.push(
          `${unionWhere}: число колонок ветви (${String(branchWidth)}) не совпадает с основной ветвью (${String(headWidth)}).`
        );
      }
    }
  }
  const orderBy = asArray(query.orderBy);
  if (orderBy === undefined) {
    ctx.errors.push(`${where}: список сортировки имеет некорректный вид.`);
  } else {
    for (let index = 0; index < orderBy.length; index++) {
      const item = orderBy[index];
      const itemWhere = `${where}: сортировка ${String(index + 1)}`;
      if (!isRecord(item)) {
        ctx.errors.push(`${itemWhere}: элемент сортировки имеет некорректную структуру.`);
        continue;
      }
      validateComments(ctx, item.comments, itemWhere);
      validateExpression(ctx, scopedStmt, item.expression, 0, itemWhere, false);
      if (
        item.direction !== undefined &&
        (typeof item.direction !== 'string' || !SORT_DIRECTIONS.has(item.direction))
      ) {
        ctx.errors.push(
          `${where}: некорректное направление сортировки «${describeValue(item.direction)}».`
        );
      }
    }
  }
  if (query.totals !== undefined) {
    validateTotals(ctx, scopedStmt, query.totals, where);
  }
  if (query.forUpdate !== undefined) {
    validateForUpdate(ctx, query.forUpdate, where);
  }
}

function validateForUpdate(ctx: ValidationContext, forUpdate: unknown, where: string): void {
  if (!isRecord(forUpdate)) {
    ctx.errors.push(`${where}: раздел ДЛЯ ИЗМЕНЕНИЯ имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, forUpdate.comments, `${where}: ДЛЯ ИЗМЕНЕНИЯ`);
  const tables = asArray(forUpdate.tables);
  if (tables === undefined) {
    ctx.errors.push(`${where}: список таблиц ДЛЯ ИЗМЕНЕНИЯ имеет некорректный вид.`);
    return;
  }
  for (let index = 0; index < tables.length; index++) {
    const table = tables[index];
    const tableWhere = `${where}: таблица ДЛЯ ИЗМЕНЕНИЯ ${String(index + 1)}`;
    if (!isRecord(table)) {
      ctx.errors.push(`${tableWhere}: некорректная структура.`);
      continue;
    }
    validateComments(ctx, table.comments, tableWhere);
    validateTableName(ctx, table.name, tableWhere);
  }
}

function validateSelectBranch(ctx: ValidationContext, stmt: StatementContext, branch: unknown, where: string): void {
  if (!isRecord(branch)) {
    ctx.errors.push(`${where}: ветвь запроса имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, branch.comments, where);
  if (branch.allowed !== undefined && typeof branch.allowed !== 'boolean') {
    ctx.errors.push(`${where}: некорректный признак РАЗРЕШЕННЫЕ.`);
  }
  if (branch.top !== undefined) {
    const top = branch.top;
    if (!isRecord(top)) {
      ctx.errors.push(`${where}: раздел ПЕРВЫЕ имеет некорректную структуру.`);
    } else {
      validateComments(ctx, top.comments, `${where}: ПЕРВЫЕ`);
      if (typeof top.count !== 'string' || !NUMBER_OR_PARAMETER.test(top.count)) {
        ctx.errors.push(`${where}: после ПЕРВЫЕ ожидается число или параметр.`);
      }
    }
  }
  const select = asArray(branch.select);
  if (select === undefined || select.length === 0) {
    ctx.errors.push(`${where}: список выбора пуст.`);
  } else {
    for (let index = 0; index < select.length; index++) {
      validateSelectItem(
        ctx,
        stmt,
        select[index],
        `${where}: поле ${String(index + 1)}`
      );
    }
  }
  validateFrom(ctx, stmt, branch.from, where);
  if (branch.where !== undefined) {
    validateExpression(ctx, stmt, branch.where, 0, `${where}: ГДЕ`, false);
  }
  const groupBy = asArray(branch.groupBy);
  if (groupBy === undefined) {
    ctx.errors.push(`${where}: список группировки имеет некорректный вид.`);
  } else {
    for (let index = 0; index < groupBy.length; index++) {
      validateExpression(
        ctx,
        stmt,
        groupBy[index],
        0,
        `${where}: группировка ${String(index + 1)}`,
        false
      );
    }
  }
  if (branch.having !== undefined) {
    validateExpression(ctx, stmt, branch.having, 0, `${where}: ИМЕЮЩИЕ`, false);
  }
}

function validateSelectItem(ctx: ValidationContext, stmt: StatementContext, item: unknown, where: string): void {
  if (!isRecord(item)) {
    ctx.errors.push(`${where}: поле списка выбора имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, item.comments, where);
  validateExpression(ctx, stmt, item.expression, 0, where, true);
  validateAlias(ctx, item.alias, `${where}: псевдоним`);
  validateNestedFields(ctx, item.nestedFields, where);
}

function validateNestedFields(
  ctx: ValidationContext,
  nestedFields: unknown,
  where: string
): void {
  if (nestedFields === undefined) {
    return;
  }
  const fields = asArray(nestedFields);
  if (fields === undefined || fields.length === 0) {
    ctx.errors.push(`${where}: список полей вложенной таблицы пуст или имеет неверный вид.`);
    return;
  }
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    const fieldWhere = `${where}: поле вложенной таблицы ${String(index + 1)}`;
    if (!isRecord(field)) {
      ctx.errors.push(`${fieldWhere}: некорректная структура.`);
      continue;
    }
    validateComments(ctx, field.comments, fieldWhere);
    if (field.name !== '*') {
      if (!isIdentifier(field.name)) {
        ctx.errors.push(`${fieldWhere}: некорректное имя поля «${describeValue(field.name)}».`);
      } else if (isReservedAliasWord(field.name)) {
        ctx.errors.push(`${fieldWhere}: недопустимое имя поля «${field.name}».`);
      }
    }
    validateAlias(ctx, field.alias, `${fieldWhere}: псевдоним`);
  }
}

function validateFrom(ctx: ValidationContext, stmt: StatementContext, from: unknown, where: string): void {
  if (from === null) {
    return;
  }
  if (!isRecord(from)) {
    ctx.errors.push(`${where}: раздел ИЗ имеет некорректную структуру.`);
    return;
  }
  const seenAliases = new Set<string>();
  const registerAlias = (source: unknown, sourceWhere: string): void => {
    if (!isRecord(source)) {
      return;
    }
    const alias = source.alias;
    if (typeof alias !== 'string') {
      return;
    }
    const normalized = alias.trim().toLowerCase();
    if (normalized === '') {
      return;
    }
    if (seenAliases.has(normalized)) {
      ctx.errors.push(
        `${sourceWhere}: псевдоним источника «${alias.trim()}» уже используется в этой ветви.`
      );
      return;
    }
    seenAliases.add(normalized);
  };
  registerAlias(from.source, `${where}: источник`);
  validateSource(ctx, stmt, from.source, `${where}: источник`);
  const joins = asArray(from.joins);
  if (joins === undefined) {
    ctx.errors.push(`${where}: список соединений имеет некорректный вид.`);
    return;
  }
  for (let index = 0; index < joins.length; index++) {
    const join = joins[index];
    const joinWhere = `${where}: соединение ${String(index + 1)}`;
    if (!isRecord(join)) {
      ctx.errors.push(`${joinWhere}: структура соединения некорректна.`);
      continue;
    }
    validateComments(ctx, join.comments, joinWhere);
    if (typeof join.kind !== 'string' || !JOIN_KINDS.has(join.kind)) {
      ctx.errors.push(`${joinWhere}: некорректный вид соединения «${describeValue(join.kind)}».`);
    }
    registerAlias(join.source, `${joinWhere}: источник`);
    validateSource(ctx, stmt, join.source, `${joinWhere}: источник`);
    if (join.kind === 'cross') {
      if (join.condition !== undefined) {
        ctx.errors.push(
          `${joinWhere}: источник через запятую не может иметь условие ПО.`
        );
      }
      continue;
    }
    validateExpression(ctx, stmt, join.condition, 0, `${joinWhere}: условие ПО`, false);
  }
}

function sourceColumnCount(
  ctx: ValidationContext,
  state: PackageState,
  source: unknown,
  branchWidths: Map<object, CachedBranchWidth>
): number | undefined {
  if (!isRecord(source)) {
    return undefined;
  }
  if (source.kind === 'subquery') {
    if (!isRecord(source.query)) {
      return undefined;
    }
    return countBranchColumns(ctx, state, source.query.head, branchWidths);
  }
  if (source.kind !== 'table' || typeof source.table !== 'string') {
    return undefined;
  }
  const table = source.table.trim();
  const tempKey = normalizeQueryTempTableName(table);
  if (state.tempTableColumns.has(tempKey)) {
    return state.tempTableColumns.get(tempKey);
  }
  if (ctx.metadataFieldCounts === undefined) {
    return undefined;
  }
  return ctx.metadataFieldCounts.get(normalizeQueryTableName(table));
}

function fromSources(from: unknown): unknown[] | undefined {
  if (from === null) {
    return [];
  }
  if (!isRecord(from)) {
    return undefined;
  }
  const joins = asArray(from.joins);
  if (joins === undefined) {
    return undefined;
  }
  const sources: unknown[] = [from.source];
  for (const join of joins) {
    if (!isRecord(join)) {
      return undefined;
    }
    sources.push(join.source);
  }
  return sources;
}

function starWidth(
  ctx: ValidationContext,
  state: PackageState,
  parts: readonly string[],
  from: unknown,
  branchWidths: Map<object, CachedBranchWidth>
): number | undefined {
  const sources = fromSources(from);
  if (sources === undefined) {
    return undefined;
  }
  if (parts.length === 1) {
    if (sources.length === 0) {
      return undefined;
    }
    let total = 0;
    for (const source of sources) {
      const width = sourceColumnCount(ctx, state, source, branchWidths);
      if (width === undefined) {
        return undefined;
      }
      total += width;
    }
    return total;
  }
  const qualifier = parts.slice(0, -1).join('.').toLowerCase();
  for (const source of sources) {
    if (!isRecord(source)) {
      continue;
    }
    const alias = typeof source.alias === 'string' ? source.alias.trim().toLowerCase() : '';
    const table =
      source.kind === 'table' && typeof source.table === 'string'
        ? source.table.trim().toLowerCase()
        : '';
    if ((alias !== '' && alias === qualifier) || (table !== '' && table === qualifier)) {
      return sourceColumnCount(ctx, state, source, branchWidths);
    }
  }
  return undefined;
}

function countBranchColumns(
  ctx: ValidationContext,
  state: PackageState,
  branch: unknown,
  branchWidths: Map<object, CachedBranchWidth>
): number | undefined {
  if (!isRecord(branch)) {
    return undefined;
  }
  const cached = branchWidths.get(branch);
  if (cached !== undefined) {
    return cached.width;
  }
  const width = computeBranchColumns(ctx, state, branch, branchWidths);
  branchWidths.set(branch, { width });
  return width;
}

function computeBranchColumns(
  ctx: ValidationContext,
  state: PackageState,
  branch: Record<string, unknown>,
  branchWidths: Map<object, CachedBranchWidth>
): number | undefined {
  if (!Array.isArray(branch.select) || branch.select.length === 0) {
    return undefined;
  }
  let total = 0;
  for (const item of branch.select as unknown[]) {
    if (!isRecord(item)) {
      return undefined;
    }
    if (item.nestedFields !== undefined) {
      total += 1;
      continue;
    }
    const expression = item.expression;
    if (
      isRecord(expression) &&
      expression.kind === 'name' &&
      Array.isArray(expression.parts)
    ) {
      const parts = expression.parts;
      if (parts.some((part) => typeof part !== 'string')) {
        return undefined;
      }
      const stringParts = parts as readonly string[];
      const last = stringParts.length === 0 ? '' : stringParts[stringParts.length - 1].trim();
      if (last === '*') {
        const width = starWidth(ctx, state, stringParts, branch.from, branchWidths);
        if (width === undefined) {
          return undefined;
        }
        total += width;
        continue;
      }
    }
    total += 1;
  }
  return total;
}

function validateSource(ctx: ValidationContext, stmt: StatementContext, source: unknown, where: string): void {
  if (!isRecord(source)) {
    ctx.errors.push(`${where}: источник имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, source.comments, where);
  if (source.kind === 'table') {
    validateTableSource(ctx, stmt, source, where);
    return;
  }
  if (source.kind === 'subquery') {
    validateAliasRequired(ctx, source.alias, `${where}: подзапрос требует псевдоним`);
    validateSelectQuery(ctx, stmt, source.query, stmt.queryDepth + 1, where);
    return;
  }
  ctx.errors.push(`${where}: неизвестный вид источника «${describeValue(source.kind)}».`);
}

function validateAliasRequired(ctx: ValidationContext, alias: unknown, where: string): void {
  if (!isIdentifier(alias) || isReservedAliasWord(alias)) {
    ctx.errors.push(`${where}: некорректный псевдоним «${describeValue(alias)}».`);
  }
}

function validateTableSource(ctx: ValidationContext, stmt: StatementContext, source: Record<string, unknown>, where: string): void {
  const parts = validateTableName(ctx, source.table, where, true);
  validateAlias(ctx, source.alias, `${where}: псевдоним`);
  const parameters = source.parameters;
  const parameterList = parameters === undefined ? undefined : asArray(parameters);
  if (parameters !== undefined) {
    if (parameterList === undefined) {
      ctx.errors.push(`${where}: параметры таблицы имеют некорректный вид.`);
    } else {
      for (let index = 0; index < parameterList.length; index++) {
        const parameter = parameterList[index];
        if (parameter === null) {
          continue;
        }
        validateExpression(
          ctx,
          stmt,
          parameter,
          0,
          `${where}: параметр ${String(index + 1)}`,
          false
        );
      }
    }
  }
  if (parts === undefined) {
    return;
  }
  if (parts.length === 3 && (parameters === undefined || parameterList !== undefined)) {
    validateVirtualTableParameters(
      ctx,
      stmt,
      source.table as string,
      parameterList
    );
  }
  const table = source.table as string;
  if (parts.length === 1) {
    // Табличная функция без точки (например, Функция(1)) отличается от ВТ
    // наличием списка параметров, даже пустого.
    if (parameters !== undefined) {
      return;
    }
    const normalized = normalizeQueryTempTableName(parts[0]);
    if (stmt.state.activeTempTables.has(normalized)) {
      return;
    }
    if (stmt.state.destroyedTempTables.has(normalized)) {
      ctx.errors.push(
        `Инструкция ${String(stmt.number)}: временная таблица «${table}» уже уничтожена.`
      );
    }
    // Неизвестная таблица без точки может прийти из общего
    // МенеджераВременныхТаблиц, переданного BSL-кодом: её существование
    // статически не проверить, поэтому это не ошибка валидации.
    return;
  }
  if (
    ctx.metadataTables !== undefined &&
    !ctx.metadataTables.has(normalizeQueryTableName(table))
  ) {
    ctx.errors.push(
      `Инструкция ${String(stmt.number)}: таблица «${table}» отсутствует в метаданных.`
    );
  }
}

function validateVirtualTableParameters(
  ctx: ValidationContext,
  stmt: StatementContext,
  table: string,
  parameterList: readonly unknown[] | undefined
): void {
  const parameters = ctx.virtualTables?.get(normalizeQueryTableName(table));
  if (parameters === undefined) {
    return;
  }
  const count = parameterList?.length ?? 0;
  const required = parameters.filter((parameter) => !parameter.optional).length;
  const repeatable = parameters.some((parameter) => parameter.repeatable);
  const where = `Инструкция ${String(stmt.number)}: виртуальная таблица «${table}»`;
  if (count < required) {
    ctx.errors.push(`${where} требует не менее ${String(required)} параметров (передано ${String(count)}).`);
    return;
  }
  if (!repeatable && count > parameters.length) {
    ctx.errors.push(`${where} принимает не более ${String(parameters.length)} параметров (передано ${String(count)}).`);
    return;
  }
  if (parameterList === undefined) {
    return;
  }
  const limit = Math.min(parameterList.length, parameters.length);
  for (let index = 0; index < limit; index++) {
    const parameter = parameters[index];
    if (parameterList[index] === null && !parameter.optional) {
      ctx.errors.push(
        `${where}: параметр ${String(index + 1)} «${parameter.name}» обязателен.`
      );
    }
  }
}

function validateTotals(ctx: ValidationContext, stmt: StatementContext, totals: unknown, where: string): void {
  if (!isRecord(totals)) {
    ctx.errors.push(`${where}: раздел ИТОГИ имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, totals.comments, `${where}: ИТОГИ`);
  const aggregates = asArray(totals.aggregates);
  if (aggregates === undefined) {
    ctx.errors.push(`${where}: список агрегатов ИТОГИ имеет некорректный вид.`);
  } else {
    for (let index = 0; index < aggregates.length; index++) {
      const item = aggregates[index];
      const itemWhere = `${where}: агрегат ИТОГИ ${String(index + 1)}`;
      if (!isRecord(item)) {
        ctx.errors.push(`${itemWhere}: структура агрегата некорректна.`);
        continue;
      }
      validateComments(ctx, item.comments, itemWhere);
      validateExpression(ctx, stmt, item.expression, 0, itemWhere, false);
      validateAlias(ctx, item.alias, `${itemWhere}: псевдоним`);
    }
  }
  const groupBy = asArray(totals.groupBy);
  if (groupBy === undefined || groupBy.length === 0) {
    ctx.errors.push(`${where}: список группировок ИТОГИ пуст.`);
  } else {
    for (let index = 0; index < groupBy.length; index++) {
      const group = groupBy[index];
      const groupWhere = `${where}: группировка ИТОГИ ${String(index + 1)}`;
      if (!isRecord(group)) {
        ctx.errors.push(`${groupWhere}: структура группировки некорректна.`);
        continue;
      }
      validateComments(ctx, group.comments, groupWhere);
      if (group.kind === 'overall') {
        continue;
      }
      if (group.kind !== 'field') {
        ctx.errors.push(`${groupWhere}: неизвестный вид группировки «${describeValue(group.kind)}».`);
        continue;
      }
      validateExpression(ctx, stmt, group.expression, 0, groupWhere, false);
      if (
        typeof group.hierarchy !== 'string' ||
        !HIERARCHY_KINDS.has(group.hierarchy)
      ) {
        ctx.errors.push(`${groupWhere}: некорректный признак ИЕРАРХИЯ.`);
      }
      if (group.periods !== undefined) {
        validateTotalsPeriods(ctx, stmt, group.periods, groupWhere);
      }
    }
  }
}

function validateTotalsPeriods(
  ctx: ValidationContext,
  stmt: StatementContext,
  periods: unknown,
  where: string
): void {
  if (!isRecord(periods)) {
    ctx.errors.push(`${where}: раздел ПЕРИОДАМИ имеет некорректную структуру.`);
    return;
  }
  validateComments(ctx, periods.comments, `${where}: ПЕРИОДАМИ`);
  if (periods.periodicity === undefined) {
    ctx.errors.push(`${where}: в ПЕРИОДАМИ не указана периодичность.`);
  } else {
    validateExpression(ctx, stmt, periods.periodicity, 0, `${where}: ПЕРИОДАМИ`, false);
  }
  if (periods.start !== undefined) {
    validateExpression(ctx, stmt, periods.start, 0, `${where}: ПЕРИОДАМИ`, false);
  }
  if (periods.end !== undefined) {
    validateExpression(ctx, stmt, periods.end, 0, `${where}: ПЕРИОДАМИ`, false);
  }
}

type ExpressionValidationTask = { readonly kind: 'expression'; readonly expression: unknown; readonly allowStar: boolean } | { readonly kind: 'field'; readonly field: unknown };

function validateExpression(ctx: ValidationContext, stmt: StatementContext, expression: unknown, depth: number, where: string, allowStar: boolean): void {
  if (!withinDepth(ctx, depth)) {
    return;
  }
  const pending: ExpressionValidationTask[] = [{ kind: 'expression', expression, allowStar }];
  // Плоские цепочки бинарных/унарных операторов и доступа к полю идём
  // явным стеком: они не увеличивают depth, но могут быть очень длинными.
  while (pending.length > 0) {
    const task = pending[pending.length - 1];
    pending.length -= 1;
    if (task.kind === 'field') {
      if (!isIdentifier(task.field)) {
        ctx.errors.push(`${where}: некорректное имя поля «${describeValue(task.field)}».`);
      }
      continue;
    }
    const current = task.expression;
    if (!isRecord(current)) {
      ctx.errors.push(`${where}: выражение должно быть объектом.`);
      continue;
    }
    validateComments(ctx, current.comments, where);
    switch (current.kind) {
      case 'literal':
        validateLiteral(ctx, current, where);
        break;
      case 'parameter':
        if (!isIdentifier(current.name)) {
          ctx.errors.push(`${where}: некорректное имя параметра «${describeValue(current.name)}».`);
        }
        break;
      case 'name':
        validateNameExpression(ctx, current.parts, task.allowStar, where);
        break;
      case 'unary': {
        const operator = current.operator;
        if (typeof operator !== 'string' || !UNARY_OPERATORS.has(operator)) {
          ctx.errors.push(`${where}: некорректный унарный оператор «${describeValue(operator)}».`);
        }
        pending.push({ kind: 'expression', expression: current.operand, allowStar: false });
        break;
      }
      case 'binary': {
        const operator = current.operator;
        if (typeof operator !== 'string' || !BINARY_OPERATORS.has(operator)) {
          ctx.errors.push(`${where}: некорректный бинарный оператор «${describeValue(operator)}».`);
        }
        // Бинарные цепочки не создают синтаксического вложения: лимит глубины
        // должен совпадать с подсчётом скобок в парсере. Стек LIFO внутри
        // validateExpression даёт тот же порядок ошибок, что и рекурсия.
        pending.push({ kind: 'expression', expression: current.right, allowStar: false });
        pending.push({ kind: 'expression', expression: current.left, allowStar: false });
        break;
      }
      case 'between':
        validateExpression(ctx, stmt, current.value, depth, where, false);
        validateExpression(ctx, stmt, current.low, depth, where, false);
        validateExpression(ctx, stmt, current.high, depth, where, false);
        break;
      case 'in':
        validateInExpression(ctx, stmt, current, depth, where);
        break;
      case 'like':
        validateExpression(ctx, stmt, current.value, depth, where, false);
        validateExpression(ctx, stmt, current.pattern, depth, where, false);
        if (current.escape !== undefined) {
          validateExpression(ctx, stmt, current.escape, depth, where, false);
        }
        break;
      case 'isNull':
        validateExpression(ctx, stmt, current.value, depth, where, false);
        break;
      case 'refs':
        validateExpression(ctx, stmt, current.value, depth, where, false);
        validateTypeReference(ctx, current.type, where, 'ССЫЛКА');
        break;
      case 'cast':
        // Скобки ВЫРАЗИТЬ(...) — синтаксическое вложение.
        validateExpression(ctx, stmt, current.value, depth + 1, where, false);
        validateTypeReference(ctx, current.type, where);
        break;
      case 'case':
        validateCaseExpression(ctx, stmt, current, depth, where);
        break;
      case 'call':
        validateCallExpression(ctx, stmt, current, depth, where);
        break;
      case 'fieldAccess':
        // Проверка имени поля идёт после выражения-основания, как при рекурсии.
        pending.push({ kind: 'field', field: current.field });
        pending.push({ kind: 'expression', expression: current.value, allowStar: false });
        break;
      case 'subquery':
        validateSelectQuery(ctx, stmt, current.query, stmt.queryDepth + 1, where);
        break;
      case 'paren':
        validateExpression(ctx, stmt, current.expression, depth + 1, where, false);
        break;
      default:
        ctx.errors.push(`${where}: неизвестный вид выражения «${describeValue(current.kind)}».`);
        break;
    }
  }
}

function validateLiteral(ctx: ValidationContext, expression: Record<string, unknown>, where: string): void {
  validateQueryLiteral(ctx.errors, expression, where);
}

function validateNameExpression(ctx: ValidationContext, parts: unknown, allowStar: boolean, where: string): void {
  const partList = asArray(parts);
  if (partList === undefined || partList.length === 0) {
    ctx.errors.push(`${where}: пустое имя поля.`);
    return;
  }
  for (let index = 0; index < partList.length; index++) {
    const part = partList[index];
    if (part === '*') {
      if (!allowStar || index !== partList.length - 1) {
        ctx.errors.push(`${where}: недопустима звёздочка в имени поля.`);
      }
      continue;
    }
    if (!isIdentifier(part)) {
      ctx.errors.push(`${where}: некорректное имя поля «${describeValue(part)}».`);
      return;
    }
    if (index === 0 && isReservedAliasWord(part)) {
      ctx.errors.push(`${where}: недопустимое имя поля «${part}».`);
      return;
    }
  }
}

function validateInExpression(ctx: ValidationContext, stmt: StatementContext, expression: Record<string, unknown>, depth: number, where: string): void {
  if ('values' in expression) {
    const values = asArray(expression.values);
    if (values === undefined || values.length < 2) {
      ctx.errors.push(`${where}: некорректный список выражений слева от В.`);
    } else {
      // Скобки группового вхождения — синтаксическое вложение.
      for (const value of values) {
        validateExpression(ctx, stmt, value, depth + 1, where, false);
      }
    }
  } else {
    validateExpression(ctx, stmt, expression.value, depth, where, false);
  }
  const target = expression.target;
  if (!isRecord(target)) {
    ctx.errors.push(`${where}: некорректное выражение цели оператора В.`);
    return;
  }
  if ('items' in target) {
    const items = asArray(target.items);
    if (items === undefined || items.length === 0) {
      ctx.errors.push(`${where}: пустой или некорректный список В.`);
      return;
    }
    // Скобки списка В (...) — синтаксическое вложение.
    for (const item of items) {
      validateExpression(ctx, stmt, item, depth + 1, where, false);
    }
    return;
  }
  validateSelectQuery(ctx, stmt, target, stmt.queryDepth + 1, where);
}

function validateTypeReference(
  ctx: ValidationContext,
  type: unknown,
  where: string,
  context = 'ВЫРАЗИТЬ'
): void {
  validateQueryTypeReference(ctx.errors, type, where, context);
}

function validateCaseExpression(ctx: ValidationContext, stmt: StatementContext, expression: Record<string, unknown>, depth: number, where: string): void {
  // Ветви ВЫБОР — синтаксическое вложение, как и скобки; лимит глубины
  // должен учитывать их так же, как DTO-бюджет webview.
  if (expression.operand !== undefined) {
    validateExpression(ctx, stmt, expression.operand, depth + 1, where, false);
  }
  const branches = asArray(expression.branches);
  if (branches === undefined || branches.length === 0) {
    ctx.errors.push(`${where}: в ВЫБОР нужен хотя бы один КОГДА.`);
  } else {
    for (const branch of branches) {
      if (!isRecord(branch)) {
        ctx.errors.push(`${where}: ветвь ВЫБОР имеет некорректную структуру.`);
        continue;
      }
      validateComments(ctx, branch.comments, `${where}: ветвь ВЫБОР`);
      validateExpression(ctx, stmt, branch.when, depth + 1, where, false);
      validateExpression(ctx, stmt, branch.then, depth + 1, where, false);
    }
  }
  if (expression.otherwise !== undefined) {
    validateExpression(ctx, stmt, expression.otherwise, depth + 1, where, false);
  }
}

function validateCallExpression(ctx: ValidationContext, stmt: StatementContext, expression: Record<string, unknown>, depth: number, where: string): void {
  const name = expression.name;
  if (!isIdentifier(name)) {
    ctx.errors.push(`${where}: некорректное имя функции «${describeValue(name)}».`);
  }
  const distinct = expression.distinct === true;
  const star = expression.star === true;
  const args = asArray(expression.arguments);
  if (args === undefined) {
    ctx.errors.push(`${where}: некорректные аргументы функции «${describeValue(name)}».`);
  } else {
    for (const argument of args) {
      validateExpression(ctx, stmt, argument, depth + 1, where, false);
    }
  }
  const aggregate =
    typeof name === 'string' &&
    (QUERY_AGGREGATE_FUNCTIONS as readonly string[]).includes(name);
  if (star) {
    if (name !== 'КОЛИЧЕСТВО') {
      ctx.errors.push(`${where}: допустима звёздочка только в КОЛИЧЕСТВО(*).`);
    }
    if (distinct) {
      ctx.errors.push(`${where}: недопустима звёздочка с РАЗЛИЧНЫЕ.`);
    }
    if (args !== undefined && args.length > 0) {
      ctx.errors.push(`${where}: недопустима звёздочка с аргументами.`);
    }
  } else {
    if (!aggregate && distinct) {
      ctx.errors.push(`${where}: РАЗЛИЧНЫЕ допустимо только для агрегатной функции.`);
    }
    if (aggregate && args !== undefined && args.length !== 1) {
      ctx.errors.push(`${where}: агрегатная функция «${describeValue(name)}» принимает один аргумент.`);
    }
  }
}
