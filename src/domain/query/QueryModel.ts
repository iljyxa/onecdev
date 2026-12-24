/**
 * Модель статического запроса 1С для визуального конструктора.
 * Чистый домен: без vscode, fs и path.
 */
import { tokenizeQuery } from './QueryTokenizer';
import { generateQuery } from './QueryGenerator';
import { parseQuery } from './QueryParser';
import { findQueryExpressionProblem } from './QueryExpression';

export type QueryAggregateFunction = 'СУММА' | 'КОЛИЧЕСТВО' | 'МИН' | 'МАКС' | 'СРЕДНЕЕ';

export const QUERY_AGGREGATE_FUNCTIONS: readonly QueryAggregateFunction[] = [
  'СУММА',
  'КОЛИЧЕСТВО',
  'МИН',
  'МАКС',
  'СРЕДНЕЕ',
];

export type QueryJoinKind = 'inner' | 'left' | 'right' | 'full';
export type QuerySortDirection = 'asc' | 'desc';

export interface QuerySelectItem {
  /** Поле или выражение; для агрегата — его аргумент. */
  readonly expression: string;
  readonly alias?: string;
  readonly aggregate?: QueryAggregateFunction;
}

export interface QuerySource {
  readonly table: string;
  readonly alias?: string;
}

export interface QueryJoin {
  readonly kind: QueryJoinKind;
  readonly source: QuerySource;
  readonly condition: string;
}

export interface QueryOrderItem {
  readonly expression: string;
  readonly direction?: QuerySortDirection;
}

export interface QueryModel {
  readonly distinct: boolean;
  readonly select: readonly QuerySelectItem[];
  readonly from: QuerySource | null;
  readonly joins: readonly QueryJoin[];
  readonly where: string;
  readonly groupBy: readonly string[];
  readonly having: string;
  readonly orderBy: readonly QueryOrderItem[];
  readonly autoOrder: boolean;
  readonly trailingSemicolon: boolean;
}

export function createEmptyQueryModel(): QueryModel {
  return {
    distinct: false,
    select: [],
    from: null,
    joins: [],
    where: '',
    groupBy: [],
    having: '',
    orderBy: [],
    autoOrder: false,
    trailingSemicolon: false,
  };
}

const IDENTIFIER = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const FORBIDDEN_TOP_LEVEL_WORDS = new Set([
  'ВЫБРАТЬ', 'SELECT', 'ИЗ', 'FROM', 'ГДЕ', 'WHERE', 'СГРУППИРОВАТЬ', 'GROUP', 'ИМЕЮЩИЕ', 'HAVING',
  'УПОРЯДОЧИТЬ', 'ORDER', 'АВТОУПОРЯДОЧИВАНИЕ', 'AUTOORDER', 'ОБЪЕДИНИТЬ', 'UNION',
  'ПОМЕСТИТЬ', 'INTO', 'УНИЧТОЖИТЬ', 'DROP', 'ИТОГИ', 'TOTALS', 'ПЕРВЫЕ', 'TOP', 'КАК', 'AS',
]);
const RESERVED_ALIAS_WORDS = new Set([
  ...FORBIDDEN_TOP_LEVEL_WORDS,
  'ЛЕВОЕ', 'LEFT', 'ПРАВОЕ', 'RIGHT', 'ПОЛНОЕ', 'FULL', 'ВНУТРЕННЕЕ', 'INNER', 'ВНЕШНЕЕ', 'OUTER',
  'СОЕДИНЕНИЕ', 'JOIN', 'ПО', 'ON', 'РАЗЛИЧНЫЕ', 'DISTINCT', 'ВОЗР', 'УБЫВ', 'ASC', 'DESC',
]);

