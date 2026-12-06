import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import { resolveFilePart } from '../git/MetadataChangeResolver';
import { resolveConfigurationXmlByModule, resolveObjectXmlPath } from './MetaPathResolver';
import { fileNameKey, pathKey, slashPathKey } from './PathKey';

interface ModuleNavigatorTarget {
  readonly rootPath: string;
  readonly kind: string;
  readonly matchesNode: (xmlPath: string, label: string) => boolean;
}

export function resolveModuleNavigatorTarget(
  entries: readonly ConfigEntry[],
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): ModuleNavigatorTarget | undefined {
  if (path.extname(filePath).toLowerCase() !== '.bsl') {return undefined;}
  const fileKey = slashPathKey(filePath, platform);
  const entry = entries
    .filter(({ rootPath }) => fileKey.startsWith(`${slashPathKey(rootPath, platform).replace(/\/$/, '')}/`))
    .sort((a, b) => b.rootPath.length - a.rootPath.length)
    .at(0);
  if (!entry) {return undefined;}

  const { rootPath } = entry;
  const configurationXml = resolveConfigurationXmlByModule(rootPath, filePath, platform);
  if (configurationXml) {
    return target(rootPath, entry.kind === 'cf' ? 'configuration' : 'extension', configurationXml, platform);
  }

  const part = resolveFilePart(rootPath, filePath, (segment) => fileNameKey(segment, platform));
  if (part?.part !== 'module') {return undefined;}
  const xmlPath = resolveObjectXmlPath(rootPath, part.rootKind, part.rootName);
  if (!xmlPath) {return undefined;}
  if (part.slot === 'ChildForm' || part.slot === 'ChildCommand') {
    // Узлы подчинённых форм и команд ссылаются на XML объекта-владельца.
    return target(rootPath, part.slot === 'ChildForm' ? 'Form' : 'Command', xmlPath, platform, part.childName);
  }
  return target(rootPath, part.rootKind, xmlPath, platform);
}

function target(
  rootPath: string,
  kind: string,
  xmlPath: string,
  platform: NodeJS.Platform,
  childName?: string,
): ModuleNavigatorTarget {
  const xmlKey = pathKey(xmlPath, platform);
  return {
    rootPath,
    kind,
    matchesNode: (candidate, label) => pathKey(candidate, platform) === xmlKey
      && (childName === undefined || fileNameKey(label, platform) === fileNameKey(childName, platform)),
  };
}
