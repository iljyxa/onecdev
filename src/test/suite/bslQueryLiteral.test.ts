import * as assert from 'assert';
import {
  createQueryInsertionTarget,
  locateQueryLiteralTarget,
  renderQueryInsertion,
  renderQueryLiteralEdit,
  type QueryTargetResult,
} from '../../infra/query/BslQueryLiteral';
import {
  decodeBslString,
  detectSourceEol,
  encodeBslStringLiteral,
  hasBslQueryPlaceholders,
  lineIndentAt,
  scanBslSource,
} from '../../infra/sdbl/BslLiterals';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import { parseQueryDocument } from '../../domain/query/QueryParser';

const QUERY_LITERAL = '"ВЫБРАТЬ\n\t|\tТ.Поле\n\t|ИЗ\n\t|\tСправочник.Валюты КАК Т"';

function expectOk(result: QueryTargetResult): Extract<QueryTargetResult, { kind: 'ok' }> {
  if (result.kind !== 'ok') {
    assert.fail(`Ожидался литерал запроса: ${result.reason}`);
  }
  return result;
}

function expectRejected(result: QueryTargetResult): Extract<QueryTargetResult, { kind: 'rejected' }> {
  if (result.kind !== 'rejected') {
    assert.fail(`Ожидалось отклонение литерала, получено: ${result.kind}`);
  }
  return result;
}

