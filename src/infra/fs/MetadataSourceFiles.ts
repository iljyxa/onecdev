import * as fs from 'fs';
import * as path from 'path';
import {
  resolveChildFormDescriptor,
  resolveChildFormXml,
  resolveFormXmlByDescriptor,
  resolveTemplateContentXml,
} from './MetaPathResolver';
import { getObjectLocationFromXml, resolveRealPathInsideRoot } from './ObjectLocation';
import { isPathInsideRoot, pathKey } from './PathKey';
import { resolveRightsXmlPath } from '../role/RoleRightsXml';
import { readTemplateTypeFromXml, resolveTextTemplateContentPath } from '../xml/TemplateXml';

/**
 * Read-only доступ к файлам исходных метаданных XML-выгрузки CF/CFE.
 *
 * Сервис живёт в infra: не знает о vscode и UI, не разбирает канонические пути
 * (узел уже разрешён адаптером), но сам отвечает за область узла, безопасность
 * путей, классификацию файлов и чтение текста с BOM/EOL/лимитами.
 */

export type MetadataSourceFileKind =
  | 'configurationXml'
  | 'configDumpInfoXml'
  | 'metadataXml'
  | 'formDescriptor'
  | 'formBody'
  | 'templateDescriptor'
  | 'templateContent'
  | 'rightsXml'
  | 'commandInterfaceXml'
  | 'helpXml'
  | 'flowchartXml'
  | 'contentXml'
  | 'predefinedXml';

export type MetadataSourceListedFileKind = MetadataSourceFileKind | 'auxiliary';

export type MetadataSourceFileFormat = 'xml' | 'html' | 'text' | 'binary' | 'other';

export type MetadataSourceTextFormat = 'xml' | 'html' | 'text';

export type MetadataSourceEol = 'crlf' | 'lf' | 'cr' | 'mixed' | 'none';

export interface MetadataSourceNode {
  readonly canonicalPath: string;
  readonly configuration: string;
  readonly nodeKind: string;
  readonly label: string;
  readonly xmlPath?: string;
  readonly ownerObjectXmlPath?: string;
  readonly configXmlPath: string;
}

export interface MetadataSourceFileEntry {
  readonly relativePath: string;
  readonly fileKind: MetadataSourceListedFileKind;
  readonly format: MetadataSourceFileFormat;
  readonly sizeBytes: number;
  readonly readable: boolean;
}

export interface MetadataSourceFileListOptions {
  readonly offset?: number;
  readonly limit?: number;
}

export interface MetadataSourceFileListResult {
  readonly configuration: string;
  readonly path: string;
  readonly files: readonly MetadataSourceFileEntry[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
}

export interface MetadataSourceFileReadOptions {
  readonly fileKind?: MetadataSourceFileKind;
  readonly relativePath?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface MetadataSourceFileReadResult {
  readonly configuration: string;
  readonly path: string;
  readonly fileKind: MetadataSourceListedFileKind;
  readonly relativePath: string;
  readonly format: MetadataSourceTextFormat;
  readonly sizeBytes: number;
  readonly hasBom: boolean;
  readonly eol: MetadataSourceEol;
  readonly totalLines: number;
  readonly offset: number;
  readonly limit: number;
  readonly returnedLines: number;
  readonly truncated: boolean;
  readonly byteTruncated: boolean;
  readonly nextOffset?: number;
  readonly content: string;
}

export const METADATA_SOURCE_FILE_KINDS: readonly MetadataSourceFileKind[] = [
  'configurationXml',
  'configDumpInfoXml',
  'metadataXml',
  'formDescriptor',
  'formBody',
  'templateDescriptor',
  'templateContent',
  'rightsXml',
  'commandInterfaceXml',
  'helpXml',
  'flowchartXml',
  'contentXml',
  'predefinedXml',
];

export const DEFAULT_METADATA_FILE_LIMIT = 200;
export const MAX_METADATA_FILE_LIMIT = 1000;
export const MAX_METADATA_FILE_CONTENT_BYTES = 262144;

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const FORM_NODE_KINDS: ReadonlySet<string> = new Set(['Form', 'CommonForm']);
const TEMPLATE_NODE_KINDS: ReadonlySet<string> = new Set(['Template', 'CommonTemplate']);
const INLINE_CHILD_KINDS: ReadonlySet<string> = new Set([
  'Attribute',
  'AddressingAttribute',
  'StandardAttribute',
  'TabularSection',
  'Column',
  'Dimension',
  'Resource',
  'EnumValue',
  'Command',
  'URLTemplate',
  'Method',
]);
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm']);
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.bin', '.cf', '.cfu', '.epf', '.erf', '.zip', '.gz', '.7z', '.rar',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.pdf',
  '.doc', '.docx', '.xls', '.xlsx', '.ttf', '.otf', '.woff', '.woff2',
  '.dll', '.exe',
]);
const BINARY_TEMPLATE_TYPES: ReadonlySet<string> = new Set(['BinaryData', 'AddIn']);
const AUX_XML_SLOTS: readonly (readonly [MetadataSourceFileKind, string])[] = [
  ['helpXml', 'Help.xml'],
  ['flowchartXml', 'Flowchart.xml'],
  ['contentXml', 'Content.xml'],
  ['predefinedXml', 'Predefined.xml'],
];

