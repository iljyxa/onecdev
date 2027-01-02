# Раскладка каталогов `src/`

Подробная карта исходников. Краткая версия и правила слоёв — в [`CLAUDE.md`](../CLAUDE.md#архитектура);
рецепты «какие файлы трогать» — [change-recipes.md](./change-recipes.md).

```
src/
├── extension.ts                      # тонкий activate/deactivate → делегирует Container
├── Container.ts                      # composition root: собирает сервисы, регистрирует команды/watcher/view
│
├── domain/                           # Чистый домен — НЕ импортирует vscode, fs, path
│   ├── MetaTypes.ts                  # Единый реестр META_TYPES: Record<MetaKind, MetaTypeDef>
│   ├── ChildTag.ts                   # Теги дочерних элементов + CHILD_TAG_CONFIG
│   ├── ModuleSlot.ts                 # Слоты модулей: 'Object'|'Manager'|'Form'|'Command'|…
│   ├── Configuration.ts              # ConfigInfo, ConfigEntry, ChildObjectsMap
│   ├── OperationProgress.ts          # этапы, цели и счётчики длительных операций
│   ├── ConfigurationProgress.ts      # этапы импорта и загрузки в базу
│   ├── MetaObject.ts                 # MetaObject, MetaChild (результат парсинга XML объекта)
│   ├── StandardAttribute.ts          # стандартные реквизиты по видам
│   ├── Ownership.ts                  # «свой/заимствованный» по namePrefix для CFE
│   └── mxl/                          # Модель MXL и операции визуального редактора (MxlModel,
│                                     # MxlEditorProtocol, MxlEditOperations, MxlModelQueries)
│
├── infra/                            # ФС, XML, окружение, git, хранилище, CFE, роли; vscode не импортировать
│   ├── xml/                          # ридеры/эдиторы XML
│   │   ├── ConfigXmlReader.ts        # парсер Configuration.xml
│   │   ├── ObjectXmlReader.ts        # парсер XML объекта + updateType/updateProperty
│   │   ├── PropertySchema.ts         # декларативные схемы свойств по MetaKind
│   │   ├── TypedFieldPropertyRules.ts# свойства типизированных полей по типу
│   │   ├── XmlUtils.ts               # extract*, экранирование, writeTextFilePreservingBomAndEol
│   │   ├── ConfigurationXmlEditor.ts # редактирование Configuration.xml
│   │   ├── MetadataXmlCreator.ts     # создание новых XML-объектов метаданных
│   │   ├── MetadataXmlRemover.ts     # удаление XML-объектов метаданных
│   │   ├── childObjects/             # канон порядка <ChildObjects> (см. docs/xml-format-rulesets.md)
│   │   │   ├── ChildObjectsOrder.ts  # ДАННЫЕ: CHILD_OBJECTS_ORDER (по MetaKind), childTagRank, hasOrderRule
│   │   │   └── ChildObjectsEditor.ts # МЕХАНИКА: resolveInsertOffset — не знает ни одного вида метаданных
│   │   ├── properties/               # канон порядка <Properties> КОРНЕВОГО объекта (docs/xml-format-rulesets.md)
│   │   │   ├── StandardAttributesBlock.ts # чтение умолчаний и запись свойства стандартного реквизита (#145)
│   │   │   ├── PropertyValueBlock.ts # построитель значения свойства (вынесен из ObjectXmlReader)
│   │   │   ├── InputByStringFields.ts # поля ввода по строке (вынесены из PropertiesViewController)
│   │   │   ├── PropertyOrder.ts      # ДАННЫЕ: ROOT_PROPERTY_ORDER (по MetaKind), rootPropertyRank, hasRootPropertyOrderRule
│   │   │   └── PropertyInsert.ts     # МЕХАНИКА: insertPropertyBlockInOrder — не знает ни одного вида метаданных
│   │   ├── mxl/                      # MxlXmlParser/MxlXmlRenderer (патч-сохранение Template.xml),
│   │   │                             # MxlCellPropertySchema — свойства ячейки для общей панели свойств
│   │   ├── crs/                      # XML протокола crserver (docs/repository-crs.md):
│   │   │   ├── CrsXmlReader.ts       # узкий ридер (пространства имён, 5 сущностей)
│   │   │   ├── CrsEnvelope.ts        # конверт crs:call, разбор ответа, VRS-исключения, maskCrsSecrets
│   │   │   └── CrsResponseReaders.ts # строгие читатели ответа, decodeReturn
│   │   └── format/                   # ruleset формата сериализации (см. docs/xml-format-rulesets.md)
│   │       ├── FormatRuleset.ts      # интерфейс правил генерации одного поколения формата
│   │       ├── baselineRuleset.ts    # правила текущего формата (2.21)
│   │       └── formatRegistry.ts     # реестр «версия → ruleset» + version-guard
│   ├── fs/
│   │   ├── ConfigLocator.ts          # рекурсивный поиск Configuration.xml (excludedRoots — вложенные папки)
│   │   ├── PathKey.ts                # pathKey/physicalPath/isPathInsideRoot — границы путей и владельцы
│   │   ├── MetaPathResolver.ts       # единый resolver: XML + все модули по ModuleSlot
│   │   ├── ConfigurationCleanWindow.ts # окно тишины по корню конфигурации после
│   │   │                              # импорта/обновления БД (Container.markConfigurationsClean,
│   │   │                              # см. docs/architecture.md)
│   │   ├── SubordinateObjectLayout.ts # единственный источник подкаталогов подчинённых со своим XML
│   │   │                              # (Forms/Templates/Recalculations/Tables/Cubes/DimensionTables/
│   │   │                              # Subsystems) — используют RepositoryObjectNames и SupportInfoService
│   │   ├── AtomicFileWriter.ts       # writeFileAtomic/resolveAtomicTempPath: ЕДИНСТВЕННАЯ
│   │   │                              # реализация temp+rename; через неё идёт любая запись файла
│   │   │                              # выгрузки и служебных кэшей (docs/architecture.md, «Атомарная запись»)
│   │   └── ProjectLayout.ts          # resolveConfigDir: src/cf, src/cfe/<имя> — общее для расширения
│   │                                  # и CLI (cli/core/projectLayout.ts — тонкий re-export)
│   ├── cfe/                          # расширения: CfeBorrowService, CfeDiffService, CfePatchMethodService
│   ├── support/                      # SupportInfoReader/Service (ParentConfigurations.bin), Logger,
│   │                                  # PerfLog — формат строк замера `[perf]` (docs/architecture.md)
│   ├── cache/                        # MetadataCache, HashCache, FileStatIndex (ускоритель детектора,
│   │                                  # baselineHash/tombstone неподдерживаемых путей для полного обновления),
│   │                                  # ConfigurationReloadQueue, PrepareCaches, BackgroundTask,
│   │                                  # cacheWorker.ts → dist/cacheWorker.js, см. docs/architecture.md
│   ├── repository/                   # хранилище 1С: RepositoryService (фасад), RepositoryLockState
│   │                                  # (state.json), RepositoryLockSnapshotStore (снимки), единицы
│   │                                  # хранилища и области (RepositoryObjectNames/Scope), раунды
│   │                                  # выгрузки (RepositoryDumpPlan/Rounds), трёхстороннее слияние
│   │                                  # (RepositoryMergePlanner/Applier), полное обновление
│   │                                  # (RepositoryFullUpdatePlan/Metrics/Pending), очистка временных
│   │                                  # артефактов (RepositoryTempCleanup); привязка к хранилищу —
│   │                                  # RepositoryBindingStore + реестр ключей VrunnerStorageKeys
│   │                                  # (env.json/autumn-properties.json, fs/JsonTextFile); статусы захватов с сервера (issue #6,
│   │                                  # см. docs/repository-file-sync.md#статусы-захватов-с-сервера) —
│   │                                  # RepositoryLockStatusService/Source, два источника:
│   │                                  # onecd/ (OneCdFile/OneCdTable — read-only формат 1cv8ddb.1CD) и
│   │                                  # crs/ (протокол crserver: Crs{Tcp,Http}{Framing,Transport},
│   │                                  # CrsAddress/CrsConnect/CrsClient, CrsErrors/CrsException,
│   │                                  # методы CrsDepot/CrsStatistic/CrsUsers/CrsHistory; XML —
│   │                                  # infra/xml/crs/) — см. docs/repository-crs.md и
│   │                                  # docs/repository-file-sync.md; OneCBracketText — общий
│   │                                  # скобочный разборщик crs и 1CD; crs/CrsVersionRetry —
│   │                                  # общий повтор по версии сервера (статусы захвата и история)
│   │   └── history/                  # история хранилища по crs (issue #117, без vscode):
│   │                                  # RepositoryHistoryModel (чистая модель), Loader (страницы,
│   │                                  # курсор beforeVersion), Session (привязка цели → адрес и
│   │                                  # auth), Service (состояние, поколения, query() для MCP),
│   │                                  # View (DTO панели), Target (узел → область и uuid единицы)
│   ├── git/                          # статус Git для узлов метаданных (GitMetadataStatusService,
│   │                                  # декорации) + представление «Изменения метаданных»
│   │                                  # (GitPorcelainReader, MetadataChangeResolver,
│   │                                  # MetadataChangeAggregator, GitBlobReader, GitStatusReader,
│   │                                  # GitWriteService — см. docs/git-metadata-changes.md) +
│   │                                  # чистое ядро графа истории (GitLogReader, GitLogParser,
│   │                                  # GitGraphLayout, GitCommitChangesReader — см.
│   │                                  # docs/git-history-graph.md; граф — сворачиваемый блок панели
│   │                                  # «Изменения метаданных», отдельного webview/вкладки нет)
│   ├── environment/                  # bsl-analyzer.toml (BslAnalyzerToml — чистая правка
│   │                                  # [source].exclude, BslAnalyzerVersion — версия сервера,
│   │                                  # BslAnalyzerConfigService), окружение проекта, реестр баз
│   ├── cfFile/                       # CfFileArgs (вектор аргументов /DumpCfg,/LoadCfg),
│   │                                  # CfFileValidation (guard'ы: суффикс, staging-путь,
│   │                                  # запрет -AllExtensions, DUMP_STAGING_SUFFIX — маркер
│   │                                  # принадлежности staging-файла), CfeBatch* (пакетная
│   │                                  # выгрузка/загрузка всех расширений: Naming/Manifest/
│   │                                  # Plan/Report) — см. docs/architecture.md
│   ├── process/                      # поиск платформы, spawn, декодер OEM/Win1251,
│   │                                  # SensitiveArgs (маскирование паролей в логах), CliProgress,
│   │                                  # ConfigurationOperationGuard — единая блокировка
│   │                                  # полного импорта/обновления/применения конфигурации
│   │                                  # к базе в пределах одного окна (см. docs/architecture.md)
│   ├── debug/                        # AdapterManifest/Release/Transport/State/Installer/Archive/InstallLock,
│   │                                  # DebugSources, AdapterConfiguration, DebugServerProbe,
│   │                                  # DebugSessionRegistry/TargetLease/State
│   ├── mcp/                          # McpServerIdentity/McpStartDecision/McpPortProbe/
│   │                                  # McpConflictPrompt/McpHost/McpProjectPin — чистая логика
│   │                                  # жизненного цикла встроенного MCP-сервера (bind/reuse/conflict,
│   │                                  # закрытие порта, закрепление проекта), без vscode;
│   │                                  # см. docs/mcp-server-lifecycle.md
│   ├── agent/                        # DesignerAgentProcess/Session, AgentPortRegistry/Probe — агент
│   │                                  # Конфигуратора и оконный резерв SSH-портов по папкам
│   └── skills/                       # AiSkillsInstaller — установка ИИ-навыков
│
├── ui/                               # Всё, что знает про vscode API
│   ├── debug/                        # DebugAdapterService, DebugConfigurationProvider/SessionController/AdapterProcess,
│   │                                  # DebugProtocolClient/DebugBreakpoints
│   ├── tree/                         # MetadataTreeProvider (тонкий), TreeNode, nodeBuilders/, decorations/,
│   │                                  # formNodePaths.ts — ЕДИНЫЙ адаптер «узел формы → файлы формы» для
│   │                                  # ui/mcp и ui/commands (xmlPath узла формы объекта — это XML
│   │                                  # ВЛАДЕЛЬЦА, а не форма; docs/metadata-navigator.md)
│   ├── views/                        # webview-провайдеры
│   │   ├── universal/                # UniversalPanelViewProvider — ОСНОВНОЙ UI навигатора
│   │   ├── mxl/                      # MxlEditorViewProvider, разбор сообщений webview, DTO свойств ячейки
│   │   ├── properties/               # PropertyBuilder по PropertySchema
│   │   ├── changes/                  # changesDtoBuilder (листья, чистый) + changesTreeAssembler
│   │   │                              # (сборка навигаторной иерархии секции, чистый) +
│   │   │                              # changesHistorySection (чистый helper состояния блока
│   │   │                              # «История» поверх views/history/*, см. ниже) +
│   │   │                              # MetadataChangesViewProvider (ЕДИНСТВЕННЫЙ webview-провайдер
│   │   │                              # onecdevChanges — панель с ДВУМЯ сворачиваемыми блоками
│   │   │                              # «Изменения»/«История»; дерево «Изменения» повторяет иерархию
│   │   │                              # навигатора через treeProvider; см. docs/git-metadata-changes.md
│   │   │                              # и docs/git-history-graph.md)
│   │   ├── history/                  # ТОЛЬКО чистые модули (без vscode): historyGraphDtoBuilder/
│   │   │                              # historyGraphController — read-only переиспользование движка
│   │   │                              # changes/; см. docs/git-history-graph.md
│   │   ├── repositoryHistory/        # панель «История хранилища»: RepositoryHistoryViewProvider
│   │   │                              # (singleton в области редактора) + разбор сообщений webview;
│   │   │                              # данные — infra/repository/history/
│   │   └── subsystem|search|repository|environment|standalone|…
│   ├── commands/                     # CommandRegistry.registerCommands, operationProgress,
│   │                                  # cancellableProgress, ProjectCommandRegistry (проект до обработчика),
│   │                                  # и подпапки по доменам
│   ├── workspace/                    # ProjectContext/ProjectContextRuntime — жизненный цикл папки-проекта,
│   │                                  # WorkspaceProjects (реестр и владелец ресурса), ProjectPathGuard,
│   │                                  # ProjectFileWatchers, ProjectChangeState
│   ├── git/                          # OnecGitContentProvider — схема onec-git для diff HEAD/индекс
│   ├── mcp/                          # McpDebugService/DebugSources, регистрация McpDebugTools;
│   │                                  # V8McpServer (тонкий HTTP-фасад: транспорт MCP, служебные
│   │                                  # эндпоинты /identity+/shutdown — не MCP-инструменты,
│   │                                  # см. docs/mcp-server-lifecycle.md), McpWindowCoordinator
│   │                                  # (поколения привязки и очередь start/stop), McpNodeRegistry,
│   │                                  # McpPropertyService; registration/McpRepositoryTools —
│   │                                  # onecdev_repository_history (read-only)
│   └── readonly/                     # BslReadonlyGuard, EditorReadonlyController (readonly открытых
│                                      # вкладок по захвату), sessionReadonly.ts + readonlyTabSelection.ts
│                                      # (readonly-команда VS Code действует только на правую сторону
│                                      # активного редактора — выбор маршрута для левой file:-стороны
│                                      # diff), readonlyTransitionPlan.ts (чистый план, без vscode)
│
├── lsp/                              # LspManager + analyzer/ (внешний bsl-analyzer; встроенного сервера нет)
├── cli/                             # Node entry onec-tools.ts + commands/ + core/ (адаптеры)
└── test/                            # runTests.ts + suite/; runnerTempDir.ts — временный каталог прогона
```

Вне `src/` — `scripts/patch-coverage.mjs` (тонкий оркестратор гейта `coverage:changed`: git, спавны,
ФС, печать) и `scripts/patch-coverage/` (чистые модули без I/O, покрытые тестами наравне с `src/**`:
`branchFacts.mjs` — детектор ветвлений по TS AST, `diffBase.mjs` — выбор базы диффа, `verdict.mjs` —
разбор `lcov` и вердикт, `shards.mjs` — планирование и сверка порций прогона). Подробности —
[coverage-gate.md](./coverage-gate.md).

Оба раннера (`runTests.ts`, `e2e/runE2ETests.ts`) запускают VS Code с `TMPDIR`/`TMP`/`TEMP`, указывающими на
собственный каталог прогона `v8t-run-*`, и удаляют его после прогона, в том числе упавшего (issue #82).
Поэтому всё, что тесты и код расширения создают в `os.tmpdir()`, не копится между прогонами. Это страховка,
а не замена уборки: тест по-прежнему удаляет свои каталоги в `teardown`.

`cli/` — отдельный потребитель `domain/` и `infra/`. Если код нужен и расширению, и CLI — он живёт в `infra/<подпапка>/`, а `cli/core/*` даёт тонкий re-export.

## Webview (`src-ui/`)

Vue-приложения (сборка `vite.webview.config.ts`, проверка типов `vue-tsc`/`tsconfig.ui.json`). `src-ui/apps/*` — отдельные панели (`universal`, `properties` (свойства выбранного узла), `mxl-editor` — визуальный редактор MXL, см. `docs/mxl-editor.md`, `environment`, `subsystem`, `repository-*` (в т.ч. `repository-history` — «История хранилища»; зеркало DTO — `shared/types/repositoryHistory.ts`, форматирование и тексты готовит расширение, во Vue логики нет), `standalone`, `ai`, `tree-search`, `changes` — панель «Изменения метаданных»: ДВА сворачиваемых блока — «Изменения» (SCM-шапка + дерево, повторяющее навигаторную иерархию, обрезанную по изменениям) и «История» (граф git-коммитов `CommitGraph.vue` с inline-раскрытием коммита: детали + дерево изменений через общий `UniversalTree`, read-only, ленивая загрузка при первом раскрытии, см. `docs/git-history-graph.md`); отдельного приложения `apps/history` больше нет — граф целиком часть `apps/changes`). `src-ui/shared/` — общий код: `protocol/` (контракт сообщений webview ↔ расширение), `state/`, `components/` (в т.ч. `components/tree/UniversalTree*.vue` — дерево, общее для навигатора и панели изменений, включая её блок истории), `api/`. При изменении взаимодействия панели и расширения правьте обе стороны протокола.
