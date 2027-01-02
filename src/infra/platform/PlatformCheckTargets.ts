import * as fs from 'fs';
import * as path from 'path';
import { readConnectedExtensionFolderNames } from '../environment/ExtensionListParser';
import { resolveConfigDir, type ConfigTarget } from '../fs/ProjectLayout';
import { resolveV8PathHintFromVersion } from '../process/OnecPlatform';

export interface PlatformCheckTarget {
  readonly kind: ConfigTarget;
  readonly label: string;
  readonly configRoot: string;
  readonly extensionName?: string;
}

/**
 * Перечисляет исходники проекта, доступные для проверки платформой:
 * основную конфигурацию (`src/cf`) и расширения (`src/cfe/<имя>`).
 */
export function listPlatformCheckTargets(projectRoot: string): PlatformCheckTarget[] {
  const targets: PlatformCheckTarget[] = [];
  const mainRoot = resolveConfigDir(projectRoot, 'cf');
  if (hasConfigurationXml(mainRoot)) {
    targets.push({
      kind: 'cf',
      label: 'Основная конфигурация',
      configRoot: mainRoot,
    });
  }
  for (const extensionName of readConnectedExtensionFolderNames(projectRoot).sort((a, b) => a.localeCompare(b))) {
    const extensionRoot = resolveConfigDir(projectRoot, 'cfe', extensionName);
    if (!hasConfigurationXml(extensionRoot)) {
      continue;
    }
    targets.push({
      kind: 'cfe',
      label: `Расширение ${extensionName}`,
      configRoot: extensionRoot,
      extensionName,
    });
  }
  return targets;
}

/** Находит цель проверки по корневому узлу конфигурации/расширения навигатора. */
export function resolvePlatformCheckTargetFromNode(
  node: { readonly nodeKind?: string; readonly xmlPath?: string } | undefined
): PlatformCheckTarget | undefined {
  if (!node?.xmlPath) {
    return undefined;
  }
  if (node.nodeKind === 'configuration') {
    const configRoot = path.dirname(node.xmlPath);
    return { kind: 'cf', label: 'Основная конфигурация', configRoot };
  }
  if (node.nodeKind === 'extension') {
    const configRoot = path.dirname(node.xmlPath);
    const extensionName = path.basename(configRoot);
    return { kind: 'cfe', label: `Расширение ${extensionName}`, configRoot, extensionName };
  }
  return undefined;
}

export function defaultPlatformCheckTargetLabel(target: PlatformCheckTarget): string {
  return target.kind === 'cfe' && target.extensionName
    ? `расширения "${target.extensionName}"`
    : 'основной конфигурации';
}

/**
 * Выбирает путь к платформе из настроек проекта: явный `platformPath` важнее
 * версии `v8Version` (подсказка каталога по версии). Пустая строка означает
 * автоопределение установленной платформы.
 */
export function selectPlatformCheckV8Path(platformPath: string | undefined, v8Version: string | undefined): string {
  const explicit = platformPath?.trim();
  if (explicit) {
    return explicit;
  }
  const version = v8Version?.trim();
  return version ? resolveV8PathHintFromVersion(version) : '';
}

function hasConfigurationXml(configRoot: string): boolean {
  return fs.existsSync(path.join(configRoot, 'Configuration.xml'));
}
