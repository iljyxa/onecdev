/**
 * Чистые операции визуального редактора MXL над канонической моделью
 * (полный лист `sheet` + именованные области с координатами). Модель общая
 * с MCP-DSL: результат сохраняется через `MxlTemplateService.compile`.
 */
import {
  MXL_AREA_TYPES,
  MXL_BORDER_WIDTHS,
  MXL_HORIZONTAL_ALIGNMENTS,
  MXL_VERTICAL_ALIGNMENTS,
  type MxlAreaDefinition,
  type MxlAreaType,
  type MxlCanonicalAreaDefinition,
  type MxlCanonicalDefinition,
  type MxlCellDefinition,
  type MxlCellInput,
  type MxlDefinition,
  type MxlFontDefinition,
  type MxlHorizontalAlignment,
  type MxlSheetDefinition,
  type MxlStyleDefinition,
  type MxlVerticalAlignment,
} from './MxlModel';
import type { MxlCellPropertyKey, MxlEditOperation } from './MxlEditorProtocol';

interface MutableCell {
  col: number;
  span?: number;
  rowspan?: number;
  style?: string;
  param?: string;
  detail?: string;
  text?: string;
  template?: string;
}
interface MutableRow {
  index: number;
  height?: number;
  rowStyle?: string;
  cells: MutableCell[];
}
interface MutableArea {
  name: string;
  type: MxlAreaType;
  beginRow: number;
  endRow: number;
  beginColumn: number;
  endColumn: number;
}

const STYLE_PROPERTIES: ReadonlySet<MxlCellPropertyKey> = new Set([
  'fontFace',
  'fontSize',
  'bold',
  'italic',
  'underline',
  'strikeout',
  'color',
  'align',
  'valign',
  'wrap',
  'border',
  'borderWidth',
  'backColor',
  'format',
]);

const FONT_PROPERTIES: ReadonlySet<MxlCellPropertyKey> = new Set([
  'fontFace',
  'fontSize',
  'bold',
  'italic',
  'underline',
  'strikeout',
]);

/** Приводит определение (включая legacy-форму без sheet) к канонической модели редактора. */
export function prepareEditorDefinition(definition: MxlDefinition): MxlCanonicalDefinition {
  const columns = definition.columns;
  if (!Number.isInteger(columns) || columns < 1) {
    throw new Error('MXL: количество колонок должно быть целым числом больше нуля.');
  }
  const rows = deriveSheetRows(definition);
  const areas = deriveEditorAreas(definition).map((area) => ({ ...area, rows: [] }));
  const result: {
    columns: number;
    defaultWidth: number;
    page?: number | string;
    columnWidths?: Readonly<Record<string, string | number>>;
    fonts?: Readonly<Record<string, MxlFontDefinition>>;
    styles?: Readonly<Record<string, MxlStyleDefinition>>;
    areas: readonly MxlCanonicalAreaDefinition[];
    sheet: MxlSheetDefinition;
  } = { columns, defaultWidth: definition.defaultWidth ?? 10, areas, sheet: { rows } };
  if (definition.page !== undefined) { result.page = definition.page; }
  if (definition.columnWidths !== undefined) { result.columnWidths = { ...definition.columnWidths }; }
  if (definition.fonts !== undefined) { result.fonts = { ...definition.fonts }; }
  if (definition.styles !== undefined) { result.styles = { ...definition.styles }; }
  return result;
}

