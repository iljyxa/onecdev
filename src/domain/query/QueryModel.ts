/**
 * AST языка запросов 1С: пакет, запросы, источники и выражения.
 * Содержит только типы и константы модели; чистый домен без vscode/fs/path.
 */

export type QueryJoinKind = 'inner' | 'left' | 'right' | 'full' | 'cross';
export type QuerySortDirection = 'asc' | 'desc';
export type QueryAggregateFunction = 'СУММА' | 'КОЛИЧЕСТВО' | 'МИН' | 'МАКС' | 'СРЕДНЕЕ';

export const QUERY_AGGREGATE_FUNCTIONS: readonly QueryAggregateFunction[] = [
  'СУММА',
  'КОЛИЧЕСТВО',
  'МИН',
  'МАКС',
  'СРЕДНЕЕ',
];

export interface QueryComment {
  /** В языке запросов 1С комментарии только однострочные `//`. */
  readonly kind: 'line';
  readonly raw: string;
}

/** Лексическая форма комментария: `//` и никаких переводов строк внутри. */
export function isValidQueryCommentRaw(raw: string): boolean {
  return raw.startsWith('//') && !raw.includes('\n') && !raw.includes('\r');
}

export interface QueryTopClause {
  readonly count: string;
  readonly comments?: readonly QueryComment[];
}

/** Поле выборки вложенной таблицы: `Т.Товары.(Номенклатура КАК Н)`. */
export interface QuerySelectNestedField {
  readonly name: string;
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}

export interface QuerySelectItem {
  readonly expression: QueryExpression;
  /** Необязательный список полей вложенной таблицы после пути `Т.Товары.(...)`. */
  readonly nestedFields?: readonly QuerySelectNestedField[];
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}

export interface QueryOrderItem {
  readonly expression: QueryExpression;
  readonly direction?: QuerySortDirection;
  readonly comments?: readonly QueryComment[];
}

export interface QueryTotalItem {
  readonly expression: QueryExpression;
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}

export interface QueryTotals {
  readonly aggregates: readonly QueryTotalItem[];
  readonly groupBy: readonly QueryTotalsGroup[];
  readonly comments?: readonly QueryComment[];
}

/**
 * Дополнение группировки итогов `ПЕРИОДАМИ(периодичность, начало, конец)`:
 * границы периода необязательны, поэтому пропущенный слот хранится как
 * отсутствующее свойство, а не как пустое выражение.
 */
