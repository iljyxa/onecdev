/**
 * Словарь ключевых слов языка запросов 1С: русские и английские написания
 * сводятся к каноническим русским, чтобы AST не зависел от языка исходника.
 * Чистый домен: без vscode, fs и path.
 */
import type { QueryAggregateFunction, QueryJoinKind, QuerySortDirection } from './QueryModel';

interface KeywordGroup {
  readonly canonical: string;
  readonly aliases: readonly string[];
}

const KEYWORD_GROUPS: readonly KeywordGroup[] = [
  { canonical: 'ВЫБРАТЬ', aliases: ['SELECT'] },
  { canonical: 'РАЗРЕШЕННЫЕ', aliases: ['ALLOWED'] },
  { canonical: 'РАЗЛИЧНЫЕ', aliases: ['DISTINCT'] },
  { canonical: 'ПЕРВЫЕ', aliases: ['TOP'] },
  { canonical: 'КАК', aliases: ['AS'] },
  { canonical: 'ИЗ', aliases: ['FROM'] },
  { canonical: 'ГДЕ', aliases: ['WHERE'] },
  { canonical: 'СГРУППИРОВАТЬ', aliases: ['GROUP'] },
  { canonical: 'ПО', aliases: ['BY', 'ON'] },
  { canonical: 'ИМЕЮЩИЕ', aliases: ['HAVING'] },
  { canonical: 'УПОРЯДОЧИТЬ', aliases: ['ORDER'] },
  { canonical: 'АВТОУПОРЯДОЧИВАНИЕ', aliases: ['AUTOORDER'] },
  { canonical: 'ВОЗР', aliases: ['ASC'] },
  { canonical: 'УБЫВ', aliases: ['DESC'] },
  { canonical: 'ОБЪЕДИНИТЬ', aliases: ['UNION'] },
  { canonical: 'ВСЕ', aliases: ['ALL'] },
  { canonical: 'ПОМЕСТИТЬ', aliases: ['INTO'] },
  { canonical: 'ИНДЕКСИРОВАТЬ', aliases: ['INDEX'] },
  { canonical: 'УНИЧТОЖИТЬ', aliases: ['DROP'] },
  { canonical: 'ИТОГИ', aliases: ['TOTALS'] },
  { canonical: 'ОБЩИЕ', aliases: ['OVERALL'] },
  { canonical: 'ИЕРАРХИЯ', aliases: ['ИЕРАРХИИ', 'HIERARCHY'] },
  { canonical: 'ПЕРИОДАМИ', aliases: ['PERIODS'] },
  { canonical: 'ТОЛЬКО', aliases: ['ONLY'] },
  { canonical: 'ДЛЯ', aliases: ['FOR'] },
  { canonical: 'ИЗМЕНЕНИЯ', aliases: ['UPDATE'] },
  { canonical: 'СОЕДИНЕНИЕ', aliases: ['JOIN'] },
  { canonical: 'ВНУТРЕННЕЕ', aliases: ['INNER'] },
  { canonical: 'ЛЕВОЕ', aliases: ['LEFT'] },
  { canonical: 'ПРАВОЕ', aliases: ['RIGHT'] },
  { canonical: 'ПОЛНОЕ', aliases: ['FULL'] },
  { canonical: 'ВНЕШНЕЕ', aliases: ['OUTER'] },
  { canonical: 'И', aliases: ['AND'] },
  { canonical: 'ИЛИ', aliases: ['OR'] },
  { canonical: 'НЕ', aliases: ['NOT'] },
  { canonical: 'В', aliases: ['IN'] },
  { canonical: 'МЕЖДУ', aliases: ['BETWEEN'] },
  { canonical: 'ПОДОБНО', aliases: ['LIKE'] },
  { canonical: 'СПЕЦСИМВОЛ', aliases: ['ESCAPE'] },
  { canonical: 'ССЫЛКА', aliases: ['REFS'] },
  { canonical: 'ЕСТЬ', aliases: ['IS'] },
  { canonical: 'ВЫРАЗИТЬ', aliases: ['CAST'] },
  { canonical: 'ВЫБОР', aliases: ['CASE'] },
  { canonical: 'КОГДА', aliases: ['WHEN'] },
  { canonical: 'ТОГДА', aliases: ['THEN'] },
  { canonical: 'ИНАЧЕ', aliases: ['ELSE'] },
  { canonical: 'КОНЕЦ', aliases: ['END'] },
  { canonical: 'ИСТИНА', aliases: ['TRUE'] },
  { canonical: 'ЛОЖЬ', aliases: ['FALSE'] },
  { canonical: 'NULL', aliases: [] },
];

