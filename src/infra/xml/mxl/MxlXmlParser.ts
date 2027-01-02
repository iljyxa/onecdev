/**
 * Разбор Template.xml табличного документа в общую модель MXL и снимок
 * исходных блоков для сохранения неотредактированных/незнакомых узлов.
 * Работает через диапазоны `XmlUtils` без пересборки всего документа.
 */
import {
  findDirectElementEntries,
  findNestingAwareElementRange,
  unescapeXml,
} from '../XmlUtils';
import {
  MXL_AREA_TYPES,
  MXL_HORIZONTAL_ALIGNMENTS,
  MXL_VERTICAL_ALIGNMENTS,
  type MxlAreaType,
  type MxlBorderWidth,
  type MxlCanonicalAreaDefinition,
  type MxlCanonicalDefinition,
  type MxlFontDefinition,
  type MxlHorizontalAlignment,
  type MxlSheetCellDefinition,
  type MxlSheetRowDefinition,
  type MxlStyleDefinition,
  type MxlVerticalAlignment,
} from '../../../domain/mxl/MxlModel';

export interface XmlBlock {
  readonly tag: string;
  readonly start: number;
  readonly end: number;
  readonly selfClosing: boolean;
  readonly attrs: string;
  readonly inner: string;
  readonly raw: string;
}

export interface MxlFormatPaletteEntry {
  readonly index: number;
  readonly kind: 'width' | 'height' | 'cell';
  readonly raw: string;
  readonly block: XmlBlock;
  readonly styleName: string;
  readonly fillType: string;
  readonly width?: number;
  readonly height?: number;
  readonly style: MxlStyleDefinition;
}

export interface MxlFontPaletteEntry {
  readonly index: number;
  readonly name: string;
  readonly raw: string;
  readonly block: XmlBlock;
  readonly definition: MxlFontDefinition;
}

export interface MxlLinePaletteEntry {
  readonly index: number;
  readonly thickness: MxlBorderWidth;
  readonly raw: string;
  readonly block: XmlBlock;
}

export interface MxlCellSource {
  readonly col: number;
  /** Обёртка `<c>` с `<i>`; координаты относительно `MxlRowSource.rowBlock.inner`. */
  readonly wrapper: XmlBlock;
  /** Внутренний `<c>` ячейки; координаты относительно `wrapper.inner`. */
  readonly inner: XmlBlock;
  /** Исходная модель ячейки до применения merge (span/rowspan не входят в сравнение XML). */
  readonly cell: MxlSheetCellDefinition;
}

export interface MxlRowSource {
  readonly index: number;
  readonly raw: string;
  readonly block?: XmlBlock;
  readonly rowBlock?: XmlBlock;
  readonly cells: readonly MxlCellSource[];
  readonly row: MxlSheetRowDefinition;
}

export interface MxlNamedItemSource {
  readonly cells: boolean;
  readonly raw: string;
  readonly block: XmlBlock;
  readonly name?: string;
}

export interface MxlParsedSource {
  readonly xml: string;
  readonly lineEnding: string;
  readonly rootInner: string;
  readonly rootOpenEnd: number;
  readonly rootCloseStart: number;
  readonly rootSelfClosing: boolean;
  readonly entries: readonly { readonly tag: string; readonly block: XmlBlock }[];
  readonly columnsBlock: XmlBlock | undefined;
  readonly rows: readonly MxlRowSource[];
  readonly merges: readonly { readonly raw: string; readonly row: number; readonly col: number; readonly width: number; readonly height: number }[];
  readonly namedItems: readonly MxlNamedItemSource[];
  readonly fonts: readonly MxlFontPaletteEntry[];
  readonly lines: readonly MxlLinePaletteEntry[];
  readonly formats: readonly MxlFormatPaletteEntry[];
  readonly tagBlocks: ReadonlyMap<string, readonly XmlBlock[]>;
}

export interface MxlParsedDocument {
  readonly model: MxlCanonicalDefinition;
  readonly source: MxlParsedSource;
}

