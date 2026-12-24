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
  lineIndentAt,
  scanBslSource,
} from '../../infra/sdbl/BslLiterals';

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

  test('поиск литерала по курсору и выделению', () => {
    const source = `\tЗапрос.Текст = ${QUERY_LITERAL};`;
    const cursor = source.indexOf('Т.Поле');
    const byCursor = expectOk(locateQueryLiteralTarget(source, cursor, cursor));
    assert.strictEqual(byCursor.target.literalText, QUERY_LITERAL);
    assert.strictEqual(byCursor.target.queryText, 'ВЫБРАТЬ\n\tТ.Поле\nИЗ\n\tСправочник.Валюты КАК Т');
    assert.strictEqual(byCursor.target.indent, '\t');
    assert.strictEqual(byCursor.target.eol, '\n');
    assert.strictEqual(byCursor.target.start, source.indexOf('"'));
    assert.strictEqual(byCursor.target.end, source.indexOf('"') + QUERY_LITERAL.length);
    assert.strictEqual(byCursor.model.from?.table, 'Справочник.Валюты');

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

  test('отклонение шаблонов, плейсхолдеров и ведущих комментариев', () => {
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

    const lineComment = 'Текст = "// комментарий\r\n\t|ВЫБРАТЬ А ИЗ Т";';
    const lineResult = expectRejected(
      locateQueryLiteralTarget(lineComment, lineComment.indexOf('ВЫБРАТЬ'), lineComment.indexOf('ВЫБРАТЬ'))
    );
    assert.ok(lineResult.reason.includes('Комментарии'), lineResult.reason);

    const blockComment = 'Текст = "/* комментарий */ ВЫБРАТЬ А ИЗ Т";';
    const blockResult = expectRejected(
      locateQueryLiteralTarget(blockComment, blockComment.indexOf('ВЫБРАТЬ'), blockComment.indexOf('ВЫБРАТЬ'))
    );
    assert.ok(blockResult.reason.includes('Комментарии'), blockResult.reason);
  });

  test('неподдерживаемый запрос отклоняется с причиной без правки', () => {
    const source = 'Текст = "ВЫБРАТЬ А ИЗ РегистрНакопления.Остатки(&Дата)";';
    const result = expectRejected(locateQueryLiteralTarget(source, source.indexOf('Остатки'), source.indexOf('Остатки')));
    assert.ok(result.reason.includes('Виртуальные таблицы'));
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
    assert.strictEqual(reopen.model.select[0].expression, '"А"');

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
});
