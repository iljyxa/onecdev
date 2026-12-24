/**
 * Строгая проверка грамматики выражений языка запросов 1С.
 * Чистый домен: работает по токенам QueryTokenizer и не зависит от vscode/fs.
 */
import type { QueryToken } from './QueryTokenizer';

const COMPARISON_SYMBOLS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const AGGREGATE_FUNCTIONS = new Set([
  'СУММА', 'SUM', 'КОЛИЧЕСТВО', 'COUNT', 'МИН', 'MIN', 'МАКС', 'MAX', 'СРЕДНЕЕ', 'AVG',
]);
const BOOLEAN_LITERALS = new Set(['ИСТИНА', 'ЛОЖЬ', 'TRUE', 'FALSE', 'NULL']);
const RESERVED_PRIMARY_WORDS = new Set([
  'И', 'ИЛИ', 'AND', 'OR', 'НЕ', 'NOT', 'В', 'IN', 'МЕЖДУ', 'BETWEEN', 'ПОДОБНО', 'LIKE',
  'ЕСТЬ', 'IS', 'РАЗЛИЧНЫЕ', 'DISTINCT', 'КАК', 'AS', 'ВЫРАЗИТЬ',
  'ВЫБРАТЬ', 'SELECT', 'ИЗ', 'FROM', 'ГДЕ', 'WHERE', 'СГРУППИРОВАТЬ', 'GROUP', 'ИМЕЮЩИЕ',
  'HAVING', 'УПОРЯДОЧИТЬ', 'ORDER', 'АВТОУПОРЯДОЧИВАНИЕ', 'AUTOORDER', 'ОБЪЕДИНИТЬ', 'UNION',
  'ПОМЕСТИТЬ', 'INTO', 'УНИЧТОЖИТЬ', 'DROP', 'ИТОГИ', 'TOTALS', 'ПЕРВЫЕ', 'TOP',
  'КОГДА', 'WHEN', 'ТОГДА', 'THEN', 'ИНАЧЕ', 'ELSE', 'КОНЕЦ', 'END',
  'ЛЕВОЕ', 'LEFT', 'ПРАВОЕ', 'RIGHT', 'ПОЛНОЕ', 'FULL', 'ВНУТРЕННЕЕ', 'INNER', 'ВНЕШНЕЕ',
  'OUTER', 'СОЕДИНЕНИЕ', 'JOIN', 'ПО', 'ON',
]);

/** Возвращает причину синтаксической ошибки выражения или undefined, если выражение корректно. */
export function findQueryExpressionProblem(tokens: readonly QueryToken[]): string | undefined {
  return new QueryExpressionParser(tokens).parse();
}

class QueryExpressionParser {
  private index = 0;

  constructor(private readonly tokens: readonly QueryToken[]) {}

  parse(): string | undefined {
    const problem = this.parseOr();
    if (problem !== undefined) {
      return problem;
    }
    const rest = this.peek();
    return rest === undefined ? undefined : `ожидается оператор перед «${rest.raw}»`;
  }

