# Рецепты: Встроенный MCP-сервер

Часть справочника [«какие файлы трогать»](../change-recipes.md). Если требуется править сверх списка — задача решается в другом слое.

- **Изменение жизненного цикла/безопасности встроенного MCP-сервера** (порт, идентичность процесса,
  graceful shutdown, Host/Origin, отличается от «новый MCP-инструмент» из раздела выше): чистая логика —
  в `infra/mcp/` (`McpServerIdentity`, `McpStartDecision`, `McpPortProbe`, `McpConflictPrompt`, `McpHost`,
  без `vscode`) → тонкий адаптер конкретного эндпоинта/диалога — `ui/mcp/V8McpServer.ts` (HTTP-роутинг,
  служебные `/identity`+`/shutdown` — не MCP-инструменты) и `Container` (чтение настроек `onecdev.mcp.*`,
  показ диалога конфликта порта). См. [mcp-server-lifecycle.md](../mcp-server-lifecycle.md).

- **Изменение MCP-отладки BSL**: `ui/mcp/registration/McpDebugTools.ts` (строгие схемы, публичные вызовы)
  → `ui/mcp/McpDebugService.ts` (владение сеансом, проверка доступа, оркестрация)
  → `ui/mcp/McpDebugSources.ts` (канон путей, `McpMetadataPathService`/`MetaPathResolver`)
  → общий `ui/debug/DebugSessionController.ts`, ограниченный `DebugProtocolClient.ts`,
  `ui/debug/DebugBreakpoints.ts` и `infra/debug/DebugSessionState.ts`. Владельца MCP задаёт
  `V8McpServer` для конкретного транспорта, не аргумент инструмента. Обновлять контракты в
  [mcp-paths.md](../mcp-paths.md#67-отладка-bsl), сценарии доступа/завершения в
  [mcp-server-lifecycle.md](../mcp-server-lifecycle.md#сеанс-отладки-bsl-и-владелец-mcp) и
  [инструкцию отладки](../bsl-debugging.md). Тесты `mcpDebug*.test.ts`, `debugSessionState.test.ts`,
  `debugBreakpoints.test.ts`, `debugProtocolClient.test.ts`. Сквозная проверка `mcpDebug.integration.test.ts`
  использует отдельную стендовую ИБ и проверенный архив через `ONEC_DEBUG_UI_ARCHIVE`.
