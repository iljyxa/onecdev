import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyMxlEdit,
  prepareEditorDefinition,
} from '../../domain/mxl/MxlEditOperations';
import { findMxlCell, sheetRowsOf } from '../../domain/mxl/MxlModelQueries';
import type { MxlDefinition } from '../../domain/mxl/MxlModel';
import { MxlTemplateService, resolveTemplateContentPath } from '../../infra/xml/MxlTemplateService';
import {
  parseMxlDocument,
} from '../../infra/xml/mxl/MxlXmlParser';
import {
  deepEqual,
  renderMxlXml,
} from '../../infra/xml/mxl/MxlXmlRenderer';
import { mxlDefinitionSchema, assertValidDsl } from '../../infra/mcp/DslSchemas';

const ROOT = path.resolve(__dirname, '../../../');
const FIXTURES = path.join(ROOT, 'src/test/fixtures/mxl');
const EXAMPLE_220 = path.join(
  ROOT,
  'example/2.20/src/cf/Catalogs/Контрагенты/Templates/ЗагрузкаИзФайла/Ext/Template.xml'
);

function withTempDir(prefix: string, run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function templatePath(dir: string, name = 'Макет'): string {
  return path.join(dir, name, 'Ext', 'Template.xml');
}

function writeTemplate(dir: string, xml: string, name = 'Макет'): string {
  const target = templatePath(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, xml, 'utf8');
  return target;
}

function descriptorPath(dir: string, name = 'Макет', type = 'SpreadsheetDocument'): string {
  const target = path.join(dir, `${name}.xml`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `<?xml version="1.0" encoding="UTF-8"?><MetaDataObject><Template><TemplateType>${type}</TemplateType></Template></MetaDataObject>`,
    'utf8'
  );
  return target;
}

suite('MXL: разбор, сборка и сохранение Template.xml', () => {
  test('parseMxlDocument разбирает rich-фикстуры 2.20 и 2.21 с BOM/EOL', () => {
    const raw220 = fs.readFileSync(path.join(FIXTURES, 'rich-2.20.xml'), 'utf8');
    assert.strictEqual(raw220.charCodeAt(0), 0xfeff);
    assert.ok(raw220.includes('\r\n'));
    const parsed220 = parseMxlDocument(raw220);
    assert.strictEqual(parsed220.source.lineEnding, '\r\n');
    assert.strictEqual(parsed220.source.rootSelfClosing, false);
    assert.strictEqual(parsed220.model.columns, 4);
    assert.strictEqual(parsed220.model.defaultWidth, 72);
    assert.deepStrictEqual(parsed220.model.columnWidths, { '2': 120 });
    assert.deepStrictEqual(parsed220.model.fonts, {
      default: { face: 'Arial', size: 8 },
      font1: { face: 'Arial', size: 10, bold: true },
      font2: { face: 'Courier New', size: 9, italic: true, underline: true, strikeout: true },
    });
    assert.deepStrictEqual(parsed220.model.styles, {
      style3: {
        font: 'font1',
        border: 'all',
        borderWidth: 'thick',
        align: 'center',
        valign: 'center',
        wrap: true,
        color: '#112233',
        backColor: '#ffeeaa',
      },
      style4: { font: 'default', border: 'all', borderWidth: 'thin' },
      style6: {
        font: 'font2',
        border: 'right',
        borderWidth: 'thick',
        align: 'right',
        valign: 'bottom',
      },
      style7: { font: 'default' },
      style8: { font: 'default' },
    });
    assert.strictEqual(parsed220.model.areas.length, 3);
    assert.deepStrictEqual(parsed220.model.areas.map((area) => [
      area.name, area.type, area.beginRow, area.endRow, area.beginColumn, area.endColumn,
    ]), [
      ['Шапка', 'Rows', 0, 0, -1, -1],
      ['Данные', 'Rectangle', 1, 2, 0, 1],
      ['Колонки', 'Columns', -1, -1, 0, 1],
    ]);
    const rows = sheetRowsOf(parsed220.model);
    assert.strictEqual(rows.length, 3);
    assert.strictEqual(rows[0].height, 30);
    assert.deepStrictEqual(rows[0].cells, [
      { col: 1, style: 'style7', template: 'Заголовок [Номер]' },
      { col: 2, style: 'style4', param: 'Номенклатура', detail: 'Строка.Номенклатура' },
      { col: 3, style: 'style6', text: 'Итог', span: 2 },
    ]);
    assert.deepStrictEqual(rows[1].cells, [
      { col: 1, style: 'style3', text: 'Объединено', span: 2, rowspan: 2 },
    ]);
    assert.strictEqual(rows[2].height, 30);
    assert.deepStrictEqual(rows[2].cells, [
      { col: 2, style: 'style8', param: 'Количество' },
    ]);
    assert.strictEqual(parsed220.source.merges.length, 2);
    assert.strictEqual(parsed220.source.namedItems.filter((item) => !item.cells).length, 1);
    assert.strictEqual(parsed220.source.namedItems[3].cells, false);
    assert.ok(parsed220.source.namedItems[3].raw.includes('Рисунок'));
    assert.ok(parsed220.source.entries.some((entry) => entry.tag === 'drawing'));
    assert.ok(parsed220.source.entries.some((entry) => entry.tag === 'ext'));
    assert.deepStrictEqual(parsed220.source.lines.map((line) => line.thickness), ['thick', 'thin']);

    const raw221 = fs.readFileSync(path.join(FIXTURES, 'rich-2.21.xml'), 'utf8');
    assert.strictEqual(raw221.charCodeAt(0), 0xfeff);
    assert.ok(!raw221.includes('\r\n'));
    const parsed221 = parseMxlDocument(raw221);
    assert.strictEqual(parsed221.source.lineEnding, '\n');
    assert.strictEqual(parsed221.model.columns, 3);
    assert.strictEqual(parsed221.model.defaultWidth, 60);
    assert.strictEqual(parsed221.model.columnWidths, undefined);
    assert.deepStrictEqual(parsed221.model.fonts, {
      default: { face: 'Arial', size: 10 },
      font1: { face: 'Times New Roman', size: 11, italic: true },
    });
    assert.deepStrictEqual(parsed221.model.styles, {
      style2: { font: 'default', align: 'left', valign: 'top' },
      style3: { font: 'default', border: 'all', borderWidth: 'thin', align: 'center' },
      style4: {
        font: 'font1',
        border: 'bottom',
        borderWidth: 'thick',
        align: 'right',
        valign: 'bottom',
        wrap: true,
        color: '#0000ff',
        backColor: '#f0f0f0',
      },
    });
    const rows221 = sheetRowsOf(parsed221.model);
    assert.strictEqual(rows221.length, 2);
    assert.strictEqual(rows221[0].height, 24);
    assert.deepStrictEqual(rows221[0].cells, [
      { col: 1, style: 'style2', text: 'Дата' },
      { col: 2, style: 'style3', param: 'Период' },
      { col: 3, style: 'style4', template: '[Дата]' },
    ]);
    assert.deepStrictEqual(rows221[1].cells, [
      { col: 1, style: 'style2', text: 'Строка отчёта', span: 2 },
    ]);
    assert.deepStrictEqual(parsed221.model.areas.map((area) => [
      area.name, area.type, area.beginRow, area.endRow, area.beginColumn, area.endColumn,
    ]), [
      ['СтрокаОтчёта', 'Rows', 0, -1, -1, -1],
      ['Прямоугольник', 'Rectangle', 0, 1, 0, 2],
      ['Колонки', 'Columns', -1, -1, 1, 2],
    ]);
  });

  test('decompile возвращает legacy-строки областей, а compile без изменений сохраняет байты', () => {
    const service = new MxlTemplateService();
    for (const name of ['rich-2.20.xml', 'rich-2.21.xml']) {
      withTempDir(`onecdev-mxl-roundtrip-${name}-`, (dir) => {
        const source = fs.readFileSync(path.join(FIXTURES, name), 'utf8');
        const target = writeTemplate(dir, source);
        const dsl = service.decompile({ templatePath: target });
        assert.strictEqual(dsl.columns, name.includes('2.20') ? 4 : 3);
        assert.ok(dsl.areas.every((area) => area.rows.length >= 0));
        if (name.includes('2.20')) {
          const sh = dsl.areas.find((area) => area.name === 'Шапка');
          assert.ok(sh);
          assert.deepStrictEqual(sh.rows[0].cells?.map((cell) => (cell as { col?: number }).col), [1, 2, 3]);
          const data = dsl.areas.find((area) => area.name === 'Данные');
          assert.ok(data);
          assert.strictEqual(data.rows.length, 2);
          assert.deepStrictEqual(data.rows[0].cells?.map((cell) => (cell as { col?: number; span?: number }).col), [1]);
          assert.deepStrictEqual(data.rows[1].cells?.map((cell) => (cell as { col?: number }).col), [2]);
          const columns = dsl.areas.find((area) => area.name === 'Колонки');
          assert.ok(columns);
          assert.deepStrictEqual(columns.rows[0].cells?.map((cell) => (cell as { col?: number }).col), [1, 2]);
        } else {
          const rect = dsl.areas.find((area) => area.name === 'Прямоугольник');
          assert.ok(rect);
          assert.strictEqual(rect.rows.length, 2);
          const cols = dsl.areas.find((area) => area.name === 'Колонки');
          assert.ok(cols);
          assert.ok(cols.rows.length > 0);
        }

        const model = prepareEditorDefinition(dsl);
        service.compile({ outputPath: target, definition: model });
        assert.strictEqual(fs.readFileSync(target, 'utf8'), source);
        service.compile({ outputPath: target, definition: dsl });
        assert.strictEqual(fs.readFileSync(target, 'utf8'), source);
      });
    }
  });

  test('реальный макет example/2.20: decompile, правка, сохранение и validate_mxl', () => {
    const service = new MxlTemplateService();
    assert.ok(fs.existsSync(EXAMPLE_220));
    const original = fs.readFileSync(EXAMPLE_220, 'utf8');
    const model = prepareEditorDefinition(service.decompile({ templatePath: EXAMPLE_220 }));
    assert.strictEqual(model.columns, 5);
    assert.strictEqual(sheetRowsOf(model).length, 2);
    assert.strictEqual(sheetRowsOf(model)[0].cells[0].text, 'Код');
    assert.deepStrictEqual(model.fonts?.default, { face: 'Arial', size: 8, bold: true });

    withTempDir('onecdev-mxl-example-', (dir) => {
      fs.mkdirSync(path.dirname(templatePath(dir)), { recursive: true });
      const target = writeTemplate(dir, original);
      service.compile({ outputPath: target, definition: model });
      assert.strictEqual(fs.readFileSync(target, 'utf8'), original);

      let edited = applyMxlEdit(model, { kind: 'setCellText', row: 0, col: 1, value: 'Код контрагента' });
      edited = applyMxlEdit(edited, { kind: 'setCellText', row: 1, col: 1, value: 'Значение [Код]' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#0055aa' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: true });
      edited = applyMxlEdit(edited, { kind: 'setColumnWidth', col: 2, width: 150 });
      edited = applyMxlEdit(edited, { kind: 'setRowHeight', row: 0, height: 36 });
      edited = applyMxlEdit(edited, { kind: 'addRow', afterRow: 0 });
      edited = applyMxlEdit(edited, { kind: 'addArea', name: 'Дополнительно', areaType: 'Rows', beginRow: 0, endRow: 1 });
      service.compile({ outputPath: target, definition: edited });
      const saved = fs.readFileSync(target, 'utf8');
      assert.strictEqual(saved.charCodeAt(0), 0xfeff);
      assert.ok(saved.includes('\r\n'));
      assert.ok(saved.includes('Код контрагента'));
      assert.ok(saved.includes('Дополнительно'));
      const validation = service.validate({ templatePath: target, detailed: true });
      assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
      const restored = prepareEditorDefinition(service.decompile({ templatePath: target }));
      assert.strictEqual(findMxlCell(restored, 0, 1)?.text, 'Код контрагента');
      assert.strictEqual(findMxlCell(restored, 0, 1)?.style !== undefined, true);
      assert.strictEqual(sheetRowsOf(restored).length, 3);
      assert.strictEqual(sheetRowsOf(restored)[0].height, 36);
      assert.deepStrictEqual(restored.columnWidths, { '2': 150 });
      assert.ok(restored.areas.some((area) => area.name === 'Дополнительно'));
    });
  });

  test('правка сохраняет BOM/EOL, чужие узлы, drawing и неотредактированные строки', () => {
    const service = new MxlTemplateService();
    for (const name of ['rich-2.20.xml', 'rich-2.21.xml']) {
      withTempDir(`onecdev-mxl-preserve-${name}-`, (dir) => {
        const source = fs.readFileSync(path.join(FIXTURES, name), 'utf8');
        const target = writeTemplate(dir, source);
        const model = prepareEditorDefinition(service.decompile({ templatePath: target }));
        const edited = applyMxlEdit(model, { kind: 'setCellText', row: 0, col: 1, value: 'Изменённый заголовок' });
        service.compile({ outputPath: target, definition: edited });
        const saved = fs.readFileSync(target, 'utf8');
        assert.strictEqual(saved.charCodeAt(0), 0xfeff);
        assert.strictEqual(saved.includes('\r\n'), name.includes('2.20'));
        assert.ok(saved.includes('<ext xmlns="urn:onecdev:test">'));
        assert.ok(saved.includes('<drawing>'));
        if (name.includes('2.20')) {
          assert.ok(saved.includes('<picture>'));
          assert.ok(saved.includes('<namedItem xsi:type="NamedItemDrawing">'));
          assert.ok(saved.includes('Объединено'));
          assert.ok(saved.includes('Количество'));
        }
        assert.ok(!saved.includes('NaN'));
        assert.strictEqual(service.validate({ templatePath: target }).errors, 0);
      });
    }
  });

  test('форматирование, объединения и области сохраняются и проходят валидацию', () => {
    const service = new MxlTemplateService();
    withTempDir('onecdev-mxl-format-', (dir) => {
      const target = templatePath(dir);
      const definition: MxlDefinition = {
        columns: 4,
        page: 'A4-landscape',
        defaultWidth: 12,
        columnWidths: { '1': '3x', '2-3': 40 },
        fonts: {
          default: { face: 'Arial', size: 10 },
          header: { face: 'Arial', size: 12, bold: true, italic: true, underline: true, strikeout: true },
          fallback: {},
        },
        styles: {
          header: {
            font: 'header',
            align: 'center',
            valign: 'bottom',
            border: 'all',
            borderWidth: 'thick',
            wrap: true,
            color: '#112233',
            backColor: '#445566',
            format: 'ЧДЦ=2',
          },
          cell: { border: 'left,right', valign: 'top', align: 'left' },
          right: { border: 'top,bottom', align: 'right', valign: 'center', borderWidth: 'thin' },
          noBorder: { border: 'none' },
          unknownFont: { font: 'missing' },
        },
        areas: [
          {
            name: 'Шапка',
            rows: [{ height: 32, cells: [{ col: 1, span: 4, rowspan: 2, style: 'header', text: 'Заголовок [Параметр]' }] }],
          },
          {
            name: 'Строка',
            rows: [{ cells: [{ col: 1, style: 'cell', param: 'Поле', detail: 'Деталь' }, { col: 2, style: 'right', template: 'Шаблон' }, { col: 3, style: 'noBorder' }, { col: 4, style: 'unknownFont', text: 'Текст' }] }],
          },
        ],
      };
      service.compile({ outputPath: target, definition });
      const xml = fs.readFileSync(target, 'utf8');
      assert.strictEqual(xml.charCodeAt(0), 0xfeff);
      assert.ok(xml.includes('\r\n'));
      assert.ok(xml.includes('<verticalAlignment>Bottom</verticalAlignment>'));
      assert.ok(xml.includes('<horizontalAlignment>Right</horizontalAlignment>'));
      assert.ok(xml.includes('<textPlacement>Wrap</textPlacement>'));
      assert.ok(xml.includes('<backColor>#445566</backColor>'));
      assert.ok(xml.includes('<width>36</width>'));
      assert.strictEqual(service.validate({ templatePath: target, detailed: true }).errors, 0);

      const model = prepareEditorDefinition(service.decompile({ templatePath: target }));
      assert.strictEqual(sheetRowsOf(model).length, 2);
      let edited = applyMxlEdit(model, { kind: 'unmerge', row: 0, col: 1 });
      assert.strictEqual(findMxlCell(edited, 0, 1)?.span, undefined);
      edited = applyMxlEdit(edited, { kind: 'merge', row: 0, col: 1, rowSpan: 1, colSpan: 2 });
      edited = applyMxlEdit(edited, { kind: 'setRowHeight', row: 1, height: 28 });
      edited = applyMxlEdit(edited, { kind: 'setColumnWidth', col: 4, width: 55 });
      edited = applyMxlEdit(edited, { kind: 'addArea', name: 'Колонки', areaType: 'Columns', beginColumn: 1, endColumn: 2 });
      edited = applyMxlEdit(edited, { kind: 'updateArea', index: 0, endRow: 1 });
      edited = applyMxlEdit(edited, { kind: 'removeArea', index: 1 });
      edited = applyMxlEdit(edited, { kind: 'addRow', afterRow: 1 });
      edited = applyMxlEdit(edited, { kind: 'removeRow', row: 0 });
      service.compile({ outputPath: target, definition: edited });
      const validation = service.validate({ templatePath: target, detailed: true });
      assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
      const restored = prepareEditorDefinition(service.decompile({ templatePath: target }));
      assert.strictEqual(sheetRowsOf(restored).length, 2);
      assert.ok(restored.areas.some((area) => area.name === 'Колонки'));
    });
  });

  test('compile поверх повреждённого файла создаёт новый документ, сохраняя BOM/EOL исходника', () => {
    const service = new MxlTemplateService();
    withTempDir('onecdev-mxl-corrupt-', (dir) => {
      const target = templatePath(dir);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '\uFEFF<document><broken>\r\n', 'utf8');
      service.compile({
        outputPath: target,
        definition: {
          columns: 2,
          areas: [{ name: 'Строка', rows: [{ cells: ['A', 'B'] }] }],
        },
      });
      const saved = fs.readFileSync(target, 'utf8');
      assert.strictEqual(saved.charCodeAt(0), 0xfeff);
      assert.ok(saved.includes('\r\n'));
      assert.strictEqual(service.validate({ templatePath: target }).errors, 0);
    });
  });

  test('DSL-схема принимает полный лист и пустые области при sheet, но требует области без sheet', () => {
    assert.doesNotThrow(() => assertValidDsl(mxlDefinitionSchema, {
      columns: 2,
      areas: [],
      sheet: {
        rows: [
          { index: 0, height: 20, rowStyle: 'base', cells: [{ col: 1, text: 'A', span: 2, rowspan: 1, style: 's' }] },
          { index: 1, cells: [] },
        ],
      },
      styles: {
        s: { align: 'center', valign: 'bottom', color: '#111111', backColor: '#222222', borderWidth: 'thick' },
      },
    }, 'mxl'));
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, { columns: 2, areas: [] }, 'mxl'),
      /список не может быть пустым/
    );
    assert.throws(
      () => assertValidDsl(mxlDefinitionSchema, {
        columns: 1,
        areas: [],
        sheet: { rows: [{ index: 0, cells: [{ col: 1, style: 's' }] }] },
        styles: { s: { valign: 'middle' } },
      }, 'mxl'),
      /valign/
    );
  });
});

