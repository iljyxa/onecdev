/**
 * Чистая геометрия и отрисовка сетки визуального редактора MXL: раскладка
 * колонок/строк, виртуальное окно, плейсхолдеры пустых ячеек и CSS-стили.
 */
import type {
  MxlCellDefinition,
  MxlDefinition,
  MxlSheetCellDefinition,
  MxlSheetRowDefinition,
  MxlStyleDefinition,
} from './MxlModel';

export const MXL_EDITOR_DEFAULT_COLUMN_WIDTH = 10;
export const MXL_EDITOR_COLUMN_SCALE = 8;
export const MXL_EDITOR_DEFAULT_ROW_HEIGHT = 22;
export const MXL_EDITOR_OVERSCAN_ROWS = 3;
export const MXL_EDITOR_OVERSCAN_COLS = 1;

export interface MxlGridCell {
  readonly rowIndex: number;
  readonly col: number;
  readonly cell: MxlSheetCellDefinition | undefined;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface MxlGridMergeAnchor {
  readonly rowIndex: number;
  readonly col: number;
  readonly cell: MxlSheetCellDefinition;
  readonly span: number;
  readonly rowspan: number;
  readonly lastCol: number;
  readonly lastRowIndex: number;
}

export interface MxlEditorGridLayout {
  readonly columns: number;
  readonly rows: readonly MxlSheetRowDefinition[];
  readonly columnWidths: readonly number[];
  readonly columnOffsets: readonly number[];
  readonly rowHeights: readonly number[];
  readonly rowOffsets: readonly number[];
  readonly totalWidth: number;
  readonly totalHeight: number;
  /** Якоря merge с rowspan, сгруппированные по покрываемым строкам: быстрый поиск пересечения при прокрутке. */
  readonly rowspanAnchorsByRow: ReadonlyMap<number, readonly MxlGridMergeAnchor[]>;
}

export function buildMxlEditorGridLayout(definition: MxlDefinition): MxlEditorGridLayout {
  const columns = definition.columns;
  const rows = definition.sheet?.rows ?? [];
  const defaultWidth = definition.defaultWidth ?? MXL_EDITOR_DEFAULT_COLUMN_WIDTH;
  const rawWidths = new Array<number>(columns).fill(defaultWidth);
  for (const [spec, raw] of Object.entries(definition.columnWidths ?? {})) {
    const width = resolveWidth(raw, defaultWidth);
    for (const col of parseColumnSpec(spec)) {
      if (col >= 1 && col <= columns) {
        rawWidths[col - 1] = width;
      }
    }
  }
  const columnWidths = rawWidths.map((width) => Math.max(32, Math.round(width * MXL_EDITOR_COLUMN_SCALE)));
  const columnOffsets = prefixOffsets(columnWidths);
  const rowHeights = rows.map((row) =>
    row.height !== undefined && row.height > 0 ? Math.round(row.height) : MXL_EDITOR_DEFAULT_ROW_HEIGHT);
  const rowOffsets = prefixOffsets(rowHeights);
  const rowspanAnchorsByRow = new Map<number, MxlGridMergeAnchor[]>();
  rows.forEach((row, rowIndex) => {
    for (const cell of row.cells) {
      const span = cell.span !== undefined && cell.span > 1 ? cell.span : 1;
      const rowspan = cell.rowspan !== undefined && cell.rowspan > 1 ? cell.rowspan : 1;
      if ((span === 1 && rowspan === 1) || cell.col < 1 || cell.col > columns) {
        continue;
      }
      const lastRowIndex = Math.min(rows.length, rowIndex + rowspan) - 1;
      if (lastRowIndex <= rowIndex) {
        continue;
      }
      const anchor: MxlGridMergeAnchor = {
        rowIndex,
        col: cell.col,
        cell,
        span,
        rowspan,
        lastCol: Math.min(columns, cell.col + span - 1),
        lastRowIndex,
      };
      for (let coveredRow = rowIndex + 1; coveredRow <= lastRowIndex; coveredRow += 1) {
        const bucket = rowspanAnchorsByRow.get(coveredRow);
        if (bucket === undefined) {
          rowspanAnchorsByRow.set(coveredRow, [anchor]);
        } else {
          bucket.push(anchor);
        }
      }
    }
  });
  return {
    columns,
    rows,
    columnWidths,
    columnOffsets,
    rowHeights,
    rowOffsets,
    totalWidth: columnOffsets[columnOffsets.length - 1],
    totalHeight: rowOffsets[rowOffsets.length - 1],
    rowspanAnchorsByRow,
  };
}

export function computeMxlVisibleCells(
  layout: MxlEditorGridLayout,
  scrollTop: number,
  scrollLeft: number,
  viewportWidth: number,
  viewportHeight: number
): MxlGridCell[] {
  if (layout.rows.length === 0 || layout.columns === 0) {
    return [];
  }
  const rowStart = Math.max(
    0,
    findIndexAtOffset(layout.rowOffsets, scrollTop) - MXL_EDITOR_OVERSCAN_ROWS
  );
  const rowEnd = Math.min(
    layout.rows.length - 1,
    findIndexAtOffset(layout.rowOffsets, scrollTop + viewportHeight) + MXL_EDITOR_OVERSCAN_ROWS
  );
  const colStart = Math.max(
    0,
    findIndexAtOffset(layout.columnOffsets, scrollLeft) - MXL_EDITOR_OVERSCAN_COLS
  );
  const colEnd = Math.min(
    layout.columns - 1,
    findIndexAtOffset(layout.columnOffsets, scrollLeft + viewportWidth) + MXL_EDITOR_OVERSCAN_COLS
  );
  const firstVisibleCol = colStart + 1;
  const lastVisibleCol = colEnd + 1;
  const candidates: MxlGridMergeAnchor[] = [];
  const crossing = layout.rowspanAnchorsByRow.get(rowStart);
  if (crossing !== undefined) {
    candidates.push(...crossing);
  }
  for (let rowIndex = rowStart; rowIndex <= rowEnd; rowIndex += 1) {
    const row = layout.rows[rowIndex];
    for (const cell of row.cells) {
      if (cell.col < 1 || cell.col > layout.columns) {
        continue;
      }
      const span = cell.span !== undefined && cell.span > 1 ? cell.span : 1;
      const rowspan = cell.rowspan !== undefined && cell.rowspan > 1 ? cell.rowspan : 1;
      const lastRowIndex = Math.min(layout.rows.length, rowIndex + rowspan) - 1;
      candidates.push({
        rowIndex,
        col: cell.col,
        cell,
        span,
        rowspan,
        lastCol: Math.min(layout.columns, cell.col + span - 1),
        lastRowIndex,
      });
    }
  }
  // Покрытие считаем только в окрестности видимых строк/колонок, включая
  // видимую часть merge-якорей, начавшихся выше окна прокрутки.
  const covered = new Set<string>();
  for (const anchor of candidates) {
    if (anchor.span === 1 && anchor.rowspan === 1) {
      continue;
    }
    const firstRow = Math.max(rowStart, anchor.rowIndex);
    const lastRow = Math.min(rowEnd, anchor.lastRowIndex);
    const firstCol = Math.max(firstVisibleCol, anchor.col);
    const lastCol = Math.min(lastVisibleCol, anchor.lastCol);
    for (let r = firstRow; r <= lastRow; r += 1) {
      for (let c = firstCol; c <= lastCol; c += 1) {
        if (r !== anchor.rowIndex || c !== anchor.col) {
          covered.add(cellKey(r, c));
        }
      }
    }
  }
  const actualByKey = new Map<string, MxlGridCell>();
  for (const anchor of candidates) {
    if (covered.has(cellKey(anchor.rowIndex, anchor.col))) {
      continue;
    }
    if (anchor.lastCol < firstVisibleCol || anchor.col > lastVisibleCol) {
      continue;
    }
    const rowEndIndex = Math.min(layout.rows.length, anchor.rowIndex + anchor.rowspan);
    const top = layout.rowOffsets[anchor.rowIndex];
    actualByKey.set(cellKey(anchor.rowIndex, anchor.col), {
      rowIndex: anchor.rowIndex,
      col: anchor.col,
      cell: anchor.cell,
      left: layout.columnOffsets[anchor.col - 1],
      top,
      width: layout.columnOffsets[anchor.lastCol] - layout.columnOffsets[anchor.col - 1],
      height: layout.rowOffsets[rowEndIndex] - top,
    });
  }
  const result: MxlGridCell[] = [];
  for (let rowIndex = rowStart; rowIndex <= rowEnd; rowIndex += 1) {
    for (let col = firstVisibleCol; col <= lastVisibleCol; col += 1) {
      const key = cellKey(rowIndex, col);
      const actual = actualByKey.get(key);
      if (actual !== undefined) {
        result.push(actual);
        continue;
      }
      if (covered.has(key)) {
        continue;
      }
      const top = layout.rowOffsets[rowIndex];
      result.push({
        rowIndex,
        col,
        cell: undefined,
        left: layout.columnOffsets[col - 1],
        top,
        width: layout.columnOffsets[col] - layout.columnOffsets[col - 1],
        height: layout.rowOffsets[rowIndex + 1] - top,
      });
    }
  }
  for (const actual of actualByKey.values()) {
    if (actual.rowIndex < rowStart || actual.col < firstVisibleCol) {
      result.push(actual);
    }
  }
  return result.sort((left, right) => left.rowIndex - right.rowIndex || left.col - right.col);
}

function cellKey(rowIndex: number, col: number): string {
  return `${String(rowIndex)}:${String(col)}`;
}

function resolveWidth(raw: string | number, defaultWidth: number): number {
  const text = String(raw);
  if (text.endsWith('x')) {
    return Number(text.slice(0, -1)) * defaultWidth;
  }
  return Number(text);
}

function parseColumnSpec(spec: string): number[] {
  const result: number[] = [];
  for (const part of spec.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!match) {
      continue;
    }
    const start = Number(match[1]);
    const endText: unknown = match[2];
    const end = typeof endText === 'string' ? Number(endText) : start;
    for (let col = start; col <= end; col += 1) {
      if (col > 0) {
        result.push(col);
      }
    }
  }
  return result;
}

