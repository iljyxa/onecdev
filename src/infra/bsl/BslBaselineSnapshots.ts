import * as fs from 'fs';
import * as path from 'path';
import { FS_RM_MAX_RETRIES, FS_RM_RETRY_DELAY_MS } from '../fs/PathRemoval';
import { isStale, readDirOrEmptyAsync, readMtimeMs } from '../fs/WorkspaceTempDir';

/**
 * Временные артефакты снимка baseline (`baseline create` во временный путь) лежат в
 * корне проекта, чтобы `[source].root` разрешался так же, как у пользовательского
 * конфига. Имя строит сервис baseline; подметание распознаёт только такой формат,
 * чтобы не задеть пользовательские файлы с похожим префиксом.
 */
export const BSL_BASELINE_SNAPSHOT_PREFIX = '.onecdev-bsl-snapshot-';

const BSL_BASELINE_SNAPSHOT_NAME = /^\.onecdev-bsl-snapshot-\d+-\d+-\d+(?:\.(?:toml|json))?$/;

/**
 * Удаляет хвосты прерванных снятий снимка baseline старше `maxAgeMs`: временный
 * конфиг, временный файл path-baseline и временный каталог directory-baseline.
 * Возраст — по mtime: пока снимок живёт, запись обновляется, а после падения
 * extension host файл остаётся со старым mtime.
 */
export async function pruneStaleBaselineSnapshots(
  workspaceRoot: string,
  now: Date,
  maxAgeMs: number
): Promise<string[]> {
  const nowMs = now.getTime();
  const removed: string[] = [];
  for (const entry of await readDirOrEmptyAsync(workspaceRoot)) {
    if (!BSL_BASELINE_SNAPSHOT_NAME.test(entry.name)) {
      continue;
    }
    const target = path.join(workspaceRoot, entry.name);
    if (isStale(await readMtimeMs(target), nowMs, maxAgeMs)) {
      await fs.promises.rm(target, {
        recursive: true,
        force: true,
        maxRetries: FS_RM_MAX_RETRIES,
        retryDelay: FS_RM_RETRY_DELAY_MS,
      });
      removed.push(target);
    }
  }
  return removed;
}
