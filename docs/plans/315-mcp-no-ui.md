# План: Исключить интерактивные диалоги VS Code из всех MCP-инструментов (#315)

## Критерии приёмки

- Для каждого зарегистрированного MCP-инструмента (`V8McpServer.registerTools`,
  `McpAddToolsRegistration`, `registerDebugTools`) есть автоматический сценарий в матрице
  `mcpNoUiAudit.test.ts`; при добавлении инструмента без сценария тест падает.
- При выполнении любого MCP-инструмента в штатной, ошибочной и конфликтной ветках перехватчик UI API
  фиксирует ноль вызовов `showInformationMessage`, `showWarningMessage`, `showErrorMessage`,
  `showQuickPick`, `showInputBox`, `createQuickPick`, `createInputBox`, `showOpenDialog`,
  `showSaveDialog`, `showWorkspaceFolderPick`, а также команд открытия UI (`vscode.diff`,
  `workbench.action.openSettings`, `onecdev.configureEnvironment`). Пассивный `withProgress` допустим.
- Модальное подтверждение захвата/получения хранилища и уведомление с действием «Сравнить» в MCP не
  вызываются; их текст, варианты и данные возвращаются в результате инструмента.
- `onecdev_repository_lock` при фактическом запуске Конфигуратора требует явный `confirm: true`; без него
  возвращает `decision-required` без побочных эффектов. Повторный захват собственной единицы остаётся
  идемпотентным и не требует повторного подтверждения и Конфигуратора.
- `onecdev_repository_update` выполняется без предварительного подтверждения, в том числе для корневой
  единицы; конфликты возвращаются машиночитаемо (пути локальной и сохранённой версии хранилища, хеши,
  вид конфликта, доступность записи, варианты `compare`/`replace`/`keep-local`). Продолжение по
  `conflictDecisionId` + `conflictResolution` проверяет актуальность локальных файлов, не повторяет
  `repository-update`/`repository-lock` и при повторе уже применённого решения не меняет файлы и БД.
- Отмена захвата с расходящимися файлами возвращает конфликты и безопасные действия; `rollbackFiles: true`
  по решению применяет откат без повторной отмены захвата в базе.
- `onecdev_execute_command` не показывает уведомлений о занятости, отсутствии изменений/целей, успехе,
  ошибках и предупреждениях автономного сервера; все они входят в `outcome`/`warnings`/`error`.
  При отказе быстрой загрузки или вопросе Конфигуратора `Да/Нет/Отмена` без `confirm: true` возвращается
  `decision-required` с текстом причины, вариантами и `continueWith`; с `confirm: true` операция
  продолжается без диалога. Секреты агента берутся из `SecretStorage`, не попадают в ответ и ошибки;
  при отсутствии секрета/логина возвращается структурированный отказ без ожидания UI.
- CF/CFE batch runners и `applyToDatabase` в MCP не показывают уведомлений (включая прерывание процесса и
  сбой применения); причина и сведения о частично выполненной операции доступны в результате/ошибке.
- `onecdev_debug_variables` не запрашивает разрешение через UI: доступ определяется заранее заданной
  machine-настройкой `onecdev.mcp.debugVariablesAccess` (по умолчанию `false`); при отказе возвращается
  `isError` с кодом `ACCESS_DENIED` и безопасным сообщением. Маскирование чувствительных имён и пароля базы
  сохранено; MCP-инструменты не умеют менять настройку/выдавать разрешение.
- Изменение исходника во время неинтерактивной отладки не показывает предупреждение, а приводит к
  `SOURCE_CHANGED` при следующем вызове. Закрытие MCP-подключения с активной отладкой пишет диагностику в
  журнал и не показывает уведомлений.
- Пользовательские UI-команды продолжают показывать прежние диалоги, QuickPick/InputBox и уведомления;
  регрессионные тесты ключевых UI-путей это подтверждают.
- 100% изменённого кода покрыто тестами (`npm run coverage:changed`), описания инструментов и документация
  соответствуют новому контракту; golden-каталог `mcpToolsCatalog.test.ts` обновлён вместе с контрактом.

## Затрагиваемые слои/файлы (по рецепту из docs/recipes/*.md)

- `src/domain/McpDecisions.ts` (новый): чистые типы структурированных решений MCP (`McpDecision`,
  `continueWith`, валидация), без `vscode`.
- `src/ui/commands/repository/RepositoryFileSyncShared.ts`: неинтерактивные callbacks, отчёты о конфликтах,
  `RepositoryConflictInfo`, удаление зависимости MCP от UI-диалогов, сохранение UI-профиля по умолчанию.
- `src/ui/commands/repository/RepositoryLockSync.ts`: передача планов конфликтов/выбора `keep-local`,
  возврат структурированных сведений о снимках/конфликтах, отказ от UI-действий для MCP.
- `src/ui/commands/repository/RepositoryUnlockSync.ts`: сбор сводки конфликтов отката, продолжение по
  `conflictDecisionId`/`rollbackFiles`, сохранение снимков до решения в MCP-ветке.
- `src/ui/commands/repository/RepositoryCommandRunner.ts`: MCP-путь без UI-уведомлений, `externalProgress`,
  причины ошибок в результате (существующий `executeRepositoryCli` сохраняет UI-профиль для команд).
- `src/ui/commands/repository/RepositoryLockStatusCommands.ts`: явный неинтерактивный `notify`/continuation
  для MCP `repository_status` (без `WINDOW_NOTIFIER`), сохранение UI-вызова без изменений.
