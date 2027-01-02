import { writeNewExportFile } from '../fs/NewExportFile';
import * as fs from 'fs';
import * as path from 'path';
import { assertValidDsl, mxlDefinitionSchema } from '../mcp/DslSchemas';
import { unescapeXml, writeTextFilePreservingBomAndEol, validateXml } from './XmlUtils';
import { validateMxlXmlStructure } from './mxl/MxlXmlValidation';
import { parseMxlDocument } from './mxl/MxlXmlParser';
import { renderMxlXml } from './mxl/MxlXmlRenderer';
import { prepareEditorDefinition } from '../../domain/mxl/MxlEditOperations';
import { resolveMxlArea } from '../../domain/mxl/MxlModelQueries';
import type {
  MxlAreaInfo,
  MxlCanonicalAreaDefinition,
  MxlCanonicalDefinition,
  MxlCellDefinition,
  MxlCompileOptions,
  MxlCompileResult,
  MxlInfoOptions,
  MxlInfoResult,
  MxlRowDefinition,
  MxlSheetCellDefinition,
  MxlValidationIssue,
  MxlValidationOptions,
  MxlValidationResult,
} from '../../domain/mxl/MxlModel';

export * from '../../domain/mxl/MxlModel';

const SPREADSHEET_NS = 'http://v8.1c.ru/8.2/data/spreadsheet';

export class MxlTemplateService {
  compile(options: MxlCompileOptions): MxlCompileResult {
    assertValidDsl(mxlDefinitionSchema, options.definition, 'mxl');
    const templatePath = path.resolve(options.outputPath);
    const previous = fs.existsSync(templatePath) ? fs.readFileSync(templatePath, 'utf-8') : '';
    const xml = renderMxlXml(options.definition, previous.length > 0 ? previous : undefined);
    fs.mkdirSync(path.dirname(templatePath), { recursive: true });
    if (previous.length > 0) {
      writeTextFilePreservingBomAndEol(templatePath, previous, xml);
    } else {
      writeNewExportFile(templatePath, xml);
    }
    const prepared = prepareEditorDefinition(options.definition);
    return {
      templatePath,
      changedFiles: [templatePath],
      rows: prepared.sheet.rows.length,
      columns: prepared.columns,
      areas: prepared.areas.map((area) => area.name),
    };
  }

  decompile(options: { readonly templatePath: string }): MxlCanonicalDefinition {
    const templatePath = resolveTemplateContentPath(options.templatePath);
    const xml = fs.readFileSync(templatePath, 'utf-8');
    const parsed = parseMxlDocument(xml);
    const model = parsed.model;
    const rows = model.sheet.rows;
    const areas: MxlCanonicalAreaDefinition[] = model.areas.map((area) => {
      const resolved = resolveMxlArea(area, rows.length, model.columns);
      const areaRows: MxlRowDefinition[] = [];
      for (const row of rows) {
        if (resolved.type !== 'Columns' && (row.index < resolved.beginRow || row.index > resolved.endRow)) {
          continue;
        }
        const cells = row.cells.filter((cell) => {
          if (resolved.type === 'Rows') { return true; }
          const col = cell.col - 1;
          return col >= resolved.beginColumn && col <= resolved.endColumn;
        });
        if (resolved.type === 'Columns' && cells.length === 0) { continue; }
        areaRows.push({
          ...(row.height !== undefined ? { height: row.height } : {}),
          ...(cells.length === 0 ? { empty: 1 } : { cells: cells.map(toLegacyCell) }),
        });
      }
      return {
        name: area.name,
        type: resolved.type,
        beginRow: area.beginRow,
        endRow: area.endRow,
        beginColumn: area.beginColumn,
        endColumn: area.endColumn,
        rows: areaRows,
      };
    });
    return { ...model, areas };
  }