/** Применяет операцию редактора; при некорректных аргументах бросает понятную ошибку. */
export function applyMxlEdit(definition: MxlDefinition, operation: MxlEditOperation): MxlCanonicalDefinition {
  const canonical = prepareEditorDefinition(definition);
  const rows = mutableRows(canonical);
  const areas = mutableAreas(canonical);
  switch (operation.kind) {
    case 'setCellText':
      setCellText(rows, operation.row, operation.col, operation.value);
      return finish(canonical, rows, areas);
    case 'setCellProperty': {
      const palettes = setCellProperty(canonical, rows, operation.row, operation.col, operation.property, operation.value);
      const next = palettes === undefined ? canonical : { ...canonical, fonts: palettes.fonts, styles: palettes.styles };
      return finish(next, rows, areas);
    }
    case 'merge':
      mergeCells(rows, canonical.columns, operation.row, operation.col, operation.rowSpan, operation.colSpan);
      return finish(canonical, rows, areas);
    case 'unmerge':
      unmergeCell(rows, operation.row, operation.col);
      return finish(canonical, rows, areas);
    case 'setColumnWidth':
      return setColumnWidth(canonical, operation.col, operation.width);
    case 'setRowHeight': {
      const index = requireIndex(operation.row, rows.length, 'Строка');
      const height = requirePositiveNumber(operation.height, 'Высота строки');
      rows[index] = { ...rows[index], height };
      return finish(canonical, rows, areas);
    }
    case 'addRow':
      addRow(rows, areas, operation.afterRow);
      return finish(canonical, rows, areas);
    case 'removeRow':
      removeRow(rows, areas, operation.row);
      return finish(canonical, rows, areas);
    case 'addArea':
      areas.push(validatedArea({
        name: operation.name,
        type: operation.areaType,
        beginRow: operation.beginRow,
        endRow: operation.endRow,
        beginColumn: operation.beginColumn,
        endColumn: operation.endColumn,
      }, rows.length, canonical.columns));
      assertUniqueAreaName(areas, areas.length - 1);
      return finish(canonical, rows, areas);
    case 'updateArea': {
      const index = requireIndex(operation.index, areas.length, 'Область');
      const current = areas[index];
      const merged = validatedArea({
        name: operation.name ?? current.name,
        type: operation.areaType ?? current.type,
        beginRow: operation.beginRow ?? current.beginRow,
        endRow: operation.endRow ?? current.endRow,
        beginColumn: operation.beginColumn ?? current.beginColumn,
        endColumn: operation.endColumn ?? current.endColumn,
      }, rows.length, canonical.columns);
      areas[index] = merged;
      assertUniqueAreaName(areas, index);
      return finish(canonical, rows, areas);
    }
    case 'removeArea': {
      const index = requireIndex(operation.index, areas.length, 'Область');
      areas.splice(index, 1);
      return finish(canonical, rows, areas);
    }
    default:
      throw new Error('MXL: неизвестная операция редактирования.');
  }
}

// ─── Нормализация модели ────────────────────────────────────────────────────

function deriveSheetRows(definition: MxlDefinition): MutableRow[] {
  if (definition.sheet !== undefined) {
    const byIndex = new Map<number, MutableRow>();
    let maxIndex = -1;
    for (const row of definition.sheet.rows) {
      const index = Number.isInteger(row.index) && row.index >= 0 ? row.index : 0;
      maxIndex = Math.max(maxIndex, index);
      byIndex.set(index, toMutableRow(index, row.height, row.rowStyle, row.cells));
    }
    const rows: MutableRow[] = [];
    for (let index = 0; index <= maxIndex; index += 1) {
      rows.push(byIndex.get(index) ?? { index, cells: [] });
    }
    rows.forEach((row, index) => { row.index = index; });
    return rows;
  }
  const rows: MutableRow[] = [];
  for (const area of definition.areas) {
    for (const row of area.rows ?? []) {
      const count = row.empty ?? 1;
      for (let emptyIndex = 0; emptyIndex < count; emptyIndex += 1) {
        const cells = emptyIndex === 0 ? normalizeCells(row.cells ?? []) : [];
        rows.push({
          index: rows.length,
          ...(row.height !== undefined ? { height: row.height } : {}),
          ...(row.rowStyle !== undefined ? { rowStyle: row.rowStyle } : {}),
          cells,
        });
      }
    }
  }
  return rows;
}

function toMutableRow(
  index: number,
  height: number | undefined,
  rowStyle: string | undefined,
  cells: readonly MxlCellDefinition[]
): MutableRow {
  return {
    index,
    ...(height !== undefined ? { height } : {}),
    ...(rowStyle !== undefined ? { rowStyle } : {}),
    cells: normalizeCells(cells),
  };
}

function normalizeCells(cells: readonly MxlCellInput[]): MutableCell[] {
  const result: MutableCell[] = [];
  cells.forEach((cell, index) => {
    if (typeof cell === 'string') {
      result.push({ col: index + 1, text: cell });
      return;
    }
    result.push({ ...cell, col: cell.col ?? index + 1 });
  });
  return result.sort((left, right) => left.col - right.col);
}

