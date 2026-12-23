import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import { type MetaKind, getMetaFolder, getMetaLabel } from '../../domain/MetaTypes';
import { getObjectLocationFromXml } from './ObjectLocation';
import { pathKey } from './PathKey';

/** Минимальные сведения об узле, доступные команде открытия модуля. */
export interface ModuleOpenDiagnosticNode {
  xmlPath?: string;
  nodeKind?: string;
  label?: string;
  metaContext?: { ownerObjectXmlPath?: string };
  addMetadataTarget?:
    | { kind: 'root'; configRoot: string; configKind: 'cf' | 'cfe' }
    | { kind: 'child'; ownerObjectXmlPath: string };
}

export interface ModuleOpenDiagnosticInput {
  commandId: string;
  moduleLabel: string;
  node: ModuleOpenDiagnosticNode;
  entries: readonly ConfigEntry[];
}

interface ConfigContext {
  label: string;
  roots: { root: string; kind?: 'cf' | 'cfe' }[];
}

/**
 * Формирует запись лога о невозможности определить путь BSL-модуля.
 * Пишется только при реальной неопределимости пути, а не при отсутствии
 * файла модуля: штатное создание пустого BSL-файла ошибкой не считается.
 */
export function formatModulePathDiagnostic(input: ModuleOpenDiagnosticInput): string {
  const { commandId, moduleLabel, node, entries } = input;
  const ownerPath = resolveOwnerPath(node);
  const config = resolveConfigContext(node, ownerPath, entries);
  const expected = expectedXmlPaths(config.roots, node.nodeKind, node.label);
  const reason = node.xmlPath
    ? 'путь модуля не вычислен: у узла нет нужных данных (имя дочернего элемента или неподдерживаемый слот)'
    : 'у узла отсутствует xmlPath: XML-дескриптор не найден или сведения в дереве устарели';

  return [
    `[open-module][warn] ${commandId}: не удалось определить путь ${moduleLabel}.`,
    `Причина: ${reason}`,
    `тип=${metaKindLabel(node.nodeKind)} (${node.nodeKind ?? '—'})`,
    `имя=${node.label ?? '—'}`,
    `конфигурация=${config.label}`,
    `xmlPath=${node.xmlPath ?? 'нет'}`,
    `ownerXmlPath=${ownerPath ?? 'нет'}`,
    `ожидаемыйXml=${expected.length > 0 ? expected.join(' | ') : 'не вычислима'}`,
  ].join('; ');
}

function resolveOwnerPath(node: ModuleOpenDiagnosticNode): string | undefined {
  if (node.xmlPath) {
    return node.xmlPath;
  }
  if (node.metaContext?.ownerObjectXmlPath) {
    return node.metaContext.ownerObjectXmlPath;
  }
  return node.addMetadataTarget?.kind === 'child'
    ? node.addMetadataTarget.ownerObjectXmlPath
    : undefined;
}

function resolveConfigContext(
  node: ModuleOpenDiagnosticNode,
  ownerPath: string | undefined,
  entries: readonly ConfigEntry[]
): ConfigContext {
  if (ownerPath) {
    const root = getObjectLocationFromXml(ownerPath).configRoot;
    const kind = entries.find((entry) => samePath(entry.rootPath, root))?.kind;
    return { label: formatConfig(root, kind), roots: [{ root, kind }] };
  }
  if (node.addMetadataTarget?.kind === 'root') {
    const { configRoot: root, configKind: kind } = node.addMetadataTarget;
    return { label: formatConfig(root, kind), roots: [{ root, kind }] };
  }
  if (entries.length > 0) {
    return {
      label: entries.map((entry) => formatConfig(entry.rootPath, entry.kind)).join('; '),
      roots: entries.map((entry) => ({ root: entry.rootPath, kind: entry.kind })),
    };
  }
  return { label: 'неизвестна', roots: [] };
}

function expectedXmlPaths(
  roots: readonly { root: string }[],
  kind: string | undefined,
  label: string | undefined
): string[] {
  if (!kind || !label) {
    return [];
  }
  const folder = getMetaFolder(kind as MetaKind);
  if (!folder) {
    return [];
  }
  const result: string[] = [];
  for (const { root } of roots) {
    result.push(path.join(root, folder, label, `${label}.xml`));
    result.push(path.join(root, folder, `${label}.xml`));
  }
  return result;
}

function formatConfig(root: string, kind: 'cf' | 'cfe' | undefined): string {
  const kindLabel = kind === 'cfe' ? 'расширение' : kind === 'cf' ? 'конфигурация' : 'вид неизвестен';
  return `${kindLabel} (${root})`;
}

function metaKindLabel(kind: string | undefined): string {
  if (!kind) {
    return 'неизвестен';
  }
  try {
    return getMetaLabel(kind as MetaKind);
  } catch {
    return kind;
  }
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}