  info(options: MxlInfoOptions): MxlInfoResult {
    const templatePath = resolveTemplateContentPath(options.templatePath);
    const xml = fs.readFileSync(templatePath, 'utf-8');
    const rows = parseRows(xml);
    const rowMap = new Map(rows.map((row) => [row.index, row]));
    const height = readInt(xml, 'height') || rows.length;
    const columns = /<columns>[\s\S]*?<size>(\d+)<\/size>/.exec(xml)?.[1];
    const areas = parseNamedAreas(xml).map((area) => enrichArea(area, rowMap, height, options.withText === true));
    const covered = new Set<number>();
    for (const area of areas) {
      for (let row = area.beginRow; row <= area.endRow; row += 1) {
        covered.add(row);
      }
    }
    const outsideParams: string[] = [];
    for (const row of rows) {
      if (!covered.has(row.index)) {
        outsideParams.push(...row.cells.flatMap((cell) => cellParams(cell)));
      }
    }
    const result: Omit<MxlInfoResult, 'lines'> = {
      templatePath,
      name: getTemplateDisplayName(templatePath),
      rows: height,
      columns: columns ? Number(columns) : 0,
      areas,
      outsideParams,
      mergeCount: countTags(xml, 'merge'),
      drawingCount: countTags(xml, 'drawing'),
    };
    return {
      ...result,
      lines: paginate(buildInfoLines(result, options.maxParams ?? 10, options.withText === true), options.limit, options.offset),
    };
  }

  validate(options: MxlValidationOptions): MxlValidationResult {
    const templatePath = resolveTemplateContentPath(options.templatePath);
    const xml = fs.readFileSync(templatePath, 'utf-8');
    const maxErrors = options.maxErrors ?? 20;
    const issues: MxlValidationIssue[] = [];
    const push = (severity: MxlValidationIssue['severity'], message: string) => {
      issues.push({ severity, message });
    };
    const syntax = validateXml(xml);
    if (syntax !== true) {
      push('error', `XML не разобран: ${syntax.err.msg}`);
      return buildValidationResult(templatePath, issues, maxErrors, options.detailed === true);
    }
    push('ok', 'XML корректно разобран.');
    if (!/<document\b/.test(xml) || !xml.includes(`xmlns="${SPREADSHEET_NS}"`)) {
      push('error', `Ожидается document в пространстве имён ${SPREADSHEET_NS}.`);
    }
    for (const issue of validateMxlXmlStructure(xml)) {
      push(issue.severity, issue.message);
    }
    return buildValidationResult(templatePath, issues, maxErrors, options.detailed === true);
  }
}

function toLegacyCell(cell: MxlSheetCellDefinition): MxlCellDefinition {
  return {
    col: cell.col,
    ...(cell.span !== undefined ? { span: cell.span } : {}),
    ...(cell.rowspan !== undefined ? { rowspan: cell.rowspan } : {}),
    ...(cell.style !== undefined ? { style: cell.style } : {}),
    ...(cell.param !== undefined ? { param: cell.param } : {}),
    ...(cell.detail !== undefined ? { detail: cell.detail } : {}),
    ...(cell.text !== undefined ? { text: cell.text } : {}),
    ...(cell.template !== undefined ? { template: cell.template } : {}),
  };
}

export function resolveTemplateContentPath(inputPath: string): string {
  let target = path.resolve(inputPath);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'Ext', 'Template.xml');
  }
  if (path.basename(target) === 'Template.xml') {
    if (fs.existsSync(target)) {
      return target;
    }
    const ext = path.join(path.dirname(target), 'Ext', 'Template.xml');
    if (fs.existsSync(ext)) {
      return ext;
    }
    throw new Error(`Template.xml не найден: ${target}`);
  }
  if (target.endsWith('.xml')) {
    const stem = path.basename(target, '.xml');
    const nested = path.join(path.dirname(target), stem, 'Ext', 'Template.xml');
    if (fs.existsSync(nested)) {
      return nested;
    }
    throw new Error(`Template.xml не найден: ${target}`);
  }
  throw new Error(`Template.xml не найден: ${target}`);
}

interface ParsedRow {
  readonly index: number;
  readonly cells: readonly ParsedCell[];
}

interface ParsedCell {
  readonly column: number;
  readonly format: number;
  readonly fillType: string;
  readonly parameter: string;
  readonly detail: string;
  readonly text: string;
}

