/**
 * Регистрация guide-ресурса MCP-сервера `onecdev://guide/mcp-tools`.
 *
 * Подключается только в `V8McpServer.createSession()` на реальном `McpServer`,
 * а не в `registerTools()`: мок-серверы тестов каталога не реализуют
 * `registerResource` и не должны меняться из-за справочного ресурса.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  MCP_GUIDE_MIME_TYPE,
  MCP_GUIDE_RESOURCE_URI,
  MCP_GUIDE_TEXT,
} from '../../../infra/mcp/McpToolGuide';

export function registerMcpGuideResource(server: McpServer): void {
  server.registerResource(
    'onecdev-guide',
    MCP_GUIDE_RESOURCE_URI,
    {
      title: 'Справка onecdev MCP',
      description: 'Краткие правила канона путей, добавления метаданных и неинтерактивных операций.',
      mimeType: MCP_GUIDE_MIME_TYPE,
    },
    (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: MCP_GUIDE_MIME_TYPE,
        text: MCP_GUIDE_TEXT,
      }],
    }),
  );
}