type NodeCategory = 'root' | 'form' | 'commonForm' | 'template' | 'inlineChild' | 'object';

interface NodeScope {
  /** Корень, у которого файлы разрешены только на верхнем уровне (без рекурсии). */
  readonly flatRoot?: string;
  readonly recursiveDirs: readonly string[];
  readonly directFiles: readonly string[];
}

interface NodeContext {
  readonly node: MetadataSourceNode;
  readonly category: NodeCategory;
  readonly configRoot: string;
  readonly configRootPhysical: string;
  readonly scope: NodeScope;
  readonly slots: Readonly<Partial<Record<MetadataSourceFileKind, string>>>;
}

interface TextLine {
  readonly text: string;
  readonly eol: '' | '\r\n' | '\n' | '\r';
}

interface ResolvedTarget {
  readonly realPath: string;
  readonly relativePath: string;
}

interface ParsedText {
  readonly lines: readonly TextLine[];
  readonly eol: MetadataSourceEol;
}

export class MetadataSourceFiles {
  list(node: MetadataSourceNode, options: MetadataSourceFileListOptions = {}): MetadataSourceFileListResult {
    const ctx = this.buildContext(node);
    const found: string[] = [];
    if (ctx.scope.flatRoot !== undefined) {
      this.walkDirectory(ctx, ctx.scope.flatRoot, false, found);
    }
    for (const dir of ctx.scope.recursiveDirs) {
      this.walkDirectory(ctx, dir, true, found);
    }
    for (const file of ctx.scope.directFiles) {
      this.tryCollect(ctx, file, found);
    }

    const entries = found.map((absPath) => this.toEntry(ctx, absPath));
    entries.sort((left, right) => compareCodePoints(left.relativePath, right.relativePath));
    const total = entries.length;
    const offset = normalizeOffset(options.offset);
    const limit = normalizeLimit(options.limit);
    const files = entries.slice(offset, offset + limit);
    const truncated = offset + files.length < total;
    const result: MetadataSourceFileListResult = {
      configuration: node.configuration,
      path: node.canonicalPath,
      files,
      total,
      offset,
      limit,
      truncated,
      ...(truncated ? { nextOffset: offset + files.length } : {}),
    };
    return result;
  }

  read(node: MetadataSourceNode, options: MetadataSourceFileReadOptions): MetadataSourceFileReadResult {
    const requestedKind = options.fileKind;
    const requestedRelative = options.relativePath;
    if (requestedKind !== undefined) {
      if (requestedRelative !== undefined) {
        throw new Error('Укажите ровно одно из fileKind или relativePath.');
      }
      const ctx = this.buildContext(node);
      const candidate = this.resolveKindCandidate(ctx, requestedKind);
      const relative = relativeFromRoot(ctx.configRoot, candidate);
      const target = this.validateCandidate(ctx, candidate, relative);
      return this.readText(ctx, candidate, target, requestedKind, options);
    }
    if (requestedRelative === undefined) {
      throw new Error('Укажите ровно одно из fileKind или relativePath.');
    }
    const ctx = this.buildContext(node);
    const normalized = normalizeRelativeInput(requestedRelative);
    const candidate = path.join(ctx.configRoot, ...normalized.split('/'));
    const target = this.validateCandidate(ctx, candidate, normalized);
    const listedKind = classifyFileKind(ctx.slots, candidate);
    return this.readText(ctx, candidate, target, listedKind, options);
  }

