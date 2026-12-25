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
import {
  QUERY_TABLE_KIND_DEFS,
  isQueryBaseRegisterTableName,
  normalizeQueryTempTableName,
} from './QueryTableCatalog';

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
  /**
   * Снимок ВТ до начала каждой инструкции: подзапросы видят только ВТ
   * предыдущих инструкций. Элементы материализуются лениво при чтении,
   * чтобы не копировать всю карту ВТ на каждую инструкцию пакета.
   */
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
      ...table.aliases.map((alias) => alias.toUpperCase()),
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
  return (
    parts.length === 3 &&
    (VIRTUAL_TABLE_NAMES.has(parts[2].toUpperCase()) ||
      isQueryBaseRegisterTableName(parts[2]))
  );
}

/**
 * Квалифицированное имя (с точкой) — признак таблицы метаданных, её табличной
 * части или виртуальной таблицы. Имена без точки (ВТ, табличные функции)
 * полей из метаданных не запрашивают.
 */
function isMetadataTableName(table: string): boolean {
  return table.includes('.');
}

type ResolverTraversalTask =
  | { readonly kind: 'expression'; readonly expression: QueryExpression }
  | { readonly kind: 'query'; readonly query: QuerySelectQuery }
  | { readonly kind: 'branch'; readonly branch: QuerySelectBranch }
  | { readonly kind: 'source'; readonly source: QuerySource }
  | { readonly kind: 'statement'; readonly statement: QueryStatement };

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
  const stack: ResolverTraversalTask[] = [];
  for (let index = document.statements.length - 1; index >= 0; index--) {
    stack.push({ kind: 'statement', statement: document.statements[index] });
  }
  // Явный стек вместо рекурсии: плоская цепочка бинарных операторов
  // может быть сколь угодно длинной и не должна переполнять стек вызовов.
  while (stack.length > 0) {
    const task = stack[stack.length - 1];
    stack.length -= 1;
    switch (task.kind) {
      case 'statement':
        if (task.statement.kind === 'select') {
          const indexBy = task.statement.indexBy;
          if (indexBy !== undefined) {
            for (let index = indexBy.length - 1; index >= 0; index--) {
              stack.push({ kind: 'expression', expression: indexBy[index] });
            }
          }
          stack.push({ kind: 'query', query: task.statement.query });
        }
        break;
      case 'query': {
        const query = task.query;
        if (query.totals !== undefined) {
          for (let index = query.totals.groupBy.length - 1; index >= 0; index--) {
            const group = query.totals.groupBy[index];
            if (group.kind === 'field') {
              const periods = group.periods;
              if (periods !== undefined) {
                if (periods.end !== undefined) {
                  stack.push({ kind: 'expression', expression: periods.end });
                }
                if (periods.start !== undefined) {
                  stack.push({ kind: 'expression', expression: periods.start });
                }
                stack.push({ kind: 'expression', expression: periods.periodicity });
              }
              stack.push({ kind: 'expression', expression: group.expression });
            }
          }
          for (let index = query.totals.aggregates.length - 1; index >= 0; index--) {
            stack.push({ kind: 'expression', expression: query.totals.aggregates[index].expression });
          }
        }
        for (let index = query.orderBy.length - 1; index >= 0; index--) {
          stack.push({ kind: 'expression', expression: query.orderBy[index].expression });
        }
        for (let index = query.unions.length - 1; index >= 0; index--) {
          stack.push({ kind: 'branch', branch: query.unions[index].branch });
        }
        stack.push({ kind: 'branch', branch: query.head });
        break;
      }
      case 'branch': {
        const branch = task.branch;
        if (branch.having !== undefined) {
          stack.push({ kind: 'expression', expression: branch.having });
        }
        for (let index = branch.groupBy.length - 1; index >= 0; index--) {
          stack.push({ kind: 'expression', expression: branch.groupBy[index] });
        }
        if (branch.where !== undefined) {
          stack.push({ kind: 'expression', expression: branch.where });
        }
        if (branch.from !== null) {
          for (let index = branch.from.joins.length - 1; index >= 0; index--) {
            const join = branch.from.joins[index];
            if (join.condition !== undefined) {
              stack.push({ kind: 'expression', expression: join.condition });
            }
            stack.push({ kind: 'source', source: join.source });
          }
          stack.push({ kind: 'source', source: branch.from.source });
        }
        for (let index = branch.select.length - 1; index >= 0; index--) {
          stack.push({ kind: 'expression', expression: branch.select[index].expression });
        }
        break;
      }
      case 'source': {
        const source = task.source;
        if (source.kind === 'subquery') {
          stack.push({ kind: 'query', query: source.query });
          break;
        }
        addTable(source.table);
        const parameters = source.parameters ?? [];
        for (let index = parameters.length - 1; index >= 0; index--) {
          const parameter = parameters[index];
          if (parameter !== null) {
            stack.push({ kind: 'expression', expression: parameter });
          }
        }
        break;
      }
      case 'expression': {
        const expression = task.expression;
        switch (expression.kind) {
          case 'literal':
          case 'parameter':
          case 'name':
            break;
          case 'unary':
            stack.push({ kind: 'expression', expression: expression.operand });
            break;
          case 'binary':
            stack.push({ kind: 'expression', expression: expression.right });
            stack.push({ kind: 'expression', expression: expression.left });
            break;
          case 'between':
            stack.push({ kind: 'expression', expression: expression.high });
            stack.push({ kind: 'expression', expression: expression.low });
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'in': {
            if ('items' in expression.target) {
              const items = expression.target.items;
              for (let index = items.length - 1; index >= 0; index--) {
                stack.push({ kind: 'expression', expression: items[index] });
              }
            } else {
              stack.push({ kind: 'query', query: expression.target });
            }
            if ('values' in expression) {
              for (let index = expression.values.length - 1; index >= 0; index--) {
                stack.push({ kind: 'expression', expression: expression.values[index] });
              }
            } else {
              stack.push({ kind: 'expression', expression: expression.value });
            }
            break;
          }
          case 'like':
            if (expression.escape !== undefined) {
              stack.push({ kind: 'expression', expression: expression.escape });
            }
            stack.push({ kind: 'expression', expression: expression.pattern });
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'isNull':
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'refs':
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'cast':
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'fieldAccess':
            stack.push({ kind: 'expression', expression: expression.value });
            break;
          case 'case':
            if (expression.otherwise !== undefined) {
              stack.push({ kind: 'expression', expression: expression.otherwise });
            }
            for (let index = expression.branches.length - 1; index >= 0; index--) {
              const branch = expression.branches[index];
              stack.push({ kind: 'expression', expression: branch.then });
              stack.push({ kind: 'expression', expression: branch.when });
            }
            if (expression.operand !== undefined) {
              stack.push({ kind: 'expression', expression: expression.operand });
            }
            break;
          case 'call':
            for (let index = expression.arguments.length - 1; index >= 0; index--) {
              stack.push({ kind: 'expression', expression: expression.arguments[index] });
            }
            break;
          case 'subquery':
            stack.push({ kind: 'query', query: expression.query });
            break;
          case 'paren':
            stack.push({ kind: 'expression', expression: expression.expression });
            break;
        }
        break;
      }
    }
  }
  return result;
}