suite('MxlTemplateService: resolveTemplateContentPath и граничные ветки', () => {
  test('resolveTemplateContentPath поддерживает дескриптор, каталог, файл и ошибки', () => {
    withTempDir('onecdev-mxl-resolve-', (dir) => {
      const template = templatePath(dir, 'Макет');
      writeTemplate(dir, '<document/>', 'Макет');
      const descriptor = descriptorPath(dir, 'Макет');
      assert.strictEqual(resolveTemplateContentPath(descriptor), template);
      assert.strictEqual(resolveTemplateContentPath(path.join(dir, 'Макет')), template);
      assert.strictEqual(resolveTemplateContentPath(template), template);

      const extTarget = path.join(dir, 'Общий', 'Ext', 'Template.xml');
      fs.mkdirSync(path.dirname(extTarget), { recursive: true });
      fs.writeFileSync(extTarget, '<document/>', 'utf8');
      assert.strictEqual(resolveTemplateContentPath(path.join(dir, 'Общий', 'Template.xml')), extTarget);

      assert.throws(
        () => resolveTemplateContentPath(path.join(dir, 'НетТакого.xml')),
        /Template\.xml не найден/
      );
      assert.throws(
        () => resolveTemplateContentPath(path.join(dir, 'Нет', 'Template.xml')),
        /Template\.xml не найден/
      );
      assert.throws(
        () => resolveTemplateContentPath(path.join(dir, 'Нет')),
        /Template\.xml не найден/
      );
    });
  });

  test('decompile заполняет пустые строки и высоты областей legacy-формой', () => {
    const service = new MxlTemplateService();
    withTempDir('onecdev-mxl-legacy-empty-', (dir) => {
      const target = templatePath(dir);
      service.compile({
        outputPath: target,
        definition: {
          columns: 2,
          areas: [{
            name: 'Прямоугольник',
            type: 'Rectangle',
            beginRow: 0,
            endRow: 1,
            beginColumn: 0,
            endColumn: 0,
            rows: [],
          }],
          sheet: {
            rows: [
              { index: 0, height: 22, cells: [{ col: 1, text: 'A' }] },
              { index: 1, cells: [{ col: 2, text: 'B' }] },
            ],
          },
        },
      });
      const dsl = service.decompile({ templatePath: target });
      assert.strictEqual(dsl.areas.length, 1);
      assert.deepStrictEqual(dsl.areas[0].rows, [
        { height: 22, cells: [{ col: 1, style: 'style3', text: 'A' }] },
        { empty: 1 },
      ]);

      const unstyledTarget = templatePath(dir, 'БезСтиля');
      writeTemplate(dir, `<document>
\t<columns><size>1</size></columns>
\t<rowsItem><index>0</index><row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>A</v8:content></v8:item></tl></c></c></row></rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<namedItem xsi:type="NamedItemCells"><name>Строка</name><area><type>Rows</type><beginRow>0</beginRow><endRow>0</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem>
\t<format><width>10</width></format>
</document>`, 'БезСтиля');
      const unstyled = service.decompile({ templatePath: unstyledTarget });
      assert.deepStrictEqual(unstyled.areas[0].rows, [{ cells: [{ col: 1, text: 'A' }] }]);
    });
  });

  test('compile/decompile работают с каталогом макета и пустым листом', () => {
    const service = new MxlTemplateService();
    withTempDir('onecdev-mxl-dir-', (dir) => {
      const target = templatePath(dir, 'Пустой');
      service.compile({
        outputPath: target,
        definition: { columns: 1, areas: [], sheet: { rows: [] } },
      });
      assert.strictEqual(service.validate({ templatePath: target }).errors, 0);
      const dsl = service.decompile({ templatePath: path.dirname(path.dirname(target)) });
      assert.strictEqual(dsl.columns, 1);
      assert.deepStrictEqual(sheetRowsOf(dsl), []);
      assert.deepStrictEqual(dsl.areas, []);
    });
  });
});