export function parseElementBlock(xml: string, start: number, end: number, tag: string): XmlBlock {
  const openEndIndex = xml.indexOf('>', start);
  const openTag = xml.slice(start, openEndIndex + 1);
  const selfClosing = openTag.endsWith('/>');
  const attrsEnd = selfClosing ? openEndIndex - 1 : openEndIndex;
  const attrs = xml.slice(start + tag.length + 1, attrsEnd).trim();
  if (selfClosing) {
    return { tag, start, end, selfClosing: true, attrs, inner: '', raw: xml.slice(start, end) };
  }
  const closeTag = `</${tag}>`;
  const closeStart = end - closeTag.length;
  return {
    tag,
    start,
    end,
    selfClosing: false,
    attrs,
    inner: xml.slice(openEndIndex + 1, closeStart),
    raw: xml.slice(start, end),
  };
}

export function directChildBlocks(block: XmlBlock): XmlBlock[] {
  return findDirectElementEntries(block.inner).map((entry) =>
    parseElementBlock(block.inner, entry.start, entry.end, entry.tag));
}

function childBlocks(block: XmlBlock, tag: string): XmlBlock[] {
  return directChildBlocks(block).filter((child) => child.tag === tag);
}

function firstChild(block: XmlBlock, tag: string): XmlBlock | undefined {
  return childBlocks(block, tag)[0];
}

function childText(block: XmlBlock, tag: string): string | undefined {
  const child = firstChild(block, tag);
  return child === undefined ? undefined : unescapeXml(child.inner.trim());
}

function parseNumberText(text: string | undefined, fallback: number): number {
  if (text === undefined || text.length === 0) { return fallback; }
  const value = Number(text);
  return Number.isFinite(value) ? value : fallback;
}

function parseOptionalInt(text: string | undefined): number | undefined {
  if (text === undefined || text.length === 0) { return undefined; }
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

function parseAttributes(attrs: string): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const match of attrs.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g)) {
    result[match[1]] = unescapeXml(match[2]);
  }
  return result;
}

function parseBoolean(value: string | undefined): boolean {
  return value === 'true';
}

export function parseMxlDocument(xml: string): MxlParsedDocument {
  const lineEnding = xml.includes('\r\n') ? '\r\n' : '\n';
  const rootRange = findNestingAwareElementRange(xml, 'document');
  if (rootRange === null) {
    throw new Error('MXL: не найден корневой элемент <document>.');
  }
  const rootSelfClosing = rootRange.closeStart === rootRange.openEnd;
  const rootInner = rootSelfClosing ? '' : xml.slice(rootRange.openEnd, rootRange.closeStart);
  const entries = findDirectElementEntries(rootInner).map((entry) => ({
    tag: entry.tag,
    block: parseElementBlock(rootInner, entry.start, entry.end, entry.tag),
  }));
  const blocksOf = (tag: string): XmlBlock[] =>
    entries.filter((entry) => entry.tag === tag).map((entry) => entry.block);
  const tagBlocks = new Map<string, XmlBlock[]>();
  for (const entry of entries) {
    const list = tagBlocks.get(entry.tag) ?? [];
    list.push(entry.block);
    tagBlocks.set(entry.tag, list);
  }

  const lines = parseLines(blocksOf('line'));
  const fonts = parseFonts(blocksOf('font'));
  const formats = parseFormats(blocksOf('format'), fonts, lines);
  const formatsByIndex = new Map(formats.map((format) => [format.index, format]));
  const columnsBlock = blocksOf('columns')[0];
  const columnsInfo = parseColumns(columnsBlock, formatsByIndex);
  const defaultFormatIndex = parseOptionalInt(
    firstTagInner(blocksOf('defaultFormatIndex')[0])
  );
  const defaultFormat = defaultFormatIndex === undefined ? undefined : formatsByIndex.get(defaultFormatIndex);
  const defaultWidth = defaultFormat?.kind === 'width' && defaultFormat.width !== undefined
    ? defaultFormat.width
    : firstWidthFormat(formats) ?? 10;

  const parsedRows = parseRows(blocksOf('rowsItem'), formatsByIndex);
  const merges = parseMerges(blocksOf('merge'));
  applyMerges(parsedRows, merges);
  const heightFromXml = parseOptionalInt(firstTagInner(blocksOf('height')[0]));
  const maxRowIndex = parsedRows.reduce((max, item) => Math.max(max, item.row.index), -1);
  const rowCount = Math.max(heightFromXml ?? 0, maxRowIndex + 1);
  const rows = buildSheetRows(parsedRows, rowCount);
  const namedItems = parseNamedItems(blocksOf('namedItem'));
  const areas = namedItems.flatMap((item) => item.area === undefined ? [] : [item.area]);
  const fontsMap = fontsToMap(fonts);
  const stylesMap = formatsToStyles(formats);

  const model: MxlCanonicalDefinition = {
    columns: columnsInfo.columns,
    defaultWidth,
    ...(Object.keys(columnsInfo.columnWidths).length > 0 ? { columnWidths: columnsInfo.columnWidths } : {}),
    ...(fontsMap !== undefined ? { fonts: fontsMap } : {}),
    ...(stylesMap !== undefined ? { styles: stylesMap } : {}),
    areas,
    sheet: { rows },
  };
  return {
    model,
    source: {
      xml,
      lineEnding,
      rootInner,
      rootOpenEnd: rootRange.openEnd,
      rootCloseStart: rootRange.closeStart,
      rootSelfClosing,
      entries,
      columnsBlock,
      rows: parsedRows,
      merges,
      namedItems: namedItems.map(({ cells, raw, block, name }) => ({ cells, raw, block, ...(name !== undefined ? { name } : {}) })),
      fonts,
      lines,
      formats,
      tagBlocks,
    },
  };
}

