import type { CommandServices } from '../../commands/_shared';

/** Сервисы, доступные MCP-инструментам (без UI-провайдера AI-панели). */
export type McpCommandServices = Omit<CommandServices, 'aiMcpViewProvider'>;

/** Проектный контекст, доступный MCP-инструментам записи в многопапочном окне. */
export interface McpProjectScope {
  readonly rootPath: string;
  readonly services: McpCommandServices;
}

/** Живой список открытых проектных контекстов окна (обновляется при смене папок). */
export type McpProjectScopeProvider = () => readonly McpProjectScope[];
