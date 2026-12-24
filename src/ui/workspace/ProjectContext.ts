import type * as vscode from 'vscode';
import type { CommandServices } from '../commands/_shared';

/** Идентификатор экземпляра контекста: отличает повторное добавление папки от прежнего. */
export type ProjectId = string;

/**
 * Контекст одной открытой папки-проекта. Владеет привязкой, секретами, деревом,
 * наблюдателями и фоновыми задачами папки; закрытие освобождает их и отменяет
 * ещё не начатые фоновые действия.
 */
export interface ProjectContext {
  readonly id: ProjectId;
  readonly folder: vscode.WorkspaceFolder;
  readonly services: Readonly<CommandServices>;
  readonly ready: Promise<void>;
  readonly closing: boolean;
  close(): Promise<void>;
}
