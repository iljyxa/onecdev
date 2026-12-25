import type { MergeChoice } from './RepositoryMergeApplier';

/** Вид конфликта слияния: файл расходится с версией хранилища или отсутствует на одной стороне. */
export type RepositoryConflictKind = 'conflict-write' | 'conflict-delete';

/**
 * Машиночитаемое описание конфликта файла проекта с версией хранилища.
 * Общий контракт для MCP-операций #315 и отложенных решений #314; без `vscode`.
 */
export interface RepositoryConflictInfo {
  /** Путь файла проекта относительно корня конфигурации (POSIX). */
  readonly path: string;
  readonly kind: RepositoryConflictKind;
  /** Абсолютный путь локального файла проекта; `null`, если файла локально нет. */
  readonly localPath: string | null;
  /** Путь сохранённой версии хранилища (копия в резервном каталоге); `null`, если копии нет. */
  readonly repositoryPath: string | null;
  readonly localHash: string | null;
  readonly repositoryHash: string | null;
  readonly baseHash: string | null;
  readonly writable: boolean;
  readonly options: readonly MergeChoice[];
}
