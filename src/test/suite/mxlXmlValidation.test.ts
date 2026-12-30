import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ConfigurationScaffoldService,
  MetadataXmlCreator,
  MxlTemplateService,
  validateMxlXmlStructure,
} from '../../infra/xml';

const BASE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <columns><size>2</size></columns>
  <rowsItem><index>0</index><row>
    <c><i>0</i><c><f>1</f><tl/></c></c>
    <c><c><f>0</f><formula>СУММ(A1:A2)</formula></c></c>
  </row></rowsItem>
  <rowsItem><index>1</index><row><c><c><f>0</f></c></c></row></rowsItem>
  <height>2</height>
  <vgRows>2</vgRows>
  <defaultFormatIndex>1</defaultFormatIndex>
  <namedItem xsi:type="NamedItemCells">
    <name>Шапка</name>
    <area>
      <type>Rows</type>
      <beginRow>0</beginRow>
      <endRow>1</endRow>
      <beginColumn>-1</beginColumn>
      <endColumn>-1</endColumn>
    </area>
  </namedItem>
  <line width="1" gap="false"/>
  <font faceName="Arial" height="8" bold="false" italic="false" underline="false" strikeout="false" kind="Absolute" scale="100"/>
  <format><font>0</font></format>
  <format><width>10</width></format>
  <format><leftBorder>0</leftBorder></format>