function deriveEditorAreas(definition: MxlDefinition): MutableArea[] {
  const hasExplicit = definition.areas.some((area) =>
    area.type !== undefined ||
    area.beginRow !== undefined ||
    area.endRow !== undefined ||
    area.beginColumn !== undefined ||
    area.endColumn !== undefined);
  if (!hasExplicit) {
    let cursor = 0;
    return definition.areas.map((area) => {
      const count = (area.rows ?? []).reduce((sum, row) => sum + (row.empty ?? 1), 0);
      const beginRow = cursor;
      const endRow = cursor + count - 1;
      cursor += count;
      return { name: area.name, type: 'Rows', beginRow, endRow, beginColumn: -1, endColumn: -1 };
    });
  }
  return definition.areas.map((area) => normalizeArea(area));
}

function normalizeArea(area: MxlAreaDefinition): MutableArea {
  const type = area.type ?? 'Rows';
  if (type === 'Columns') {
    return {
      name: area.name,
      type,
      beginRow: -1,
      endRow: -1,
      beginColumn: area.beginColumn ?? 0,
      endColumn: area.endColumn ?? -1,
    };
  }
  if (type === 'Rectangle') {
    return {
      name: area.name,
      type,
      beginRow: area.beginRow ?? 0,
      endRow: area.endRow ?? -1,
      beginColumn: area.beginColumn ?? 0,
      endColumn: area.endColumn ?? -1,
    };
  }
  return {
    name: area.name,
    type: 'Rows',
    beginRow: area.beginRow ?? 0,
    endRow: area.endRow ?? -1,
    beginColumn: -1,
    endColumn: -1,
  };
}

// ─── Операции над ячейками ──────────────────────────────────────────────────

function setCellText(rows: MutableRow[], rowIndex: number, col: number, value: string): void {
  const row = rows[requireIndex(rowIndex, rows.length, 'Строка')];
  requireColumn(col);
  const cell = ensureCell(row, col);
  const text = value;
  if (cell.template !== undefined && cell.text === undefined) {
    setField(cell, 'template', text);
    return;
  }
  if (cell.param !== undefined && cell.text === undefined && cell.template === undefined) {
    setField(cell, 'param', text);
    return;
  }
  setField(cell, 'text', text);
  if (text.length > 0) {
    delete cell.template;
  }
}

function setField(cell: MutableCell, key: 'text' | 'template' | 'param' | 'detail', value: string): void {
  if (value.length === 0) {
    Reflect.deleteProperty(cell, key);
  } else {
    cell[key] = value;
  }
}

interface PaletteUpdate {
  readonly fonts: Record<string, MxlFontDefinition>;
  readonly styles: Record<string, MxlStyleDefinition>;
}

function setCellProperty(
  definition: MxlDefinition,
  rows: MutableRow[],
  rowIndex: number,
  col: number,
  property: MxlCellPropertyKey,
  value: string | number | boolean | null
): PaletteUpdate | undefined {
  const row = rows[requireIndex(rowIndex, rows.length, 'Строка')];
  requireColumn(col);
  const cell = ensureCell(row, col);
  if (property === 'text' || property === 'param' || property === 'detail' || property === 'template') {
    const text = value === null ? '' : requireString(value, 'Значение свойства');
    setField(cell, property, text);
    if (property === 'text' && text.length > 0) {
      delete cell.template;
    }
    if (property === 'template' && text.length > 0) {
      delete cell.text;
    }
    return undefined;
  }
  if (property === 'span' || property === 'rowspan') {
    const size = value === null || value === ''
      ? 1
      : requirePositiveInteger(value, property === 'span' ? 'Объединение по колонкам' : 'Объединение по строкам');
    if (property === 'span') {
      if (size > 1) { cell.span = size; } else { delete cell.span; }
    } else if (size > 1) {
      cell.rowspan = size;
    } else {
      delete cell.rowspan;
    }
    return undefined;
  }
  if (!STYLE_PROPERTIES.has(property)) {
    throw new Error(`MXL: неизвестное свойство ячейки «${property}».`);
  }
  return applyStyleProperty(definition, cell, property, value);
}

