/**
 * Чистые вычисления по QueryDocument для автодополнения полей:
 * сбор квалифицированных таблиц метаданных, вывод полей ВТ, подзапросов
 * и источников, а также имени поля списка выбора. Без vscode/fs/path.
 */
import type { QueryMetadataFieldDto } from './QueryBuilderProtocol';
import type {
  QueryDocument,
  QueryExpression,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySelectQuery,
  QuerySource,
  QueryStatement,
} from './QueryModel';
import { QUERY_TABLE_KIND_DEFS, normalizeQueryTempTableName } from './QueryTableCatalog';

export interface QueryResolvedField extends QueryMetadataFieldDto {
  readonly qualifiedName: string;
  readonly origin: 'metadata' | 'virtual' | 'temp' | 'subquery';
}

export interface QueryResolvedSource {
  readonly alias: string;
  readonly table: string;
  readonly fields: readonly QueryResolvedField[];
}

export interface QueryFieldResolverContext {
  readonly metadataFields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}

/** Контекст разрешения произвольного запроса: метаданные и доступные ВТ пакета. */
export interface QuerySelectQueryResolverContext extends QueryFieldResolverContext {
  readonly tempTables?: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}

/** Источники ветвей одной инструкции: основная ветвь и ветви ОБЪЕДИНИТЬ по порядку. */
export interface QueryStatementSources {
  readonly head: readonly QueryResolvedSource[];
  readonly unions: readonly (readonly QueryResolvedSource[])[];
}

export interface QueryDocumentFieldsResult {
  readonly tempTables: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
  readonly statementSources: readonly QueryStatementSources[];
  /** Снимок ВТ до начала каждой инструкции: подзапросы видят только ВТ предыдущих инструкций. */
  readonly statementTempTables: readonly Readonly<
    Record<string, readonly QueryMetadataFieldDto[]>
  >[];
}

interface TempTableEntry {
  readonly name: string;
  readonly fields: readonly QueryMetadataFieldDto[];
}

interface ResolvedSourceInternal {
  readonly resolved: QueryResolvedSource;
  readonly fieldsKnown: boolean;
}

interface ResolvedBranch {
  readonly sources: readonly ResolvedSourceInternal[];
  readonly fields: readonly QueryMetadataFieldDto[];
}

const VIRTUAL_TABLE_NAMES: ReadonlySet<string> = new Set(
  Object.values(QUERY_TABLE_KIND_DEFS).flatMap((def) =>
    def.virtualTables.flatMap((table) => [
      table.name.toUpperCase(),
      ...(table.aliases ?? []).map((alias) => alias.toUpperCase()),
    ])
  )
);

/**
 * Общий бюджет раскрытых полей документа: `ВЫБРАТЬ *, * ПОМЕСТИТЬ` на каждом
 * шаге удваивает поля, поэтому без лимита 24 инструкции дают миллионы DTO.
 */
export const MAX_QUERY_RESOLVED_FIELDS = 4096;

interface FieldResolutionBudget {
  remaining: number;
}

function createFieldBudget(): FieldResolutionBudget {
  return { remaining: MAX_QUERY_RESOLVED_FIELDS };
}

function reserveFields(budget: FieldResolutionBudget, count: number): boolean {
  if (count > budget.remaining) {
    budget.remaining = 0;
    return false;
  }
  budget.remaining -= count;
  return true;
}

function unknownField(): QueryMetadataFieldDto {
  return { name: '*' };
}

function isVirtualTableName(table: string): boolean {
  const parts = table.split('.').map((part) => part.trim());
  return parts.length === 3 && VIRTUAL_TABLE_NAMES.has(parts[2].toUpperCase());
}

/**
 * Квалифицированное имя (с точкой) — признак таблицы метаданных, её табличной
 * части или виртуальной таблицы. Имена без точки (ВТ, табличные функции)
 * полей из метаданных не запрашивают.
 */
function isMetadataTableName(table: string): boolean {
  return table.includes('.');
}

