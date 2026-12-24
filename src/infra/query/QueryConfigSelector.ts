/**
 * Выбор конфигурации/расширения для конструктора запросов:
 * по активному BSL-файлу (ближайший корень выгрузки), иначе основная cf, иначе первая.
 */
import type { ConfigEntry } from '../../domain/Configuration';
import { slashPathKey } from '../fs/PathKey';

export function selectQueryConfiguration(
  entries: readonly ConfigEntry[],
  activeFilePath?: string
): ConfigEntry | undefined {
  if (activeFilePath !== undefined) {
    const activeKey = slashPathKey(activeFilePath);
    const matching = entries
      .filter((entry) => activeKey.startsWith(`${slashPathKey(entry.rootPath).replace(/\/$/, '')}/`))
      .sort((left, right) => slashPathKey(right.rootPath).length - slashPathKey(left.rootPath).length);
    if (matching.length > 0) {
      return matching[0];
    }
  }
  return entries.find((entry) => entry.kind === 'cf') ?? entries[0];
}