function applyStyleProperty(
  definition: MxlDefinition,
  cell: MutableCell,
  property: MxlCellPropertyKey,
  value: string | number | boolean | null
): PaletteUpdate | undefined {
  const baseStyleName = cell.style;
  const baseStyle: Record<string, unknown> = baseStyleName !== undefined
    ? { ...(definition.styles?.[baseStyleName] ?? {}) }
    : {};
  const baseFontName = typeof baseStyle.font === 'string' ? baseStyle.font : undefined;
  const baseFont: Record<string, unknown> = baseFontName !== undefined
    ? { ...(definition.fonts?.[baseFontName] ?? {}) }
    : {};
  const nextFont: Record<string, unknown> = { ...baseFont };
  const nextStyle: Record<string, unknown> = { ...baseStyle };

  if (FONT_PROPERTIES.has(property)) {
    applyFontProperty(nextFont, property, value);
    if (recordsEqual(nextFont, baseFont)) {
      return undefined;
    }
    const fonts = { ...definition.fonts };
    const fontName = nextUniqueName(fonts, 'font');
    fonts[fontName] = compactFont(nextFont);
    nextStyle.font = fontName;
    const styles = { ...definition.styles };
    const styleName = nextUniqueName(styles, 'style');
    styles[styleName] = compactStyle(nextStyle);
    cell.style = styleName;
    return { fonts, styles };
  }

  applyStyleValue(nextStyle, property, value);
  if (recordsEqual(nextStyle, baseStyle)) {
    return undefined;
  }
  const styles = { ...definition.styles };
  if (Object.keys(nextStyle).length === 0) {
    delete cell.style;
    return { fonts: { ...definition.fonts }, styles };
  }
  const styleName = nextUniqueName(styles, 'style');
  styles[styleName] = compactStyle(nextStyle);
  cell.style = styleName;
  return { fonts: { ...definition.fonts }, styles };
}

function applyFontProperty(
  font: Record<string, unknown>,
  property: MxlCellPropertyKey,
  value: string | number | boolean | null
): void {
  const removeOrSet = (key: string, next: unknown): void => {
    if (next === undefined || next === null || next === '') {
      Reflect.deleteProperty(font, key);
    } else {
      font[key] = next;
    }
  };
  switch (property) {
    case 'fontFace':
      removeOrSet('face', value === null ? '' : requireString(value, 'Шрифт').trim());
      return;
    case 'fontSize': {
      if (value === null || value === '') {
        delete font.size;
        return;
      }
      if (typeof value === 'boolean') {
        throw new Error('MXL: Размер шрифта должно быть положительным числом.');
      }
      font.size = requirePositiveNumber(typeof value === 'string' ? Number(value) : value, 'Размер шрифта');
      return;
    }
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strikeout': {
      const flag = value === null ? false : requireBoolean(value, 'Признак шрифта');
      if (flag) { font[property] = true; } else { Reflect.deleteProperty(font, property); }
      return;
    }
  }
}

function applyStyleValue(
  style: Record<string, unknown>,
  property: MxlCellPropertyKey,
  value: string | number | boolean | null
): void {
  switch (property) {
    case 'color':
    case 'backColor':
    case 'format': {
      const text = value === null ? '' : requireString(value, 'Значение свойства').trim();
      if (text.length === 0) { Reflect.deleteProperty(style, property); } else { style[property] = text; }
      return;
    }
    case 'align': {
      const text = value === null ? '' : requireString(value, 'Выравнивание');
      if (text.length === 0) { delete style.align; return; }
      if (!(MXL_HORIZONTAL_ALIGNMENTS as readonly string[]).includes(text)) {
        throw new Error(`MXL: недопустимое горизонтальное выравнивание «${text}».`);
      }
      style.align = text;
      return;
    }
    case 'valign': {
      const text = value === null ? '' : requireString(value, 'Вертикальное выравнивание');
      if (text.length === 0) { delete style.valign; return; }
      if (!(MXL_VERTICAL_ALIGNMENTS as readonly string[]).includes(text)) {
        throw new Error(`MXL: недопустимое вертикальное выравнивание «${text}».`);
      }
      style.valign = text;
      return;
    }
    case 'borderWidth': {
      const text = value === null ? '' : requireString(value, 'Толщина рамки');
      if (text.length === 0) { delete style.borderWidth; return; }
      if (!(MXL_BORDER_WIDTHS as readonly string[]).includes(text)) {
        throw new Error(`MXL: недопустимая толщина рамки «${text}».`);
      }
      style.borderWidth = text;
      return;
    }
    case 'border': {
      const text = value === null ? '' : requireString(value, 'Рамка').trim();
      if (text.length === 0 || text === 'none') { delete style.border; } else { style.border = text; }
      return;
    }
    case 'wrap': {
      const flag = value === null ? false : requireBoolean(value, 'Перенос текста');
      if (flag) { style.wrap = true; } else { delete style.wrap; }
      return;
    }
  }
}

