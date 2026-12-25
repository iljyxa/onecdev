import * as assert from 'assert';
import {
  canonicalAggregateName,
  canonicalFunctionName,
  canonicalQueryKeyword,
  isReservedAliasWord,
  joinKindByKeywords,
  sortDirectionByKeyword,
} from '../../domain/query/QueryKeywords';
import {
  tokenizeQuery,
  tokenizeQueryStream,
  type QueryToken,
} from '../../domain/query/QueryTokenizer';

suite('Конструктор запросов 1С: ключевые слова и lossless-лексер (#328)', () => {
  test('канонические ключевые слова: русский и английский варианты, регистр и неизвестные слова', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['select', 'ВЫБРАТЬ'],
      ['ВЫБРАТЬ', 'ВЫБРАТЬ'],
      ['allowed', 'РАЗРЕШЕННЫЕ'],
      ['разрешенные', 'РАЗРЕШЕННЫЕ'],
      ['distinct', 'РАЗЛИЧНЫЕ'],
      ['top', 'ПЕРВЫЕ'],
      ['as', 'КАК'],
      ['from', 'ИЗ'],
      ['where', 'ГДЕ'],
      ['group', 'СГРУППИРОВАТЬ'],
      ['by', 'ПО'],
      ['on', 'ПО'],
      ['having', 'ИМЕЮЩИЕ'],
      ['order', 'УПОРЯДОЧИТЬ'],
      ['autoorder', 'АВТОУПОРЯДОЧИВАНИЕ'],
      ['asc', 'ВОЗР'],
      ['desc', 'УБЫВ'],
      ['union', 'ОБЪЕДИНИТЬ'],
      ['all', 'ВСЕ'],
      ['into', 'ПОМЕСТИТЬ'],
      ['drop', 'УНИЧТОЖИТЬ'],
      ['totals', 'ИТОГИ'],
      ['overall', 'ОБЩИЕ'],
      ['hierarchy', 'ИЕРАРХИЯ'],
      ['иерархии', 'ИЕРАРХИЯ'],
      ['only', 'ТОЛЬКО'],
      ['join', 'СОЕДИНЕНИЕ'],
      ['inner', 'ВНУТРЕННЕЕ'],
      ['left', 'ЛЕВОЕ'],
      ['right', 'ПРАВОЕ'],
      ['full', 'ПОЛНОЕ'],
      ['outer', 'ВНЕШНЕЕ'],
      ['and', 'И'],
      ['or', 'ИЛИ'],
      ['not', 'НЕ'],
      ['in', 'В'],
      ['between', 'МЕЖДУ'],
      ['like', 'ПОДОБНО'],
      ['escape', 'СПЕЦСИМВОЛ'],
      ['спецсимвол', 'СПЕЦСИМВОЛ'],
      ['refs', 'ССЫЛКА'],
      ['ссылка', 'ССЫЛКА'],
      ['is', 'ЕСТЬ'],
      ['cast', 'ВЫРАЗИТЬ'],
      ['case', 'ВЫБОР'],
      ['when', 'КОГДА'],
      ['then', 'ТОГДА'],
      ['else', 'ИНАЧЕ'],
      ['end', 'КОНЕЦ'],
      ['true', 'ИСТИНА'],
      ['false', 'ЛОЖЬ'],
      ['null', 'NULL'],
      ['index', 'ИНДЕКСИРОВАТЬ'],
      ['индексировать', 'ИНДЕКСИРОВАТЬ'],
    ];
    for (const [raw, canonical] of pairs) {
      assert.strictEqual(canonicalQueryKeyword(raw), canonical, raw);
    }
    assert.strictEqual(canonicalQueryKeyword('Неизвестное'), undefined);
    assert.strictEqual(canonicalQueryKeyword(''), undefined);
  });

  test('агрегаты и функции: канонические русские имена, неизвестная функция сохраняет написание', () => {
    const aggregates: readonly (readonly [string, string | undefined])[] = [
      ['сумма', 'СУММА'],
      ['SUM', 'СУММА'],
      ['COUNT', 'КОЛИЧЕСТВО'],
      ['minimum', undefined],
      ['MIN', 'МИН'],
      ['MAX', 'МАКС'],
      ['AVG', 'СРЕДНЕЕ'],
      ['СРЕДНЕЕ', 'СРЕДНЕЕ'],
      ['', undefined],
    ];
    for (const [raw, expected] of aggregates) {
      assert.strictEqual(canonicalAggregateName(raw), expected, raw);
    }

    const functions: readonly (readonly [string, string])[] = [
      ['ISNULL', 'ЕСТЬNULL'],
      ['ЕСТЬNULL', 'ЕСТЬNULL'],
      ['isnull', 'ЕСТЬNULL'],
      ['SUBSTRING', 'ПОДСТРОКА'],
      ['STRLEN', 'ДЛИНАСТРОКИ'],
      ['UPPER', 'ВРЕГ'],
      ['LOWER', 'НРЕГ'],
      ['TRIM', 'СОКРАТИТЬ'],
      ['LTRIM', 'СОКРАТИТЬСЛЕВА'],
      ['RTRIM', 'СОКРАТИТЬСПРАВА'],
      ['YEAR', 'ГОД'],
      ['QUARTER', 'КВАРТАЛ'],
      ['MONTH', 'МЕСЯЦ'],
      ['DAY', 'ДЕНЬ'],
      ['WEEKDAY', 'ДЕНЬНЕДЕЛИ'],
      ['WEEK', 'НЕДЕЛЯ'],
      ['HOUR', 'ЧАС'],
      ['MINUTE', 'МИНУТА'],
      ['SECOND', 'СЕКУНДА'],
      ['DATEADD', 'ДОБАВИТЬКДАТЕ'],
      ['DATEDIFF', 'РАЗНОСТЬДАТ'],
      ['STARTOFPERIOD', 'НАЧАЛОПЕРИОДА'],
      ['ENDOFPERIOD', 'КОНЕЦПЕРИОДА'],
      ['FORMAT', 'ФОРМАТ'],
      ['VALUETYPE', 'ТИПЗНАЧЕНИЯ'],
      ['TYPE', 'ТИП'],
      ['PRESENTATION', 'ПРЕДСТАВЛЕНИЕ'],
      ['VALUE', 'ЗНАЧЕНИЕ'],
      ['STRING', 'СТРОКА'],
      ['NUMBER', 'ЧИСЛО'],
      ['DATE', 'ДАТА'],
      ['BOOLEAN', 'БУЛЕВО'],
      ['ROUND', 'ОКР'],
      ['ОКР', 'ОКР'],
      ['INT', 'ЦЕЛ'],
      ['MOD', 'МОД'],
      ['CAST', 'ВЫРАЗИТЬ'],
      ['SUM', 'СУММА'],
      ['COUNT', 'КОЛИЧЕСТВО'],
    ];
    for (const [raw, canonical] of functions) {
      assert.strictEqual(canonicalFunctionName(raw), canonical, raw);
    }
    assert.strictEqual(canonicalFunctionName('МояФункция'), 'МояФункция');
    assert.strictEqual(canonicalFunctionName(''), '');
  });

  test('зарезервированные слова, направления сортировки и виды соединений', () => {
    for (const word of ['из', 'SELECT', 'ИСТИНА', 'null', 'Выбор', 'left', 'ВСЕ', 'Только', 'INDEX', 'Индексировать']) {
      assert.strictEqual(isReservedAliasWord(word), true, word);
    }
    for (const word of ['Поле', 'Поле2', '', 'НеИзСловаря', 'Ссылка', 'ALLOWED', 'REFS', 'ESCAPE']) {
      assert.strictEqual(isReservedAliasWord(word), false, word);
    }

    assert.strictEqual(sortDirectionByKeyword('возр'), 'asc');
    assert.strictEqual(sortDirectionByKeyword('ASC'), 'asc');
    assert.strictEqual(sortDirectionByKeyword('Убыв'), 'desc');
    assert.strictEqual(sortDirectionByKeyword('DESC'), 'desc');
    assert.strictEqual(sortDirectionByKeyword('ПО'), undefined);

    assert.strictEqual(joinKindByKeywords(), undefined);
    assert.strictEqual(joinKindByKeywords('JOIN'), 'inner');
    assert.strictEqual(joinKindByKeywords('соединение'), 'inner');
    assert.strictEqual(joinKindByKeywords('INNER', 'JOIN'), 'inner');
    assert.strictEqual(joinKindByKeywords('LEFT', 'OUTER', 'JOIN'), 'left');
    assert.strictEqual(joinKindByKeywords('левое', 'внешнее', 'соединение'), 'left');
    assert.strictEqual(joinKindByKeywords('ПРАВОЕ', 'СОЕДИНЕНИЕ'), 'right');
    assert.strictEqual(joinKindByKeywords('FULL', 'OUTER', 'JOIN'), 'full');
    assert.strictEqual(joinKindByKeywords('ВНЕШНЕЕ', 'СОЕДИНЕНИЕ'), undefined);
    assert.strictEqual(joinKindByKeywords('OUTER', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('INNER', 'OUTER', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('ВНУТРЕННЕЕ', 'ВНЕШНЕЕ', 'СОЕДИНЕНИЕ'), undefined);
    assert.strictEqual(joinKindByKeywords('OUTER', 'LEFT', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('ВНЕШНЕЕ', 'ЛЕВОЕ', 'СОЕДИНЕНИЕ'), undefined);
    assert.strictEqual(joinKindByKeywords('OUTER', 'RIGHT', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('OUTER', 'FULL', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('LEFT', 'JOIN', 'EXTRA'), undefined);
    assert.strictEqual(joinKindByKeywords('OUTER', 'OUTER', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('LEFT', 'RIGHT', 'JOIN'), undefined);
    assert.strictEqual(joinKindByKeywords('LEFT'), undefined);
    assert.strictEqual(joinKindByKeywords('НЕИЗВЕСТНОЕ', 'JOIN'), undefined);
  });

  test('лексер потока: значимые токены, комментарии-тривия и хвостовые комментарии', () => {
    const source = '// первая\r\n// вторая\nА = 1 // хвост';
    const stream = tokenizeQueryStream(source);
    assert.deepStrictEqual(stream.tokens.map((item) => item.raw), ['А', '=', '1']);
    const leading = stream.tokens[0].leadingComments;
    assert.ok(leading !== undefined);
    assert.strictEqual(leading.length, 2);
    assert.deepStrictEqual(
      leading.map((comment) => [comment.kind, comment.raw]),
      [
        ['line', '// первая'],
        ['line', '// вторая'],
      ]
    );
    for (const comment of leading) {
      assert.strictEqual(source.slice(comment.start, comment.end), comment.raw);
    }
    assert.strictEqual(leading[0].start, 0);
    assert.strictEqual(leading[0].end, '// первая'.length);
    assert.strictEqual(stream.tokens[1].leadingComments, undefined);
    assert.strictEqual(stream.tokens[2].leadingComments, undefined);
    assert.deepStrictEqual(
      stream.trailingComments.map((comment) => [comment.kind, comment.raw]),
      [['line', '// хвост']]
    );
    assert.strictEqual(source.slice(stream.trailingComments[0].start, stream.trailingComments[0].end), '// хвост');

    const between = tokenizeQueryStream('А\n//1\n//2\nБ //хвост');
    assert.deepStrictEqual(between.tokens.map((item) => item.raw), ['А', 'Б']);
    assert.strictEqual(between.tokens[0].leadingComments, undefined);
    assert.deepStrictEqual(
      between.tokens[1].leadingComments?.map((comment) => [comment.kind, comment.raw]),
      [
        ['line', '//1'],
        ['line', '//2'],
      ]
    );
    assert.deepStrictEqual(between.trailingComments.map((comment) => comment.raw), ['//хвост']);

    // Блочных комментариев в 1С нет: `/*` — обычные символы `/` и `*`.
    const notComment = tokenizeQueryStream('А /* не блок */ Б');
    assert.deepStrictEqual(notComment.tokens.map((item) => item.raw), [
      'А', '/', '*', 'не', 'блок', '*', '/', 'Б',
    ]);
    assert.ok(notComment.tokens.every((token) => token.leadingComments === undefined));
    assert.deepStrictEqual(notComment.trailingComments, []);

    const onlyComment = tokenizeQueryStream('// только комментарий');
    assert.deepStrictEqual(onlyComment.tokens, []);
    assert.deepStrictEqual(onlyComment.trailingComments.map((comment) => comment.raw), ['// только комментарий']);

    const empty = tokenizeQueryStream(' \r\n\t');
    assert.deepStrictEqual(empty.tokens, []);
    assert.deepStrictEqual(empty.trailingComments, []);
  });

  test('лексер потока: слова, параметры, строки, числа, операторы и незакрытые литералы', () => {
    const source = 'А = &Параметр; & "" "Строка ""с""" \'дата\' 1 2.5 1. <= >= <> != !! + - * / % \\ _Имя1';
    const stream = tokenizeQueryStream(source);
    const raws = stream.tokens.map((item) => item.raw);
    assert.deepStrictEqual(raws, [
      'А',
      '=',
      '&Параметр',
      ';',
      '&',
      '""',
      '"Строка ""с"""',
      "'дата'",
      '1',
      '2.5',
      '1',
      '.',
      '<=',
      '>=',
      '<>',
      '!=',
      '!',
      '!',
      '+',
      '-',
      '*',
      '/',
      '%',
      '\\',
      '_Имя1',
    ]);
    for (const token of stream.tokens) {
      assert.strictEqual(source.slice(token.start, token.end), token.raw);
    }
    const byRaw = (raw: string): QueryToken => {
      const found = stream.tokens.find((token) => token.raw === raw);
      assert.ok(found !== undefined, raw);
      return found;
    };
    assert.strictEqual(byRaw('А').kind, 'word');
    assert.strictEqual(byRaw('А').upper, 'А');
    assert.strictEqual(byRaw('&Параметр').kind, 'parameter');
    assert.strictEqual(byRaw('&Параметр').upper, '&ПАРАМЕТР');
    assert.strictEqual(byRaw('&').kind, 'symbol');
    assert.strictEqual(byRaw('"Строка ""с"""').kind, 'string');
    assert.strictEqual(byRaw('"Строка ""с"""').closed, true);
    assert.strictEqual(byRaw("'дата'").closed, true);
    assert.strictEqual(byRaw('2.5').kind, 'number');
    assert.strictEqual(byRaw('2.5').upper, '2.5');
    assert.strictEqual(byRaw('<=').kind, 'symbol');
    assert.strictEqual(byRaw('!=').kind, 'symbol');

    const unclosed = tokenizeQueryStream('"незакрыта');
    assert.strictEqual(unclosed.tokens.length, 1);
    assert.strictEqual(unclosed.tokens[0].kind, 'string');
    assert.strictEqual(unclosed.tokens[0].closed, false);

    const doubledQuotes = tokenizeQueryStream('А "" Б');
    assert.strictEqual(doubledQuotes.tokens.filter((item) => item.kind === 'string').length, 1);

    const danglingDot = tokenizeQueryStream('1.');
    assert.deepStrictEqual(danglingDot.tokens.map((item) => item.raw), ['1', '.']);
  });

  test('прежний tokenizeQuery сохраняет комментарии токенами и не добавляет leadingComments', () => {
    const tokens = tokenizeQuery(
      'А = &Параметр; & "Строка ""с"" кавычками" \'дата\' 1 2.5 1. <= >= <> != + - * / % \\ // строка\r\n/* не блок */'
    );
    const kinds = tokens.map((item) => item.kind);
    assert.ok(kinds.includes('comment'));
    const comments = tokens.filter((item) => item.kind === 'comment');
    assert.deepStrictEqual(comments.map((item) => item.raw), ['// строка']);
    assert.strictEqual(comments[0].upper, '// СТРОКА');
    assert.ok(tokens.every((item) => !('leadingComments' in item)));
    assert.ok(tokens.some((item) => item.kind === 'string' && item.raw.includes('""')));
    assert.ok(tokens.some((item) => item.kind === 'string' && item.raw === "'дата'"));
    assert.ok(tokens.some((item) => item.kind === 'parameter' && item.upper === '&ПАРАМЕТР'));
    assert.ok(tokens.some((item) => item.kind === 'number' && item.raw === '2.5'));
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '<='));
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '&'));
    assert.ok(tokens.some((item) => item.kind === 'symbol' && item.raw === '*'));

    const lineComment = tokenizeQuery('А // без перевода строки');
    assert.strictEqual(lineComment.length, 2);
    assert.deepStrictEqual(lineComment.map((item) => item.kind), ['word', 'comment']);
    assert.strictEqual(lineComment[1].raw, '// без перевода строки');

    const mixed = tokenizeQuery('А\n//d\nБ //e\nВ');
    assert.deepStrictEqual(mixed.map((item) => item.raw), ['А', '//d', 'Б', '//e', 'В']);
    assert.strictEqual('closed' in mixed[0], false);
    assert.strictEqual('closed' in mixed[1], false);

    const stringTokens = tokenizeQuery('"закрыта" "незакрыта');
    assert.strictEqual(stringTokens[0].closed, true);
    assert.strictEqual(stringTokens[1].closed, false);
    assert.strictEqual('closed' in tokenizeQuery('А')[0], false);

    assert.deepStrictEqual(tokenizeQuery(''), []);
    assert.deepStrictEqual(tokenizeQuery('1.').map((item) => item.raw), ['1', '.']);
    assert.strictEqual(tokenizeQuery('А "" Б').filter((item) => item.kind === 'string').length, 1);
  });
});
