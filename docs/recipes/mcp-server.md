# Рецепты: Встроенный MCP-сервер

Часть справочника [«какие файлы трогать»](../change-recipes.md). Если требуется править сверх списка — задача решается в другом слое.

- **Изменение жизненного цикла/безопасности встроенного MCP-сервера** (порт, идентичность процесса,
  graceful shutdown, Host/Origin, отличается от «новый MCP-инструмент» из раздела выше): чистая логика —
  в `infra/mcp/` (`McpServerIdentity`, `McpStartDecision`, `McpPortProbe`, `McpConflictPrompt`, `McpHost`,
  без `vscode`) → тонкий адаптер конкретного эндпоинта/диалога — `ui/mcp/V8McpServer.ts` (HTTP-роутинг,
  служебные `/identity`+`/shutdown` — не MCP-инструменты) и `Container` (чтение настроек `onecdev.mcp.*`,
  показ диалога конфликта порта). См. [mcp-server-lifecycle.md](../mcp-server-lifecycle.md).

- **Изменение MCP-инструментов хранилища** (`ui/mcp/registration/McpRepositoryOperations.ts`): схема,
  валидация и структурированный ответ инструмента; полное обновление `full: true` переиспользует общий
  поток `ui/commands/repository/RepositoryFullUpdate.ts` (`mode: 'mcp'`) и не вызывает UI-адаптеры
  (`confirmOperation`, `chooseConflictResolution`, `openDiffs`, уведомления с кнопками) — тексты только в
  `messages`/`warnings`, конфликты через `pending`/`resolution`. Файлы и правила — в
  [recipes/repository.md](./repository.md) («Изменение полного обновления из хранилища»), контракт —
  [mcp-paths.md](../mcp-paths.md#65-инструменты-хранилища), описание поведения —
  [repository-file-sync.md](../repository-file-sync.md#операции-хранилища-через-mcp).

- **Изменение MCP-инструментов чтения файлов исходных метаданных** (`onecdev_list_metadata_files`/
  `onecdev_read_metadata_file`, read-only, v1): `ui/mcp/registration/McpSourceFileTools.ts` (только схемы,
  `title`/`description`, `gate.wrap` вокруг вызовов `list`/`read`; никакой ФС-логики и regex) →
  `ui/mcp/McpPathResolvers.ts` (`resolveMetadataSourceNodeByCanonical`: канон → `MetadataSourceNode`
  через `paths.resolveIndexedNode`, без `resolveObjectXmlPath`) → `infra/fs/MetadataSourceFiles.ts` (без
  `vscode`; области узлов, матрица `fileKind` → файл, нормализация/безопасность `relativePath` через
  `realpath`, классификация форматов, BOM/EOL, пагинация 200/1000 и байтовый лимит 256 KiB; переиспользует
  `MetaPathResolver`, `ObjectLocation`/`PathKey`, `TemplateXml`, `RoleRightsXml.resolveRightsXmlPath`).
  Проводка — `ui/mcp/registration/McpRegistrationDeps.ts` (`sourceFiles`) и `ui/mcp/V8McpServer.ts`
  (создание экземпляра и `registerSourceFileTools`); паритет AI-каталога — две записи в
  `infra/ai/AiMcpConfiguration.ts` (`EXTENSION_MCP_TOOLS`). BSL-исходники, generic-write и поиск по
  содержимому в объём не входят — новые инструменты не пишут файлы, не вызывают post-mutation и не
  показывают UI. Тесты: `metadataSourceFiles.test.ts` (infra + резолвер, фикстуры CF/CFE и временные
  каталоги), `mcpSourceFileTools.test.ts` (MCP через `InMemoryTransport`, отказы, read-only/без UI),
  `mcpToolsCatalog.test.ts` (golden `title`/`description`/`schemaKeys`, 73 прямых), `mcpNoUiAudit.test.ts`
  и `support/mcpNoUiScenarios.ts` (матрица 73/143, `DIRECT_TOOL_NAMES`, success/error сценарии),
  `configurationOperationGuardCommands.test.ts` (литерал `deps` с `sourceFiles`). Документация:
  [mcp-paths.md](../mcp-paths.md#68-файлы-исходных-метаданных) (§6, §6.8 — матрица, области, лимиты,
  BOM/EOL, запреты), `docs/change-recipes.md`, `docs/architecture.md` (`McpSourceFileTools`,
  `infra/fs/MetadataSourceFiles`).

- **Изменение MCP-отладки BSL**: `ui/mcp/registration/McpDebugTools.ts` (строгие схемы, публичные вызовы)
  → `ui/mcp/McpDebugService.ts` (владение сеансом, проверка доступа по machine-настройке
  `onecdev.mcp.debugVariablesAccess`, оркестрация)
  → `ui/mcp/McpDebugSources.ts` (канон путей, `McpMetadataPathService`/`MetaPathResolver`)
  → общий `ui/debug/DebugSessionController.ts`, ограниченный `DebugProtocolClient.ts`,
  `ui/debug/DebugBreakpoints.ts` и `infra/debug/DebugSessionState.ts`. Владельца MCP задаёт
  `V8McpServer` для конкретного транспорта, не аргумент инструмента. MCP-отладка не показывает диалогов и
  уведомлений VS Code; отказ доступа — `isError` с кодом `ACCESS_DENIED`, диагностика закрытия — в
  `outputChannel`. Обновлять контракты в
  [mcp-paths.md](../mcp-paths.md#67-отладка-bsl), сценарии доступа/завершения в
  [mcp-server-lifecycle.md](../mcp-server-lifecycle.md#сеанс-отладки-bsl-и-владелец-mcp) и
  [инструкцию отладки](../bsl-debugging.md). Тесты `mcpDebug*.test.ts`, `debugSessionState.test.ts`,
  `debugSessionController.test.ts`, `debugBreakpoints.test.ts`, `debugProtocolClient.test.ts` и сквозная
  матрица `mcpNoUiAudit.test.ts`. Сквозная проверка `mcpDebug.integration.test.ts`
  использует отдельную стендовую ИБ и проверенный архив через `ONEC_DEBUG_UI_ARCHIVE`.

- **Изменение MCP-инструментов окружения проекта** (`ui/mcp/registration/McpEnvironmentTools.ts`): схемы и
  ответы `onecdev_get_environment`, `onecdev_set_environment`, `onecdev_set_db_password` → запись `env.json` и
  миграция legacy-пароля в `ProjectEnvironmentService` (`getLaunchSettings`/`updateLaunchSettings`/`setDbPassword`,
  общая очередь операций, перечитывание `env.json` после `await`, проверка физической принадлежности файла проекту) →
  `ProjectSecretStorage` для пароля (возвращается только `dbPasswordSet`, ошибки хранилища санитизируются; смена
  подключения/пользователя сбрасывает пароль) → проверка границ workspace через `resolveWorkspaceWriteTarget` для
  `env.json` (симлинк наружу или в другой проект отклоняется; `platformPath` и `v8Version` — только из установленных
  платформ).
  Тесты `mcpEnvironmentTools.test.ts`, `mcpToolsCatalog.test.ts`, `mcpNoUiAudit.test.ts`; контракт —
  [mcp-paths.md](../mcp-paths.md#69-настройка-окружения-проекта).

- **Изменение JSON DSL форм/MXL/СКД и его описания в MCP** (`compile_form`, `edit_form`, `compile_mxl`,
  `compile_skd`, `edit_skd`, `onecdev_get_dsl_schema`): единый каталог `infra/mcp/DslSchemas.ts` — Zod-схемы
  с описаниями, примеры, форматы `value` по операциям `edit_skd`, `documentedDsl` (JSON Schema внутри
  `z.any().meta` для `tools/list` без ранней валидации SDK) и `assertValidDsl`/`validateSkdEditValue`
  (русские ошибки с путём `definition.*` и ссылкой `onecdev_get_dsl_schema`). Валидация вызывается в
  `MxlTemplateService.compile`, `FormCompileService.compile`, `FormEditService.edit`,
  `DataCompositionSchemaService.compile/edit` до любой записи; `McpTemplateTools`/`McpFormTools` только
  подключают схемы и описания, `McpDslTools` регистрирует read-only справку. Тесты:
  `mcpDslSchema.test.ts` (JSON Schema `tools/list`, справка по всем `kind`, ошибки валидации),
  `mcpMxlTools.test.ts`, `mcpSkdTools.test.ts`, `mcpFormTools.test.ts`, `mcpToolsCatalog.test.ts`,
  `mcpNoUiAudit.test.ts`. Контракт — [mcp-paths.md](../mcp-paths.md#6-полный-список-mcp-инструментов).

- **Изменение неинтерактивного контракта MCP (решения, конфликты, отказы без UI)**:
  - чистые типы решений — `src/domain/McpDecisions.ts` (`McpDecision`, `continueWith`, `isMcpDecision`)
    → контракт конфликтов — `src/infra/repository/RepositoryConflictContract.ts`
    (`RepositoryConflictInfo`) → отложенные решения — `src/infra/repository/RepositoryPendingDecisions.ts`
    (манифест/результат/применение, TTL и очистка в `RepositoryTempCleanup.ts`) → применение выбора —
    `src/ui/commands/repository/RepositoryResolution.ts` (`resolveRepositoryPendingDecision`);
  - неинтерактивный профиль общих потоков — `createNonInteractiveRepositoryDeps`/`createRepositoryFeedbackCollector`
    в `RepositoryFileSyncShared.ts` (UI-профиль по умолчанию сохраняет диалоги), неинтерактивные вопросы
    Конфигуратора и сбор предупреждений — `ui/commands/ext/configurationInteraction.ts`, `silent`/`hooks` в
    `ExtensionCommandRunner.ts`/`ConfigurationDumpRunner.ts`/`CfFileCommandRunner.ts`/`CfeBatchCommandRunner.ts`;
    `ConfigurationCommandOutcome` (`configurationCommandOutcome.ts`) включает `decision-required`;
  - MCP-мосты — `ui/mcp/McpDebugService.ts`, `ui/mcp/registration/{McpRepositoryOperations,McpConfigLifecycleTools,McpDebugTools}.ts`;
    в них не должно быть `vscode.window.show*`, QuickPick/InputBox и UI-команд (`vscode.diff`,
    `workbench.action.openSettings`, `onecdev.configureEnvironment`) — только возврат решений/ошибок в
    результате;
  - тесты: `mcpNoUiAudit.test.ts` (матрица всех MCP-инструментов поверх `support/uiInteractionGuard.ts`
    и `support/mcpNoUiScenarios.ts`; новый инструмент без сценария роняет тест), `mcpDecisions.test.ts`,
    `uiInteractionGuard.test.ts`, `repositoryPendingDecisions.test.ts`, `repositoryResolution.test.ts`,
    `repositoryFileSyncDialogs.test.ts` (UI-регрессия), `mcpToolsCatalog.test.ts` (golden-описания/схемы).
    Документация — [mcp-paths.md](../mcp-paths.md) (§6, §6.5–§6.7),
    [repository-file-sync.md](../repository-file-sync.md#операции-хранилища-через-mcp),
    [bsl-debugging.md](../bsl-debugging.md), [mcp-server-lifecycle.md](../mcp-server-lifecycle.md).
    Полное обновление из хранилища (#314) использует собственные контракт конфликтов/результата и раскладку pending-сессий (`RepositoryFullUpdatePending.ts`, `pending/<scopeKey>/<id>/pending.json`); с неинтерактивными решениями обычных MCP-операций (#315, `pending/<id>/manifest.json`) общи только корневая директория `.onecdev/repository/pending/` и её очистка (`prunePendingDecisions`/`pruneFullUpdatePending`), форматы не смешиваются.
