# План: MCP-отладка BSL на Windows x64, attach, handoff и scope thread (#337)

Источник задачи — issue `iljyxa/onecdev#337`. Базовый контракт отладки и границы реализации —
[252-bsl-debugger.md](./252-bsl-debugger.md), инструкция — [bsl-debugging.md](../bsl-debugging.md),
MCP-контракт — [mcp-paths.md §6.7](../mcp-paths.md#67-отладка-bsl), жизненный цикл —
[mcp-server-lifecycle.md](../mcp-server-lifecycle.md#сеанс-отладки-bsl-и-владелец-mcp).

Решения по спорным пунктам фиксируются сразу:

- **attach** (пункт 2 issue) в продукте остаётся явно неподдерживаемым: надёжного способа обнаружить
  работающий `dbgs`/цель нет, а проба #252 и upstream `DebugTargetsRequest` не дали стабильного результата.
  Схема и инструменты `targets`/`select_target` сохраняются для прямого отказа `UNSUPPORTED`; отказ
  закрепляется тестами и документацией. Сырая стендовая проба остаётся только под отдельным opt-in флагом.
- **`debug_continue` `scope: "thread"`** реализуется: в закреплённом адаптере
  `HandleContinueRequestAsync` передаёт `SingleThread` и возвращает `AllThreadsContinued = SingleThread != true`,
  а шаг уходит только в target выбранного потока. Нужно снять текущий отказ, покрыть DAP-аргумент и
  частичное продолжение тестами и проверить на Windows-стенде.
- **Передача ручного сеанса** реализуется через общий на окно координатор заявок и явные команды
  пользователя; MCP сам себе права не выдаёт, диалогов не показывает, чужой клиент 1С не закрывает.
- **win-x64 архив**: в репозитории и на диске проверенного архива нет; `.NET SDK` на текущей машине
  отсутствует (есть только runtime). Последний релиз upstream — `v0.4.1` (2026-09-25), в нём дефект
  step-команд; PR #19 (`0debd4004c8886290607ae51d4405e7dc287632f`) смержен, но релиза с ним нет.
  Закреплять `win-x64` v0.4.1 (`1daed8…`) нельзя. Этап 1 собирает автономный `win-x64` из точного коммита
  `0debd40` и фиксирует фактический SHA-256/entry; если к началу этапа upstream опубликует релиз с PR #19,
  предпочтителен проверенный официальный ассет с фиксированным HTTPS URL и SHA-256.

## Критерии приёмки

1. `selectAdapterAsset('win32', 'x64')` возвращает закреплённый `win-x64` ассет (`version`, `entry`,
   `sha256`); `AdapterInstaller` проверяет/импортирует/ZIP-распаковывает его на Windows, включая точку входа
   `OnecDebugAdapter.exe`; для локального стендового архива `url` не задан (только импорт проверенного ZIP),
   импорт с неверным SHA-256 отвергается.
2. `onecdev_debug_capabilities` на Windows x64 (доверенный workspace, настроенная файловая ИБ, установленный
   адаптер) возвращает `modes: ['launch']`, `adapterAvailable: true`; `onecdev_debug_start` с `mode: 'launch'`
   не возвращает `UNSUPPORTED`.
3. На Windows x64 через реальный Streamable HTTP MCP SDK (`mcpDebug.integration.test.ts`, opt-in) на
   изолированной файловой ИБ проходит сквозной цикл: capabilities → start с точкой → wait до `stopped` →
   threads → stack (канонический путь/строка) → scopes → variables (сначала `ACCESS_DENIED`, затем после
   machine-настройки — вложенное значение `42`) → step into/over/out → continue (`scope: 'thread'` и `'all'`)
   → set_breakpoints/снятие → stop → повторный start → освобождение аренды ИБ. В ответах и журнале нет
   значения секретных переменных/пароля; снимок файлов workspace до и после совпадает.
4. Автотесты `continue scope: 'thread'`: DAP-запрос содержит `singleThread: true` (проверяемый внутренний
   `__onecdevStopId` вырезается); второй остановленный поток сохраняет свой `stopId`, ссылки первого
   инвалидируются; `scope: 'all'` отправляет `singleThread: false`.
5. Явный контракт attach закреплён тестами: `capabilities.attach === false`; `start` с `mode: 'attach'` или
   `targetId` возвращает `UNSUPPORTED` без запуска адаптера и без аренды; `targets`/`select_target` для
   известного `debugId` — `UNSUPPORTED`, для чужого/неизвестного — `NOT_FOUND`, DAP-запрос не отправляется.
6. Передача ручного сеанса: `capabilities({configuration, requestHandoff: true})` создаёт краткоживущую
   заявку и возвращает `handoffRequest: { code, expiresInSeconds }` без открытия UI и без чужих `debugId`;
   без `requestHandoff` заявка не создаётся; повтор владельца заменяет его заявку; лимит заявок даёт
   `TARGET_BUSY`. Команды `onecdev.debug.handoffToAgent` и `onecdev.debug.revokeHandoff`:
   первая показывает пользователю ожидающие заявки (код) и передаёт только текущий ручной сеанс одного
   подключения, вторая отзывает управление. Переданный сеанс виден в `status` только владельцу, у него
   `origin: 'handoff'`, актуальные `threads/stopId` (включая уже остановленный поток), доступ к переменным
   фиксируется в момент передачи (`granted` только при включённой machine-настройке и доверенной папке).
   `stop` переданного сеанса, отзыв и закрытие MCP-подключения освобождают управление и восстанавливают
   пользовательские точки, но **не** вызывают `stopDebugging` и не завершают клиент 1С.
7. Ручной F5 и MCP-отладка не мешают друг другу: занятая база блокирует второй запуск до освобождения
   аренды (без остановки первого сеанса); закрытие MCP-подключения с запущенным собственным/переданным
   сеансом оставляет отладку VS Code живой, сбрасывает `access` в `denied`, пишет безопасную диагностику
   в `outputChannel` без UI и не содержит секретов; ручной Stop завершает переданный MCP-сеанс.
8. Все этапы завершаются зелёными связанными тестами, `npm run compile`, `npm run lint`; новые ветки кода
   покрыты тестами на 100% patch coverage; финальный QA-гейт и стендовые протоколы фиксируют фактические
   версии 1С/ОС/адаптера без неподтверждённых заявлений.

## Затрагиваемые слои/файлы (по рецептам)

Рецепты: [database.md](../recipes/database.md) (отладка BSL), [mcp-server.md](../recipes/mcp-server.md)
(MCP-отладка), стандарт [vscode-extension-best-practices.md](../vscode-extension-best-practices.md).

- `src/infra/debug/AdapterManifest.ts`: вторая запись `VERIFIED_ADAPTER_ASSETS` для `win-x64`
  (локальный стендовый архив без `url`; либо официальный релиз с `url`, если он появился и проверен).
- `src/infra/debug/AdapterArchive.ts`, `AdapterInstaller.ts`: проверить/при необходимости поправить
  платформенные проверки для `win-x64` (`entry` с `.exe`, отсутствие chmod на Windows, кэш `program/`).
  Сигнатуры установщика не меняются.
- `src/infra/debug/AdapterProcessTree.ts` (новый): платформенная проверка жизни процесса/группы и
  завершение только процесса адаптера; без `vscode`.
- `src/ui/debug/DebugAdapterProcess.ts`: инъекция spawn для тестов, `windowsHide`, замена локальной
  POSIX-групповой логики на `AdapterProcessTree`; на Windows не убивать дерево 1cv8c/dbgs.
- `src/infra/debug/DebugSessionState.ts`: `capture()`/`restore()` состояния остановок для передачи
  ручного сеанса.
- `src/infra/debug/DebugHandoffRegistry.ts` (новый): чистая машина заявок/выдач/отзыва/истечения/лимитов.
- `src/ui/debug/DebugBreakpoints.ts`: `addOnChanged`, `clearAndRestore` для повторного использования
  прокси переданного ручного сеанса без потери пользовательских точек.
- `src/ui/debug/DebugHandoffCoordinator.ts` (новый): владельцы MCP, заявки, grant/revoke, UI-команды
  пользователя, обработка завершения сеанса; реализует `DebugHandoffHost`.
- `src/ui/debug/DebugSessionController.ts`: пассивное состояние/прокси точек ручных сеансов, методы
  `getManualSession`/`resolveManualSession`/`handOffToAgent`/`revokeHandoff`, публичный `handoff`.
- `src/ui/mcp/McpDebugService.ts`: `scope: 'thread'`, `requestHandoff` в capabilities, владение переданным
  сеансом, `origin`, освобождение при `stop`/отзыве/закрытии, отказ attach, общий учёт точек сеанса.
- `src/ui/mcp/registration/McpDebugTools.ts`: строгие схемы уже содержат нужные поля; менять только
  описания при необходимости (тогда обновить golden каталога `mcpToolsCatalogBaseline.ts`).
- `src/ui/mcp/V8McpServer.ts`: сигнатура не меняется (использует `DebugSessionController` как раньше).
- `src/ui/commands/db/DbCommands.ts`, `src/ui/commands/ProjectCommandRegistry.ts`, `package.json`: две
  новые команды `onecdev.debug.handoffToAgent`, `onecdev.debug.revokeHandoff`.
- Тесты: `debugAdapterInstaller.test.ts`, `debugProvider.test.ts`, `debugSessionController.test.ts`,
  `adapterConfiguration.test.ts` (при необходимости), `debugAdapterProcess.test.ts`,
  `adapterProcessTree.test.ts` (новый), `debugAdapter.integration.test.ts`, `debugSessionState.test.ts`,
  `debugBreakpoints.test.ts`, `debugHandoffRegistry.test.ts` (новый),
  `debugHandoffCoordinator.test.ts` (новый), `mcpDebugService.test.ts`, `mcpDebugTools.test.ts`,
  `mcpDebugSessions.test.ts` (новый), `mcpDebug.integration.test.ts`,
  `support/mcpNoUiScenarios.ts`, `support/mcpToolsCatalogBaseline.ts`.
- Документация: `docs/bsl-debugging.md`, `docs/mcp-paths.md` §6.7, `docs/mcp-server-lifecycle.md`,
  `docs/recipes/database.md`, `docs/recipes/mcp-server.md`, `NOTICE` (при необходимости раздел
  `docs/architecture.md`).
- Стендовая сборка адаптера — вне репозитория (не коммитить бинарники/ZIP); в репозитории только
  закреплённые хэш/entry/версия и документация происхождения.

## Привязка к контрактам

- `META_TYPES`/`MetaPathResolver`: не расширяются; канонические пути и принадлежность модулей уже идут
  через `McpDebugSources` (`parseCanonicalPath`, `META_TYPES`, `isModuleSlotValid`, `MetaPathResolver`).
  Новых реестров типов/путей не вводить.
- `PropertySchema`/ruleset/XML/post-mutation: не затрагиваются; отладка не пишет XML/BSL и не вызывает
  post-mutation. Служебные файлы сеанса — только в `globalStorageUri/debug/...`, не в workspace.
- Слои: `infra/debug` без `vscode` и `cli`; `ui/debug`/`ui/mcp` используют только сервисы и контракты
  infra; `DebugAdapterProcess` остаётся единственным местом запуска процесса адаптера.
- MCP-контракт и канон путей — таблица §6.7 `mcp-paths.md`; секреты/маскирование и `ACCESS_DENIED` уже
  реализованы и расширяются на переданный сеанс без изменения machine-настройки.

## Риски и ограничения

- **Происхождение win-x64 архива и лицензия.** Локальная стендовая сборка не является релизом onecdev;
  `Microsoft.VisualStudio.Shared.VSCodeDebugProtocol` распространяется по отдельным условиям. Без
  проверенного архива нельзя объявлять Windows поддержанной. Хэш берётся только из фактически собранного
  и проверенного ZIP; нельзя копировать хэш v0.4.1 или придумывать его. Для сборки нужен .NET SDK 8.0.x
  (на машине сейчас только runtime); проверить доступность SDK/сети до начала этапа 1 и зафиксировать
  результат в резюме этапа. Если SDK получить нельзя, этап 1 блокирован — не подменять его фиктивным
  хэшем и не включать непроверенный ассет.
- **Windows-процессы.** В Windows нет POSIX-групп: `process.kill(-pid)` не работает, `child.kill()`
  завершает процесс жёстко. Нельзя убивать дерево процессов (`taskkill /T`) в продукте: там клиент 1С
  с возможными несохранёнными данными. Аренда на Windows освобождается после подтверждённого выхода
  процесса адаптера; `dbgs` должен завершиться сам по `--ownerPID`. Стенд обязан проверить отсутствие
  зависших `dbgs`/чужих клиентов; `taskkill /T` допустим только в очистке opt-in теста, который сам создал
  изолированную ИБ.
- **Передача сеанса.** Нужно сохранить пользовательские точки до/после (прокси должен быть установлен с
  начала ручного сеанса, иначе первый `set_breakpoints` агента перезапишет точки пользователя);
  состояние остановленного потока до передачи должно переноситься (`capture/restore`), иначе агент не
  увидит уже открытую остановку. Гонки событий adaptера и команд MCP закрываются существующей очередью
  мутаций и проверкой `stopId`; отзыв/закрытие должны быть идемпотентны и не бросать исключений в UI.
- **Безопасность handoff.** Код заявки не является правом доступа: выдача выполняется только явным
  действием пользователя в UI; MCP не принимает код в аргументах и не открывает диалогов; один активный
  владелец на сеанс; при отзыве/закрытии доступ сбрасывается в `denied`; чужие `debugId` дают `NOT_FOUND`.
- **Attach.** Не имитировать attach новым launch; не сканировать сеть/порты. При появлении надёжного
  обнаружения цели в upstream решение пересматривается отдельной задачей.
- **Покрытие и God-объекты.** `DebugSessionController` растёт умеренно; handoff вынесен в отдельный
  координатор/реестр. Платформенные ветки не прятать за `process.platform` внутри тестов: проверяемые
  функции принимают `platform`/probe или spawn-инъекцию, чтобы 100% patch coverage достигалось на любой ОС.
- **Стенд.** Доступны 1С `8.3.27.1606`, `8.3.27.2342`, `8.5.4.2072`, во всех есть `dbgs.exe`. Не
  запускать тесты на рабочих ИБ; каждая проба создаёт временную файловую ИБ через `CREATEINFOBASE` и
  `LoadConfigFromFiles` из `src/test/fixtures/debug-probe` во временном каталоге.

## Сигнатуры (контракт для implementer)

- `src/infra/debug/AdapterManifest.ts`:
  - запись `AdapterAsset` для `rid: 'win-x64'`, `version: '0.4.1-pr19-0debd40'`, `entry: 'onec-debug-adapter/OnecDebugAdapter.exe'`, `sha256: <фактический SHA-256 проверенного архива>`, `url` отсутствует (либо официальный релиз с `url` после проверки);
  - `choose...` не требуется: `selectAdapterAsset(platform, arch, assets?)` уже возвращает `win-x64` для `win32/x64`; поведение закрепить тестами.
- `src/infra/debug/AdapterProcessTree.ts`:
  - `export type ProcessProbe = (pid: number, signal: number) => void;`
  - `export function isProcessTreeAlive(pid: number, platform?: NodeJS.Platform, probe?: ProcessProbe): boolean;` — для `win32` проверяет только процесс `pid`, для POSIX — группу `-pid`; `ESRCH` = мертв, остальные ошибки/успех = жив; невалидный `pid <= 0` = `false`.
  - `export function terminateAdapterProcess(child: Pick<ChildProcess, 'pid' | 'kill'>, platform?: NodeJS.Platform): void;` — `win32`: `child.kill()` без сигнала; POSIX: `child.kill('SIGTERM')`; дерево не завершается.
- `src/ui/debug/DebugAdapterProcess.ts`:
  - `export type AdapterSpawn = (executable: string, cwd: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;`
  - `export function spawnAdapterProcess(executable: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams;` — `spawn(executable, [], { cwd, detached: process.platform !== 'win32', windowsHide: true, env })`.
  - конструктор: `(executable, configuration, lease, ended, breakpoints?, onRequest?, spawnAdapter: AdapterSpawn = spawnAdapterProcess)`; `isGroupAlive` удаляется в пользу `isProcessTreeAlive`, `kill('SIGTERM')` — в пользу `terminateAdapterProcess`.
- `src/infra/debug/DebugSessionState.ts`:
  - `export interface DebugStateTransfer { state: 'running' | 'stopped'; threads: DebugThread[]; allStoppedReason?: string; }`
  - `capture(): DebugStateTransfer;` — копия потоков/`stopId`/причин; допустимо для `running`/`stopped` (иначе `DebugStateError('INVALID_STATE', ...)`).
  - `restore(value: DebugStateTransfer): void;` — только для нетерминального состояния; очищает кэши ссылок/исполнения, восстанавливает потоки и состояние, делает `touch()`.
- `src/infra/debug/DebugHandoffRegistry.ts`:
  - `export type DebugHandoffErrorCode = 'HANDOFF_NOT_FOUND' | 'HANDOFF_CONFLICT' | 'HANDOFF_LIMIT';`
  - `export class DebugHandoffError extends Error { constructor(readonly code: DebugHandoffErrorCode, message: string); }`
  - `export interface DebugHandoffPending { readonly id: string; readonly code: string; readonly ownerId: string; readonly createdAt: number; readonly expiresAt: number; }`
  - `export interface DebugHandoffGrant { readonly requestId: string; readonly ownerId: string; readonly sessionId: string; readonly grantedAt: number; }`
  - `export interface DebugHandoffRegistryOptions { ttlMs?: number; maxPending?: number; now?: () => number; generateCode?: () => string; generateId?: () => string; }` (по умолчанию `ttlMs = 300000`, `maxPending = 8`, `Date.now`, 8-символьный код без неоднозначных символов, `randomUUID`).
  - `export class DebugHandoffRegistry`:
    - `readonly ttlMs: number;`
    - `constructor(options?: DebugHandoffRegistryOptions);`
    - `request(ownerId: string): DebugHandoffPending` — удаляет истёкшие, заменяет заявку того же владельца, лимит → `HANDOFF_LIMIT`;
    - `pending(): readonly DebugHandoffPending[]` — только неистёкшие, копии;
    - `grant(code: string, sessionId: string): DebugHandoffGrant` — код обрезается/нормализуется к верхнему регистру; неизвестный/истёкший → `HANDOFF_NOT_FOUND`; занятый сеанс или уже выданный другому владельцу сеанс → `HANDOFF_CONFLICT`;
    - `grantForSession(sessionId: string): DebugHandoffGrant | undefined;`
    - `revoke(sessionId: string): DebugHandoffGrant | undefined;`
    - `revokeOwner(ownerId: string): DebugHandoffGrant[];`
    - `terminate(sessionId: string): void`.
- `src/ui/debug/DebugBreakpoints.ts`:
  - `addOnChanged(listener: (debugId: string) => void): () => void;` — дополнительный слушатель изменений (конструкторский callback сохраняется);
  - `async clearAndRestore(debugId: string): Promise<void>;` — очищает только группы агента, дожидается восстановления пользовательских точек и сохраняет прокси/сессию привязанной для повторной передачи.
- `src/ui/debug/DebugHandoffCoordinator.ts`:
  - `export interface ManualDebugSession { session: vscode.DebugSession; sources: DebugSources; state: DebugSessionState; breakpoints: DebugBreakpoints; }`
  - `export interface DebugHandoffOwnerHandlers { onGrant(session: vscode.DebugSession): void; onRevoke(sessionId: string): Promise<void> | void; }`
  - `export interface DebugHandoffRequest { code: string; expiresInSeconds: number; }`
  - `export interface DebugHandoffRegistration { request(): DebugHandoffRequest; release(sessionId: string): void; dispose(): void; }`
  - `export interface DebugHandoffHost { register(handlers: DebugHandoffOwnerHandlers): DebugHandoffRegistration; }`
  - `export interface DebugHandoffPendingView { code: string; expiresAt: number; }`
  - `export class DebugHandoffCoordinator implements DebugHandoffHost, vscode.Disposable`:
    - `constructor(getManual: (sessionId: string) => ManualDebugSession | undefined, resolveManual: (active: vscode.DebugSession | undefined) => ManualDebugSession | undefined, registry?: DebugHandoffRegistry, diagnostics?: Pick<vscode.OutputChannel, 'appendLine'>);`
    - `register(handlers): DebugHandoffRegistration` — `request()` создаёт/заменяет заявку, `release(sessionId)` снимает только выданную этому владельцу заявку, `dispose()` снимает заявки и выдачи владельца;
    - `listPending(): readonly DebugHandoffPendingView[];`
    - `async grant(session: vscode.DebugSession, code: string): Promise<void>` — проверяет, что сеанс ручной (`getManual`), выдаёт и вызывает `onGrant`, при сбое откатывает выдачу;
    - `async handOffCurrent(): Promise<void>` — UI-команда: текущий ручной сеанс (активный, либо единственный ручной), список ожидающих заявок, QuickPick, grant; без активного сеанса/заявок — информативное сообщение;
    - `async revokeCurrent(): Promise<void>` — UI-команда отзыва текущего ручного сеанса;
    - `async revoke(sessionId: string): Promise<void>;` — снимает выдачу и вызывает `onRevoke`;
    - `async handleSessionTerminated(sessionId: string): Promise<void>;` — идемпотентно снимает выдачу и уведомляет владельца;
    - `dispose(): void` — снимает подписку `vscode.debug.onDidTerminateDebugSession`, очищает заявки/выдачи.
- `src/ui/debug/DebugSessionController.ts`:
  - `readonly handoff: DebugHandoffHost;`
  - `getManualSession(sessionId: string): ManualDebugSession | undefined;`
  - `resolveManualSession(active: vscode.DebugSession | undefined): ManualDebugSession | undefined;`
  - `handOffToAgent(): Promise<void>;` `revokeHandoff(): Promise<void>;`
  - в `createDebugAdapterDescriptor` для интерактивного сеанса создаются `DebugSessionState` и пассивный `DebugBreakpoints`-прокси (`manualBreakpoints.bind(debugId, send)`); tracker обновляет состояние ручного сеанса на request/response; `DebugAdapterProcess` `ended` чистит точки и вызывает `handoff.handleSessionTerminated`.
- `src/ui/mcp/McpDebugService.ts`:
  - контроллер в конструкторе: `Pick<DebugSessionController, 'start' | 'stop' | 'hasSourceChanged' | 'onDidProtocolMessage' | 'getManualSession' | 'handoff'>`;
  - `capabilities` результат: `{ modes: ['launch'] | [], attach: false, handoff: true, adapterAvailable, offlineImportRequired, nextActions, handoffRequest?: { code: string; expiresInSeconds: number } }`;
  - `continue` без отказа для `thread`; внутреннее состояние `OwnedSession` получает `origin: 'launch' | 'handoff'` и собственный backend точек (`this.points` для launch, `ManualDebugSession.breakpoints` для handoff); публичный снимок сеанса дополняется `origin`;
  - `start` по-прежнему отвергает `mode !== 'launch'` и заданный `targetId` кодом `UNSUPPORTED`; `targets`/`select_target` сначала требуют известный `debugId` (`NOT_FOUND`), затем `UNSUPPORTED`; `stop` переданного сеанса — асинхронно `clearAndRestore` + `finish` + снятие выдачи, без `controller.stop`.
- `src/ui/mcp/registration/McpDebugTools.ts`: схемы не менять (уже содержат `scope: 'thread' | 'all'`, `requestHandoff`, `mode: 'attach'`, `targetId`); описания при изменении синхронизировать с golden-каталогом.
- `package.json` / `DbCommands.ts` / `ProjectCommandRegistry.ts`: команды `onecdev.debug.handoffToAgent` («1С: Передать управление отладкой агенту») и `onecdev.debug.revokeHandoff` («1С: Отозвать управление отладкой у агента»), проброс из `registerDbCommands`.

## Этапы

Общие правила для каждого этапа: сначала связанные падающие тесты, затем минимальный код; в конце
`npm run compile`, `npm run lint` и связанные тесты (`npm run test:compile` + `MOCHA_GREP='…' npm run test:fast`)
зелёные; новые строки покрыты тестами (`coverage:changed` — не ниже 100% по изменённому коду). Платформенные
ветки тестировать через параметры/инъекции, а не `skip` на Windows.

### Этап 1: Закрепление проверенного win-x64 ассета и доставка

- файлы:
  - собрать вне репозитория автономный `win-x64` из `yellow-hammer/onec-debug-adapter` коммита
    `0debd4004c8886290607ae51d4405e7dc287632f`: проверить, нет ли нового официального релиза с PR #19;
    иначе `git checkout 0debd40…`, `dotnet publish onec-debug-adapter.csproj -c Release -r win-x64
    --self-contained true -o out/self-contained/win-x64/onec-debug-adapter` (SDK 8.0.x), проверить
    наличие `OnecDebugAdapter.exe` и `System.Private.CoreLib.dll`, упаковать ZIP с корнем
    `onec-debug-adapter/` (как в upstream `release.yml`), вычислить SHA-256 и сохранить ZIP в месте
    стенда вне workspace;
  - `src/infra/debug/AdapterManifest.ts`: добавить `win-x64` запись с фактическими `version`, `sha256`,
    `entry: 'onec-debug-adapter/OnecDebugAdapter.exe'`, без `url` (или официальный `url` + хэш);
  - при выявлении проблем установки на Windows поправить `AdapterArchive.ts`/`AdapterInstaller.ts`
    (валидация `entry`, кэш/распаковка); `AdapterInstaller.ensure` без `url` требует импорта архива.
- тесты:
  - `debugAdapterInstaller.test.ts`: `selectAdapterAsset('win32','x64')` возвращает `win-x64` с entry
    `.exe`; `linux-x64` не изменился; неподдерживаемые ОС/архитектуры — `undefined`; синтетический ZIP с
    `adapter/OnecDebugAdapter.exe` и DLL устанавливается, импортируется по SHA-256, кэш проверяется и
    переиспользуется офлайн; неверный SHA-256/небезопасный путь/отсутствие `.exe` отвергаются; при
    наличии `ONEC_DEBUG_WIN_ARCHIVE` (opt-in) импортировать реальный архив и сверить с манифестом.
  - `debugProvider.test.ts`, `debugSessionController.test.ts`: обновить ожидания `selectAdapterAsset`
    (`win32/x64` теперь есть); убедиться, что `supportedTest` в `debugSessionController.test.ts`
    проходит на Windows (platform-раскладка `bin/*.exe`, env.json) и не требует skip.
  - `mcpDebugService.test.ts`/`mcpDebugTools.test.ts`: если тесты фиксировали отсутствие win-ассета —
    обновить; добавить проверку, что capabilities на win-x64 с ассетом возвращает `modes: ['launch']`.
- готово, когда: манифест содержит проверенный `win-x64` хэш/entry; автотесты выбора/установки/импорта
  зелёные; `compile`/`lint` зелёные; происхождение архива и его SHA-256 записаны для этапа 7.

### Этап 2: Windows-процессы адаптера и сырой DAP-стенд Windows

- файлы:
  - `src/infra/debug/AdapterProcessTree.ts` (новый) и вызовы в `src/ui/debug/DebugAdapterProcess.ts`;
    `windowsHide`, spawn-инъекция для тестов, на Windows не используется `process.kill(-pid)` и не
    завершается дерево 1cv8c/dbgs; на POSIX сохраняется прежняя групповая семантика.
  - `src/test/suite/debugAdapter.integration.test.ts`: убрать жёсткую проверку Linux; `ONEC_DEBUG_PLATFORM`
    трактовать как каталог `bin` на Windows и каталог версии на Linux; исполняемые файлы с `.exe`;
    для `ONEC_DEBUG_ADAPTER` — путь к распакованному `OnecDebugAdapter(.exe)`; очистка тестовой группы
    процессов на Windows (`taskkill /PID <pid> /T /F`) только для изолированной стендовой ИБ; проверка
    неизменности исходников; проба attach из #252 оставить под отдельным opt-in
    `ONEC_DEBUG_ATTACH_PROBE=1` и не считать её частью прохождения основного стенда.
- тесты:
  - `adapterProcessTree.test.ts`: параметризация `platform ∈ {win32, linux, darwin}` и fake probe;
    проверка знака pid (`+pid` на win32, `-pid` на POSIX), `ESRCH`/успех/прочие ошибки; `pid <= 0`;
    `terminateAdapterProcess` для win32 вызывает `kill()` без сигнала, POSIX — `SIGTERM`.
  - `debugAdapterProcess.test.ts`: убрать `suiteSetup` skip на Windows; для Windows использовать
    `spawnAdapter`-инъекцию с `process.execPath` + JS-раннер (`ELECTRON_RUN_AS_NODE=1`); сохранить
    проверки запуска, повторного launch, фильтра запросов, удаления `__onecdevStopId`, некорректных
    кадров, `disconnect`, ошибки/таймаута; на Windows проверять, что завершение адаптера освобождает
    аренду и не убивает отдельно запущенный дочерний процесс (проверка «чужого клиента»), на POSIX —
    прежнее удержание аренды живым потомком.
  - `debugAdapter.integration.test.ts` (opt-in, Windows-стенд): запуск на 1С `8.3.27.2342` и
    `8.5.4.2072` (и `8.3.27.1606`, если доступна) — `launch`, точка, стек, вложенное `42`, `stepIn`/
    `next`/`stepOut`, повторный запуск, `disconnect`, неизменность снимка исходников, отсутствие
    оставшихся `dbgs`/клиента после штатной остановки (проверка протокола стенда); зафиксировать
    результаты для документации.
- готово, когда: юнит-тесты процессов/процесса адаптера зелёные на Windows и не зависят от POSIX-skip;
  сырой DAP-стенд Windows проходит на доступных версиях 1С, аренда освобождается, пользовательский
  клиент при закрытии не убивается.

### Этап 3: `debug_continue` scope thread и явный отказ attach

- файлы:
  - `src/ui/mcp/McpDebugService.ts`: убрать `UNSUPPORTED` для `scope: 'thread'` и передавать `scope` в
    `DebugProtocolClient.continue`; оставить явные проверки `start` для `attach`/`targetId` и
    `targets`/`select_target` (сначала `NOT_FOUND` для неизвестного, затем `UNSUPPORTED`).
  - при изменении описаний в `McpDebugTools.ts` обновить golden-каталог; иначе не трогать.
- тесты:
  - `mcpDebugService.test.ts`: два потока (`stopped` с `allThreadsStopped: true`), `continue scope:'thread'`
    отправляет `continue` с `singleThread: true` и `__onecdevStopId`; поток 1 продолжен, поток 2
    сохраняет `stopId`, ссылки потока 1 устарели; `scope:'all'` отправляет `singleThread: false`;
    неверный/устаревший `stopId` — `NOT_STOPPED`/`STALE_STOP`; повтор `requestId` не дублирует команду.
  - `mcpDebugService.test.ts`: `capabilities.attach === false`; `start` `mode:'attach'` и `targetId` с
    `mode:'launch'` → `UNSUPPORTED`, счётчик запусков адаптера не растёт; `targets`/`select_target`:
    неизвестный `debugId` → `NOT_FOUND`, известный → `UNSUPPORTED`, DAP-клиент не вызывается.
  - `mcpDebugTools.test.ts`: схема принимает `scope:'thread'` и `mode:'attach'`/`targetId`, неизвестные
    поля по-прежнему отвергаются; инструменты вызывают операции без подмены аргументов.
  - `support/mcpNoUiScenarios.ts`: сценарий `debug_continue` `scope:'thread'` становится `success`;
    добавить/сохранить `error`-сценарии attach (`start` attach/targetId, `targets`, `select_target`);
    количество инструментов/сценариев в `mcpNoUiAudit` не ломать.
- готово, когда: scope thread проходит автотесты, attach явно отказан тестами и не имеет побочных
  эффектов, схемы MCP и golden-каталог согласованы.

### Этап 4: Ядро передачи ручного сеанса (реестр, состояние, команды UI)

- файлы:
  - `src/infra/debug/DebugHandoffRegistry.ts` (новый);
  - `src/infra/debug/DebugSessionState.ts` (`capture`/`restore`);
  - `src/ui/debug/DebugBreakpoints.ts` (`addOnChanged`, `clearAndRestore`);
  - `src/ui/debug/DebugHandoffCoordinator.ts` (новый);
  - `src/ui/debug/DebugSessionController.ts`: пассивные состояние/прокси точек интерактивных сеансов,
    `getManualSession`/`resolveManualSession`, `handoff`, `handOffToAgent`/`revokeHandoff`, вызов
    `handleSessionTerminated` при завершении; `closeAll` освобождает координатор;
  - `package.json`, `src/ui/commands/ProjectCommandRegistry.ts`, `src/ui/commands/db/DbCommands.ts`:
    две команды и их регистрация (только при наличии `debugController`, как существующие debug-команды).
- тесты:
  - `debugHandoffRegistry.test.ts` (новый): TTL/истечение, нормализация кода, замена заявки владельцем,
    `HANDOFF_NOT_FOUND` (неизвестный/истёкший), `HANDOFF_CONFLICT` (сеанс уже выдан/владелец уже имеет
    выдачу), `HANDOFF_LIMIT`, `pending` только живые и копии, `revoke`/`revokeOwner`/`terminate`/
    `grantForSession`, генерация кода/ид по умолчанию и через инъекции (включая коллизию кодов).
  - `debugSessionState.test.ts`: `capture` копирует потоки/`stopId`/причины и не зависит от дальнейших
    мутаций; `restore` переносит `stopped`/`running`, `threads`, `allStoppedReason`, очищает кэши
    ссылок/исполнения и увеличивает ревизию; `capture`/`restore` на терминальном состоянии отказывают.
  - `debugBreakpoints.test.ts`: `addOnChanged` уведомляет и отписывается; `clearAndRestore` очищает
    точки агента, восстанавливает пользовательские через ожидаемый `setBreakpoints`, оставляет прокси
    привязанным (повторный `replace` снова отправляет объединённый набор); ошибка/таймаут восстановления
    пробрасывается.
  - `debugHandoffCoordinator.test.ts` (новый): регистрация владельца/отписка, `request`/`listPending`
    (без `ownerId`), `grant` без ручного сеанса/неизвестный код/конфликт/откат при ошибке `onGrant`,
    `revoke`/`handleSessionTerminated` вызывают `onRevoke` и идемпотентны, `release` владельца не
    уведомляет его; UI-команды с подменёнными `vscode.window.showQuickPick/Information/ErrorMessage`
    (нет сеанса, несколько сеансов без активного, нет заявок, отмена выбора, успешная выдача/отзыв);
    `dispose` снимает подписку.
  - `debugSessionController.test.ts`: интерактивный запуск создаёт ручной сеанс/состояние/пассивный
    прокси точек; события tracker `stopped`/`continued`/`thread` обновляют состояние; неинтерактивный
    (MCP) сеанс не попадает в `getManualSession`; `stop`/завершение чистят состояние и координатор;
    `executeCommand('onecdev.debug.handoffToAgent'/'revokeHandoff')` зарегистрированы; проверка
    наличия команд в `package.json`/`ProjectCommandRegistry`.
- готово, когда: реестр/координатор/состояние/точки/команды покрыты тестами, compile/lint зелёные;
  UI-команды работают с тестовым владельцем, но MCP ещё не регистрируется как владелец (следующий этап).

### Этап 5: Интеграция handoff в MCP и изоляция владельцев

- файлы:
  - `src/ui/mcp/McpDebugService.ts`: регистрация владельца в `controller.handoff` при создании/закрытии
    сервиса; `requestHandoff` в `capabilities`; `acceptHandoff` (создание `OwnedSession` с `origin:
    'handoff'`, `getManualSession`, `capture/restore`, общий backend точек, подписка на изменения точек,
    фиксация `access`); наблюдение request/response для переданного сеанса (через
    `onDidProtocolMessage`), не дублируя собственные запуски; `releaseHandoff`/`stop`/`revokeHandoff`/
    `close` с восстановлением точек и без остановки ручного сеанса; `origin` в снимке; освобождение
    выдачи при завершении/закрытии.
  - обновить тестовые заглушки контроллера в `support/mcpNoUiScenarios.ts`,
    `support/mcpToolsCatalogBaseline.ts` и `mcpDebugService.test.ts` (методы `getManualSession`, `handoff`).
- тесты:
  - `mcpDebugService.test.ts`: capabilities с `requestHandoff` создаёт `handoffRequest` с кодом/сроком и
    не открывает UI; без флага заявки нет; повтор заменяет код; лимит → `TARGET_BUSY`; недоверенный
    workspace/неизвестная конфигурация/`SOURCE_CHANGED` отказывают до создания заявки; закрытый сервис
    не создаёт заявку (проверить все ветки).
  - `mcpDebugSessions.test.ts` (новый, два `McpDebugService` с общим реальным
    `DebugHandoffCoordinator`/`DebugHandoffRegistry` и эмуляцией ручного сеанса): до выдачи ручной
    сеанс не виден ни одному клиенту; `grant` делает его видимым только владельцу заявки (второй клиент
    с тем же `debugId` получает `NOT_FOUND`, его `status` пуст); состояние `stopped` и `stopId`
    переносятся в момент выдачи (стек/scopes работают без новой остановки); `stop`/отзыв/закрытие
    владельца переводят MCP-сеанс в `terminated`, `access` в `denied`, возвращают пользовательские точки
    (`setBreakpoints` без точек агента) и не вызывают `controller.stop`; после отзыва возможна новая
    выдача другому клиенту; ручной Stop завершает MCP-сеанс; подмена/утечка чужих `debugId`
    исключена; `set_breakpoints` на переданном сеансе объединяет точки с пользовательскими и не
    меняет глобальный список VS Code.
  - `mcpDebugTools.test.ts`/`support/mcpNoUiScenarios.ts`: `capabilities` с `requestHandoff` не вызывает
    UI; ошибки handoff/stop безопасны; сценарии матрицы не падают и не открывают диалогов.
- готово, когда: все сценарии handoff/изоляции/восстановления точек проходят, UI из MCP-пути не
  вызывается, прочие MCP-инструменты и матрица 98 не регрессируют.

### Этап 6: Сквозная Windows-приёмка MCP и совместная работа с ручной отладкой

- файлы:
  - `src/test/suite/mcpDebug.integration.test.ts`: opt-in Windows-стенд (переменные окружения для
    изолированного workspace с копией `debug-probe`, `env.json` с временной файловой ИБ и
    `ONEC_DEBUG_UI_ARCHIVE` с проверенным win-x64 архивом); сценарий из критериев 3 с реальным MCP SDK
    (Streamable HTTP, `@modelcontextprotocol/sdk`), capabilities → start → wait → threads/stack/scopes/
    variables (`ACCESS_DENIED` до включения machine-настройки; включение и восстановление через
    `ConfigurationTarget.Global` в изолированном профиле теста, затем новый сеанс и вложенное `42`) →
    step into/over/out → continue thread/all → set_breakpoints/снятие → stop → повторный start →
    terminated; проверка освобождения аренды (повторный запуск успешен), отсутствия новых/изменённых
    файлов workspace, отсутствия секретов/пароля в ответах и `outputChannel`; отдельно сценарий
    отказа `ACCESS_DENIED` без machine-настройки.
  - `mcpDebug.integration.test.ts` (дополнительно, opt-in): ручной интерактивный сеанс того же
    `DebugSessionController` и MCP-клиент одновременно: занятая база отвергает второй запуск без
    остановки первого; закрытие MCP-транспорта не останавливает ручной сеанс и не убивает клиент 1С;
    пользовательские точки восстанавливаются; ручной Stop освобождает аренду; повторный запуск MCP
    после освобождения базы работает.
  - `debugProvider.test.ts` (opt-in `ONEC_DEBUG_UI_ARCHIVE`, если нужен на Windows-стенде): прогон
    существующего сценария импорта/двух запусков из VS Code на Windows (если стенд-профиль VS Code
    доступен; иначе фиксируется как не проверялось в этой среде).
  - `debugSessionController.test.ts` и `mcpDebugService.test.ts`: дополнить автотесты (не opt-in)
    сценарии конфликта аренды, закрытия MCP при активном собственном/переданном сеансе, отсутствия
    остановки чужого клиента и восстановления точек (fake-controller/Extension Host без реальной 1С).
- тесты/стенд: запускать opt-in на Windows с 1С `8.3.27.1606`, `8.3.27.2342`, `8.5.4.2072` (минимум
  8.3.27 и 8.5.4), с проверенным архивом из этапа 1; результаты (прошла/не прошла/причина) сохранить
  для этапа 7; убедиться, что после сеанса нет `dbgs`/лишних процессов и временных файлов в workspace.
- готово, когда: сквозной MCP-сценарий Windows проходит через реальный SDK, аренда/повторный запуск и
  совместная работа с ручной отладкой подтверждены, журналы/ответы не содержат секретов.

### Этап 7: Документация, матрица платформ и итоговая проверка

- файлы:
  - `docs/bsl-debugging.md`: актуализировать вступление/статус; добавить `win-x64` архив (версия,
    entry, SHA-256, происхождение/лицензионные условия, обязательный импорт без URL), Windows-специфику
    запуска/остановки и рисков процессов, команды передачи/отзыва и `scope: "thread"`; обновить матрицу
    платформ и сценариев фактическими результатами стенда (Windows 8.3.27/8.5, Linux), явно указать
    неподдерживаемый attach и неприменимость к удалённым/серверным/самостоятельным EPF-ERF сценариям.
  - `docs/mcp-paths.md` §6.7: обновить таблицу инструментов (`capabilities` + `handoffRequest`/код/срок;
    `start` attach/targetId — явный `UNSUPPORTED`; `continue scope:'thread'` поддерживается; `targets`/
    `select_target` — зарезервированы и отвергаются; `stop` переданного сеанса освобождает управление,
    не закрывая VS Code/1С); описать `origin`, отзыв, повторную выдачу, лимиты/ошибки `TARGET_BUSY`,
    отсутствие диалогов из MCP и восстановление пользовательских точек; дополнить пример сценария.
  - `docs/mcp-server-lifecycle.md#сеанс-отладки-bsl-и-владелец-mcp`: заменить «передача ... пока
    недоступны» на фактический цикл заявка → команда пользователя → grant → отзыв/закрытие/Stop,
    изоляцию двух подключений, сброс доступа, сохранение ручного клиента и правила логирования.
  - `docs/recipes/database.md`, `docs/recipes/mcp-server.md`: обновить перечни файлов/тестов/команд
    (новые `AdapterProcessTree`, `DebugHandoffRegistry`, `DebugHandoffCoordinator`, `debugHandoff*`,
    `mcpDebugSessions`, opt-in Windows-переменные стенда).
  - `NOTICE`: зафиксировать происхождение win-x64 стендовой сборки (коммит `0debd40…`, отсутствие
    официального релиза на момент проверки, условия `Microsoft.VisualStudio.Shared.VSCodeDebugProtocol`),
    не добавлять неподтверждённых обещаний; при переходе на официальный релиз указать его тег/URL/хэш.
  - при необходимости `docs/architecture.md` (новые сервисы в карте слоёв) и ссылки в `README` не
    трогать сверх необходимости.
- проверка: обновить фактические результаты стенда только по логам этапов 2/6; `npm run compile`,
  `npm run lint`; затем оркестратор запускает `bash .claude/scripts/qa-gate.sh origin/main`, `reviewer`
  и финальную стендовую приёмку. Не заявлять поддержку Windows/attach/передачи без соответствующего
  пройденного теста/стенда.
- готово, когда: документация соответствует реализованному контракту, матрица платформ честно отражает
  проверенные сборки/сценарии, compile/lint зелёные.