/** Структурная и синтаксическая проверка модели перед сборкой текста запроса. */
export function validateQueryModel(model: QueryModel): string[] {
  const errors: string[] = [];
  if (model.from === null || model.from.table.trim() === '') {
    errors.push('Не выбрана таблица источника (ИЗ).');
  } else {
    validateTableName(model.from.table, 'Таблица источника', errors);
    validateAlias(model.from.alias, 'Псевдоним таблицы источника', errors);
  }
  if (model.select.length === 0) {
    errors.push('Не выбрано ни одного поля.');
  }
  for (const item of model.select) {
    validateSelectItem(item, errors);
    validateAlias(item.alias, 'Псевдоним поля', errors);
  }
  for (const join of model.joins) {
    if (join.source.table.trim() === '') {
      errors.push('Не задана таблица соединения.');
    } else {
      validateTableName(join.source.table, 'Таблица соединения', errors);
      validateAlias(join.source.alias, 'Псевдоним таблицы соединения', errors);
    }
    if (join.condition.trim() === '') {
      errors.push('Не задано условие соединения (ПО).');
    } else {
      validateExpression(join.condition, 'условия соединения (ПО)', errors);
    }
  }
  if (model.where.trim() !== '') {
    validateExpression(model.where, 'условия отбора (ГДЕ)', errors);
  }
  for (const expression of model.groupBy) {
    if (expression.trim() === '') {
      errors.push('Поле группировки не может быть пустым.');
    } else {
      validateExpression(expression, 'группировки', errors);
    }
  }
  if (model.having.trim() !== '') {
    validateExpression(model.having, 'условия ИМЕЮЩИЕ', errors);
  }
  for (const item of model.orderBy) {
    if (item.expression.trim() === '') {
      errors.push('Поле сортировки не может быть пустым.');
    } else {
      validateExpression(item.expression, 'сортировки', errors);
    }
  }

  if (errors.length > 0) {
    return errors;
  }
  const generated = generateQuery(model);
  const parsed = parseQuery(generated);
  if (!parsed.ok) {
    errors.push(`Запрос не прошёл проверку: ${parsed.reason}`);
  }
  return errors;
}

function validateTableName(table: string, label: string, errors: string[]): void {
  const parts = table.trim().split('.');
  if (
    parts.length < 1 ||
    parts.length > 3 ||
    parts.some((part) => !IDENTIFIER.test(part))
  ) {
    errors.push(`${label} содержит некорректное имя: «${table.trim()}».`);
  }
}

function validateAlias(alias: string | undefined, label: string, errors: string[]): void {
  if (alias === undefined) {
    return;
  }
  if (!IDENTIFIER.test(alias) || RESERVED_ALIAS_WORDS.has(alias.toUpperCase())) {
    errors.push(`${label} содержит некорректное имя: «${alias}».`);
  }
}

function validateSelectItem(item: QuerySelectItem, errors: string[]): void {
  const expression = item.expression.trim();
  if (expression === '') {
    errors.push('Поле в списке выбора не может быть пустым.');
    return;
  }
  if (item.aggregate !== undefined && !QUERY_AGGREGATE_FUNCTIONS.includes(item.aggregate)) {
    errors.push(`Неизвестная агрегатная функция: ${item.aggregate}.`);
    return;
  }
  if (expression === '*') {
    if (item.aggregate === undefined || item.aggregate === 'КОЛИЧЕСТВО') {
      return;
    }
    errors.push('Символ * допустим только в списке выбора или в агрегате КОЛИЧЕСТВО(*).');
    return;
  }
  if (item.aggregate !== undefined) {
    const distinctMatch = /^(?:РАЗЛИЧНЫЕ|DISTINCT)\s+(.+)$/isu.exec(expression);
    if (distinctMatch !== null) {
      const argument = distinctMatch[1].trim();
      if (argument === '*') {
        errors.push('Аргумент * не допускается с РАЗЛИЧНЫЕ.');
        return;
      }
      validateExpression(argument, 'поля выбора', errors);
      return;
    }
  }
  validateExpression(expression, 'поля выбора', errors);
}

function validateExpression(expression: string, label: string, errors: string[]): void {
  const tokens = tokenizeQuery(expression);
  if (tokens.some((item) => item.kind === 'comment')) {
    errors.push(`Комментарии в выражении ${label} не поддерживаются.`);
    return;
  }
  if (tokens.some((item) => item.kind === 'string' && item.closed === false)) {
    errors.push(`Незакрытый строковый литерал в выражении ${label}.`);
    return;
  }
  if (tokens.some((item, index) =>
    item.kind === 'word' &&
    (item.upper === 'ВЫБРАТЬ' || item.upper === 'SELECT') &&
    (index === 0 || tokens[index - 1].raw !== '.')
  )) {
    errors.push('Вложенные запросы не поддерживаются.');
    return;
  }
  const problem = findQueryExpressionProblem(tokens);
  if (problem !== undefined) {
    errors.push(`Некорректное выражение ${label}: ${problem}.`);
  }
}