function firstTagInner(block: XmlBlock | undefined): string | undefined {
  return block === undefined ? undefined : block.inner.trim();
}

function firstWidthFormat(formats: readonly MxlFormatPaletteEntry[]): number | undefined {
  return formats.find((format) => format.kind === 'width' && format.width !== undefined)?.width;
}

function parseLines(blocks: readonly XmlBlock[]): MxlLinePaletteEntry[] {
  return blocks.map((block, index) => {
    const attrs = parseAttributes(block.attrs);
    const width = parseNumberText(attrs.width, 1);
    return {
      index,
      thickness: width <= 1 ? 'thin' : 'thick',
      raw: block.raw,
      block,
    };
  });
}

function fontName(index: number): string {
  return index === 0 ? 'default' : `font${String(index)}`;
}

function parseFonts(blocks: readonly XmlBlock[]): MxlFontPaletteEntry[] {
  return blocks.map((block, index) => {
    const attrs = parseAttributes(block.attrs);
    const definition: MxlFontDefinition = {
      ...(attrs.faceName !== undefined ? { face: attrs.faceName } : {}),
      ...(attrs.height !== undefined ? { size: parseNumberText(attrs.height, 10) } : {}),
      ...(parseBoolean(attrs.bold) ? { bold: true } : {}),
      ...(parseBoolean(attrs.italic) ? { italic: true } : {}),
      ...(parseBoolean(attrs.underline) ? { underline: true } : {}),
      ...(parseBoolean(attrs.strikeout) ? { strikeout: true } : {}),
    };
    return { index, name: fontName(index), raw: block.raw, block, definition };
  });
}

function parseFormats(
  blocks: readonly XmlBlock[],
  fonts: readonly MxlFontPaletteEntry[],
  lines: readonly MxlLinePaletteEntry[]
): MxlFormatPaletteEntry[] {
  const result: MxlFormatPaletteEntry[] = [];
  blocks.forEach((block, indexOffset) => {
    const index = indexOffset + 1;
    const children = directChildBlocks(block);
    const widthChild = children.find((child) => child.tag === 'width');
    const heightChild = children.find((child) => child.tag === 'height');
    if (widthChild !== undefined) {
      result.push({
        index,
        kind: 'width',
        raw: block.raw,
        block,
        styleName: '',
        fillType: '',
        style: {},
        width: parseNumberText(widthChild.inner.trim(), 0),
      });
      return;
    }
    if (heightChild !== undefined) {
      result.push({
        index,
        kind: 'height',
        raw: block.raw,
        block,
        styleName: '',
        fillType: '',
        style: {},
        height: parseNumberText(heightChild.inner.trim(), 0),
      });
      return;
    }
    const style = parseCellFormatStyle(children, fonts, lines);
    const fillType = childText(block, 'fillType') ?? '';
    result.push({
      index,
      kind: 'cell',
      raw: block.raw,
      block,
      styleName: `style${String(index)}`,
      fillType,
      style,
    });
  });
  return result;
}

