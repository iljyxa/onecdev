import {
  MXL_AREA_TYPES,
  type MxlAreaType,
} from '../../../domain/mxl/MxlModel';
import type {
  MxlCellPropertyKey,
  MxlEditOperation,
  MxlEditorIncomingMessage,
} from '../../../domain/mxl/MxlEditorProtocol';

const CELL_PROPERTY_KEYS: ReadonlySet<string> = new Set<MxlCellPropertyKey>([
  'text',
  'param',
  'detail',
  'template',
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
  'span',
  'rowspan',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function valid(...checks: readonly boolean[]): boolean {
  return checks.every((check) => check);
}

function withOptionalInt(
  key: 'beginRow' | 'endRow' | 'beginColumn' | 'endColumn',
  value: unknown
): Readonly<Partial<Record<typeof key, number>>> {
  return isInt(value) ? { [key]: value } : {};
}

function parseAreaType(value: unknown): MxlAreaType | undefined {
  if (typeof value === 'string' && (MXL_AREA_TYPES as readonly string[]).includes(value)) {
    return value as MxlAreaType;
  }
  return undefined;
}

function parseOperation(raw: unknown): MxlEditOperation | undefined {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    return undefined;
  }
  switch (raw.kind) {
    case 'setCellText':
      if (!valid(isInt(raw.row), isInt(raw.col), typeof raw.value === 'string')) {
        return undefined;
      }
      return { kind: 'setCellText', row: raw.row as number, col: raw.col as number, value: raw.value as string };
    case 'setCellProperty':
      if (!valid(
        isInt(raw.row),
        isInt(raw.col),
        typeof raw.property === 'string' && CELL_PROPERTY_KEYS.has(raw.property),
        isPrimitive(raw.value)
      )) {
        return undefined;
      }
      return {
        kind: 'setCellProperty',
        row: raw.row as number,
        col: raw.col as number,
        property: raw.property as MxlCellPropertyKey,
        value: raw.value as string | number | boolean | null,
      };
    case 'merge':
      if (!valid(isInt(raw.row), isInt(raw.col), isInt(raw.rowSpan), isInt(raw.colSpan))) {
        return undefined;
      }
      return {
        kind: 'merge',
        row: raw.row as number,
        col: raw.col as number,
        rowSpan: raw.rowSpan as number,
        colSpan: raw.colSpan as number,
      };
    case 'unmerge':
      if (!valid(isInt(raw.row), isInt(raw.col))) {
        return undefined;
      }
      return { kind: 'unmerge', row: raw.row as number, col: raw.col as number };
    case 'setColumnWidth':
      if (!valid(isInt(raw.col), typeof raw.width === 'number')) {
        return undefined;
      }
      return { kind: 'setColumnWidth', col: raw.col as number, width: raw.width as number };
    case 'setRowHeight':
      if (!valid(isInt(raw.row), typeof raw.height === 'number')) {
        return undefined;
      }
      return { kind: 'setRowHeight', row: raw.row as number, height: raw.height as number };
    case 'addRow':
      if (!isInt(raw.afterRow)) {
        return undefined;
      }
      return { kind: 'addRow', afterRow: raw.afterRow };
    case 'removeRow':
      if (!isInt(raw.row)) {
        return undefined;
      }
      return { kind: 'removeRow', row: raw.row };
    case 'addArea': {
      const areaType = parseAreaType(raw.areaType);
      if (!valid(
        typeof raw.name === 'string',
        raw.beginRow === undefined || isInt(raw.beginRow),
        raw.endRow === undefined || isInt(raw.endRow),
        raw.beginColumn === undefined || isInt(raw.beginColumn),
        raw.endColumn === undefined || isInt(raw.endColumn)
      )) {
        return undefined;
      }
      if (areaType === undefined) {
        return undefined;
      }
      return {
        kind: 'addArea',
        name: raw.name as string,
        areaType,
        ...withOptionalInt('beginRow', raw.beginRow),
        ...withOptionalInt('endRow', raw.endRow),
        ...withOptionalInt('beginColumn', raw.beginColumn),
        ...withOptionalInt('endColumn', raw.endColumn),
      };
    }
    case 'updateArea': {
      const areaType = raw.areaType === undefined ? undefined : parseAreaType(raw.areaType);
      if (!valid(
        isInt(raw.index),
        raw.name === undefined || typeof raw.name === 'string',
        raw.areaType === undefined || areaType !== undefined,
        raw.beginRow === undefined || isInt(raw.beginRow),
        raw.endRow === undefined || isInt(raw.endRow),
        raw.beginColumn === undefined || isInt(raw.beginColumn),
        raw.endColumn === undefined || isInt(raw.endColumn)
      )) {
        return undefined;
      }
      return {
        kind: 'updateArea',
        index: raw.index as number,
        ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
        ...(areaType !== undefined ? { areaType } : {}),
        ...withOptionalInt('beginRow', raw.beginRow),
        ...withOptionalInt('endRow', raw.endRow),
        ...withOptionalInt('beginColumn', raw.beginColumn),
        ...withOptionalInt('endColumn', raw.endColumn),
      };
    }
    case 'removeArea':
      if (!isInt(raw.index)) {
        return undefined;
      }
      return { kind: 'removeArea', index: raw.index };
    default:
      return undefined;
  }
}

export function parseMxlEditorUiMessage(raw: unknown): MxlEditorIncomingMessage | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string' || !isInt(raw.sessionId)) {
    return undefined;
  }
  const sessionId = raw.sessionId;
  switch (raw.type) {
    case 'ready':
      return { type: 'ready', sessionId };
    case 'undo':
      return { type: 'undo', sessionId };
    case 'redo':
      return { type: 'redo', sessionId };
    case 'save':
      return { type: 'save', sessionId };
    case 'reload':
      return { type: 'reload', sessionId };
    case 'selectCell':
      if (!valid(isInt(raw.row), isInt(raw.col))) {
        return undefined;
      }
      return { type: 'selectCell', row: raw.row as number, col: raw.col as number, sessionId };
    case 'edit': {
      const operation = parseOperation(raw.operation);
      return operation === undefined ? undefined : { type: 'edit', operation, sessionId };
    }
    default:
      return undefined;
  }
}