  private parseOr(): string | undefined {
    let problem = this.parseAnd();
    if (problem !== undefined) {
      return problem;
    }
    while (this.matchWord('ИЛИ', 'OR')) {
      problem = this.parseAnd();
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }

  private parseAnd(): string | undefined {
    let problem = this.parseNot();
    if (problem !== undefined) {
      return problem;
    }
    while (this.matchWord('И', 'AND')) {
      problem = this.parseNot();
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }

  private parseNot(): string | undefined {
    if (this.matchWord('НЕ', 'NOT')) {
      return this.parseNot();
    }
    return this.parseComparison();
  }

  private parseComparison(): string | undefined {
    const problem = this.parseAdditive();
    if (problem !== undefined) {
      return problem;
    }
    const token = this.peek();
    if (token === undefined) {
      return undefined;
    }
    if (COMPARISON_SYMBOLS.has(token.raw)) {
      this.index++;
      return this.parseAdditive();
    }
    const negated = this.matchWord('НЕ', 'NOT');
    if (this.matchWord('В', 'IN')) {
      this.matchWord('ИЕРАРХИИ', 'HIERARCHY');
      return this.parseInList();
    }
    if (this.matchWord('МЕЖДУ', 'BETWEEN')) {
      return this.parseBetween();
    }
    if (this.matchWord('ПОДОБНО', 'LIKE')) {
      return this.parseAdditive();
    }
    if (negated) {
      return 'после НЕ ожидается В, МЕЖДУ или ПОДОБНО';
    }
    if (this.matchWord('ЕСТЬ', 'IS')) {
      this.matchWord('НЕ', 'NOT');
      if (!this.matchWord('NULL')) {
        return 'после ЕСТЬ ожидается NULL';
      }
    }
    return undefined;
  }

  private parseInList(): string | undefined {
    if (!this.matchSymbol('(')) {
      return 'после В ожидается (';
    }
    if (this.matchSymbol(')')) {
      return 'пустой список после В';
    }
    let problem = this.parseOr();
    if (problem !== undefined) {
      return problem;
    }
    while (this.matchSymbol(',')) {
      problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
    }
    if (!this.matchSymbol(')')) {
      return 'не закрыт список после В';
    }
    return undefined;
  }

  private parseBetween(): string | undefined {
    const problem = this.parseAdditive();
    if (problem !== undefined) {
      return problem;
    }
    if (!this.matchWord('И', 'AND')) {
      return 'после МЕЖДУ ожидается И';
    }
    return this.parseAdditive();
  }

  private parseAdditive(): string | undefined {
    let problem = this.parseMultiplicative();
    if (problem !== undefined) {
      return problem;
    }
    while (this.isNextSymbol('+', '-')) {
      this.index++;
      problem = this.parseMultiplicative();
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }

  private parseMultiplicative(): string | undefined {
    let problem = this.parseUnary();
    if (problem !== undefined) {
      return problem;
    }
    while (this.isNextSymbol('*', '/', '%')) {
      this.index++;
      problem = this.parseUnary();
      if (problem !== undefined) {
        return problem;
      }
    }
    return undefined;
  }

  private parseUnary(): string | undefined {
    const token = this.peek();
    if (token?.kind === 'symbol' && (token.raw === '+' || token.raw === '-')) {
      this.index++;
      return this.parseUnary();
    }
    return this.parsePrimary();
  }

  private parsePrimary(): string | undefined {
    const token = this.peek();
    if (token === undefined) {
      return 'ожидается операнд';
    }
    if (token.kind === 'number' || token.kind === 'string' || token.kind === 'parameter') {
      this.index++;
      return undefined;
    }
    if (token.raw === '(') {
      this.index++;
      const problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
      if (!this.matchSymbol(')')) {
        return 'не закрыта скобка';
      }
      return undefined;
    }
    if (token.kind !== 'word') {
      return `неожиданный символ «${token.raw}»`;
    }
    const upper = token.upper;
    if (upper === 'ВЫБОР' || upper === 'CASE') {
      return this.parseCase();
    }
    const next = this.peekAt(1);
    if (next?.raw === '.') {
      return this.parseQualifiedName();
    }
    if (next?.raw === '(') {
      if (upper === 'ВЫРАЗИТЬ' || upper === 'CAST') {
        return this.parseCast();
      }
      return this.parseFunctionCall(token);
    }
    if (BOOLEAN_LITERALS.has(upper)) {
      this.index++;
      return undefined;
    }
    if (RESERVED_PRIMARY_WORDS.has(upper)) {
      return `неожиданное ключевое слово «${token.raw}»`;
    }
    this.index++;
    return undefined;
  }

  private parseQualifiedName(): string | undefined {
    this.index++;
    while (this.peek()?.raw === '.') {
      this.index++;
      const part = this.peek();
      if (part?.kind !== 'word') {
        return 'ожидается имя поля после точки';
      }
      this.index++;
    }
    return undefined;
  }

  private parseFunctionCall(nameToken: QueryToken): string | undefined {
    this.index += 2;
    const upper = nameToken.upper;
    const aggregate = AGGREGATE_FUNCTIONS.has(upper);
    if (this.matchSymbol(')')) {
      return aggregate ? `пустой аргумент агрегатной функции ${nameToken.raw}` : undefined;
    }
    if ((upper === 'КОЛИЧЕСТВО' || upper === 'COUNT') && this.matchSymbol('*')) {
      return this.matchSymbol(')') ? undefined : 'после * ожидается )';
    }
    const distinct = aggregate && this.matchWord('РАЗЛИЧНЫЕ', 'DISTINCT');
    if (distinct && this.peek()?.raw === '*') {
      return 'аргумент * не допускается с РАЗЛИЧНЫЕ';
    }
    let problem = this.parseOr();
    if (problem !== undefined) {
      return problem;
    }
    if (aggregate) {
      if (this.matchSymbol(',')) {
        return `агрегатная функция ${nameToken.raw} принимает один аргумент`;
      }
    } else {
      while (this.matchSymbol(',')) {
        problem = this.parseOr();
        if (problem !== undefined) {
          return problem;
        }
      }
    }
    if (!this.matchSymbol(')')) {
      return `не закрыта скобка функции ${nameToken.raw}`;
    }
    return undefined;
  }

  private parseCast(): string | undefined {
    this.index += 2;
    let problem = this.parseOr();
    if (problem !== undefined) {
      return problem;
    }
    if (!this.matchWord('КАК', 'AS')) {
      return 'в ВЫРАЗИТЬ ожидается КАК';
    }
    problem = this.parseTypeReference();
    if (problem !== undefined) {
      return problem;
    }
    if (!this.matchSymbol(')')) {
      return 'не закрыта скобка ВЫРАЗИТЬ';
    }
    return undefined;
  }

  private parseTypeReference(): string | undefined {
    const first = this.peek();
    if (first?.kind !== 'word') {
      return 'ожидается имя типа';
    }
    this.index++;
    while (this.matchSymbol('.')) {
      const part = this.peek();
      if (part?.kind !== 'word') {
        return 'ожидается имя типа после точки';
      }
      this.index++;
    }
    if (!this.matchSymbol('(')) {
      return undefined;
    }
    if (this.matchSymbol(')')) {
      return 'пустые параметры типа';
    }
    let param = this.peek();
    if (param === undefined || (param.kind !== 'number' && param.kind !== 'word')) {
      return 'некорректный параметр типа';
    }
    this.index++;
    while (this.matchSymbol(',')) {
      param = this.peek();
      if (param === undefined || (param.kind !== 'number' && param.kind !== 'word')) {
        return 'некорректный параметр типа';
      }
      this.index++;
    }
    if (!this.matchSymbol(')')) {
      return 'не закрыта скобка параметров типа';
    }
    return undefined;
  }

  private parseCase(): string | undefined {
    this.index++;
    const firstWhen = this.matchWord('КОГДА', 'WHEN');
    if (!firstWhen) {
      const problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
    }
    let needWhen = !firstWhen;
    let branches = 0;
    for (;;) {
      if (needWhen && !this.matchWord('КОГДА', 'WHEN')) {
        break;
      }
      let problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
      if (!this.matchWord('ТОГДА', 'THEN')) {
        return 'в ВЫБОР ожидается ТОГДА';
      }
      problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
      branches++;
      needWhen = true;
    }
    if (branches === 0) {
      return 'в ВЫБОР ожидается КОГДА';
    }
    if (this.matchWord('ИНАЧЕ', 'ELSE')) {
      const problem = this.parseOr();
      if (problem !== undefined) {
        return problem;
      }
    }
    if (!this.matchWord('КОНЕЦ', 'END')) {
      return 'в ВЫБОР ожидается КОНЕЦ';
    }
    return undefined;
  }

  private peek(): QueryToken | undefined {
    return this.index < this.tokens.length ? this.tokens[this.index] : undefined;
  }

  private peekAt(offset: number): QueryToken | undefined {
    const position = this.index + offset;
    return position < this.tokens.length ? this.tokens[position] : undefined;
  }

  private matchWord(...words: string[]): boolean {
    const token = this.peek();
    if (token?.kind === 'word' && words.includes(token.upper)) {
      this.index++;
      return true;
    }
    return false;
  }

  private matchSymbol(raw: string): boolean {
    if (this.peek()?.raw === raw) {
      this.index++;
      return true;
    }
    return false;
  }

  private isNextSymbol(...symbols: string[]): boolean {
    const token = this.peek();
    return token?.kind === 'symbol' && symbols.includes(token.raw);
  }
}