- `src/ui/commands/repository/RepositoryExistingLocks.ts`: `resumeRepositoryLocks` возвращает
  машиночитаемую сводку (`adopted`, `failed`, `keptLocal`, `warnings`, `messages`) и принимает
  неинтерактивные deps; `reportBatch`/`reportFlowError` не показывают UI при MCP.
- `src/ui/commands/repository/RepositoryCommandDialogs.ts`: UI-диалоги остаются для пользовательских
  команд; `confirmRepositoryOperation` больше не используется MCP.
- `src/ui/commands/repository/RepositoryFullUpdate.ts`: не реализуем #314, файл не меняется; контракт
  решений/конфликтов выносится в общий `infra/repository/RepositoryPendingDecisions.ts` и `McpDecisions.ts`.
- `src/infra/repository/RepositoryPendingDecisions.ts` (новый): чистое хранилище отложенных решений
  конфликтов (манифест, сохранённые версии хранилища/снимки, проверка хешей, идемпотентная отметка
  применения), без `vscode`; TTL/очистка согласованы с `RepositoryTempCleanup.ts`.
- `src/infra/repository/RepositoryTempCleanup.ts`: учёт каталога отложенных решений при очистке, если
  он размещён под `.onecdev/repository/merge`/`pending`; без изменения формата существующих бэкапов.
- `src/ui/commands/repository/RepositoryResolution.ts` (новый, если понадобится UI-оркестрация продолжения):
  применение выбранного `MergeChoice` к сохранённому решению, проверка актуальности локальных хешей,
  возврат `changedFiles`/`conflicts`/`backups`/`warnings` и признака повторного воспроизведения.
- `src/ui/mcp/registration/McpRepositoryOperations.ts`: удаление `confirmOperation`/UI-notify, явные
  параметры (`confirm`, `conflictDecisionId`, `conflictResolution`), структурированный результат, карта
  исходов и `decision`.
- `src/ui/mcp/registration/McpRepositoryTools.ts`: без изменения состава инструментов истории; описания
  хранилища обновляются через `McpRepositoryOperations.ts`.
- `src/ui/commands/ext/ExtensionCommandRunner.ts`: `silent`/политика взаимодействия в `RunCliOptions` и
  `runAgentConfigurationOperation`; подавление уведомлений о прерывании/успехе/ошибке; неинтерактивные
  вопросы Конфигуратора (секреты/логин из защищённого хранилища, структурированный отказ для `Да/Нет`);
  `resolveFullSyncFallback`/`confirmFullSyncFallback` без модального окна в MCP; `runApplyDatabaseConfiguration`
  с `silent` и сбором причины/предупреждений; передача `silent` в batch/agent пути.
- `src/ui/commands/ext/configurationOperation.ts`: `runWithStandaloneServerStopped` возвращает
  предупреждения/ошибки в структурированном виде (и/или `onNotice`) вместо безусловных уведомлений;
  `showConfigurationCommandError` умеет складывать ошибку в sink для MCP; `configurationHooks` пробрасывает
  `silent`/`confirm`-политику и сбор обратной связи.
- `src/ui/commands/ext/configurationOperationBusy.ts`: UI-функция сохраняется; MCP-команды не вызывают её
  при наличии `ConfigurationTargetRequest`/MCP-политики.
- `src/ui/commands/ext/ExtensionCommands.ts`: для MCP-вызова (`ConfigurationTargetRequest`) подавление
  `showInformationMessage`/`showWarningMessage`/`notifyConfigurationOperationBusy`/`showConfigurationCommandError`;
  возврат `warnings`, `lockSync`, `decision-required`, `confirm`-продолжения; UI-ветка без запроса остаётся
  интерактивной; `resumeLocksAfterImport` передаёт неинтерактивные deps и собирает сводку.
- `src/ui/commands/ext/configurationCommandOutcome.ts`: новый статус `decision-required`, опциональные
  `warnings`/`lockSync`, обновление `CONFIGURATION_COMMAND_STATUSES` и `isConfigurationCommandSucceeded`.
- `src/ui/commands/ext/configurationTargetSelection.ts`: `confirm?: boolean` в `ConfigurationTargetRequest`
  и `ConfigurationSelectionArgs`; проверка недопустимости `confirm` для `refresh` на границе MCP.
- `src/ui/commands/ext/ConfigurationDumpRunner.ts`: `silent: true` для CLI/agent путей (нет уведомления о
  прерывании/ошибке; причина возвращается в `ConfigurationDumpResult`), без изменения протокола прогресса.
- `src/ui/commands/ext/CfFileCommandRunner.ts`: `silent` подавляет и уведомление о прерывании; проброс
  `onFailureReason`/причины в MCP-ответ; UI-вызовы без `silent` сохраняют уведомления.
- `src/ui/commands/ext/CfeBatchCommandRunner.ts`: `silent` в `runInternalCliCommand`, причина/предупреждения
  в `CfeBatchRunResult` и ошибке MCP; частичное применение отражается в сообщении/полях.
- `src/ui/mcp/registration/McpConfigLifecycleTools.ts`: обновление схемы `execute_command` (`confirm?`),
  описаний, преобразование `decision-required`/`warnings`/`error`; проброс `silent`/`onFailureReason` в
  CF/CFE/apply; сведения о частично выполненной операции в ошибках `load_cf`/`load_all_cfe`.
- `src/ui/mcp/McpDebugService.ts`: удаление `askAccess` и `vscode.window`; доступ по заранее настроенной
  функция/настройке, установка `access` при создании сеанса, `ACCESS_DENIED` в `variables`, логирование
  закрытия/сбоев восстановления точек в `outputChannel`, отсутствие UI при `dispose`.