function parseRows(xml: string): ParsedRow[] {
  const rows: ParsedRow[] = [];
  for (const rowBlock of matchBlocks(xml, 'rowsItem')) {
    const index = readInt(rowBlock, 'index');
    const cells: ParsedCell[] = [];
    for (const cellBlock of matchBlocks(extractBlock(rowBlock, 'row') ?? '', 'c')) {
      const inner = extractBlock(cellBlock, 'c') ?? '';
      cells.push({
        column: readInt(cellBlock, 'i'),
        format: readInt(inner, 'f'),
        fillType: inferFillType(inner),
        parameter: readText(inner, 'parameter'),
        detail: readText(inner, 'detailParameter'),
        text: readLocalizedContent(inner),
      });
    }
    rows.push({ index, cells });
  }
  return rows;
}

function parseNamedAreas(xml: string): { name: string; type: string; beginRow: number; endRow: number; beginCol: number; endCol: number }[] {
  const areas = [];
  for (const block of matchBlocks(xml, 'namedItem')) {
    if (!block.includes('NamedItemCells')) {
      continue;
    }
    const area = extractBlock(block, 'area') ?? '';
    areas.push({
      name: readText(block, 'name'),
      type: readText(area, 'type'),
      beginRow: readInt(area, 'beginRow'),
      endRow: readInt(area, 'endRow'),
      beginCol: readInt(area, 'beginColumn'),
      endCol: readInt(area, 'endColumn'),
    });
  }
  return areas;
}

function enrichArea(area: ReturnType<typeof parseNamedAreas>[number], rowMap: Map<number, ParsedRow>, height: number, withText: boolean): MxlAreaInfo {
  const beginRow = area.beginRow === -1 ? 0 : area.beginRow;
  const endRow = area.endRow === -1 ? height - 1 : area.endRow;
  const params: string[] = [];
  const details: string[] = [];
  const texts: string[] = [];
  const templates: string[] = [];
  for (let rowIndex = beginRow; rowIndex <= endRow; rowIndex += 1) {
    const row = rowMap.get(rowIndex);
    if (!row) {
      continue;
    }
    for (const cell of row.cells) {
      params.push(...cellParams(cell));
      if (cell.parameter && cell.detail) {
        details.push(`${cell.parameter}->${cell.detail}`);
      }
      if (withText && cell.text && cell.fillType === 'Text') {
        texts.push(cell.text);
      }
      if (withText && cell.text && cell.fillType === 'Template') {
        templates.push(cell.text);
      }
    }
  }
  return { ...area, beginRow, endRow, params, details, texts, templates };
}

function cellParams(cell: ParsedCell): string[] {
  const params = cell.parameter ? [cell.parameter] : [];
  if (cell.fillType === 'Template') {
    for (const match of cell.text.matchAll(/\[([^\]]+)]/g)) {
      if (!/^\d+$/.test(match[1])) {
        params.push(`${match[1]} [tpl]`);
      }
    }
  }
  return params;
}

function buildInfoLines(info: Omit<MxlInfoResult, 'lines'>, maxParams: number, withText: boolean): string[] {
  const lines = [`=== ${info.name} ===`, `  Rows: ${String(info.rows)}, Columns: ${String(info.columns)}`, '', '--- Named areas ---'];
  for (const area of info.areas) {
    lines.push(`  ${area.name.padEnd(25)} ${area.type.padEnd(12)} rows ${String(area.beginRow)}-${String(area.endRow)}  (${String(area.params.length)} params)`);
  }
  if (info.areas.some((area) => area.params.length > 0) || info.outsideParams.length > 0) {
    lines.push('', '--- Parameters by area ---');
    for (const area of info.areas.filter((item) => item.params.length > 0)) {
      lines.push(`  ${area.name}: ${truncate(area.params, maxParams)}`);
      if (area.details.length > 0) {
        lines.push(`    detail: ${truncate(area.details, maxParams)}`);
      }
    }
    if (info.outsideParams.length > 0) {
      lines.push(`  (outside areas): ${truncate(info.outsideParams, maxParams)}`);
    }
  }
  if (withText) {
    lines.push('', '--- Text content ---');
    for (const area of info.areas.filter((item) => item.texts.length > 0 || item.templates.length > 0)) {
      lines.push(`  ${area.name}:`);
      if (area.texts.length > 0) {
        lines.push(`    Text: ${truncate(area.texts.map((text) => `"${text}"`), maxParams)}`);
      }
      if (area.templates.length > 0) {
        lines.push(`    Templates: ${truncate(area.templates.map((text) => `"${text}"`), maxParams)}`);
      }
    }
  }
  lines.push('', '--- Stats ---', `  Merges: ${String(info.mergeCount)}`, `  Drawings: ${String(info.drawingCount)}`);
  return lines;
}

