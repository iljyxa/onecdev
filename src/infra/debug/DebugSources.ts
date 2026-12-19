import * as fs from 'fs/promises';
import { realpathSync } from 'fs';
import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import { META_TYPES, isModuleSlotValid } from '../../domain/MetaTypes';
import { resolveFilePart } from '../git/MetadataChangeResolver';
import { resolveConfigurationXmlByModule, resolveFormXmlByModule, resolveObjectXmlPath, resolveChildFormDescriptor } from '../fs/MetaPathResolver';
import { pathKey } from '../fs/PathKey';
import { parseConfigXml } from '../xml';

export interface DebugSources {
  cfRoot: string;
  cfeRoots: readonly string[];
}

interface DebugRoot extends ConfigEntry {
  originalRootPath: string;
}

export class DebugSourceError extends Error {
  constructor(message: string, readonly candidates: readonly string[] = []) { super(message); }
}

export async function resolveDebugSources(entries: readonly ConfigEntry[], activeFile: string | undefined, selectedCfRoot?: string): Promise<DebugSources> {
  const roots: DebugRoot[] = await Promise.all(entries.map(async entry => ({
    ...entry, originalRootPath: path.resolve(entry.rootPath), rootPath: await fs.realpath(entry.rootPath),
  })));
  const configurations = roots.filter(root => root.kind === 'cf');
  const active = activeFile && path.extname(activeFile).toLowerCase() === '.bsl'
    ? await resolveActiveRoot(roots, activeFile)
    : undefined;
  const owning = active && (active.kind === 'cf' ? active : nearestRoot(configurations, active.rootPath));
  const candidates = owning ? [owning] : configurations;
  const selected = selectedCfRoot && await fs.realpath(selectedCfRoot);
  const cf = selected ? candidates.find(root => pathKey(root.rootPath) === pathKey(selected)) : candidates.length === 1 ? candidates[0] : undefined;
  if (!cf) {
    throw new DebugSourceError('Выберите конфигурацию для отладки', candidates.map(root => root.rootPath));
  }
  // У соседних выгрузок нет признака связи с базой. Подключаем расширение только
  // при явном выборе активного модуля или при вложении в корень выбранной CF.
  const extensions = roots.filter(root => root.kind === 'cfe' && (root === active || nearestRoot(configurations, root.rootPath) === cf));
  const names = new Set<string>();
  for (const extension of extensions) {
    const name = parseConfigXml(path.join(extension.rootPath, 'Configuration.xml')).name.toLowerCase();
    if (!name || names.has(name)) { throw new DebugSourceError('Неоднозначное имя расширения'); }
    names.add(name);
  }
  return { cfRoot: cf.rootPath, cfeRoots: extensions.map(extension => extension.rootPath) };
}

function contains(root: string, file: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(file));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function nearestRoot(roots: readonly DebugRoot[], file: string): DebugRoot | undefined {
  return roots.filter(entry => contains(entry.rootPath, file))
    .sort((left, right) => right.rootPath.length - left.rootPath.length)[0];
}

async function resolveActiveRoot(roots: readonly DebugRoot[], activeFile: string): Promise<DebugRoot> {
  const file = await fs.realpath(activeFile);
  const root = nearestRoot(roots, file);
  if (root) {
    // Допускаем алиас самого корня, но не подмену отдельного модуля ссылкой.
    const relative = path.relative(root.rootPath, file);
    const matchesOriginal = pathKey(path.join(root.originalRootPath, relative)) === pathKey(activeFile);
    const matchesReal = pathKey(file) === pathKey(activeFile);
    if ((matchesOriginal || matchesReal) && await isModule(root.rootPath, file)) {
      return root;
    }
  }
  throw new DebugSourceError('Файл не является модулем выбранной выгрузки');
}

async function isModule(root: string, file: string): Promise<boolean> {
  const configXml = resolveConfigurationXmlByModule(root, file);
  if (configXml) { return isLocalFile(root, configXml); }
  const part = resolveFilePart(root, file);
  if (part?.part !== 'module' || !part.slot) { return false; }
  const childTag = part.slot === 'ChildForm' ? 'Form' : part.slot === 'ChildCommand' ? 'Command' : undefined;
  const allowed = childTag ? META_TYPES[part.rootKind].childTags?.includes(childTag) : isModuleSlotValid(part.rootKind, part.slot);
  if (!allowed) { return false; }
  const owner = resolveObjectXmlPath(root, part.rootKind, part.rootName);
  if (!owner || !await isLocalFile(root, owner)) { return false; }
  const body = resolveFormXmlByModule(file);
  if (part.slot !== 'ChildForm' && part.slot !== 'CommonForm') { return true; }
  if (!body) { return false; }
  const descriptor = part.slot === 'ChildForm' && part.childName ? resolveChildFormDescriptor(owner, part.childName) : owner;
  return await isLocalFile(root, descriptor) && await isLocalFile(root, body);
}

async function isLocalFile(root: string, file: string): Promise<boolean> {
  try { return contains(root, await fs.realpath(file)) && (await fs.stat(file)).isFile(); }
  catch { return false; }
}

/** Проверяет принадлежность открытого документа с учётом алиасов путей. */
export function isDebugSourceFile(sources: DebugSources, file: string): boolean {
  try {
    const real = realpathSync(file);
    return [sources.cfRoot, ...sources.cfeRoots].some(root => contains(root, real));
  } catch { return false; }
}