- `src/ui/debug/DebugSessionController.ts`: сохранение `interactive` у активного сеанса; `warnSourceChanged`
  не показывает уведомление для неинтерактивных сеансов, но выставляет `sourceChanged` для `SOURCE_CHANGED`;
  интерактивные QuickPick/предупреждения сохраняются.
- `src/infra/debug/DebugSessionState.ts`: `DebugAccess` без ожидания UI (`granted`/`denied`; начальное
  состояние задаётся при создании), если команда решит убрать `pending` — обновить контракт и тесты.
- `src/ui/mcp/registration/McpDebugTools.ts`: описание `variables` без «после разрешения пользователя»,
  указание настройки/кода отказа; схема аргументов не расширяется.
- `package.json`: настройка `onecdev.mcp.debugVariablesAccess` (`boolean`, default `false`, scope `machine`,
  описание на русском), без новых MCP-инструментов и без изменения состава команд.
- `docs/mcp-paths.md`, `docs/repository-file-sync.md`, `docs/bsl-debugging.md`,
  `docs/mcp-server-lifecycle.md`, при необходимости `docs/recipes/mcp-server.md`: контракт неинтерактивных
  ответов, параметры, коды отказа, совместимость с #314, обновлённые описания инструментов.
- Тесты: `src/test/suite/support/uiInteractionGuard.ts` (новый перехватчик), `mcpNoUiAudit.test.ts` (новый),
  а также точечные правки существующих suites, перечисленных в этапах. `mcpToolsCatalog.test.ts` —
  обновление golden-описаний/схем при изменении параметров инструментов.

## Привязка к контрактам

- `META_TYPES`, `MetaPathResolver`, `PropertySchema`/`PROPERTY_SCHEMAS`, `TypedFieldPropertyRules` и
  ruleset `infra/xml/format/` не меняются: задача — транспортный/UI-контракт MCP и общих потоков команд.
- `MCP-путь записи` сохраняет единый post-mutation путь: изменения в файлах проекта по-прежнему идут через
  `suppressConfigurationReloadForFiles → markChangedConfigurationByFiles → refreshCacheForFiles/refresh →
  refreshActionsView` (`finishPostMutation`/`applyMergeWithPostMutation`); неинтерактивность не меняет
  порядок и не добавляет прямых записей XML/BSL в обход сервисов.
- `McpMutationGate` остаётся единым шлюзом ошибок/успеха; структурированные `decision-required` — обычный
  успешный JSON-результат инструмента (не `isError`), а ошибки формы/данных сохраняют текущий контракт.
- `ConfigurationOperationGuard` сохраняет аренду только на цепочку процесса/выгрузки; неинтерактивные
  вопросы и диалоги не удерживают аренду (запрет №18); guard занятости сообщается через `outcome: 'busy'`.
- Контракт с #314: `RepositoryConflictInfo` + `McpDecision` (`kind: 'conflict-resolution'`,
  `continueWith`, `conflictDecisionId`, `conflictResolution`) + `RepositoryPendingDecisions` — общий
  формат для будущего полного обновления из хранилища. В #315 не реализуем `RepositoryFullUpdate.ts`,
  не меняем `-force`/`-revised` и сценарий полного обновления; только фиксируем совместимый контракт,
  которому #314 сможет следовать без переделки MCP-слоя.
- Слои: `domain/McpDecisions.ts` без `vscode`/`fs`/`path`; `infra/repository/RepositoryPendingDecisions.ts`
  без `vscode`; UI-диалоги и `vscode.window` остаются только в `ui/` и только на UI-профиле по умолчанию.

## Риски и ограничения

- **#314 ещё не реализована.** Полное обновление из хранилища (`RepositoryFullUpdate.ts`) не входит в
  объём; меняем только контракт получения единицы/корневой единицы и общие типы/хранилище решений, чтобы
  #314 не пришлось ломать MCP-контракт. В плане и документации явно разделить реализованное в #315 и
  будущую реализацию полного обновления.
- **Секреты и привилегии.** Неинтерактивный ответ на вопрос о пароле/логине берёт значения из
  `ProjectSecretStorage` и настроек подключения и никогда не возвращает их в тексте ошибки/результата.
  Вопрос `Да/Нет/Отмена` не получает автоматическое «Да»: только явный `confirm: true` в следующем вызове.
  Разрешение на переменные отладки — machine-настройка, MCP не имеет инструмента её изменения; нельзя
  расширять привилегии при `dispose`/ошибке.
- **Идемпотентность и гонки.** Отложенное решение конфликтов должно сверять локальные хеши и состояние
  базы/выгрузки; при расхождении — новый `decision-required`/`state-changed` без повторного CLI и без
  перезаписи файлов. Повтор уже применённого `conflictDecisionId` возвращает сохранённый результат,
  другой `conflictResolution` с тем же id — конфликт запроса, а не повторная запись.
- **Временные файлы и BOM/EOL.** Не менять существующий `applyRepositoryMerge` (побайтовое копирование,
  сохранение BOM/EOL); отложенные решения и бэкапы чистить через `RepositoryTempCleanup`/`removePathWithRetries`,
  не оставлять хвосты при отмене/ошибке. Не писать в `example/` — только `mkdtemp`/копии фикстур.
- **Golden-тесты и контракт описаний.** `mcpToolsCatalog.test.ts` и проверки схем CFE/CF/добавления
  фиксируют `title/description/schemaKeys`; обновлять их синхронно с изменениями схем
  (`confirm`, `conflictDecisionId`, `conflictResolution`), не ослабляя проверку полноты каталога.