// Слова, которые являются оператором/модификатором только в своей позиции:
// `Ссылка` — штатный реквизит и частый псевдоним, поэтому его нельзя делать
// зарезервированным словом наравне с `ВЫБРАТЬ` или `ГДЕ`.
const CONTEXTUAL_KEYWORDS = new Set<string>(['РАЗРЕШЕННЫЕ', 'СПЕЦСИМВОЛ', 'ССЫЛКА']);

const KEYWORD_BY_RAW = new Map<string, string>();
const RESERVED_WORDS = new Set<string>();
for (const group of KEYWORD_GROUPS) {
  const reserved = !CONTEXTUAL_KEYWORDS.has(group.canonical);
  if (reserved) {
    RESERVED_WORDS.add(group.canonical);
  }
  for (const form of [group.canonical, ...group.aliases]) {
    const upper = form.toUpperCase();
    KEYWORD_BY_RAW.set(upper, group.canonical);
    if (reserved) {
      RESERVED_WORDS.add(upper);
    }
  }
}

const AGGREGATE_BY_RAW: ReadonlyMap<string, QueryAggregateFunction> = new Map<
  string,
  QueryAggregateFunction
>([
  ['СУММА', 'СУММА'],
  ['SUM', 'СУММА'],
  ['КОЛИЧЕСТВО', 'КОЛИЧЕСТВО'],
  ['COUNT', 'КОЛИЧЕСТВО'],
  ['МИН', 'МИН'],
  ['MIN', 'МИН'],
  ['МАКС', 'МАКС'],
  ['MAX', 'МАКС'],
  ['СРЕДНЕЕ', 'СРЕДНЕЕ'],
  ['AVG', 'СРЕДНЕЕ'],
]);

interface FunctionGroup {
  readonly canonical: string;
  readonly aliases: readonly string[];
}

const FUNCTION_GROUPS: readonly FunctionGroup[] = [
  { canonical: 'СУММА', aliases: ['SUM'] },
  { canonical: 'КОЛИЧЕСТВО', aliases: ['COUNT'] },
  { canonical: 'МИН', aliases: ['MIN'] },
  { canonical: 'МАКС', aliases: ['MAX'] },
  { canonical: 'СРЕДНЕЕ', aliases: ['AVG'] },
  { canonical: 'ЕСТЬNULL', aliases: ['ISNULL'] },
  { canonical: 'ПОДСТРОКА', aliases: ['SUBSTRING'] },
  { canonical: 'ДЛИНАСТРОКИ', aliases: ['STRLEN'] },
  { canonical: 'ВРЕГ', aliases: ['UPPER'] },
  { canonical: 'НРЕГ', aliases: ['LOWER'] },
  { canonical: 'СОКРАТИТЬ', aliases: ['TRIM'] },
  { canonical: 'СОКРАТИТЬСЛЕВА', aliases: ['LTRIM'] },
  { canonical: 'СОКРАТИТЬСПРАВА', aliases: ['RTRIM'] },
  { canonical: 'ГОД', aliases: ['YEAR'] },
  { canonical: 'КВАРТАЛ', aliases: ['QUARTER'] },
  { canonical: 'МЕСЯЦ', aliases: ['MONTH'] },
  { canonical: 'ДЕНЬ', aliases: ['DAY'] },
  { canonical: 'ДЕНЬНЕДЕЛИ', aliases: ['WEEKDAY'] },
  { canonical: 'НЕДЕЛЯ', aliases: ['WEEK'] },
  { canonical: 'ЧАС', aliases: ['HOUR'] },
  { canonical: 'МИНУТА', aliases: ['MINUTE'] },
  { canonical: 'СЕКУНДА', aliases: ['SECOND'] },
  { canonical: 'ДОБАВИТЬКДАТЕ', aliases: ['DATEADD'] },
  { canonical: 'РАЗНОСТЬДАТ', aliases: ['DATEDIFF'] },
  { canonical: 'НАЧАЛОПЕРИОДА', aliases: ['STARTOFPERIOD'] },
  { canonical: 'КОНЕЦПЕРИОДА', aliases: ['ENDOFPERIOD'] },
  { canonical: 'ФОРМАТ', aliases: ['FORMAT'] },
  { canonical: 'ТИПЗНАЧЕНИЯ', aliases: ['VALUETYPE'] },
  { canonical: 'ТИП', aliases: ['TYPE'] },
  { canonical: 'ПРЕДСТАВЛЕНИЕ', aliases: ['PRESENTATION'] },
  { canonical: 'ЗНАЧЕНИЕ', aliases: ['VALUE'] },
  { canonical: 'СТРОКА', aliases: ['STRING'] },
  { canonical: 'ЧИСЛО', aliases: ['NUMBER'] },
  { canonical: 'ДАТА', aliases: ['DATE'] },
  { canonical: 'БУЛЕВО', aliases: ['BOOLEAN'] },
  // В языке запросов 1С функция называется ОКР (в BSL — Окр).
  { canonical: 'ОКР', aliases: ['ROUND'] },
  { canonical: 'ЦЕЛ', aliases: ['INT'] },
  { canonical: 'МОД', aliases: ['MOD'] },
  { canonical: 'ВЫРАЗИТЬ', aliases: ['CAST'] },
];