export interface QueryTotalsPeriods {
  readonly periodicity: QueryExpression;
  readonly start?: QueryExpression;
  readonly end?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export type QueryTotalsGroup =
  | { readonly kind: 'overall'; readonly comments?: readonly QueryComment[] }
  | {
      readonly kind: 'field';
      readonly expression: QueryExpression;
      readonly hierarchy: 'none' | 'hierarchy' | 'onlyHierarchy';
      readonly periods?: QueryTotalsPeriods;
      readonly comments?: readonly QueryComment[];
    };

export interface QueryTableSource {
  readonly kind: 'table';
  /** Имя таблицы; `&Имя` — параметр-таблица (таблица значений или результат запроса из BSL). */
  readonly table: string;
  /** Позиционные параметры; `null` — пропущенный слот (например, `Таблица(, Условие = &У)`). */
  readonly parameters?: readonly (QueryExpression | null)[];
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}

export interface QuerySubquerySource {
  readonly kind: 'subquery';
  readonly query: QuerySelectQuery;
  readonly alias: string;
  readonly comments?: readonly QueryComment[];
}

export type QuerySource = QueryTableSource | QuerySubquerySource;

export interface QueryExplicitJoin {
  readonly kind: Exclude<QueryJoinKind, 'cross'>;
  readonly source: QuerySource;
  readonly condition: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

/** Источник через запятую в ИЗ — декартово произведение без условия ПО. */
export interface QueryCommaJoin {
  readonly kind: 'cross';
  readonly source: QuerySource;
  readonly condition?: undefined;
  readonly comments?: readonly QueryComment[];
}

export type QueryJoin = QueryExplicitJoin | QueryCommaJoin;

export interface QueryFromClause {
  readonly source: QuerySource;
  readonly joins: readonly QueryJoin[];
}

export interface QuerySelectBranch {
  readonly allowed?: boolean;
  readonly distinct: boolean;
  readonly top?: QueryTopClause;
  readonly select: readonly QuerySelectItem[];
  readonly from: QueryFromClause | null;
  readonly where?: QueryExpression;
  readonly groupBy: readonly QueryExpression[];
  readonly having?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export interface QueryUnionBranch {
  readonly all: boolean;
  readonly branch: QuerySelectBranch;
  readonly comments?: readonly QueryComment[];
}

/** Таблица в секции `ДЛЯ ИЗМЕНЕНИЯ`/`FOR UPDATE`: имя или псевдоним источника. */
export interface QueryForUpdateTable {
  readonly name: string;
  readonly comments?: readonly QueryComment[];
}

/** Секция `ДЛЯ ИЗМЕНЕНИЯ [Т1, Т2]`: пустой список означает блокировку всех таблиц запроса. */
export interface QueryForUpdate {
  readonly tables: readonly QueryForUpdateTable[];
  readonly comments?: readonly QueryComment[];
}

export interface QuerySelectQuery {
  readonly head: QuerySelectBranch;
  readonly unions: readonly QueryUnionBranch[];
  readonly orderBy: readonly QueryOrderItem[];
  readonly autoOrder: boolean;
  readonly totals?: QueryTotals;
  readonly forUpdate?: QueryForUpdate;
}

export interface QueryDocument {
  readonly statements: readonly QueryStatement[];
  readonly trailingComments?: readonly QueryComment[];
}

export type QueryStatement = QuerySelectStatement | QueryDropStatement;

export interface QuerySelectStatement {
  readonly kind: 'select';
  readonly into?: string;
  readonly query: QuerySelectQuery;
  /** Поля индекса временной таблицы: `ИНДЕКСИРОВАТЬ ПО ...` (только с ПОМЕСТИТЬ). */
  readonly indexBy?: readonly QueryExpression[];
  readonly terminated: boolean;
  readonly comments?: readonly QueryComment[];
}

export interface QueryDropStatement {
  readonly kind: 'drop';
  readonly table: string;
  readonly terminated: boolean;
  readonly comments?: readonly QueryComment[];
}

export type QueryExpression =
  | QueryLiteralExpression
  | QueryParameterExpression
  | QueryNameExpression
  | QueryUnaryExpression
  | QueryBinaryExpression
  | QueryBetweenExpression
  | QueryInExpression
  | QueryLikeExpression
  | QueryIsNullExpression
  | QueryRefsExpression
  | QueryCastExpression
  | QueryCaseExpression
  | QueryCallExpression
  | QueryFieldAccessExpression
  | QuerySubqueryExpression
  | QueryParenExpression;

export interface QueryLiteralExpression {
  readonly kind: 'literal';
  readonly literalKind: 'string' | 'number' | 'boolean' | 'null';
  readonly raw: string;
  readonly comments?: readonly QueryComment[];
}

export interface QueryParameterExpression {
  readonly kind: 'parameter';
  readonly name: string;
  readonly comments?: readonly QueryComment[];
}

export interface QueryNameExpression {
  readonly kind: 'name';
  readonly parts: readonly string[];
  readonly comments?: readonly QueryComment[];
}

export interface QueryUnaryExpression {
  readonly kind: 'unary';
  readonly operator: '+' | '-' | 'NOT';
  readonly operand: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export type QueryBinaryOperator =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '='
  | '<>'
  | '<'
  | '<='
  | '>'
  | '>='
  | 'AND'
  | 'OR';

export interface QueryBinaryExpression {
  readonly kind: 'binary';
  readonly operator: QueryBinaryOperator;
  readonly left: QueryExpression;
  readonly right: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export interface QueryBetweenExpression {
  readonly kind: 'between';
  readonly value: QueryExpression;
  readonly low: QueryExpression;
  readonly high: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}

export interface QueryExpressionList {
  readonly items: readonly QueryExpression[];
}

interface QueryInExpressionBase {
  readonly kind: 'in';
  readonly target: QueryExpressionList | QuerySelectQuery;
  readonly hierarchy: boolean;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}

export interface QueryInSingleExpression extends QueryInExpressionBase {
  readonly value: QueryExpression;
}

/** Групповое вхождение `(Выражение 1, ..., Выражение N) В (...)`/`IN`. */
export interface QueryInValuesExpression extends QueryInExpressionBase {
  readonly values: readonly QueryExpression[];
}

export type QueryInExpression = QueryInSingleExpression | QueryInValuesExpression;

export interface QueryLikeExpression {
  readonly kind: 'like';
  readonly value: QueryExpression;
  readonly pattern: QueryExpression;
  /** Символ экранирования после СПЕЦСИМВОЛ / ESCAPE. */
  readonly escape?: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}

export interface QueryIsNullExpression {
  readonly kind: 'isNull';
  readonly value: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}

/** Проверка принадлежности выражения типу: `Выражение ССЫЛКА Тип`. */
export interface QueryRefsExpression {
  readonly kind: 'refs';
  readonly value: QueryExpression;
  readonly type: QueryTypeReference;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}

export interface QueryTypeReference {
  readonly parts: readonly string[];
  readonly parameters?: readonly string[];
  readonly comments?: readonly QueryComment[];
}

export interface QueryCastExpression {
  readonly kind: 'cast';
  readonly value: QueryExpression;
  readonly type: QueryTypeReference;
  readonly comments?: readonly QueryComment[];
}

export interface QueryCaseBranch {
  readonly when: QueryExpression;
  readonly then: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export interface QueryCaseExpression {
  readonly kind: 'case';
  readonly operand?: QueryExpression;
  readonly branches: readonly QueryCaseBranch[];
  readonly otherwise?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

export interface QueryCallExpression {
  readonly kind: 'call';
  readonly name: string;
  readonly distinct: boolean;
  readonly star: boolean;
  readonly arguments: readonly QueryExpression[];
  readonly comments?: readonly QueryComment[];
}

/** Доступ к полю результата выражения: `ВЫРАЗИТЬ(...).Номер`. */
export interface QueryFieldAccessExpression {
  readonly kind: 'fieldAccess';
  readonly value: QueryExpression;
  readonly field: string;
  readonly comments?: readonly QueryComment[];
}

export interface QuerySubqueryExpression {
  readonly kind: 'subquery';
  readonly query: QuerySelectQuery;
  readonly comments?: readonly QueryComment[];
}

export interface QueryParenExpression {
  readonly kind: 'paren';
  readonly expression: QueryExpression;
  readonly comments?: readonly QueryComment[];
}

/**
 * Заготовка инструкции для конструктора: пустой список выбора и нет источника.
 * Валидация покажет понятные ошибки, а генератор — канонический «ВЫБРАТЬ».
 */
export function createEmptySelectStatement(): QuerySelectStatement {
  return {
    kind: 'select',
    query: {
      head: {
        distinct: false,
        select: [],
        from: null,
        groupBy: [],
      },
      unions: [],
      orderBy: [],
      autoOrder: false,
    },
    terminated: false,
  };
}

export function createEmptyQueryDocument(): QueryDocument {
  return { statements: [createEmptySelectStatement()] };
}