suite('MxlXmlParser и MxlXmlRenderer: ветки разбора и правки', () => {
  test('parseMxlDocument обрабатывает граничные и битые узлы', () => {
    assert.throws(() => parseMxlDocument('<root/>'), /не найден корневой элемент/);
    const selfClosing = parseMxlDocument('<document/>');
    assert.strictEqual(selfClosing.source.rootSelfClosing, true);
    assert.strictEqual(selfClosing.model.columns, 0);
    assert.deepStrictEqual(selfClosing.model.areas, []);
    assert.deepStrictEqual(sheetRowsOf(selfClosing.model), []);

    const edge = `<?xml version="1.0" encoding="UTF-8"?>
<document xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
\t<columns>
\t\t<size>2</size>
\t\t<columnsItem><index>0</index><column><formatIndex>1</formatIndex></column></columnsItem>
\t\t<columnsItem><index>x</index><column><formatIndex>1</formatIndex></column></columnsItem>
\t\t<columnsItem><index>1</index></columnsItem>
\t\t<columnsItem><index>1</index><column><formatIndex>99</formatIndex></column></columnsItem>
\t\t<columnsItem><index>1</index><column><formatIndex>3</formatIndex></column></columnsItem>
\t\t<columnsItem><index>0</index><column></column></columnsItem>
\t</columns>
\t<rowsItem><row><c><c><f>0</f></c></c></row></rowsItem>
\t<rowsItem><index>-1</index></rowsItem>
\t<rowsItem><index>1</index></rowsItem>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row>
\t\t\t<formatIndex>bad</formatIndex>
\t\t\t<c><i>bad</i><c><f>bad</f></c></c>
\t\t\t<c><c><f>1</f><parameter>P</parameter><detailParameter>D</detailParameter><tl><v8:item><v8:content>Текст [X]</v8:content></v8:item></tl></c></c>
\t\t\t<c><i>2</i></c>
\t\t\t<c><c><f>2</f><tl><v8:item><v8:content>[Y]</v8:content></v8:item></tl></c></c>
\t\t\t<c><c><f>3</f></c></c>
\t\t</row>
\t</rowsItem>
\t<format><width>10</width></format>
\t<height>3</height>
\t<merge><r>0</r><c>1</c><w>2</w><h>-1</h></merge>
\t<merge><r>5</r><c>0</c><w>0</w></merge>
\t<merge><r>bad</r></merge>
\t<merge><r>0</r><c>0</c><w>bad</w></merge>
\t<merge><r>0</r><c>0</c><w>1</w><h>1</h></merge>
\t<namedItem xsi:type="NamedItemCells"><name>БезОбласти</name></namedItem>
\t<namedItem xsi:type="NamedItemCells"><name>НеизвестныйТип</name><area><type>Unknown</type></area></namedItem>
\t<namedItem xsi:type="NamedItemCells"><area><type>Columns</type></area></namedItem>
\t<namedItem xsi:type="NamedItemCells"><name>Колонки</name><area><type>Columns</type><beginColumn>0</beginColumn></area></namedItem>
\t<namedItem xsi:type="NamedItemOther"><name>Другое</name></namedItem>
\t<line width="bad"/>
\t<line/>
\t<font height="11"/>
\t<font faceName="F" height="bad" bold="true" italic="true" underline="true" strikeout="true"/>
\t<font faceName="NoHeight"/>
\t<format><width/></format>
\t<format><height/></format>
\t<format>
\t\t<font>bad</font>
\t\t<leftBorder>bad</leftBorder>
\t\t<horizontalAlignment>JUSTIFY</horizontalAlignment>
\t\t<verticalAlignment>MIDDLE</verticalAlignment>
\t\t<textPlacement>Clip</textPlacement>
\t\t<format><v8:item><v8:content></v8:content></v8:item></format>
\t\t<textColor></textColor>
\t\t<backColor></backColor>
\t\t<fillType></fillType>
\t</format>
\t<format>
\t\t<font>99</font>
\t\t<rightBorder>0</rightBorder>
\t\t<topBorder>1</topBorder>
\t\t<bottomBorder>2</bottomBorder>
\t\t<format><v8:item><v8:content>ЧДЦ=2</v8:content></v8:item></format>
\t\t<textColor>#111</textColor>
\t\t<backColor>#222</backColor>
\t\t<fillType>Template</fillType>
\t</format>
\t<format>
\t\t<font>0</font>
\t\t<leftBorder>1</leftBorder>
\t\t<fillType>Text</fillType>
\t</format>
</document>`;
    const parsed = parseMxlDocument(edge);
    assert.strictEqual(parsed.model.columns, 2);
    assert.deepStrictEqual(parsed.model.columnWidths, { '1': 10 });
    assert.deepStrictEqual(parsed.model.fonts, {
      default: { size: 11 },
      font1: { face: 'F', size: 10, bold: true, italic: true, underline: true, strikeout: true },
      font2: { face: 'NoHeight' },
    });
    assert.deepStrictEqual(parsed.source.lines.map((line) => line.thickness), ['thin', 'thin']);
    const rows = sheetRowsOf(parsed.model);
    assert.strictEqual(rows.length, 6);
    assert.deepStrictEqual(rows[0].cells.map((cell) => cell.col), [1, 2, 4, 5]);
    assert.deepStrictEqual(rows[0].cells[0], { col: 1, span: 2, rowspan: 2 });
    assert.deepStrictEqual(rows[0].cells[1], {
      col: 2, param: 'P', detail: 'D', text: 'Текст [X]', span: 3,
    });
    assert.deepStrictEqual(rows[0].cells[2], { col: 4, template: '[Y]' });
    assert.deepStrictEqual(rows[0].cells[3], { col: 5 });
    assert.deepStrictEqual(rows[5].cells, [{ col: 1 }]);
    assert.deepStrictEqual(parsed.model.areas.map((area) => [area.name, area.type, area.beginRow, area.endRow, area.beginColumn]), [
      ['БезОбласти', 'Rows', 0, -1, -1],
      ['НеизвестныйТип', 'Rows', 0, -1, -1],
      ['', 'Columns', -1, -1, 0],
      ['Колонки', 'Columns', -1, -1, 0],
    ]);
    assert.deepStrictEqual(parsed.model.styles, {
      style4: { border: 'left', borderWidth: 'thin' },
      style5: {
        border: 'top,right,bottom',
        borderWidth: 'thin',
        format: 'ЧДЦ=2',
        color: '#111',
        backColor: '#222',
      },
      style6: { font: 'default', border: 'left', borderWidth: 'thin' },
    });
  });

  test('deepEqual сравнивает примитивы, массивы и записи по всем веткам', () => {
    assert.strictEqual(deepEqual(1, 1), true);
    assert.strictEqual(deepEqual(1, 2), false);
    assert.strictEqual(deepEqual('a', 'a'), true);
    assert.strictEqual(deepEqual(null, {}), false);
    assert.strictEqual(deepEqual([], {}), false);
    assert.strictEqual(deepEqual([1], [1, 2]), false);
    assert.strictEqual(deepEqual([1, 2], [1, 2]), true);
    assert.strictEqual(deepEqual([1, 2], [1, 3]), false);
    assert.strictEqual(deepEqual({ a: 1 }, { a: 1 }), true);
    assert.strictEqual(deepEqual({ a: 1 }, { b: 1 }), false);
    assert.strictEqual(deepEqual({ a: 1 }, { a: 2 }), false);
    assert.strictEqual(deepEqual({ a: undefined }, {}), true);
    assert.strictEqual(deepEqual({ a: { b: [1] } }, { a: { b: [1] } }), true);
    assert.strictEqual(deepEqual({ a: { b: [1] } }, { a: { b: [2] } }), false);
  });

  test('renderMxlXml: новый документ, пустой лист и fallback для повреждённого исходника', () => {
    const fresh = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [] },
    });
    assert.ok(fresh.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(fresh.includes('<height>0</height>'));
    assert.ok(!fresh.includes('NaN'));

    const fallback = renderMxlXml(
      { columns: 1, areas: [], sheet: { rows: [{ index: 0, cells: [{ col: 1, text: 'A' }] }] } },
      'не xml'
    );
    assert.ok(fallback.includes('A'));
    const selfClosingFallback = renderMxlXml(
      { columns: 1, areas: [], sheet: { rows: [{ index: 0, cells: [{ col: 1, text: 'B' }] }] } },
      '<document/>'
    );
    assert.ok(selfClosingFallback.includes('B'));
    const emptyFallback = renderMxlXml(
      { columns: 1, areas: [], sheet: { rows: [] } },
      '   '
    );
    assert.ok(emptyFallback.includes('<document'));
  });

  test('renderMxlXml: правка существующего XML сохраняет неизменные блоки и обрабатывает все ветки патчей', () => {
    withTempDir('onecdev-mxl-patch-', (dir) => {
      const service = new MxlTemplateService();
      const target = writeTemplate(dir, fs.readFileSync(path.join(FIXTURES, 'rich-2.20.xml'), 'utf8'));
      const model = prepareEditorDefinition(service.decompile({ templatePath: target }));

      let edited = applyMxlEdit(model, { kind: 'addRow', afterRow: 2 });
      edited = applyMxlEdit(edited, { kind: 'setColumnWidth', col: 1, width: 80 });
      edited = applyMxlEdit(edited, { kind: 'setRowHeight', row: 0, height: 44 });
      edited = applyMxlEdit(edited, { kind: 'merge', row: 2, col: 1, rowSpan: 1, colSpan: 2 });
      edited = applyMxlEdit(edited, { kind: 'addArea', name: 'Новая', areaType: 'Rectangle', beginRow: 0, endRow: 1, beginColumn: 0, endColumn: 1 });
      edited = applyMxlEdit(edited, { kind: 'updateArea', index: 0, endRow: 1 });
      edited = applyMxlEdit(edited, { kind: 'removeArea', index: 1 });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: false });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontFace', value: 'Verdana' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: 13 });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'border', value: 'left,right' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: 'thin' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: 'top' });
      edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'left' });
      service.compile({ outputPath: target, definition: edited });
      const saved = fs.readFileSync(target, 'utf8');
      assert.strictEqual(service.validate({ templatePath: target, detailed: true }).errors, 0);
      assert.ok(saved.includes('<namedItem xsi:type="NamedItemDrawing">'));
      assert.ok(saved.includes('<ext xmlns="urn:onecdev:test">'));
      assert.ok(saved.includes('<size>4</size>'));
      assert.ok(saved.includes('Новая'));
      assert.ok(saved.includes('Verdana'));
    });

    const minimalExisting = '<document>\n\t<columns><size>1</size></columns>\n</document>';
    const added = renderMxlXml({
      columns: 1,
      areas: [
        { name: 'Область', rows: [] },
      ],
      sheet: {
        rows: [
          { index: 0, cells: [{ col: 1, text: 'A' }] },
          { index: 1, cells: [] },
        ],
      },
    }, minimalExisting);
    assert.ok(added.includes('<rowsItem>'));
    assert.ok(added.includes('<namedItem'));
    assert.ok(added.includes('<defaultFormatIndex>'));
    assert.ok(added.includes('<height>2</height>'));
    assert.ok(added.includes('<vgRows>2</vgRows>'));
    assert.ok(added.includes('<font faceName="Arial"'));
    assert.ok(added.includes('</document>'));

    const noRows = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [] },
    }, '<document><rowsItem><index>0</index><row><empty>true</empty></row></rowsItem></document>');
    assert.ok(!noRows.includes('<rowsItem>'));
    assert.ok(noRows.includes('<height>0</height>'));

    const noIssueDefaultWidthChanged = renderMxlXml(
      {
        columns: 1,
        defaultWidth: 50,
        areas: [],
        sheet: { rows: [{ index: 0, cells: [{ col: 1, text: 'A' }] }] },
      },
      '<document><columns><size>1</size></columns><rowsItem><index>0</index><row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>A</v8:content></v8:item></tl></c></c></row></rowsItem><defaultFormatIndex>1</defaultFormatIndex><format><width>10</width></format></document>'
    );
    assert.ok(noIssueDefaultWidthChanged.includes('<defaultFormatIndex>2</defaultFormatIndex>'));
    assert.ok(noIssueDefaultWidthChanged.includes('<width>50</width>'));

    const removedMerge = renderMxlXml(
      {
        columns: 1,
        areas: [],
        sheet: { rows: [{ index: 0, cells: [{ col: 1, text: 'A' }] }] },
      },
      '<document><columns><size>1</size></columns><rowsItem><index>0</index><row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>A</v8:content></v8:item></tl></c></c></row></rowsItem><defaultFormatIndex>1</defaultFormatIndex><merge><r>0</r><c>0</c><w>1</w></merge><font faceName="Arial" height="10" bold="false" italic="false" underline="false" strikeout="false" kind="Absolute" scale="100"/><format><width>10</width></format><format><font>0</font><fillType>Text</fillType></format></document>'
    );
    assert.ok(!removedMerge.includes('<merge>'));
  });

  test('renderMxlXml: палитры переиспользуют индексы, правят изменённые и дописывают новые', () => {
    const original = `<document>
\t<columns><size>2</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row>
\t\t\t<c><i>0</i><c><f>1</f><tl><v8:item><v8:content>Текст</v8:content></v8:item></tl></c></c>
\t\t\t<c><i>1</i><c><f>2</f><parameter>Параметр</parameter><detailParameter>Деталь</detailParameter></c></c>
\t\t</row>
\t</rowsItem>
\t<defaultFormatIndex>3</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<line width="1" gap="false"><v8ui:style xsi:type="v8ui:SpreadsheetDocumentCellLineType">Solid</v8ui:style></line>
\t<font faceName="Arial" height="10" bold="false" italic="false" underline="false" strikeout="false" kind="Absolute" scale="100"/>
\t<format><width>80</width></format>
\t<format><font>0</font><fillType>Text</fillType></format>
\t<format><font>0</font><fillType>Parameter</fillType></format>
\t<format><width>80</width></format>
</document>`;
    const parsed = parseMxlDocument(original);
    const base = prepareEditorDefinition(parsed.model);
    assert.strictEqual(base.styles?.style2.font, 'default');

    const changedFont: MxlDefinition = {
      ...base,
      fonts: { ...base.fonts, default: { face: 'Arial', size: 12, bold: true } },
      sheet: {
        rows: [
          {
            index: 0,
            height: 25,
            cells: [
              { col: 1, style: 'style2', text: 'Текст' },
              { col: 2, style: 'style3', param: 'Параметр', detail: 'Деталь' },
              { col: 3, text: 'Новый текст' },
            ],
          },
        ],
      },
      styles: {
        ...base.styles,
        style2: { font: 'default', color: '#123456', border: 'left', borderWidth: 'thick' as const },
      },
      columnWidths: { '2': 120 },
      areas: [{ name: 'Область', type: 'Rows', beginRow: 0, endRow: 0, beginColumn: -1, endColumn: -1, rows: [] }],
    };
    const rendered = renderMxlXml(changedFont, original);
    assert.ok(rendered.includes('<font faceName="Arial" height="12" bold="true"'));
    assert.ok(rendered.includes('<width>120</width>'));
    assert.ok(rendered.includes('<height>25</height>'));
    assert.ok(rendered.includes('#123456'));
    assert.ok(rendered.includes('<namedItem xsi:type="NamedItemCells">'));
    assert.ok(rendered.includes('<size>2</size>'));
    const reparsed = parseMxlDocument(rendered);
    assert.strictEqual(reparsed.model.columnWidths?.['2'], 120);
    assert.strictEqual(reparsed.model.areas.length, 1);

    const noFontsXml = '<document>\n\t<columns><size>1</size></columns>\n</document>';
    const withDefaultFont = renderMxlXml(
      {
        columns: 1,
        areas: [],
        sheet: { rows: [{ index: 0, cells: [{ col: 1, text: 'A' }] }] },
      },
      noFontsXml
    );
    assert.ok(withDefaultFont.includes('<font faceName="Arial" height="10"'));
    assert.ok(withDefaultFont.includes('<format>'));
  });

  test('renderMxlXml: перенос строки при удалении первой, добавление merge и удаление области', () => {
    const twoRows = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>A</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<rowsItem>
\t\t<index>1</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>B</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>2</height>
\t<vgRows>2</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font><fillType>Text</fillType></format>
</document>`;
    const parsedTwo = parseMxlDocument(twoRows);
    const withoutFirst = applyMxlEdit(prepareEditorDefinition(parsedTwo.model), { kind: 'removeRow', row: 0 });
    const shifted = renderMxlXml(withoutFirst, twoRows);
    assert.ok(shifted.includes('<index>0</index>'));
    assert.ok(shifted.includes('B'));
    assert.ok(!shifted.includes('>A<'));
    assert.ok(shifted.includes('<height>1</height>'));
    assert.ok(shifted.includes('<vgRows>1</vgRows>'));

    const twoAreas = `<document>
\t<columns><size>2</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>A</v8:content></v8:item></tl></c></c><c><i>1</i><c><f>1</f><tl><v8:item><v8:content>C</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<rowsItem>
\t\t<index>1</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:content>B</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>2</height>
\t<vgRows>2</vgRows>
\t<namedItem xsi:type="NamedItemCells"><name>A</name><area><type>Rows</type><beginRow>0</beginRow><endRow>0</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem>
\t<namedItem xsi:type="NamedItemCells"><name>B</name><area><type>Rows</type><beginRow>1</beginRow><endRow>1</endRow><beginColumn>-1</beginColumn><endColumn>-1</endColumn></area></namedItem>
\t<format><width>10</width></format>
\t<format><font>0</font><fillType>Text</fillType></format>
</document>`;
    const mergedAndTrimmed = renderMxlXml({
      columns: 2,
      areas: [{ name: 'A', type: 'Rows', beginRow: 0, endRow: 0, beginColumn: -1, endColumn: -1, rows: [] }],
      sheet: {
        rows: [
          { index: 0, cells: [{ col: 1, text: 'A', span: 2 }] },
          { index: 1, cells: [{ col: 1, text: 'B' }] },
        ],
      },
    }, twoAreas);
    assert.ok(mergedAndTrimmed.includes('<merge>'));
    assert.strictEqual((mergedAndTrimmed.match(/<namedItem xsi:type="NamedItemCells">/g) ?? []).length, 1);
    assert.ok(mergedAndTrimmed.includes('<name>A</name>'));
    assert.ok(!mergedAndTrimmed.includes('<name>B</name>'));

    const specialColumns = renderMxlXml({
      columns: 2,
      columnWidths: { 'abc': 10, '0-1': 15 },
      areas: [],
      sheet: { rows: [{ index: 0, cells: [{ col: 1, style: '', text: 'X' }] }] },
    });
    assert.ok(specialColumns.includes('<columnsItem><index>0</index>'));
    assert.ok(!specialColumns.includes('<columnsItem><index>1</index>'));
    assert.ok(specialColumns.includes('X'));

    const sameModelNoDefaultWidth = renderMxlXml({
      columns: 2,
      areas: [],
      sheet: { rows: [{ index: 0, cells: [{ col: 1, style: 'style2', text: 'X' }] }] },
    }, specialColumns);
    assert.ok(sameModelNoDefaultWidth.includes('X'));
  });

  test('патч строки сохраняет en-item, соседние ячейки, незнакомые узлы/атрибуты и нетекстовое tl', () => {
    const original = `<document xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
\t<columns><size>4</size></columns>
\t<rowsItem customAttr="rowitem">
\t\t<index>0</index>
\t\t<customItem>keep-item</customItem>
\t\t<row customRow="yes">
\t\t\t<formatIndex>2</formatIndex>
\t\t\t<customRowNode>keep-row</customRowNode>
\t\t\t<c customWrapper="first">
\t\t\t\t<i>0</i>
\t\t\t\t<customWrap>keep-wrap</customWrap>
\t\t\t\t<c customCell="first" note="keep-cell-attr">
\t\t\t\t\t<f>2</f>
\t\t\t\t\t<tl>
\t\t\t\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Старый</v8:content></v8:item>
\t\t\t\t\t\t<v8:item><v8:lang>en</v8:lang><v8:content>Old</v8:content></v8:item>
\t\t\t\t\t\t<customTl>keep-tl</customTl>
\t\t\t\t\t</tl>
\t\t\t\t\t<customCellNode>keep-cell</customCellNode>
\t\t\t\t</c>
\t\t\t</c>
\t\t\t<c customWrapper="second">
\t\t\t\t<i>1</i>
\t\t\t\t<c customCell="second">
\t\t\t\t\t<f>2</f>
\t\t\t\t\t<tl>
\t\t\t\t\t\t<picture><name>Логотип</name></picture>
\t\t\t\t\t</tl>
\t\t\t\t</c>
\t\t\t</c>
\t\t\t<c customWrapper="third">
\t\t\t\t<i>2</i>
\t\t\t\t<c customCell="third">
\t\t\t\t\t<f>2</f>
\t\t\t\t\t<tl>
\t\t\t\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Неизменная</v8:content></v8:item>
\t\t\t\t\t\t<v8:item><v8:lang>en</v8:lang><v8:content>Unchanged</v8:content></v8:item>
\t\t\t\t\t</tl>
\t\t\t\t\t<unknownThird>keep-third</unknownThird>
\t\t\t\t</c>
\t\t\t</c>
\t\t</row>
\t</rowsItem>
\t<rowsItem customRow2="second">
\t\t<index>1</index>
\t\t<row>
\t\t\t<c><i>0</i><c><f>2</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>Вторая</v8:content></v8:item></tl></c></c>
\t\t</row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>2</height>
\t<vgRows>2</vgRows>
\t<format><width>10</width></format>
\t<format><height>28</height></format>
\t<format><font>0</font><fillType>Text</fillType></format>
\t<font faceName="Arial" height="10" bold="false" italic="false" underline="false" strikeout="false" kind="Absolute" scale="100"/>
</document>`;
    const parsed = parseMxlDocument(original);
    assert.strictEqual(parsed.source.rows[0].cells.length, 3);
    assert.ok(parsed.source.rows[0].cells[0].inner.raw.includes('customCell="first"'));
    const base = prepareEditorDefinition(parsed.model);
    let edited = applyMxlEdit(base, { kind: 'setCellText', row: 0, col: 1, value: 'Новый' });
    edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#123456' });
    edited = applyMxlEdit(edited, { kind: 'setCellProperty', row: 0, col: 2, property: 'color', value: '#654321' });
    edited = applyMxlEdit(edited, { kind: 'setCellText', row: 0, col: 4, value: 'Добавлено' });
    const rendered = renderMxlXml(edited, original);
    const markers = [
      'customAttr="rowitem"',
      '<customItem>keep-item</customItem>',
      'customRow="yes"',
      '<customRowNode>keep-row</customRowNode>',
      'customWrapper="first"',
      '<customWrap>keep-wrap</customWrap>',
      'customCell="first"',
      'note="keep-cell-attr"',
      '<customTl>keep-tl</customTl>',
      '<customCellNode>keep-cell</customCellNode>',
      '<v8:lang>en</v8:lang>',
      '<v8:content>Old</v8:content>',
      'customWrapper="second"',
      'customCell="second"',
      '<picture>',
      '<name>Логотип</name>',
      'customWrapper="third"',
      'customCell="third"',
      '<v8:content>Неизменная</v8:content>',
      '<v8:content>Unchanged</v8:content>',
      '<unknownThird>keep-third</unknownThird>',
      'customRow2="second"',
      '<v8:content>Вторая</v8:content>',
    ];
    for (const marker of markers) {
      assert.ok(rendered.includes(marker), `Потерян маркер ${marker}`);
    }
    assert.ok(rendered.includes('Новый'));
    assert.ok(rendered.includes('Добавлено'));
    assert.ok(!rendered.includes('Старый'));
    const reparsed = parseMxlDocument(rendered);
    const reparsedModel = prepareEditorDefinition(reparsed.model);
    const rows = sheetRowsOf(reparsedModel);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].cells.find((cell) => cell.col === 1)?.text, 'Новый');
    assert.ok(rows[0].cells.find((cell) => cell.col === 1)?.style !== undefined);
    assert.strictEqual(rows[0].cells.find((cell) => cell.col === 2)?.text, undefined);
    assert.strictEqual(rows[0].cells.find((cell) => cell.col === 3)?.text, 'Неизменная');
    assert.strictEqual(rows[0].cells.find((cell) => cell.col === 4)?.text, 'Добавлено');
    assert.strictEqual(rows[1].cells[0].text, 'Вторая');
    assert.strictEqual(renderMxlXml(reparsedModel, rendered), rendered);

    const cleared = renderMxlXml(
      applyMxlEdit(base, { kind: 'setCellText', row: 0, col: 1, value: '' }),
      original
    );
    assert.ok(cleared.includes('<customTl>keep-tl</customTl>'));
    assert.ok(cleared.includes('<customCellNode>keep-cell</customCellNode>'));
    assert.ok(!cleared.includes('Старый'));
    assert.ok(!cleared.includes('Old'));
  });

  test('renderMxlXml: точечный патч ячеек — self-closing, без f/tl, параметры, прямое v8:content и картинки', () => {
    const cellsXml = `<document>
\t<columns><size>2</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row>
\t\t\t<c><i>0</i><c/></c>
\t\t\t<c><i>1</i><c>
\t\t\t</c></c>
\t\t</row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const parsedCells = parseMxlDocument(cellsXml);
    let editedCells = applyMxlEdit(prepareEditorDefinition(parsedCells.model), {
      kind: 'setCellText', row: 0, col: 1, value: 'X',
    });
    editedCells = applyMxlEdit(editedCells, { kind: 'setCellText', row: 0, col: 2, value: 'Y' });
    const renderedCells = renderMxlXml(editedCells, cellsXml);
    const reparsedCells = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(renderedCells).model));
    assert.strictEqual(reparsedCells[0].cells.find((cell) => cell.col === 1)?.text, 'X');
    assert.strictEqual(reparsedCells[0].cells.find((cell) => cell.col === 2)?.text, 'Y');

    const fallbackFillXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>2</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>Old</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const fallbackBase = prepareEditorDefinition(parseMxlDocument(fallbackFillXml).model);
    const fallbackRendered = renderMxlXml(
      applyMxlEdit(fallbackBase, { kind: 'setCellText', row: 0, col: 1, value: 'New' }),
      fallbackFillXml
    );
    assert.ok(fallbackRendered.includes('New'));
    assert.ok(!fallbackRendered.includes('Old'));

    const directAndPictureXml = `<document>
\t<columns><size>2</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row>
\t\t\t<c><i>0</i><c><f>1</f><tl><v8:content>Direct</v8:content></tl></c></c>
\t\t\t<c><i>1</i><c><f>1</f><tl>
\t\t\t\t<picture><name>Logo</name></picture>
\t\t\t</tl></c></c>
\t\t</row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const directBase = prepareEditorDefinition(parseMxlDocument(directAndPictureXml).model);
    let directEdited = applyMxlEdit(directBase, { kind: 'setCellText', row: 0, col: 1, value: 'Changed' });
    directEdited = applyMxlEdit(directEdited, { kind: 'setCellText', row: 0, col: 2, value: 'Caption' });
    const directRendered = renderMxlXml(directEdited, directAndPictureXml);
    assert.ok(directRendered.includes('Changed'));
    assert.ok(!directRendered.includes('Direct'));
    assert.ok(directRendered.includes('<picture><name>Logo</name></picture>'));
    assert.ok(directRendered.includes('Caption'));
    const directReparsed = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(directRendered).model));
    assert.strictEqual(directReparsed[0].cells.find((cell) => cell.col === 1)?.text, 'Changed');
    assert.strictEqual(directReparsed[0].cells.find((cell) => cell.col === 2)?.text, 'Caption');

    const paramXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><parameter>P</parameter><detailParameter>D</detailParameter></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const paramBase = prepareEditorDefinition(parseMxlDocument(paramXml).model);
    let paramEdited = applyMxlEdit(paramBase, { kind: 'setCellText', row: 0, col: 1, value: 'P2' });
    paramEdited = applyMxlEdit(paramEdited, {
      kind: 'setCellProperty', row: 0, col: 1, property: 'detail', value: null,
    });
    const paramRendered = renderMxlXml(paramEdited, paramXml);
    assert.ok(paramRendered.includes('<parameter>P2</parameter>'));
    assert.ok(!paramRendered.includes('<detailParameter>'));
    const paramReparsed = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(paramRendered).model));
    assert.strictEqual(paramReparsed[0].cells[0].param, 'P2');
    assert.strictEqual(paramReparsed[0].cells[0].detail, undefined);

    const simpleClearXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>Clear</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const simpleClearBase = prepareEditorDefinition(parseMxlDocument(simpleClearXml).model);
    const simpleCleared = renderMxlXml(
      applyMxlEdit(simpleClearBase, { kind: 'setCellText', row: 0, col: 1, value: '' }),
      simpleClearXml
    );
    assert.ok(!simpleCleared.includes('<tl>'));
    assert.ok(!simpleCleared.includes('Clear'));
  });

  test('renderMxlXml: патч строк — высота, empty, отсутствующий row, дубли rowsItem и форматы', () => {
    const rowXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row>
\t\t\t<formatIndex>2</formatIndex>
\t\t\t<empty>true</empty>
\t\t</row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><height>28</height></format>
\t<format><font>0</font></format>
</document>`;
    const rowBase = prepareEditorDefinition(parseMxlDocument(rowXml).model);
    const filled = renderMxlXml(
      applyMxlEdit(rowBase, { kind: 'setCellText', row: 0, col: 1, value: 'A' }),
      rowXml
    );
    assert.ok(filled.includes('A'));
    assert.ok(!filled.includes('<empty>true</empty>'));
    assert.strictEqual(sheetRowsOf(prepareEditorDefinition(parseMxlDocument(filled).model))[0].height, 28);

    const withoutHeight = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [{ index: 0, cells: [] }] },
    }, rowXml);
    const withoutHeightRow = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(withoutHeight).model))[0];
    assert.strictEqual(withoutHeightRow.height, undefined);
    assert.ok(withoutHeight.includes('<empty>true</empty>'));

    const filledRowXml = rowXml
      .replace('\t\t\t<formatIndex>2</formatIndex>\n\t\t\t<empty>true</empty>', '\t\t\t<c><i>0</i><c><f>1</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>A</v8:content></v8:item></tl></c></c>');
    const emptied = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [{ index: 0, cells: [] }] },
    }, filledRowXml);
    assert.ok(emptied.includes('<empty>true</empty>'));
    assert.ok(!emptied.includes('>A<'));
    assert.deepStrictEqual(sheetRowsOf(prepareEditorDefinition(parseMxlDocument(emptied).model))[0].cells, []);

    const indexOnlyXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t</rowsItem>