export function collectQueryMetadataTables(document: QueryDocument): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const addTable = (table: string): void => {
    const name = table.trim();
    if (!isMetadataTableName(name) || seen.has(name)) {
      return;
    }
    seen.add(name);
    result.push(name);
  };
  const visitExpression = (expression: QueryExpression): void => {
    switch (expression.kind) {
      case 'literal':
      case 'parameter':
      case 'name':
        return;
      case 'unary':
        visitExpression(expression.operand);
        return;
      case 'binary':
        visitExpression(expression.left);
        visitExpression(expression.right);
        return;
      case 'between':
        visitExpression(expression.value);
        visitExpression(expression.low);
        visitExpression(expression.high);
        return;
      case 'in':
        visitExpression(expression.value);
        if ('items' in expression.target) {
          for (const item of expression.target.items) {
            visitExpression(item);
          }
        } else {
          visitQuery(expression.target);
        }
        return;
      case 'like':
        visitExpression(expression.value);
        visitExpression(expression.pattern);
        if (expression.escape !== undefined) {
          visitExpression(expression.escape);
        }
        return;
      case 'isNull':
        visitExpression(expression.value);
        return;
      case 'refs':
        visitExpression(expression.value);
        return;
      case 'cast':
        visitExpression(expression.value);
        return;
      case 'fieldAccess':
        visitExpression(expression.value);
        return;
      case 'case':
        if (expression.operand !== undefined) {
          visitExpression(expression.operand);
        }
        for (const branch of expression.branches) {
          visitExpression(branch.when);
          visitExpression(branch.then);
        }
        if (expression.otherwise !== undefined) {
          visitExpression(expression.otherwise);
        }
        return;
      case 'call':
        for (const argument of expression.arguments) {
          visitExpression(argument);
        }
        return;
      case 'subquery':
        visitQuery(expression.query);
        return;
      case 'paren':
        visitExpression(expression.expression);
        return;
    }
  };
  const visitSource = (source: QuerySource): void => {
    if (source.kind === 'subquery') {
      visitQuery(source.query);
      return;
    }
    addTable(source.table);
    for (const parameter of source.parameters ?? []) {
      if (parameter !== null) {
        visitExpression(parameter);
      }
    }
  };
  const visitQuery = (query: QuerySelectQuery): void => {
    visitBranch(query.head);
    for (const union of query.unions) {
      visitBranch(union.branch);
    }
    for (const item of query.orderBy) {
      visitExpression(item.expression);
    }
    if (query.totals !== undefined) {
      for (const aggregate of query.totals.aggregates) {
        visitExpression(aggregate.expression);
      }
      for (const group of query.totals.groupBy) {
        if (group.kind === 'field') {
          visitExpression(group.expression);
        }
      }
    }
  };
  const visitBranch = (branch: QuerySelectQuery['head']): void => {
    for (const item of branch.select) {
      visitExpression(item.expression);
    }
    if (branch.from !== null) {
      visitSource(branch.from.source);
      for (const join of branch.from.joins) {
        visitSource(join.source);
        if (join.condition !== undefined) {
          visitExpression(join.condition);
        }
      }
    }
    if (branch.where !== undefined) {
      visitExpression(branch.where);
    }
    for (const expression of branch.groupBy) {
      visitExpression(expression);
    }
    if (branch.having !== undefined) {
      visitExpression(branch.having);
    }
  };
  const visitStatement = (statement: QueryStatement): void => {
    if (statement.kind === 'select') {
      visitQuery(statement.query);
    }
  };
  for (const statement of document.statements) {
    visitStatement(statement);
  }
  return result;
}

export function inferQuerySelectItemName(item: QuerySelectItem): string | undefined {
  const alias = item.alias?.trim();
  if (alias !== undefined && alias !== '') {
    return alias;
  }
  const expression = item.expression;
  if (expression.kind === 'name') {
    const last = expression.parts.length === 0
      ? undefined
      : expression.parts[expression.parts.length - 1].trim();
    return last === undefined || last === '' || last === '*' ? undefined : last;
  }
  if (expression.kind === 'call') {
    const name = expression.name.trim();
    return name === '' ? undefined : name;
  }
  return undefined;
}