function compactFont(font: Record<string, unknown>): MxlFontDefinition {
  return {
    ...(typeof font.face === 'string' ? { face: font.face } : {}),
    ...(typeof font.size === 'number' ? { size: font.size } : {}),
    ...(font.bold === true ? { bold: true } : {}),
    ...(font.italic === true ? { italic: true } : {}),
    ...(font.underline === true ? { underline: true } : {}),
    ...(font.strikeout === true ? { strikeout: true } : {}),
  };
}

function compactStyle(style: Record<string, unknown>): MxlStyleDefinition {
  const result: {
    font?: string;
    align?: MxlHorizontalAlignment;
    valign?: MxlVerticalAlignment;
    border?: string;
    borderWidth?: 'thin' | 'thick';
    wrap?: boolean;
    format?: string;
    color?: string;
    backColor?: string;
  } = {};
  if (typeof style.font === 'string') { result.font = style.font; }
  if (typeof style.align === 'string') { result.align = style.align as MxlHorizontalAlignment; }
  if (typeof style.valign === 'string') { result.valign = style.valign as MxlVerticalAlignment; }
  if (typeof style.border === 'string') { result.border = style.border; }
  if (style.borderWidth === 'thin' || style.borderWidth === 'thick') { result.borderWidth = style.borderWidth; }
  if (style.wrap === true) { result.wrap = true; }
  if (typeof style.format === 'string') { result.format = style.format; }
  if (typeof style.color === 'string') { result.color = style.color; }
  if (typeof style.backColor === 'string') { result.backColor = style.backColor; }
  return result;
}

function nextUniqueName(palette: Readonly<Record<string, unknown>>, prefix: string): string {
  let index = Object.keys(palette).length + 1;
  while (`${prefix}${String(index)}` in palette) {
    index += 1;
  }
  return `${prefix}${String(index)}`;
}

function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) { return false; }
  return leftKeys.every((key) => left[key] === right[key]);
}

function ensureCell(row: MutableRow, col: number): MutableCell {
  const existing = row.cells.find((cell) => cell.col === col);
  if (existing) { return existing; }
  const created: MutableCell = { col };
  row.cells.push(created);
  row.cells.sort((left, right) => left.col - right.col);
  return created;
}

// ─── Объединение ячеек ──────────────────────────────────────────────────────

function mergeCells(
  rows: MutableRow[],
  columns: number,
  rowIndex: number,
  col: number,
  rowSpan: number,
  colSpan: number
): void {
  const row = rows[requireIndex(rowIndex, rows.length, 'Строка')];
  requireColumn(col);
  const rSpan = requirePositiveInteger(rowSpan, 'Объединение по строкам');
  const cSpan = requirePositiveInteger(colSpan, 'Объединение по колонкам');
  if (rSpan === 1 && cSpan === 1) {
    throw new Error('MXL: для объединения нужен диапазон больше одной ячейки.');
  }
  if (col + cSpan - 1 > columns) {
    throw new Error('MXL: объединение выходит за границу колонок макета.');
  }
  if (rowIndex + rSpan > rows.length) {
    throw new Error('MXL: объединение выходит за границу строк макета.');
  }
  for (let r = rowIndex; r < rowIndex + rSpan; r += 1) {
    for (const cell of rows[r].cells) {
      const cellCol = cell.col;
      if (cellCol < col || cellCol >= col + cSpan) { continue; }
      delete cell.span;
      delete cell.rowspan;
    }
  }
  const topLeft = ensureCell(row, col);
  if (cSpan > 1) { topLeft.span = cSpan; } else { delete topLeft.span; }
  if (rSpan > 1) { topLeft.rowspan = rSpan; } else { delete topLeft.rowspan; }
}