  private buildContext(node: MetadataSourceNode): NodeContext {
    const configRoot = path.resolve(path.dirname(node.configXmlPath));
    const configRootPhysical = requirePhysicalRoot(configRoot);
    const category = categoryOf(node.nodeKind);
    const slots: Partial<Record<MetadataSourceFileKind, string>> = {};
    let scope: NodeScope;
    let homeDir: string;

    if (category === 'root') {
      homeDir = configRoot;
      scope = { flatRoot: configRoot, recursiveDirs: [path.join(configRoot, 'Ext')], directFiles: [] };
      if (node.xmlPath) {
        slots.configurationXml = node.xmlPath;
      }
      slots.configDumpInfoXml = path.join(configRoot, 'ConfigDumpInfo.xml');
    } else if (category === 'form') {
      const ownerXml = requireFormOwnerXml(node);
      const descriptor = resolveChildFormDescriptor(ownerXml, node.label);
      const body = resolveChildFormXml(ownerXml, node.label);
      homeDir = path.dirname(path.dirname(body));
      scope = scopeForHome(homeDir, [descriptor]);
      slots.formDescriptor = descriptor;
      slots.formBody = body;
    } else if (category === 'commonForm') {
      const descriptor = requireNodeXml(node);
      const body = resolveFormXmlByDescriptor(descriptor);
      homeDir = path.dirname(path.dirname(body));
      scope = scopeForHome(homeDir, [descriptor]);
      slots.formDescriptor = descriptor;
      slots.formBody = body;
    } else if (category === 'template') {
      const descriptor = requireNodeXml(node);
      const templateHome = path.dirname(path.dirname(
        resolveTemplateContentXml(node.configXmlPath, node.label, node.ownerObjectXmlPath),
      ));
      homeDir = templateHome;
      scope = scopeForHome(templateHome, [descriptor]);
      slots.templateDescriptor = descriptor;
      const templateContent = resolveTemplateContentPath(node, descriptor, templateHome);
      if (templateContent) {
        slots.templateContent = templateContent;
      }
    } else if (category === 'inlineChild') {
      const ownerXml = node.ownerObjectXmlPath ?? node.xmlPath;
      if (!ownerXml) {
        throw new Error(`У узла "${node.canonicalPath}" не определён XML объекта-владельца.`);
      }
      homeDir = getObjectLocationFromXml(ownerXml).objectDir;
      scope = scopeForHome(homeDir, [ownerXml]);
      slots.metadataXml = ownerXml;
    } else {
      const xmlPath = requireNodeXml(node);
      homeDir = getObjectLocationFromXml(xmlPath).objectDir;
      scope = scopeForHome(homeDir, [xmlPath]);
      slots.metadataXml = xmlPath;
      if (node.nodeKind === 'Role') {
        // resolveRightsXmlPath умеет и плоский XML роли, и каталог роли глубокой раскладки.
        slots.rightsXml = resolveRightsXmlPath(xmlPath)
          ?? resolveRightsXmlPath(homeDir)
          ?? path.join(homeDir, 'Ext', 'Rights.xml');
      }
      if (node.nodeKind === 'Subsystem') {
        slots.commandInterfaceXml = path.join(homeDir, 'Ext', 'CommandInterface.xml');
      }
    }

    for (const [kind, fileName] of AUX_XML_SLOTS) {
      slots[kind] = path.join(homeDir, 'Ext', fileName);
    }
    return { node, category, configRoot, configRootPhysical, scope, slots };
  }

  private resolveKindCandidate(ctx: NodeContext, fileKind: MetadataSourceFileKind): string {
    const candidate = ctx.slots[fileKind];
    if (candidate === undefined) {
      if (fileKind === 'templateContent' && ctx.category === 'template') {
        throw new Error(
          `Не удалось определить содержимое макета "${ctx.node.canonicalPath}": ` +
          'дескриптор не найден или имеет неизвестный TemplateType.',
        );
      }
      throw notApplicableError(ctx, fileKind);
    }
    return candidate;
  }