const FUNCTION_BY_RAW = new Map<string, string>();
for (const group of FUNCTION_GROUPS) {
  for (const form of [group.canonical, ...group.aliases]) {
    FUNCTION_BY_RAW.set(form.toUpperCase(), group.canonical);
  }
}

const SORT_DIRECTION_BY_KEYWORD: ReadonlyMap<string, QuerySortDirection> = new Map([
  ['ВОЗР', 'asc'],
  ['ASC', 'asc'],
  ['УБЫВ', 'desc'],
  ['DESC', 'desc'],
]);

const JOIN_KIND_BY_CANONICAL: ReadonlyMap<string, Exclude<QueryJoinKind, 'cross'>> = new Map([
  ['ВНУТРЕННЕЕ', 'inner'],
  ['ЛЕВОЕ', 'left'],
  ['ПРАВОЕ', 'right'],
  ['ПОЛНОЕ', 'full'],
]);

export function canonicalQueryKeyword(raw: string): string | undefined {
  return KEYWORD_BY_RAW.get(raw.toUpperCase());
}

export function canonicalAggregateName(raw: string): QueryAggregateFunction | undefined {
  return AGGREGATE_BY_RAW.get(raw.toUpperCase());
}

export function canonicalFunctionName(raw: string): string {
  return FUNCTION_BY_RAW.get(raw.toUpperCase()) ?? raw;
}

export function isReservedAliasWord(word: string): boolean {
  return RESERVED_WORDS.has(word.toUpperCase());
}

/** Ключевое слово, допустимое как имя поля вне своей грамматической позиции. */
export function isContextualQueryKeyword(raw: string): boolean {
  const canonical = KEYWORD_BY_RAW.get(raw.toUpperCase());
  return canonical !== undefined && CONTEXTUAL_KEYWORDS.has(canonical);
}

export function sortDirectionByKeyword(word: string): QuerySortDirection | undefined {
  return SORT_DIRECTION_BY_KEYWORD.get(word.toUpperCase());
}

export function joinKindByKeywords(...words: readonly string[]): Exclude<QueryJoinKind, 'cross'> | undefined {
  let kind: Exclude<QueryJoinKind, 'cross'> | undefined;
  let outer = false;
  for (let index = 0; index < words.length; index++) {
    const canonical = canonicalQueryKeyword(words[index]);
    if (canonical === 'СОЕДИНЕНИЕ') {
      if (index !== words.length - 1 || (outer && (kind === undefined || kind === 'inner'))) {
        return undefined;
      }
      return kind ?? 'inner';
    }
    if (canonical === 'ВНЕШНЕЕ') {
      if (outer) {
        return undefined;
      }
      outer = true;
      continue;
    }
    const direction = JOIN_KIND_BY_CANONICAL.get(canonical ?? '');
    if (direction === undefined || kind !== undefined || outer) {
      return undefined;
    }
    kind = direction;
  }
  return undefined;
}