function unmergeCell(rows: MutableRow[], rowIndex: number, col: number): void {
  const row = rows[requireIndex(rowIndex, rows.length, 'Строка')];
  requireColumn(col);
  const cell = row.cells.find((item) => item.col === col);
  if (!cell) { return; }
  delete cell.span;
  delete cell.rowspan;
}

// ─── Размеры, строки и области ──────────────────────────────────────────────

function setColumnWidth(definition: MxlCanonicalDefinition, col: number, width: number): MxlCanonicalDefinition {
  requireColumn(col);
  if (col > definition.columns) {
    throw new Error(`MXL: колонка ${String(col)} вне диапазона ${String(definition.columns)}.`);
  }
  const value = requirePositiveNumber(width, 'Ширина колонки');
  const widths: Record<string, string | number> = {};
  for (const [spec, raw] of Object.entries(definition.columnWidths ?? {})) {
    for (const column of parseColumnSpec(spec)) {
      widths[String(column)] = raw;
    }
  }
  widths[String(col)] = value;
  return { ...definition, columnWidths: widths };
}

function parseColumnSpec(spec: string): number[] {
  const values: number[] = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    const range = /^(\d+)(?:-(\d+))?$/.exec(trimmed);
    if (!range) { continue; }
    const start = Number(range[1]);
    const endText = range.at(2);
    const end = endText !== undefined ? Number(endText) : start;
    for (let col = start; col <= end; col += 1) {
      if (col > 0) { values.push(col); }
    }
  }
  return values;
}

function addRow(rows: MutableRow[], areas: MutableArea[], afterRow: number): void {
  if (!Number.isInteger(afterRow) || afterRow < -1 || afterRow >= rows.length) {
    throw new Error('MXL: недопустимая позиция вставки строки.');
  }
  const insertAt = afterRow + 1;
  for (const row of rows) {
    for (const cell of row.cells) {
      if (cell.rowspan !== undefined && cell.rowspan > 1 && row.index < insertAt && insertAt < row.index + cell.rowspan) {
        cell.rowspan += 1;
      }
    }
  }
  rows.splice(insertAt, 0, { index: insertAt, cells: [] });
  rows.forEach((row, index) => { row.index = index; });
  for (const area of areas) {
    if (area.type === 'Columns' || area.beginRow < 0) { continue; }
    if (area.beginRow >= insertAt) {
      area.beginRow += 1;
      if (area.endRow !== -1) { area.endRow += 1; }
    } else if (area.endRow !== -1 && area.endRow >= insertAt) {
      area.endRow += 1;
    }
  }
}

function removeRow(rows: MutableRow[], areas: MutableArea[], rowIndex: number): void {
  const index = requireIndex(rowIndex, rows.length, 'Строка');
  for (const row of rows) {
    if (row.index >= index) { continue; }
    for (const cell of row.cells) {
      if (cell.rowspan !== undefined && cell.rowspan > 1 && row.index + cell.rowspan > index) {
        if (cell.rowspan - 1 > 1) { cell.rowspan -= 1; } else { delete cell.rowspan; }
      }
    }
  }
  rows.splice(index, 1);
  rows.forEach((row, position) => { row.index = position; });
  const remaining: MutableArea[] = [];
  for (const area of areas) {
    if (area.type === 'Columns' || area.beginRow < 0) {
      remaining.push(area);
      continue;
    }
    if (area.endRow === -1) {
      if (area.beginRow > index) { area.beginRow -= 1; }
      if (rows.length === 0 || area.beginRow >= rows.length) { continue; }
      remaining.push(area);
      continue;
    }
    if (area.beginRow === index && area.endRow === index) { continue; }
    if (area.beginRow > index) { area.beginRow -= 1; }
    if (area.endRow >= index) { area.endRow -= 1; }
    if (rows.length === 0 || area.beginRow >= rows.length || area.endRow < area.beginRow) { continue; }
    remaining.push(area);
  }
  areas.splice(0, areas.length, ...remaining);
}

