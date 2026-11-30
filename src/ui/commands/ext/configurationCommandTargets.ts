import * as fs from 'fs';
import * as path from 'path';
import type { ConfigEntry } from '../../../domain/Configuration';
import { pathKey } from '../../../infra/fs/PathKey';
import { parseConfigXml } from '../../../infra/xml';
import type { NodeArg } from '../_shared';
import { type ConfigurationTarget, orderConfigurationTargets } from './configurationTargetSelection';

export function collectImportTargets(entries: ConfigEntry[], workspaceRoot: string): ConfigurationTarget[] {
  const targets = entries.map((entry) => {
    const name = readConfigName(entry);
    return {
      kind: entry.kind,
      name,
      rootPath: entry.rootPath,
    };
  });
  appendInitialMainConfigurationTarget(targets, workspaceRoot);
  return orderConfigurationTargets(targets);
}

function appendInitialMainConfigurationTarget(targets: ConfigurationTarget[], workspaceRoot: string): void {
  const mainConfigRoot = path.join(workspaceRoot, 'src', 'cf');
  if (!isDirectory(mainConfigRoot)) {
    return;
  }

  const normalizedRoot = pathKey(mainConfigRoot);
  const hasMainConfig = targets.some((target) =>
    target.kind === 'cf' && pathKey(target.rootPath) === normalizedRoot
  );
  if (hasMainConfig) {
    return;
  }

  targets.push({
    kind: 'cf',
    name: 'Основная конфигурация',
    rootPath: mainConfigRoot,
  });
}

function readConfigName(entry: ConfigEntry): string {
  try {
    const info = parseConfigXml(path.join(entry.rootPath, 'Configuration.xml'));
    if (info.name) {
      return info.name;
    }
  } catch {
    // При повреждённом XML оставляем путь как диагностически полезное имя в списке выбора.
  }
  return path.basename(entry.rootPath);
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}

export function extractRootConfigurationTarget(node: NodeArg): ConfigurationTarget | null {
  const nodeKind = node.nodeKind;
  const xmlPath = node.xmlPath;
  if (!xmlPath) {
    return null;
  }

  if (nodeKind === 'configuration') {
    return {
      kind: 'cf',
      name: typeof node.label === 'string' ? node.label : node.label?.label ?? 'Основная конфигурация',
      rootPath: path.dirname(xmlPath),
    };
  }

  if (nodeKind === 'extension') {
    const extensionName = typeof node.label === 'string' ? node.label : node.label?.label ?? '';
    if (!extensionName) {
      return null;
    }
    return {
      kind: 'cfe',
      name: extensionName,
      rootPath: path.dirname(xmlPath),
    };
  }

  return null;
}
