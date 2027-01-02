import { parseParentConfigurations } from './ParentConfigurationsParser';

/**
 * Точечное редактирование `Ext/ParentConfigurations.bin` без потери BOM, EOL и
 * форматирования. Платформа принимает изменённые правила поддержки при импорте
 * XML (проверено на 8.3.27/8.5.4), поэтому файл правится как текст: меняются
 * только поля заголовка и первое число записей `a,b,uuid,uuid`.
 */

export type SupportBinCode = 0 | 1 | 2;

export interface SupportBinRecord {
  readonly code: number;
  readonly uuid: string;
}

export interface SupportBinHeader {
  readonly changesForbidden: boolean;
  readonly vendorCopyMatches: boolean;
  readonly vendorVersion: string;
  readonly vendorName: string;
  readonly configurationName: string;
  readonly vendorUuid: string;
  readonly configurationUuid: string;
}

export interface SupportBinDocument {
  readonly hasBom: boolean;
  readonly header: SupportBinHeader;
  readonly records: readonly SupportBinRecord[];
}

export type SupportBinParseResult =
  | { readonly ok: true; readonly document: SupportBinDocument }
  | { readonly ok: false; readonly reason: string };

export interface SupportBinRewriteOptions {
  readonly changesForbidden?: boolean;
  readonly vendorCopyMatches?: boolean;
  readonly vendorVersion?: string;
  readonly vendorUuid?: string;
  readonly modes?: ReadonlyMap<string, SupportBinCode>;
}

export type SupportBinRewriteResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly changed: boolean;
      readonly updatedUuids: readonly string[];
      readonly missingUuids: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const QUOTED = '"(?:[^"]|"")*"';
const CAPTURE_SEP = '(\\s*,\\s*)';

/**
 * Захваты идут подряд без незахваченных символов: конкатенация групп 1..21 равна
 * всему заголовку, поэтому смещения полей вычисляются накопительно без `d`-флага.
 * 1 `{`, 2 версия, 4 флаг запрета, 6 число поставщиков, 8 uuid1, 10 флаг копии,
 * 12 uuid2, 14 версия поставщика, 16 поставщик, 18 имя, 20 число записей, 21 `,`.
 */
const HEADER_RE = new RegExp(
  '^(\\s*\\{\\s*)(\\d+)' + CAPTURE_SEP + '(\\d+)' + CAPTURE_SEP + '(\\d+)' + CAPTURE_SEP + `(${UUID})` + CAPTURE_SEP +
    '(\\d+)' + CAPTURE_SEP + `(${UUID})` + CAPTURE_SEP + `(${QUOTED})` + CAPTURE_SEP + `(${QUOTED})` + CAPTURE_SEP +
    `(${QUOTED})` + CAPTURE_SEP + '(\\d+)(\\s*,)',
  'i'
);

/** Запись `a,b,uuid,uuid` с одинаковыми uuid (регистр не важен). */
const RECORD_RE = new RegExp(
  '((?:^|,)\\s*)(\\d+)' + CAPTURE_SEP + '(\\d+)' + CAPTURE_SEP + `(${UUID})` + CAPTURE_SEP + '\\6(?=\\s*[,}])',
  'gi'
);

const EMPTY_BIN_BODY = '{6,0,0,0,1,0}';
const EMPTY_BIN_RE = /^\s*\{\s*6\s*,\s*0\s*,\s*0\s*,\s*0\s*,\s*1\s*,\s*0\s*\}\s*$/;

/** Канонический пустой `.bin` платформы после снятия с поддержки. */
export function isCanonicalEmptySupportBin(text: string): boolean {
  const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return EMPTY_BIN_RE.test(content);
}

interface Span {
  readonly start: number;
  readonly end: number;
}

function unquote(value: string): string {
  return value.slice(1, -1).replace(/""/g, '"');
}

function quote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function headerSpans(headerMatch: RegExpExecArray): Span[] {
  const result: Span[] = [];
  let offset = 0;
  for (let group = 1; group <= 21; group += 1) {
    const value: string = headerMatch[group];
    result[group] = { start: offset, end: offset + value.length };
    offset += value.length;
  }
  return result;
}