  private walkDirectory(ctx: NodeContext, dir: string, recursive: boolean, out: string[]): void {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) {
      return;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) {
          this.walkDirectory(ctx, abs, true, out);
        }
        continue;
      }
      this.tryCollect(ctx, abs, out);
    }
  }

  private tryCollect(ctx: NodeContext, absPath: string, out: string[]): void {
    if (isBslFile(absPath) || !isRegularFile(absPath)) {
      return;
    }
    if (resolveExpectedPhysical(ctx.configRoot, ctx.configRootPhysical, absPath) === undefined) {
      return;
    }
    out.push(absPath);
  }

  private toEntry(ctx: NodeContext, absPath: string): MetadataSourceFileEntry {
    const relativePath = relativeFromRoot(ctx.configRoot, absPath);
    const format = classifyFormat(absPath);
    const sizeBytes = fs.lstatSync(absPath).size;
    return {
      relativePath,
      fileKind: classifyFileKind(ctx.slots, absPath),
      format,
      sizeBytes,
      readable: isReadableFormat(format),
    };
  }

  private validateCandidate(ctx: NodeContext, candidate: string, displayRelative: string): ResolvedTarget {
    if (
      !isPathInsideRoot(ctx.configRoot, candidate)
      || !isLexicallyInScope(ctx.scope, candidate)
    ) {
      throw new Error(`Путь "${displayRelative}" находится вне области узла "${ctx.node.canonicalPath}".`);
    }
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      throw new Error(`Файл "${displayRelative}" не найден.`);
    }
    if (!stat.isFile()) {
      if (stat.isDirectory()) {
        throw new Error(`Путь "${displayRelative}" является каталогом, а не файлом.`);
      }
      throw new Error(`Путь "${displayRelative}" не является обычным файлом.`);
    }
    const realPath = resolveExpectedPhysical(ctx.configRoot, ctx.configRootPhysical, candidate);
    if (!realPath) {
      throw new Error(
        `Путь "${displayRelative}" выходит за пределы корня конфигурации или является небезопасной ссылкой.`,
      );
    }
    return { realPath, relativePath: relativeFromRoot(ctx.configRoot, candidate) };
  }

  private readText(
    ctx: NodeContext,
    candidate: string,
    target: ResolvedTarget,
    fileKind: MetadataSourceListedFileKind,
    options: MetadataSourceFileReadOptions,
  ): MetadataSourceFileReadResult {
    if (isBslFile(candidate)) {
      throw new Error(
        `Файл "${target.relativePath}" — модуль BSL; чтение исходников BSL вне области этого инструмента.`,
      );
    }
    const format = classifyFormat(candidate);
    if (!isReadableFormat(format)) {
      if (format === 'binary') {
        throw new Error(`Файл "${target.relativePath}" имеет бинарный формат и не может быть прочитан как текст.`);
      }
      throw new Error(
        `Файл "${target.relativePath}" имеет неподдерживаемое расширение и не может быть прочитан как текст.`,
      );
    }

    const buffer = fs.readFileSync(target.realPath);
    if (buffer.includes(0)) {
      throw new Error(
        `Файл "${target.relativePath}" содержит NUL-байты (бинарные данные) и не может быть прочитан как текст.`,
      );
    }
    const hasBom = buffer.length >= BOM.length && buffer.subarray(0, BOM.length).equals(BOM);
    const textBytes = hasBom ? buffer.subarray(BOM.length) : buffer;
    const parsed = parseText(textBytes.toString('utf8'));
    const totalLines = parsed.lines.length;
    const offset = normalizeOffset(options.offset);
    const limit = normalizeLimit(options.limit);
    const page = paginateLines(parsed.lines, offset, limit);
    const truncated = offset + page.returnedLines < totalLines;
    const result: MetadataSourceFileReadResult = {
      configuration: ctx.node.configuration,
      path: ctx.node.canonicalPath,
      fileKind,
      relativePath: target.relativePath,
      format,
      sizeBytes: buffer.length,
      hasBom,
      eol: parsed.eol,
      totalLines,
      offset,
      limit,
      returnedLines: page.returnedLines,
      truncated,
      byteTruncated: page.byteTruncated,
      ...(truncated ? { nextOffset: offset + page.returnedLines } : {}),
      content: page.content,
    };
    return result;
  }
}

function categoryOf(nodeKind: string): NodeCategory {
  if (nodeKind === 'configuration' || nodeKind === 'extension') {
    return 'root';
  }
  if (nodeKind === 'Form') {
    return 'form';
  }
  if (nodeKind === 'CommonForm') {
    return 'commonForm';
  }
  if (TEMPLATE_NODE_KINDS.has(nodeKind)) {
    return 'template';
  }
  if (INLINE_CHILD_KINDS.has(nodeKind)) {
    return 'inlineChild';
  }
  return 'object';
}

