import * as path from 'path';
import { CONFIGURATION_MODULE_FILES, MODULE_SEGMENT_MAP, type ModuleSegmentInfo } from '../../domain/CanonicalNames';
import { META_TYPES, type MetaKind } from '../../domain/MetaTypes';
import { SUBORDINATE_OBJECT_FOLDERS } from '../fs/SubordinateObjectLayout';

/**
 * Заголовок диагностики платформы содержит предметный путь вида
 * `Справочник.Валюты.МодульОбъекта`, а не путь к файлу. Здесь он переводится
 * в относительный путь XML-выгрузки, чтобы диагностика попала в Problems
 * конкретного BSL-модуля.
 */

type ResolvedModuleSegmentInfo = ModuleSegmentInfo & { readonly relativeDir: string };
const MODULE_SEGMENTS = MODULE_SEGMENT_MAP as Readonly<
  Record<keyof typeof MODULE_SEGMENT_MAP, ResolvedModuleSegmentInfo>
>;

const SERVICE_SLOTS = new Set(['CommonModule', 'Service']);

function normalizePlatformKind(value: string): string {
  return value
    .replace(/ё/g, 'е')
    .replace(/Ё/g, 'Е')
    .replace(/[\s-]/g, '')
    .toLowerCase();
}

const META_KIND_BY_PLATFORM_KIND: ReadonlyMap<string, { readonly kind: MetaKind; readonly folder: string }> = (() => {
  const index = new Map<string, { readonly kind: MetaKind; readonly folder: string }>();
  for (const def of Object.values(META_TYPES)) {
    if (!def.folder) {
      continue;
    }
    const key = normalizePlatformKind(def.label);
    if (!index.has(key)) {
      index.set(key, { kind: def.kind, folder: def.folder });
    }
  }
  return index;
})();

const MODULE_TAIL_TO_SLOT: ReadonlyMap<string, 'Object' | 'Manager' | 'ValueManager' | 'RecordSet'> = (() => {
  const map = new Map<string, 'Object' | 'Manager' | 'ValueManager' | 'RecordSet'>();
  for (const slot of ['Object', 'Manager', 'ValueManager', 'RecordSet'] as const) {
    map.set(MODULE_SEGMENTS[slot].segment, slot);
  }
  return map;
})();

function isSafeSegment(segment: string): boolean {
  return segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !/[\\/:*?"<>|\0]/.test(segment);
}

function allSafe(segments: readonly string[]): boolean {
  return segments.every(isSafeSegment);
}

function rootConfigurationModuleFile(segments: readonly string[]): string | undefined {
  const withoutConfigPrefix = segments[0] === 'Конфигурация' ? segments.slice(1) : segments;
  if (withoutConfigPrefix.length !== 1) {
    return undefined;
  }
  const moduleSegment = withoutConfigPrefix[0] as keyof typeof CONFIGURATION_MODULE_FILES;
  return CONFIGURATION_MODULE_FILES[moduleSegment];
}

/**
 * Переводит предметный путь объекта из вывода `/CheckConfig` или `/CheckModules`
 * в путь BSL-модуля относительно каталога конфигурации. Неизвестные пути
 * возвращают `undefined` — вызывающий сам решает, куда показать диагностику.
 */
export function mapPlatformObjectPathToRelativeFile(objectPath: string): string | undefined {
  const trimmed = objectPath.trim();
  if (!trimmed) {
    return undefined;
  }
  const segments = trimmed.split('.');
  if (!allSafe(segments)) {
    return undefined;
  }

  const rootModuleFile = rootConfigurationModuleFile(segments);
  if (rootModuleFile) {
    return path.join('Ext', rootModuleFile);
  }

  if (segments.length < 2) {
    return undefined;
  }
  const [kindName, objectName, ...tail] = segments as [string, string, ...string[]];
  const matchedKind = META_KIND_BY_PLATFORM_KIND.get(normalizePlatformKind(kindName));
  if (!matchedKind) {
    return undefined;
  }
  const { kind: metaKind, folder } = matchedKind;
  if (metaKind !== 'CommonForm' && segments.length < 3) {
    return undefined;
  }
  const objectDir = path.join(folder, objectName);

  if (metaKind === 'CommonForm') {
    return tailIsModule(tail, MODULE_SEGMENTS.CommonForm.segment)
      || tail.length === 0
      || tail[0] === 'Форма'
      ? path.join(objectDir, MODULE_SEGMENTS.CommonForm.relativeDir, MODULE_SEGMENTS.CommonForm.fileName)
      : undefined;
  }

  let currentDir = objectDir;
  let index = 0;
  while (index < tail.length) {
    const token = tail[index];

    if ((token === 'Таблица' || token === 'Куб' || token === 'ТаблицаИзмерения') && index + 1 < tail.length) {
      const subFolder = token === 'Таблица'
        ? SUBORDINATE_OBJECT_FOLDERS.Table
        : token === 'Куб'
          ? SUBORDINATE_OBJECT_FOLDERS.Cube
          : SUBORDINATE_OBJECT_FOLDERS.DimensionTable;
      currentDir = path.join(currentDir, subFolder, tail[index + 1]);
      index += 2;
      continue;
    }

    if (token === 'Форма' && index + 1 < tail.length) {
      const formName = tail[index + 1];
      const afterForm = tail[index + 2];
      if (index + 2 >= tail.length || afterForm === 'Форма' || afterForm === MODULE_SEGMENTS.ChildForm.segment) {
        return path.join(
          currentDir,
          SUBORDINATE_OBJECT_FOLDERS.Form,
          formName,
          MODULE_SEGMENTS.ChildForm.relativeDir,
          MODULE_SEGMENTS.ChildForm.fileName
        );
      }
      return undefined;
    }

    if (token === 'Команда' && index + 1 < tail.length) {
      const commandName = tail[index + 1];
      const afterCommand = tail[index + 2];
      if (afterCommand === MODULE_SEGMENTS.CommonCommand.segment && index + 3 === tail.length) {
        return path.join(
          currentDir,
          'Commands',
          commandName,
          MODULE_SEGMENTS.ChildCommand.relativeDir,
          MODULE_SEGMENTS.ChildCommand.fileName
        );
      }
      return undefined;
    }

    if (index + 1 !== tail.length) {
      return undefined;
    }

    if (token === 'Модуль' && (metaKind === 'CommonModule' || META_TYPES[metaKind].modules?.some((slot) => SERVICE_SLOTS.has(slot)))) {
      return path.join(currentDir, MODULE_SEGMENTS.Service.relativeDir, MODULE_SEGMENTS.Service.fileName);
    }

    if (token === MODULE_SEGMENTS.CommonCommand.segment && metaKind === 'CommonCommand') {
      return path.join(
        currentDir,
        MODULE_SEGMENTS.CommonCommand.relativeDir,
        MODULE_SEGMENTS.CommonCommand.fileName
      );
    }

    const slot = MODULE_TAIL_TO_SLOT.get(token);
    if (slot) {
      const info = MODULE_SEGMENTS[slot];
      return path.join(currentDir, info.relativeDir, info.fileName);
    }
    return undefined;
  }

  return undefined;
}

function tailIsModule(tail: readonly string[], segment: string): boolean {
  return tail.length === 1 && tail[0] === segment;
}
