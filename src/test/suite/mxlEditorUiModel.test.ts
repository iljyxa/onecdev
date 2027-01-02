import * as assert from 'assert';
import { applyMxlEdit, prepareEditorDefinition } from '../../domain/mxl/MxlEditOperations';
import {
  buildMxlEditorGridLayout,
  computeMxlVisibleCells,
  mxlCellDisplay,
  mxlCellEditValue,
  mxlCellStyleProperties,
} from '../../domain/mxl/MxlEditorGrid';
import {
  createMxlEditorClient,
  type MxlEditorStatusMessage,
  type MxlEditorTransport,
} from '../../domain/mxl/MxlEditorClient';
import type { MxlDefinition } from '../../domain/mxl/MxlModel';
import type {
  MxlEditOperation,
  MxlEditorHostMessage,
  MxlEditorIncomingMessage,
  MxlEditorStateDto,
  MxlPropertyControlDto,
  MxlPropertySectionDto,
} from '../../domain/mxl/MxlEditorProtocol';
import { findMxlCellPropertyDescriptor } from '../../infra/xml/mxl/MxlCellPropertySchema';
import { parseMxlPropertyInput } from '../../domain/mxl/MxlEditorProtocol';
import { parseMxlEditorUiMessage } from '../../ui/views/mxl/mxlEditorMessages';
import { buildMxlCellPropertySections } from '../../ui/views/mxl/mxlPropertiesDto';

function findControl(sections: readonly MxlPropertySectionDto[], id: string): MxlPropertyControlDto {
  for (const section of sections) {
    const control = section.controls.find((item) => item.id === id);
    if (control) {
      return control;
    }
  }
  assert.fail(`Контрол ${id} не найден`);
}