function buildMetadataIndex(
  fields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>
): ReadonlyMap<string, readonly QueryMetadataFieldDto[]> {
  const index = new Map<string, readonly QueryMetadataFieldDto[]>();
  for (const [name, list] of Object.entries(fields)) {
    index.set(name.trim().toUpperCase(), list);
  }
  return index;
}

function toResolvedField(
  field: QueryMetadataFieldDto,
  alias: string,
  origin: QueryResolvedField['origin']
): QueryResolvedField {
  return {
    ...field,
    qualifiedName: `${alias}.${field.name}`,
    origin,
  };
}

function toFieldDto(field: QueryMetadataFieldDto, name: string): QueryMetadataFieldDto {
  return {
    name,
    ...(field.synonym === undefined ? {} : { synonym: field.synonym }),
    ...(field.type === undefined ? {} : { type: field.type }),
  };
}

function findNamedField(
  parts: readonly string[],
  sources: readonly ResolvedSourceInternal[]
): QueryMetadataFieldDto | undefined {
  if (parts.length === 0) {
    return undefined;
  }
  const fieldName = parts[parts.length - 1].trim().toLowerCase();
  if (parts.length > 1) {
    const qualifier = parts.slice(0, -1).join('.').toLowerCase();
    const source = sources.find(
      (item) =>
        item.resolved.alias.toLowerCase() === qualifier ||
        item.resolved.table.toLowerCase() === qualifier
    );
    return source?.resolved.fields.find((field) => field.name.toLowerCase() === fieldName);
  }
  for (const source of sources) {
    const match = source.resolved.fields.find((field) => field.name.toLowerCase() === fieldName);
    if (match !== undefined) {
      return match;
    }
  }
  return undefined;
}

function isStarName(parts: readonly string[]): boolean {
  return parts.length > 0 && parts[parts.length - 1]?.trim() === '*';
}

function expandStar(
  parts: readonly string[],
  sources: readonly ResolvedSourceInternal[],
  result: QueryMetadataFieldDto[],
  budget: FieldResolutionBudget
): boolean {
  if (parts.length > 1) {
    const qualifier = parts.slice(0, -1).join('.').toLowerCase();
    const source = sources.find(
      (item) =>
        item.resolved.alias.toLowerCase() === qualifier ||
        item.resolved.table.toLowerCase() === qualifier
    );
    if (!source?.fieldsKnown) {
      result.push(unknownField());
      return true;
    }
    if (!reserveFields(budget, source.resolved.fields.length)) {
      return false;
    }
    for (const field of source.resolved.fields) {
      result.push(toFieldDto(field, field.name));
    }
    return true;
  }
  if (sources.length === 0 || sources.some((source) => !source.fieldsKnown)) {
    result.push(unknownField());
    return true;
  }
  const total = sources.reduce((sum, source) => sum + source.resolved.fields.length, 0);
  if (!reserveFields(budget, total)) {
    return false;
  }
  for (const source of sources) {
    for (const field of source.resolved.fields) {
      result.push(toFieldDto(field, field.name));
    }
  }
  return true;
}

