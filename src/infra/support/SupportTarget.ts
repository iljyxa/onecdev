import * as fs from 'fs';
import * as path from 'path';
import { readMetadataRootUuidFile } from '../xml/MetadataRootUuidReader';

export interface SupportTarget {
  readonly configRoot: string;
  readonly xmlPath: string;
  readonly kind: 'configuration' | 'object';
  readonly uuid: string | undefined;
}

/** Корень конфигурации: владелец `Configuration.xml` вверх по дереву от файла. */
export function resolveConfigRootFromFile(filePath: string): string | undefined {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved).toLowerCase() === 'configuration.xml' && fs.existsSync(resolved)) {
    return path.dirname(resolved);
  }
  let current = path.dirname(resolved);
  for (;;) {
    if (fs.existsSync(path.join(current, 'Configuration.xml'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export function resolveSupportTarget(xmlPath: string): SupportTarget {
  const resolved = path.resolve(xmlPath);
  const configRoot = resolveConfigRootFromFile(resolved);
  if (!configRoot) {
    throw new Error(`Не найден корень конфигурации для ${xmlPath}`);
  }
  const isConfiguration = path.dirname(resolved) === configRoot
    && path.basename(resolved).toLowerCase() === 'configuration.xml';
  return {
    configRoot,
    xmlPath: resolved,
    kind: isConfiguration ? 'configuration' : 'object',
    uuid: readMetadataRootUuidFile(resolved) ?? undefined,
  };
}

export function normalizeSupportRel(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Канонический путь файла выгрузки: XML объекта в глубокой раскладке
 * (`.../Имя/Имя.xml`) приводится к плоской (`.../Имя.xml`), чтобы проект и
 * временная выгрузка платформы сравнивались независимо от раскладки.
 */
export function canonicalSupportRel(rel: string): string {
  const normalized = normalizeSupportRel(rel);
  const parts = normalized.split('/');
  if (parts.length >= 3 && parts[0].toLowerCase() !== 'ext') {
    const parent = parts[parts.length - 2];
    const fileName = parts[parts.length - 1];
    if (fileName.toLowerCase() === `${parent.toLowerCase()}.xml`) {
      return [...parts.slice(0, -2), `${parent}.xml`].join('/');
    }
  }
  return normalized;
}

export function isSupportInternalRel(rel: string): boolean {
  const normalized = normalizeSupportRel(rel);
  const lower = normalized.toLowerCase();
  return lower === 'configdumpinfo.xml'
    || lower === 'ext/parentconfigurations.bin'
    || lower.startsWith('ext/parentconfigurations/')
    || lower === '.onecdev'
    || lower.startsWith('.onecdev/');
}

export function supportObjectKeyFromCanonicalRel(canonicalRel: string): string {
  const normalized = normalizeSupportRel(canonicalRel);
  if (normalized.toLowerCase() === 'configuration.xml' || normalized.toLowerCase().startsWith('ext/')) {
    return '';
  }
  const parts = normalized.split('/');
  if (parts.length < 2) {
    return normalized;
  }
  const name = parts[1].toLowerCase().endsWith('.xml')
    ? parts[1].slice(0, -'.xml'.length)
    : parts[1];
  return `${parts[0]}/${name}`;
}

export function supportObjectLabel(objectKey: string): string {
  return objectKey === '' ? 'Конфигурация' : objectKey;
}

export type SupportFileKind = 'module' | 'xml' | 'other';

const TEXT_SUPPORT_EXTENSIONS: ReadonlySet<string> = new Set(['.bsl', '.xml', '.txt', '.html', '.json']);

export function supportFileKind(rel: string): SupportFileKind {
  const extension = path.extname(rel).toLowerCase();
  if (extension === '.bsl') {
    return 'module';
  }
  if (extension === '.xml') {
    return 'xml';
  }
  return 'other';
}

export function isTextSupportFile(rel: string): boolean {
  return TEXT_SUPPORT_EXTENSIONS.has(path.extname(rel).toLowerCase());
}
