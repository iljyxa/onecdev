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
  `mcpToolsCatalog.test.ts` (golden `title`/`description`/`schemaKeys`, 76 прямых), `mcpNoUiAudit.test.ts`
  и `support/mcpNoUiScenarios.ts` (матрица 102 = 76 прямых + 12 add + 14 debug, `DIRECT_TOOL_NAMES`, success/error сценарии),
  `configurationOperationGuardCommands.test.ts` (литерал `deps` с `sourceFiles`). Документация:
  [mcp-paths.md](../mcp-paths.md#68-файлы-исходных-метаданных) (§6, §6.8 — матрица, области, лимиты,
  BOM/EOL, запреты), `docs/change-recipes.md`, `docs/architecture.md` (`McpSourceFileTools`,
  `infra/fs/MetadataSourceFiles`).

- **Изменение MCP-отладки BSL**: `ui/mcp/registration/McpDebugTools.ts` (строгие схемы, публичные вызовы;
  схемы уже принимают `mode: "attach"`, `targetId`, `scope: "thread"` и `requestHandoff` — менять описания
  только вместе с golden-каталогом `mcpToolsCatalogBaseline.ts`)
  → `ui/mcp/McpDebugService.ts` (владение сеансом, `origin: "launch" | "handoff"`, проверка доступа по
  machine-настройке `onecdev.mcp.debugVariablesAccess`, фиксация доступа при создании и передаче,
  `requestHandoff` в `capabilities` с заявкой `handoffRequest`, явный отказ attach `UNSUPPORTED`,
  `continue scope: "thread"`, освобождение переданного сеанса без `controller.stop`)
  → `ui/mcp/McpDebugSources.ts` (канон путей, `McpMetadataPathService`/`MetaPathResolver`)
  → `infra/debug/DebugServerProbe.ts` (проверка HTTP-сервера отладки перед `start`, код
  `DEBUG_SERVER_UNAVAILABLE`), `infra/environment/DbLaunchContext.ts` и `AdapterConfiguration.ts` (`/F` и `/S`,
  `--debugServerHost`/`--debugServerPort`)
  → общий `ui/debug/DebugSessionController.ts` (пассивные ручные сеансы и прокси точек, `handoff`, выбор
  серверных баз),
  `ui/debug/DebugHandoffCoordinator.ts`, `infra/debug/DebugHandoffRegistry.ts`,
  `ui/debug/DebugBreakpoints.ts` (`addOnChanged`/`clearAndRestore`), ограниченный `DebugProtocolClient.ts`
  и `infra/debug/DebugSessionState.ts` (`capture`/`restore`). Владельца MCP задаёт `V8McpServer` для
  конкретного транспорта, не аргумент инструмента. Ручной сеанс передаётся только командами пользователя
  `onecdev.debug.handoffToAgent`/`revokeHandoff` (`ui/commands/db/DbCommands.ts`,
  `ProjectCommandRegistry.ts`, `package.json`); MCP-отладка не показывает диалогов и уведомлений VS Code,
  отказ доступа — `isError` с кодом `ACCESS_DENIED`, диагностика закрытия — в `outputChannel` без секретов и
  кодов заявок. Обновлять контракты в [mcp-paths.md](../mcp-paths.md#67-отладка-bsl), сценарии
  доступа/передачи/завершения в
  [mcp-server-lifecycle.md](../mcp-server-lifecycle.md#сеанс-отладки-bsl-и-владелец-mcp) и
  [инструкцию отладки](../bsl-debugging.md). Тесты `mcpDebugService.test.ts`, `mcpDebugTools.test.ts`,
  `mcpDebugSessions.test.ts`, `mcpDebug.integration.test.ts`, `debugSessionState.test.ts`,
  `debugHandoffRegistry.test.ts`, `debugHandoffCoordinator.test.ts`, `debugSessionController.test.ts`,
  `debugBreakpoints.test.ts`, `debugProtocolClient.test.ts` и сквозная матрица `mcpNoUiAudit.test.ts`.
  Сквозная проверка `mcpDebug.integration.test.ts` использует отдельную стендовую ИБ (`support/oneCStand.ts`),
  проверенный архив через `ONEC_DEBUG_UI_ARCHIVE` и каталог платформы через `ONEC_DEBUG_PLATFORM`; на Windows
  она также проверяет занятую базу, handoff, закрытие MCP и ручной Stop. Остальные opt-in переменные стендов
  (`ONEC_DEBUG_ADAPTER`, `ONEC_DEBUG_WIN_ARCHIVE`, `ONEC_DEBUG_ATTACH_PROBE`) — в
  [database.md](./database.md).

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

- **MCP-инструмент списка расширений базы** (`onecdev_list_database_extensions`, read-only, #354):
  `ui/mcp/registration/McpDatabaseExtensionTools.ts` (`registerDatabaseExtensionTools`: схема без аргументов,
  `gate.wrapAsync`, инъекция `options.listDatabaseExtensions` для тестов) → существующий
  `ExtensionCommandRunner.listConnectedDatabaseExtensions(..., { silent: true })` → CLI `list-db-extensions` →
  `infra/environment/ExtensionListParser.ts` (`readConnectedExtensionFolderNames`/`planExtensionChoices` —
  общие с `connectExtension`, чистый хелпер перенесён в infra). Silent-режим подавляет UI-уведомление о
  прерывании/отмене и не пишет пути/ход/ошибки CLI в `outputChannel`; обычный вызов команды сохраняет прежнее
  поведение. Ответ
  `{ extensions: [{ name, connectedToProject }], total, allConnected }`; ошибка — общее санитизированное
  сообщение без секретов/путей/логов, без UI. Проводка — `ui/mcp/V8McpServer.ts` (импорт + вызов),
  `McpRegistrationDeps` не меняется. Паритет AI-каталога — запись в `EXTENSION_MCP_TOOLS` (83 записи). Тесты:
  `mcpDatabaseExtensionTools.test.ts` (успех/пустой список/ошибки/дефолтный путь/интеграция с fake
  Конфигуратором, прерывание/отмена без UI и логов, обычный non-silent режим, `UiInteractionGuard`),
  `mcpToolsCatalog.test.ts`, `mcpToolsListBudget.test.ts`
  (102/80 000/18 000/300), `mcpNoUiAudit.test.ts` + `support/mcpNoUiScenarios.ts` (102 = 76/12/14),
  `mcpAddTools.test.ts`, `mcpGuideResource.test.ts`. Документация — [mcp-paths.md](../mcp-paths.md#611-расширения-базы),
  этот рецепт, [architecture.md](../architecture.md#паттерн-чтение-данных-из-базы-через-пакетный-конфигуратор-file-handoff).

- **MCP-инструмент проверки платформой 1С** (`onecdev_check_platform`, #430): `ui/mcp/registration/McpPlatformCheckTools.ts`
  (`registerPlatformCheckTools`; `mode: "syntax"` → `/CheckModules`, `"configuration"` → `/CheckConfig`;
  `target: "cfe"` требует `extension`, для `cf` запрещён; `v8Path` иначе из `env.json`) →
  `infra/platform/PlatformCheckRunner.ts` (временная файловая ИБ, `CreateInfobase` → `LoadConfigFromFiles` →
  `CheckModules`/`CheckConfig`, очистка temp, отмена, guard `ConfigurationOperationGuard`, без UI и изменения
  проекта/базы) → `PlatformCheckParser.ts`/`PlatformCheckPaths.ts`. Тесты `mcpPlatformCheckTools.test.ts`,
  `mcpNoUiAudit.test.ts` + `support/mcpNoUiScenarios.ts`, `mcpToolsCatalog.test.ts`,
  `mcpToolsListBudget.test.ts` (102/80 000/18 000/300), `mcpGuideResource.test.ts`, `platformCheck*.test.ts`.
  Документация — [mcp-paths.md](../mcp-paths.md#612-проверка-платформой-1с), [platform-checks.md](../platform-checks.md).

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

- **Изменение каталога/описаний MCP-инструментов** (имя/схема/`title`/`description` инструмента,
  консолидация корневых add-tools, бюджет `tools/list`, guide-ресурс):
  - корневые add-tools — один `onecdev_add_metadata` с enum `kind` из `ROOT_ADD_KINDS` + `META_TYPES`
    (фабрика `registerAddRootTool`/`rootAddKindOptions`/`resolveRootAddKindByLabel`) и 11 дочерних
    дескрипторов `CHILD_ADD_TOOLS` — `ui/mcp/McpAddToolsRegistration.ts`;
  - регистрация инструментов по доменам — `ui/mcp/registration/*` (`Mcp*Tools.ts`, включая
    `McpEnvironmentTools.ts`, `McpSourceFileTools.ts`, `McpDatabaseExtensionTools.ts` и `McpPlatformCheckTools.ts`;
    `McpMutationGate` не меняет контракт);
    общие правила (канон, порядок работы, `confirm`, неинтерактивность, краткие заметки source-file/
    environment/проверки платформой) — `infra/mcp/McpToolGuide.ts` (`MCP_GUIDE_RESOURCE_URI`/`MCP_GUIDE_MIME_TYPE`/
    `MCP_GUIDE_TEXT`/`MCP_SERVER_INSTRUCTIONS`, без `vscode`), регистрация MCP-ресурса
    `onecdev://guide/mcp-tools` (`text/markdown`) — `ui/mcp/registration/McpGuideResource.ts`;
    подключение `instructions` и ресурса только в `V8McpServer.createSession()` (не в `registerTools()`,
    чтобы не менять мок-контракт тестов) — `ui/mcp/V8McpServer.ts`;
  - зеркало AI-каталога для webview — `infra/ai/AiMcpConfiguration.ts` (`EXTENSION_MCP_TOOLS`, сейчас
    83 записи: одна `onecdev_add_metadata` вместо 45 корневых + дочерние и прямые, включая #351, #354, #355, #356, #357 и #430;
    форма `AiMcpToolInfo` не меняется), тексты ролей — `infra/skills/AiSkillsInstaller.ts`
    (`onecdev_add_metadata` + `kind`, `onecdev_check_platform`, без «отдельного инструмента на каждый тип»);
  - бюджет каталога — жёсткий, проверяется тестом `mcpToolsListBudget.test.ts` на реальном
    `@modelcontextprotocol/sdk` (`Client` + `InMemoryTransport`): **102 инструмента** в `tools/list`
    (76 прямых + 1 корневой add `onecdev_add_metadata` + 11 дочерних + 14 debug), сериализованный
    `JSON.stringify(listTools)` в UTF-8 ≤ **80 000 байт**, сумма длин `description` ≤ **18 000**
    символов, одно `description` ≤ **300** символов; старых 45 имён `onecdev_add_<root>` в каталоге
    нет, `kind` в JSON Schema содержит все 45 значений `ROOT_ADD_KINDS`, guide-ресурс и `instructions`
    не входят в `tools/list` и не увеличивают его размер. Описания инструментов краткие и не дублируют
    общие правила; при превышении бюджета сокращаются формулировки, а не лимиты;
  - тесты при любом изменении каталога/описаний: `mcpToolsCatalog.test.ts` (golden `title`/`description`/
    `schemaKeys` 76 прямых tools, дословно), `mcpToolsListBudget.test.ts` (102/80 КБ/18 000/300, enum,
    отсутствие старых root-имён, детерминизм), `mcpGuideResource.test.ts` (`listResources`/`readResource`/
    `instructions` через реальный SDK), `mcpNoUiAudit.test.ts` + `support/mcpNoUiScenarios.ts` (матрица
    102 = 76/12/14, новый инструмент без сценария роняет тест), `mcpAddTools.test.ts` (1 root + 11 дочерних,
    паритет с `EXTENSION_MCP_TOOLS`), а при правке текстов — `mcpSourceFileTools.test.ts` (точные
    `description`), `aiMcpConfiguration.test.ts`, `aiSkillsInstaller.test.ts`;
  - документация: [mcp-paths.md](../mcp-paths.md) (§6, §6.3 — `kind`/миграция со старых
    `onecdev_add_<root>`, §6.4 — дочерние tools), этот рецепт, инвариант бюджета/ресурса в
    [project-rules.md](../project-rules.md#mcp-сервер-для-ии-агентов).

- **Поддержка поставщика в MCP (issue #432)**: намеренный отказ — команды
  `onecdev.support.changeMode`/`disable`/`compare`/`loadUpdate`/`createDistribution` и CLI
  `support-*` не регистрируются MCP-инструментами и не входят в `ALLOWED_COMMANDS`
  `onecdev_execute_command` (`src/ui/mcp/registration/McpConfigLifecycleTools.ts`, только
  `refresh`/`importConfigurations`/`updateChangedConfigurations`): операции требуют модальных
  подтверждений, бэкапа и интерактивного выбора по каждому конфликту, молчаливый выбор
  недопустим. Сервисы поддержки — `src/infra/support/`, UI — `src/ui/commands/support/`,
  CLI — `src/cli/commands/support*`. Для автоматизации вне MCP используйте CLI с явными
  `-ConflictPolicy`/`-DecisionsFile`. Документация —
  [support-update-delivery.md](../support-update-delivery.md), тесты —
  `supportCommandsRegistration.test.ts`, `supportCliCommands.test.ts`,
  `supportConflictPrompt.test.ts`.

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
