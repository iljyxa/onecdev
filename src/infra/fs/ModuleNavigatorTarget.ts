import * as path from 'path';
import { CONFIGURATION_MODULE_FILES } from '../../domain/CanonicalNames';
import type { ConfigEntry } from '../../domain/Configuration';
import { resolveFilePart } from '../git/MetadataChangeResolver';
import { resolveObjectXmlPath } from './MetaPathResolver';
import { pathKey, slashPathKey } from './PathKey';

interface ModuleNavigatorTarget {
  readonly rootPath: string;
  readonly kind: string;
  readonly name?: string;
  readonly matchesXmlPath: (xmlPath: string) => boolean;
}

export function resolveModuleNavigatorTarget(
  entries: readonly ConfigEntry[],
  filePath: string,
): ModuleNavigatorTarget | undefined {
  if (path.extname(filePath).toLowerCase() !== '.bsl') {return undefined;}
  const fileKey = slashPathKey(filePath);
  const entry = entries
    .filter(({ rootPath }) => fileKey.startsWith(`${slashPathKey(rootPath).replace(/\/$/, '')}/`))
    .sort((a, b) => b.rootPath.length - a.rootPath.length)
    .at(0);
  if (!entry) {return undefined;}

  const { rootPath } = entry;
  if (Object.values(CONFIGURATION_MODULE_FILES).some((file) => fileKey === slashPathKey(path.join(rootPath, 'Ext', file)))) {
    return target(rootPath, entry.kind === 'cf' ? 'configuration' : 'extension', path.join(rootPath, 'Configuration.xml'));
  }

  const part = resolveFilePart(rootPath, filePath);
  if (part?.part !== 'module') {return undefined;}
  const xmlPath = resolveObjectXmlPath(rootPath, part.rootKind, part.rootName);
  if (!xmlPath) {return undefined;}
  if (part.slot === 'ChildForm' || part.slot === 'ChildCommand') {
    // Узлы подчинённых форм и команд ссылаются на XML объекта-владельца.
    return target(rootPath, part.slot === 'ChildForm' ? 'Form' : 'Command', xmlPath, part.childName);
  }
  return target(rootPath, part.rootKind, xmlPath, part.rootName);
}

function target(rootPath: string, kind: string, xmlPath: string, name?: string): ModuleNavigatorTarget {
  const xmlKey = pathKey(xmlPath);
  return { rootPath, kind, name, matchesXmlPath: (candidate) => pathKey(candidate) === xmlKey };
}
