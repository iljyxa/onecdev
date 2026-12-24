import { isPathInsideRoot, pathKey } from '../fs/PathKey';

/** Ключ workspaceState, в котором хранится закреплённый за встроенным MCP проект. */
export const MCP_PINNED_PROJECT_STATE_KEY = 'onecdev.mcp.pinnedProject';

export interface McpPinnedProjectResolution {
  readonly path?: string;
  readonly persist: boolean;
}

/**
 * При первом запуске закрепляет первую папку окна, а при наличии сохранённого
 * ключа возвращает его без автоперепривязки к изменившемуся первому корню.
 */
export function resolveMcpPinnedProjectPath(
  stored: string | undefined,
  initialFolderPaths: readonly string[]
): McpPinnedProjectResolution {
  const saved = stored?.trim();
  if (saved) {
    return { path: saved, persist: false };
  }
  const first = initialFolderPaths.find((item) => item.trim().length > 0);
  return first ? { path: first, persist: true } : { persist: false };
}

export interface McpProjectBindingState {
  readonly pinnedPath?: string;
  /** Закреплённая папка открыта в рабочей области (даже если MCP заблокирован вложенным корнем). */
  readonly present: boolean;
  /** Привязка допустима: папка открыта, и внутри неё нет другой открытой папки-проекта. */
  readonly bindingAllowed: boolean;
  readonly nestedRoots: readonly string[];
  readonly reason?: string;
}

/**
 * Проверяет закрепление встроенного MCP по актуальной топологии открытых папок.
 * Независимые соседние папки и обычные дочерние каталоги не мешают: запрет
 * возникает только при отсутствии закреплённой папки или открытии вложенного
 * корня-проекта внутри неё.
 */
export function describeMcpProjectBinding(
  pinnedPath: string | undefined,
  openRoots: readonly string[]
): McpProjectBindingState {
  const pinned = pinnedPath?.trim();
  if (!pinned) {
    return {
      present: false,
      bindingAllowed: false,
      nestedRoots: [],
      reason: 'Закреплённый проект встроенного MCP не определён.',
    };
  }
  const pinnedKey = pathKey(pinned);
  const matching = openRoots.find((root) => pathKey(root) === pinnedKey);
  if (!matching) {
    return {
      pinnedPath: pinned,
      present: false,
      bindingAllowed: false,
      nestedRoots: [],
      reason: `Закреплённый проект не открыт в рабочей области: ${pinned}.`,
    };
  }
  const nestedRoots = openRoots.filter((root) => {
    const key = pathKey(root);
    return key !== pinnedKey && isPathInsideRoot(pinned, root);
  });
  if (nestedRoots.length > 0) {
    return {
      pinnedPath: pinned,
      present: true,
      bindingAllowed: false,
      nestedRoots,
      reason: `Внутри закреплённого проекта открыта вложенная папка-проект «${nestedRoots[0]}»: встроенный MCP остановлен.`,
    };
  }
  return {
    pinnedPath: pinned,
    present: true,
    bindingAllowed: true,
    nestedRoots: [],
  };
}