function readHeader(headerMatch: RegExpExecArray): SupportBinHeader {
  return {
    changesForbidden: parseInt(headerMatch[4], 10) === 1,
    vendorCopyMatches: parseInt(headerMatch[10], 10) === 1,
    vendorUuid: headerMatch[8].toLowerCase(),
    configurationUuid: headerMatch[12].toLowerCase(),
    vendorVersion: unquote(headerMatch[14]),
    vendorName: unquote(headerMatch[16]),
    configurationName: unquote(headerMatch[18]),
  };
}

/* c8 ignore start -- заголовок уже проверен parseParentConfigurations; ветка недостижима */
function parseContent(content: string): { headerMatch: RegExpExecArray; header: SupportBinHeader } | undefined {
  const headerMatch = HEADER_RE.exec(content);
  if (!headerMatch) {
    return undefined;
  }
  return { headerMatch, header: readHeader(headerMatch) };
}
/* c8 ignore stop */

export function parseSupportBinDocument(text: string): SupportBinParseResult {
  const parsed = parseParentConfigurations(text);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const content = hasBom ? text.slice(1) : text;
  if (isCanonicalEmptySupportBin(text)) {
    return {
      ok: true,
      document: {
        hasBom,
        header: {
          changesForbidden: false,
          vendorCopyMatches: false,
          vendorVersion: '',
          vendorName: '',
          configurationName: '',
          vendorUuid: '',
          configurationUuid: '',
        },
        records: [],
      },
    };
  }
  const parsedContent = parseContent(content);
  /* c8 ignore start -- см. parseContent */
  if (!parsedContent) {
    return { ok: false, reason: 'заголовок не распознан' };
  }
  /* c8 ignore stop */
  return {
    ok: true,
    document: {
      hasBom,
      header: parsedContent.header,
      records: parsed.info.records.map(({ code, uuid }) => ({ code, uuid })),
    },
  };
}

/** Собирает пустой `.bin` платформы `{6,0,0,0,1,0}`, сохраняя наличие BOM исходника. */
export function buildEmptySupportBin(originalText?: string): string {
  const hasBom = originalText?.charCodeAt(0) === 0xfeff;
  return `${hasBom ? '\uFEFF' : ''}${EMPTY_BIN_BODY}`;
}

function replaceHeaderFields(
  content: string,
  headerMatch: RegExpExecArray,
  options: SupportBinRewriteOptions
): string {
  const spans = headerSpans(headerMatch);
  const replacements: { span: Span; value: string }[] = [];
  if (options.changesForbidden !== undefined) {
    replacements.push({ span: spans[4], value: options.changesForbidden ? '1' : '0' });
  }
  if (options.vendorCopyMatches !== undefined) {
    replacements.push({ span: spans[10], value: options.vendorCopyMatches ? '1' : '0' });
  }
  if (options.vendorUuid !== undefined) {
    replacements.push({ span: spans[8], value: options.vendorUuid.toLowerCase() });
  }
  if (options.vendorVersion !== undefined) {
    replacements.push({ span: spans[14], value: quote(options.vendorVersion) });
  }
  let result = content;
  for (const { span, value } of replacements.sort((left, right) => right.span.start - left.span.start)) {
    result = `${result.slice(0, span.start)}${value}${result.slice(span.end)}`;
  }
  return result;
}

function rewriteRecords(
  body: string,
  modes: ReadonlyMap<string, SupportBinCode> | undefined
): {
  body: string;
  updatedUuids: string[];
  foundUuids: Set<string>;
} {
  const updatedUuids = new Set<string>();
  const foundUuids = new Set<string>();
  if (!modes || modes.size === 0) {
    let match: RegExpExecArray | null;
    const re = new RegExp(RECORD_RE.source, 'gi');
    while ((match = re.exec(body)) !== null) {
      foundUuids.add(match[6].toLowerCase());
    }
    return { body, updatedUuids: [], foundUuids };
  }
  let result = '';
  let last = 0;
  const re = new RegExp(RECORD_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const uuid = match[6].toLowerCase();
    foundUuids.add(uuid);
    const codeStart = match.index + match[1].length;
    const codeEnd = codeStart + match[2].length;
    const desired = modes.get(uuid);
    if (desired === undefined) {
      continue;
    }
    updatedUuids.add(uuid);
    result += body.slice(last, codeStart);
    result += String(desired);
    result += body.slice(codeEnd, match.index + match[0].length);
    last = match.index + match[0].length;
  }
  if (result.length === 0) {
    return { body, updatedUuids: [], foundUuids };
  }
  result += body.slice(last);
  return { body: result, updatedUuids: [...updatedUuids], foundUuids };
}

