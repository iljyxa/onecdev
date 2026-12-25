/**
 * Чистое ветвление «результат старта MCP-сервера → намерение диалога».
 *
 * Выделено из `Container`, чтобы соответствие конфликта тексту предупреждения и
 * набору действий было покрываемо unit-тестом без `vscode`. Сам показ окна и
 * исполнение выбора остаются в `Container` (тонкий vscode-адаптер).
 */
import type { McpServerIdentity } from './McpServerIdentity';

export const FORCE_RESTART_LABEL = 'Принудительно закрыть и запустить';
export const CHANGE_PORT_LABEL = 'Сменить порт';

export type McpConflictInput =
  | { readonly kind: 'conflict-foreign'; readonly occupant: McpServerIdentity }
  | { readonly kind: 'conflict-unknown' };

export type McpConflictAction = 'force-restart' | 'change-port';

export interface McpConflictPrompt {
  readonly message: string;
  readonly actions: readonly string[];
}

/** Структурированное состояние конфликта для `getStatus()` и панели «ИИ и MCP». */
export interface McpConflictStatus {
  readonly kind: McpConflictInput['kind'];
  readonly port: number;
  readonly occupant?: McpServerIdentity;
  readonly message: string;
  readonly instruction: string;
  readonly suggestedAction: 'change-port';
}

export function buildMcpConflictPrompt(input: McpConflictInput, port: number): McpConflictPrompt {
  if (input.kind === 'conflict-foreign') {
    return {
      message: `Порт ${String(port)} занят MCP-сервером другого проекта: ${input.occupant.projectRoot}`,
      actions: [FORCE_RESTART_LABEL, CHANGE_PORT_LABEL],
    };
  }
  return {
    message: `Порт ${String(port)} занят другим процессом (не MCP onecdev).`,
    actions: [CHANGE_PORT_LABEL],
  };
}

/**
 * Снимок конфликта без привязки к UI: используется и в лог, и в `getStatus()`,
 * чтобы неинтерактивный запуск видел причину и инструкцию без модального окна.
 */
export function buildMcpConflictStatus(input: McpConflictInput, port: number): McpConflictStatus {
  const prompt = buildMcpConflictPrompt(input, port);
  return {
    kind: input.kind,
    port,
    ...(input.kind === 'conflict-foreign' ? { occupant: input.occupant } : {}),
    message: prompt.message,
    instruction: `Смените порт в настройке onecdev.mcp.port (сейчас ${String(port)}) или остановите занявший порт процесс.`,
    suggestedAction: 'change-port',
  };
}

/** Строка журнала о конфликте: пишется сразу, не дожидаясь выбора пользователя. */
export function formatMcpConflictLog(input: McpConflictInput, port: number): string {
  const status = buildMcpConflictStatus(input, port);
  return `[mcp][warn] ${status.message} ${status.instruction}`;
}

/** Транслирует выбранную пользователем метку действия в намерение. */
export function resolveMcpConflictAction(picked: string | undefined): McpConflictAction | undefined {
  if (picked === FORCE_RESTART_LABEL) {
    return 'force-restart';
  }
  if (picked === CHANGE_PORT_LABEL) {
    return 'change-port';
  }
  return undefined;
}
