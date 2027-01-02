import * as assert from 'assert';
import {
  applyMxlEdit,
  prepareEditorDefinition,
} from '../../domain/mxl/MxlEditOperations';
import {
  buildMxlEditorAreas,
  cellContent,
  cellParameters,
  collectMxlParameters,
  findMxlCell,
  resolveMxlArea,
  sheetRowsOf,
} from '../../domain/mxl/MxlModelQueries';
import type {
  MxlCellDefinition,
  MxlDefinition,
  MxlFontDefinition,
  MxlSheetCellDefinition,
  MxlSheetRowDefinition,
  MxlStyleDefinition,
} from '../../domain/mxl/MxlModel';
import type { MxlEditOperation } from '../../domain/mxl/MxlEditorProtocol';

function row(
  index: number,
  cells: readonly MxlSheetCellDefinition[] = [],
  extra: Partial<MxlSheetRowDefinition> = {}
): MxlSheetRowDefinition {
  return { index, cells, ...extra };
}

function makeModel(overrides: Partial<MxlDefinition> = {}): MxlDefinition {
  return prepareEditorDefinition({
    columns: 3,
    areas: [],
    sheet: {
      rows: [
        row(0, [{ col: 1, text: 'A' }, { col: 2, text: 'B' }]),
        row(1),
      ],
    },
    ...overrides,
  });
}

function cellAt(definition: MxlDefinition, rowIndex: number, col: number): MxlCellDefinition | undefined {
  return findMxlCell(definition, rowIndex, col);
}

function rowsOf(definition: MxlDefinition): readonly MxlSheetRowDefinition[] {
  return sheetRowsOf(definition);
}

function styleNameAt(definition: MxlDefinition, rowIndex: number, col: number): string | undefined {
  return cellAt(definition, rowIndex, col)?.style;
}

function styleAt(definition: MxlDefinition, rowIndex: number, col: number): MxlStyleDefinition {
  const name = styleNameAt(definition, rowIndex, col);
  assert.ok(name !== undefined);
  const style = definition.styles?.[name];
  assert.ok(style !== undefined);
  return style;
}

function fontNameAt(definition: MxlDefinition, rowIndex: number, col: number): string {
  const style = styleAt(definition, rowIndex, col);
  assert.ok(style.font !== undefined);
  return style.font;
}

function fontAt(definition: MxlDefinition, rowIndex: number, col: number): MxlFontDefinition {
  const name = fontNameAt(definition, rowIndex, col);
  const font = definition.fonts?.[name];
  assert.ok(font !== undefined);
  return font;
}

