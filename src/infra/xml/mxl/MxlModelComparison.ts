/** Сравнение канонических моделей MXL и вычисление объединений ячеек. */
import type {
  MxlCanonicalDefinition,
  MxlSheetCellDefinition,
  MxlSheetRowDefinition,
} from '../../../domain/mxl/MxlModel';

export function collectMerges(rows: readonly MxlSheetRowDefinition[]): {
  readonly row: number;
  readonly col: number;
  readonly width: number;
  readonly height: number;
}[] {
  const result: { row: number; col: number; width: number; height: number }[] = [];
  for (const row of rows) {
    for (const cell of row.cells) {
      const span = cell.span ?? 1;
      const rowspan = cell.rowspan ?? 1;
      if (span > 1 || rowspan > 1) {
        result.push({
          row: row.index,
          col: cell.col - 1,
          width: span - 1,
          height: rowspan > 1 ? rowspan - 1 : 0,
        });
      }
    }
  }
  return result;
}

export function sortMerges<T extends { row: number; col: number; width: number; height: number }>(merges: readonly T[]): T[] {
  const key = (merge: T): string => `${String(merge.row)}:${String(merge.col)}:${String(merge.width)}:${String(merge.height)}`;
  return [...merges].sort((left, right) => key(left).localeCompare(key(right)));
}

export function definitionsEqual(left: MxlCanonicalDefinition, right: MxlCanonicalDefinition): boolean {
  return left.columns === right.columns &&
    left.defaultWidth === right.defaultWidth &&
    deepEqual(left.columnWidths ?? {}, right.columnWidths ?? {}) &&
    deepEqual(left.fonts ?? {}, right.fonts ?? {}) &&
    deepEqual(left.styles ?? {}, right.styles ?? {}) &&
    deepEqual(left.areas, right.areas) &&
    sheetRowsEqual(left.sheet.rows, right.sheet.rows);
}

export function sheetRowsEqual(left: readonly MxlSheetRowDefinition[], right: readonly MxlSheetRowDefinition[]): boolean {
  if (left.length !== right.length) { return false; }
  return left.every((row, index) => row.index === right[index].index && rowModelEqual(row, right[index]));
}

export function sheetRowsContentEqual(
  left: readonly MxlSheetRowDefinition[],
  right: readonly MxlSheetRowDefinition[]
): boolean {
  if (left.length !== right.length) { return false; }
  return left.every((row, index) => row.index === right[index].index && rowContentEqual(row, right[index]));
}

export function rowModelEqual(left: MxlSheetRowDefinition, right: MxlSheetRowDefinition): boolean {
  return left.height === right.height &&
    left.rowStyle === right.rowStyle &&
    deepEqual(left.cells, right.cells);
}

export function rowContentEqual(left: MxlSheetRowDefinition, right: MxlSheetRowDefinition): boolean {
  return left.height === right.height &&
    left.rowStyle === right.rowStyle &&
    left.cells.length === right.cells.length &&
    left.cells.every((cell, index) => cellContentEqual(cell, right.cells[index]));
}

export function cellContentEqual(left: MxlSheetCellDefinition, right: MxlSheetCellDefinition): boolean {
  return left.col === right.col &&
    left.style === right.style &&
    left.param === right.param &&
    left.detail === right.detail &&
    left.text === right.text &&
    left.template === right.template;
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) { return true; }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) { return false; }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) { return false; }
    return leftKeys.every((key) => deepEqual(left[key], right[key]));
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