- **Тестовый перехват UI API.** `vscode.window`-методы в extension host можно подменять (так уже делают
  suites), но обязательно восстанавливать их в `teardown` и не ломать параллельные/последующие тесты;
  перехватчик должен фиксировать `createQuickPick`/`createInputBox` и UI-команды `executeCommand`, а не
  только `show*`. Для `withProgress`/`setTreeProcessingState` отдельно фиксировать допустимость
  пассивного прогресса.
- **UI-регрессия.** Условное ветвление по `ConfigurationTargetRequest`/`nonInteractive` легко случайно
  распространить на пользовательские команды; для каждой изменённой команды оставить/добавить тест UI-пути
  с реальными `showWarningMessage`/QuickPick-вызовами (через stub/шпион).
- **Покрытие 100%.** Новые ветки (`decision-required`, stale/replay, `ACCESS_DENIED`, отсутствие секрета,
  прерывание CLI, отказ/успех standalone, частичный откат) должны иметь прямые тесты; `/* c8 ignore */`
  только для тонких адаптеров `vscode`, как принято в проекте.
- **God-объекты/слои.** Не раздувать `ExtensionCommandRunner.ts` (~2000 строк уже сейчас) новыми
  сценариями: выносить контракт решений, неинтерактивные ответы агента и сбор обратной связи в отдельные
  модули (`domain/McpDecisions.ts`, при необходимости `ui/commands/ext/configurationInteraction.ts`), без
  новых «v2»-сервисов и без нарушения `domain ← infra ← ui`.

## Сигнатуры (контракт для implementer)

- `src/domain/McpDecisions.ts`:
  - `export type McpDecisionKind = 'confirmation' | 'conflict-resolution' | 'full-sync-fallback' | 'agent-question' | 'state-changed';`
  - `export interface McpDecisionContinueCall { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>>; }`
  - `export interface McpDecision { readonly kind: McpDecisionKind; readonly reason: string; readonly message: string; readonly options: readonly string[]; readonly required: boolean; readonly data?: Readonly<Record<string, unknown>>; readonly continueWith?: McpDecisionContinueCall; }`
  - `export function isMcpDecision(value: unknown): value is McpDecision;`
- `src/infra/repository/RepositoryConflictContract.ts`:
  - `export type RepositoryConflictKind = 'conflict-write' | 'conflict-delete';`
  - `export interface RepositoryConflictInfo { readonly path: string; readonly kind: RepositoryConflictKind; readonly localPath: string | null; readonly repositoryPath: string | null; readonly localHash: string | null; readonly repositoryHash: string | null; readonly baseHash: string | null; readonly writable: boolean; readonly options: readonly MergeChoice[]; }`
- `src/ui/commands/repository/RepositoryFileSyncShared.ts`:
  - расширить `RepositoryFileSyncDeps`: `readonly onConflictReport?: (report: RepositoryConflictReport) => void; readonly onMergeReport?: (report: RepositoryMergeReport) => void;` (UI-профиль поля не задаёт);
  - `export interface RepositoryConflictReport { readonly operation: 'lock' | 'update' | 'unlock'; readonly objectLabel: string; readonly conflicts: readonly RepositoryConflictInfo[]; readonly choice: MergeChoice | 'skip'; }`
  - `export interface RepositoryMergeReport { readonly operation: 'lock' | 'update' | 'unlock'; readonly objectLabel: string; readonly conflicts: readonly RepositoryConflictInfo[]; readonly backupDir?: string; readonly changedFiles: readonly string[]; readonly keptLocalFiles: readonly string[]; readonly backups: readonly string[]; readonly repositoryCopies: readonly string[]; }`
  - `export interface RepositoryFlowOutcome` допускает `'decision-required'` (UI-потоки его не возвращают);
    `resolveConflictChoice`, `reportMergeOutcome`, `applyMergeWithPostMutation` сообщают отчёты через deps.
  - `export function createNonInteractiveRepositoryDeps(base: RepositoryFileSyncDeps, capture: RepositoryFeedbackCollector, options: { readonly conflictResolution?: MergeChoice; readonly rollbackFiles?: boolean; readonly onDecision?: (decision: McpDecision) => void; }): RepositoryFileSyncDeps;`
  - `export interface RepositoryFeedbackCollector { readonly warnings: string[]; readonly messages: string[]; readonly conflicts: RepositoryConflictInfo[]; readonly changedFiles: string[]; readonly units: string[]; readonly backups: string[]; readonly decisions: McpDecision[]; }`
- `src/ui/commands/repository/RepositoryExistingLocks.ts`:
  - `export interface RepositoryResumeSummary { readonly adopted: readonly string[]; readonly failed: readonly { readonly unit: string; readonly reason: string }[]; readonly keptLocal: number; readonly warnings: readonly string[]; readonly messages: readonly string[]; }`
  - `export async function resumeRepositoryLocks(target: RepositoryTarget, services: RepositoryFileSyncServices, deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS, requested?: readonly string[], report?: ReportProgress): Promise<RepositoryResumeSummary>;`