interface AreaInput {
  readonly name: string;
  readonly type: MxlAreaType;
  readonly beginRow?: number;
  readonly endRow?: number;
  readonly beginColumn?: number;
  readonly endColumn?: number;
}

function validatedArea(input: AreaInput, rowCount: number, columns: number): MutableArea {
  const name = input.name.trim();
  if (name.length === 0) {
    throw new Error('MXL: имя области не может быть пустым.');
  }
  if (!(MXL_AREA_TYPES as readonly string[]).includes(input.type)) {
    throw new Error(`MXL: недопустимый тип области «${input.type}».`);
  }
  if (input.type === 'Columns') {
    const beginColumn = input.beginColumn ?? 0;
    const endColumn = input.endColumn ?? -1;
    validateRange(beginColumn, endColumn, columns, 'Колонки области');
    return { name, type: 'Columns', beginRow: -1, endRow: -1, beginColumn, endColumn };
  }
  const beginRow = input.beginRow ?? 0;
  const endRow = input.endRow ?? -1;
  validateRange(beginRow, endRow, rowCount, 'Строки области');
  if (input.type === 'Rectangle') {
    const beginColumn = input.beginColumn ?? 0;
    const endColumn = input.endColumn ?? -1;
    validateRange(beginColumn, endColumn, columns, 'Колонки области');
    return { name, type: 'Rectangle', beginRow, endRow, beginColumn, endColumn };
  }
  return { name, type: 'Rows', beginRow, endRow, beginColumn: -1, endColumn: -1 };
}

function validateRange(begin: number, end: number, limit: number, label: string): void {
  if (limit <= 0) {
    throw new Error(`MXL: ${label} недоступны — макет пуст.`);
  }
  if (!Number.isInteger(begin) || begin < 0 || begin >= limit) {
    throw new Error(`MXL: ${label}: начало ${String(begin)} вне диапазона 0..${String(limit - 1)}.`);
  }
  if (!Number.isInteger(end) || end < -1) {
    throw new Error(`MXL: ${label}: конец ${String(end)} указан неверно.`);
  }
  if (end !== -1 && (end < begin || end >= limit)) {
    throw new Error(`MXL: ${label}: конец ${String(end)} вне диапазона.`);
  }
}

function assertUniqueAreaName(areas: readonly MutableArea[], currentIndex: number): void {
  const name = areas[currentIndex].name;
  const duplicate = areas.some((area, index) => index !== currentIndex && area.name === name);
  if (duplicate) {
    throw new Error(`MXL: область с именем «${name}» уже существует.`);
  }
}

// ─── Сборка результата и валидация значений ─────────────────────────────────

function mutableRows(definition: MxlCanonicalDefinition): MutableRow[] {
  return definition.sheet.rows.map((row) => toMutableRow(row.index, row.height, row.rowStyle, row.cells));
}

function mutableAreas(definition: MxlDefinition): MutableArea[] {
  return definition.areas.map((area) => normalizeArea(area));
}

function finish(
  definition: MxlCanonicalDefinition,
  rows: MutableRow[],
  areas: MutableArea[]
): MxlCanonicalDefinition {
  return {
    ...definition,
    areas: areas.map((area) => ({ ...area, rows: [] })),
    sheet: { rows },
  };
}

function requireIndex(value: number, length: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value >= length) {
    throw new Error(`MXL: ${label} ${String(value)} вне диапазона.`);
  }
  return value;
}

function requireColumn(col: number): void {
  if (!Number.isInteger(col) || col < 1) {
    throw new Error(`MXL: недопустимый номер колонки ${String(col)}.`);
  }
}

function requireString(value: string | number | boolean, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`MXL: ${label} должно быть строкой.`);
  }
  return value;
}

function requireBoolean(value: string | number | boolean, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`MXL: ${label} должно быть логическим значением.`);
  }
  return value;
}

function requirePositiveNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`MXL: ${label} должно быть положительным числом.`);
  }
  return value;
}

function requirePositiveInteger(value: string | number | boolean, label: string): number {
  if (typeof value === 'boolean') {
    throw new Error(`MXL: ${label} должно быть целым числом больше нуля.`);
  }
  const parsed = typeof value === 'string' ? Number(value) : value;
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`MXL: ${label} должно быть целым числом больше нуля.`);
  }
  return parsed;
}
