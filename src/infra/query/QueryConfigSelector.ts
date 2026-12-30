/**
 * Выбор конфигурации/расширения для конструктора запросов:
 * по активному BSL-файлу (ближайший корень выгрузки), иначе основная cf, иначе первая.
 */
import type { ConfigEntry } from '../../domain/Configuration';
import { isPathInsideRoot, pathKey, physicalPath } from '../fs/PathKey';

export function selectQueryConfiguration(
  entries: readonly ConfigEntry[],
  activeFilePath?: string
): ConfigEntry | undefined {
  if (activeFilePath !== undefined) {
    const activePhysical = physicalPath(activeFilePath);
    let best: ConfigEntry | undefined;
    let bestKeyLength = -1;
    for (const entry of entries) {
      const rootPhysical = physicalPath(entry.rootPath);
      if (!isPathInsideRoot(rootPhysical, activePhysical)) {
        continue;
      }
      const keyLength = pathKey(rootPhysical).length;
      if (keyLength > bestKeyLength) {
        best = entry;
        bestKeyLength = keyLength;
      }
    }
    if (best !== undefined) {
      return best;
    }
  }
  return entries.find((entry) => entry.kind === 'cf') ?? entries[0];
}