/**
 * Переписывает заголовок и/или коды записей. Возвращает исходный текст
 * байт-в-байт, если изменения не содержательны (идемпотентность).
 */
export function rewriteSupportBin(text: string, options: SupportBinRewriteOptions): SupportBinRewriteResult {
  const parsed = parseParentConfigurations(text);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  const normalizedModes = options.modes
    ? new Map<string, SupportBinCode>([...options.modes].map(([uuid, code]) => [uuid.toLowerCase(), code]))
    : undefined;
  if (isCanonicalEmptySupportBin(text)) {
    return {
      ok: true,
      text,
      changed: false,
      updatedUuids: [],
      missingUuids: normalizedModes ? [...normalizedModes.keys()] : [],
    };
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const content = hasBom ? text.slice(1) : text;
  const parsedContent = parseContent(content);
  /* c8 ignore start -- см. parseContent */
  if (!parsedContent) {
    return { ok: false, reason: 'заголовок не распознан' };
  }
  /* c8 ignore stop */
  const { headerMatch } = parsedContent;
  const headerEnd = headerMatch[0].length;
  const header = replaceHeaderFields(content.slice(0, headerEnd), headerMatch, options);
  const body = content.slice(headerEnd);
  const rewritten = rewriteRecords(body, normalizedModes);
  const missingUuids = normalizedModes
    ? [...normalizedModes.keys()].filter((uuid) => !rewritten.foundUuids.has(uuid))
    : [];
  const next = `${hasBom ? '\uFEFF' : ''}${header}${rewritten.body}`;
  return {
    ok: true,
    text: next,
    changed: next !== text,
    updatedUuids: rewritten.updatedUuids,
    missingUuids,
  };
}

export interface UpdateSupportBinForVendorOptions {
  readonly projectText: string;
  /** `.bin` из новой конфигурации поставщика (выгрузка временной базы после UpdateCfg). */
  readonly targetText?: string;
  readonly vendorVersion?: string;
  readonly vendorUuid?: string;
}

/**
 * Готовит `.bin` проекта после обновления: заголовок и новые записи берутся из
 * конфигурации поставщика, а коды существующих записей — из проекта (режимы
 * поддержки пользователя сохраняются). Флаги проекта сохраняются, копия
 * поставщика считается актуальной (её пишет применение обновления).
 */
export function updateSupportBinForVendor(options: UpdateSupportBinForVendorOptions): string {
  const project = parseSupportBinDocument(options.projectText);
  if (!project.ok) {
    throw new Error(`ParentConfigurations.bin проекта не распознан: ${project.reason}`);
  }
  if (isCanonicalEmptySupportBin(options.projectText)) {
    return options.projectText;
  }
  const projectCodes = new Map(project.document.records.map((record) => [record.uuid, record.code]));
  const keepFlags = {
    changesForbidden: project.document.header.changesForbidden,
    vendorCopyMatches: false,
  };
  if (options.targetText === undefined || isCanonicalEmptySupportBin(options.targetText)) {
    const rewritten = rewriteSupportBin(options.projectText, {
      ...keepFlags,
      vendorVersion: options.vendorVersion,
      vendorUuid: options.vendorUuid,
    });
    /* c8 ignore next 3 -- projectText уже разобран выше */
    if (!rewritten.ok) {
      throw new Error(`ParentConfigurations.bin проекта не распознан: ${rewritten.reason}`);
    }
    return rewritten.text;
  }
  const target = parseSupportBinDocument(options.targetText);
  if (!target.ok) {
    throw new Error(`ParentConfigurations.bin поставщика не распознан: ${target.reason}`);
  }
  const modes = new Map<string, SupportBinCode>();
  for (const record of target.document.records) {
    const code = projectCodes.get(record.uuid) ?? record.code;
    modes.set(record.uuid, code as SupportBinCode);
  }
  const rewritten = rewriteSupportBin(options.targetText, { ...keepFlags, modes });
  /* c8 ignore next 3 -- targetText уже разобран выше */
  if (!rewritten.ok) {
    throw new Error(`ParentConfigurations.bin поставщика не распознан: ${rewritten.reason}`);
  }
  return rewritten.text;
}