- `src/infra/repository/RepositoryPendingDecisions.ts`:
  - `export interface PendingRepositoryDecision { readonly id: string; readonly operation: 'lock' | 'update' | 'unlock'; readonly createdAt: string; readonly expiresAt: string; readonly targetScopeKey: string; readonly path: string; readonly objectLabel: string; readonly recursive: boolean; readonly conflicts: readonly RepositoryConflictInfo[]; readonly payload: PendingDecisionPayload; }`
  - `export type PendingDecisionPayload = { readonly kind: 'merge'; readonly backupDir: string; readonly changedFiles: readonly string[]; readonly snapshotsSubject?: string } | { readonly kind: 'rollback'; readonly snapshotSubjects: readonly string[]; readonly changedFiles: readonly string[] };`
  - `export function writePendingRepositoryDecision(workspaceRoot: string, decision: PendingRepositoryDecision): void;`
  - `export function readPendingRepositoryDecision(workspaceRoot: string, id: string): PendingRepositoryDecision | undefined;`
  - `export function verifyPendingRepositoryDecision(workspaceRoot: string, decision: PendingRepositoryDecision): { readonly ok: true } | { readonly ok: false; readonly changed: readonly string[]; readonly conflicts: readonly RepositoryConflictInfo[] };`
  - `export function recordPendingDecisionResult(workspaceRoot: string, id: string, result: RepositoryResolutionResult): void;`
  - `export function readPendingDecisionResult(workspaceRoot: string, id: string): RepositoryResolutionResult | undefined;`
  - `export function discardPendingRepositoryDecision(workspaceRoot: string, id: string): void;`
- `src/ui/commands/repository/RepositoryResolution.ts`:
  - `export interface RepositoryResolutionRequest { readonly path: string; readonly configuration?: string; readonly conflictDecisionId: string; readonly conflictResolution: MergeChoice | 'rollback'; }`
  - `export interface RepositoryResolutionResult { readonly outcome: 'done' | 'failed' | 'busy' | 'state-changed'; readonly changedFiles: readonly string[]; readonly conflicts: readonly RepositoryConflictInfo[]; readonly backups: readonly string[]; readonly warnings: readonly string[]; readonly messages: readonly string[]; readonly replay?: boolean; readonly decision?: McpDecision; }`
  - `export async function resolveRepositoryPendingDecision(request: RepositoryResolutionRequest, services: CommandServices, deps: RepositoryFileSyncDeps): Promise<RepositoryResolutionResult>;`
- `src/ui/mcp/registration/McpRepositoryOperations.ts`:
  - `interface McpRepositoryOperationDeps { flow: RepositoryFileSyncDeps; pendingRoot?: string; }` (убрать `confirmOperation`);
  - входы `onecdev_repository_lock`: `{ path, configuration?, recursive?, confirm?: boolean }`; `onecdev_repository_update`: `{ path, configuration?, recursive?, version?, conflictDecisionId?, conflictResolution?: 'compare'|'replace'|'keep-local' }`; `onecdev_repository_unlock`: `{ path, configuration?, recursive?, force?, rollbackFiles?, conflictDecisionId? }`;
  - результат `RepositoryOperationOutput`: `path, target, outcome ('done'|'failed'|'interrupted'|'busy'|'cancelled'|'decision-required'), recursive, units, changedFiles, conflicts: string[], conflictDetails: RepositoryConflictInfo[], warnings, messages, decision?: McpDecision, completed?: string[]`.
- `src/ui/commands/ext/ExtensionCommandRunner.ts`:
  - `export interface ConfigurationProgressHooks` расширить: `readonly silent?: boolean; readonly onWarning?: (message: string) => void; readonly onFailureReason?: (reason: string) => void; readonly onDecisionRequired?: (decision: McpDecision) => void; readonly confirmFullSyncFallback?: boolean; readonly confirmAgentQuestions?: boolean;`
  - `RunCliOptions.silent?: boolean;` (подавляет interruption/success/error, прогресс остаётся пассивным);
  - `runApplyDatabaseConfiguration(target, workspaceFolder, outputChannel, secrets, showSuccessMessage = false, options?: { readonly silent?: boolean; readonly hooks?: ConfigurationProgressHooks }): Promise<boolean>`;
  - `export type AgentQuestionResolver = (message: AgentMessage, context: { readonly secrets: ProjectSecretStorage; readonly workspaceFolder: vscode.WorkspaceFolder; readonly rootPath: string }) => Promise<string | undefined>;`
  - `export class AgentQuestionDecisionError extends Error { constructor(readonly question: string, readonly code: 'AGENT_QUESTION' | 'AGENT_SECRET_MISSING', message: string); }` (без значений секретов в полях/сообщении).
- `src/ui/commands/ext/configurationOperation.ts`:
  - `export interface StandaloneServerGuardOutcome { readonly ok: boolean; readonly warnings: readonly string[]; readonly errors: readonly string[]; }`
  - `export async function runWithStandaloneServerStopped(services: CommandServices, operationTitle: string, operation: () => Promise<boolean>, report: ReportProgress, onNotice?: (level: 'warning' | 'error', message: string) => void): Promise<StandaloneServerGuardOutcome>;`
  - `export function showConfigurationCommandError(title: string, error: unknown, services: CommandServices, onMessage?: (message: string) => void): void;`
- `src/ui/commands/ext/configurationCommandOutcome.ts`:
  - `ConfigurationCommandOutcome` дополнить:
    `| { readonly status: 'decision-required'; readonly completed: readonly string[]; readonly decision: McpDecision; readonly warnings?: readonly string[] }`
    и опциональными `warnings?: readonly string[]`, `lockSync?: readonly RepositoryResumeSummary[]` в `done`/`failed`/`no-changes`/`no-targets`;
  - `CONFIGURATION_COMMAND_STATUSES` включает `'decision-required'`.