suite('Конструктор запросов 1С: BSL-литералы и правка текста (#256)', () => {
  test('сканирование BSL: комментарии, кавычки, продолжения и незакрытые строки', () => {
    const source = '// "ВЫБРАТЬ" в комментарии\r\n\tТекст = "ВЫБРАТЬ ""А""\r\n\t|ИЗ Т"; Б = 1 + "х";';
    const scan = scanBslSource(source);
    assert.strictEqual(scan.literals.length, 2);
    assert.ok(scan.tokens.some((token) => token.kind === 'word' && token.raw === 'Текст'));
    assert.ok(scan.tokens.some((token) => token.kind === 'symbol' && token.raw === '='));
    assert.strictEqual(decodeBslString(scan.literals[0].inner), 'ВЫБРАТЬ "А"\nИЗ Т');
    assert.strictEqual(scan.literals[0].tokenIndex, scan.tokens.findIndex((token) => token.kind === 'string'));

    const unterminated = scanBslSource('А = "без закрытия\nБ = 1;');
    assert.strictEqual(unterminated.literals.length, 0);
    assert.ok(unterminated.tokens.some((token) => token.kind === 'word' && token.raw === 'Б'));
    assert.strictEqual(scanBslSource('А = "конец файла').literals.length, 0);
    const operatorAndComment = scanBslSource('А = Б / В // конец');
    assert.strictEqual(operatorAndComment.literals.length, 0);
    assert.ok(operatorAndComment.tokens.some((token) => token.kind === 'symbol' && token.raw === '/'));
  });

  test('кодирование литерала, EOL и отступ строки', () => {
    assert.strictEqual(decodeBslString('А ""Б""\n  |В'), 'А "Б"\nВ');
    assert.strictEqual(encodeBslStringLiteral('ВЫБРАТЬ "А"', '\t', '\n'), '"ВЫБРАТЬ ""А"""');
    assert.strictEqual(
      encodeBslStringLiteral('ВЫБРАТЬ\n\t"А"\nИЗ Т', '\t', '\r\n'),
      '"ВЫБРАТЬ\r\n\t|\t""А""\r\n\t|ИЗ Т"'
    );
    assert.strictEqual(detectSourceEol('а\nб'), '\n');
    assert.strictEqual(detectSourceEol('а\r\nб'), '\r\n');
    assert.strictEqual(lineIndentAt('\t  А', 4), '\t  ');
    assert.strictEqual(lineIndentAt('А\n  Б', 4), '  ');
    assert.strictEqual(lineIndentAt('\nА', 0), '');
    assert.strictEqual(lineIndentAt('А', 0), '');
  });

  test('поиск литерала по курсору и выделению возвращает QueryDocument', () => {
    const source = `\tЗапрос.Текст = ${QUERY_LITERAL};`;
    const cursor = source.indexOf('Т.Поле');
    const byCursor = expectOk(locateQueryLiteralTarget(source, cursor, cursor));
    assert.strictEqual(byCursor.target.literalText, QUERY_LITERAL);
    assert.strictEqual(byCursor.target.queryText, 'ВЫБРАТЬ\n\tТ.Поле\nИЗ\n\tСправочник.Валюты КАК Т');
    assert.strictEqual(byCursor.target.indent, '\t');
    assert.strictEqual(byCursor.target.eol, '\n');
    assert.strictEqual(byCursor.target.start, source.indexOf('"'));
    assert.strictEqual(byCursor.target.end, source.indexOf('"') + QUERY_LITERAL.length);
    const statement = byCursor.document.statements[0];
    if (statement.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    const from = statement.query.head.from;
    assert.strictEqual(from?.source.kind === 'table' ? from.source.table : '', 'Справочник.Валюты');

    const literalStart = source.indexOf('"');
    const literalEnd = literalStart + QUERY_LITERAL.length;
    const bySelection = locateQueryLiteralTarget(source, literalStart, literalEnd);
    assert.strictEqual(bySelection.kind, 'ok');
    const partialSelection = locateQueryLiteralTarget(source, source.indexOf('Поле'), source.indexOf('Поле') + 2);
    assert.strictEqual(partialSelection.kind, 'ok');
    const fullAssignment = locateQueryLiteralTarget(source, 0, source.length);
    assert.strictEqual(fullAssignment.kind, 'ok');

    const noLiteralSelection = locateQueryLiteralTarget(source, 0, 5);
    assert.strictEqual(noLiteralSelection.kind, 'not-found');
    const outsideCursor = locateQueryLiteralTarget(source, 0, 0);
    assert.strictEqual(outsideCursor.kind, 'not-found');
    const atStart = expectOk(locateQueryLiteralTarget(QUERY_LITERAL, 3, 3));
    assert.strictEqual(atStart.target.start, 0);
  });

  test('отклонение не-запросов, конкатенации и нескольких литералов', () => {
    const notQuery = 'Текст = "просто строка";';
    const notQueryResult = locateQueryLiteralTarget(notQuery, 12, 12);
    assert.strictEqual(notQueryResult.kind, 'not-found');
    const empty = 'Текст = "";';
    assert.strictEqual(locateQueryLiteralTarget(empty, 9, 9).kind, 'not-found');
    const commentOnly = 'Текст = "// комментарий";';
    assert.strictEqual(locateQueryLiteralTarget(commentOnly, 10, 10).kind, 'not-found');
    const nonWordStart = 'Текст = "1 + 2";';
    assert.strictEqual(locateQueryLiteralTarget(nonWordStart, 10, 10).kind, 'not-found');

    const rightConcat = 'Т = "ВЫБРАТЬ А ИЗ Т" + " хвост";';
    const right = expectRejected(locateQueryLiteralTarget(rightConcat, 8, 8));
    assert.ok(right.reason.includes('Конкатенация'));
    const leftConcat = 'Т = "хвост" + "ВЫБРАТЬ А ИЗ Т";';
    assert.strictEqual(locateQueryLiteralTarget(leftConcat, leftConcat.lastIndexOf('ВЫБРАТЬ'), leftConcat.lastIndexOf('ВЫБРАТЬ')).kind, 'rejected');
    const wrappedRight = 'Т = ("ВЫБРАТЬ А ИЗ Т") + Х;';
    assert.strictEqual(locateQueryLiteralTarget(wrappedRight, 12, 12).kind, 'rejected');
    const wrappedLeft = 'Т = Х + ("ВЫБРАТЬ А ИЗ Т");';
    assert.strictEqual(locateQueryLiteralTarget(wrappedLeft, wrappedLeft.lastIndexOf('ВЫБРАТЬ'), wrappedLeft.lastIndexOf('ВЫБРАТЬ')).kind, 'rejected');
    const wrappedOnly = 'Т = ("ВЫБРАТЬ А ИЗ Т");';
    assert.strictEqual(locateQueryLiteralTarget(wrappedOnly, 12, 12).kind, 'ok');
    const call = 'Запрос = Новый Запрос("ВЫБРАТЬ А ИЗ Т");';
    assert.strictEqual(locateQueryLiteralTarget(call, call.indexOf('ВЫБРАТЬ'), call.indexOf('ВЫБРАТЬ')).kind, 'ok');

    const multiple = 'Т = "ВЫБРАТЬ А ИЗ Т" И "ВЫБРАТЬ Б ИЗ У";';
    const multipleResult = expectRejected(locateQueryLiteralTarget(multiple, 0, multiple.length));
    assert.ok(multipleResult.reason.includes('несколько'));
  });

  test('отклонение шаблонов и плейсхолдеров', () => {
    const template = 'Запрос = СтрШаблон("ВЫБРАТЬ %1 ИЗ Т", Поле);';
    const templateResult = expectRejected(
      locateQueryLiteralTarget(template, template.indexOf('ВЫБРАТЬ'), template.indexOf('ВЫБРАТЬ'))
    );
    assert.ok(templateResult.reason.includes('статическим'), templateResult.reason);

    const placeholder = 'Текст = "ВЫБРАТЬ %1 ИЗ Т";';
    const placeholderResult = expectRejected(
      locateQueryLiteralTarget(placeholder, placeholder.indexOf('ВЫБРАТЬ'), placeholder.indexOf('ВЫБРАТЬ'))
    );
    assert.ok(placeholderResult.reason.includes('%1'), placeholderResult.reason);

    const templateWrapped = 'Запрос = СтрШаблон(("ВЫБРАТЬ %2 ИЗ Т"), Поле);';
    assert.strictEqual(
      locateQueryLiteralTarget(
        templateWrapped,
        templateWrapped.indexOf('ВЫБРАТЬ'),
        templateWrapped.indexOf('ВЫБРАТЬ')
      ).kind,
      'rejected'
    );

    const commentPlaceholder = 'Текст = "// пример %1\r\n\t|ВЫБРАТЬ А ИЗ Т // %2";';
    const commentResult = expectOk(
      locateQueryLiteralTarget(
        commentPlaceholder,
        commentPlaceholder.indexOf('ВЫБРАТЬ'),
        commentPlaceholder.indexOf('ВЫБРАТЬ')
      )
    );
    assert.ok(commentResult.document.statements[0].comments?.some((comment) => comment.raw === '// пример %1'));
    assert.ok(commentResult.document.trailingComments?.some((comment) => comment.raw === '// %2'));

    const templateVariable =
      'Шаблон = "ВЫБРАТЬ ""%1"" КАК Поле"; Текст = СтрШаблон(Шаблон, Значение);';
    const variableResult = expectRejected(
      locateQueryLiteralTarget(
        templateVariable,
        templateVariable.indexOf('ВЫБРАТЬ'),
        templateVariable.indexOf('ВЫБРАТЬ')
      )
    );
    assert.ok(variableResult.reason.includes('статическим'), variableResult.reason);

    // `%2` без пробела после числа — неоднозначный плейсхолдер: СтрШаблон
    // может подставить `+ 2`, поэтому такой литерал открывать нельзя.
    const ambiguousTemplate =
      'Шаблон = "ВЫБРАТЬ 5 %2 КАК X"; Текст = СтрШаблон(Шаблон, "", "+ 2");';
    const ambiguousResult = expectRejected(
      locateQueryLiteralTarget(
        ambiguousTemplate,
        ambiguousTemplate.indexOf('ВЫБРАТЬ'),
        ambiguousTemplate.indexOf('ВЫБРАТЬ')
      )
    );
    assert.ok(ambiguousResult.reason.includes('%2'), ambiguousResult.reason);
  });

  test('оператор взятия остатка % отделён пробелом и не путается с плейсхолдером', () => {
    for (const query of [
      'ВЫБРАТЬ 5 % 2 КАК Остаток',
      'ВЫБРАТЬ 5 % 2 КАК Остаток ИЗ Т КАК Т',
    ]) {
      const literal = encodeBslStringLiteral(query, '', '\n');
      const source = `Текст = ${literal};`;
      expectOk(locateQueryLiteralTarget(source, source.indexOf('ВЫБРАТЬ'), source.indexOf('ВЫБРАТЬ')));
    }

    for (const query of [
      'ВЫБРАТЬ 5 %2 КАК Остаток',
      'ВЫБРАТЬ Т.А %2 КАК Остаток ИЗ Т КАК Т',
      'ВЫБРАТЬ %1 ИЗ Т',
      'ВЫБРАТЬ А ИЗ Т ГДЕ А = %1',
      'ВЫБРАТЬ 1, %2 ИЗ Т',
      'ВЫБРАТЬ (1 + %1) КАК П ИЗ Т',
    ]) {
      const literal = encodeBslStringLiteral(query, '', '\n');
      const source = `Текст = ${literal};`;
      const result = expectRejected(
        locateQueryLiteralTarget(source, source.indexOf('ВЫБРАТЬ'), source.indexOf('ВЫБРАТЬ'))
      );
      assert.ok(result.reason.includes('%1') || result.reason.includes('%2'), result.reason);
    }

    assert.strictEqual(hasBslQueryPlaceholders('5 %2'), true);
    assert.strictEqual(hasBslQueryPlaceholders('5 % 2'), false);
    assert.strictEqual(hasBslQueryPlaceholders('А %2'), true);
    assert.strictEqual(hasBslQueryPlaceholders('А % 2'), false);
    assert.strictEqual(hasBslQueryPlaceholders('"строка" %2'), true);
    assert.strictEqual(hasBslQueryPlaceholders('&Параметр %2'), true);
    assert.strictEqual(hasBslQueryPlaceholders('(5) %2'), true);
    assert.strictEqual(hasBslQueryPlaceholders('5 %'), false);
    assert.strictEqual(hasBslQueryPlaceholders('5 %Поле'), false);
    assert.strictEqual(hasBslQueryPlaceholders('% 1'), false);
    assert.strictEqual(hasBslQueryPlaceholders('%1'), true);
    assert.strictEqual(hasBslQueryPlaceholders('= %1'), true);
    assert.strictEqual(hasBslQueryPlaceholders('ВЫБРАТЬ %1 ИЗ Т'), true);
    assert.strictEqual(hasBslQueryPlaceholders('// комментарий %1\nВЫБРАТЬ 1'), false);
    assert.strictEqual(hasBslQueryPlaceholders('ВЫБРАТЬ "%1" КАК Поле'), true);
    assert.strictEqual(hasBslQueryPlaceholders('ВЫБРАТЬ "https://x/%1" КАК Поле'), true);
    assert.strictEqual(hasBslQueryPlaceholders('ВЫБРАТЬ "5 %2" КАК Поле'), true);
    assert.strictEqual(hasBslQueryPlaceholders('ВЫБРАТЬ "5 % 2" КАК Поле'), false);
    assert.strictEqual(hasBslQueryPlaceholders('"он сказал ""%1"""'), true);

    const urlPlaceholder = encodeBslStringLiteral('ВЫБРАТЬ "https://x/%1" КАК Поле', '', '\n');
    const urlSource = `Текст = ${urlPlaceholder};`;
    const urlResult = expectRejected(
      locateQueryLiteralTarget(urlSource, urlSource.indexOf('ВЫБРАТЬ'), urlSource.indexOf('ВЫБРАТЬ'))
    );
    assert.ok(urlResult.reason.includes('%1'), urlResult.reason);
  });

  test('ведущие комментарии, пакеты и виртуальные таблицы открываются как документ', () => {
    const lineComment = 'Текст = "// комментарий\r\n\t|ВЫБРАТЬ А ИЗ Т";';
    const lineResult = expectOk(
      locateQueryLiteralTarget(lineComment, lineComment.indexOf('ВЫБРАТЬ'), lineComment.indexOf('ВЫБРАТЬ'))
    );
    assert.strictEqual(lineResult.document.statements.length, 1);
    assert.ok(lineResult.document.statements[0].comments?.some((comment) => comment.raw === '// комментарий'));
    assert.ok(generateQueryDocument(lineResult.document).startsWith('// комментарий\nВЫБРАТЬ'));

    // Блочных комментариев в языке запросов 1С нет: такой литерал не распознаётся как запрос.
    const blockComment = 'Текст = "/* комментарий */ ВЫБРАТЬ А ИЗ Т";';
    assert.strictEqual(
      locateQueryLiteralTarget(blockComment, blockComment.indexOf('ВЫБРАТЬ'), blockComment.indexOf('ВЫБРАТЬ')).kind,
      'not-found'
    );

    const packet = 'Текст = "ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Т; ВЫБРАТЬ * ИЗ Вт; УНИЧТОЖИТЬ Вт;";';
    const packetResult = expectOk(locateQueryLiteralTarget(packet, 10, 10));
    assert.strictEqual(packetResult.document.statements.length, 3);
    assert.strictEqual(packetResult.document.statements[2].kind, 'drop');
    assert.strictEqual(generateQueryDocument(packetResult.document).includes('УНИЧТОЖИТЬ Вт;'), true);

    const dropFirst = 'Текст = "УНИЧТОЖИТЬ Вт; ВЫБРАТЬ * ИЗ Вт";';
    const dropResult = expectOk(locateQueryLiteralTarget(dropFirst, 10, 10));
    assert.strictEqual(dropResult.document.statements[0].kind, 'drop');
    const dropEnglish = 'Текст = "DROP Temp";';
    const englishResult = expectOk(locateQueryLiteralTarget(dropEnglish, 10, 10));
    assert.strictEqual(englishResult.document.statements[0].kind, 'drop');

    const virtual = 'Текст = "ВЫБРАТЬ А ИЗ РегистрНакопления.Остатки(&Дата)";';
    const virtualResult = expectOk(
      locateQueryLiteralTarget(virtual, virtual.indexOf('Остатки'), virtual.indexOf('Остатки'))
    );
    const virtualStatement = virtualResult.document.statements[0];
    if (virtualStatement.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    assert.strictEqual(
      virtualStatement.query.head.from?.source.kind === 'table'
        ? virtualStatement.query.head.from.source.table
        : '',
      'РегистрНакопления.Остатки'
    );
  });

  test('некорректный запрос отклоняется с причиной без правки', () => {
    const source = 'Текст = "ВЫБРАТЬ А ИЗ";';
    const result = expectRejected(locateQueryLiteralTarget(source, 10, 10));
    assert.ok(result.reason.length > 0);
    const unclosed = 'Текст = "ВЫБРАТЬ ""незакрыто";';
    const unclosedResult = expectRejected(locateQueryLiteralTarget(unclosed, 10, 10));
    assert.ok(unclosedResult.reason.includes('Незакрытый'), unclosedResult.reason);
  });

  test('замена литерала: кавычки, многострочный | , отступы и CRLF', () => {
    const source = '\tЗапрос.Текст = "ВЫБРАТЬ А ИЗ Т";\r\n\tВозврат;';
    const result = expectOk(locateQueryLiteralTarget(source, source.indexOf('ВЫБРАТЬ'), source.indexOf('ВЫБРАТЬ')));
    assert.strictEqual(result.target.eol, '\r\n');
    const edit = renderQueryLiteralEdit(result.target, 'ВЫБРАТЬ\n\t"А"\nИЗ\n\tТ');
    assert.strictEqual(edit.newText, '"ВЫБРАТЬ\r\n\t|\t""А""\r\n\t|ИЗ\r\n\t|\tТ"');
    const updated = source.slice(0, edit.start) + edit.newText + source.slice(edit.end);
    assert.strictEqual(updated, '\tЗапрос.Текст = "ВЫБРАТЬ\r\n\t|\t""А""\r\n\t|ИЗ\r\n\t|\tТ";\r\n\tВозврат;');
    const reopen = expectOk(locateQueryLiteralTarget(updated, updated.indexOf('ВЫБРАТЬ'), updated.indexOf('ВЫБРАТЬ')));
    const reopenStatement = reopen.document.statements[0];
    if (reopenStatement.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    assert.strictEqual(reopenStatement.query.head.select[0].expression.kind, 'literal');

    const single = expectOk(locateQueryLiteralTarget('Текст = "ВЫБРАТЬ А ИЗ Т";', 10, 10));
    assert.strictEqual(renderQueryLiteralEdit(single.target, 'ВЫБРАТЬ Б ИЗ У').newText, '"ВЫБРАТЬ Б ИЗ У"');
  });

  test('вставка нового литерала в позицию курсора', () => {
    const source = '\tЕсли Истина Тогда\r\n\t\t';
    const offset = source.length;
    const target = createQueryInsertionTarget(source, offset);
    assert.strictEqual(target.indent, '\t\t');
    assert.strictEqual(target.eol, '\r\n');
    const edit = renderQueryInsertion(target, 'ВЫБРАТЬ\n\t"Поле"\nИЗ\n\tСправочник.Валюты');
    assert.strictEqual(edit.start, offset);
    assert.strictEqual(edit.end, offset);
    assert.strictEqual(edit.newText, '"ВЫБРАТЬ\r\n\t\t|\t""Поле""\r\n\t\t|ИЗ\r\n\t\t|\tСправочник.Валюты"');
    assert.strictEqual(createQueryInsertionTarget('', 0).indent, '');
    assert.strictEqual(createQueryInsertionTarget('', 0).eol, '\n');
  });

  test('документ из литерала совпадает с parseQueryDocument и генератором', () => {
    const query = '// ведёт\nВЫБРАТЬ\n\tТ.Поле\nИЗ\n\tСправочник.Валюты КАК Т';
    const literal = encodeBslStringLiteral(query, '', '\n');
    const result = expectOk(locateQueryLiteralTarget(`Текст = ${literal};`, 10, 10));
    const direct = parseQueryDocument(query);
    if (!direct.ok) {
      assert.fail(direct.reason);
    }
    assert.deepStrictEqual(result.document, direct.document);
    assert.strictEqual(generateQueryDocument(result.document), generateQueryDocument(direct.document));
  });

  test('BOM, CRLF и LF: литерал с ведущими комментариями и пакетом со всеми ; сохраняется', () => {
    const packetQuery = [
      '// пакет',
      'ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Валюты КАК В2;',
      '// разделитель',
      'ВЫБРАТЬ * ИЗ Вт;',
      'УНИЧТОЖИТЬ Вт;',
    ].join('\n');
    const crlfSource = `\uFEFFТекст = ${encodeBslStringLiteral(packetQuery, '', '\r\n')};\r\n`;
    const crlfCursor = crlfSource.indexOf('ВЫБРАТЬ');
    const crlf = expectOk(locateQueryLiteralTarget(crlfSource, crlfCursor, crlfCursor));
    assert.strictEqual(crlf.target.eol, '\r\n');
    assert.strictEqual(crlf.document.statements.length, 3);
    assert.ok(crlf.document.statements.every((statement) => statement.terminated));
    assert.ok(crlf.document.statements[0].comments?.some((comment) => comment.raw === '// пакет'));
    const generated = generateQueryDocument(crlf.document);
    assert.ok(generated.includes('// разделитель'));
    assert.strictEqual(generated.match(/;/g)?.length, 3);

    const edit = renderQueryLiteralEdit(crlf.target, generated);
    const updated = crlfSource.slice(0, edit.start) + edit.newText + crlfSource.slice(edit.end);
    assert.ok(updated.startsWith('\uFEFFТекст = "'));
    assert.ok(!updated.replace(/\r\n/g, '').includes('\n'), updated);
    const reopenCursor = updated.indexOf('ВЫБРАТЬ');
    const reopened = expectOk(locateQueryLiteralTarget(updated, reopenCursor, reopenCursor));
    assert.deepStrictEqual(reopened.document, crlf.document);
    assert.strictEqual(reopened.target.eol, '\r\n');

    const lfSource = `Текст = ${encodeBslStringLiteral(packetQuery, '', '\n')};\n`;
    const lfCursor = lfSource.indexOf('ВЫБРАТЬ');
    const lf = expectOk(locateQueryLiteralTarget(lfSource, lfCursor, lfCursor));
    assert.strictEqual(lf.target.eol, '\n');
    assert.ok(!lfSource.includes('\r'));
    assert.strictEqual(renderQueryLiteralEdit(lf.target, 'ВЫБРАТЬ 1').newText, '"ВЫБРАТЬ 1"');
  });

  test('кавычки, апострофы и символы комментария внутри строки не режут литерал', () => {
    const query = 'ВЫБРАТЬ "Он сказал ""да"" и \'апостроф\' /* не блок */ // не строка" КАК Текст, \'дата\' КАК Дата ИЗ Справочник.Валюты';
    const literal = encodeBslStringLiteral(query, '', '\n');
    const source = `Текст = ${literal};`;
    const cursor = source.indexOf('ВЫБРАТЬ');
    const result = expectOk(locateQueryLiteralTarget(source, cursor, cursor));
    assert.strictEqual(result.document.statements[0].comments, undefined);
    const statement = result.document.statements[0];
    if (statement.kind !== 'select') {
      assert.fail('ожидалась инструкция ВЫБРАТЬ');
    }
    assert.strictEqual(statement.query.head.select.length, 2);
    const first = statement.query.head.select[0].expression;
    const second = statement.query.head.select[1].expression;
    assert.strictEqual(
      first.kind === 'literal' ? first.raw : '',
      '"Он сказал ""да"" и \'апостроф\' /* не блок */ // не строка"'
    );
    assert.strictEqual(second.kind === 'literal' ? second.raw : '', '\'дата\'');
    const generated = generateQueryDocument(result.document);
    assert.ok(generated.includes(first.kind === 'literal' ? first.raw : ''));
    assert.ok(generated.includes('\'дата\''));
    const reparsed = parseQueryDocument(generated);
    if (!reparsed.ok) {
      assert.fail(reparsed.reason);
    }
    assert.deepStrictEqual(reparsed.document, result.document);
  });
});
