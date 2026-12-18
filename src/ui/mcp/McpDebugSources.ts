import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { canonicalConfigurationModulePath, canonicalModulePath, canonicalRootPath, CONFIGURATION_MODULE_FILES, parseCanonicalPath, type ConfigurationModuleSegment } from '../../domain/CanonicalNames';
import { META_TYPES, isModuleSlotValid } from '../../domain/MetaTypes';
import type { DebugSources } from '../../infra/debug/DebugSources';
import { MetaPathResolver, resolveChildFormDescriptor, resolveFormXmlByModule } from '../../infra/fs/MetaPathResolver';
import { pathKey } from '../../infra/fs/PathKey';
import { resolveFilePart } from '../../infra/git/MetadataChangeResolver';
import type { McpConfigurationOverview, McpMetadataPathService } from './McpMetadataPathService';

export interface DebugSourceLocation {
  configuration: string;
  path: string;
  file: string;
  lines: readonly number[];
}

export class McpDebugSourceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export class McpDebugSources {
  private readonly resolver = new MetaPathResolver();
  constructor(private readonly paths: McpMetadataPathService) {}

  async configuration(name: string): Promise<McpConfigurationOverview> {
    const { mainConfigurations, extensions } = this.paths.getWorkspaceOverview();
    const matches = [...mainConfigurations, ...extensions].filter(item => item.configuration === name);
    if (matches.length !== 1) { throw new McpDebugSourceError(matches.length ? 'AMBIGUOUS_TARGET' : 'NOT_FOUND', 'Конфигурация не найдена или неоднозначна'); }
    return { ...matches[0], rootPath: await fs.realpath(matches[0].rootPath) };
  }

  async resolve(configuration: string, canonical: string, lines: readonly number[], sources?: DebugSources): Promise<DebugSourceLocation> {
    const config = await this.configuration(configuration);
    if (sources && !allowedRoot(config.rootPath, sources)) { throw new McpDebugSourceError('NOT_FOUND', 'Конфигурация не входит в сеанс отладки'); }
    const file = await this.moduleFile(config, canonical);
    if (vscode.workspace.textDocuments.some(doc => doc.uri.scheme === 'file' && pathKey(doc.uri.fsPath) === pathKey(file) && doc.isDirty)) {
      throw new McpDebugSourceError('SOURCE_CHANGED', 'Сохраните модуль перед отладкой');
    }
    const text = await fs.readFile(file, 'utf8');
    const count = text.split(/\r\n|\n|\r/).length;
    if (lines.some(line => !Number.isInteger(line) || line < 1 || line > count) || new Set(lines).size !== lines.length) {
      throw new McpDebugSourceError('INVALID_BREAKPOINT', 'Некорректные номера строк');
    }
    return { configuration, path: canonical, file, lines: [...lines] };
  }

  private async moduleFile(config: McpConfigurationOverview, canonical: string): Promise<string> {
    const parsed = parseCanonicalPath(canonical);
    const root = config.rootPath;
    let file: string | null = null;
    if (parsed.kind === 'configurationModule') {
      if ((parsed.root === 'configuration') !== (config.kind === 'cf')) { throw moduleError(); }
      file = path.join(root, 'Ext', CONFIGURATION_MODULE_FILES[parsed.segment]);
    } else if (parsed.kind === 'root' && parsed.metaKind === 'CommonModule') {
      const owner = await localFile(root, this.resolver.resolveXml(root, parsed.metaKind, parsed.name));
      file = this.resolver.resolveModule({ xmlPath: owner }, 'CommonModule');
    } else if (parsed.kind === 'module') {
      const allowed = parsed.subPath
        ? META_TYPES[parsed.rootKind].childTags?.includes(parsed.subPath.tag)
        : isModuleSlotValid(parsed.rootKind, parsed.slot);
      if (!allowed) { throw moduleError(); }
      const owner = await localFile(root, this.resolver.resolveXml(root, parsed.rootKind, parsed.rootName));
      file = this.resolver.resolveModule({ xmlPath: owner, label: parsed.subPath?.name }, parsed.slot);
      if (parsed.slot === 'ChildForm' && parsed.subPath) { await localFile(root, resolveChildFormDescriptor(owner, parsed.subPath.name)); }
      if ((parsed.slot === 'ChildForm' || parsed.slot === 'CommonForm') && file) { await localFile(root, resolveFormXmlByModule(file)); }
    }
    return localFile(root, file);
  }

  async map(file: string, sources: DebugSources): Promise<{ configuration: string; path: string } | undefined> {
    if (!path.isAbsolute(file)) { return undefined; }
    try {
      const { mainConfigurations, extensions } = this.paths.getWorkspaceOverview();
      const configs = await Promise.all([...mainConfigurations, ...extensions].map(async config => ({ ...config, rootPath: await fs.realpath(config.rootPath) })));
      const candidates = configs.filter(item => allowedRoot(item.rootPath, sources) && contains(item.rootPath, file))
        .sort((a, b) => b.rootPath.length - a.rootPath.length);
      if (!candidates.length) { return undefined; }
      const config = candidates[0];
      const canonical = canonicalForFile(config, file);
      if (!canonical || pathKey(await this.moduleFile(config, canonical)) !== pathKey(file)) { return undefined; }
      return { configuration: config.configuration, path: canonical };
    } catch { return undefined; }
  }
}

function canonicalForFile(config: McpConfigurationOverview, file: string): string | undefined {
  const segment = Object.keys(CONFIGURATION_MODULE_FILES).find(key => pathKey(path.join(config.rootPath, 'Ext', CONFIGURATION_MODULE_FILES[key as ConfigurationModuleSegment])) === pathKey(file)) as ConfigurationModuleSegment | undefined;
  if (segment) { return canonicalConfigurationModulePath(config.kind === 'cf' ? 'configuration' : 'extension', segment); }
  const part = resolveFilePart(config.rootPath, file);
  if (part?.part !== 'module' || !part.slot) { return undefined; }
  if (part.slot === 'CommonModule') { return canonicalRootPath(part.rootKind, part.rootName); }
  const subPath = part.childName && (part.slot === 'ChildForm' || part.slot === 'ChildCommand')
    ? { tag: part.slot === 'ChildForm' ? 'Form' as const : 'Command' as const, name: part.childName } : undefined;
  return canonicalModulePath({ rootKind: part.rootKind, rootName: part.rootName, slot: part.slot, subPath });
}

function allowedRoot(root: string, sources: DebugSources): boolean {
  return [sources.cfRoot, ...sources.cfeRoots].some(item => pathKey(item) === pathKey(root));
}

function contains(root: string, file: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(file));
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function moduleError(): McpDebugSourceError { return new McpDebugSourceError('NOT_FOUND', 'Модуль не найден в выбранной конфигурации'); }

async function localFile(root: string, file: string | null): Promise<string> {
  if (!file) { throw moduleError(); }
  try {
    const real = await fs.realpath(file);
    if (contains(root, real) && pathKey(real) === pathKey(file) && (await fs.stat(real)).isFile()) { return real; }
  } catch { /* Путь не раскрывается в ошибке. */ }
  throw moduleError();
}