function parseCellFormatStyle(
  children: readonly XmlBlock[],
  fonts: readonly MxlFontPaletteEntry[],
  lines: readonly MxlLinePaletteEntry[]
): MxlStyleDefinition {
  const style: {
    font?: string;
    align?: MxlHorizontalAlignment;
    valign?: MxlVerticalAlignment;
    border?: string;
    borderWidth?: MxlBorderWidth;
    wrap?: boolean;
    format?: string;
    color?: string;
    backColor?: string;
  } = {};
  const fontBlock = children.find((child) => child.tag === 'font');
  if (fontBlock !== undefined) {
    const fontIndex = parseOptionalInt(fontBlock.inner.trim());
    const font = fontIndex === undefined ? undefined : fonts[fontIndex];
    if (font !== undefined) {
      style.font = font.name;
    }
  }
  const sides: string[] = [];
  const borderTags = ['left', 'top', 'right', 'bottom'] as const;
  let thick = false;
  let hasBorder = false;
  for (const side of borderTags) {
    const border = children.find((child) => child.tag === `${side}Border`);
    if (border === undefined) { continue; }
    hasBorder = true;
    sides.push(side);
    // Индекс линии из палитры: толстая линия задаёт ширину рамки.
    const lineIndex = parseOptionalInt(border.inner.trim());
    const line = lineIndex === undefined ? undefined : lines[lineIndex];
    if (line?.thickness === 'thick') { thick = true; }
  }
  if (hasBorder) {
    style.border = sides.length === 4 ? 'all' : sides.join(',');
    style.borderWidth = thick ? 'thick' : 'thin';
  }
  const align = textOfChild(children, 'horizontalAlignment');
  if (align !== undefined) {
    const lower = align.toLowerCase();
    if ((MXL_HORIZONTAL_ALIGNMENTS as readonly string[]).includes(lower)) {
      style.align = lower as MxlHorizontalAlignment;
    }
  }
  const valign = textOfChild(children, 'verticalAlignment');
  if (valign !== undefined) {
    const lower = valign.toLowerCase();
    if ((MXL_VERTICAL_ALIGNMENTS as readonly string[]).includes(lower)) {
      style.valign = lower as MxlVerticalAlignment;
    }
  }
  if (textOfChild(children, 'textPlacement') === 'Wrap') {
    style.wrap = true;
  }
  const formatBlock = children.find((child) => child.tag === 'format');
  if (formatBlock !== undefined) {
    const content = readLocalizedContent(formatBlock);
    if (content.length > 0) { style.format = content; }
  }
  const color = textOfChild(children, 'textColor');
  if (color !== undefined && color.length > 0) { style.color = color; }
  const backColor = textOfChild(children, 'backColor');
  if (backColor !== undefined && backColor.length > 0) { style.backColor = backColor; }
  return style;
}

function textOfChild(children: readonly XmlBlock[], tag: string): string | undefined {
  const child = children.find((item) => item.tag === tag);
  if (child === undefined) { return undefined; }
  const text = unescapeXml(child.inner.trim());
  return text.length > 0 ? text : undefined;
}

function readLocalizedContent(block: XmlBlock): string {
  const items = childBlocks(block, 'v8:item');
  for (const item of items) {
    const content = childText(item, 'v8:content');
    if (content !== undefined) { return content; }
  }
  return childText(block, 'v8:content') ?? '';
}

function parseColumns(
  columnsBlock: XmlBlock | undefined,
  formatsByIndex: ReadonlyMap<number, MxlFormatPaletteEntry>
): { columns: number; columnWidths: Record<string, number | string> } {
  if (columnsBlock === undefined) {
    return { columns: 0, columnWidths: {} };
  }
  const columns = parseNumberText(childText(columnsBlock, 'size'), 0);
  const columnWidths: Record<string, number | string> = {};
  for (const item of childBlocks(columnsBlock, 'columnsItem')) {
    const index = parseOptionalInt(childText(item, 'index'));
    const column = firstChild(item, 'column');
    if (index === undefined || column === undefined) { continue; }
    const formatIndex = parseOptionalInt(childText(column, 'formatIndex'));
    const format = formatIndex === undefined ? undefined : formatsByIndex.get(formatIndex);
    if (format?.kind === 'width' && format.width !== undefined) {
      columnWidths[String(index + 1)] = format.width;
    }
  }
  return { columns, columnWidths };
}