</document>`;

const MUTABLE = '<c><i>0</i>';

suite('Валидатор MXL Template.xml (XDTO и допустимые значения)', () => {
  test('корректный MXL не даёт ошибок и покрывает строки', () => {
    const issues = validateMxlXmlStructure(BASE_XML);
    assert.deepStrictEqual(issues.filter((issue) => issue.severity === 'error'), []);
    assert.ok(issues.some((issue) => issue.severity === 'ok' && issue.message.includes('height покрывает строки')));
  });

  test('ловит NaN в индексах, палитрах, формуле и именованной области', () => {
    const cases: [string, string][] = [
      [MUTABLE, BASE_XML.replace(MUTABLE, '<c><i>NaN</i>')],
      ['index', BASE_XML.replace('<index>1</index>', '<index>NaN</index>')],
      ['f', BASE_XML.replace('<f>1</f>', '<f>NaN</f>')],
      ['font', BASE_XML.replace('<font>0</font>', '<font>NaN</font>')],
      ['leftBorder', BASE_XML.replace('<leftBorder>0</leftBorder>', '<leftBorder>NaN</leftBorder>')],
      ['height', BASE_XML.replace('<height>2</height>', '<height>NaN</height>')],
      ['vgRows', BASE_XML.replace('<vgRows>2</vgRows>', '<vgRows>NaN</vgRows>')],
      ['defaultFormatIndex', BASE_XML.replace('<defaultFormatIndex>1</defaultFormatIndex>', '<defaultFormatIndex>NaN</defaultFormatIndex>')],
      ['size', BASE_XML.replace('<size>2</size>', '<size>NaN</size>')],
      ['formula', BASE_XML.replace('СУММ(A1:A2)', 'NaN')],
      ['beginRow', BASE_XML.replace('<beginRow>0</beginRow>', '<beginRow>NaN</beginRow>')],
      ['Шапка', BASE_XML.replace('<name>Шапка</name>', '<name>NaN</name>')],
    ];
    for (const [expected, xml] of cases) {
      const errors = validateMxlXmlStructure(xml).filter((issue) => issue.severity === 'error');
      assert.ok(errors.some((issue) => issue.message.includes(expected) || issue.message.includes('NaN')), `${expected}: ${errors.map((issue) => issue.message).join(' | ')}`);
    }
  });

  test('ловит null-индексы xsi:nil="true"', () => {
    const cases: [string, string][] = [
      ['i', BASE_XML.replace('<i>0</i>', '<i xsi:nil="true"/>')],
      ['index', BASE_XML.replace('<index>1</index>', '<index xsi:nil="true"/>')],
      ['f', BASE_XML.replace('<f>1</f>', '<f xsi:nil="true"/>')],
      ['font', BASE_XML.replace('<font>0</font>', '<font xsi:nil="true"/>')],
      ['leftBorder', BASE_XML.replace('<leftBorder>0</leftBorder>', '<leftBorder xsi:nil="true"/>')],
      ['height', BASE_XML.replace('<height>2</height>', '<height xsi:nil="true"/>')],
      ['size', BASE_XML.replace('<size>2</size>', '<size xsi:nil="true"/>')],
      ['defaultFormatIndex', BASE_XML.replace('<defaultFormatIndex>1</defaultFormatIndex>', '<defaultFormatIndex xsi:nil="true"/>')],
      ['formula', BASE_XML.replace('<formula>СУММ(A1:A2)</formula>', '<formula xsi:nil="true"/>')],
      ['beginRow', BASE_XML.replace('<beginRow>0</beginRow>', '<beginRow xsi:nil="true"/>')],
      ['namedItem', BASE_XML.replace('<namedItem xsi:type="NamedItemCells">', '<namedItem xsi:type="NamedItemCells" xsi:nil="true">')],
    ];
    for (const [expected, xml] of cases) {
      const errors = validateMxlXmlStructure(xml).filter((issue) => issue.severity === 'error');
      assert.ok(errors.some((issue) => issue.message.includes('null') || issue.message.includes('пуст')), `${expected}: ${errors.map((issue) => issue.message).join(' | ')}`);
    }
  });

  test('ловит пустые индексы и формулы', () => {
    const cases: [string, string][] = [
      ['i', BASE_XML.replace('<i>0</i>', '<i/>')],
      ['index', BASE_XML.replace('<index>1</index>', '<index/>')],
      ['f', BASE_XML.replace('<f>1</f>', '<f/>')],
      ['font', BASE_XML.replace('<font>0</font>', '<font/>')],
      ['leftBorder', BASE_XML.replace('<leftBorder>0</leftBorder>', '<leftBorder/>')],
      ['height', BASE_XML.replace('<height>2</height>', '<height/>')],
      ['size', BASE_XML.replace('<size>2</size>', '<size/>')],
      ['defaultFormatIndex', BASE_XML.replace('<defaultFormatIndex>1</defaultFormatIndex>', '<defaultFormatIndex/>')],
      ['formula', BASE_XML.replace('<formula>СУММ(A1:A2)</formula>', '<formula></formula>')],
      ['formula', BASE_XML.replace('<formula>СУММ(A1:A2)</formula>', '<formula/>')],
      ['beginColumn', BASE_XML.replace('<beginColumn>-1</beginColumn>', '<beginColumn/>')],
      ['name', BASE_XML.replace('<name>Шапка</name>', '<name/>')],
    ];
    for (const [expected, xml] of cases) {
      const errors = validateMxlXmlStructure(xml).filter((issue) => issue.severity === 'error');
      assert.ok(errors.some((issue) => issue.message.includes('пуст')), `${expected}: ${errors.map((issue) => issue.message).join(' | ')}`);
    }
  });

  test('ловит нецелые, отрицательные и выходящие за диапазон индексы', () => {
    const fractional = errorsOf(BASE_XML.replace('<i>0</i>', '<i>1.5</i>'));
    assert.ok(fractional.some((message) => message.includes('целым числом')));
    const huge = errorsOf(BASE_XML.replace('<index>1</index>', '<index>99999999999999999999999999</index>'));
    assert.ok(huge.some((message) => message.includes('диапазона')));

    const negativeRow = errorsOf(BASE_XML.replace('<index>1</index>', '<index>-1</index>'));
    assert.ok(negativeRow.some((message) => message.includes('отрицательным')));
    const negativeCell = errorsOf(BASE_XML.replace('<i>0</i>', '<i>-1</i>'));
    assert.ok(negativeCell.some((message) => message.includes('отрицательным')));
    const negativeCellWithoutRowIndex = errorsOf(
      BASE_XML.replace('<index>0</index>', '<index>NaN</index>').replace('<i>0</i>', '<i>-1</i>')
    );
    assert.ok(negativeCellWithoutRowIndex.some((message) => message.includes('Строка ?:')));
    const columnOutWithoutRowIndex = errorsOf(
      BASE_XML.replace('<index>0</index>', '<index>NaN</index>').replace('<i>0</i>', '<i>5</i>')
    );
    assert.ok(columnOutWithoutRowIndex.some((message) => message.includes('Строка ?: колонка 5')));
    const negativeFormatWithoutRowIndex = errorsOf(
      BASE_XML.replace('<index>0</index>', '<index>NaN</index>').replace('<f>1</f>', '<f>-1</f>')
    );
    assert.ok(negativeFormatWithoutRowIndex.some((message) => message.includes('Строка ?: индекс формата')));
    const formatOutWithoutRowIndex = errorsOf(
      BASE_XML.replace('<index>0</index>', '<index>NaN</index>').replace('<f>1</f>', '<f>99</f>')
    );
    assert.ok(formatOutWithoutRowIndex.some((message) => message.includes('Строка ?: формат 99')));
    const negativeSize = errorsOf(BASE_XML.replace('<size>2</size>', '<size>-1</size>'));
    assert.ok(negativeSize.some((message) => message.includes('отрицательным')));
    const negativeHeight = errorsOf(BASE_XML.replace('<height>2</height>', '<height>-5</height>'));
    assert.ok(negativeHeight.some((message) => message.includes('height=-5')));

    const columnOut = errorsOf(BASE_XML.replace('<i>0</i>', '<i>5</i>'));
    assert.ok(columnOut.some((message) => message.includes('вне диапазона')));
    const positionalOut = errorsOf(BASE_XML.replace(
      '<rowsItem><index>1</index><row><c><c><f>0</f></c></c></row></rowsItem>',
      '<rowsItem><index>1</index><row><c><c><f>0</f></c></c><c><c><f>0</f></c></c><c><c><f>0</f></c></c></row></rowsItem>'
    ));
    assert.ok(positionalOut.some((message) => message.includes('колонка 2 вне диапазона')));

    const formatOut = errorsOf(BASE_XML.replace('<f>1</f>', '<f>99</f>'));
    assert.ok(formatOut.some((message) => message.includes('формат')));
    const defaultFormatOut = errorsOf(BASE_XML.replace('<defaultFormatIndex>1</defaultFormatIndex>', '<defaultFormatIndex>99</defaultFormatIndex>'));
    assert.ok(defaultFormatOut.some((message) => message.includes('defaultFormatIndex')));
    const fontOut = errorsOf(BASE_XML.replace('<font>0</font>', '<font>5</font>'));
    assert.ok(fontOut.some((message) => message.includes('шрифт')));
    for (const tag of ['leftBorder', 'topBorder', 'rightBorder', 'bottomBorder']) {
      const xml = BASE_XML.replace('<format><leftBorder>0</leftBorder></format>', `<format><${tag}>5</${tag}></format>`);
      const errors = errorsOf(xml);
      assert.ok(errors.some((message) => message.includes('линию')), tag);
    }
  });

  test('ловит дубли строк, строку без index и отсутствие row', () => {
    const duplicate = errorsOf(BASE_XML.replace('<index>1</index>', '<index>0</index>'));
    assert.ok(duplicate.some((message) => message.includes('повторяется')));
    const missingIndex = errorsOf(BASE_XML.replace('<rowsItem><index>1</index><row>', '<rowsItem><row>'));
    assert.ok(missingIndex.some((message) => message.includes('без обязательного индекса')));
    const withoutRow = validateMxlXmlStructure(BASE_XML.replace('<rowsItem><index>1</index><row><c><c><f>0</f></c></c></row></rowsItem>', '<rowsItem><index>1</index></rowsItem>'));
    assert.deepStrictEqual(withoutRow.filter((issue) => issue.severity === 'error'), []);
    const noCellContent = validateMxlXmlStructure(
      BASE_XML.replace('<c><i>0</i><c><f>1</f><tl/></c></c>', '<c><i>0</i></c>')
    );
    assert.deepStrictEqual(noCellContent.filter((issue) => issue.severity === 'error'), []);
  });

  test('проверяет height против максимальной строки и поддержку пустого шаблона', () => {
    const noHeight = errorsOf(BASE_XML.replace('<height>2</height>', '').replace('<index>1</index>', '<index>3</index>'));
    assert.ok(noHeight.some((message) => message.includes('height=2')));
    const empty = validateMxlXmlStructure('<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><columns><size>0</size></columns></document>');
    assert.deepStrictEqual(empty, []);
    const noColumns = validateMxlXmlStructure('<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><columns/></document>');
    assert.deepStrictEqual(noColumns, []);
    const noColumnsAtAll = validateMxlXmlStructure('<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"/>');
    assert.deepStrictEqual(noColumnsAtAll, []);
    const selfClosingDocument = validateMxlXmlStructure('<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"/>');
    assert.deepStrictEqual(selfClosingDocument, []);
    assert.deepStrictEqual(validateMxlXmlStructure(''), []);
    const implicitHeight = validateMxlXmlStructure(
      '<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><rowsItem><index>0</index><row><c><i>0</i><c><tl/></c></c></row></rowsItem></document>'
    );
    assert.deepStrictEqual(implicitHeight.filter((issue) => issue.severity === 'error'), []);
    assert.ok(implicitHeight.some((issue) => issue.severity === 'ok'));
    const negativeFormat = errorsOf(BASE_XML.replace('<f>1</f>', '<f>-1</f>'));
    assert.ok(negativeFormat.some((message) => message.includes('формат')));
  });

  test('проверяет именованные области: тип, имя, дубли, границы', () => {
    const cases: [string, string][] = [
      ['xsi:type', BASE_XML.replace(' xsi:type="NamedItemCells"', '')],
      ['имя', BASE_XML.replace(/<namedItem[\s\S]*?<\/namedItem>/, '<namedItem xsi:type="NamedItemCells"><area><type>Rows</type><beginRow>0</beginRow><endRow>0</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem>')],
      ['повторяется', BASE_XML.replace('</document>', '<namedItem xsi:type="NamedItemCells"><name>Шапка</name><area><type>Rows</type><beginRow>0</beginRow><endRow>0</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem></document>')],
      ['отсутствует блок', BASE_XML.replace(/<namedItem[\s\S]*?<\/namedItem>/, '<namedItem xsi:type="NamedItemCells"><name>БезОбласти</name></namedItem>')],
      ['тип области', BASE_XML.replace('<type>Rows</type>', '<type>BadType</type>')],
      ['beginRow вне диапазона', BASE_XML.replace('<beginRow>0</beginRow>', '<beginRow>5</beginRow>')],
      ['endRow вне диапазона', BASE_XML.replace('<endRow>1</endRow>', '<endRow>5</endRow>')],
      ['endColumn вне диапазона', BASE_XML.replace('<endColumn>-1</endColumn>', '<endColumn>5</endColumn>')],
      ['beginRow=1 больше endRow=0', BASE_XML.replace('<beginRow>0</beginRow>', '<beginRow>1</beginRow>').replace('<endRow>1</endRow>', '<endRow>0</endRow>')],
      ['отсутствует индекс', BASE_XML.replace('<beginRow>0</beginRow>', '')],
    ];
    for (const [expected, xml] of cases) {
      const errors = errorsOf(xml);
      assert.ok(errors.some((message) => message.includes(expected)), `${expected}: ${errors.join(' | ')}`);
    }
    const namedWithoutIndicesWithMissingName = errorsOf(
      BASE_XML.replace(/<namedItem[\s\S]*?<\/namedItem>/, '<namedItem xsi:type="NamedItemCells"><area><type>Rows</type></area></namedItem>')
    );
    assert.ok(namedWithoutIndicesWithMissingName.some((message) => message.includes('отсутствует индекс')));
    const nonCellsArea = validateMxlXmlStructure(
      BASE_XML.replace('</document>', '<namedItem xsi:type="NamedItemDrawing"><name>Рисунок</name></namedItem></document>')
    );
    assert.deepStrictEqual(nonCellsArea.filter((issue) => issue.severity === 'error'), []);
    const areaWithoutType = validateMxlXmlStructure(BASE_XML.replace('<type>Rows</type>', ''));
    assert.deepStrictEqual(areaWithoutType.filter((issue) => issue.severity === 'error'), []);
    const emptyAreaType = errorsOf(BASE_XML.replace('<type>Rows</type>', '<type/>'));
    assert.ok(emptyAreaType.some((message) => message.includes('тип области')));
    const nullName = errorsOf(BASE_XML.replace('<name>Шапка</name>', '<name xsi:nil="true"/>'));
    assert.ok(nullName.some((message) => message.includes('пустое имя')));
    const emptyName = errorsOf(BASE_XML.replace('<name>Шапка</name>', '<name/>'));
    assert.ok(emptyName.some((message) => message.includes('пустое имя')));
    const missingAreaWithoutName = errorsOf(
      BASE_XML.replace(/<namedItem[\s\S]*?<\/namedItem>/, '<namedItem xsi:type="NamedItemCells"><area><type>Rows</type></area></namedItem>')
    );
    assert.ok(missingAreaWithoutName.some((message) => message.includes('Область "?": отсутствует индекс')));
    const noColumnsArea = validateMxlXmlStructure(
      '<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><namedItem xsi:type="NamedItemCells"><name>БезКолонок</name><area><type>Rows</type><beginRow>-1</beginRow><endRow>-1</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem></document>'
    );
    assert.deepStrictEqual(noColumnsArea.filter((issue) => issue.severity === 'error'), []);
    const longFormula = errorsOf(BASE_XML.replace('СУММ(A1:A2)', `NaN ${'x'.repeat(100)}`));
    assert.ok(longFormula.some((message) => message.includes('…')));
  });

  test('обрабатывает незакрытый числовой тег и несколько значений одного тега', () => {
    const unclosed = errorsOf('<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><formula>NaN');
    assert.ok(unclosed.some((message) => message.includes('NaN')));
    const multipleHeight = errorsOf(BASE_XML.replace('<height>2</height>', '<height>2</height><height>NaN</height>'));
    assert.ok(multipleHeight.some((message) => message.includes('NaN')));
  });

  test('корневой height и палитра format не подменяются вложенными тегами', () => {
    const withNestedHeight = BASE_XML
      .replace('<height>2</height>', '<height>100</height>')
      .replace('<format><width>10</width></format>', '<format><width>10</width></format>\n  <format><height>15</height></format>');
    assert.deepStrictEqual(errorsOf(withNestedHeight), []);

    const withNestedPaletteFormat = BASE_XML.replace(
      '<format><leftBorder>0</leftBorder></format>',
      '<format><format><v8:item><v8:lang>ru</v8:lang><v8:content>#</v8:content></v8:item></format></format>'
    );
    const formatOut = errorsOf(withNestedPaletteFormat.replace('<f>1</f>', '<f>4</f>'));
    assert.ok(formatOut.some((message) => message.includes('больше палитры 3')), formatOut.join(' | '));
  });

  test('проверяет отрицательные ссылки, счётчики, columnsItem и merge', () => {
    assert.ok(errorsOf(BASE_XML.replace('<font>0</font>', '<font>-1</font>')).some((message) => message.includes('не может быть отрицательной')));
    assert.ok(errorsOf(BASE_XML.replace('<leftBorder>0</leftBorder>', '<leftBorder>-1</leftBorder>')).some((message) => message.includes('линию -1')));
    assert.ok(errorsOf(BASE_XML.replace('<vgRows>2</vgRows>', '<vgRows>-1</vgRows>')).some((message) => message.includes('vgRows=-1')));
    assert.ok(errorsOf(BASE_XML.replace('<defaultFormatIndex>1</defaultFormatIndex>', '<defaultFormatIndex>-1</defaultFormatIndex>')).some((message) => message.includes('defaultFormatIndex -1')));
    assert.ok(errorsOf(BASE_XML.replace('<height>2</height>', '<height>-5</height>')).some((message) => message.includes('height=-5')));

    const rowFormatXml = BASE_XML.replace('<row>', '<row><formatIndex>1</formatIndex>');
    assert.deepStrictEqual(errorsOf(rowFormatXml), []);
    assert.ok(errorsOf(rowFormatXml.replace('<formatIndex>1</formatIndex>', '<formatIndex>99</formatIndex>')).some((message) => message.includes('Строка 0: формат 99')));
    assert.ok(errorsOf(rowFormatXml.replace('<formatIndex>1</formatIndex>', '<formatIndex>-1</formatIndex>')).some((message) => message.includes('Строка 0: индекс формата')));
    assert.ok(errorsOf(rowFormatXml.replace('<formatIndex>1</formatIndex>', '<formatIndex xsi:nil="true"/>')).some((message) => message.includes('null')));

    const insertInColumns = (block: string) => BASE_XML.replace(
      '<columns><size>2</size></columns>',
      `<columns><size>2</size>${block}</columns>`
    );
    const insertBeforeHeight = (block: string) => BASE_XML.replace('<height>2</height>', `${block}<height>2</height>`);
    assert.deepStrictEqual(errorsOf(insertInColumns('<columnsItem><index>0</index><column><formatIndex>1</formatIndex></column></columnsItem>')), []);
    assert.deepStrictEqual(errorsOf(insertInColumns('<columnsItem><column><formatIndex>1</formatIndex></column></columnsItem>')), []);
    assert.deepStrictEqual(errorsOf(insertInColumns('<columnsItem><index>0</index></columnsItem>')), []);
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>NaN</index><column><formatIndex xsi:nil="true"/></column></columnsItem>')).some((message) => message.includes('NaN')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>NaN</index></columnsItem>')).some((message) => message.includes('NaN')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index xsi:nil="true"/></columnsItem>')).some((message) => message.includes('null')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>-1</index></columnsItem>')).some((message) => message.includes('columnsItem: индекс колонки')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>5</index></columnsItem>')).some((message) => message.includes('вне диапазона 2')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>0</index><column><formatIndex>-1</formatIndex></column></columnsItem>')).some((message) => message.includes('columnsItem: индекс формата')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>0</index><column><formatIndex>99</formatIndex></column></columnsItem>')).some((message) => message.includes('columnsItem: формат 99')));
    assert.ok(errorsOf(insertInColumns('<columnsItem><index>0</index><column><formatIndex xsi:nil="true"/></column></columnsItem>')).some((message) => message.includes('null')));

    assert.deepStrictEqual(errorsOf(insertBeforeHeight('<merge><r>0</r><c>0</c><w>1</w><h>1</h></merge>')), []);
    assert.deepStrictEqual(errorsOf(insertBeforeHeight('<merge><r>0</r><c>0</c><w>1</w></merge>')), []);
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>NaN</r><c>0</c><w>1</w></merge>')).some((message) => message.includes('NaN')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><c>0</c><w>1</w></merge>')).some((message) => message.includes('отсутствует индекс <r>')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>-1</r><c>0</c><w>1</w></merge>')).some((message) => message.includes('merge: индекс <r>')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>0</r><c>-1</c><w>1</w></merge>')).some((message) => message.includes('merge: индекс <c>')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>0</r><c>0</c><w>-1</w></merge>')).some((message) => message.includes('merge: индекс <w>')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>0</r><c>0</c><w>1</w><h>-1</h></merge>')).some((message) => message.includes('высота h')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>9</r><c>0</c><w>1</w></merge>')).some((message) => message.includes('вне диапазона height')));
    assert.ok(errorsOf(insertBeforeHeight('<merge><r>0</r><c>9</c><w>1</w></merge>')).some((message) => message.includes('вне диапазона columns')));
    const mergeWithoutColumns = validateMxlXmlStructure(
      '<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet"><rowsItem><index>0</index><row><c><c><f>1</f></c></c></row></rowsItem><format><width>10</width></format><merge><r>0</r><c>0</c><w>0</w></merge></document>'
    );
    assert.deepStrictEqual(mergeWithoutColumns.filter((issue) => issue.severity === 'error'), []);
  });

  test('ловит отрицательные индексы именованных областей, кроме -1', () => {
    assert.ok(errorsOf(BASE_XML.replace('<beginRow>0</beginRow>', '<beginRow>-2</beginRow>')).some((message) => message.includes('beginRow не может быть отрицательным')));
    assert.ok(errorsOf(BASE_XML.replace('<endRow>1</endRow>', '<endRow>-2</endRow>')).some((message) => message.includes('endRow не может быть отрицательным')));
  });

  test('все табличные макеты example/ проходят validate_mxl без ошибок', function () {
    this.timeout(60000);
    const service = new MxlTemplateService();
    const roots = [
      path.resolve(__dirname, '../../../example/2.20/src/cf'),
      path.resolve(__dirname, '../../../example/2.20/src/cfe/EVOLC'),
      path.resolve(__dirname, '../../../example/crs/config'),
    ];
    const templates: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name === 'Template.xml') {
          const head = fs.readFileSync(full, 'utf-8').slice(0, 500);
          if (head.includes('<document ') && head.includes('http://v8.1c.ru/8.2/data/spreadsheet')) {
            templates.push(full);
          }
        }
      }
    };
    for (const root of roots) {
      if (fs.existsSync(root)) {
        walk(root);
      }
    }
    // В базовом корпусе 2.20 (cf/cfe) и example/crs/config — два таких макета; порог
    // страхует от тихого обнуления обхода.
    assert.ok(templates.length >= 2, `найдено табличных макетов: ${String(templates.length)}`);
    for (const templatePath of templates) {
      const result = service.validate({ templatePath, detailed: true });
      assert.strictEqual(result.errors, 0, `${templatePath}\n${result.lines.join('\n')}`);
      assert.ok(result.checks > 0, templatePath);
    }
  });

  test('сгенерированный MetadataXmlCreator пустой шаблон проходит validate_mxl', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-generated-mxl-'));
    try {
      const configRoot = path.join(root, 'cf');
      new ConfigurationScaffoldService().createConfiguration({ name: 'Тест', outputDir: configRoot });
      const creator = new MetadataXmlCreator();
      const created = creator.addRootObject({
        configRoot,
        kind: 'CommonTemplate',
        name: 'ПустойМакет',
        templateType: 'SpreadsheetDocument',
      });
      assert.strictEqual(created.success, true, created.errors.join('\n'));
      const templatePath = path.join(configRoot, 'CommonTemplates', 'ПустойМакет', 'Ext', 'Template.xml');
      assert.ok(fs.existsSync(templatePath), templatePath);
      const result = new MxlTemplateService().validate({ templatePath });
      assert.strictEqual(result.errors, 0, result.lines.join('\n'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('сгенерированный из позиционных ячеек макет структурно валиден, а выход за колонки и NaN ловятся', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-mxl-positional-validate-'));
    try {
      const service = new MxlTemplateService();
      const templatePath = path.join(root, 'Печать', 'Ext', 'Template.xml');
      service.compile({
        outputPath: templatePath,
        definition: {
          columns: 2,
          areas: [
            { name: 'Заголовок', rows: [{ cells: ['Товар', 'Артикул'] }] },
            { name: 'Строка', rows: [{ cells: ['{Товар}', '{Артикул}'] }] },
          ],
        },
      });
      const xml = fs.readFileSync(templatePath, 'utf-8');
      assert.deepStrictEqual(errorsOf(xml), []);
      assert.strictEqual(service.validate({ templatePath, detailed: true }).errors, 0);

      const nanErrors = errorsOf(xml.replace('<i>1</i>', '<i>NaN</i>'));
      assert.ok(nanErrors.some((message) => message.includes('NaN')), nanErrors.join(' | '));

      const overflowingPath = path.join(root, 'Широкий', 'Ext', 'Template.xml');
      service.compile({
        outputPath: overflowingPath,
        definition: {
          columns: 1,
          areas: [{ name: 'Строка', rows: [{ cells: ['Один', 'Два'] }] }],
        },
      });
      const overflow = service.validate({ templatePath: overflowingPath });
      assert.ok(overflow.errors > 0, overflow.lines.join('\n'));
      assert.ok(overflow.lines.join('\n').includes('вне диапазона'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('сервис MxlTemplateService: эталон example/ и подмена NaN', () => {
    const service = new MxlTemplateService();
    const examplePath = path.resolve(__dirname, '../../../example/2.20/src/cf/Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml');
    const reference = service.validate({ templatePath: examplePath, detailed: true });
    assert.strictEqual(reference.errors, 0, reference.lines.join('\n'));
    assert.ok(reference.checks > 0);

    const generatedPath = path.resolve(__dirname, '../../../example/crs/config/Catalogs/Контрагенты/Templates/Реквизиты/Ext/Template.xml');
    const generated = service.validate({ templatePath: generatedPath });
    assert.strictEqual(generated.errors, 0, generated.lines.join('\n'));
  });
});

function errorsOf(xml: string): string[] {
  return validateMxlXmlStructure(xml)
    .filter((issue) => issue.severity === 'error')
    .map((issue) => issue.message);
}