- `src/ui/commands/ext/configurationTargetSelection.ts`:
  - `ConfigurationTargetRequest` добавляет `readonly confirm?: boolean`; `ConfigurationSelectionArgs` добавляет `confirm?: boolean`; `parseConfigurationSelectionArgs` переносит `confirm` в request (`confirm: true` только при явном `true`); `isConfigurationTargetRequest` не меняет распознавание старого формата.
- `src/ui/mcp/registration/McpConfigLifecycleTools.ts`:
  - `onecdev_execute_command` схема: `{ command: enum, configurations?: string[], all?: boolean, confirm?: boolean }`; для `refresh` `confirm` запрещён; ответ содержит `decision` при `decision-required`, `warnings`, `lockSync`, `error`.
- `src/ui/mcp/McpDebugService.ts`:
  - `interface DebugServiceRuntime { asset: () => AdapterAsset | undefined; isVariableAccessAllowed: () => boolean; isTrusted: () => boolean; onTerminate: vscode.Event<vscode.DebugSession>; }` (убрать `askAccess`);
  - `DebugToolOperations.variables` при `access !== 'granted'` бросает `McpDebugError('ACCESS_DENIED', ..., false)`; `McpDebugError` коды остаются строковыми; `services` pick включает `'outputChannel'`.
- `src/ui/debug/DebugSessionController.ts`:
  - `running` хранит `{ sources, transport, stopped, sourceChanged, interactive }`; `warnSourceChanged(file)` для `interactive === false` только ставит `sourceChanged = true`; `DebugStartOptions.interactive` уже есть.
- `src/infra/debug/DebugSessionState.ts`:
  - `export type DebugAccess = 'granted' | 'denied';` (или оставить `'pending'` только как deprecated, но не выставлять — выбрать одно и синхронизировать docs/тесты); `constructor(readonly debugId: string, access: DebugAccess = 'denied')`.

## Этапы

### Этап 1: Контракт решений и тестовый перехват UI API

- файлы: `src/domain/McpDecisions.ts` (новый), `src/test/suite/support/uiInteractionGuard.ts` (новый),
  `src/test/suite/mcpDecisions.test.ts`, `src/test/suite/uiInteractionGuard.test.ts`.
- тесты: чистые проверки `isMcpDecision`/сериализации/`continueWith` на всех `kind`/ветках; самотест
  перехватчика: подмена и восстановление `showInformationMessage`/`showWarningMessage`/`showErrorMessage`/
  `showQuickPick`/`showInputBox`/`showOpenDialog`/`showSaveDialog`/`createQuickPick`/`createInputBox`,
  запись UI-команд `executeCommand` (`vscode.diff`, `workbench.action.openSettings`, `onecdev.configureEnvironment`),
  различение запрещённых вызовов и допустимого `withProgress`; `assertNoUi()`/`reset()`/`dispose()`.
- готово, когда: новые unit-тесты зелёные, `npm run compile`, `npm run lint`; существующие тесты не затронуты.

### Этап 2: Неинтерактивные потоки хранилища и структурированные конфликты

- файлы: `RepositoryFileSyncShared.ts`, `RepositoryLockSync.ts`, `RepositoryUnlockSync.ts`,
  `RepositoryCommandRunner.ts`, `RepositoryLockStatusCommands.ts`, `RepositoryExistingLocks.ts`,
  `McpRepositoryOperations.ts`, `ExtensionCommands.ts` (часть `resumeLocksAfterImport`/MCP-ветка),
  `src/infra/repository/RepositoryConflictContract.ts` (новый).
- изменения: `createNonInteractiveRepositoryDeps` и `RepositoryFeedbackCollector`; отчёты о конфликтах и
  слиянии в deps; MCP `lock/update/unlock/status` без `confirmOperation`/UI-notify/`openDiffs`;
  `lock` требует `confirm: true` для фактического запуска и остаётся идемпотентным для своего захвата;
  `update` без подтверждения, при конфликтах выбирает `keep-local` (чистые файлы синхронизируются,
  конфликтные сохранены, копии версии хранилища остаются в backup-каталоге) и возвращает
  `conflictDetails` + `decision` с вариантами; `unlock` возвращает конфликты отката и безопасные действия,
  `rollbackFiles: true` выполняет прежний откат; `status refresh` использует неинтерактивный `notify`/
  continuation; `resumeRepositoryLocks` возвращает сводку и MCP-импорт кладёт её в `lockSync`/`warnings`.
- тесты: `mcpRepositoryOperations.test.ts` (обновить старые ожидания подтверждений/уведомлений; кейсы
  lock без `confirm`, lock с `confirm`, повторный lock, busy до подтверждения, update без подтверждения,
  конфликт update/lock/partial lock, unlock с конфликтами и `rollbackFiles`, status refresh с переходами,
  отменённый AbortSignal, занятый guard, отключённое хранилище; проверять `conflictDetails` пути/хеши и
  отсутствие UI через `uiInteractionGuard`), `repositoryLockSync.test.ts` (UI-профиль диалогов сохраняется;
  MCP-профиль без диалогов; `resumeRepositoryLocks` сводка; ошибки снимков/выгрузки в warnings),
  `repositoryFileSyncDialogs.test.ts` (UI-`openMergeDiffs`/модальные окна не вызываются в MCP-профиле),
  `configurationOperationGuardCommands.test.ts` (импорт из MCP с подключённым хранилищем: `lockSync` в
  результате, ноль UI), `mcpToolsCatalog.test.ts` (обновить описания/схемы `repository_*`).
- готово, когда: связанные тесты, compile, lint зелёные; пользовательские команды хранилища по-прежнему
  показывают диалоги (регрессионные кейсы с дефолтными deps).

### Этап 3: Отложенные решения конфликтов и идемпотентное продолжение (#314-совместимый контракт)