function computeSelectFields(
  select: readonly QuerySelectItem[],
  sources: readonly ResolvedSourceInternal[],
  budget: FieldResolutionBudget
): readonly QueryMetadataFieldDto[] {
  const result: QueryMetadataFieldDto[] = [];
  for (const item of select) {
    if (budget.remaining === 0) {
      result.push(unknownField());
      break;
    }
    const alias = item.alias?.trim() ?? '';
    if (alias !== '') {
      const expression = item.expression;
      const matched = expression.kind === 'name' && !isStarName(expression.parts)
        ? findNamedField(expression.parts, sources)
        : undefined;
      reserveFields(budget, 1);
      result.push(matched === undefined ? { name: alias } : toFieldDto(matched, alias));
      continue;
    }
    const expression = item.expression;
    if (expression.kind === 'name') {
      if (isStarName(expression.parts)) {
        if (!expandStar(expression.parts, sources, result, budget)) {
          result.push(unknownField());
          break;
        }
        continue;
      }
      const last = expression.parts.length === 0
        ? undefined
        : expression.parts[expression.parts.length - 1].trim();
      if (last === undefined || last === '') {
        continue;
      }
      const matched = findNamedField(expression.parts, sources);
      reserveFields(budget, 1);
      result.push(matched === undefined ? { name: last } : toFieldDto(matched, last));
      continue;
    }
    if (expression.kind === 'call') {
      const name = expression.name.trim();
      if (name !== '') {
        reserveFields(budget, 1);
        result.push({ name });
      }
    }
  }
  return result;
}

function buildKnownSource(
  alias: string,
  table: string,
  fields: readonly QueryMetadataFieldDto[],
  origin: QueryResolvedField['origin'],
  budget: FieldResolutionBudget
): ResolvedSourceInternal {
  if (!reserveFields(budget, fields.length)) {
    return { resolved: { alias, table, fields: [] }, fieldsKnown: false };
  }
  return {
    resolved: {
      alias,
      table,
      fields: fields.map((field) => toResolvedField(field, alias, origin)),
    },
    fieldsKnown: true,
  };
}

function resolveSource(
  source: QuerySource,
  tempTables: ReadonlyMap<string, TempTableEntry>,
  metadataIndex: ReadonlyMap<string, readonly QueryMetadataFieldDto[]>,
  budget: FieldResolutionBudget
): ResolvedSourceInternal | undefined {
  if (source.kind === 'subquery') {
    const alias = source.alias.trim();
    if (alias === '') {
      return undefined;
    }
    const fields = resolveBranch(source.query.head, tempTables, metadataIndex, budget).fields;
    return buildKnownSource(alias, '', fields, 'subquery', budget);
  }
  const table = source.table.trim();
  if (table === '') {
    return undefined;
  }
  const aliasText = source.alias?.trim() ?? '';
  const alias = aliasText === '' ? table : aliasText;
  const temp = tempTables.get(normalizeQueryTempTableName(table));
  if (temp !== undefined) {
    return buildKnownSource(alias, table, temp.fields, 'temp', budget);
  }
  const metadata = metadataIndex.get(table.toUpperCase());
  if (metadata !== undefined) {
    const origin: QueryResolvedField['origin'] = isVirtualTableName(table) ? 'virtual' : 'metadata';
    return buildKnownSource(alias, table, metadata, origin, budget);
  }
  return {
    resolved: { alias, table, fields: [] },
    fieldsKnown: false,
  };
}

function resolveBranchSources(
  branch: QuerySelectBranch,
  tempTables: ReadonlyMap<string, TempTableEntry>,
  metadataIndex: ReadonlyMap<string, readonly QueryMetadataFieldDto[]>,
  budget: FieldResolutionBudget
): ResolvedSourceInternal[] {
  const sources: ResolvedSourceInternal[] = [];
  if (branch.from === null) {
    return sources;
  }
  const first = resolveSource(branch.from.source, tempTables, metadataIndex, budget);
  if (first !== undefined) {
    sources.push(first);
  }
  for (const join of branch.from.joins) {
    const joined = resolveSource(join.source, tempTables, metadataIndex, budget);
    if (joined !== undefined) {
      sources.push(joined);
    }
  }
  return sources;
}

function resolveBranch(
  branch: QuerySelectBranch,
  tempTables: ReadonlyMap<string, TempTableEntry>,
  metadataIndex: ReadonlyMap<string, readonly QueryMetadataFieldDto[]>,
  budget: FieldResolutionBudget
): ResolvedBranch {
  const sources = resolveBranchSources(branch, tempTables, metadataIndex, budget);
  return {
    sources,
    fields: computeSelectFields(branch.select, sources, budget),
  };
}