function requirePhysicalRoot(configRoot: string): string {
  try {
    return fs.realpathSync(configRoot);
  } catch {
    throw new Error(`Не найден корень конфигурации: ${configRoot}`);
  }
}

function requireNodeXml(node: MetadataSourceNode): string {
  if (!node.xmlPath) {
    throw new Error(`Узел "${node.canonicalPath}" не имеет XML-файла.`);
  }
  return node.xmlPath;
}

function requireFormOwnerXml(node: MetadataSourceNode): string {
  if (!node.ownerObjectXmlPath) {
    throw new Error(`У формы "${node.canonicalPath}" не определён объект-владелец (ownerObjectXmlPath).`);
  }
  return node.ownerObjectXmlPath;
}

function scopeForHome(homeDir: string, descriptors: readonly string[]): NodeScope {
  return {
    recursiveDirs: [homeDir],
    directFiles: descriptors.filter((file) => !isPathInsideRoot(homeDir, file)),
  };
}

function resolveTemplateContentPath(
  node: MetadataSourceNode,
  descriptor: string,
  templateHome: string,
): string | undefined {
  const templateType = readTemplateTypeFromXml(descriptor);
  if (templateType === null) {
    return undefined;
  }
  if (templateType === 'TextDocument') {
    return resolveTextTemplateContentPath(descriptor, node.label)
      ?? path.join(templateHome, 'Ext', 'Template.txt');
  }
  if (BINARY_TEMPLATE_TYPES.has(templateType)) {
    return path.join(templateHome, 'Ext', 'Template.bin');
  }
  return resolveTemplateContentXml(node.configXmlPath, node.label, node.ownerObjectXmlPath);
}

function resolveExpectedPhysical(configRoot: string, configRootPhysical: string, absPath: string): string | undefined {
  const real = resolveRealPathInsideRoot(configRootPhysical, absPath);
  if (!real) {
    return undefined;
  }
  // Физический realpath должен соответствовать тому же относительному пути, что и
  // лексический кандидат: так отсекаются junction/симлинки внутри области, ведущие
  // в другой объект или наружу, при этом alias-корень конфигурации не ломается.
  const expected = path.join(configRootPhysical, path.relative(configRoot, absPath));
  return pathKey(real) === pathKey(expected) ? real : undefined;
}

function isRegularFile(filePath: string): boolean {
  return fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function isBslFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.bsl';
}

function isLexicallyInScope(scope: NodeScope, absPath: string): boolean {
  if (scope.flatRoot !== undefined && pathKey(path.dirname(absPath)) === pathKey(scope.flatRoot)) {
    return true;
  }
  for (const dir of scope.recursiveDirs) {
    if (isPathInsideRoot(dir, absPath)) {
      return true;
    }
  }
  for (const file of scope.directFiles) {
    if (pathKey(file) === pathKey(absPath)) {
      return true;
    }
  }
  return false;
}

function classifyFormat(filePath: string): MetadataSourceFileFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.xml') {
    return 'xml';
  }
  if (HTML_EXTENSIONS.has(ext)) {
    return 'html';
  }
  if (ext === '.txt') {
    return 'text';
  }
  if (BINARY_EXTENSIONS.has(ext)) {
    return 'binary';
  }
  return 'other';
}

function isReadableFormat(format: MetadataSourceFileFormat): format is MetadataSourceTextFormat {
  return format === 'xml' || format === 'html' || format === 'text';
}

function classifyFileKind(
  slots: Readonly<Partial<Record<MetadataSourceFileKind, string>>>,
  absPath: string,
): MetadataSourceListedFileKind {
  const key = pathKey(absPath);
  for (const kind of METADATA_SOURCE_FILE_KINDS) {
    const candidate = slots[kind];
    if (candidate !== undefined && pathKey(candidate) === key) {
      return kind;
    }
  }
  return 'auxiliary';
}

function notApplicableError(ctx: NodeContext, fileKind: MetadataSourceFileKind): Error {
  const allowed = METADATA_SOURCE_FILE_KINDS.filter((kind) => ctx.slots[kind] !== undefined);
  let hint = '';
  if (fileKind === 'metadataXml' && FORM_NODE_KINDS.has(ctx.node.nodeKind)) {
    hint = ' Для формы используйте formDescriptor (дескриптор) или formBody (тело).';
  } else if (fileKind === 'metadataXml' && TEMPLATE_NODE_KINDS.has(ctx.node.nodeKind)) {
    hint = ' Для макета используйте templateDescriptor или templateContent.';
  }
  return new Error(
    `Файл вида "${fileKind}" не применим к узлу "${ctx.node.canonicalPath}" (${ctx.node.nodeKind}). ` +
    `Доступные виды: ${allowed.join(', ')}.${hint}`,
  );
}

