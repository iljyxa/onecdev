# Архитектура расширения 1С: Редактор конфигураций

## Назначение

VSCode-расширение `onecdev` предоставляет два независимых блока:

1. **[Навигатор метаданных](./metadata-navigator.md)** — дерево объектов конфигураций и расширений из XML-выгрузки.
2. **[Языковая поддержка BSL](./bsl-language-support.md)** — LSP-клиент для внешнего `bsl-analyzer`.

Дополнительно — независимая webview-панель **[«Изменения метаданных»](./git-metadata-changes.md)**
(`onecdevChanges`): `git status` рабочей копии в терминах объектов метаданных, с полноценными
git-операциями (stage/unstage/discard/commit/diff); дерево панели повторяет навигаторную иерархию
основного дерева конфигурации (обрезанную по изменениям), переиспользуя и Vue-компонент отрисовки,
и саму структуру `MetadataTreeProvider`.

Внутри той же панели — второй сворачиваемый блок **[«История»](./git-history-graph.md)**: граф
git-коммитов всего репозитория (свёрнут по умолчанию, грузится лениво при первом раскрытии), где выбор
коммита раскрывает inline изменённые объекты метаданных того же коммита — read-only потребитель движка
панели изменений (`aggregateMetadataChanges`, `changesDtoBuilder`, `changesTreeAssembler`), с собственным
чистым ядром раскладки графа по дорожкам (`infra/git/GitLogReader`, `GitLogParser`, `GitGraphLayout`) и
тонким чистым helper'ом состояния (`ui/views/changes/changesHistorySection.ts`), которым владеет тот же
`MetadataChangesViewProvider` — отдельного webview-провайдера/вкладки/команды для истории нет.

## Структура модулей

```
src/
├── extension.ts                      # тонкий activate/deactivate
├── Container.ts                      # composition root
├── domain/                           # чистый домен без vscode/fs/path
├── infra/                            # файловая система, XML, окружение, хранилище, git/, mcp/
│   ├── repository/                   # RepositoryService (фасад) + RepositoryLockState (state.json),
│   │                                  # RepositoryLockSnapshotStore (снимки/манифест корня),
│   │                                  # RepositoryObjectNames/RepositoryObjectScope (единицы хранилища,
│   │                                  # области файлов), RepositoryDumpPlan/RepositoryDumpRounds (план и
│   │                                  # раунды выгрузки), RepositoryMergePlanner/Applier (трёхстороннее
│   │                                  # слияние), RepositoryFullUpdatePlan/Metrics/Pending (план,
│   │                                  # метрики и pending-сессии MCP полного обновления),
│   │                                  # ConfigDumpInfoDiff, ConfigurationChildObjectsSync,
│   │                                  # RepositoryBindingStore (привязка в env.json/autumn) и реестр
│   │                                  # ключей VrunnerStorageKeys — см. docs/repository-file-sync.md;
│   │                                  # crs/ — клиент протокола crserver (tcp/http, XML-слой в
│   │                                  # infra/xml/crs/), см. docs/repository-crs.md
│   ├── fs/AtomicFileWriter.ts        # единственная реализация атомарной записи (temp+rename),
│   │                                  # см. «Атомарная запись файлов выгрузки» ниже
│   ├── fs/MetadataSourceFiles.ts     # read-only файлы исходных метаданных XML-выгрузки для MCP:
│   │                                  # области узлов, матрица fileKind, BOM/EOL/пагинация/лимиты
│   ├── fs/JsonTextFile.ts            # правка JSON с сохранением отступа/BOM/EOL (env.json, autumn)
│   ├── debug/                        # конфигурация, установка адаптера, аренда цели, состояние DAP,
│   │                                  # процессы адаптера и заявки передачи ручного сеанса
│   ├── mcp/                          # McpServerIdentity/McpStartDecision/McpPortProbe/
│   │                                  # McpConflictPrompt/McpHost — чистая логика жизненного цикла
│   │                                  # встроенного MCP-сервера (без vscode), см.
│   │                                  # docs/mcp-server-lifecycle.md
│   ├── platform/                     # PlatformCheckParser/Paths/Runner/Targets —
│   │                                  # /CheckModules и /CheckConfig платформы 1С во временной
│   │                                  # файловой ИБ, разбор журнала в диагностики, см.
│   │                                  # docs/platform-checks.md
│   └── git/                          # GitMetadataStatusService (декорации навигатора) +
│                                      # GitPorcelainReader/MetadataChangeResolver/
│                                      # MetadataChangeAggregator/GitBlobReader/GitStatusReader/
│                                      # GitWriteService (движок панели «Изменения метаданных») +
│                                      # GitLogReader/GitLogParser/GitGraphLayout/
│                                      # GitCommitChangesReader (чистое ядро блока «История»,
│                                      # см. docs/git-history-graph.md)
├── ui/                               # команды, дерево, webview, readonly guard
│   ├── debug/                        # контроллер VS Code/DAP, координатор передачи ручного сеанса,
│   │                                  # транспорт и приватные точки MCP
│   ├── views/changes/                # changesDtoBuilder (листья дерева) + changesTreeAssembler
│   │                                  # (сборка навигаторной иерархии секции) + changesHistorySection
│   │                                  # (чистый helper состояния блока «История» поверх
│   │                                  # historyGraphController/historyGraphDtoBuilder) +
│   │                                  # MetadataChangesViewProvider (единственный webview-провайдер
│   │                                  # onecdevChanges — строит цепочки предков через
│   │                                  # treeProvider.getParent на реальном MetadataTreeProvider и
│   │                                  # диспетчеризует команды блока «История»)
│   ├── views/history/                # ТОЛЬКО чистые модули (без vscode): historyGraphDtoBuilder/
│   │                                  # historyGraphController — см. docs/git-history-graph.md
│   └── git/                          # OnecGitContentProvider (схема onec-git для diff HEAD/индекс
│                                      # и произвольного commit-ish для блока «История»)
├── lsp/
│   ├── LspManager.ts                 # запуск и перезапуск bsl-analyzer
│   └── analyzer/
│       ├── BslAnalyzerService.ts     # установка, обновление, путь к бинарнику
│       └── BslAnalyzerStatusBar.ts   # индикатор состояния
└── test/
```

Встроенного LSP-сервера в `src/lsp/server` нет. Языковые возможности
предоставляет только внешний процесс `bsl-analyzer lsp`.

### Проверка платформой 1С

`infra/platform/` запускает штатные `/CheckModules` и `/CheckConfig` Конфигуратора 1С во временной
файловой ИБ через `runProcessWithOnecParamFile` (`CREATEINFOBASE` → `LoadConfigFromFiles` →
проверка, без `UpdateDBCfg`), разбирает `/Out` в `PlatformCheckDiagnostic` с маппингом предметных
путей в файлы XML-выгрузки и гарантированно удаляет временный каталог. Один runner используют
UI-команды (`ui/commands/configuration/PlatformCheckCommands.ts` через
`ConfigurationOperationGuard`, прогресс/отмену и отдельную коллекцию диагностик
`ui/diagnostics/PlatformDiagnosticsPublisher.ts`), CLI `check-configuration` и MCP-инструмент
`onecdev_check_platform`. Детали форматов и ограничений — в [platform-checks.md](./platform-checks.md).

### Декомпозиция God-классов на тонкий фасад + подмодули

Правило зафиксировано в [recipes/refactoring.md](./recipes/refactoring.md) («Декомпозиция God-класса») и
в `CLAUDE.md` (запрет №17): большой класс дробится на тонкий фасад/барель + набор
файлов-подмодулей по ответственности **в подпапке того же слоя**, публичный API и
поведение не меняются байт-в-байт. Для XML-генераторов обязателен предварительный
байт-golden-тест как входное условие рефакторинга.

Реализованные образцы паттерна:

- `ui/mcp/V8McpServer.ts` (фасад, только HTTP-транспорт/сессии/Host-Origin-защита)
  + `ui/mcp/registration/*` — регистрация MCP-инструментов по доменам
  (`McpNavigationTools`, `McpConfigInfoTools`, `McpTemplateTools`,
  `McpExternalObjectTools`, `McpFormTools`, `McpSubsystemTools`, `McpRoleTools`,
  `McpConfigLifecycleTools`, `McpPropertyTools`, `McpSourceFileTools`, `McpRepositoryOperations`,
  `McpDebugTools`) + `McpMutationGate` (общий
  post-mutation шлюз и формат-хелперы ответов) + `McpRegistrationDeps` (контракт
  зависимостей, разделяемых всеми доменными модулями).
- `infra/xml/MetadataXmlCreator.ts` (фасад) + `infra/xml/creator/*`
  (`creatorShared`, `rootObjectBuilders`, `auxiliaryFileBuilders`,
  `childElementBuilders`) — построение корневых XML-объектов, вспомогательных
  файлов и дочерних элементов метаданных.
- `infra/xml/ExternalObjectService.ts` (фасад) + `infra/xml/external/*`
  (`externalObjectShared`, `externalObjectXml`, `bspRegistration`,
  `externalObjectFiles`, `externalObjectValidation`, `externalProject`,
  `externalObjectBuild`) — работа с EPF/ERF, включая импорт и сборку через
  Конфигуратор 1С.
- `infra/xml/DataCompositionSchemaService.ts` (фасад) + `infra/xml/dcs/*`
  (`dcsShared`, `schemaParse`, `schemaBuilders`, `editOperations`, `settingsVariant`,
  `variantItemEdits`, `editorModel`, `editorOperations`) — СКД. `dcsShared` содержит общие
  XML-хелперы блоков (поиск/вставка/удаление прямых детей, канонический порядок, значения);
  `variantItemEdits` — хирургические правки элементов варианта (отбор, сортировка, условное
  оформление), сохраняющие `viewMode`, `userSettingID`, типы значений и unknown-узлы.
  `editorModel` разбирает `Template.xml` в DTO визуального редактора (в условном оформлении —
  все параметры и условия/группы правила); `editorOperations` — операции редактора
  (`update-field`, `update-calculated-field`, `update-total`, `update-parameter`,
  `modify-variant`, `remove-variant`, `update-filter`, `modify-order`, `remove-order`,
  `remove-selection`, `remove-dataParameter`, `remove-outputParameter`,
  `modify-conditionalAppearance`, `remove-conditionalAppearance`, `add-template`,
  `modify-template`, `remove-template`), сохраняющие неизвестные и неотредактированные узлы XML.
  `validateXmlContent` проверяет дубликаты наборов, полей, параметров, вычисляемых полей,
  вариантов и макетов; `add-template` отклоняет дубль имени макета с предупреждением.
  `settingsVariant` — вариант настроек в формате платформы (`dcsset:`/`dcscor:`): порядок секций
  `dcsset:settings` (selection, filter, dataParameters, order, conditionalAppearance,
  outputParameters, затем `dcsset:item` структуры) снят с платформы; билдеры варианта/секций/элементов,
  детерминированный `userSettingID` (`stableUserSettingId`, GUID v5 от затравки вариант/секция/имя),
  редактор секций по диапазонам, `parseVariantInfo`, `directChildText` (из `dcsShared`). Каноническая форма
  подтверждена round-trip через 8.5.1/8.3.27: `dataParameters` с `<dcscor:value xsi:nil="true"/>`,
  элемент `conditionalAppearance` всегда с `selection`/`filter` (пустые — самозакрытые). Эталон —
  `src/test/fixtures/dcs-settings-variant/zapasy-variant-roundtrip-8.5.1.xml`. Билдеры и парсер
  правятся вместе; `xmlns:pal` на `dcsset:settings` 8.3.27 при выгрузке не пишет (косметика).
  Визуальный редактор СКД (`SkdEditorViewProvider` в `src/ui/views/skd/`, Vue-приложение
  `src-ui/apps/skd-editor/`, контракт сообщений `src/domain/skd/SkdEditorProtocol.ts`) держит
  рабочую копию XML, undo/redo и состояние readonly/внешнего изменения/валидации; правки
  применяются через `DataCompositionSchemaService.applyEditToXml`, а файл пишется только
  `saveXml` после проверки валидности и отсутствия внешнего изменения.