- файлы: `src/infra/repository/RepositoryPendingDecisions.ts` (новый),
  `src/ui/commands/repository/RepositoryResolution.ts` (новый), `RepositoryLockSync.ts`,
  `RepositoryUnlockSync.ts`, `RepositoryFileSyncShared.ts`, `RepositoryTempCleanup.ts`,
  `McpRepositoryOperations.ts`.
- изменения: сохранение отложенного решения при конфликтах (манифест + сохранённые версии хранилища/
  снимки, TTL и очистка); `repository_lock`/`repository_update` принимают `conflictDecisionId` +
  `conflictResolution` (`compare`/`replace`/`keep-local`), `repository_unlock` — `conflictDecisionId` +
  `rollbackFiles`; продолжение проверяет актуальность локальных хешей (изменение → `state-changed`/
  новый `decision-required` без перезаписи), применяет выбор без повторного `repository-lock`/`repository-update`/
  `repository-unlock`, обновляет хеш-кэш/навигатор через общий post-mutation; повтор того же `decisionId`
  возвращает сохранённый результат (`replay: true`), другой выбор с тем же id — ошибка запроса; для
  `unlock` снимки не удаляются до решения, `keep-local` закрывает решение и удаляет снимки штатно.
- тесты: на копиях `example/2.21/src/cf` и `example/2.21/src/cfe/EVOLC`/`createLockWorkspace` —
  конфликт update/lock/unlock, сохранение и чтение pending-манифеста, `compare`/`replace`/`keep-local`,
  повтор после применения (файлы/хеши/результат не меняются, CLI не вызывается), изменение локального
  файла между вызовами, истёкший/удалённый id, неверный id/чужая цель, `rollbackFiles`, очистка
  временных каталогов/снимков; проверить BOM/EOL на файле из фикстуры после merge; отдельный тест, что
  форма решения пригодна для будущего #314 (`McpDecision` + `RepositoryConflictInfo` без `vscode`).
- готово, когда: связанные тесты, compile, lint зелёные; `RepositoryFullUpdate.ts` не изменён; документация
  типов фиксирует контракт для #314.

### Этап 4: Неинтерактивные операции Конфигуратора, CF/CFE и `onecdev_execute_command`

- файлы: `ExtensionCommandRunner.ts`, `configurationOperation.ts`, `configurationOperationBusy.ts`,
  `ExtensionCommands.ts`, `configurationCommandOutcome.ts`, `configurationTargetSelection.ts`,
  `ConfigurationDumpRunner.ts`, `CfFileCommandRunner.ts`, `CfeBatchCommandRunner.ts`,
  `McpConfigLifecycleTools.ts`, при необходимости новый `src/ui/commands/ext/configurationInteraction.ts`
  (типы/помощники сбора обратной связи и неинтерактивных вопросов, без `vscode`/с минимумом UI-адаптера).
- изменения: `silent`/`hooks` во всех runner'ах, подавление уведомлений о прерывании/успехе/ошибке;
  структурированный результат standalone-сервера в `warnings` независимо от успеха операции;
  `showConfigurationCommandError`/busy без UI для MCP; неинтерактивные вопросы агента: пароль из
  `ProjectSecretStorage`, логин из настроек подключения, отсутствие секрета → `failed` без UI и без
  значений; `Да/Нет/Отмена` → `decision-required` с вопросом и `continueWith` при `confirm: true`;
  `confirmFullSyncFallback` без модального окна: без `confirm` → `decision-required` с причиной и
  `continueWith`, с `confirm` → полная загрузка; отказ хранилища → warning/error в результате;
  `execute_command`: `confirm?` в схеме, `decision-required`/`warnings`/`lockSync` в ответе, `refresh`
  без `confirm`; `dump_cf`/`load_cf`/`dump_all_cfe`/`load_all_cfe` с `silent`, причинами ошибок и
  частичным состоянием (`loaded`/`applied`/`stateUncertain`) в ответе/ошибке; `applyToDatabase` вызывает
  `runApplyDatabaseConfiguration` с `silent`/hooks; UI-команды без `ConfigurationTargetRequest` сохраняют
  прежние уведомления/модальные окна/`notifyConfigurationOperationBusy`.
- тесты: `configurationOperationGuardCommands.test.ts` (MCP import/update: нет busy/no-changes/no-targets/
  success-уведомлений; busy/error/warnings/decision-required/confirm-продолжение; UI-путь сохраняет
  уведомления/пикеры; standalone warning/error в результате; import с resume locks), `configurationProgress.test.ts`
  (полная загрузка: отказ/подтверждение/агент -> decision-required, confirm=true -> выполнение, UI-модалка
  по-прежнему вызывается), `mcpConfigLifecycleCfTools.test.ts`/`mcpCfeBatchTools.test.ts` (silent,
  прерывание, сбой apply, частичное состояние, отсутствие UI), `extensionCommandRunnerAgentSecrets.test.ts`
  (пароль/логин из секретов, отсутствие секрета, вопрос Да/Нет, секреты не в результате/журнале),
  `partialLoadRefusal.test.ts` (отказ хранилища без UI и с текстом в результате), `mcpToolsCatalog.test.ts`
  (новая схема `execute_command`, статус `decision-required`).
- готово, когда: связанные тесты, compile, lint зелёные; UI-регрессия подтверждена; покрытие новых веток 100%.

### Этап 5: Неинтерактивная отладка MCP и разрешение доступа