interface ParsedRow {
  index: number;
  raw: string;
  block?: XmlBlock;
  rowBlock?: XmlBlock;
  cells: MxlCellSource[];
  row: MxlSheetRowDefinition;
}

function parseRows(
  blocks: readonly XmlBlock[],
  formatsByIndex: ReadonlyMap<number, MxlFormatPaletteEntry>
): ParsedRow[] {
  const result: ParsedRow[] = [];
  for (const block of blocks) {
    const index = parseOptionalInt(childText(block, 'index'));
    if (index === undefined || index < 0) { continue; }
    const rowBlock = firstChild(block, 'row');
    if (rowBlock === undefined) {
      result.push({ index, raw: block.raw, block, cells: [], row: { index, cells: [] } });
      continue;
    }
    const heightFormatIndex = parseOptionalInt(childText(rowBlock, 'formatIndex'));
    const heightFormat = heightFormatIndex === undefined ? undefined : formatsByIndex.get(heightFormatIndex);
    const height = heightFormat?.kind === 'height' && heightFormat.height !== undefined && heightFormat.height > 0
      ? heightFormat.height
      : undefined;
    const cells: MxlSheetCellDefinition[] = [];
    const sourceCells: MxlCellSource[] = [];
    let positional = 0;
    for (const wrapper of childBlocks(rowBlock, 'c')) {
      const iText = childText(wrapper, 'i');
      const colZero = parseOptionalInt(iText) ?? positional;
      positional += 1;
      const inner = firstChild(wrapper, 'c');
      if (inner === undefined) { continue; }
      const parsed = parseCell(inner, colZero + 1, formatsByIndex);
      cells.push(parsed);
      sourceCells.push({ col: colZero + 1, wrapper, inner, cell: parsed });
    }
    cells.sort((left, right) => left.col - right.col);
    sourceCells.sort((left, right) => left.col - right.col);
    result.push({
      index,
      raw: block.raw,
      block,
      rowBlock,
      cells: sourceCells,
      row: { index, ...(height !== undefined ? { height } : {}), cells },
    });
  }
  return result;
}

function parseCell(
  cellBlock: XmlBlock,
  col: number,
  formatsByIndex: ReadonlyMap<number, MxlFormatPaletteEntry>
): MxlSheetCellDefinition {
  const formatIndex = parseOptionalInt(childText(cellBlock, 'f'));
  const format = formatIndex === undefined ? undefined : formatsByIndex.get(formatIndex);
  const styleName = format?.kind === 'cell' ? format.styleName : undefined;
  const parameter = childText(cellBlock, 'parameter');
  const detail = childText(cellBlock, 'detailParameter');
  const tlBlock = firstChild(cellBlock, 'tl');
  const content = tlBlock === undefined ? '' : readLocalizedContent(tlBlock);
  const fillType = format?.kind === 'cell' && format.fillType.length > 0
    ? format.fillType
    : (parameter !== undefined && parameter.length > 0
      ? 'Parameter'
      : (/\[[^\]]+\]/.test(content) ? 'Template' : (content.length > 0 ? 'Text' : '')));
  const cell: {
    col: number;
    style?: string;
    param?: string;
    detail?: string;
    text?: string;
    template?: string;
  } = { col };
  if (styleName !== undefined) { cell.style = styleName; }
  if (parameter !== undefined && parameter.length > 0) { cell.param = parameter; }
  if (detail !== undefined && detail.length > 0) { cell.detail = detail; }
  if (content.length > 0) {
    if (fillType === 'Template') { cell.template = content; } else { cell.text = content; }
  }
  return cell;
}

function parseMerges(blocks: readonly XmlBlock[]): { raw: string; row: number; col: number; width: number; height: number }[] {
  const result: { raw: string; row: number; col: number; width: number; height: number }[] = [];
  for (const block of blocks) {
    const row = parseOptionalInt(childText(block, 'r'));
    const col = parseOptionalInt(childText(block, 'c'));
    const width = parseOptionalInt(childText(block, 'w'));
    if (row === undefined || col === undefined || width === undefined || row < 0 || col < 0) {
      continue;
    }
    const height = parseOptionalInt(childText(block, 'h')) ?? 0;
    result.push({ raw: block.raw, row, col, width: Math.max(0, width), height: Math.max(0, height) });
  }
  return result;
}