suite('MXL-редактор: разбор сообщений webview и панель свойств', () => {
  test('parseMxlEditorUiMessage разбирает все валидные сообщения и операции', () => {
    assert.strictEqual(parseMxlEditorUiMessage(null), undefined);
    assert.strictEqual(parseMxlEditorUiMessage([]), undefined);
    assert.strictEqual(parseMxlEditorUiMessage('строка'), undefined);
    assert.strictEqual(parseMxlEditorUiMessage({ type: 'ready' }), undefined);
    assert.strictEqual(parseMxlEditorUiMessage({ type: 'ready', sessionId: '1' }), undefined);
    assert.strictEqual(parseMxlEditorUiMessage({ sessionId: 1 }), undefined);
    assert.strictEqual(parseMxlEditorUiMessage({ type: 'unknown', sessionId: 1 }), undefined);

    for (const type of ['ready', 'undo', 'redo', 'save', 'reload'] as const) {
      assert.deepStrictEqual(parseMxlEditorUiMessage({ type, sessionId: 7 }), { type, sessionId: 7 });
    }
    assert.deepStrictEqual(
      parseMxlEditorUiMessage({ type: 'selectCell', row: 1, col: 2, sessionId: 7 }),
      { type: 'selectCell', row: 1, col: 2, sessionId: 7 }
    );
    assert.strictEqual(parseMxlEditorUiMessage({ type: 'selectCell', row: '1', col: 2, sessionId: 7 }), undefined);
    assert.strictEqual(parseMxlEditorUiMessage({ type: 'selectCell', row: 1, col: 2.5, sessionId: 7 }), undefined);

    const operations: MxlEditOperation[] = [
      { kind: 'setCellText', row: 0, col: 1, value: 'Текст' },
      { kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: true },
      { kind: 'setCellProperty', row: 0, col: 1, property: 'fontSize', value: 12 },
      { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#fff' },
      { kind: 'setCellProperty', row: 0, col: 1, property: 'wrap', value: null },
      { kind: 'merge', row: 0, col: 1, rowSpan: 2, colSpan: 3 },
      { kind: 'unmerge', row: 0, col: 1 },
      { kind: 'setColumnWidth', col: 1, width: 25 },
      { kind: 'setRowHeight', row: 0, height: 30 },
      { kind: 'addRow', afterRow: -1 },
      { kind: 'removeRow', row: 0 },
      { kind: 'addArea', name: 'Область', areaType: 'Rows' },
      {
        kind: 'addArea',
        name: 'Прямоугольник',
        areaType: 'Rectangle',
        beginRow: 0,
        endRow: 1,
        beginColumn: 0,
        endColumn: 2,
      },
      { kind: 'updateArea', index: 0 },
      {
        kind: 'updateArea',
        index: 1,
        name: 'Новая',
        areaType: 'Columns',
        beginRow: 0,
        endRow: -1,
        beginColumn: 1,
        endColumn: -1,
      },
      { kind: 'removeArea', index: 0 },
    ];
    for (const operation of operations) {
      assert.deepStrictEqual(
        parseMxlEditorUiMessage({ type: 'edit', operation, sessionId: 7 }),
        { type: 'edit', operation, sessionId: 7 }
      );
    }
  });

  test('parseMxlEditorUiMessage отклоняет некорректные операции', () => {
    const edit = (operation: unknown): unknown =>
      parseMxlEditorUiMessage({ type: 'edit', operation, sessionId: 1 });
    assert.strictEqual(edit(undefined), undefined);
    assert.strictEqual(edit(null), undefined);
    assert.strictEqual(edit([]), undefined);
    assert.strictEqual(edit({}), undefined);
    assert.strictEqual(edit({ kind: 1 }), undefined);
    assert.strictEqual(edit({ kind: 'unknown' }), undefined);

    assert.strictEqual(edit({ kind: 'setCellText', row: '0', col: 1, value: 'A' }), undefined);
    assert.strictEqual(edit({ kind: 'setCellText', row: 0, col: '1', value: 'A' }), undefined);
    assert.strictEqual(edit({ kind: 'setCellText', row: 0, col: 1, value: 1 }), undefined);

    assert.strictEqual(edit({ kind: 'setCellProperty', row: '0', col: 1, property: 'bold', value: true }), undefined);
    assert.strictEqual(edit({ kind: 'setCellProperty', row: 0, col: 1, property: 1, value: true }), undefined);
    assert.strictEqual(edit({ kind: 'setCellProperty', row: 0, col: 1, property: 'unknown', value: true }), undefined);
    assert.strictEqual(edit({ kind: 'setCellProperty', row: 0, col: 1, property: 'bold', value: {} }), undefined);

    assert.strictEqual(edit({ kind: 'merge', row: '0', col: 1, rowSpan: 1, colSpan: 1 }), undefined);
    assert.strictEqual(edit({ kind: 'unmerge', row: 0, col: '1' }), undefined);
    assert.strictEqual(edit({ kind: 'setColumnWidth', col: '1', width: 10 }), undefined);
    assert.strictEqual(edit({ kind: 'setColumnWidth', col: 1, width: '10' }), undefined);
    assert.strictEqual(edit({ kind: 'setRowHeight', row: '0', height: 10 }), undefined);
    assert.strictEqual(edit({ kind: 'setRowHeight', row: 0, height: '10' }), undefined);
    assert.strictEqual(edit({ kind: 'addRow', afterRow: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'removeRow', row: '0' }), undefined);

    assert.strictEqual(edit({ kind: 'addArea', name: 1, areaType: 'Rows' }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 1 }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 'Unknown' }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 'Rows', beginRow: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 'Rows', endRow: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 'Rows', beginColumn: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'addArea', name: 'A', areaType: 'Rows', endColumn: '0' }), undefined);

    assert.strictEqual(edit({ kind: 'updateArea', index: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, name: 1 }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, areaType: 1 }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, areaType: 'Unknown' }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, beginRow: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, endRow: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, beginColumn: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'updateArea', index: 0, endColumn: '0' }), undefined);
    assert.strictEqual(edit({ kind: 'removeArea', index: '0' }), undefined);
  });

  test('buildMxlCellPropertySections строит секции из общей схемы свойств', () => {
    const definition: MxlDefinition = prepareEditorDefinition({
      columns: 2,
      areas: [],
      fonts: {
        main: { face: 'Courier New', size: 14, bold: true, italic: true, underline: true, strikeout: true },
      },
      styles: {
        rich: {
          font: 'main',
          color: '#112233',
          align: 'center',
          valign: 'bottom',
          wrap: true,
          border: 'all',
          borderWidth: 'thick',
          backColor: '#445566',
          format: 'ЧДЦ=2',
        },
      },
      sheet: {
        rows: [
          {
            index: 0,
            cells: [{
              col: 1,
              style: 'rich',
              text: 'Текст',
              param: 'Параметр',
              detail: 'Деталь',
              template: 'Шаблон',
              span: 2,
              rowspan: 3,
            }],
          },
        ],
      },
    });
    assert.deepStrictEqual(buildMxlCellPropertySections(definition, null, false), []);

    const sections = buildMxlCellPropertySections(definition, { row: 0, col: 1 }, false);
    assert.deepStrictEqual(sections.map((section) => section.title), [
      'Содержимое', 'Шрифт', 'Выравнивание и перенос', 'Рамка и фон', 'Объединение',
    ]);
    assert.strictEqual(findControl(sections, 'text').value, 'Текст');
    assert.strictEqual(findControl(sections, 'param').value, 'Параметр');
    assert.strictEqual(findControl(sections, 'detail').value, 'Деталь');
    assert.strictEqual(findControl(sections, 'template').value, 'Шаблон');
    assert.strictEqual(findControl(sections, 'fontFace').value, 'Courier New');
    assert.strictEqual(findControl(sections, 'fontSize').value, 14);
    assert.strictEqual(findControl(sections, 'fontSize').kind, 'number');
    assert.strictEqual(findControl(sections, 'bold').value, true);
    assert.strictEqual(findControl(sections, 'bold').kind, 'boolean');
    assert.strictEqual(findControl(sections, 'italic').value, true);
    assert.strictEqual(findControl(sections, 'underline').value, true);
    assert.strictEqual(findControl(sections, 'strikeout').value, true);
    assert.strictEqual(findControl(sections, 'color').value, '#112233');
    assert.strictEqual(findControl(sections, 'color').kind, 'color');
    assert.strictEqual(findControl(sections, 'align').value, 'center');
    assert.strictEqual(findControl(sections, 'align').kind, 'enum');
    assert.deepStrictEqual(findControl(sections, 'align').options, [
      { value: 'left', label: 'По левому краю' },
      { value: 'center', label: 'По центру' },
      { value: 'right', label: 'По правому краю' },
    ]);
    assert.strictEqual(findControl(sections, 'valign').value, 'bottom');
    assert.strictEqual(findControl(sections, 'wrap').value, true);
    assert.strictEqual(findControl(sections, 'border').value, 'all');
    assert.strictEqual(findControl(sections, 'borderWidth').value, 'thick');
    assert.deepStrictEqual(findControl(sections, 'borderWidth').options, [
      { value: 'thin', label: 'Тонкая' },
      { value: 'thick', label: 'Толстая' },
    ]);
    assert.strictEqual(findControl(sections, 'backColor').value, '#445566');
    assert.strictEqual(findControl(sections, 'format').value, 'ЧДЦ=2');
    assert.strictEqual(findControl(sections, 'span').value, 2);
    assert.strictEqual(findControl(sections, 'rowspan').value, 3);
    assert.strictEqual(findControl(sections, 'align').options?.length, 3);
    assert.ok(sections.every((section) => section.controls.every((control) => control.readonly !== true)));

    const readonlySections = buildMxlCellPropertySections(definition, { row: 0, col: 1 }, true);
    assert.ok(readonlySections.every((section) => section.controls.every((control) => control.readonly === true)));

    const defaults = buildMxlCellPropertySections(definition, { row: 0, col: 2 }, false);
    assert.strictEqual(findControl(defaults, 'text').value, '');
    assert.strictEqual(findControl(defaults, 'fontFace').value, '');
    assert.strictEqual(findControl(defaults, 'fontSize').value, 10);
    assert.strictEqual(findControl(defaults, 'bold').value, false);
    assert.strictEqual(findControl(defaults, 'borderWidth').value, 'thin');
    assert.strictEqual(findControl(defaults, 'span').value, 1);
    assert.strictEqual(findControl(defaults, 'rowspan').value, 1);
    assert.strictEqual(findControl(defaults, 'align').value, '');
    assert.strictEqual(findControl(defaults, 'text').options, undefined);

    const missing = buildMxlCellPropertySections(definition, { row: 5, col: 9 }, false);
    assert.strictEqual(findControl(missing, 'text').value, '');

    const missingStyle = prepareEditorDefinition({
      columns: 1,
      areas: [],
      styles: { onlyAlign: { align: 'left', font: 'ghost' } },
      sheet: { rows: [{ index: 0, cells: [{ col: 1, style: 'onlyAlign' }] }] },
    });
    const missingStyleSections = buildMxlCellPropertySections(missingStyle, { row: 0, col: 1 }, false);
    assert.strictEqual(findControl(missingStyleSections, 'align').value, 'left');
    assert.strictEqual(findControl(missingStyleSections, 'fontFace').value, '');
    const unknownStyle = buildMxlCellPropertySections(
      { columns: 1, areas: [], sheet: { rows: [{ index: 0, cells: [{ col: 1, style: 'nope' }] }] } },
      { row: 0, col: 1 },
      false
    );
    assert.strictEqual(findControl(unknownStyle, 'align').value, '');
  });

  test('MxlCellPropertySchema: поиск дескриптора свойства', () => {
    assert.strictEqual(findMxlCellPropertyDescriptor('text')?.title, 'Текст');
    assert.strictEqual(findMxlCellPropertyDescriptor('unknown'), undefined);
  });

  test('parseMxlPropertyInput преобразует значения контролов панели свойств', () => {
    assert.strictEqual(parseMxlPropertyInput({ kind: 'boolean' }, true), true);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'boolean' }, 'true'), false);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'number' }, ''), null);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'number' }, null), null);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'number' }, undefined), null);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'number' }, '12'), 12);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'number' }, 'bad'), undefined);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, null), null);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, undefined), null);
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, 'abc'), 'abc');
    assert.strictEqual(parseMxlPropertyInput({ kind: 'color' }, '#fff'), '#fff');
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, 5), '5');
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, true), 'true');
    assert.strictEqual(parseMxlPropertyInput({ kind: 'string' }, { value: 1 }), null);
  });

  test('MxlEditorGrid: плейсхолдеры всех видимых строк×колонок, виртуализация, merge и новая строка', () => {
    const definition = prepareEditorDefinition({
      columns: 3,
      defaultWidth: 10,
      areas: [],
      columnWidths: { '1': 5, '2-3': 10, 'bad': 1, '0': 15 },
      sheet: {
        rows: [
          { index: 0, height: 30, cells: [{ col: 1, text: 'A' }] },
          { index: 1, cells: [] },
          { index: 2, cells: [{ col: 2, text: 'B' }] },
        ],
      },
    });
    const layout = buildMxlEditorGridLayout(definition);
    assert.strictEqual(layout.columns, 3);
    assert.deepStrictEqual(layout.columnWidths, [40, 80, 80]);
    assert.deepStrictEqual(layout.columnOffsets, [0, 40, 120, 200]);
    assert.deepStrictEqual(layout.rowHeights, [30, 22, 22]);
    assert.deepStrictEqual(layout.rowOffsets, [0, 30, 52, 74]);
    assert.strictEqual(layout.totalWidth, 200);
    assert.strictEqual(layout.totalHeight, 74);

    const cells = computeMxlVisibleCells(layout, 0, 0, 200, 74);
    assert.deepStrictEqual(
      cells.map((cell) => `${String(cell.rowIndex)}:${String(cell.col)}`),
      ['0:1', '0:2', '0:3', '1:1', '1:2', '1:3', '2:1', '2:2', '2:3']
    );
    const textCell = cells.find((cell) => cell.rowIndex === 0 && cell.col === 1);
    assert.ok(textCell?.cell !== undefined);
    assert.strictEqual(mxlCellDisplay(textCell.cell), 'A');
    assert.strictEqual(mxlCellEditValue(textCell.cell), 'A');
    const emptyCell = cells.find((cell) => cell.rowIndex === 1 && cell.col === 2);
    assert.ok(emptyCell !== undefined);
    assert.strictEqual(emptyCell.cell, undefined);
    assert.strictEqual(mxlCellDisplay(emptyCell.cell), '');
    assert.strictEqual(mxlCellEditValue(emptyCell.cell), '');
    assert.deepStrictEqual(
      { left: emptyCell.left, top: emptyCell.top, width: emptyCell.width, height: emptyCell.height },
      { left: 40, top: 30, width: 80, height: 22 }
    );

    const added = applyMxlEdit(definition, { kind: 'addRow', afterRow: 2 });
    assert.strictEqual(added.sheet.rows.length, 4);
    const addedLayout = buildMxlEditorGridLayout(added);
    const addedCells = computeMxlVisibleCells(addedLayout, 0, 0, 400, 400);
    assert.ok(addedCells.some((cell) => cell.rowIndex === 3 && cell.col === 1 && cell.cell === undefined));
    const editedEmpty = applyMxlEdit(added, { kind: 'setCellText', row: 3, col: 2, value: 'Новая ячейка' });
    const editedLayout = buildMxlEditorGridLayout(editedEmpty);
    const editedCells = computeMxlVisibleCells(editedLayout, 0, 0, 400, 400);
    const editedCell = editedCells.find((cell) => cell.rowIndex === 3 && cell.col === 2);
    assert.ok(editedCell?.cell !== undefined);
    assert.strictEqual(mxlCellDisplay(editedCell.cell), 'Новая ячейка');

    const manyRows = prepareEditorDefinition({
      columns: 2,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: Array.from({ length: 30 }, (_, index) => ({
          index,
          cells: [{ col: 1, text: `R${String(index)}` }],
        })),
      },
    });
    const manyLayout = buildMxlEditorGridLayout(manyRows);
    const virtual = computeMxlVisibleCells(manyLayout, 440, 0, 80, 66);
    assert.ok(virtual.every((cell) => cell.rowIndex >= 17 && cell.rowIndex <= 26));
    assert.ok(virtual.some((cell) => cell.rowIndex === 17 && cell.col === 2 && cell.cell === undefined));
    assert.ok(!virtual.some((cell) => cell.rowIndex === 0 || cell.rowIndex === 29));

    const merged = prepareEditorDefinition({
      columns: 3,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: [
          { index: 0, height: 30, cells: [{ col: 1, span: 2, rowspan: 2, text: 'M' }] },
          { index: 1, cells: [] },
          { index: 2, cells: [{ col: 3, text: 'Z' }] },
        ],
      },
    });
    const mergedCells = computeMxlVisibleCells(buildMxlEditorGridLayout(merged), 0, 0, 400, 400);
    assert.strictEqual(mergedCells.length, 6);
    const mergedCell = mergedCells.find((cell) => cell.rowIndex === 0 && cell.col === 1);
    assert.ok(mergedCell !== undefined);
    assert.strictEqual(mergedCell.width, 160);
    assert.strictEqual(mergedCell.height, 52);
    assert.ok(!mergedCells.some((cell) => (cell.rowIndex === 0 && cell.col === 2) || (cell.rowIndex === 1 && (cell.col === 1 || cell.col === 2))));

    const emptySheet = prepareEditorDefinition({ columns: 2, areas: [], sheet: { rows: [] } });
    assert.deepStrictEqual(computeMxlVisibleCells(buildMxlEditorGridLayout(emptySheet), 0, 0, 400, 400), []);
    const zeroColumns = { ...emptySheet, columns: 0 };
    assert.deepStrictEqual(computeMxlVisibleCells(buildMxlEditorGridLayout(zeroColumns), 0, 0, 400, 400), []);
    const scaledWidths = buildMxlEditorGridLayout(prepareEditorDefinition({
      columns: 2,
      defaultWidth: 12,
      columnWidths: { '1': '2x', '2': 1 },
      areas: [],
      sheet: { rows: [] },
    }));
    assert.deepStrictEqual(scaledWidths.columnWidths, [192, 32]);

    const plainLayout = buildMxlEditorGridLayout({ columns: 1, areas: [] });
    assert.strictEqual(plainLayout.totalHeight, 0);
    assert.strictEqual(plainLayout.columnWidths[0], 80);

    const weird = buildMxlEditorGridLayout({
      columns: 3,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: [{
          index: 0,
          cells: [
            { col: 0, text: 'слева' },
            { col: 5, text: 'справа' },
            { col: 1, span: 3, text: 'Широкая' },
            { col: 2, text: 'Внутри объединения' },
          ],
        }],
      },
    });
    const weirdCells = computeMxlVisibleCells(weird, 0, 0, 400, 400);
    assert.deepStrictEqual(weirdCells.map((cell) => `${String(cell.rowIndex)}:${String(cell.col)}`), ['0:1']);

    const fourColumns = prepareEditorDefinition({
      columns: 4,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: [{
          index: 0,
          cells: [
            { col: 1, text: 'A' },
            { col: 4, text: 'D' },
          ],
        }],
      },
    });
    const fourLayout = buildMxlEditorGridLayout(fourColumns);
    const leftViewport = computeMxlVisibleCells(fourLayout, 0, 0, 80, 100);
    assert.ok(leftViewport.some((cell) => cell.col === 1));
    assert.ok(!leftViewport.some((cell) => cell.col === 4));
    const scrolledViewport = computeMxlVisibleCells(fourLayout, 0, 160, 40, 100);
    assert.ok(!scrolledViewport.some((cell) => cell.col === 1));
    assert.ok(scrolledViewport.some((cell) => cell.col === 4));

    const leftMerge = prepareEditorDefinition({
      columns: 4,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: [{
          index: 0,
          cells: [{ col: 1, span: 2, text: 'M' }],
        }],
      },
    });
    const leftMergeCells = computeMxlVisibleCells(buildMxlEditorGridLayout(leftMerge), 0, 160, 40, 100);
    const scrolledAnchor = leftMergeCells.find((cell) => cell.col === 1);
    assert.ok(scrolledAnchor !== undefined);
    assert.strictEqual(scrolledAnchor.width, 160);
    assert.ok(leftMergeCells.some((cell) => cell.col === 3 && cell.cell === undefined));
  });

  test('MxlEditorGrid: прокрутка с глубоким rowspan и виртуализация без полного сканирования', () => {
    const definition = prepareEditorDefinition({
      columns: 3,
      defaultWidth: 10,
      areas: [],
      sheet: {
        rows: Array.from({ length: 30 }, (_, index) => ({
          index,
          cells: index === 0
            ? [{ col: 1, span: 2, rowspan: 20, text: 'Big' }]
            : [{ col: 3, text: `R${String(index)}` }],
        })),
      },
    });
    const layout = buildMxlEditorGridLayout(definition);
    const scrolled = computeMxlVisibleCells(layout, 440, 0, 160, 66);
    const big = scrolled.find((cell) => cell.rowIndex === 0 && cell.col === 1);
    assert.ok(big !== undefined);
    assert.strictEqual(big.width, 160);
    assert.strictEqual(big.height, layout.rowOffsets[20]);
    assert.strictEqual(big.cell?.text, 'Big');
    assert.ok(scrolled.some((cell) => cell.rowIndex === 17 && cell.col === 3 && cell.cell !== undefined));
    assert.ok(scrolled.some((cell) => cell.rowIndex === 20 && cell.col === 1 && cell.cell === undefined));
    assert.ok(!scrolled.some((cell) => cell.rowIndex >= 17 && cell.rowIndex <= 19 && cell.col <= 2));
    assert.ok(!scrolled.some((cell) => cell.rowIndex < 17 && cell !== big));

    const accessedRows: number[] = [];
    const trackedRows = new Proxy(layout.rows, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          accessedRows.push(Number(property));
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const trackedLayout = { ...layout, rows: trackedRows };
    computeMxlVisibleCells(trackedLayout, 440, 0, 160, 66);
    assert.ok(accessedRows.length > 0);
    assert.ok(accessedRows.every((rowIndex) => rowIndex >= 17 && rowIndex <= 26));

    const overlapping = buildMxlEditorGridLayout(prepareEditorDefinition({
      columns: 2,
      areas: [],
      sheet: {
        rows: [
          {
            index: 0,
            cells: [
              { col: 1, rowspan: 3, text: 'A' },
              { col: 2, rowspan: 3, text: 'B' },
            ],
          },
          {
            index: 1,
            cells: [
              { col: 0, span: 2, text: 'слева' },
              { col: 5, span: 2, text: 'справа' },
              { col: 1, span: 2, text: 'Только по ширине' },
            ],
          },
          { index: 2, cells: [] },
        ],
      },
    }));
    const overlappingCells = computeMxlVisibleCells(overlapping, 0, 0, 400, 400);
    assert.deepStrictEqual(
      overlappingCells.map((cell) => `${String(cell.rowIndex)}:${String(cell.col)}`),
      ['0:1', '0:2']
    );
  });

  test('MxlEditorGrid: отображение, редактирование и CSS-свойства стилей ячеек', () => {
    const definition = prepareEditorDefinition({
      columns: 1,
      defaultWidth: 10,
      fonts: {
        rich: { face: 'Arial', size: 12, bold: true, italic: true, underline: true, strikeout: true },
      },
      styles: {
        all: {
          font: 'rich',
          align: 'center',
          valign: 'bottom',
          wrap: true,
          color: '#112233',
          backColor: '#445566',
          border: 'all',
          borderWidth: 'thick',
        },
        side: { align: 'right', valign: 'center', border: 'left,right', borderWidth: 'thin' },
        top: { valign: 'top', wrap: false, border: 'none' },
      },
      areas: [],
      sheet: {
        rows: [{
          index: 0,
          cells: [
            { col: 1, style: 'all', text: 'A' },
            { col: 2, style: 'side', template: 'Шаблон' },
            { col: 3, style: 'top', param: 'Параметр' },
            { col: 4 },
          ],
        }],
      },
    });
    assert.deepStrictEqual(mxlCellStyleProperties(definition, undefined), {
      fontSize: '10pt',
      fontFamily: 'inherit',
      fontWeight: 'normal',
      fontStyle: 'normal',
      textDecoration: 'none',
      textAlign: 'left',
      whiteSpace: 'nowrap',
    });
    const allStyle = mxlCellStyleProperties(definition, definition.sheet.rows[0].cells[0]);
    assert.strictEqual(allStyle.fontSize, '12pt');
    assert.strictEqual(allStyle.fontFamily, 'Arial');
    assert.strictEqual(allStyle.fontWeight, 'bold');
    assert.strictEqual(allStyle.fontStyle, 'italic');
    assert.strictEqual(allStyle.textDecoration, 'underline line-through');
    assert.strictEqual(allStyle.textAlign, 'center');
    assert.strictEqual(allStyle.alignItems, 'flex-end');
    assert.strictEqual(allStyle.whiteSpace, 'pre-wrap');
    assert.strictEqual(allStyle.color, '#112233');
    assert.strictEqual(allStyle.backgroundColor, '#445566');
    assert.strictEqual(allStyle.border, '2px solid var(--vscode-foreground)');

    const sideStyle = mxlCellStyleProperties(definition, definition.sheet.rows[0].cells[1]);
    assert.strictEqual(sideStyle.alignItems, 'center');
    assert.strictEqual(sideStyle.borderLeft, '1px solid var(--vscode-foreground)');
    assert.strictEqual(sideStyle.borderRight, '1px solid var(--vscode-foreground)');
    assert.strictEqual(sideStyle.borderTop, undefined);
    const topStyle = mxlCellStyleProperties(definition, definition.sheet.rows[0].cells[2]);
    assert.strictEqual(topStyle.alignItems, 'flex-start');
    assert.strictEqual(topStyle.whiteSpace, 'nowrap');
    assert.strictEqual(topStyle.border, undefined);

    const cells = definition.sheet.rows[0].cells;
    assert.strictEqual(mxlCellDisplay(cells[0]), 'A');
    assert.strictEqual(mxlCellDisplay(cells[1]), 'Шаблон');
    assert.strictEqual(mxlCellDisplay(cells[2]), '[Параметр]');
    assert.strictEqual(mxlCellDisplay(cells[3]), '');
    assert.strictEqual(mxlCellEditValue(cells[1]), 'Шаблон');
    assert.strictEqual(mxlCellEditValue(cells[2]), 'Параметр');
    assert.strictEqual(mxlCellEditValue(cells[3]), '');
  });

  test('createMxlEditorClient: один ready с sessionId, обработка host-сообщений и подписки', () => {
    type Handler = (message: MxlEditorHostMessage) => void;
    const handlers = new Map<string, Set<Handler>>();
    const sent: MxlEditorIncomingMessage[] = [];
    const transport: MxlEditorTransport = {
      on: (type, handler) => {
        const set = handlers.get(type) ?? new Set<Handler>();
        set.add(handler);
        handlers.set(type, set);
      },
      off: (type, handler) => {
        handlers.get(type)?.delete(handler);
      },
      send: (message) => { sent.push(message); },
    };
    const states: MxlEditorStateDto[] = [];
    const statuses: MxlEditorStatusMessage[] = [];
    let sessionId = 3;
    const client = createMxlEditorClient({
      transport,
      getSessionId: () => sessionId,
      onState: (state) => { states.push(state); },
      onStatus: (status) => { statuses.push(status); },
    });

    client.stop();
    client.start();
    client.start();
    assert.deepStrictEqual(sent, [{ type: 'ready', sessionId: 3 }]);
    const state = { sessionId: 4 } as unknown as MxlEditorStateDto;
    const onlyHandler = (type: string): Handler => {
      const set = handlers.get(type);
      assert.ok(set !== undefined);
      assert.strictEqual(set.size, 1);
      return [...set][0];
    };
    const stateHandler = onlyHandler('mxlEditorState');
    const statusHandler = onlyHandler('mxlEditorStatus');
    stateHandler({ type: 'mxlEditorState', state });
    stateHandler({ type: 'mxlEditorStatus', kind: 'info', message: 'не state' });
    assert.strictEqual(states.length, 1);
    assert.strictEqual(states[0], state);
    statusHandler({ type: 'mxlEditorStatus', kind: 'warning', message: 'Без issues' });
    statusHandler({
      type: 'mxlEditorStatus',
      kind: 'error',
      message: 'С issues',
      issues: [{ severity: 'error', message: 'Ошибка' }],
    });
    statusHandler({ type: 'mxlEditorState', state });
    assert.deepStrictEqual(statuses, [
      { kind: 'warning', message: 'Без issues' },
      { kind: 'error', message: 'С issues', issues: [{ severity: 'error', message: 'Ошибка' }] },
    ]);

    sessionId = 4;
    client.send({ type: 'undo' });
    client.send({ type: 'redo' });
    assert.deepStrictEqual(sent.slice(1), [
      { type: 'undo', sessionId: 4 },
      { type: 'redo', sessionId: 4 },
    ]);
    client.stop();
    client.stop();
    assert.strictEqual(handlers.get('mxlEditorState')?.size, 0);
    assert.strictEqual(handlers.get('mxlEditorStatus')?.size, 0);
    client.start();
    assert.deepStrictEqual(sent[sent.length - 1], { type: 'ready', sessionId: 4 });
  });
});