function prefixOffsets(sizes: readonly number[]): number[] {
  const offsets = new Array<number>(sizes.length + 1);
  offsets[0] = 0;
  for (let index = 0; index < sizes.length; index += 1) {
    offsets[index + 1] = offsets[index] + sizes[index];
  }
  return offsets;
}

function findIndexAtOffset(offsets: readonly number[], offset: number): number {
  const count = offsets.length - 1;
  if (offset <= 0) {
    return 0;
  }
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (offsets[middle] <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

export function mxlCellDisplay(cell: MxlCellDefinition | undefined): string {
  if (cell === undefined) {
    return '';
  }
  if (cell.text !== undefined) {
    return cell.text;
  }
  if (cell.template !== undefined) {
    return cell.template;
  }
  if (cell.param !== undefined) {
    return `[${cell.param}]`;
  }
  return '';
}

export function mxlCellEditValue(cell: MxlCellDefinition | undefined): string {
  if (cell === undefined) {
    return '';
  }
  return cell.text ?? cell.template ?? cell.param ?? '';
}

export function mxlCellStyleProperties(
  definition: MxlDefinition,
  cell: MxlCellDefinition | undefined
): Record<string, string> {
  const style: MxlStyleDefinition | undefined =
    cell?.style !== undefined ? definition.styles?.[cell.style] : undefined;
  const font = style?.font !== undefined ? definition.fonts?.[style.font] : undefined;
  const result: Record<string, string> = {
    fontSize: `${String(font?.size ?? 10)}pt`,
    fontFamily: font?.face ?? 'inherit',
    fontWeight: font?.bold === true ? 'bold' : 'normal',
    fontStyle: font?.italic === true ? 'italic' : 'normal',
    textDecoration: [font?.underline === true ? 'underline' : '', font?.strikeout === true ? 'line-through' : '']
      .filter((part) => part.length > 0)
      .join(' ') || 'none',
    textAlign: style?.align ?? 'left',
    whiteSpace: style?.wrap === true ? 'pre-wrap' : 'nowrap',
  };
  if (style?.valign !== undefined) {
    result.alignItems = style.valign === 'center' ? 'center' : style.valign === 'bottom' ? 'flex-end' : 'flex-start';
  }
  if (style?.color !== undefined && style.color.length > 0) {
    result.color = style.color;
  }
  if (style?.backColor !== undefined && style.backColor.length > 0) {
    result.backgroundColor = style.backColor;
  }
  if (style?.border !== undefined && style.border !== '' && style.border !== 'none') {
    const sides = style.border.split(',').map((item) => item.trim());
    const width = style.borderWidth === 'thick' ? '2px' : '1px';
    const line = `${width} solid var(--vscode-foreground)`;
    if (sides.includes('all')) {
      result.border = line;
    } else {
      for (const side of ['left', 'top', 'right', 'bottom'] as const) {
        if (sides.includes(side)) {
          result[`border${side.charAt(0).toUpperCase()}${side.slice(1)}`] = line;
        }
      }
    }
  }
  return result;
}