</document>`;
    const restoredRow = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [{ index: 0, height: 20, cells: [{ col: 1, text: 'R' }] }] },
    }, indexOnlyXml);
    const restoredRowParsed = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(restoredRow).model))[0];
    assert.strictEqual(restoredRowParsed.height, 20);
    assert.strictEqual(restoredRowParsed.cells[0].text, 'R');
    const rowStyleOnly = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: { rows: [{ index: 0, rowStyle: 's', cells: [] }] },
    }, indexOnlyXml);
    assert.ok(rowStyleOnly.includes('<index>0</index>'));

    const duplicateXml = `<document>
\t<columns><size>1</size></columns>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>A</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<rowsItem>
\t\t<index>0</index>
\t\t<row><c><i>0</i><c><f>1</f><tl><v8:item><v8:lang>ru</v8:lang><v8:content>B</v8:content></v8:item></tl></c></c></row>
\t</rowsItem>
\t<defaultFormatIndex>1</defaultFormatIndex>
\t<height>1</height>
\t<vgRows>1</vgRows>
\t<format><width>10</width></format>
\t<format><font>0</font></format>
</document>`;
    const duplicateBase = prepareEditorDefinition(parseMxlDocument(duplicateXml).model);
    const duplicated = renderMxlXml(
      applyMxlEdit(duplicateBase, { kind: 'addRow', afterRow: 0 }),
      duplicateXml
    );
    assert.ok(duplicated.includes('<index>1</index>'));
    assert.ok(duplicated.includes('>B</v8:content>'));
    assert.ok(!duplicated.includes('>A</v8:content>'));
    const duplicateRows = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(duplicated).model));
    assert.strictEqual(duplicateRows.length, 2);
    assert.strictEqual(duplicateRows[1].cells.length, 0);

    const minimalDoc = `<document>\n\t<columns><size>1</size></columns>\n</document>`;
    const sameHeights = renderMxlXml({
      columns: 1,
      areas: [],
      sheet: {
        rows: [
          { index: 0, height: 44, cells: [{ col: 1, text: 'A' }] },
          { index: 1, height: 44, cells: [{ col: 1, text: 'B' }] },
        ],
      },
    }, minimalDoc);
    const sameHeightRows = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(sameHeights).model));
    assert.deepStrictEqual(sameHeightRows.map((row) => row.height), [44, 44]);

    const richSource = fs.readFileSync(path.join(FIXTURES, 'rich-2.20.xml'), 'utf8');
    const richBase = prepareEditorDefinition(parseMxlDocument(richSource).model);
    const textInsteadTemplate = renderMxlXml(
      applyMxlEdit(richBase, {
        kind: 'setCellProperty', row: 0, col: 1, property: 'text', value: 'Новый текст',
      }),
      richSource
    );
    assert.ok(textInsteadTemplate.includes('Новый текст'));
    const richReparsed = sheetRowsOf(prepareEditorDefinition(parseMxlDocument(textInsteadTemplate).model));
    assert.strictEqual(richReparsed[0].cells.find((cell) => cell.col === 1)?.text, 'Новый текст');
  });
});