- файлы: `McpDebugService.ts`, `DebugSessionController.ts`, `DebugSessionState.ts`,
  `McpDebugTools.ts`, `package.json`, `docs/bsl-debugging.md` (текст контракта можно обновить вместе с
  кодом), тесты `mcpDebugService.test.ts`, `debugSessionController.test.ts`, `debugSessionState.test.ts`,
  `mcpDebugTools.test.ts` (при изменении описаний), при необходимости `mcpToolsCatalog.test.ts`.
- изменения: `onecdev.mcp.debugVariablesAccess` (boolean, default false, machine scope) читается
  `DebugServiceRuntime`; при создании сеанса `access` = `granted` только при разрешении (и доверенной
  папке), иначе `denied`; `onecdev_debug_variables` при `denied` отдаёт `isError` `ACCESS_DENIED` с
  текстом про настройку, не возвращая значения; при `granted` сохраняются маскирование `SENSITIVE` и
  пароля из SecretStorage; `askAccess`/все `vscode.window.show*` удалены; `dispose` логирует
  «отладка остаётся под управлением VS Code»/сбой восстановления точек в `outputChannel`; `status`
  отражает `access: denied`/`granted`; `DebugSessionController.warnSourceChanged` для `interactive:false`
  не показывает предупреждение, но позволяет `McpDebugService.requireActive` вернуть `SOURCE_CHANGED`;
  интерактивные сценарии контроллера (QuickPick, сохранение, предупреждение об изменениях) не меняются.
- тесты: `mcpDebugService.test.ts` — denied по умолчанию (структурированный отказ, `masked`/значения не
  раскрываются), granted с маскированием и паролем, переключение настройки не расширяет права текущего
  сеанса/не выдаётся агентом, `dispose` без UI и с записями журнала, `SOURCE_CHANGED` без UI; проверка
  `package.json` (default/scope/описание настройки); `debugSessionController.test.ts` — неинтерактивный
  старт не показывает предупреждений, интерактивный по-прежнему показывает; `mcpDebugTools.test.ts` —
  текст описания/код `ACCESS_DENIED` проходит через `CallToolResult.isError`; `uiInteractionGuard` на
  всех debug-инструментах.
- готово, когда: связанные тесты, compile, lint зелёные; права не расширяются автоматически; маскирование
  подтверждено тестами.

### Этап 6: Сквозной аудит всех MCP-инструментов и регрессия UI-команд

- файлы: `src/test/suite/mcpNoUiAudit.test.ts` (новый), при необходимости `src/test/suite/support/mcpNoUiScenarios.ts`
  (сценарии/фикстуры), правки существующих suites для полноты матрицы, `mcpToolsCatalog.test.ts`.
- изменения/тесты: матрица `MCP_NO_UI_MATRIX` покрывает все 66 прямых tool из `registerTools`, 56 add-tools
  `McpAddToolsRegistration` и 14 `onecdev_debug_*` (итого 136 имён; при изменении состава тест падает с
  списком непокрытых). Для каждой группы — минимум штатный и ошибочный/конфликтный сценарий на временной
  копии `example/2.20/src/cf`, `example/2.21/src/cf`, `example/2.21/src/cfe/EVOLC` или через внедрённые
  deps/реальный репозиторный стенд (`createLockWorkspace`/`createPartialDumpFixture`) с `uiInteractionGuard`;
  отдельные кейсы: `lock/update/unlock/status`, `execute_command` (busy, no-changes, no-targets, failed,
  decision-required, confirm), CF/CFE silent/ошибка/apply, `debug_*` (denied/granted, close, source change),
  навигация/свойства/метаданные/формы/макеты/роли/подсистемы — успех и отказ ввода; `onecdev.refresh` не
  показывает диалогов; проверить, что перехватчик не видит UI-команд `vscode.diff`/`openSettings`.
  Отдельный блок UI-регрессии: пользовательские команды (`importConfigurations`/`updateChangedConfigurations`
  без запроса, `repository_lock`/`update` UI, `repository.fullUpdate` confirm, `debug` интерактивный) всё ещё
  вызывают ожидаемые диалоги/уведомления.
- готово, когда: `mcpNoUiAudit.test.ts` зелёный, все существующие тесты зелёные, `npm run coverage:changed`
  = 100%, compile/lint без предупреждений.

### Этап 7: Документация и финальная сверка контракта

- файлы: `docs/mcp-paths.md` (§6 таблица, §6.2 CF/CFE, §6.5 хранилище + отложенные решения и #314,
  §6.6 `execute_command` + `confirm`/`decision-required`, §6.7 отладка и настройка доступа),
  `docs/repository-file-sync.md` (раздел «Операции хранилища через MCP»: нет подтверждений/окон сравнения,
  структура конфликтов/решений, идемпотентность, связь с #314), `docs/bsl-debugging.md` (MCP-доступ,
  отказ `ACCESS_DENIED`, отсутствие UI, журнал закрытия), `docs/mcp-server-lifecycle.md` (закрытие сеанса
  отладки и диагностика), при необходимости `docs/recipes/mcp-server.md` (актуальные тесты/файлы),
  `package.json` (описание настройки уже в этапе 5).
- тесты: проверка документации не требуется отдельным unit-тестом, но `mcpToolsCatalog.test.ts` и
  `mcpPaths`-согласованность (если есть существующие проверки) должны быть зелёными; сверить, что описания
  инструментов в коде не обещают диалогов/подтверждений в редакторе.
- готово, когда: документация соответствует фактическим схемам/исходам/кодам ошибок; в документации явно
  указано, что полное обновление из хранилища (#314) использует тот же контракт решений, но реализуется
  отдельной задачей.