function applyMerges(rows: ParsedRow[], merges: readonly { row: number; col: number; width: number; height: number }[]): void {
  for (const merge of merges) {
    let targetRow = rows.find((item) => item.index === merge.row);
    if (targetRow === undefined) {
      targetRow = { index: merge.row, raw: '', cells: [], row: { index: merge.row, cells: [] } };
      rows.push(targetRow);
      rows.sort((left, right) => left.index - right.index);
    }
    const cells = [...targetRow.row.cells];
    const cellIndex = cells.findIndex((cell) => cell.col === merge.col + 1);
    const existing = cellIndex >= 0 ? cells[cellIndex] : { col: merge.col + 1 };
    const span = merge.width + 1;
    const rowspan = merge.height + 1;
    const updated: MxlSheetCellDefinition = {
      ...existing,
      ...(span > 1 ? { span } : {}),
      ...(rowspan > 1 ? { rowspan } : {}),
    };
    if (cellIndex >= 0) {
      cells[cellIndex] = updated;
    } else {
      cells.push(updated);
      cells.sort((left, right) => left.col - right.col);
    }
    targetRow.row = { ...targetRow.row, cells };
  }
}

function buildSheetRows(rows: readonly ParsedRow[], rowCount: number): MxlSheetRowDefinition[] {
  const byIndex = new Map<number, MxlSheetRowDefinition>();
  for (const row of rows) {
    byIndex.set(row.index, row.row);
  }
  const result: MxlSheetRowDefinition[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const row = byIndex.get(index);
    result.push(row ?? { index, cells: [] });
  }
  return result;
}

function parseAreaType(value: string | undefined): MxlAreaType {
  return value !== undefined && (MXL_AREA_TYPES as readonly string[]).includes(value)
    ? value as MxlAreaType
    : 'Rows';
}

function parseNamedItems(blocks: readonly XmlBlock[]): {
  cells: boolean;
  raw: string;
  block: XmlBlock;
  name?: string;
  area?: MxlCanonicalAreaDefinition;
}[] {
  return blocks.map((block) => {
    const isCells = /xsi:type\s*=\s*["']NamedItemCells["']/.test(block.attrs);
    if (!isCells) {
      return { cells: false, raw: block.raw, block };
    }
    const name = childText(block, 'name') ?? '';
    const areaBlock = firstChild(block, 'area');
    if (areaBlock === undefined) {
      return { cells: true, raw: block.raw, block, name, area: { name, type: 'Rows', beginRow: 0, endRow: -1, beginColumn: -1, endColumn: -1, rows: [] } };
    }
    const type = parseAreaType(childText(areaBlock, 'type'));
    const beginRow = parseOptionalInt(childText(areaBlock, 'beginRow')) ?? (type === 'Columns' ? -1 : 0);
    const endRow = parseOptionalInt(childText(areaBlock, 'endRow')) ?? -1;
    const beginColumn = parseOptionalInt(childText(areaBlock, 'beginColumn')) ?? (type === 'Rows' ? -1 : 0);
    const endColumn = parseOptionalInt(childText(areaBlock, 'endColumn')) ?? -1;
    return {
      cells: true,
      raw: block.raw,
      block,
      name,
      area: { name, type, beginRow, endRow, beginColumn, endColumn, rows: [] },
    };
  });
}

function fontsToMap(fonts: readonly MxlFontPaletteEntry[]): Record<string, MxlFontDefinition> | undefined {
  if (fonts.length === 0) { return undefined; }
  const map: Record<string, MxlFontDefinition> = {};
  for (const font of fonts) {
    map[font.name] = font.definition;
  }
  return map;
}

function formatsToStyles(formats: readonly MxlFormatPaletteEntry[]): Record<string, MxlStyleDefinition> | undefined {
  const map: Record<string, MxlStyleDefinition> = {};
  let hasStyles = false;
  for (const format of formats) {
    if (format.kind !== 'cell') { continue; }
    hasStyles = true;
    map[format.styleName] = format.style;
  }
  return hasStyles ? map : undefined;
}