- `infra/xml/form/FormBuilders.ts` (реэкспорт-барель) + `infra/xml/form/builders/*`
  (`formBuilderShared`, `formElements`, `formAttributes`, `formCommands`,
  `formDocument`) — построение XML управляемых форм.
- `ui/views/properties/PropertyBuilder.ts` (фасад) + `propertyKeyOrder.ts`
  (порядок ключей свойств корневых объектов; `FORM_PROPERTY_SECTION` — контракт
  с webview) + `propertyExtractors.ts` (XML-экстракторы и форматтеры значений).
  Состав свойств выбора форм по виду — `FORM_PROPERTY_KEYS_BY_KIND` в
  `infra/xml/PropertySchema.ts`, см.
  [metadata-navigator.md](./metadata-navigator.md#панель-свойств-где-живёт-порядок-ключей-и-секция-формы).
- `ui/views/properties/PropertiesViewController.ts` + `propertyEditLock.ts`
  (резолвер блокировки редактирования) + `propertyNodeClassification.ts`
  (классификация и snapshot узлов).
- `infra/xml/TypedFieldPropertyRules.ts` (фасад, 708 → 240 строк) +
  `infra/xml/typedField/TypedFieldOwnerRules.ts` (ДАННЫЕ — двумерная таблица
  правил владелец×роль) + `infra/xml/typedField/PropertyBlockEditor.ts`
  (МЕХАНИКА — точечная splice-правка блоков `<Properties>` без знания самих
  правил). Здесь разрез не «по домену», а по роду знания (данные / механика
  применения) — см. [xml-format-rulesets.md](./xml-format-rulesets.md#состав-свойств-типизированного-поля-по-виду-владельца).

Во всех случаях `switch` по `MetaKind`/виду объекта, где он был, оставлен как есть
(это диспетчер поведения, а не реестр данных) — декомпозиция не подменяла его
таблицей, это отдельная задача при появлении настоящего дублирования данных.

### Паттерн: чтение данных из базы через пакетный Конфигуратор (file-handoff)

Когда UI-команде нужны данные, которых нет в XML-выгрузке, а есть только в самой
базе 1С (пример — список расширений, уже подключённых к базе, для команды
`onecdev.connectExtension`), связка устроена в три слоя:

1. **CLI-команда** (`cli/commands/<name>.ts`, образец — `listDbExtensions.ts`)
   запускает пакетный Конфигуратор с нужным ключом (`/DumpDBCfgList
   -AllExtensions`) и `/Out <tmp>`, затем **только при успешном завершении
   (`exitCode === 0`)** переносит результат во входной `-ResultFile`, который
   передаёт вызывающая сторона. Гейт разбора — **код возврата процесса, а не
   содержимое лога**: при ошибке (платформа старее той, что понимает флаг;
   недоступная база) `-ResultFile` не создаётся, и вызывающая сторона узнаёт о
   сбое по его отсутствию, не пытаясь угадывать причину по тексту вывода.
2. **Чистый парсер** в `infra/` (образец — `infra/environment/ExtensionListParser.ts`)
   без `vscode`/spawn: снимает BOM (байтовый UTF-8/UTF-16LE/UTF-16BE через
   `iconv-lite` + символьный `U+FEFF`, оставшийся после декодирования),
   разбирает строки, при необходимости считает чистую функцию выбора для UI
   (`planExtensionChoices`). Все ветки покрываются 100% здесь, а не в
   оркестраторах.
3. **UI-обёртка** (`ui/commands/.../*CommandRunner.ts`, образец —
   `ExtensionCommandRunner.listConnectedDatabaseExtensions`) спавнит CLI через
   `runInternalCliCommand`, читает `-ResultFile` тем же чистым парсером и
   возвращает `undefined` при любом сбое (нет `env.json`, CLI завершился с
   ошибкой, старая платформа без нужного флага). Ручного fallback-ввода нет:
   при `undefined` вызывающий диалог прекращает операцию явным сообщением
   об ошибке, а не переключается на ручной ввод значения пользователем.

Почему `-ResultFile`, а не marker-блок в stdout: `LineBufferedDecoder`
(`infra/process/OutputDecoder.ts`) буферизует и перекодирует вывод процесса
построчно (OEM-866/Win1251) — это годится для логов, но рискует испортить
произвольные данные внутри маркера при таком роундтрипе. Канал через `/Out
<файл>` уже устоявшийся — его использует каждая из `export-configuration`/
`import-configuration`/`update-configuration`/`repository-*`.

Образец целиком: `onecdev.connectExtension` — список расширений для QuickPick
берётся через `list-db-extensions` (CLI) → `listConnectedDatabaseExtensions`
(UI-обёртка) → `resolveExtensionNameToConnect` (сам диалог, только выбор из
базы, без пункта «Ввести вручную…» и без `showInputBox`):
- `undefined` от UI-обёртки (нет подключения к базе/`env.json`, платформа
  старее 8.3.11 — флаг `-AllExtensions` не поддерживается) →
  `showErrorMessage` с точной причиной и подсказкой минимальной версии
  платформы, операция прекращается;
- в базе нет расширений → `showInformationMessage('В подключённой базе нет
  расширений.')`, операция прекращается;
- все расширения базы уже подключены (`planExtensionChoices(...).allConnected`)
  → `showInformationMessage('Все расширения базы уже подключены.')`, операция
  прекращается;
- иначе — `showQuickPick(plan.selectable, …)` только по вычисленному
  `planExtensionChoices` списку неподключённых расширений базы.

Функций `promptExtensionNameManually`/`validateExtensionName` и типа
`ExtensionPickItem` в коде больше нет — подключение расширения возможно
только выбором из списка базы.

Тот же путь переиспользует read-only MCP-инструмент `onecdev_list_database_extensions`
(`ui/mcp/registration/McpDatabaseExtensionTools.ts`): он вызывает
`listConnectedDatabaseExtensions` и общие чистые хелперы `readConnectedExtensionFolderNames`/
`planExtensionChoices` из `infra/environment/ExtensionListParser.ts`, а при недоступности списка
возвращает общее санитизированное сообщение без секретов, путей, логов и UI.

### Паттерн: бинарный обмен CF/CFE через пакетный Конфигуратор (`/DumpCfg`/`/LoadCfg`)

Выгрузка/загрузка конфигурации и расширений в бинарные файлы `.cf`/`.cfe` (в
отличие от паттерна file-handoff выше) не читает данные из базы для UI, а
**меняет** содержимое — либо создаёт файл на диске, либо необратимо заменяет
конфигурацию в базе. Связка: `infra/cfFile/` (чистые данные и guard'ы, без
`vscode`/spawn) → `cli/commands/dumpCfFile.ts`/`loadCfFile.ts` (команды
`dump-cf`/`load-cf`, алиасы `db-dump-cf`/`db-load-cf` — совпадают с именами
существующих 1С-скилов) → `ui/commands/ext/CfFileCommandRunner.ts` (тонкая
обёртка спавна, переиспользует `resolveConnectionFromSettings`/
`runInternalCliCommand` из `ExtensionCommandRunner`, как импорт/обновление) →
`ui/commands/ext/CfFileCommands.ts` (диалоги QuickPick/SaveDialog/OpenDialog) и
`ui/mcp/registration/McpConfigLifecycleTools.ts` (`onecdev_dump_cf`/
`onecdev_load_cf`) — оба вызывают ровно один и тот же `CfFileCommandRunner`.

**Всё поведение платформы ниже снято эмпирически** прогонами на реальном
Конфигураторе 8.3.27.1989 на временных файловых базах (`1cv8 CREATEINFOBASE
"File=<каталог>;"` создаёт базу за секунды, полный круг проверки — минуты;
удобный источник отличающейся конфигурации для сравнения — свой же
`ConfigurationScaffoldService`), а не выведено из документации платформы:

- **`-AllExtensions` у `/DumpCfg`/`/LoadCfg` использовать нельзя.** С каталогом
  в качестве пути — exit 1 «Is a directory»; с файлом — **exit 0, «Сохранение
  конфигурации успешно завершено», и результат байт-в-байт равен обычной
  выгрузке ОСНОВНОЙ конфигурации**, то есть флаг молча делает не то, что от
  него ожидают. Причина глубже одного флага: заведомо не существующий ключ
  `-ЗаведомоНетТакого` тоже даёт exit 0 — **пакетный Конфигуратор вообще не
  диагностирует неизвестные ключи**. Следствие для всего проекта: `exitCode`
  подтверждает только «Конфигуратор не упал на том, что понял», а не
  «выполнено именно то, что просили». Поэтому у `buildCfFileDesignerArgs`
  (`infra/cfFile/CfFileArgs.ts`) нет параметра, из которого мог бы получиться
  `-AllExtensions`, а единственная реальная защита самого вектора аргументов —
  точный регресс-тест (`cfFileArgs.test.ts`), а не проверка кода возврата.
  Сценарий «все расширения» делается циклом по `/DumpDBCfgList -AllExtensions`
  (см. `list-db-extensions` выше), а не этим флагом — реализация в подразделе
  «Пакетный случай» ниже.
- **`/LoadCfg` не обновляет конфигурацию базы данных.** Замер: после загрузки
  основная конфигурация — 75408 байт, конфигурация БД осталась 4973; значения
  совпали только после отдельного `/UpdateDBCfg`. Отсюда — отдельный шаг
  применения (`applyToDatabase` в MCP, вопрос-предложение в UI после загрузки)
  и формулировка сообщения об успехе, которая явно говорит, что база ещё не
  обновлена.
- **Ненулевой код возврата не означает отсутствия побочных эффектов.**
  Неудачная `/LoadCfg -Extension <новое имя>` всё равно регистрирует
  расширение в базе; неудачная `/DumpCfg` всё равно оставляет на диске
  16-байтный файл-мусор. Отсюда — staging-схема выгрузки ниже и запрет на
  формулировки вида «ничего не изменилось» в текстах ошибок.
- **Тестовая установка платформы 8.5.1 идёт без Конфигуратора** (только
  `1cv8c`/`1cv8s`) — проверка поведения на 8.5 не проводилась и заявлять её
  нельзя.

**Staging-схема выгрузки** (`dumpCfFile.ts`): `/DumpCfg` пишет во временный
файл `resolveDumpStagingPath` в ТОМ ЖЕ каталоге, что и целевой (перенос —
атомарное переименование внутри одной ФС), и переносится на целевой путь
только при `exitCode === 0`; staging удаляется в `finally` независимо от
исхода. Проверено вживую: при сбое целевой файл не появляется, а уже
существующий файл не портится. Имя staging-файла оканчивается маркером
`DUMP_STAGING_SUFFIX` (`.onecdev.part`), по которому опознаётся остаток
прерванной выгрузки (см. «Пакетный случай» ниже); перенос и уборка —
`moveStagingToTarget`/`safeRemoveFile` из `cli/core/onecCommon.ts`.

**Общий guard операций** — тот же `ConfigurationOperationGuard`
(`infra/process/`, см. «Сериализация операций Конфигуратора с базой»), что у
импорта/обновления и синхронизации с хранилищем: выгрузка/загрузка CF-файла
работает с той же базой и выгрузкой, поэтому конкурентный запуск любой пары из
них повредил бы данные. `onecdev_dump_cf`/`onecdev_load_cf` берут тот же
guard через `withConfigurationOperationLock` (`runExclusive`) в
`McpConfigLifecycleTools.ts` — MCP-агент и пользователь работают с одной базой,
и разделять guard по источнику вызова нельзя.

**Осознанное отклонение от единого post-mutation пути.** После успешной
`/LoadCfg` НЕ вызываются ни `suppressConfigurationReloadForFiles`/
`markChangedConfigurationByFiles`, ни `markConfigurationsClean`, ни инвалидация
hash-кэша — файлы XML-выгрузки проекта при загрузке CF физически не меняются,
поэтому пометить их «изменёнными» или «чистыми» было бы ложью в любую сторону.
Конкретно: если бы конфигурацию пометили «изменённой относительно базы»,
команда «обновить изменённые конфигурации» залила бы СТАРЫЕ файлы проекта
обратно в базу поверх только что загруженного CF, обнулив результат операции.
Вместо этого пользователю после загрузки явно показывается предупреждение,
что XML-выгрузка проекта больше не соответствует базе, и предлагается импорт
конфигураций (`onecdev.importConfigurations`); MCP возвращает то же самое
через поле `projectSourcesOutdated: true`. **Это правило намеренно нарушает
общий пункт «Единый post-mutation путь» из раздела про MCP-сервер ниже** — при
похожих задачах не «чинить» это обратно без повторного замера платформы.

#### Пакетный случай: все расширения базы одной операцией (`dump-cfe-all`/`load-cfe-all`)

Выгрузка/загрузка ВСЕХ расширений базы построена на тех же примитивах, что
одиночный обмен выше. Связка слоёв:

- `infra/cfFile/` — чистые решения без `vscode`/spawn: `CfeBatchNaming`
  (санитизация имени расширения в имя `.cfe`, `~N` при коллизиях внутри плана,
  `planCfeDumpFiles`), `CfeBatchManifest` (`cfe-dump.json`), `CfeBatchPlan`
  (`validateCfeDumpDirectory`, `planCfeLoad` — предполётные отказы),
  `CfeBatchReport` (машинный отчёт CLI ↔ обёртка);
- `cli/commands/dumpCfeAll.ts`/`loadCfeAll.ts` (алиасы `db-dump-cfe-all`/
  `db-load-cfe-all`) + общий `cfeBatchShared.ts`; отчёт возвращается через
  `-ResultFile` (тот же file-handoff, что у `list-db-extensions`);
- `ui/commands/ext/CfeBatchCommandRunner.ts` (спавн CLI, разбор отчёта) →
  `CfeBatchCommands.ts` (диалоги; команды `onecdev.dumpAllExtensionsToCfe`/
  `onecdev.loadAllExtensionsFromCfe`) и пункты в `collectNodeActions` (подменю «Файлы») на узле
  `extensions-root` (пакетные операции работают со ВСЕЙ базой — место им на
  контейнере расширений, не на корне конфигурации и не на одном расширении);
- MCP `onecdev_dump_all_cfe`/`onecdev_load_all_cfe`
  (`McpConfigLifecycleTools.ts`) зовут тот же `CfeBatchCommandRunner` под тем
  же `ConfigurationOperationGuard`.

Решения, которые нельзя «починить» обратно:

1. **Механизм — цикл по именам из `/DumpDBCfgList -AllExtensions`, а не флаг.**
   У `/DumpCfg`/`/LoadCfg` ключа `-AllExtensions` нет (см. эмпирику выше): он
   принимается молча и операция идёт над ОСНОВНОЙ конфигурацией, агент получает
   рапорт об успехе и файл не с теми данными. Ключа `-NamesFile` в реализации
   нет; список расширений всегда берётся из базы. Флаг `AllExtensions` на входе
   обеих CLI-команд отвергается guard'ом `assertNoAllExtensionsFlag` до
   `resolveConnection`.
2. **Вектор аргументов — под точной поэлементной сверкой**
   (`cfeBatchCliRun.test.ts`, вектор КАЖДОЙ итерации), включая встречное
   утверждение «`-AllExtensions` есть ровно у `/DumpDBCfgList` и ни у кого
   больше»; `/DumpCfg` — только `-Extension <имя>` и staging рядом с целью,
   `/LoadCfg` — только путь `.cfe` и `-Extension <имя>`, `/UpdateDBCfg` не
   запускается вовсе. Это единственная защита: по `exitCode` и логу ошибку в
   аргументах не видно.
3. **Асимметрия политик отказа.** Dump ПРОДОЛЖАЕТ после сбоя одного расширения:
   базу он не трогает, 14 корректных бэкапов из 15 ценны, каждый стоит минут
   работы платформы. Load ОСТАНАВЛИВАЕТСЯ на первом отказе: остальные получают
   `notAttempted`, сбойный попадает в отдельную категорию `failedAt` со
   `stateUncertain: true` (неудачная `/LoadCfg` нового расширения всё равно
   регистрирует его в базе — «не загружено» утверждать нельзя), а продолжать
   заливку поверх неопределённого состояния нельзя. Все отказы, которые можно
   вычислить заранее (расширение есть в каталоге, но нет в базе без
   `createMissing`; манифест ссылается на отсутствующий файл), отбиваются ДО
   первого `/LoadCfg` и останавливают всё, включая здоровые расширения.
   MCP-контракт зеркально разный: `onecdev_dump_all_cfe` при частичном отказе —
   УСПЕХ со списком `failed`; `onecdev_load_all_cfe` при `failedAt` —
   исключение (база в промежуточном состоянии, штатным итогом это не является).
4. **Маркер принадлежности staging-файла — `DUMP_STAGING_SUFFIX =
   '.onecdev.part'`** (`infra/cfFile/CfFileValidation.ts`, рядом с
   `resolveDumpStagingPath`); правило общее для одиночной и пакетной выгрузки.
   Своим остаток признаёт `isDumpStagingFileName` ТОЛЬКО по маркеру, а не по
   форме уникального суффикса: форм две (`pid-время` у одиночной, `pid-время-
   индекс` у пакетной), правило по форме одну из них не узнавало вовсе, а
   пользовательский файл `.backup.2024-01-15.part` под него подходил и
   удалялся бы молча.
5. **Уборка staging-остатков — в начале прогона** (`removeStagingLeftovers` в
   `dumpCfeAll.ts`), а не увеличением таймаута завершения. Обрыв процесса
   (SIGKILL при отмене из UI через 5 с после SIGTERM, падение, отключение
   питания) `finally` не выполняет; щедрый grace лишь сдвигает границу, за
   которую выгрузка большого расширения всё равно выйдет.
6. **Манифест `cfe-dump.json` описывает ТОЛЬКО текущий прогон, и это
   сознательно.** Санитизация имени необратима (`A:B` и `A/B` → `A_B.cfe`),
   поэтому «файл → имя расширения» хранится в манифесте. Сливать в него записи
   прошлого прогона нельзя: это поставило бы подпись «результат этой выгрузки»
   на файлы, которых она не создавала — смешение поколений с видом
   легитимности. Вместо этого загрузка возвращает `restoredByFileName` — имена
   файлов, расширение для которых восстановлено по имени файла, а не по
   манифесту (каталог собран вручную или содержит остатки прерванной
   выгрузки); сигнал идёт в CLI-журнал, в уведомление UI и агенту через MCP.
   Файлы, помеченные в манифесте `failed`, и пустые `.cfe` в план загрузки не
   берутся (прежний одноимённый файл старше остальных бэкапов набора).
7. **Общая механика staging** — `moveStagingToTarget`/`safeRemoveFile` в
   `cli/core/onecCommon.ts` рядом с `createTempDir`/`safeRemoveDir`; её
   используют и `dump-cf`, и `dump-cfe-all`. Второй копии temp+rename быть не
   должно.
8. **Post-mutation путь для load не вызывается** — то же сознательное
   отклонение и с тем же обоснованием, что у одиночного `onecdev_load_cf`
   (см. выше). `applyToDatabase` делает `/UpdateDBCfg -Extension <имя>` по
   одному на каждое ЗАГРУЖЕННОЕ расширение строго после последнего `/LoadCfg`
   (`/UpdateDBCfg -AllExtensions` применил бы и не загружавшиеся расширения);
   вектор применения живёт в `update-configuration`, `load-cfe-all` его не
   дублирует. Ответ инструмента содержит `projectSourcesOutdated: true`.

**О числе покрытия.** «100%» у `ui/commands/ext/CfeBatchCommands.ts` — это 100%
от ~78 неигнорированных строк из 273: под `c8 ignore` оставлено только то, что
требует пользователя и платформы (диалоги, спавн CLI); цикл проверяется на
POSIX-заглушке Конфигуратора (`cfeBatchCliRun.test.ts`). Читать число как «файл
проверен целиком» нельзя.

Раскладка проекта (`src/cf`, `src/cfe/<имя>`) переехала из `cli/core/
projectLayout.ts` в `infra/fs/ProjectLayout.ts` — она нужна и CLI (для
резолвинга файла настроек подключения), и UI (`CfFileTarget.buildCfApplyTarget`
строит цель `/UpdateDBCfg` после загрузки CF); `cli/core/projectLayout.ts`
остался тонким re-export, чтобы не появилось второго источника знания о
раскладке (запрет №2 CLAUDE.md).

Два новых MCP-инструмента и канон их аргументов — в
[mcp-paths.md](./mcp-paths.md#62-инструменты-обмена-cfcfe-через-пакетный-конфигуратор).

### Атомарная запись файлов выгрузки (`infra/fs/AtomicFileWriter.ts`)

Любая запись файла выгрузки (и служебных кэшей) идёт подменой, а не прямым `fs.writeFileSync`:
обрыв прямой записи на середине оставляет обрезанный XML, а битый XML одного объекта делает
нечитаемой ВСЮ конфигурацию, а не один объект. Модуль даёт две функции:

- `resolveAtomicTempPath(target, uniqueSuffix)` — чистая (ФС не трогает): путь временного файла;
- `writeFileAtomic(target, data)` — запись во временный файл рядом с целью и `rename` поверх неё.

Свойства, которые важно не потерять при правках:

- **Временный путь не оканчивается на `.xml`.** Имя — `.<имя цели>.<pid>.<время>.<счётчик>.tmp`.
  Watcher `src/**/*.xml` (`Container.wireFileWatcher`) иначе видел бы временный `.xml` и поднимал лишний
  reload дерева на каждую запись метаданных. Суффикс ставится ПОСЛЕ исходного расширения.
- **Тот же каталог, что у цели** — `rename` атомарен только в пределах одного тома.
- **Симлинк.** Если цель — символическая ссылка, подменяется файл, на который она указывает, а не сама
  ссылка (иначе выгрузка, подключённая симлинком, молча «отвалилась» бы от источника после первой правки).
- **Права существующего файла переносятся** на временный: `rename` подменяет inode, и без `chmod` файл
  получал бы режим по умолчанию.
- **Отказ громкий.** При любой ошибке временный файл убирается, исходное исключение пробрасывается,
  цель остаётся нетронутой. Тихого отката на прямую запись нет сознательно — он вернул бы ровно тот
  дефект (обрезанный файл), ради которого модуль существует.
- **Windows-блокировки — повторы.** `rename` поверх цели идёт через `renamePathWithRetries`
  (`infra/fs/PathRename.ts`), очистка временного файла — через `removePathWithRetries`
  (`infra/fs/PathRemoval.ts`): короткие EPERM/EACCES/EBUSY (и ENOTEMPTY при удалении) от антивируса,
  индексатора и watcher'а снимаются ожиданием с backoff, а не обрывом мутации (issues #342, #343).
  `MetadataXmlCreator.addRootObject` при исчерпанном сбое записи/регистрации откатывает созданные файлы
  объекта, чтобы не оставлять XML без записи в `Configuration.xml`.
- **Граница гарантии: обрыв процесса, но не потеря питания.** `fsync` файла и каталога не делается:
  генерация создаёт десятки файлов за операцию, а защищаемый класс отказа — прерванная запись
  (исключение, kill), а не отказ диска. Не описывать эту защиту как «durable».

Кто пишет через него: `writeTextFilePreservingBomAndEol` (`infra/xml/XmlUtils.ts`) делегирует сюда — то
есть все редакторы существующего XML получили атомарность без правок; `HashCache` и `MetadataCache` лишились
собственных копий temp+rename; `CfeBorrowService` — все создания новых файлов. **Единственная реализация
temp+rename в проекте** — до модуля их было две, и каждая новая запись плодила третью; новый писатель файла
выгрузки обязан идти через `writeFileAtomic`/`writeTextFilePreservingBomAndEol`, а не своим `rename`.

**Почему это не одна механика со staging-схемой выгрузки CF** (см. паттерн `/DumpCfg` выше). Внешне похоже
(временный файл в том же каталоге + перенос), но отличается по сути: в staging-схеме файл пишет ЧУЖОЙ процесс
(Конфигуратор), а решение о переносе принимает политика кода возврата (`exitCode === 0`), а не факт
завершения записи; при сбое платформа всё равно оставляет мусор. `writeFileAtomic` пишет строку из
памяти сам и переносит безусловно, если запись удалась. Обобщение в один примитив скрыло бы это различие и
потянуло бы политику `exitCode` в чистый модуль записи.

`CfeBorrowService` — ловушка «эталон стиля». Три места перезаписи существующего файла переведены на
`writeTextFilePreservingBomAndEol(file, originalXml, nextXml)` (раньше писали `writeFileSync` и теряли
BOM/EOL, запрет №12). Исходное содержимое ОБЯЗАНО запоминаться отдельной константой до `replace`: если
передать писателю уже изменённый текст как «оригинал», BOM и стиль переводов строк «сохраняются» с самого
результата, и сохранение становится пустой операцией.

### Два механизма подавления собственных файловых событий

`Container` игнорирует часть событий `FileSystemWatcher`, спровоцированных им же самим (генерация
XML, импорт/обновление конфигурации в базе). Механизма два, у них разная гранулярность, и они гасят
РАЗНОЕ — путать их нельзя:

- **`suppressedConfigurationReloads`** (`Map<нормализованный путь файла, expiresAt>`, поле
  `Container`) — пофайловый. Гасит только перестройку кэша дерева
  (`scheduleTreeCacheRefresh` → `refreshTreeCacheForFiles`) по конкретным записанным файлам:
  расширение только что сериализовало XML само и знает его новое содержимое, повторный парсинг
  того же файла из события watcher избыточен.
- **`ConfigurationCleanWindow`** (`infra/fs/ConfigurationCleanWindow.ts` — чистый класс без
  `vscode`, источник времени внедряется конструктором ради тестируемости истечения окна без
  реального таймера) — по КОРНЮ конфигурации. Открывается в `Container.markConfigurationsClean`
  сразу после успешного импорта/обновления конфигурации в базе, на
  `ConfigurationCleanWindow.defaultDurationMs` (15 секунд). Пока окно открыто,
  `scheduleChangedConfigurationStateRefresh` игнорирует событие watcher по файлу этого корня
  ЦЕЛИКОМ — ни быстрая пометка «конфигурация изменена» по одному файлу, ни планирование полного
  пересчёта. Причина: `FileSystemWatcher` доставляет события файлов, записанных импортом, уже
  ПОСЛЕ завершения операции — быстрый путь снова помечал только что синхронизированную
  конфигурацию изменённой, и расширение сразу предлагало обновить базу повторно. Полный пересчёт
  (`ConfigurationChangeDetector.detect`) обходит всю выгрузку и хеширует КАЖДЫЙ поддерживаемый
  файл только при первом запуске или при потере/повреждении stat-индекса (замер — около 7 секунд
  на 59 503 файлах); в штатном режиме, когда stat-индекс актуален, detect делает только
  `statSync` по дереву и SHA-1 тех файлов, чей stat разошёлся с индексом (см. «Stat-индекс
  рабочего дерева» ниже) — но даже этот облегчённый проход по-прежнему нельзя гонять на каждое
  из тысяч запоздавших событий watcher. По закрытии окна `markConfigurationsClean` сам ставит
  один фоновый `refreshChangedConfigurationState()` — так правка, сделанная
  пользователем во время окна, не теряется, а полный пересчёт не дублируется на каждое событие.
  Явный запрос списка изменённых конфигураций при запуске команды вызывает `ConfigurationChangeDetector.detect`
  независимо от окна тишины (#300). Команда обновления доступна и при пустом сохранённом списке изменений,
  если операции с базой свободны. Активный фильтр «Только изменённые и захваченные» начинает асинхронный
  пересчёт сразу после `markConfigurationsClean`, так как операция уже обновила эталон хешей (#299).

Новый код, который сам пишет файлы выгрузки и не должен ложно взводить «конфигурация изменена
относительно базы», использует `cleanWindow` через `markConfigurationsClean`, а не заводит третий
параллельный механизм подавления.

### Stat-индекс рабочего дерева (`FileStatIndex`)

`infra/cache/FileStatIndex.ts` — чистый модуль (функции, без `vscode`): ускоритель построения
`HashCacheSnapshot` в `ConfigurationChangeDetector.buildSnapshot` и хранилище `baselineHash`/tombstone
неподдерживаемых путей для полного обновления. Источник правды по хешам — `HashCache`/эталоны захватов;
любая неуверенность в stat-записи разрешается в пользу перехеширования файла, а не в пользу доверия
индексу.

- **Файл** — `.onecdev/cache/<sha1(scopeKey)>.stat.json`, рядом со снапшотом хешей той же
  области (`<sha1(scopeKey)>.json`); оба пути строятся от общего стема
  `HashCache.resolveHashCacheFileStem(projectRoot, scopeKey)`.
- **Критерий переиспользования записи** (`isFileStatEntryReusable`) — текущий `size`/`mtimeMs`/
  `ctimeMs` файла совпадает с записью в индексе; тогда хеш берётся из индекса без чтения
  содержимого файла. `ctime` участвует в критерии наравне с `mtime`, потому что его, в отличие
  от `mtime`, нельзя переставить через `utimes` — откат `mtime` «назад» (checkout, распаковка
  архива) всё равно сдвигает `ctime` и будет замечен.
- **Racy-окно 2 секунды** (`FILE_STAT_RACY_WINDOW_MS`, `isRacyFileStat`) — запись файла, у
  которого `nowMs - max(mtimeMs, ctimeMs) < 2000`, в индекс не попадает, даже если его хеш уже
  вычислен и вошёл в снапшот текущего прохода: гранулярность `mtime` на части файловых систем
  не гарантирует различимую отметку при правке сразу вслед за предыдущей, поэтому «свежий» файл
  перехешируется заново на следующем проходе, пока его stat не «остынет» (тот же приём, что у
  racy-защиты git). Tombstone (`deleted: true`) от racy-окна не зависит: локального файла нет, и
  запись хранит только baseline.
- **Аддитивные поля и tombstone (issue #314).** `FileStatEntry` хранит необязательные `baselineHash`
  (базовая линия версии хранилища для неподдерживаемых путей, которых нет в `HashCache`) и
  `deleted: true` — tombstone локально удалённого неподдерживаемого файла (`hash: ''`, нулевой stat,
  `baselineHash` обязателен). Формат остаётся `schemaVersion: 1`; `loadFileStatIndex` проверяет
  поля поштучно (`deleted` только `true`, `baselineHash` непустой, у не-tombstone `hash` непустой),
  `isFileStatEntryReusable` не переиспользует tombstone, `hasSameEntries` сравнивает `baselineHash` и
  `deleted`.
- **Неподдерживаемые записи сохраняются при пересборке индекса.** `StatIndexSnapshotAccumulator`
  обходит только `isSupportedConfigFile`-пути, а прежние записи неподдерживаемых файлов (включая
  `baselineHash`/tombstone) переносит из предыдущего индекса без изменений. Для полного обновления
  (`RepositoryFullUpdatePlan`) `baselineHash` неподдерживаемых путей — источник B наравне с
  `HashCache`/эталонами захватов; локальный хеш записи baseline не задаёт.
- **Сборка из готовых хешей.** `createFileStatIndexFromKnown` строит индекс без чтения файлов (racy-файлы
  исключаются, tombstone сохраняется), `upsertFileStatEntry` точечно обновляет/удаляет запись (для
  применения pending-решения MCP; `null` или racy не-tombstone удаляет запись). Полное обновление пишет
  оба кэша без повторного хеширования: `HashCache` — полный снапшот выгрузки только для поддерживаемых
  файлов, `FileStatIndex` — из фактических `localEntries`.
- **Запись на диск только при изменении** — `indexChanged` (сравнение через `hasSameEntries`)
  выставляется, если состав ключей или любое из полей записи (включая `baselineHash`/`deleted`) отличается
  от предыдущего индекса; неизменный индекс `ConfigurationChangeDetector` повторно не сохраняет.
- **Сбой записи не бросает.** `ConfigurationChangeDetector.persistStatIndex` перехватывает
  исключение `saveFileStatIndex` (например, каталог на месте `.stat.json`) и глотает его: индекс
  — только ускоритель, а до issue #43 `detect` вообще не писал на диск, поэтому появление
  индекса не должно превращать сбой записи служебного файла в падение `reloadEntries` при
  активации расширения.
- **`HashCacheSnapshot` и его формат не меняются.** `buildHashSnapshotWithStatIndex` строит ТОТ
  ЖЕ `HashCacheSnapshot` (`.onecdev/cache/<sha1>.json`), что и прежний `buildHashSnapshot`, —
  индекс лишь избавляет от чтения содержимого файлов, чей stat не разошёлся. `diffHashSnapshots`,
  `patchHashSnapshot`, CLI (`src/cli/core/hashCache.ts`) и `AgentOperationService` не знают о
  существовании индекса и не меняются.
- **Индекс сознательно не подключён к CLI и `AgentOperationService`.** Там ложное
  переиспользование записи означало бы пропущенный импорт изменений в базу — цена ошибки
  несопоставима с ценой ошибки в UI-детекторе (который в худшем случае лишь на проход позже
  предложит пользователю обновить базу), а выигрыш по времени мал на фоне длительности самого
  Конфигуратора.
- При перечитывании конфигураций синхронные `buildSnapshot` и `detect` выполняются в рабочем потоке.
  Счётчик увеличивается после записи результата для файла, в том числе при совпадении stat.
- **Атомарная запись** обоих служебных файлов области (снапшота хешей и stat-индекса) — общая
  `infra/fs/AtomicFileWriter.writeFileAtomic` (см. «Атомарная запись файлов выгрузки»); каталог
  кэша создаёт вызывающий (`saveHashCache`/`saveFileStatIndex`) — примитив `mkdir` не делает.

### Прогресс длительных операций

Сценарий передаёт `OperationProgress` из `domain/OperationProgress.ts`. Шаги нумеруются с единицы,
`targets.done` хранит число завершённых целей, `files.done` — число проверенных или перенесённых
файлов. Общее число берётся из готового списка. Для этапа неизвестной длительности выводится время
с начала этапа. Процент агента относится только к текущей команде Конфигуратора.

`ui/commands/operationProgress.ts` управляет строкой состояния и сообщением навигатора. Показ
начинается через 300 мс. Раз в 100 мс индикатор берёт последнее событие и публикует только
изменившийся текст. Вложенные шаги используют обработчик внешней операции. При завершении
`dispose()` останавливает таймер и отключает обработчик. Ручная сверка захватов и обновление
навигатора сохраняют индикатор уже выполняющегося импорта. У фильтра свой статус над деревом.

Для внутреннего CLI флаг `-OnecdevProgress` включает передачу строк `@onecdev-progress <JSON>`
через stdout. `infra/process/CliProgress.ts` отделяет события от обычного журнала. Результаты
операций по-прежнему определяются по коду выхода и файлам отчётов. `withDelayedCancellation`
связывает отмену со временем жизни конкретного процесса. При переносе файлов и перестроении
дерева общий индикатор остаётся видимым без кнопки отмены.

При ошибке или отмене пересчёта кэшей после замены файлов `onImportIncomplete` сообщает о частичном
результате. Команда дожидается обновления дерева и возвращает `failed`. Затронутый корень не попадает
в `markConfigurationsClean`, а в `completed` пакета остаются только успешно обработанные цели.
В неинтерактивном режиме MCP актуализация хеш-кэша (`refreshConfigurationHashCache`) идёт с `silent`
и `onInterruption`: уведомлений нет, причина прерывания/сбоя возвращается в `error` исхода `failed`.

`ConfigurationReloadQueue` сериализует вызовы `Container.reloadEntries()`. Несколько запросов за
один проход объединяются. Следующий проход использует последний явно переданный обработчик
прогресса. При изменении исходника в обрабатываемой конфигурации очередь отклоняет устаревшие
результаты проверки изменений и сборки дерева. Правка XML также сбрасывает снимок метаданных
соответствующего корня.

`infra/cache/BackgroundTask.ts` запускает `cacheWorker.ts` через `worker_threads` (после сборки
`dist/cacheWorker.js`). Рабочий поток выполняет операции с каталогами, расчёт хешей и подготовку
кэшей. В `prepareCaches` один проход подготовки возвращает снимки метаданных, список изменений
и замеры. Узлы передаются пакетами по 256 с подтверждением приёма, чтобы очередь больших сообщений
не задерживала Extension Host. `ui/tree/prepareTreeNodes.ts` создаёт объекты VS Code, уступая
управление после каждых 256 дочерних узлов. `MetadataTreeProvider.updatePreparedEntries` заменяет
дерево и связи с родителями только после проверки актуальности результата.

### Замер фаз `reloadEntries` (строки `[perf]`)

При активации, ручном обновлении и перечитывании по событию `Configuration.xml` в канал
«1С Редактор» попадают длительности этапов. `infra/support/PerfLog.formatPerfLine` использует формат
`[perf] <фаза>: <мс> мс[ (<детали>)]`, длительность округлена до миллисекунды.

Пример прежнего синхронного прохода до #282.

```
[perf] поиск конфигураций: 12 мс (найдено 2)
[perf] хеш-кэш «Бухгалтерия»: 6931 мс (файлов 59503, перехешировано 59503)   ← только первый запуск
[perf] кэш метаданных «Бухгалтерия»: 2105 мс                                   ← только первый запуск
[perf] подготовка кэшей: 9412 мс
[perf] дерево метаданных: 311 мс
[perf] панель изменений: 45 мс
[perf] проверка изменений «Бухгалтерия»: 184 мс (файлов 59503, перехешировано 0)
[perf] перечитывание конфигураций, итого: 9990 мс
```

- Теперь «подготовка кэшей» включает чтение или создание снимков, проверку изменений и передачу
  данных из рабочего потока. Параллельно идёт поиск внешних объектов. Контейнер ждёт обе задачи
  и пишет замеры по конфигурациям перед общей длительностью подготовки.
- «дерево метаданных» включает сборку узлов из полученных снимков и обновление корней с данными
  поддержки. «Панель изменений» включает синхронный `git status` модели панели изменений.
- Для синхронных фаз используется `PerfLog.measurePerfPhase`, для асинхронных — разность
  показаний `performance.now()` до и после ожидания.
- Строки по конфигурациям отдаёт `ConfigurationChangeDetector` через необязательный
  `ChangeDetectorTimingObserver` (третий аргумент конструктора); `formatChangeDetectorTiming`
  превращает их в строку. У наблюдателя свои часы (по умолчанию монотонный `performance.now()`):
  `now` детектора — время по эпохе для racy-окна stat-индекса, а не секундомер.
- «проверка изменений» пишется и при пересчётах вне `reloadEntries` — по debounce watcher'а
  исходников и по закрытии окна тишины (одна строка на конфигурацию за пересчёт).
- Настройки включения нет: строк на один `reloadEntries` — единицы на конфигурацию.

Для проверки отзывчивости в #282 использовали временную копию полной выгрузки (`example/2.20/src/cf`) с 6 000
копий справочника «Банки» (6 161 поддерживаемый файл). В вызывающем процессе Node.js работал
таймер с периодом 25 мс. Холодный вызов `prepareCaches` занял 6 097 мс, максимальный интервал
между вызовами таймера составил 28 мс. С готовыми кэшами получили 1 058 мс и 37 мс соответственно.
До переноса работы в отдельный поток один синхронный `saveMetadataCacheForEntry` занимал 5 762 мс.
Это разные по составу операции. Замер характеризует доступность цикла событий Node.js и не включает
подключение к 1С или отрисовку панели VS Code.

### Сериализация операций Конфигуратора с базой (`ConfigurationOperationGuard`)

`infra/process/ConfigurationOperationGuard.ts` — чистый класс без `vscode`, единая блокировка полного
импорта/обновления/применения конфигурации к базе в пределах одного окна VS Code. До issue #10 занятость
жила модульным флагом `isUpdatingConfigurations` внутри `ExtensionCommands.ts`, и синхронизация с
хранилищем (`RepositoryCommands`) шла мимо него — post-sync после `repository.connect`/`create` мог
запустить свой Конфигуратор параллельно ручному импорту из UI, оба против одной базы.

API:
- `isBusy`/`heldBy` — текущее состояние и заголовок держащей операции.
- `tryAcquire(title) → lease | undefined` — проверка и захват одной синхронной операцией (между ними нет
  `await`), поэтому два вызова, стартовавшие в одном тике, не займут guard оба; `lease.release()`
  идемпотентен и не снимает чужую (уже сменившуюся) аренду — сравнение по внутреннему токену держателя.
  Выражен через `tryAcquireOrHeldBy` (одна точка проверки занятости).
- `tryAcquireOrHeldBy(title) → { acquired: true; lease } | { acquired: false; heldBy }` (issue #39) — тот же
  захват, но при отказе сразу отдаёт держателя одним вызовом: без него вызывающему пришлось бы отдельно
  перечитывать `heldBy` после отказа, что формально могло вернуть `undefined` (аренда снялась между двумя
  вызовами) и требовало обрабатывать невозможную ветку. Используется везде, где отказ должен нести имя
  держателя наружу (`ExtensionCommands.importConfigurations`, MCP-мост).
- `runExclusive(title, op) → { acquired: true, value } | { acquired: false, heldBy }` — нереентерабельная
  обёртка `tryAcquire` + `try/finally { release() }`; исключение `op()` пробрасывается тем же объектом,
  guard освобождается независимо от исхода.
- `onDidChangeBusy(listener)` — событие только на переходах `false→true`/`true→false`; ошибка подписчика
  ловится и уходит в `onListenerError` конструктора, остальные подписчики уведомление всё равно получают.

`Container` создаёт единственный экземпляр в конструкторе (`onListenerError` пишет `[guard][error] …` в
outputChannel) и в `bootstrap()` подписывается на `onDidChangeBusy` в приватном
`wireConfigurationOperationContext()` — это ЕДИНСТВЕННОЕ место, выставляющее контекст enablement
`onecdev.isUpdatingConfigurations` (`package.json → contributes.commands[].enablement`); отказ
`setContext` логируется отдельно (`[guard][error] setContext: …`), т.к. вызов асинхронный и не проходит
через `onListenerError` самого guard'а. Экземпляр публикуется в `CommandServices.configurationOperationGuard`
(и автоматически попадает в `buildMcpCommandServices` — MCP-мост `onecdev_execute_command` синхронизован
с UI-командами через тот же guard).

Обе команды, доступные MCP-мосту (`importConfigurations`, `updateChangedConfigurations`), возвращают
`ConfigurationCommandOutcome` (`ui/commands/ext/configurationCommandOutcome.ts`, без `vscode`) на каждом
пути — `done`/`no-changes`/`no-targets`/`cancelled`/`busy`/`failed`/`invalid-selection` (выбор целей
не удался по данным, несёт `reason`/`available`/`unknown`/`message`)/`decision-required` (операция требует
решения: `decision` с `McpDecision`) — вместо прежних `boolean`/`undefined`,
которые не различали «занято», «отменено» и «сбой». В `done`/`no-changes`/`no-targets`/`failed`/`decision-required`
опционально идут `warnings` и `lockSync` (сводка синхронизации собственных захватов после импорта,
`RepositoryResumeSummary[]`; при `decision-required` — если до решения уже завершились цели импорта).
Мост `onecdev_execute_command`
(`ui/mcp/registration/McpConfigLifecycleTools.ts`) сам guard заранее не опрашивает и не подменяет исход —
он вызывает команду через `vscode.commands.executeCommand`, передавая ей запрос выбора
`ConfigurationTargetRequest` (`configurations`/`all`/`confirm`), и транслирует её
`ConfigurationCommandOutcome` в ответ как есть (`busy` + `heldBy` при занятости приходят от самой команды).
При наличии запроса команда окно выбора не открывает, не показывает уведомлений/`notifyConfigurationOperationBusy`
и не вызывает модальных подтверждений: неинтерактивные ветки собирают ошибки/предупреждения в `outcome`
через `silent`/`hooks` (`configurationInteraction.ts`). Импорт из базы в проект после выбора целей
требует `confirm: true` для перезаписи исходников до захвата аренды guard. Полная загрузка после отказа
быстрой и вопрос агенту `Да/Нет/Отмена` также возвращают `decision-required` с `continueWith` до
`confirm: true`. Секреты берутся из `ProjectSecretStorage`/`env.json`. Поэтому из MCP `cancelled` недостижим.
Общий код выбора для UI и MCP — `ui/commands/ext/configurationTargetSelection.ts` (`selectConfigurationTargets`, без `vscode`).
Порядок `updateChangedConfigurations`: ранняя проверка `heldBy` → актуальный список изменённых по хеш-кэшу и файлам → `no-changes` без
захвата аренды → выбор (picker только в UI при ≥ 2 кандидатах) → `tryAcquireOrHeldBy` → прогресс
(«подготовка»). Выбор целей всегда вне аренды guard. Контракт аргументов — [mcp-paths.md](./mcp-paths.md#66-неинтерактивный-выбор-целей-и-решения-в-onecdev_execute_command). Предпроверка guard'а в мосте
была отвергнута при разработке (issue #39): это второй источник правды о занятости и разрыв TOCTOU — между
проверкой в мосте и фактическим запуском команды есть `await`, за время которого guard мог освободиться
или, наоборот, оказаться занятым другой операцией.

Пользователи:
- `ui/commands/ext/ExtensionCommands.ts` регистрирует команды через `registerExtensionCommands` и
  оркестрирует пакетный импорт и обновление. Обе пакетные команды проверяют `heldBy` до выбора целей
  и вызывают `tryAcquireOrHeldBy` после выбора. Отказ в обеих точках возвращает `{ status: 'busy', heldBy }`.
  В `configurationCommandTargets.ts` собраны цели импорта и определение цели по корневому узлу, в
  `configurationTargetPickers.ts` — диалоги выбора. `configurationOperation.ts` содержит обёртку
  эксклюзивной операции и общие функции прогресса и остановки автономного сервера. Занятость сообщается
  `notifyConfigurationOperationBusy` (`ui/commands/ext/configurationOperationBusy.ts`) **без `await`**
  (запрет №18 в `CLAUDE.md`): раньше нотификация await'илась внутри критической секции, и любой
  параллельный вызывающий (`DbCommands`, MCP-мост) висел до закрытия сообщения пользователем, хотя
  фактически в этот момент ничего не выполнялось.
- `ui/commands/repository/RepositoryDatabaseSync.ts` — `runPostRepositorySync` (фоновый, `void`-путь после
  `repository.connect`/`create`: apply → decompile → `markConfigurationsClean` → `reloadEntries` →
  обновление UI, guard держится на всю цепочку целиком; при занятости ничего не запускает, пишет
  `[repository][post-sync][busy]` с именем мешающей операции в outputChannel и уведомляет без `await`) и
  `ensureTargetUpdatedBeforeCommit` (занятость проверяется дважды — до открытия QuickPick подтверждения
  обновления и повторно через `runExclusive` после него, т.к. пока диалог был открыт, guard мог занять
  другой путь). Команда помещения проверяет изменения целевой конфигурации перед открытием формы помещения
  и повторно после её подтверждения, чтобы учесть правки, сделанные во время заполнения формы. Внешние
  точки (runner'ы Конфигуратора, сам QuickPick) внедряются через
  `RepositoryDatabaseSyncDeps` — логика захвата тестируется без реального процесса 1С.
- `ui/commands/ext/connectExtension.ts` проверяет `heldBy` до запроса списка расширений из базы
  и захватывает аренду после выбора через `runExclusiveConfigurationOperation`. Каталог
  `src/cfe/<имя>` создаётся под арендой, иначе при отказе в захвате пустой каталог помешал бы
  повторному подключению (issue #38). Команда возвращает `ConfigurationCommandOutcome`
  (issue #41). При занятости в обеих точках возвращаются `busy` и `heldBy`, при пустом или
  исчерпанном списке — `no-targets`, при закрытии диалога без выбора — `cancelled`, при ошибке
  запроса, недопустимом пути или сбое выгрузки — `failed`, при успехе — `done` с именем
  расширения в `completed`. Запрос списка и декомпиляция внедряются через `ConnectExtensionDeps`
  в составе `ExtensionCommandsDeps`. Необязательный параметр `deps` у `registerExtensionCommands`
  по умолчанию равен `DEFAULT_EXTENSION_COMMANDS_DEPS`.
- `ui/commands/repository/RepositoryObjectCommands.ts` регистрирует `repository.lock`/
  `update`/`updateToVersion`/`unlock`/`commit` и `fullUpdate`. Для операций над объектами занятость проверяется
  `ensureRepositoryGuardFree` до первого QuickPick. Затем потоки из `RepositoryLockSync.ts`/`RepositoryUnlockSync.ts`
  берут одну аренду `runExclusive` на CLI хранилища, изменение состояния захватов и выгрузку во
  временный каталог (все раунды); слияние с проектом, модальные диалоги конфликтов/отката и диффы — строго
  после аренды. `fullUpdate` идёт через `RepositoryFullUpdate.ts`/`RepositoryFullUpdateApply.ts` двумя
  арендами (получение+полная выгрузка; применение+кэши+эталоны), план и диалог — вне аренды, MCP-режим
  возвращает конфликты через pending без UI-адаптеров. Процесс 1С, выгрузка и диалоги внедряются через
  `RepositoryFileSyncDeps`; диалоги вопросов
  о рекурсии/`-force`/номере версии — `ui/commands/repository/RepositoryCommandDialogs.ts` (issue #61),
  рекурсия спрашивается только когда `RepositoryService.canApplyRecursively(node)` возвращает `true`.
  Подробно — [repository-file-sync.md](./repository-file-sync.md).
- `RepositoryCommands.ts` делегирует регистрацию `repository.connect`/`create`/`disconnect` модулю
  `RepositoryConnectionCommands.ts`, а `repository.addUser`/`copyUsers`/`dump`/`report`/`setLabel` —
  модулю `RepositoryAdministrationCommands.ts`. Занятость до форм и диалогов проверяет
  `requireFreeRootTarget` из `RepositoryCommandContext.ts`. `runRepositoryCliCommand` держит аренду только на процесс
  Конфигуратора, модальные сообщения об исходе — после неё.

Известные ограничения:
- Guard действует в пределах одного окна VS Code — второе окно и отдельный процесс CLI (`onec-tools`) им
  не сериализуются.

### Режим поддержки поставщика (`ParentConfigurations.bin`)

`infra/support/ParentConfigurationsParser.ts` разбирает `Ext/ParentConfigurations.bin` — список
объектов конфигурации, стоящих на поддержке поставщика. Формат установлен экспериментально (снят с
платформы 8.5.1, см. шапку `example/tools/build-supported-cf.mjs`):

```
{6,<изменения запрещены 1|0>,<число поставщиков>,<uuid>,<копия поставщика совпадает 1|0>,<uuid>,
 "<версия>","<поставщик>","<имя>",<число записей>, a,b,uuid,uuid, …, <хвост>}
```

Тело — последовательность записей `a,b,uuid,uuid` с одинаковыми uuid (режим `a` идёт ПЕРЕД парой
uuid); `b` — смысл не установлен, парсер и `SupportInfoService` его игнорируют. Парсер отдаёт сырые
коды записей (`ParentConfigurationsRecord.code`) и флаг заголовка, не зная их смысла — трактовка кода
и приоритет флага живут в **одном месте**, `SupportInfoService`:

| Код `a` в `.bin` | `SupportMode` | Смысл |
|---|---|---|
| `0` | `Locked` | объект поставщика не редактируется |
| `1` | `Editable` | редактируется с сохранением поддержки |
| `2` | `Removed` | снят с поддержки: объект редактируется свободно, но обновления поставщика на него не приходят |
| любой другой | `Locked` | неизвестный код трактуется как запрет — ошибочно разрешить правку объекта поставщика опаснее, чем ошибочно запретить; событие считается и пишется в лог |

Флаг заголовка «изменения запрещены» (`changesForbidden`) имеет приоритет над кодом записи: если он
взведён, `SupportInfoService.getSupportMode`/`getSupportModeByUuid` сразу возвращают `Locked` для
ЛЮБОГО файла под корнем конфигурации — включая BSL-модуль, для которого не удалось найти XML
владельца (ранний возврат до поиска XML и чтения uuid: дешевле на горячем пути дерева и не оставляет
случайных «дыр» в режиме «только для чтения»).

`SupportInfoService.hasChangesForbidden(filePath)` — отдельный от режима предикат, вернувший этот же
флаг: сам запрет по-прежнему решает `getSupportMode` (он уже дал `Locked`), а этот метод только
уточняет ПРИЧИНУ для UI — закрыта ли правка настройками поддержки всей конфигурации или отдельно
взятый объект поставщика на поддержке без права правки (у них разные способы снять запрет). Новое
значение `SupportMode` под этот случай не заводится, хотя `Removed` — тоже добавленное значение:
разница в природе. `Removed` — атрибут записи `.bin` конкретного объекта (код `2`), а
`changesForbidden` — свойство всей конфигурации, ПЕРЕКРЫВАЮЩЕЕ режим объекта: под флагом
`getSupportMode` сразу возвращает `Locked`, не читая uuid записи (ранний возврат — дешевле на
горячем пути дерева), и объект в режиме `Removed` под флагом неотличим от любого другого —
разбирать его код смысла нет. Причина навешивается поверх режима отдельным маркером:
`MetadataTreeProvider.applySupportDecoration` дописывает к `contextValue` суффикс
`-supportChangesForbidden` ПОВЕРХ `-support2` (числового суффикса `Locked`) при взведённом флаге.
Проверки блокировки по всему коду сравнивают только `=== SupportMode.Locked` — `Removed` их не
затрагивает. Формат суффикса и тексты причины
(подсказка индикатора, фрагмент «изменения конфигурации запрещены в настройках поддержки» для
сообщений об отказе) живут в одном модуле без `vscode` — `ui/support/supportLockReason.ts`
(`SUPPORT_CHANGES_FORBIDDEN_SUFFIX`, `SUPPORT_SUFFIX_RE`, `supportModeSuffix`,
`CHANGES_FORBIDDEN_REASON`, `SUPPORT_REMOVED_TITLE`, `CHANGES_FORBIDDEN_TITLE`, `supportIndicatorOf`,
`supportModeDtoOf`, `supportLockedReasonOf`) — его читают и дерево
(запись суффикса через `supportModeSuffix`), и модули универсальной панели `nodeStateIcons.ts`
(индикатор с подсказкой) и `nodeDtoBuilder.ts` (`SupportModeDto` узла для webview), и сервисы отказа
(`MetadataMutationService`, `McpMutationGate`, UI-удаление `RemoveMetadataCommand`/
`FormToolsCommands` через `supportLockedReasonOf`, панель свойств через `readonlyReason:
'supportChangesForbidden'`), чтобы формулировка причины не разошлась между ними.

Значения `SupportMode` (`None=0`, `Editable=1`, `Locked=2`, `Removed=3`) заморожены — они вшиты в
суффикс `contextValue` вида `-support<n>` (запись — `supportModeSuffix` в `MetadataTreeProvider`,
разбор — в `supportLockReason.ts`); менять числа нельзя, только состав таблицы
`BIN_CODE_TO_MODE` и добавлять новые значения следующим свободным числом (`Removed=3` добавлен так
же). `None` теперь означает ровно два неразличимых для UI случая — «объекта нет в поставке» и
«данных поддержки по конфигурации вовсе нет» (нет `.bin`, формат не распознан, флаг заголовка вне
`{0,1}`); отдельного кода `.bin` у `None` нет, это значение по умолчанию.

Нераспознанный формат (нет заголовка, версия ≠ 6, флаг заголовка ∉ `{0,1}`) — не частичный разбор:
`parseParentConfigurations` возвращает `{ ok: false, reason }`, `SupportInfoService.loadConfig`
полностью сбрасывает данные корня и кэш uuid по нему, `hasConfigData` для файлов этого корня
возвращает `false`, эффективный режим — `None`, в лог пишется строка «не распознан (`<reason>`)».
Решение осознанное: новая/неизвестная версия формата не должна блокировать всю конфигурацию как
«только для чтения» — платформа всё равно проверяет правила поддержки при импорте XML в базу.

`SupportWatcher` после последнего события по `Ext/ParentConfigurations.bin` ждёт 250 мс отдельно
для каждого корня конфигурации. После паузы watcher запрашивает одну загрузку данных поддержки и
обновляет дерево после их применения. При подтверждённом удалении файла из существующего корня кэш
очищается. При временной ошибке чтения прежний режим поддержки действует до следующей успешной
загрузки или подтверждённого удаления. События из служебных каталогов и резервных копий игнорируются.

Импорт XML в основную конфигурацию (`cli/commands/importConfiguration.ts`, не расширения) решает
`infra/support/SupportImportGuard.ts` (`mainConfigurationImportBlockReason`): отказ только при флаге
`changesForbidden=1`. Без флага загрузка передаётся платформе — она сама отбивает объект с кодом 0 и
загружает коды 1 и 2, поэтому отказ по одному наличию `.bin` не давал загрузить даже правку
редактируемых объектов. Здесь, в отличие от навигатора, нераспознанный `.bin` — отказ: загрузка в
базу необратимее подсветки дерева, и разрешать её, не поняв настроек поддержки, опаснее, чем лишний
раз отказать.

Несколько поставщиков (`vendorCount > 1`): записи ищутся регэкспом по форме `a,b,uuid,uuid` по всему
телу файла, а не нарезаются по объявленному числу записей заголовка — раскладка тела для нескольких
поставщиков не сверена с эталоном платформы, но поиск по форме записи от числа поставщиков не
зависит. Дубль uuid (объект встречается у нескольких поставщиков) разрешается в пользу самого строгого
режима (`MODE_STRICTNESS`): порядок строгости — `None (0) < Removed (1) < Editable (2) < Locked (3)`,
он не совпадает с числами `SupportMode` (это ранг, а не значение enum). `Removed` строже `None`, но
мягче `Editable`: если хоть один поставщик из нескольких ещё поддерживает объект (`Editable`/`Locked`),
его обновления придут, и «снят с поддержки» для объекта в целом неверно — побеждает более строгий
режим. Ранг `None` формальный: из `.bin` это значение не получается (см. выше), в дубле участвовать
не может. В лог пишется предупреждение при разрешении дубля, т.к. эталона для этого случая нет.

Изменение режимов и обновление от поставщика (issue #432) вынесены в `infra/support/`:
`SupportBinEditor` (точечная правка `.bin` с сохранением BOM/EOL/форматирования, пустой `.bin`),
`SupportProjectState`/`SupportTarget` (состояние и копия поставщика по `configurationName`),
`SupportMutationService` (смена кода объекта, флаг запрета, снятие с поддержки),
`SupportTransaction` (бэкапы `.onecdev/support/backups`, атомарная запись, откат),
`SupportPlatformService` (Конфигуратор: `.cf`/`.cfu`, временные базы, журналы),
`SupportUpdateWorkflow`/`SupportMergePlanner`/`SupportMergeApplier`/`SupportTextMerge` (трёхсторонний
план, конфликты и слияние), `ConfigurationIdentity` (uuid/версия/имя). UI-команды —
`ui/commands/support/SupportCommands.ts` (+ `SupportConflictPrompt` с чистой логикой выбора и
`SupportCommandRunner`), CLI — `cli/commands/support*.ts`, MCP-команды поддержки намеренно не
регистрируются и не входят в allowlist `onecdev_execute_command`. Полное описание, проверенные факты
платформы и ограничения — [support-update-delivery.md](./support-update-delivery.md).

Фикстуры: `example/{2.20,2.21}/src/cf/Ext/ParentConfigurations.bin` (флаг `changesForbidden=0`, 228
записей) и `example/support/changes-forbidden/ParentConfigurations.bin` (флаг `changesForbidden=1`) —
обе собираются `example/tools/build-supported-cf.mjs` по файлам правил `support-rules.json`/
`support-rules-forbidden.json` (инструкция по пересборке — в шапке скрипта, см. также
`docs/agentic-pipeline.md`).

**Известные ограничения:**
- Причина теперь различается на уровне текста (см. `hasChangesForbidden`/`-supportChangesForbidden`
  выше): при `changesForbidden=1` подсказка индикатора и сообщения об отказе (добавление в UI и MCP,
  MCP-мутации, панель свойств, UI-удаление объекта и формы) называют её отдельно — «изменения
  конфигурации запрещены в настройках поддержки», а не общее «на поддержке, запрещено».
  Индивидуальный код объекта из `.bin` (0/1/2) при этом по-прежнему не проверяется вовсе (ранний
  возврат до поиска XML/uuid) — отдельного индикатора «этот конкретный объект снят с поддержки
  (режим `Removed`, код `2`), но конфигурация целиком запрещена к правке» нет: все объекты под таким
  корнем получают один и тот же замок с причиной «конфигурация», а собственный индикатор `Removed`
  под флагом не показывается ни одному из них.
- Проверку флага делает только полный/частичный импорт `import-configuration`. Другие пути загрузки
  XML в базу (`cli/commands/importGitChanges.ts`, агент Конфигуратора `infra/agent/AgentOperationService.ts`)
  её не делают и полагаются на проверку правил поддержки платформой.

### Свойства (`onecdevProperties`)

`PropertiesViewProvider` (`src/ui/views/properties/`) передаёт состояние в Vue-приложение
`src-ui/apps/properties/`. При первом открытии проекта VS Code ≥ 1.106 показывает его во вторичной боковой
панели. Для VS Code 1.85–1.105 и Cursor в контейнере навигатора зарегистрировано представление
`onecdevPropertiesInNavigator` с тем же провайдером. До установки контекста
`onecdev.propertiesPlacement` доступен контейнер вторичной панели, чтобы VS Code мог восстановить его
при запуске окна. Значение `navigator` переключает представление в навигатор. Контейнер свойств перечислен
в `secondarySidebar` перед `activitybar`: новый VS Code регистрирует его справа, а старый находит резервную
декларацию и не сообщает об отсутствующем контейнере.
VS Code сохраняет расположение, заданное пользователем.

Навигатор передаёт выбранный узел в `PropertiesViewSession`. Сессия вызывает
`PropertiesViewController.getViewState` после `ready` и только при видимой панели. При смене выделения или
скрытии панели запоздавшие состояния отбрасываются. Сообщения редактирования содержат версию показанного
выделения. При смене узла отменяются ожидающие правки и результаты открытых окон выбора.
Пункт «Свойства» в меню узла и команда `onecdev.openPropertiesView` открывают и фокусируют панель.

В состоянии панели расширение передаёт группы свойств, плоский список по русскому алфавиту и пояснения
к строкам. Пояснения используют наличие тега в исходном XML и результат разрешения заимствованных свойств.
Vue фильтрует строки по подписи и техническому имени и сохраняет режим «А-Я» в состоянии webview
на время сессии расширения.
Идентификатор выделения сбрасывает поиск при выборе другого узла. Версия команд меняется также при
переименовании и переподключении панели.

### Структура модуля

Стандартная «Структура» (Outline) в проводнике VS Code показывает символы активного модуля
`.bsl` или `.os`. Пока bsl-analyzer недоступен, VS Code получает символы от
`lsp/BslDocumentSymbolProvider`. `LspManager` переключает регистрацию резервного провайдера
при смене состояния языкового клиента. Подробнее в разделе
[«Структура модуля»](bsl-language-support.md#структура-модуля).

## Граф зависимостей

```
extension.ts
  └── Container
      ├── infra/*
      ├── ui/tree/*
      ├── ui/commands/*
      ├── ui/readonly/BslReadonlyGuard
      └── lsp/LspManager
            ├── analyzer/BslAnalyzerService
            ├── analyzer/BslAnalyzerStatusBar
            └── LanguageClient
                  └── bsl-analyzer lsp
```

## Точка входа

`activate()` получает `vscode.workspace.workspaceFolders` и вызывает `Container.bootstrap(context, folders)`; без папок
расширение регистрирует только BSL-шаблоны и не создаёт `Container`. `Container` — единый composition root и владелец
оконных ресурсов: команд, webview, `ConfigurationOperationGuard`, канала вывода, статус-баров, декораций git, LSP и
BSL Analyzer MCP. Папки-проекты живут отдельными контекстами в `WorkspaceProjects`.

`Container.bootstrap()`:

1. Создаёт инфраструктурные сервисы окна.
2. Закрепляет проект встроенного MCP в `workspaceState` (первая `file:`-папка при первом запуске; см.
   [mcp-server-lifecycle.md](./mcp-server-lifecycle.md#несколько-папок-проектов-и-закрепление-mcp)).
3. Создаёт `ProjectContextRuntime` для каждой `file:`-папки через `WorkspaceProjects` и подписывается на
   `onDidChangeWorkspaceFolders`.
4. Регистрирует один раз на окно webview-панели, декорации, редакторы diff и оконные подписки; проектные наблюдатели,
   дерево, привязки, секреты, `.onecdev`, `BslReadonlyGuard`/`EditorReadonlyController` и фоновые задачи живут в
   контексте папки.
5. Дожидается подготовки кэшей выбранного проекта и закреплённого проекта MCP, публикует найденные конфигурации.
6. Регистрирует команды через `ProjectCommandRegistry`, включает фоновую сверку захватов и запускает MCP-сервер.
7. Запускает оконный `LspManager`; конфигурацию для анализа он готовит по папке, которую обслуживал при старте окна.

`ProjectContextRuntime` получает собственные `RepositoryService` с `RepositoryLockStatusService`, `RepositoryBindingStore`
(`env.json` / `autumn-properties.json` папки), `ProjectSecretStorage`, каталог `.onecdev`, `MetadataTreeProvider`,
наблюдатели, `SupportInfoService`, readonly-контроллер, сервисы окружения/standalone/агента и `DebugSessionController`.
Удаление папки сразу исключает её из маршрутизации и выбора, а закрытие контекста идёт асинхронно; повторное добавление
того же физического пути ждёт завершения прежнего экземпляра. Вложенные папки принадлежат самому глубокому открытому
корню (`WorkspaceProjects.ownerOf`), `ConfigLocator` не отдаёт родителю конфигурации вложенного проекта, а
`ProjectPathGuard` перепроверяет владельца целевых путей по актуальной топологии перед записью и заменой каталогов.

Выбранный в навигаторе проект хранится в `workspaceState` (`onecdev.workspaceProjects.selected` — `pathKey` папки) и
влияет на дерево, свойства, изменения и оконные панели, но не на закрепление MCP. В однопапочном окне выбор, привязки,
`.onecdev` и ключи `SecretStorage` сохраняют прежнее поведение.

`deactivate()` закрывает `WorkspaceProjects` (все контексты и их фоновые задачи), останавливает MCP через поколение
координатора и активный LSP-клиент через `client.stop()`.

## Ключевые архитектурные решения

| Решение | Обоснование |
|---|---|
| `ProjectContext` на папку + `WorkspaceProjects` как реестр оконных проектов | У каждой папки свои привязка, секреты, дерево, наблюдатели, `.onecdev` и фоновые задачи; общие регистрации и ресурсы остаются оконными (см. «Точка входа») |
| `ProjectCommandRegistry` фиксирует проект до обработчика | Команда от узла/документа идёт в проект-владелец, палитра при нескольких кандидатах спрашивает папку, устаревшая цель отсекается до побочных эффектов |
| `META_TYPES` как единый реестр типов | Добавление типа метаданных не требует параллельных словарей |
| `MetaPathResolver` как единый resolver путей | Все XML и BSL-модули резолвятся через один инфраструктурный контракт |
| `bsl-analyzer` как единственный LSP | Нет дублирования возможностей и расхождения диагностики между режимами |
| Прямое открытие BSL через `file://` | Внешний LSP работает с реальными файлами, без виртуальной схемы |
| `BslReadonlyGuard` для BSL | Запрет редактирования не зависит от способа открытия файла |
| Подготовка дерева пакетами | Extension Host обрабатывает события между пакетами, навигатор получает готовое дерево целиком |
| God-класс → тонкий фасад + подмодули в подпапке слоя | Убирает файлы 1000+ строк без риска регресса: рефактор косметический, публичный API и поведение неизменны (см. выше) |
| MCP-сервер: одна попытка bind, без авто-инкремента порта; конфликт разрешается зондом `/identity` | Авто-инкремент молча подключал агента не к тому проекту; явное `reuse`/`conflict-foreign`/`conflict-unknown` не даёт агенту работать с чужой конфигурацией (см. [mcp-server-lifecycle.md](./mcp-server-lifecycle.md)) |
| `stop()` MCP-сервера форсирует `closeAllConnections()` до `close()` | Долгоживущие SSE-соединения не давали `httpServer.close()` освободить порт естественным путём (см. [mcp-server-lifecycle.md](./mcp-server-lifecycle.md)) |
| Модель трёх деревьев git (HEAD/индекс/рабочее дерево) в представлении изменений | Единственный способ получить непустой diff для staged-файла — сравнивать HEAD↔индекс, а не индекс↔рабочее дерево (см. [git-metadata-changes.md](./git-metadata-changes.md)) |
| Предки объекта в блоке «История» синтезируются из `META_TYPES`, а не берутся из живого дерева навигатора | Живое дерево отражает только текущую рабочую копию и врало бы для исторического состояния коммита (см. [git-history-graph.md](./git-history-graph.md)) |
| Данные из базы (не из XML-выгрузки) передаются CLI → UI через `-ResultFile`, гейт разбора — `exitCode`, а не текст лога | Построчный перекодировщик вывода процесса (`LineBufferedDecoder`) не гарантирует целостность произвольных данных внутри marker-блока; `/Out`-файл — уже устоявшийся канал `*Configuration`-команд (см. «Паттерн: чтение данных из базы через пакетный Конфигуратор» выше) |
| `ConfigurationCleanWindow`: окно тишины по корню конфигурации после импорта/обновления БД, отложенный фоновый пересчёт по его истечении | События watcher по файлам, записанным импортом, приходят уже после операции; даже облегчённый (по stat-индексу) `ConfigurationChangeDetector.detect` нельзя гонять на каждое из тысяч запоздавших событий, а без индекса полный пересчёт стоит ~7 с на 59 503 файлах (см. «Два механизма подавления собственных файловых событий» выше) |
| `FileStatIndex` рядом со снапшотом хешей: переиспользование хеша по size+mtime+ctime вместо чтения содержимого файла; `baselineHash`/tombstone для неподдерживаемых путей | Повторная активация без правок выгрузки не должна перечитывать и хешировать все поддерживаемые файлы заново — `ctime` в критерии закрывает подмену `mtime` через `utimes`, racy-окно 2 с закрывает гранулярность отметок времени; неподдерживаемые файлы вне `HashCache` хранят в индексе базовую линию хранилища для полного обновления (см. «Stat-индекс рабочего дерева» выше) |
| Полное обновление из хранилища через трёхсторонний план L/R/B вместо полной замены каталога | Локальные правки защищены одним диалогом конфликтов/бэкапами, файлы без правок обновляются молча, совпадающие не перезаписываются; MCP получает структурированные конфликты и pending-сессии со свежестью, без UI-диалогов (см. [repository-file-sync.md](./repository-file-sync.md#полное-обновление-из-хранилища)) |
| Файлы проекта — форк хранилища: выгрузка во временный каталог + трёхстороннее слияние (хранилище/локальный/хеш-кэш) вместо частичного импорта поверх проекта | Частичный импорт поверх проекта молча затирал локальные правки и не восстанавливал файлы при отмене захвата; слияние заменяет неизменённое молча, а при конфликте даёт один диалог с бэкапом (см. [repository-file-sync.md](./repository-file-sync.md)) |
| Единица хранилища (подчинённые с собственным XML — формы, макеты, перерасчёты, таблицы/кубы, вложенные подсистемы) как отдельный объект выгрузки, захвата и снимка | Платформа не включает их в частичную выгрузку владельца и захватывает отдельно; без этого формы не обновлялись из хранилища, а перерасчёты/таблицы удалялись как «сироты» (§10.12 плана) |
| `ConfigurationOperationGuard`: единый guard вместо модульного флага под каждым путём импорта/обновления/применения конфигурации к базе, аренда по токену, событие только на переходах | Прежний флаг `isUpdatingConfigurations` жил только в `ExtensionCommands` и не видел синхронизацию с хранилищем — параллельный post-sync и ручной импорт могли одновременно писать в одну базу (см. «Сериализация операций Конфигуратора с базой» выше) |
| `ConfigurationCleanWindow`: окно тишины по корню конфигурации после импорта/обновления БД, отложенный фоновый пересчёт по его истечении | События watcher по файлам, записанным импортом, приходят уже после операции; полный `ConfigurationChangeDetector.detect` слишком дорог (~7 с на 59 503 файлах), чтобы гонять его на каждое из тысяч запоздавших событий (см. «Два механизма подавления собственных файловых событий» выше) |
| `-AllExtensions` у `/DumpCfg`/`/LoadCfg` не поддерживается ни в одном инструменте/команде | Платформа принимает флаг молча (exit 0) и выгружает ОСНОВНУЮ конфигурацию вместо расширений — она вообще не диагностирует неизвестные ключи, поэтому `exitCode` не может служить проверкой корректности вектора аргументов (см. «Паттерн: бинарный обмен CF/CFE» выше) |
| `/LoadCfg` не помечает конфигурацию проекта «изменённой» и не запускает `/UpdateDBCfg` | `/LoadCfg` меняет только основную конфигурацию, не базу; пометка «изменена» дала бы «обновить изменённые конфигурации» залить старые файлы проекта обратно в базу поверх только что загруженного CF (см. «Паттерн: бинарный обмен CF/CFE» выше) |
| Запись файла выгрузки — только через `infra/fs/AtomicFileWriter` (temp+rename), временный путь не `.xml`, `fsync` нет | Обрыв прямой записи оставляет обрезанный XML, а он делает нечитаемой всю конфигурацию; `.xml`-временный файл будил бы watcher; защита — от обрыва процесса, не от потери питания (см. «Атомарная запись файлов выгрузки» выше) |
| Допустимость дочернего тега (`META_TYPES.childTags`) и порядок сериализации (`CHILD_OBJECTS_ORDER`) — две разные оси, валидатор читает только первую | Проверка по оси порядка дала 16 945 ложных предупреждений на 3 660 эталонных файлах (стандартные реквизиты лежат не в `<ChildObjects>`); решение откачено (см. [xml-format-rulesets.md](./xml-format-rulesets.md#две-оси-допустимость-дочернего-тега-и-порядок-сериализации)) |

### Отладка BSL (#252, #337)

Контекст обычного запуска 1С читает `infra/environment/DbLaunchContext.ts`; получение пароля обычной
командой сохранено в отдельном пути. `infra/debug` проверяет CF/CFE и версию платформы, выбирает и устанавливает
адаптер из официального `releases/latest` GitHub API по платформенному RID (`win-x64`/`linux-x64`/`osx-*`) с
проверкой SHA-256 из `digest` релиза, безопасной распаковкой, атомарной публикацией и межпроцессной блокировкой;
`ui/debug/DebugAdapterService` — единый для VS Code и MCP механизм локального пути (`onecdev.debug.adapterPath`),
управляемого кэша с автоустановкой, обновлением только после завершения активных сеансов (`onecdev.debug.autoUpdate`,
`onecdev.debug.updateAdapter`) и офлайн-импортом архива. `infra/debug` также проверяет подключение `/F`/`/S` и
доступность HTTP-сервера отладки (`DebugServerProbe`), удерживает аренду конкретной файловой или серверной базы
по канонической цели и ведёт состояние отладки. `AdapterProcessTree` на Windows проверяет
и завершает только процесс адаптера по PID (без дерева `1cv8c`/`dbgs`), на POSIX сохраняет групповую семантику.
`Container` создаёт единый `ui/debug/DebugSessionController`, который регистрирует профиль VS Code,
обеспечивает DAP-обмен с выделенным процессом и завершает его при деактивации расширения.
Ручные интерактивные сеансы хранят пассивное состояние (`DebugSessionState.capture`/`restore`) и прокси
пользовательских точек (`DebugBreakpoints`); передачу ручного сеанса агенту ведут `DebugHandoffRegistry`
(заявки/выдачи/лимиты) и `DebugHandoffCoordinator` (команды пользователя `onecdev.debug.handoffToAgent`,
`revokeHandoff`), а не аргументы MCP-инструментов.
`ui/mcp/McpDebugService` пользуется тем же контроллером, получает владельца от конкретного MCP-транспорта,
резолвит канонические имена через `McpDebugSources` и поддерживает приватные точки в `DebugBreakpoints`.
`capabilities` запрашивает заявку на передачу (`handoffRequest`), `continue` поддерживает `scope: "thread"`
(DAP `singleThread`), а attach явно отвергается (`attach: false`, `UNSUPPORTED`). Переданный сеанс виден только
владельцу (`origin: "handoff"`), не останавливает ручной клиент 1С при `stop`/отзыве/закрытии MCP.
Доступ MCP-агента к значениям переменных задаётся machine-настройкой `onecdev.mcp.debugVariablesAccess`
(по умолчанию `false`) и доверенной папкой, фиксируется при создании сеанса или в момент передачи
(`DebugAccess`: `granted`/`denied`) и не расширяется переключением настройки; при отказе
`onecdev_debug_variables` возвращает `ACCESS_DENIED`. Неинтерактивный сеанс не показывает уведомлений
(изменение исходника → `SOURCE_CHANGED`), а закрытие MCP-транспорта пишет диагностику в журнал. В запросе DAP
шага проверяется актуальность остановки непосредственно перед отправкой сообщения адаптеру. Подробнее —
[bsl-debugging.md](./bsl-debugging.md).

## Подробная документация

- [Навигатор метаданных](./metadata-navigator.md) — дерево, команды, path resolver.
- [Языковая поддержка BSL](./bsl-language-support.md) — запуск `bsl-analyzer` и настройки.
- [Парсинг XML конфигурации](./metadata-parser.md) — алгоритмы разбора Configuration.xml и объектных XML.
- [Изменения метаданных](./git-metadata-changes.md) — семантический git по объектам 1С, представление `onecdevChanges`.
- [История изменений](./git-history-graph.md) — граф git-коммитов по объектам 1С, сворачиваемый блок панели `onecdevChanges`.
- [Синхронизация с хранилищем](./repository-file-sync.md) — файлы проекта при захвате/получении/отмене захвата/помещении, единицы хранилища, слияние, снимки, readonly.
- [Клиент протокола crs](./repository-crs.md) — сервер хранилища по tcp/http без платформы: модули, решения, адаптации, непроверенное; исследования — `docs/research/crs/`.
- [Жизненный цикл MCP-сервера](./mcp-server-lifecycle.md) — старт/остановка, освобождение порта, обнаружение и разрешение конфликта порта; канон путей MCP-инструментов — отдельно, в [mcp-paths.md](./mcp-paths.md).