suite('MXL: каноническая модель и операции редактора', () => {
  test('prepareEditorDefinition нормализует лист, legacy-области и палитры', () => {
    assert.throws(
      () => prepareEditorDefinition({ columns: 0, areas: [] }),
      /количество колонок/
    );
    assert.throws(
      () => prepareEditorDefinition({ columns: 1.5, areas: [] }),
      /количество колонок/
    );

    const fromLegacy = prepareEditorDefinition({
      columns: 3,
      page: 'A4-portrait',
      defaultWidth: 20,
      columnWidths: { '1': 30 },
      fonts: { default: { face: 'Arial', size: 10 } },
      styles: { base: { font: 'default' } },
      areas: [
        {
          name: 'Строки',
          rows: [
            { height: 12, rowStyle: 'base', cells: ['Текст', { col: 3, text: 'Колонка' }, { text: 'Позиция' }] },
            { empty: 2 },
          ],
        },
        { name: 'Пусто', rows: [{ empty: 1, cells: [{ text: 'X' }] }] },
      ],
    });
    assert.strictEqual(fromLegacy.page, 'A4-portrait');
    assert.strictEqual(fromLegacy.defaultWidth, 20);
    assert.deepStrictEqual(fromLegacy.columnWidths, { '1': 30 });
    assert.strictEqual(rowsOf(fromLegacy).length, 4);
    assert.strictEqual(rowsOf(fromLegacy)[0].height, 12);
    assert.strictEqual(rowsOf(fromLegacy)[0].rowStyle, 'base');
    assert.deepStrictEqual(rowsOf(fromLegacy)[0].cells, [
      { col: 1, text: 'Текст' },
      { col: 3, text: 'Колонка' },
      { col: 3, text: 'Позиция' },
    ].sort((left, right) => left.col - right.col));
    assert.deepStrictEqual(rowsOf(fromLegacy)[1], { index: 1, cells: [] });
    assert.deepStrictEqual(rowsOf(fromLegacy)[2], { index: 2, cells: [] });
    assert.deepStrictEqual(rowsOf(fromLegacy)[3].cells, [{ col: 1, text: 'X' }]);
    assert.deepStrictEqual(fromLegacy.areas.map((area) => [area.name, area.type, area.beginRow, area.endRow]), [
      ['Строки', 'Rows', 0, 2],
      ['Пусто', 'Rows', 3, 3],
    ]);
    assert.deepStrictEqual(fromLegacy.areas.map((area) => area.rows), [[], []]);

    const legacyWithoutRows = prepareEditorDefinition({
      columns: 1,
      areas: [{ name: 'A' }],
    });
    assert.deepStrictEqual(rowsOf(legacyWithoutRows), []);
    assert.deepStrictEqual(legacyWithoutRows.areas[0], {
      name: 'A', type: 'Rows', beginRow: 0, endRow: -1, beginColumn: -1, endColumn: -1, rows: [],
    });

    const withExplicitAreas = prepareEditorDefinition({
      columns: 4,
      areas: [
        { name: 'RowsDefault', type: 'Rows', rows: [] },
        { name: 'RowsExplicit', type: 'Rows', beginRow: 1, endRow: 2, rows: [] },
        { name: 'ColsDefault', type: 'Columns', rows: [] },
        { name: 'ColsExplicit', type: 'Columns', beginColumn: 1, endColumn: 2, rows: [] },
        { name: 'RectDefault', type: 'Rectangle', rows: [] },
        { name: 'RectExplicit', type: 'Rectangle', beginRow: 0, endRow: 1, beginColumn: 1, endColumn: 3, rows: [] },
        { name: 'БезТипа', beginRow: 0, rows: [] },
      ],
      sheet: { rows: [row(0, [], { rowStyle: 'base', height: 10 }), row(1), row(2)] },
    });
    assert.strictEqual(withExplicitAreas.sheet.rows[0].rowStyle, 'base');
    assert.strictEqual(withExplicitAreas.sheet.rows[0].height, 10);
    assert.deepStrictEqual(withExplicitAreas.areas.map((area) => [
      area.name, area.type, area.beginRow, area.endRow, area.beginColumn, area.endColumn,
    ]), [
      ['RowsDefault', 'Rows', 0, -1, -1, -1],
      ['RowsExplicit', 'Rows', 1, 2, -1, -1],
      ['ColsDefault', 'Columns', -1, -1, 0, -1],
      ['ColsExplicit', 'Columns', -1, -1, 1, 2],
      ['RectDefault', 'Rectangle', 0, -1, 0, -1],
      ['RectExplicit', 'Rectangle', 0, 1, 1, 3],
      ['БезТипа', 'Rows', 0, -1, -1, -1],
    ]);

    const sheetNormalization = prepareEditorDefinition({
      columns: 2,
      areas: [],
      sheet: {
        rows: [
          row(3, [{ col: 1, text: 'three' }]),
          row(1, [{ col: 2, text: 'one' }]),
          row(-1, [{ col: 1, text: 'negative' }]),
          row(1.5, [{ col: 1, text: 'float' }]),
          row(1, [{ col: 1, text: 'duplicate' }]),
        ],
      },
    });
    assert.deepStrictEqual(rowsOf(sheetNormalization).map((item) => item.index), [0, 1, 2, 3]);
    assert.deepStrictEqual(rowsOf(sheetNormalization)[0].cells, [{ col: 1, text: 'float' }]);
    assert.strictEqual(rowsOf(sheetNormalization)[1].cells[0].text, 'duplicate');
    assert.strictEqual(rowsOf(sheetNormalization)[3].cells[0].text, 'three');

    const minimal = prepareEditorDefinition({ columns: 1, areas: [] });
    assert.deepStrictEqual(rowsOf(minimal), []);
    assert.strictEqual(minimal.page, undefined);
    assert.strictEqual(minimal.defaultWidth, 10);
  });

  test('setCellText и setCellProperty: содержимое ячейки и ошибки аргументов', () => {
    let model = makeModel();
    model = applyMxlEdit(model, { kind: 'setCellText', row: 0, col: 3, value: 'C' });
    assert.strictEqual(cellAt(model, 0, 3)?.text, 'C');
    model = applyMxlEdit(model, { kind: 'setCellText', row: 0, col: 1, value: '' });
    assert.strictEqual(cellAt(model, 0, 1)?.text, undefined);

    const templateModel: MxlDefinition = prepareEditorDefinition({
      columns: 2,
      areas: [],
      sheet: { rows: [row(0, [{ col: 1, template: 'Шаблон' }, { col: 2, param: 'Парам' }])] },
    });
    const editedTemplate = applyMxlEdit(templateModel, { kind: 'setCellText', row: 0, col: 1, value: 'Новый шаблон' });
    assert.strictEqual(cellAt(editedTemplate, 0, 1)?.template, 'Новый шаблон');
    assert.strictEqual(cellAt(editedTemplate, 0, 1)?.text, undefined);
    const editedParam = applyMxlEdit(templateModel, { kind: 'setCellText', row: 0, col: 2, value: 'Новый параметр' });
    assert.strictEqual(cellAt(editedParam, 0, 2)?.param, 'Новый параметр');

    const bothModel: MxlDefinition = prepareEditorDefinition({
      columns: 1,
      areas: [],
      sheet: { rows: [row(0, [{ col: 1, template: 'Старый', text: 'Текст' }])] },
    });
    const clearedTemplate = applyMxlEdit(bothModel, { kind: 'setCellProperty', row: 0, col: 1, property: 'template', value: 'X' });
    assert.strictEqual(cellAt(clearedTemplate, 0, 1)?.template, 'X');
    assert.strictEqual(cellAt(clearedTemplate, 0, 1)?.text, undefined);

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 2, property: 'param', value: 'П' });
    assert.strictEqual(cellAt(model, 0, 2)?.param, 'П');
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 2, property: 'detail', value: 'Д' });
    assert.strictEqual(cellAt(model, 0, 2)?.detail, 'Д');
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 2, property: 'detail', value: null });
    assert.strictEqual(cellAt(model, 0, 2)?.detail, undefined);
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 2, property: 'text', value: 'Т' });
    assert.strictEqual(cellAt(model, 0, 2)?.text, 'Т');

    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellText', row: 9, col: 1, value: 'X' }),
      /Строка 9 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellText', row: 0, col: 0, value: 'X' }),
      /недопустимый номер колонки/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'text', value: 5 }),
      /Значение свойства должно быть строкой/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'unknown' as never, value: 'X' }),
      /неизвестное свойство/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'unknown' } as unknown as MxlEditOperation),
      /неизвестная операция/
    );

    const spanModel = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'span', value: 2 });
    assert.strictEqual(cellAt(spanModel, 0, 1)?.span, 2);
    const rowspanModel = applyMxlEdit(spanModel, { kind: 'setCellProperty', row: 0, col: 1, property: 'rowspan', value: '2' });
    assert.strictEqual(cellAt(rowspanModel, 0, 1)?.rowspan, 2);
    const resetSpan = applyMxlEdit(rowspanModel, { kind: 'setCellProperty', row: 0, col: 1, property: 'span', value: null });
    assert.strictEqual(cellAt(resetSpan, 0, 1)?.span, undefined);
    const resetRowspan = applyMxlEdit(resetSpan, { kind: 'setCellProperty', row: 0, col: 1, property: 'rowspan', value: '' });
    assert.strictEqual(cellAt(resetRowspan, 0, 1)?.rowspan, undefined);
    const singleSpan = applyMxlEdit(rowspanModel, { kind: 'setCellProperty', row: 0, col: 1, property: 'span', value: 1 });
    assert.strictEqual(cellAt(singleSpan, 0, 1)?.span, undefined);
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'span', value: 0 }),
      /Объединение по колонкам/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'span', value: true }),
      /Объединение по колонкам/
    );
  });

  test('форматирование ячейки: шрифты, цвета, рамки, выравнивание, перенос и формат', () => {
    let model = makeModel();
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: true });
    const styleName = styleNameAt(model, 0, 1);
    assert.ok(styleName !== undefined);
    assert.strictEqual(styleAt(model, 0, 1).font !== undefined, true);
    const fontName = fontNameAt(model, 0, 1);
    assert.strictEqual(fontName.length > 0, true);
    assert.strictEqual(fontAt(model, 0, 1).bold, true);

    const unchanged = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: true });
    assert.strictEqual(cellAt(unchanged, 0, 1)?.style, styleName);
    assert.deepStrictEqual(unchanged.fonts, model.fonts);

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'italic', value: true });
    const italicFont = fontNameAt(model, 0, 1);
    assert.strictEqual(fontAt(model, 0, 1).bold, true);
    assert.strictEqual(fontAt(model, 0, 1).italic, true);
    assert.strictEqual(italicFont.length > 0, true);

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'underline', value: true });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'strikeout', value: true });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontFace', value: '  Courier New  ' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: '14' });
    const font = fontAt(model, 0, 1);
    assert.deepStrictEqual(font, {
      face: 'Courier New',
      size: 14,
      bold: true,
      italic: true,
      underline: true,
      strikeout: true,
    });

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'underline', value: false });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'strikeout', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'italic', value: false });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontFace', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: '' });
    const compactedFont = fontAt(model, 0, 1);
    assert.deepStrictEqual(compactedFont, {});

    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: true }),
      /Размер шрифта должно быть положительным числом/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: 'abc' }),
      /Размер шрифта должно быть положительным числом/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: 'да' }),
      /Признак шрифта должно быть логическим значением/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'fontFace', value: 7 }),
      /Шрифт должно быть строкой/
    );

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#ff0000' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'backColor', value: '#00ff00' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'format', value: ' ЧДЦ=2 ' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'center' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: 'bottom' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: 'thick' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'border', value: ' all ' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: true });
    const editedStyle = styleAt(model, 0, 1);
    assert.deepStrictEqual(editedStyle, {
      font: editedStyle.font,
      align: 'center',
      valign: 'bottom',
      border: 'all',
      borderWidth: 'thick',
      wrap: true,
      format: 'ЧДЦ=2',
      color: '#ff0000',
      backColor: '#00ff00',
    });

    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '  ' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'backColor', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'format', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: '' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: '' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'border', value: 'none' });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'border', value: null });
    model = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: null });
    const compactedStyle = styleAt(model, 0, 1);
    assert.deepStrictEqual(compactedStyle, {
      font: compactedStyle.font,
    });

    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: 5 }),
      /Значение свойства должно быть строкой/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'justify' }),
      /недопустимое горизонтальное выравнивание/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: 'middle' }),
      /недопустимое вертикальное выравнивание/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: 'fat' }),
      /недопустимая толщина рамки/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: 'yes' }),
      /Перенос текста должно быть логическим значением/
    );

    const alignLeft = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'left' });
    assert.strictEqual(styleAt(alignLeft, 0, 1).align, 'left');
    const valignTop = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: 'top' });
    assert.strictEqual(styleAt(valignTop, 0, 1).valign, 'top');
    const valignCenter = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'valign', value: 'center' });
    assert.strictEqual(styleAt(valignCenter, 0, 1).valign, 'center');
    const borderThin = applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'borderWidth', value: 'thin' });
    assert.strictEqual(styleAt(borderThin, 0, 1).borderWidth, 'thin');
    const wrapFalse = applyMxlEdit(
      applyMxlEdit(model, { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: true }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: false }
    );
    assert.strictEqual(styleAt(wrapFalse, 0, 1).wrap, undefined);

    const styledDefinition = prepareEditorDefinition({
      columns: 2,
      areas: [],
      fonts: { default: { face: 'Arial', size: 10 } },
      styles: { base: { font: 'default', align: 'left' }, style2: { align: 'right' } },
      sheet: { rows: [row(0, [{ col: 1, style: 'base', text: 'A' }, { col: 2, text: 'B' }])] },
    });
    const newStyle = applyMxlEdit(styledDefinition, {
      kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'center',
    });
    const newStyleName = styleNameAt(newStyle, 0, 1);
    assert.ok(newStyleName !== undefined);
    assert.notStrictEqual(newStyleName, 'base');
    assert.notStrictEqual(newStyleName, 'style2');
    assert.deepStrictEqual(newStyle.styles?.[newStyleName], { font: 'default', align: 'center' });

    const removedStyle = applyMxlEdit(
      prepareEditorDefinition({
        columns: 1,
        areas: [],
        styles: { only: { align: 'left' } },
        sheet: { rows: [row(0, [{ col: 1, style: 'only', text: 'A' }])] },
      }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: null }
    );
    assert.strictEqual(cellAt(removedStyle, 0, 1)?.style, undefined);

    const removedStyleWithFonts = applyMxlEdit(
      prepareEditorDefinition({
        columns: 1,
        areas: [],
        fonts: { default: { face: 'Arial', size: 10 } },
        styles: { only: { align: 'left' } },
        sheet: { rows: [row(0, [{ col: 1, style: 'only', text: 'A' }])] },
      }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: null }
    );
    assert.strictEqual(cellAt(removedStyleWithFonts, 0, 1)?.style, undefined);

    const missingBase = applyMxlEdit(
      prepareEditorDefinition({
        columns: 1,
        areas: [],
        sheet: { rows: [row(0, [{ col: 1, style: 'missing', text: 'A' }, { col: 2, style: 'ghostFont', text: 'B' }])] },
        styles: { ghostFont: { font: 'ghost' } },
      }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#123456' }
    );
    assert.strictEqual(styleAt(missingBase, 0, 1).color, '#123456');
    const ghostFont = applyMxlEdit(
      prepareEditorDefinition({
        columns: 2,
        areas: [],
        styles: { ghostFont: { font: 'ghost' } },
        sheet: { rows: [row(0, [{ col: 1, style: 'ghostFont', text: 'B' }])] },
      }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: true }
    );
    assert.strictEqual(fontAt(ghostFont, 0, 1).bold, true);

    const noopStyle = applyMxlEdit(styledDefinition, {
      kind: 'setCellProperty', row: 0, col: 1, property: 'align', value: 'left',
    });
    assert.strictEqual(cellAt(noopStyle, 0, 1)?.style, 'base');
    assert.strictEqual((noopStyle.styles as Record<string, unknown>).style3, undefined);

    const fontSame = applyMxlEdit(
      prepareEditorDefinition({
        columns: 1,
        areas: [],
        fonts: { default: { face: 'Arial', size: 10 } },
        styles: { base: { font: 'default' } },
        sheet: { rows: [row(0, [{ col: 1, style: 'base', text: 'A' }])] },
      }),
      { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: false }
    );
    assert.strictEqual(cellAt(fontSame, 0, 1)?.style, 'base');
  });

  test('merge/unmerge и границы объединения', () => {
    const model = makeModel({
      sheet: {
        rows: [
          row(0, [
            { col: 1, text: 'A', span: 2, rowspan: 2 },
            { col: 3, text: 'C', rowspan: 2 },
          ]),
          row(1, [{ col: 1, text: 'D' }, { col: 2, text: 'E', rowspan: 2 }]),
        ],
      },
    });
    const merged = applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 2, colSpan: 2 });
    assert.strictEqual(cellAt(merged, 0, 1)?.span, 2);
    assert.strictEqual(cellAt(merged, 0, 1)?.rowspan, 2);
    assert.strictEqual(cellAt(merged, 0, 2)?.span, undefined);
    assert.strictEqual(cellAt(merged, 1, 2)?.rowspan, undefined);
    assert.strictEqual(cellAt(merged, 1, 2)?.span, undefined);
    assert.strictEqual(cellAt(merged, 0, 3)?.rowspan, 2);

    const horizontal = applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 1, colSpan: 3 });
    assert.strictEqual(cellAt(horizontal, 0, 1)?.span, 3);
    assert.strictEqual(cellAt(horizontal, 0, 1)?.rowspan, undefined);
    const vertical = applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 2, colSpan: 1 });
    assert.strictEqual(cellAt(vertical, 0, 1)?.rowspan, 2);
    assert.strictEqual(cellAt(vertical, 0, 1)?.span, undefined);

    const wideModel = prepareEditorDefinition({
      columns: 4,
      areas: [],
      sheet: {
        rows: [
          row(0, [{ col: 1, text: '1' }, { col: 2, text: '2' }, { col: 3, text: '3' }, { col: 4, text: '4' }]),
        ],
      },
    });
    const middle = applyMxlEdit(wideModel, { kind: 'merge', row: 0, col: 2, rowSpan: 1, colSpan: 2 });
    assert.strictEqual(cellAt(middle, 0, 2)?.span, 2);
    assert.strictEqual(cellAt(middle, 0, 1)?.span, undefined);
    assert.strictEqual(cellAt(middle, 0, 4)?.span, undefined);

    assert.throws(
      () => applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 1, colSpan: 1 }),
      /диапазон больше одной ячейки/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'merge', row: 0, col: 3, rowSpan: 1, colSpan: 2 }),
      /за границу колонок/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'merge', row: 1, col: 1, rowSpan: 2, colSpan: 1 }),
      /за границу строк/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 0, colSpan: 2 }),
      /Объединение по строкам/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'merge', row: 0, col: 1, rowSpan: 1, colSpan: true as never }),
      /Объединение по колонкам/
    );

    const unmerged = applyMxlEdit(merged, { kind: 'unmerge', row: 0, col: 1 });
    assert.strictEqual(cellAt(unmerged, 0, 1)?.span, undefined);
    assert.strictEqual(cellAt(unmerged, 0, 1)?.rowspan, undefined);
    const noCell = applyMxlEdit(model, { kind: 'unmerge', row: 1, col: 3 });
    assert.strictEqual(cellAt(noCell, 1, 3), undefined);
    assert.throws(
      () => applyMxlEdit(model, { kind: 'unmerge', row: 5, col: 1 }),
      /Строка 5 вне диапазона/
    );
  });

  test('размеры строк и колонок', () => {
    let model = makeModel({
      columnWidths: { '1-2': 10, 'abc': 5, '0': 7 },
      sheet: { rows: [row(0), row(1)] },
    });
    model = applyMxlEdit(model, { kind: 'setColumnWidth', col: 2, width: 25 });
    assert.deepStrictEqual(model.columnWidths, { '1': 10, '2': 25 });
    model = applyMxlEdit(model, { kind: 'setColumnWidth', col: 3, width: 30 });
    assert.deepStrictEqual(model.columnWidths, { '1': 10, '2': 25, '3': 30 });

    assert.throws(
      () => applyMxlEdit(model, { kind: 'setColumnWidth', col: 0, width: 10 }),
      /недопустимый номер колонки/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setColumnWidth', col: 4, width: 10 }),
      /вне диапазона 3/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setColumnWidth', col: 1, width: 0 }),
      /Ширина колонки должно быть положительным числом/
    );

    model = applyMxlEdit(model, { kind: 'setRowHeight', row: 1, height: 32 });
    assert.strictEqual(rowsOf(model)[1].height, 32);
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setRowHeight', row: 2, height: 10 }),
      /Строка 2 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'setRowHeight', row: 0, height: -1 }),
      /Высота строки должно быть положительным числом/
    );
  });

  test('addRow/removeRow сдвигают объединения и области', () => {
    const initial = prepareEditorDefinition({
      columns: 3,
      areas: [
        { name: 'Все', type: 'Rows', beginRow: 0, endRow: -1, rows: [] },
        { name: 'СдвигВниз', type: 'Rows', beginRow: 2, endRow: 2, rows: [] },
        { name: 'Расширение', type: 'Rows', beginRow: 0, endRow: 1, rows: [] },
        { name: 'Колонки', type: 'Columns', beginColumn: 0, endColumn: 1, rows: [] },
      ],
      sheet: {
        rows: [
          row(0, [{ col: 1, rowspan: 3, text: 'A' }, { col: 2, rowspan: 2, text: 'B' }]),
          row(1),
          row(2),
        ],
      },
    });
    const inserted = applyMxlEdit(initial, { kind: 'addRow', afterRow: 0 });
    assert.strictEqual(rowsOf(inserted).length, 4);
    assert.strictEqual(rowAtCell(inserted, 0, 1)?.rowspan, 4);
    assert.strictEqual(rowAtCell(inserted, 0, 2)?.rowspan, 3);
    assert.deepStrictEqual(
      inserted.areas.map((area) => [area.name, area.beginRow, area.endRow]),
      [
        ['Все', 0, -1],
        ['СдвигВниз', 3, 3],
        ['Расширение', 0, 2],
        ['Колонки', -1, -1],
      ]
    );

    const prepended = applyMxlEdit(initial, { kind: 'addRow', afterRow: -1 });
    assert.strictEqual(rowsOf(prepended).length, 4);
    assert.deepStrictEqual(prepended.areas.map((area) => [area.name, area.beginRow, area.endRow]), [
      ['Все', 1, -1],
      ['СдвигВниз', 3, 3],
      ['Расширение', 1, 2],
      ['Колонки', -1, -1],
    ]);

    assert.throws(
      () => applyMxlEdit(initial, { kind: 'addRow', afterRow: 9 }),
      /недопустимая позиция вставки строки/
    );
    assert.throws(
      () => applyMxlEdit(initial, { kind: 'addRow', afterRow: -2 }),
      /недопустимая позиция вставки строки/
    );

    const removed = applyMxlEdit(initial, { kind: 'removeRow', row: 1 });
    assert.strictEqual(rowsOf(removed).length, 2);
    assert.strictEqual(rowAtCell(removed, 0, 1)?.rowspan, 2);
    assert.strictEqual(rowAtCell(removed, 0, 2)?.rowspan, undefined);
    assert.deepStrictEqual(
      removed.areas.map((area) => [area.name, area.beginRow, area.endRow]),
      [
        ['Все', 0, -1],
        ['СдвигВниз', 1, 1],
        ['Расширение', 0, 0],
        ['Колонки', -1, -1],
      ]
    );

    const edgeAreas = prepareEditorDefinition({
      columns: 2,
      areas: [
        { name: 'До', type: 'Rows', beginRow: -1, endRow: 0, rows: [] },
        { name: 'Конец', type: 'Rows', beginRow: 1, endRow: 1, rows: [] },
        { name: 'Открытая', type: 'Rows', beginRow: 1, endRow: -1, rows: [] },
        { name: 'ОткрытаяРаньше', type: 'Rows', beginRow: 0, endRow: -1, rows: [] },
        { name: 'Сдвиг', type: 'Rows', beginRow: 1, endRow: 2, rows: [] },
        { name: 'Инвертированная', type: 'Rows', beginRow: 2, endRow: 1, rows: [] },
      ],
      sheet: { rows: [row(0), row(1), row(2)] },
    });
    const removedEdge = applyMxlEdit(edgeAreas, { kind: 'removeRow', row: 0 });
    assert.deepStrictEqual(removedEdge.areas.map((area) => [area.name, area.beginRow, area.endRow]), [
      ['До', -1, 0],
      ['Конец', 0, 0],
      ['Открытая', 0, -1],
      ['ОткрытаяРаньше', 0, -1],
      ['Сдвиг', 0, 1],
    ]);

    const singleRow = prepareEditorDefinition({
      columns: 1,
      areas: [
        { name: 'Строка', type: 'Rows', beginRow: 0, endRow: 0, rows: [] },
        { name: 'До конца', type: 'Rows', beginRow: 0, endRow: -1, rows: [] },
        { name: 'Невалидная', type: 'Rows', beginRow: 2, endRow: 1, rows: [] },
      ],
      sheet: { rows: [row(0, [{ col: 1, text: 'X' }])] },
    });
    const emptied = applyMxlEdit(singleRow, { kind: 'removeRow', row: 0 });
    assert.deepStrictEqual(rowsOf(emptied), []);
    assert.deepStrictEqual(emptied.areas, []);

    assert.throws(
      () => applyMxlEdit(singleRow, { kind: 'removeRow', row: 5 }),
      /Строка 5 вне диапазона/
    );
  });

  test('addArea/updateArea/removeArea и проверка диапазонов', () => {
    const model = makeModel({
      areas: [
        { name: 'Область', type: 'Rows', beginRow: 0, endRow: 0, rows: [] },
        { name: 'Вторая', type: 'Rows', beginRow: 1, endRow: 1, rows: [] },
      ],
      sheet: { rows: [row(0), row(1)] },
    });
    let edited = applyMxlEdit(model, { kind: 'addArea', name: ' Новая ', areaType: 'Rows' });
    assert.deepStrictEqual(edited.areas[2], {
      name: 'Новая', type: 'Rows', beginRow: 0, endRow: -1, beginColumn: -1, endColumn: -1, rows: [],
    });
    edited = applyMxlEdit(edited, {
      kind: 'addArea', name: 'Колонки', areaType: 'Columns', beginColumn: 0, endColumn: 1,
    });
    assert.deepStrictEqual(edited.areas[3], {
      name: 'Колонки', type: 'Columns', beginRow: -1, endRow: -1, beginColumn: 0, endColumn: 1, rows: [],
    });
    edited = applyMxlEdit(edited, {
      kind: 'addArea', name: 'Прямоугольник', areaType: 'Rectangle', beginRow: 0, endRow: 1, beginColumn: 1, endColumn: 2,
    });
    assert.deepStrictEqual(edited.areas[4], {
      name: 'Прямоугольник', type: 'Rectangle', beginRow: 0, endRow: 1, beginColumn: 1, endColumn: 2, rows: [],
    });
    edited = applyMxlEdit(edited, { kind: 'addArea', name: 'КолонкиПоУмолчанию', areaType: 'Columns' });
    assert.deepStrictEqual(edited.areas[5], {
      name: 'КолонкиПоУмолчанию', type: 'Columns', beginRow: -1, endRow: -1, beginColumn: 0, endColumn: -1, rows: [],
    });
    edited = applyMxlEdit(edited, { kind: 'addArea', name: 'ПрямоугольникПоУмолчанию', areaType: 'Rectangle' });
    assert.deepStrictEqual(edited.areas[6], {
      name: 'ПрямоугольникПоУмолчанию', type: 'Rectangle', beginRow: 0, endRow: -1, beginColumn: 0, endColumn: -1, rows: [],
    });
    edited = applyMxlEdit(edited, { kind: 'removeArea', index: 6 });
    edited = applyMxlEdit(edited, { kind: 'removeArea', index: 5 });

    edited = applyMxlEdit(edited, { kind: 'updateArea', index: 0, name: 'Переименована', endRow: 1 });
    assert.strictEqual(edited.areas[0].name, 'Переименована');
    assert.strictEqual(edited.areas[0].endRow, 1);
    edited = applyMxlEdit(edited, { kind: 'updateArea', index: 3, endColumn: -1 });
    assert.strictEqual(edited.areas[3].endColumn, -1);
    edited = applyMxlEdit(edited, { kind: 'removeArea', index: 4 });
    assert.strictEqual(edited.areas.length, 4);

    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: '  ', areaType: 'Rows' }),
      /имя области не может быть пустым/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Other' as never }),
      /недопустимый тип области/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'Область', areaType: 'Rows' }),
      /уже существует/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Rows', beginRow: 5 }),
      /начало 5 вне диапазона 0\.\.1/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Rows', beginRow: 0.5 }),
      /начало 0\.5 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Rows', endRow: -2 }),
      /конец -2 указан неверно/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Rows', beginRow: 0, endRow: 5 }),
      /конец 5 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Columns', beginColumn: 5 }),
      /Колонки области: начало 5 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'addArea', name: 'X', areaType: 'Rectangle', beginColumn: 0, endColumn: 5 }),
      /Колонки области: конец 5 вне диапазона/
    );
    const empty = prepareEditorDefinition({ columns: 2, areas: [] });
    assert.throws(
      () => applyMxlEdit(empty, { kind: 'addArea', name: 'X', areaType: 'Rows', beginRow: 0 }),
      /недоступны — макет пуст/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'updateArea', index: 9, name: 'X' }),
      /Область 9 вне диапазона/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'updateArea', index: 0, name: 'Вторая' }),
      /уже существует/
    );
    assert.throws(
      () => applyMxlEdit(model, { kind: 'removeArea', index: 9 }),
      /Область 9 вне диапазона/
    );
  });

  test('MxlModelQueries: поиск, содержимое, параметры и области', () => {
    assert.deepStrictEqual(sheetRowsOf({ columns: 1, areas: [] }), []);
    const cell: MxlSheetCellDefinition = { col: 1, template: 'Сумма [Итог] [2]', param: 'Параметр' };
    const definition: MxlDefinition = {
      columns: 3,
      areas: [
        { name: 'Строки', type: 'Rows', beginRow: 0, endRow: 0, rows: [] },
        { name: 'Прямоугольник', type: 'Rectangle', beginRow: 0, endRow: 0, beginColumn: 0, endColumn: 1, rows: [] },
        { name: 'Колонки', type: 'Columns', beginColumn: 1, endColumn: 2, rows: [] },
        { name: 'ПоУмолчанию', rows: [] },
      ],
      sheet: {
        rows: [
          row(0, [
            { ...cell, detail: 'Строка.Сумма' },
            { col: 2, text: 'Текст', param: 'Второй', detail: 'Строка.Поле' },
            { col: 3, template: 'Без параметра' },
          ]),
        ],
      },
    };
    assert.strictEqual(findMxlCell(definition, 0, 1), definition.sheet?.rows[0].cells[0]);
    assert.strictEqual(findMxlCell(definition, 1, 1), undefined);
    assert.strictEqual(cellContent(cell), 'Сумма [Итог] [2]');
    assert.strictEqual(cellContent({ col: 1, text: 'Текст' }), 'Текст');
    assert.strictEqual(cellContent({ col: 1, template: 'Шаблон' }), 'Шаблон');
    assert.strictEqual(cellContent({ col: 1, param: 'Парам' }), '[Парам]');
    assert.strictEqual(cellContent({ col: 1 }), '');
    assert.strictEqual(cellContent(undefined), '');
    assert.deepStrictEqual(cellParameters(cell), ['Параметр', 'Итог']);
    assert.deepStrictEqual(cellParameters({ col: 1, template: '[1]' }), []);

    assert.deepStrictEqual(resolveMxlArea({ name: 'A', rows: [] }, 2, 3), {
      name: 'A', type: 'Rows', beginRow: 0, endRow: 1, beginColumn: -1, endColumn: -1,
    });
    assert.deepStrictEqual(resolveMxlArea({ name: 'A', type: 'Columns', rows: [] }, 2, 3), {
      name: 'A', type: 'Columns', beginRow: -1, endRow: -1, beginColumn: 0, endColumn: 2,
    });
    assert.deepStrictEqual(
      resolveMxlArea({ name: 'A', type: 'Columns', beginColumn: 1, endColumn: 1, rows: [] }, 2, 3),
      { name: 'A', type: 'Columns', beginRow: -1, endRow: -1, beginColumn: 1, endColumn: 1 }
    );
    assert.deepStrictEqual(
      resolveMxlArea({ name: 'A', type: 'Rectangle', beginRow: 0, endRow: 0, beginColumn: 1, endColumn: -1, rows: [] }, 2, 3),
      { name: 'A', type: 'Rectangle', beginRow: 0, endRow: 0, beginColumn: 1, endColumn: 2 }
    );
    assert.deepStrictEqual(
      resolveMxlArea({ name: 'A', type: 'Rectangle', rows: [] }, 2, 3),
      { name: 'A', type: 'Rectangle', beginRow: 0, endRow: 1, beginColumn: 0, endColumn: 2 }
    );

    const areas = buildMxlEditorAreas(definition);
    assert.deepStrictEqual(areas.map((area) => [area.index, area.name, area.type]), [
      [0, 'Строки', 'Rows'],
      [1, 'Прямоугольник', 'Rectangle'],
      [2, 'Колонки', 'Columns'],
      [3, 'ПоУмолчанию', 'Rows'],
    ]);
    assert.deepStrictEqual(areas[0].params, ['Параметр', 'Итог', 'Второй']);
    assert.deepStrictEqual(areas[0].details, ['Параметр->Строка.Сумма', 'Второй->Строка.Поле']);
    assert.deepStrictEqual(areas[1].params, ['Параметр', 'Итог', 'Второй']);
    assert.deepStrictEqual(areas[2].params, ['Второй']);
    assert.deepStrictEqual(buildMxlEditorAreas(definition, [{ name: 'X', type: 'Rows', beginRow: 0, endRow: 0, beginColumn: -1, endColumn: -1 }]).map((area) => area.name), ['X']);

    assert.deepStrictEqual(collectMxlParameters(definition), {
      parameters: ['Параметр', 'Итог', 'Второй'],
      details: ['Параметр->Строка.Сумма', 'Второй->Строка.Поле'],
    });
    assert.deepStrictEqual(collectMxlParameters({ columns: 1, areas: [] }), { parameters: [], details: [] });

    const areaDefinition: MxlDefinition = {
      columns: 1,
      areas: [{ name: 'A', rows: [] }],
      sheet: { rows: [row(0, [{ col: 1, text: 'X' }])] },
    };
    assert.strictEqual(findMxlCell(areaDefinition, 0, 1)?.text, 'X');
    assert.strictEqual(buildMxlEditorAreas(areaDefinition)[0].name, 'A');

    const filtered: MxlDefinition = {
      columns: 2,
      areas: [
        { name: 'ТолькоПервая', type: 'Rows', beginRow: 0, endRow: 0, rows: [] },
        { name: 'ТолькоВторая', type: 'Rows', beginRow: 1, endRow: 1, rows: [] },
        { name: 'КолонкиБезПервого', type: 'Columns', beginColumn: 1, endColumn: 1, rows: [] },
        { name: 'Прямоугольник', type: 'Rectangle', beginRow: 1, endRow: 1, beginColumn: 1, endColumn: 1, rows: [] },
      ],
      sheet: {
        rows: [
          row(0, [{ col: 1, text: 'БезКолонки' }]),
          row(1, [{ col: 1, text: 'Первая', param: 'P' }, { col: 2, text: 'Вторая', param: 'Q', detail: 'D' }]),
          row(2, [{ col: 2, text: 'Третья' }]),
        ],
      },
    };
    const filteredAreas = buildMxlEditorAreas(filtered);
    assert.deepStrictEqual(filteredAreas.map((area) => area.name), [
      'ТолькоПервая', 'ТолькоВторая', 'КолонкиБезПервого', 'Прямоугольник',
    ]);
    assert.deepStrictEqual(filteredAreas[2].params, ['Q']);
    assert.deepStrictEqual(filteredAreas[3].params, ['Q']);
    assert.deepStrictEqual(filteredAreas[3].details, ['Q->D']);
    assert.deepStrictEqual(filteredAreas[1].params, ['P', 'Q']);
  });
});

function rowAtCell(definition: MxlDefinition, rowIndex: number, col: number): MxlCellDefinition | undefined {
  return rowsOf(definition)[rowIndex]?.cells.find((cell) => cell.col === col);
}

// Проверка, что тип операции не потерян при импорте (используется в табличных тестах выше).
const _operationTypeCheck: MxlEditOperation = { kind: 'addRow', afterRow: -1 };
void _operationTypeCheck;