function buildValidationResult(templatePath: string, issues: readonly MxlValidationIssue[], maxErrors: number, detailed: boolean): MxlValidationResult {
  const limited = limitErrors(detailed ? issues : issues.filter((issue) => issue.severity !== 'ok'), maxErrors);
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  const warnings = issues.filter((issue) => issue.severity === 'warning').length;
  const lines = [`=== Validation: Template.${getTemplateDisplayName(templatePath)} ===`, ''];
  for (const issue of limited) {
    const prefix = issue.severity === 'error' ? '[ERROR]' : issue.severity === 'warning' ? '[WARN] ' : '[OK]   ';
    lines.push(`${prefix} ${issue.message}`);
  }
  lines.push('', `=== Result: ${String(errors)} errors, ${String(warnings)} warnings (${String(issues.length)} checks) ===`);
  return { templatePath, errors, warnings, checks: issues.length, issues: limited, lines };
}

function matchBlocks(xml: string, tagName: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`, 'g'))].map((match) => match[0]);
}

function extractBlock(xml: string, tagName: string): string | null {
  return new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`).exec(xml)?.[1] ?? null;
}

function readText(xml: string, tagName: string): string {
  return unescapeXml(extractBlock(xml, tagName)?.trim() ?? '');
}

function readInt(xml: string, tagName: string): number {
  return Number(readText(xml, tagName) || 0);
}

function readLocalizedContent(xml: string): string {
  return unescapeXml(/<v8:content>([\s\S]*?)<\/v8:content>/.exec(xml)?.[1]?.trim() ?? '');
}

function inferFillType(cellXml: string): string {
  if (cellXml.includes('<parameter>')) {
    return 'Parameter';
  }
  const text = readLocalizedContent(cellXml);
  if (text && /\[[^\]]+]/.test(text)) {
    return 'Template';
  }
  return text ? 'Text' : '';
}

function countTags(xml: string, tagName: string): number {
  return (xml.match(new RegExp(`<${tagName}\\b`, 'g')) ?? []).length;
}

function truncate(items: readonly string[], max: number): string {
  if (items.length <= max) {
    return items.join(', ');
  }
  return `${items.slice(0, max).join(', ')}, ... (+${String(items.length - max)})`;
}

function paginate(lines: readonly string[], limit?: number, offset?: number): string[] {
  const start = offset ?? 0;
  const sliced = lines.slice(start, limit && limit > 0 ? start + limit : undefined);
  if (limit && limit > 0 && start + limit < lines.length) {
    return [...sliced, '', `[ОБРЕЗАНО] Показано ${String(sliced.length)} из ${String(lines.length)} строк.`];
  }
  return sliced;
}

function limitErrors(issues: readonly MxlValidationIssue[], maxErrors: number): MxlValidationIssue[] {
  const result: MxlValidationIssue[] = [];
  let errors = 0;
  for (const issue of issues) {
    result.push(issue);
    if (issue.severity === 'error') {
      errors += 1;
      if (errors >= maxErrors) {
        break;
      }
    }
  }
  return result;
}

function getTemplateDisplayName(templatePath: string): string {
  return path.basename(path.dirname(path.dirname(templatePath))) || path.basename(templatePath);
}
