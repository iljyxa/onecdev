import * as assert from 'assert';
import type {
  QueryDocument,
  QuerySelectBranch,
  QuerySelectQuery,
  QuerySelectStatement,
} from '../../domain/query/QueryModel';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import { parseQueryDocument, parseQueryExpression } from '../../domain/query/QueryParser';
import { formatQueryExpression } from '../../domain/query/QueryExpressionParser';
import { tokenizeQueryStream } from '../../domain/query/QueryTokenizer';

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source}\n${result.kind}: ${result.reason}`);
  }
  return result.document;
}

function commentRaws(source: string): string[] {
  const stream = tokenizeQueryStream(source);
  const result: string[] = [];
  for (const token of stream.tokens) {
    for (const comment of token.leadingComments ?? []) {
      result.push(comment.raw);
    }
  }
  for (const comment of stream.trailingComments) {
    result.push(comment.raw);
  }
  return result;
}

function assertRoundtrip(source: string): string {
  const first = parseOk(source);
  const generated = generateQueryDocument(first);
  const reparsed = parseQueryDocument(generated);
  if (!reparsed.ok) {
    assert.fail(
      `Сгенерированный текст не разобрался:\n${generated}\n${reparsed.kind}: ${reparsed.reason}`
    );
  }
  assert.deepStrictEqual(reparsed.document, first, generated);
  assert.strictEqual(generateQueryDocument(reparsed.document), generated, 'идемпотентность');
  assert.deepStrictEqual(commentRaws(generated), commentRaws(source), `${source}\n${generated}`);
  return generated;
}

const ROUNDTRIP_CORPUS: readonly string[] = [
  [
    'ВЫБРАТЬ',
    '\tТ.Ссылка КАК Ссылка',
    'ПОМЕСТИТЬ Вт;',
    'ВЫБРАТЬ',
    '\tВт.Ссылка',
    'ИЗ',
    '\tВт КАК Вт;',
    'УНИЧТОЖИТЬ Вт;',
  ].join('\n'),
  'SELECT T.Field AS Field INTO Temp; SELECT * FROM Temp; DROP Temp',
  'ВЫБРАТЬ 1',
  'ВЫБРАТЬ 1; ВЫБРАТЬ 2 ПОМЕСТИТЬ Итог',
  'УНИЧТОЖИТЬ Вт',
  'УНИЧТОЖИТЬ Справочник.Т;',
  [
    'SELECT DISTINCT TOP 10',
    '\tT.Field AS Alias,',
    '\tCOUNT(*) AS Cnt,',
    '\tSUM(DISTINCT T.Amount) AS Sum,',
    '\tT.Price * 2 AS Doubled',
    'FROM Catalog.Products AS T',
    'LEFT OUTER JOIN Catalog.Kinds AS K ON T.Kind = K.Ref',
    'INNER JOIN Doc.Orders AS O ON O.Product = T.Ref',
    'RIGHT JOIN InfoReg.Currencies AS C ON C.Currency = T.Currency',
    'FULL OUTER JOIN Temp AS V ON V.Ref = T.Ref',
    'JOIN Enum.States AS S ON S.Ref = T.State',
    'WHERE T.Price BETWEEN 1 AND 10 AND T.Name LIKE "%a%" AND T.Deleted IS NOT NULL',
    'GROUP BY T.Field, T.Kind',
    'HAVING SUM(T.Amount) > 0',
    'ORDER BY T.Field ASC, T.Kind DESC',
    'AUTOORDER',
    'TOTALS SUM(T.Amount), COUNT(*)',
    'BY T.Field HIERARCHY, T.Kind ONLY HIERARCHY, OVERALL',
  ].join('\n'),
  [
    'ВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ 5',
    '\tТ.Из,',
    '\tТ.Где КАК Поле',
    'ИЗ',
    '\tФункция(1, &П) КАК Ф',
    '\tСОЕДИНЕНИЕ Справочник.Т КАК Т ПО Т.Ссылка = Ф.Ссылка',
    'АВТОУПОРЯДОЧИВАНИЕ',
    'ИТОГИ СУММА(Т.Сумма) ПО Т.Из',
  ].join('\n'),
  'ВЫБРАТЬ ПЕРВЫЕ &Кол 1',
  'ВЫБРАТЬ РАЗРЕШЕННЫЕ РАЗЛИЧНЫЕ ПЕРВЫЕ 10 Т.А ИЗ Справочник.Т КАК Т',
  'SELECT ALLOWED T.A FROM Catalog.T AS T',
  'ВЫБРАТЬ РАЗРЕШЕННЫЕ //c\n1',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.Ссылка ССЫЛКА Справочник.Товары',
  'SELECT 1 FROM T WHERE T.Ref REFS Catalog.Products',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.Ссылка НЕ ССЫЛКА Справочник.Товары',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.Ссылка //c1\n ССЫЛКА //c2\n Справочник.Товары',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.Имя ПОДОБНО "%a%" СПЕЦСИМВОЛ "!"',
  'SELECT 1 FROM T WHERE T.Name NOT LIKE "%a%" ESCAPE "!"',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.Имя ПОДОБНО "%" СПЕЦСИМВОЛ //c\n "!"',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ (Т.Имя ПОДОБНО "%" СПЕЦСИМВОЛ "!" //c\n)',
  'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Регистратор КАК Документ.Заказ).Номер КАК Номер ИЗ Т',
  'ВЫБРАТЬ ВЫРАЗИТЬ(Т.Регистратор КАК Документ.Заказ).Ссылка.Номер ИЗ Т',
  'ВЫБРАТЬ (Т.Ссылка).Номер ИЗ Т',
  'ВЫБРАТЬ Ф(Т.А).Поле ИЗ Т',
  'ВЫБРАТЬ ВЫРАЗИТЬ(Т.А КАК Строка) //a\n . //b\n Номер ИЗ Т',
  'ВЫБРАТЬ *',
  'ВЫБРАТЬ Т.* КАК ВсеПоля',
  [
    'ВЫБРАТЬ 1 КАК Поле1',
    'ОБЪЕДИНИТЬ',
    'ВЫБРАТЬ 2 КАК Поле2',
    'ОБЪЕДИНИТЬ ВСЕ',
    'ВЫБРАТЬ 3 КАК Поле3',
    'УПОРЯДОЧИТЬ ПО Поле1',
    'АВТОУПОРЯДОЧИВАНИЕ',
    'ИТОГИ СУММА(А) ПО ОБЩИЕ',
  ].join('\n'),
  'SELECT 1 UNION ALL SELECT 2 UNION SELECT 3',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А В ИЕРАРХИИ (Т.Б)',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Сумма) / СУММА(Количество) КАК Цена ПО ОБЩИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ 1 + 2 КАК Цена, ВЫБОР КОГДА 1 = 1 ТОГДА 1 ИНАЧЕ 0 КОНЕЦ ПО ОБЩИЕ',
  'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт УПОРЯДОЧИТЬ ПО 1',
  'ВЫБРАТЬ 1 ИЗ Справочник.Т КАК Т, Справочник.У КАК У',
  'ВЫБРАТЬ 1 ИЗ Т(, Условие.Склад = &Склад) КАК О',
  'ВЫБРАТЬ 1 ИЗ Т(1, , 3) КАК О',
  'ВЫБРАТЬ 1 ИЗ Т(1, ) КАК О',
  'ВЫБРАТЬ 1 ИЗ Справочник.Т\n// до запятой\n, // после запятой\nСправочник.У',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО Т.А = У.А\n//c\n, Справочник.Z КАК Z',
  'SELECT T.A FROM Catalog.T T, Catalog.U U',
  'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ОБЪЕДИНИТЬ ВЫБРАТЬ 2',
  [
    'ВЫБРАТЬ',
    '\tП.Поле,',
    '\t(ВЫБРАТЬ МАКС(C.Поле) ИЗ Справочник.С КАК C) КАК МаксПоле,',
    '\tВЫБОР КОГДА (ВЫБРАТЬ 1) = 1 ТОГДА 1 ИНАЧЕ 0 КОНЕЦ КАК Флаг',
    'ИЗ',
    '\t(ВЫБРАТЬ Т.Поле ИЗ Справочник.Т КАК Т ГДЕ Т.Поле В (ВЫБРАТЬ Б.Поле ИЗ Справочник.Б КАК Б)) КАК П',
    '\tЛЕВОЕ СОЕДИНЕНИЕ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, Условие.Склад = &Склад) КАК О',
    '\t\tПО О.Номенклатура = П.Поле',
    'ГДЕ П.Поле В (ВЫБРАТЬ Значение ИЗ РегистрСведений.Значения.СрезПоследних(&Дата) КАК З)',
    'СГРУППИРОВАТЬ ПО П.Поле',
    'ИМЕЮЩИЕ П.Поле В (ВЫБРАТЬ Поле ИЗ Справочник.Проверка КАК П2)',
  ].join('\n'),
  'ВЫБРАТЬ 1 ИЗ Таблица',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П УПОРЯДОЧИТЬ ПО П',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П ОБЪЕДИНИТЬ ВЫБРАТЬ 2',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ (ВЫБРАТЬ 2) КАК У ПО 1 = 1',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ Функция(1, 2) КАК У ПО 1 = 1',
  [
    'ВЫБРАТЬ',
    '\t-Т.А + +2 * 3 / 4 % 5,',
    '\tНЕ (Т.Б = 1 ИЛИ Т.В <> 2),',
    '\tТ.Г МЕЖДУ 1 И 2,',
    '\tТ.Д НЕ МЕЖДУ 1 И 2,',
    '\tТ.Е В (1, 2),',
    '\tТ.Ж НЕ В ИЕРАРХИИ (Т.З),',
    '\tТ.И ПОДОБНО "%a%",',
    '\tТ.К ЕСТЬ NULL,',
    '\tТ.Л ЕСТЬ НЕ NULL,',
    '\tВЫРАЗИТЬ(Т.М КАК СТРОКА(10)),',
    '\tВЫБОР КОГДА Т.Н = 1 ТОГДА "да" ИНАЧЕ "нет" КОНЕЦ,',
    '\tВЫБОР Т.О КОГДА 1 ТОГДА ИСТИНА КОГДА 2 ТОГДА ЛОЖЬ КОНЕЦ,',
    '\tВЫБОР Т.П КОГДА 1 ТОГДА 2 КОНЕЦ,',
    '\tФункция(),',
    '\tФункция(1, 2),',
    '\tКОЛИЧЕСТВО(РАЗЛИЧНЫЕ Т.П),',
    '\tСУММА(РАЗЛИЧНЫЕ Т.Р),',
    '\t1.50,',
    '\t"строка "" с кавычками",',
    '\tИСТИНА,',
    '\tNULL',
  ].join('\n'),
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = -1 И НЕ (Т.Б <> 2)',
  [
    '// ведущий',
    'ВЫБРАТЬ // после выбрать',
    '\t// перед полем',
    '\tТ.А КАК А, // после поля',
    '\tТ.Б',
    'ИЗ // перед источником',
    '\tСправочник.Т // перед как',
    '\tКАК Т',
    '\tЛЕВОЕ // внутри соединения',
    '\tСОЕДИНЕНИЕ',
    '\t\t(ВЫБРАТЬ Т2.А ИЗ Справочник.Т2 КАК Т2 // перед закрытием',
    '\t\t) КАК С',
    '\t\tПО Т.А = С.А // после условия',
    'ГДЕ Т.Б > 0 // перед группировкой',
    'СГРУППИРОВАТЬ ПО // перед полем группы',
    '\tТ.А',
    'ИМЕЮЩИЕ СУММА(Т.Б) > 0',
    'УПОРЯДОЧИТЬ ПО // перед порядком',
    '\tТ.А УБЫВ // после направления',
    'АВТОУПОРЯДОЧИВАНИЕ // перед итогами',
    'ИТОГИ СУММА(// внутри суммы',
    'Т.Б), // перед вторым агрегатом',
    'КОЛИЧЕСТВО(*)',
    'ПО // перед группой',
    'ОБЩИЕ, // перед полем итога',
    'Т.А ИЕРАРХИЯ',
    '; // после точки с запятой',
    'ВЫБРАТЬ 1;',
    '// хвост',
  ].join('\n'),
  [
    'ВЫБРАТЬ 1 // до объединения',
    'ОБЪЕДИНИТЬ // между объединением и все',
    'ВСЕ // перед ветвью',
    'ВЫБРАТЬ 2',
  ].join('\n'),
  'ВЫБРАТЬ //а\n1 //б\n',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = // строка\n 1',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ //c\nУ КАК У ПО Т.А = У.А',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ //c\n(ВЫБРАТЬ 2) КАК У ПО Т.А = У.А',
  'ВЫБРАТЬ ПЕРВЫЕ //c\n5 1',
  'ВЫБРАТЬ 1 ИЗ Функция //c\n(1, //c2\n2 //c3\n) КАК Ф',
  'ВЫБРАТЬ 1 //c\nИЗ Т',
  'ВЫБРАТЬ 1 ИЗ Т //c\nГДЕ Т.А = 1',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО Т.А = У.А //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А //c\nТОЛЬКО ИЕРАРХИЯ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО //c\nОБЩИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО ОБЩИЕ //c\n;',
  'УНИЧТОЖИТЬ //c\nВт //d\n;',
  'ВЫБРАТЬ 1 ИЗ Т //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т КАК //c\nТ',
  'ВЫБРАТЬ 1 //c\nПОМЕСТИТЬ //d\nВт',
  'ВЫБРАТЬ (ВЫБРАТЬ 1) //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (1 //c\n, //c2\n2)',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (ВЫБРАТЬ 1 //c\n)',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 1) КАК П //c\n;',
  '// до\nВЫБРАТЬ 1\n// после',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = 1 //c\nСГРУППИРОВАТЬ ПО Т.А',
  'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А //c\nИМЕЮЩИЕ СУММА(Т.А) > 0',
  'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\nУБЫВ',
  'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\nАВТОУПОРЯДОЧИВАНИЕ',
  'ВЫБРАТЬ 1 ИЗ Т УПОРЯДОЧИТЬ ПО Т.А //c\nИТОГИ СУММА(Т.А) ПО ОБЩИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Т.А) ПО Т.А //c\nТОЛЬКО ИЕРАРХИЯ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Т.А) ПО //c\nОБЩИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ //c\nСОЕДИНЕНИЕ У КАК У ПО Т.А = У.А',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У //c\nПО Т.А = У.А',
  'ВЫБРАТЬ 1 ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ У КАК У ПО //c\nТ.А = У.А',
  'ВЫБРАТЬ 1 ПОМЕСТИТЬ //c\nВт',
  'ВЫБРАТЬ //c\nРАЗЛИЧНЫЕ 1',
  'ВЫБРАТЬ РАЗЛИЧНЫЕ //c\nПЕРВЫЕ 5 1',
  'ВЫБРАТЬ ПЕРВЫЕ //c\n5 1',
  'ВЫБРАТЬ 1 КАК //c\nА',
  'ВЫБРАТЬ 1 FROM T LEFT JOIN U AS Uc ON //c\nT.A = Uc.A',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А, //c\nОБЩИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А //c\nИЕРАРХИЯ',
  'ВЫБРАТЬ 1 //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А = 1 //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ГДЕ Т.А В (1 //c\n);',
  'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т СГРУППИРОВАТЬ ПО Т.А ИМЕЮЩИЕ СУММА(Т.А) > 0 //c\n;',
  'ВЫБРАТЬ 1 ГДЕ Т.А В (ВЫБРАТЬ 1) //c\n;',
  'ВЫБРАТЬ 1 ИЗ Функция() КАК //c\nФ',
  'ВЫБРАТЬ 1 ИЗ Функция(1) КАК //c\nФ',
  'ВЫБРАТЬ 1 ИЗ Функция(1) КАК Ф //c\n;',
  'ВЫБРАТЬ 1 УПОРЯДОЧИТЬ ПО 1 //c\n;',
  'ВЫБРАТЬ 1 //c\nАВТОУПОРЯДОЧИВАНИЕ',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ //a\nСУММА(1) КАК С ПО ОБЩИЕ',
  [
    'ВЫБРАТЬ',
    '\tТ.Код,',
    '\tТ.Ссылка КАК Ссылка',
    'ПОМЕСТИТЬ Вт',
    'ИЗ',
    '\tСправочник.Т КАК Т',
    '// перед индексом',
    'ИНДЕКСИРОВАТЬ ПО',
    '\t// поле индекса',
    '\tКод,',
    '\tТ.Ссылка;',
  ].join('\n'),
  'ВЫБРАТЬ Т.Товары.(Номенклатура, Количество КАК Кол) КАК Строки ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.(*) ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.* ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т. //a\nТовары.( //b\nНоменклатура КАК //c\nН, //d\nКоличество //e\n) ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.(А //a\n) //b\nКАК //c\nСтроки ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.(А) //b\nКАК С ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.(А //a\n) //b\nПОМЕСТИТЬ //c\nВт ИЗ Документ.Заказ КАК Т',
  'ВЫБРАТЬ Т.Товары.(А //a\n) //b\n;',
  'ВЫБРАТЬ 1 КАК Поле ПОМЕСТИТЬ Вт ИНДЕКСИРОВАТЬ ПО //a\nПоле //b\n;',
  'ВЫБРАТЬ 1 ИЗ Т ДЛЯ ИЗМЕНЕНИЯ',
  'SELECT 1 FROM T FOR UPDATE T, Catalog.U',
  'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт ИЗ Т ИНДЕКСИРОВАТЬ ПО Поле ДЛЯ ИЗМЕНЕНИЯ Т, У',
  'ВЫБРАТЬ 1 ИЗ Т ДЛЯ ИЗМЕНЕНИЯ //c\n;',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 2 ИЗ Т ДЛЯ ИЗМЕНЕНИЯ Т) КАК П',
  'ВЫБРАТЬ 1 ИЗ (ВЫБРАТЬ 2 ДЛЯ ИЗМЕНЕНИЯ //c\n) КАК П',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Количество) ПО Период ПЕРИОДАМИ(Неделя,,)',
  'SELECT 1 FROM T TOTALS SUM(Qty) BY Period PERIODS(WEEK,, &End)',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ИЕРАРХИЯ ПЕРИОДАМИ(Месяц, &Нач, &Кон), Т.Б ПЕРИОДАМИ(Квартал)',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя) //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Нач) //c\n;',
  'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Нач, &Кон) //c\n;',
  [
    'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(//a',
    'Неделя) //b',
    'ИЕРАРХИЯ',
  ].join('\n'),
];

suite('Конструктор запросов 1С: генератор документа (#328, этап 3)', () => {
  test('golden: одиночный запрос канонизирует ключевые слова и отступы', () => {
    const source = [
      'SELECT DISTINCT TOP 10',
      '  T.Field AS Field,',
      '  SUM(T.Amount) AS Total',
      'FROM Catalog.Products AS T',
      'LEFT OUTER JOIN Catalog.Kinds AS K ON T.Kind = K.Ref',
      'WHERE T.Price BETWEEN 1 AND 100',
      'GROUP BY T.Field',
      'HAVING SUM(T.Amount) > 0',
      'ORDER BY T.Field DESC',
      'AUTOORDER',
      'TOTALS SUM(T.Amount) BY T.Field HIERARCHY, OVERALL',
    ].join('\n');
    const expected = [
      'ВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ 10',
      '\tT.Field КАК Field,',
      '\tСУММА(T.Amount) КАК Total',
      'ИЗ',
      '\tCatalog.Products КАК T',
      '\tЛЕВОЕ СОЕДИНЕНИЕ Catalog.Kinds КАК K',
      '\t\tПО T.Kind = K.Ref',
      'ГДЕ',
      '\tT.Price МЕЖДУ 1 И 100',
      'СГРУППИРОВАТЬ ПО',
      '\tT.Field',
      'ИМЕЮЩИЕ',
      '\tСУММА(T.Amount) > 0',
      'УПОРЯДОЧИТЬ ПО',
      '\tT.Field УБЫВ',
      'АВТОУПОРЯДОЧИВАНИЕ',
      'ИТОГИ',
      '\tСУММА(T.Amount)',
      'ПО',
      '\tT.Field ИЕРАРХИЯ,',
      '\tОБЩИЕ',
    ].join('\n');
    assert.strictEqual(generateQueryDocument(parseOk(source)), expected);
  });

  test('golden: пакет, ПОМЕСТИТЬ/УНИЧТОЖИТЬ и завершающие ;', () => {
    const document = parseOk(
      'SELECT T.Field AS Field INTO Temp; SELECT Temp.Field FROM Temp; DROP Temp;'
    );
    const expected = [
      'ВЫБРАТЬ',
      '\tT.Field КАК Field',
      'ПОМЕСТИТЬ Temp;',
      '',
      'ВЫБРАТЬ',
      '\tTemp.Field',
      'ИЗ',
      '\tTemp;',
      '',
      'УНИЧТОЖИТЬ Temp;',
    ].join('\n');
    assert.strictEqual(generateQueryDocument(document), expected);

    const withoutSemicolon = parseOk('ВЫБРАТЬ 1');
    assert.strictEqual(generateQueryDocument(withoutSemicolon), 'ВЫБРАТЬ\n\t1');
  });

  test('golden: подзапросы, объединения, ВТ с параметрами и литералы без изменений', () => {
    const query = parseOk([
      'ВЫБРАТЬ',
      '\t(ВЫБРАТЬ МАКС(C.Поле) ИЗ Справочник.С КАК C) КАК МаксПоле,',
      '\t1.50,',
      '\t"Строка "" с кавычками",',
      '\tTRUE,',
      '\tNULL',
      'ИЗ',
      '\t(ВЫБРАТЬ T.Pole ИЗ Catalog.T AS T) AS P',
      'ОБЪЕДИНИТЬ ВСЕ',
      'ВЫБРАТЬ 1',
    ].join('\n'));
    assert.strictEqual(
      generateQueryDocument(query),
      [
        'ВЫБРАТЬ',
        '\t(',
        '\t\tВЫБРАТЬ',
        '\t\t\tМАКС(C.Поле)',
        '\t\tИЗ',
        '\t\t\tСправочник.С КАК C',
        '\t) КАК МаксПоле,',
        '\t1.50,',
        '\t"Строка "" с кавычками",',
        '\tTRUE,',
        '\tNULL',
        'ИЗ',
        '\t(',
        '\t\tВЫБРАТЬ',
        '\t\t\tT.Pole',
        '\t\tИЗ',
        '\t\t\tCatalog.T КАК T',
        '\t) КАК P',
        'ОБЪЕДИНИТЬ ВСЕ',
        'ВЫБРАТЬ',
        '\t1',
      ].join('\n')
    );

    const virtual = parseOk(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, Условие.Склад = &Склад) КАК О'
    );
    assert.strictEqual(
      generateQueryDocument(virtual),
      [
        'ВЫБРАТЬ',
        '\t1',
        'ИЗ',
        '\tРегистрНакопления.ТоварыНаСкладах.Остатки(&Дата, Условие.Склад = &Склад) КАК О',
      ].join('\n')
    );
  });

  test('golden: ИТОГИ как выражение с псевдонимом и пропуски параметров', () => {
    const totals = parseOk(
      'ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(Сумма) / СУММА(Количество) КАК Цена ПО ОБЩИЕ'
    );
    assert.strictEqual(
      generateQueryDocument(totals),
      [
        'ВЫБРАТЬ',
        '\t1',
        'ИЗ',
        '\tТ',
        'ИТОГИ',
        '\tСУММА(Сумма) / СУММА(Количество) КАК Цена',
        'ПО',
        '\tОБЩИЕ',
      ].join('\n')
    );
    assert.strictEqual(assertRoundtrip('ВЫБРАТЬ 1 ИЗ Т(, Условие.Склад = &Склад) КАК О'), [
      'ВЫБРАТЬ',
      '\t1',
      'ИЗ',
      '\tТ(, Условие.Склад = &Склад) КАК О',
    ].join('\n'));
    assertRoundtrip('ВЫБРАТЬ 1 ИЗ Т(1, , 3) КАК О');
    assertRoundtrip('ВЫБРАТЬ 1 ИЗ Т(1, ) КАК О');
  });

  test('golden: комментарии // перед узлами и в конце документа', () => {
    const document = parseOk('// перед\nВЫБРАТЬ //c\n1 // хвост');
    assert.strictEqual(
      generateQueryDocument(document),
      ['// перед', 'ВЫБРАТЬ', '\t//c', '\t1', '// хвост'].join('\n')
    );
  });

  test('roundtrip-корпус: parse → generate → parse структурно равен и генерация идемпотентна', () => {
    for (const source of ROUNDTRIP_CORPUS) {
      assertRoundtrip(source);
    }
  });

  test('пустой документ, хвостовые комментарии и ручные узлы с пустыми комментариями', () => {
    assert.strictEqual(generateQueryDocument({ statements: [] }), '');
    assert.strictEqual(
      generateQueryDocument({
        statements: [],
        trailingComments: [{ kind: 'line', raw: '// только комментарий' }],
      }),
      '// только комментарий'
    );

    const branch: QuerySelectBranch = {
      distinct: false,
      select: [
        {
          expression: { kind: 'literal', literalKind: 'number', raw: '1', comments: [] },
          alias: 'А',
          comments: [{ kind: 'line', raw: '// перед полем' }],
        },
      ],
      from: {
        source: { kind: 'table', table: 'Т', comments: [] },
        joins: [
          {
            kind: 'inner',
            source: { kind: 'table', table: 'У', comments: [] },
            condition: { kind: 'binary', operator: '=', left: { kind: 'name', parts: ['Т', 'А'] }, right: { kind: 'literal', literalKind: 'number', raw: '1' } },
            comments: [{ kind: 'line', raw: '// join' }],
          },
        ],
      },
      groupBy: [],
    };
    const query: QuerySelectQuery = {
      head: branch,
      unions: [],
      orderBy: [],
      autoOrder: false,
    };
    const statement: QuerySelectStatement = {
      kind: 'select',
      query,
      terminated: false,
      comments: [],
    };
    const text = generateQueryDocument({ statements: [statement] });
    assert.ok(text.includes('// перед полем'));
    assert.ok(text.includes('// join'));
    assert.ok(text.includes('ВНУТРЕННЕЕ СОЕДИНЕНИЕ У'));
  });

  test('golden: ИНДЕКСИРОВАТЬ ПО и выборка полей вложенной таблицы', () => {
    const indexed = parseOk(
      'SELECT T.Code INTO Temp FROM Catalog.T AS T INDEX BY Code, T.Ref;'
    );
    assert.strictEqual(
      generateQueryDocument(indexed),
      [
        'ВЫБРАТЬ',
        '\tT.Code',
        'ПОМЕСТИТЬ Temp',
        'ИЗ',
        '\tCatalog.T КАК T',
        'ИНДЕКСИРОВАТЬ ПО',
        '\tCode,',
        '\tT.Ref;',
      ].join('\n')
    );
    const nested = parseOk(
      'ВЫБРАТЬ Т.Товары.(Номенклатура, Количество КАК Кол) КАК Строки ИЗ Документ.Заказ КАК Т'
    );
    assert.strictEqual(
      generateQueryDocument(nested),
      [
        'ВЫБРАТЬ',
        '\tТ.Товары.(Номенклатура, Количество КАК Кол) КАК Строки',
        'ИЗ',
        '\tДокумент.Заказ КАК Т',
      ].join('\n')
    );
  });

  test('formatQueryExpression форматирует подзапрос с вложенной таблицей, ДЛЯ ИЗМЕНЕНИЯ и ПЕРИОДАМИ', () => {
    const result = parseQueryExpression(
      '(ВЫБРАТЬ Т.Товары.(Номенклатура КАК Н, //c\nКоличество) ИЗ Документ.Заказ КАК Т)'
    );
    if (!result.ok) {
      assert.fail(result.reason);
    }
    const text = formatQueryExpression(result.expression);
    assert.ok(text.includes('Т.Товары.(Номенклатура КАК Н, //c\nКоличество)'), text);

    const withClauses = parseQueryExpression(
      '(ВЫБРАТЬ 1 ИЗ Т ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, , &К) ДЛЯ ИЗМЕНЕНИЯ Т, У)'
    );
    if (!withClauses.ok) {
      assert.fail(withClauses.reason);
    }
    const clausesText = formatQueryExpression(withClauses.expression);
    assert.ok(clausesText.includes('ПЕРИОДАМИ(Неделя, , &К)'), clausesText);
    assert.ok(clausesText.includes('ДЛЯ ИЗМЕНЕНИЯ Т, У'), clausesText);
    const reparsed = parseQueryExpression(clausesText);
    if (!reparsed.ok) {
      assert.fail(reparsed.reason);
    }
    assert.deepStrictEqual(reparsed.expression, withClauses.expression);

    for (const source of [
      '(ВЫБРАТЬ 1 ДЛЯ ИЗМЕНЕНИЯ)',
      '(ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя))',
      '(ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, &Н))',
      '(ВЫБРАТЬ 1 ИТОГИ СУММА(1) ПО Т.А ПЕРИОДАМИ(Неделя, , &К))',
    ]) {
      const parsedExpression = parseQueryExpression(source);
      if (!parsedExpression.ok) {
        assert.fail(parsedExpression.reason);
      }
      const formattedExpression = formatQueryExpression(parsedExpression.expression);
      const roundtrip = parseQueryExpression(formattedExpression);
      if (!roundtrip.ok) {
        assert.fail(`${source}\n${formattedExpression}\n${roundtrip.reason}`);
      }
      assert.deepStrictEqual(roundtrip.expression, parsedExpression.expression, source);
    }
  });

  test('golden: ДЛЯ ИЗМЕНЕНИЯ и ПЕРИОДАМИ печатаются в каноническом порядке', () => {
    assert.strictEqual(
      generateQueryDocument(
        parseOk('SELECT T.Code FROM Catalog.T AS T WHERE T.Code > 0 FOR UPDATE T')
      ),
      [
        'ВЫБРАТЬ',
        '\tT.Code',
        'ИЗ',
        '\tCatalog.T КАК T',
        'ГДЕ',
        '\tT.Code > 0',
        'ДЛЯ ИЗМЕНЕНИЯ T',
      ].join('\n')
    );
    assert.strictEqual(
      generateQueryDocument(
        parseOk(
          'SELECT 1 INTO Temp INDEX BY Field FOR UPDATE T'
        )
      ),
      [
        'ВЫБРАТЬ',
        '\t1',
        'ПОМЕСТИТЬ Temp',
        'ИНДЕКСИРОВАТЬ ПО',
        '\tField',
        'ДЛЯ ИЗМЕНЕНИЯ T',
      ].join('\n')
    );
    assert.strictEqual(
      generateQueryDocument(
        parseOk(
          'SELECT SUM(Qty) AS Qty FROM T TOTALS SUM(Qty) BY Period HIERARCHY PERIODS(WEEK, , &End)'
        )
      ),
      [
        'ВЫБРАТЬ',
        '\tСУММА(Qty) КАК Qty',
        'ИЗ',
        '\tT',
        'ИТОГИ',
        '\tСУММА(Qty)',
        'ПО',
        '\tPeriod ИЕРАРХИЯ ПЕРИОДАМИ(WEEK, , &End)',
      ].join('\n')
    );
  });
});
