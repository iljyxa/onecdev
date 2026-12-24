/**
 * Модель статического запроса 1С для визуального конструктора.
 * Чистый домен: без vscode, fs и path.
 */
import { type QueryToken, tokenizeQuery } from './QueryTokenizer';
import { generateQuery } from './QueryGenerator';
import { parseQuery } from './QueryParser';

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
const BINARY_OPERATORS = new Set(['+', '-', '*', '/', '%', '=', '<>', '!=', '<=', '>=', '<', '>']);
const TRAILING_BINARY_WORDS = new Set([
  'И', 'ИЛИ', 'AND', 'OR', 'В', 'IN', 'МЕЖДУ', 'BETWEEN', 'ПОДОБНО', 'LIKE', 'ЕСТЬ', 'IS',
]);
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
    if (item.expression.trim() === '') {
      errors.push('Поле в списке выбора не может быть пустым.');
    } else if (item.aggregate !== undefined && !QUERY_AGGREGATE_FUNCTIONS.includes(item.aggregate)) {
      errors.push(`Неизвестная агрегатная функция: ${item.aggregate}.`);
    } else if (item.expression.trim() === '*' && item.aggregate === 'КОЛИЧЕСТВО') {
      // КОЛИЧЕСТВО(*) — допустимый агрегат без операнда.
    } else {
      validateExpression(item.expression, 'поля выбора', errors);
    }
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
  const problem = findExpressionProblem(tokens);
  if (problem !== undefined) {
    errors.push(`Некорректное выражение ${label}: ${problem}.`);
  }
}

function findExpressionProblem(tokens: readonly QueryToken[]): string | undefined {
  let depth = 0;
  for (const [index, current] of tokens.entries()) {
    const previous = tokenAt(tokens, index - 1);
    const next = tokenAt(tokens, index + 1);
    if (current.raw === '(') {
      depth++;
      continue;
    }
    if (current.raw === ')') {
      depth--;
      if (depth < 0) {
        return 'лишняя закрывающая скобка';
      }
      continue;
    }
    if (isQualified(tokens, index)) {
      continue;
    }
    if (current.kind === 'word' && next?.raw === '.') {
      continue;
    }
    if (current.kind === 'word' && depth === 0 && FORBIDDEN_TOP_LEVEL_WORDS.has(current.upper)) {
      return `лишнее ключевое слово ${current.raw}`;
    }
    if (current.raw === '.') {
      if (previous?.kind !== 'word' || next?.kind !== 'word') {
        return 'незавершённое обращение к полю через точку';
      }
      continue;
    }
    if (current.raw === ',') {
      if (
        previous === undefined ||
        next === undefined ||
        previous.raw === '(' ||
        BINARY_OPERATORS.has(previous.raw) ||
        next.raw === ')' ||
        next.raw === ',' ||
        BINARY_OPERATORS.has(next.raw)
      ) {
        return 'пустой аргумент или лишняя запятая';
      }
      continue;
    }
    if (BINARY_OPERATORS.has(current.raw)) {
      if (index === 0) {
        if (!(current.raw === '+' || current.raw === '-')) {
          return `выражение не может начинаться с оператора ${current.raw}`;
        }
        continue;
      }
      if (next === undefined) {
        return `выражение не может заканчиваться оператором ${current.raw}`;
      }
      if (next.raw === ')' || next.raw === ',' || next.raw === '.') {
        return `после оператора ${current.raw} ожидается операнд`;
      }
      if (BINARY_OPERATORS.has(next.raw) && next.raw !== '+' && next.raw !== '-') {
        return `после оператора ${current.raw} ожидается операнд`;
      }
      if (previous?.raw === '(' && !(current.raw === '+' || current.raw === '-')) {
        return `после ${previous.raw} ожидается операнд`;
      }
      continue;
    }
    if (current.kind === 'word' && depth === 0 && TRAILING_BINARY_WORDS.has(current.upper)) {
      if (
        index === 0 ||
        next === undefined ||
        next.raw === ')' ||
        next.raw === ',' ||
        BINARY_OPERATORS.has(next.raw) ||
        (next.kind === 'word' && TRAILING_BINARY_WORDS.has(next.upper))
      ) {
        return `незавершённая операция ${current.raw}`;
      }
    }
  }
  if (depth !== 0) {
    return 'несбалансированные скобки';
  }
  return undefined;
}

function tokenAt(tokens: readonly QueryToken[], index: number): QueryToken | undefined {
  return index >= 0 && index < tokens.length ? tokens[index] : undefined;
}

function isQualified(tokens: readonly QueryToken[], index: number): boolean {
  return index > 0 && tokens[index - 1].raw === '.';
}