function normalizeRelativeInput(raw: string): string {
  if (raw.trim().length === 0) {
    throw new Error('relativePath не должен быть пустым.');
  }
  if (raw.includes('\0')) {
    throw new Error('relativePath не должен содержать символ NUL.');
  }
  if (raw.includes('\\')) {
    throw new Error('relativePath должен использовать разделитель "/" (обратный слеш запрещён).');
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/u.test(raw)) {
    throw new Error('relativePath должен быть относительным путём от корня конфигурации.');
  }
  const normalized: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment === '') {
      throw new Error('relativePath содержит пустой сегмент.');
    }
    if (segment === '..') {
      throw new Error('relativePath не должен содержать сегмент "..".');
    }
    if (segment === '.') {
      continue;
    }
    normalized.push(segment);
  }
  if (normalized.length === 0) {
    throw new Error('relativePath не указывает на файл.');
  }
  return normalized.join('/');
}

function relativeFromRoot(configRoot: string, absPath: string): string {
  return path.relative(configRoot, absPath).split(path.sep).join('/');
}

function normalizeOffset(value: number | undefined): number {
  return Math.max(0, Math.trunc(value ?? 0));
}

function normalizeLimit(value: number | undefined): number {
  return Math.max(
    1,
    Math.min(MAX_METADATA_FILE_LIMIT, Math.trunc(value ?? DEFAULT_METADATA_FILE_LIMIT)),
  );
}

function parseText(text: string): ParsedText {
  const lines: TextLine[] = [];
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code !== 0x0a && code !== 0x0d) {
      continue;
    }
    const eol: '\r\n' | '\n' | '\r' = code === 0x0d && text.charCodeAt(i + 1) === 0x0a
      ? '\r\n'
      : (text[i] as '\n' | '\r');
    if (eol === '\r\n') {
      crlf++;
    } else if (eol === '\n') {
      lf++;
    } else {
      cr++;
    }
    lines.push({ text: text.slice(start, i), eol });
    i += eol.length - 1;
    start = i + 1;
  }
  if (start < text.length) {
    lines.push({ text: text.slice(start), eol: '' });
  }
  let eolSummary: MetadataSourceEol;
  if (crlf === 0 && lf === 0 && cr === 0) {
    eolSummary = 'none';
  } else if (lf === 0 && cr === 0) {
    eolSummary = 'crlf';
  } else if (crlf === 0 && cr === 0) {
    eolSummary = 'lf';
  } else if (crlf === 0 && lf === 0) {
    eolSummary = 'cr';
  } else {
    eolSummary = 'mixed';
  }
  return { lines, eol: eolSummary };
}

function paginateLines(
  lines: readonly TextLine[],
  offset: number,
  limit: number,
): { readonly content: string; readonly returnedLines: number; readonly byteTruncated: boolean } {
  const end = Math.min(lines.length, offset + limit);
  let content = '';
  let usedBytes = 0;
  let returnedLines = 0;
  let byteTruncated = false;
  for (let i = offset; i < end; i++) {
    const piece = lines[i].text + lines[i].eol;
    const pieceBytes = Buffer.byteLength(piece, 'utf8');
    if (usedBytes + pieceBytes <= MAX_METADATA_FILE_CONTENT_BYTES) {
      content += piece;
      usedBytes += pieceBytes;
      returnedLines++;
      continue;
    }
    byteTruncated = true;
    if (returnedLines === 0) {
      content = truncateUtf8(piece, MAX_METADATA_FILE_CONTENT_BYTES);
      returnedLines = 1;
    }
    break;
  }
  return { content, returnedLines, byteTruncated };
}

function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

function compareCodePoints(left: string, right: string): number {
  // Array.from отдаёт непустые code point'ы, поэтому codePointAt(0) всегда число;
  // Number сужает тип без непустого assertion и без недостижимой ветки ??.
  const a = Array.from(left, (char) => Number(char.codePointAt(0)));
  const b = Array.from(right, (char) => Number(char.codePointAt(0)));
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return a.length - b.length;
}
