import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';

const identifier = z.string().min(1).max(200);
const configuration = z.string().min(1).max(300);
const canonicalPath = z.string().min(1).max(1000);
const lines = z.array(z.number().int().positive()).max(100);
const session = { debugId: identifier };
const mutation = { ...session, requestId: identifier };
const stopped = { ...session, stopId: identifier };
const page = { offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional() };
const breakpointGroup = z.strictObject({ configuration, path: canonicalPath, lines });

const schemas = {
  capabilities: z.strictObject({ configuration, requestHandoff: z.boolean().optional() }),
  start: z.strictObject({ configuration, requestId: identifier, mode: z.enum(['launch', 'attach']).default('launch'), targetId: identifier.optional(), breakpoints: z.array(breakpointGroup).max(100).optional() }),
  targets: z.strictObject(session),
  select_target: z.strictObject({ ...mutation, targetRef: identifier }),
  status: z.strictObject({ debugId: identifier.optional() }),
  wait: z.strictObject({ ...session, afterRevision: z.number().int().min(0), timeoutMs: z.number().int().min(1).max(20000).optional() }),
  set_breakpoints: z.strictObject({ ...mutation, configuration, path: canonicalPath, lines }),
  threads: z.strictObject(session),
  stack: z.strictObject({ ...stopped, threadId: z.number().int().positive(), ...page }),
  scopes: z.strictObject({ ...stopped, frameRef: identifier }),
  variables: z.strictObject({ ...stopped, variablesRef: identifier, ...page }),
  step: z.strictObject({ ...mutation, stopId: identifier, threadId: z.number().int().positive(), kind: z.enum(['into', 'over', 'out']) }),
  continue: z.strictObject({ ...mutation, stopId: identifier, threadId: z.number().int().positive(), scope: z.enum(['thread', 'all']) }),
  stop: z.strictObject(mutation),
};

export type DebugToolName = keyof typeof schemas;
export type DebugToolArguments<K extends DebugToolName> = z.output<typeof schemas[K]>;
export type DebugToolOperations = {
  [K in DebugToolName]: (args: DebugToolArguments<K>, signal: AbortSignal) => unknown;
};

export class McpDebugError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) { super(message); }
}

const descriptions: Record<DebugToolName, string> = {
  capabilities: 'Проверить возможности отладки BSL и доступность файловой базы. Не запускает адаптер.',
  start: 'Запустить собственный сеанс отладки BSL с начальным набором точек. Получение состояния — через status и wait.',
  targets: 'Запросить предметы отладки для поддерживаемого сеанса подключения.',
  select_target: 'Выбрать предмет отладки для поддерживаемого сеанса подключения.',
  status: 'Состояние доступных текущему MCP-подключению сеансов отладки BSL.',
  wait: 'Дождаться изменения ревизии или завершения сеанса отладки.',
  set_breakpoints: 'Заменить принадлежащие агенту точки останова в одном BSL-модуле по каноническому пути.',
  threads: 'Потоки собственной сессии и идентификаторы текущих остановок.',
  stack: 'Стек остановленного потока, с каноническими путями BSL и ссылками на кадры.',
  scopes: 'Области переменных выбранного кадра текущей остановки.',
  variables: 'Прочитать один уровень переменных, если это разрешено machine-настройкой onecdev.mcp.debugVariablesAccess. При отказе возвращает ошибку ACCESS_DENIED. Ссылки действуют до следующей остановки.',
  step: 'Выполнить один шаг выбранного остановленного потока.',
  continue: 'Продолжить выполнение выбранной области отладки.',
  stop: 'Завершить собственный сеанс либо отменить его подготовку.',
};

function result(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function failure(error: unknown): CallToolResult {
  const safe = error instanceof McpDebugError ? error : new McpDebugError('ADAPTER_ERROR', 'Не удалось выполнить операцию отладки');
  return { ...result({ code: safe.code, message: safe.message, retryable: safe.retryable }), isError: true };
}

/** Каждый обработчик связан с конкретным владельцем транспорта замыканием. */
export function registerDebugTools(server: McpServer, operations: DebugToolOperations): void {
  function run<K extends DebugToolName>(name: K) {
    return async (args: DebugToolArguments<K>, extra: { signal: AbortSignal }): Promise<CallToolResult> => {
      try { return result(await operations[name](args, extra.signal)); }
      catch (error) { return failure(error); }
    };
  }
  function details<K extends DebugToolName>(name: K) {
    return { title: descriptions[name], description: descriptions[name], inputSchema: schemas[name] };
  }
  server.registerTool('onecdev_debug_capabilities', details('capabilities'), run('capabilities'));
  server.registerTool('onecdev_debug_start', details('start'), run('start'));
  server.registerTool('onecdev_debug_targets', details('targets'), run('targets'));
  server.registerTool('onecdev_debug_select_target', details('select_target'), run('select_target'));
  server.registerTool('onecdev_debug_status', details('status'), run('status'));
  server.registerTool('onecdev_debug_wait', details('wait'), run('wait'));
  server.registerTool('onecdev_debug_set_breakpoints', details('set_breakpoints'), run('set_breakpoints'));
  server.registerTool('onecdev_debug_threads', details('threads'), run('threads'));
  server.registerTool('onecdev_debug_stack', details('stack'), run('stack'));
  server.registerTool('onecdev_debug_scopes', details('scopes'), run('scopes'));
  server.registerTool('onecdev_debug_variables', details('variables'), run('variables'));
  server.registerTool('onecdev_debug_step', details('step'), run('step'));
  server.registerTool('onecdev_debug_continue', details('continue'), run('continue'));
  server.registerTool('onecdev_debug_stop', details('stop'), run('stop'));
}