function buildTempTableEntries(
  tempTables: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>
): ReadonlyMap<string, TempTableEntry> {
  const entries = new Map<string, TempTableEntry>();
  for (const [name, fields] of Object.entries(tempTables)) {
    const trimmed = name.trim();
    entries.set(normalizeQueryTempTableName(trimmed), { name: trimmed, fields });
  }
  return entries;
}

function snapshotTempTables(
  tempTables: ReadonlyMap<string, TempTableEntry>
): Record<string, readonly QueryMetadataFieldDto[]> {
  const snapshot: Record<string, readonly QueryMetadataFieldDto[]> = {};
  for (const entry of tempTables.values()) {
    snapshot[entry.name] = entry.fields;
  }
  return snapshot;
}

function resolveBranchSourceList(
  branch: QuerySelectBranch,
  tempTables: ReadonlyMap<string, TempTableEntry>,
  metadataIndex: ReadonlyMap<string, readonly QueryMetadataFieldDto[]>,
  budget: FieldResolutionBudget
): readonly QueryResolvedSource[] {
  return resolveBranch(branch, tempTables, metadataIndex, budget).sources.map(
    (item) => item.resolved
  );
}

/**
 * Разрешает источники и поля произвольного запроса (например, подзапроса)
 * в переданном контексте ВТ: подсказки внутри подзапроса не должны видеть
 * псевдонимы внешней ветви, но видят ВТ предыдущих инструкций пакета.
 */
export function resolveQuerySelectQuerySources(
  query: QuerySelectQuery,
  context: QuerySelectQueryResolverContext
): QueryStatementSources {
  const metadataIndex = buildMetadataIndex(context.metadataFields);
  const tempTables = buildTempTableEntries(context.tempTables ?? {});
  const budget = createFieldBudget();
  return {
    head: resolveBranchSourceList(query.head, tempTables, metadataIndex, budget),
    unions: query.unions.map((union) =>
      resolveBranchSourceList(union.branch, tempTables, metadataIndex, budget)
    ),
  };
}

export function resolveQueryDocumentFields(
  document: QueryDocument,
  context: QueryFieldResolverContext
): QueryDocumentFieldsResult {
  const metadataIndex = buildMetadataIndex(context.metadataFields);
  const budget = createFieldBudget();
  const tempTables = new Map<string, TempTableEntry>();
  const tempTableResult: Record<string, readonly QueryMetadataFieldDto[]> = {};
  const statementSources: QueryStatementSources[] = [];
  const statementTempTables: Record<string, readonly QueryMetadataFieldDto[]>[] = [];

  for (const statement of document.statements) {
    // Снимок до инструкции: подзапросы видят ВТ предыдущих инструкций,
    // но не ВТ, создаваемую текущим ПОМЕСТИТЬ.
    statementTempTables.push(snapshotTempTables(tempTables));
    if (statement.kind === 'drop') {
      tempTables.delete(normalizeQueryTempTableName(statement.table));
      statementSources.push({ head: [], unions: [] });
      continue;
    }
    const head = resolveBranch(statement.query.head, tempTables, metadataIndex, budget);
    const headSources = head.sources.map((item) => item.resolved);
    // Ветви объединения резолвятся в том же контексте ВТ, созданных предыдущими
    // инструкциями, но не видят ВТ текущего ПОМЕСТИТЬ до его завершения.
    const unionSources = statement.query.unions.map((union) =>
      resolveBranchSourceList(union.branch, tempTables, metadataIndex, budget)
    );
    statementSources.push({ head: headSources, unions: unionSources });

    const into = statement.into?.trim() ?? '';
    if (into !== '') {
      tempTableResult[into] = head.fields;
      tempTables.set(normalizeQueryTempTableName(into), { name: into, fields: head.fields });
    }
  }

  return {
    tempTables: tempTableResult,
    statementSources,
    statementTempTables,
  };
}
