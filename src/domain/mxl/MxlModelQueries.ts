/**
 * Чистые запросы к модели MXL для панели редактора и свойств ячейки.
 */
import type {
  MxlAreaDefinition,
  MxlAreaType,
  MxlCellDefinition,
  MxlDefinition,
  MxlSheetRowDefinition,
} from './MxlModel';
import type { MxlEditorAreaDto } from './MxlEditorProtocol';

export interface ResolvedArea {
  readonly name: string;
  readonly type: MxlAreaType;
  readonly beginRow: number;
  readonly endRow: number;
  readonly beginColumn: number;
  readonly endColumn: number;
}

export function sheetRowsOf(definition: MxlDefinition): readonly MxlSheetRowDefinition[] {
  return definition.sheet?.rows ?? [];
}

export function findMxlCell(
  definition: MxlDefinition,
  row: number,
  col: number
): MxlCellDefinition | undefined {
  const sheetRow = sheetRowsOf(definition).find((item) => item.index === row);
  return sheetRow?.cells.find((cell) => cell.col === col);
}

export function cellContent(cell: MxlCellDefinition | undefined): string {
  if (!cell) { return ''; }
  if (cell.text !== undefined) { return cell.text; }
  if (cell.template !== undefined) { return cell.template; }
  if (cell.param !== undefined) { return `[${cell.param}]`; }
  return '';
}

export function cellParameters(cell: MxlCellDefinition): string[] {
  const result: string[] = [];
  if (cell.param !== undefined && cell.param.length > 0) {
    result.push(cell.param);
  }
  if (cell.template !== undefined) {
    for (const match of cell.template.matchAll(/\[([^\]]+)\]/g)) {
      const name = match[1];
      if (!/^\d+$/.test(name)) {
        result.push(name);
      }
    }
  }
  return result;
}

export function resolveMxlArea(
  area: MxlAreaDefinition,
  rowCount: number,
  columns: number
): ResolvedArea {
  const type = area.type ?? 'Rows';
  if (type === 'Columns') {
    return {
      name: area.name,
      type,
      beginRow: -1,
      endRow: -1,
      beginColumn: area.beginColumn ?? 0,
      endColumn: resolveEnd(area.endColumn, columns),
    };
  }
  if (type === 'Rectangle') {
    return {
      name: area.name,
      type,
      beginRow: area.beginRow ?? 0,
      endRow: resolveEnd(area.endRow, rowCount),
      beginColumn: area.beginColumn ?? 0,
      endColumn: resolveEnd(area.endColumn, columns),
    };
  }
  return {
    name: area.name,
    type: 'Rows',
    beginRow: area.beginRow ?? 0,
    endRow: resolveEnd(area.endRow, rowCount),
    beginColumn: -1,
    endColumn: -1,
  };
}

function resolveEnd(value: number | undefined, limit: number): number {
  if (value === undefined || value === -1) {
    return limit - 1;
  }
  return value;
}

export function buildMxlEditorAreas(
  definition: MxlDefinition,
  resolvedAreas?: readonly ResolvedArea[]
): MxlEditorAreaDto[] {
  const rowCount = sheetRowsOf(definition).length;
  const areas = resolvedAreas ?? definition.areas.map((area) => resolveMxlArea(area, rowCount, definition.columns));
  return areas.map((area, index) => {
    const params: string[] = [];
    const details: string[] = [];
    for (const row of sheetRowsOf(definition)) {
      if (area.type !== 'Columns' && (row.index < area.beginRow || row.index > area.endRow)) {
        continue;
      }
      for (const cell of row.cells) {
        const col = cell.col - 1;
        if (area.type !== 'Rows' && (col < area.beginColumn || col > area.endColumn)) {
          continue;
        }
        params.push(...cellParameters(cell));
        if (cell.param !== undefined && cell.detail !== undefined) {
          details.push(`${cell.param}->${cell.detail}`);
        }
      }
    }
    return {
      index,
      name: area.name,
      type: area.type,
      beginRow: area.beginRow,
      endRow: area.endRow,
      beginColumn: area.beginColumn,
      endColumn: area.endColumn,
      params,
      details,
    };
  });
}

export function collectMxlParameters(definition: MxlDefinition): {
  readonly parameters: readonly string[];
  readonly details: readonly string[];
} {
  const parameters: string[] = [];
  const details: string[] = [];
  const seenParams = new Set<string>();
  const seenDetails = new Set<string>();
  for (const row of sheetRowsOf(definition)) {
    for (const cell of row.cells) {
      for (const param of cellParameters(cell)) {
        if (!seenParams.has(param)) {
          seenParams.add(param);
          parameters.push(param);
        }
      }
      if (cell.param !== undefined && cell.detail !== undefined) {
        const detail = `${cell.param}->${cell.detail}`;
        if (!seenDetails.has(detail)) {
          seenDetails.add(detail);
          details.push(detail);
        }
      }
    }
  }
  return { parameters, details };
}