export function inferQuerySelectItemName(item: QuerySelectItem): string | undefined {
  const alias = item.alias?.trim();
  if (alias !== undefined && alias !== '') {
    return alias;
  }
  if (item.nestedFields !== undefined) {
    if (item.nestedFields.length !== 1) {
      return undefined;
    }
    const field = item.nestedFields[0];
    const fieldAlias = field.alias?.trim();
    if (fieldAlias !== undefined && fieldAlias !== '') {
      return fieldAlias;
    }
    const fieldName = field.name.trim();
    return fieldName === '' || fieldName === '*' ? undefined : fieldName;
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
  if (expression.kind === 'fieldAccess') {
    const name = expression.field.trim();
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

/**
 * Имя единственной колонки вложенной выборки `Т.Товары.(...)` без псевдонима:
 * платформа отдаёт одну колонку по последней части пути (`Товары`), а не
 * отдельные колонки вложенных полей.
 */
function nestedSelectionName(item: QuerySelectItem): string | undefined {
  const expression = item.expression;
  if (expression.kind !== 'name' || expression.parts.length === 0) {
    return undefined;
  }
  const last = expression.parts[expression.parts.length - 1].trim();
  return last === '' || last === '*' ? undefined : last;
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
    if (item.nestedFields !== undefined) {
      const name = nestedSelectionName(item);
      if (name === undefined) {
        continue;
      }
      reserveFields(budget, 1);
      result.push({ name });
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
      continue;
    }
    if (expression.kind === 'fieldAccess') {
      // Постфиксный доступ `ВЫРАЗИТЬ(...).Поле` без псевдонима отдаёт колонку
      // с именем последнего поля (как и обращение к полю `Т.Поле`).
      const name = expression.field.trim();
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
  // `*` — внутренний маркер неизвестных полей ВТ/подзапроса, а не колонка:
  // в подсказки и разрешённые поля он не попадает, а источник считается
  // неполностью известным, чтобы `*` и дальше раскрывался как неизвестный.
  const unknown = fields.some((field) => field.name === '*');
  const knownFields = fields.filter((field) => field.name !== '*');
  if (!reserveFields(budget, knownFields.length)) {
    return { resolved: { alias, table, fields: [] }, fieldsKnown: false };
  }
  return {
    resolved: {
      alias,
      table,
      fields: knownFields.map((field) => toResolvedField(field, alias, origin)),
    },
    fieldsKnown: !unknown,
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
  // Null-прототип не даёт имени ВТ `__proto__` подменить прототип словаря;
  // поверхностная копия сохраняет собственный ключ и обычный прототип DTO.
  const snapshot = Object.create(null) as Record<string, readonly QueryMetadataFieldDto[]>;
  for (const entry of tempTables.values()) {
    snapshot[entry.name] = entry.fields;
  }
  return { ...snapshot };
}

type TempTableSnapshot = Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;

interface TempTableVersion {
  readonly previous: TempTableVersion | undefined;
  readonly name: string;
  /** `undefined` — операция УНИЧТОЖИТЬ; иначе создание/замена ВТ. */
  readonly fields: readonly QueryMetadataFieldDto[] | undefined;
}

function materializeTempTables(version: TempTableVersion | undefined): TempTableSnapshot {
  const operations: TempTableVersion[] = [];
  for (let node = version; node !== undefined; node = node.previous) {
    operations.push(node);
  }
  const tempTables = new Map<string, TempTableEntry>();
  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index];
    const key = normalizeQueryTempTableName(operation.name);
    if (operation.fields === undefined) {
      tempTables.delete(key);
    } else {
      tempTables.set(key, { name: operation.name, fields: operation.fields });
    }
  }
  return snapshotTempTables(tempTables);
}

/**
 * Снимки ВТ хранятся версиями операций и материализуются только для
 * запрошенной инструкции: N последовательных ПОМЕСТИТЬ иначе дают N² записей.
 */
function createStatementTempTables(
  versions: readonly (TempTableVersion | undefined)[]
): readonly TempTableSnapshot[] {
  const snapshots: TempTableSnapshot[] = new Array<TempTableSnapshot>(versions.length);
  for (let index = 0; index < versions.length; index++) {
    let cached: TempTableSnapshot | undefined;
    Object.defineProperty(snapshots, index, {
      enumerable: true,
      configurable: true,
      get: () => (cached ??= materializeTempTables(versions[index])),
    });
  }
  return snapshots;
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
  const tempTableResult = Object.create(null) as Record<string, readonly QueryMetadataFieldDto[]>;
  const statementSources: QueryStatementSources[] = [];
  const statementVersions: (TempTableVersion | undefined)[] = [];
  let currentVersion: TempTableVersion | undefined;

  for (const statement of document.statements) {
    // Снимок до инструкции: подзапросы видят ВТ предыдущих инструкций,
    // но не ВТ, создаваемую текущим ПОМЕСТИТЬ. Храним только версию,
    // а полный словарь материализуем лениво при чтении снимка.
    statementVersions.push(currentVersion);
    if (statement.kind === 'drop') {
      const name = statement.table.trim();
      tempTables.delete(normalizeQueryTempTableName(name));
      currentVersion = { previous: currentVersion, name, fields: undefined };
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
      currentVersion = { previous: currentVersion, name: into, fields: head.fields };
    }
  }

  return {
    tempTables: { ...tempTableResult },
    statementSources,
    statementTempTables: createStatementTempTables(statementVersions),
  };
}
