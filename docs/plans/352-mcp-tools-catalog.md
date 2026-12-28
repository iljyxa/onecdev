# План: MCP: каталог из 136 инструментов и ~283 КБ tools/list перегружает контекст агента (#352)

## Утверждённые решения

- **Гибридная консолидация каталога:** 45 корневых `onecdev_add_*` заменяются одним
  `onecdev_add_metadata` с обязательным `kind` — enum русских названий типов, построенным из
  `ROOT_ADD_KINDS` + `META_TYPES` (без второго реестра). 11 дочерних add-tools остаются отдельными.
- **Сжатие описаний и guide-ресурс:** описания всех MCP-инструментов сокращаются до сути; общие
  правила выносятся в MCP-ресурс `onecdev://guide/mcp-tools` (+ короткий `instructions` сервера),
  который читается по запросу и не раздувает `tools/list`.
- **Бюджет:** 98 инструментов в `tools/list`; сериализованный JSON `tools/list` ≤ **80 000 байт**
  (фактический baseline Этапа 1 — 122 912 байт, снижение ~35%); сумма длин `description` ≤ **18 000
  символов**; длина одного `description` ≤ **300 символов**.
- **14 debug-инструментов** остаются в каталоге всегда (без lazy-профиля/скрытия).
- **Имя нового корневого инструмента** — `onecdev_add_metadata`.
- **Двойной post-mutation** в add-ветке (сервис + `afterMutation`) в #352 не исправляется и выносится
  отдельным issue; поведение и наблюдаемые вызовы сохраняются как есть.
- **Lazy-профили / `list_changed`** не вводятся: SDK 1.29 поддерживает динамическую регистрацию, но
  клиенты по-разному обрабатывают `notifications/tools/list_changed`, а скрытие add-tools по умолчанию
  ломает сценарии и добавляет обязательный шаг включения.

Обоснование гибрида: бывший общий `add_metadata_by_path` отвергался из-за угадывания
`childTag`/`canonical`; здесь тип задаётся явным enum-значением, агент видит все поддерживаемые корни в
схеме, а не ищет их в строке пути. Дочерние tools мало весят, часто вызываются в сценариях/скиллах и уже
имеют удобные точечные контракты (`templateType`, `path` к ТЧ/URL-шаблону) — их не ломаем.

Трек: по `docs/agentic-pipeline.md` изменение MCP-инструмента/каталога — минимум **FULL**; по объёму
(производственный код + 14+ тестовых файлов, golden-эталоны, no-UI матрица, генератор скиллов, доки,
реальный замер SDK) не помещается в одну сессию → вести как **LARGE** по этому плану, implementer по
этапам, затем QA-гейт, `reviewer`, `documenter`.

## Критерии приёмки

- **Актуальный baseline (после влитых #356 и #357, HEAD `d955f65`, замер Этапа 1 на реальном SDK):**
  142 инструмента = 72 прямых (`V8McpServer.registerTools`, включая `McpEnvironmentTools` — 3 шт. и
  `McpSourceFileTools` — 2 шт.), 56 add-tools (45 корневых + 11 дочерних) + 14 debug. Фактический замер
  `Client.listTools()` + `JSON.stringify`: **`jsonBytes = 122 912`**,
  **`totalDescriptionChars = 32 684`**, **`maxDescriptionChars = 1 224`**. Цифра issue ~283 КБ, видимо,
  учитывала pretty-вывод/HTTP-конверт; тест фиксирует стандартную компактную сериализацию SDK:
  `Buffer.byteLength(JSON.stringify(await client.listTools()), 'utf8')`. В `mcpToolsCatalog.test.ts` уже
  72 прямых эталона (при этом шапка файла всё ещё говорит «66» — исправить комментарий),
  `mcpNoUiAudit.test.ts` / `support/mcpNoUiScenarios.ts` — 72/56/14/142.
- **Итоговый бюджет каталога (жёсткий, проверяется тестом на реальном SDK):**
  - число инструментов в `tools/list` = **98** (72 прямых + 1 `onecdev_add_metadata` + 11 дочерних add
    + 14 debug), вместо 142;
  - `Buffer.byteLength(JSON.stringify(await client.listTools()), 'utf8')` ≤ **80 000 байт** (снижение
    ~35% от фактического baseline 122 912 байт; ожидаемый итог после удаления 44 корневых tools и
    сжатия описаний — ~60–75 КБ);
  - сумма длин `description` всех инструментов ≤ **18 000 символов** (baseline 32 684);
  - длина `description` любого инструмента ≤ **300 символов** (baseline max 1 224);
  - в каталоге нет 45 удалённых имён `onecdev_add_<root>` (кроме легитимных `onecdev_add_form`,
    `onecdev_add_help`, `onecdev_add_default_role` и 11 дочерних add-tools);
  - `onecdev_add_metadata` содержит в JSON Schema `inputSchema` enum со всеми 45 значениями
    `ROOT_ADD_KINDS` (значения уникальны, каждое соответствует `META_TYPES[kind].label`).
- **Запас бюджета для новых инструментов #356/#357:** `McpEnvironmentTools` (3 инструмента, небольшие
  схемы) и `McpSourceFileTools` (2 инструмента; описания сейчас > 300 символов и в Этапе 3 сжимаются)
  входят в общий лимит 80 КБ/18 000/300. Ожидаемый итог ~60–75 КБ даёт запас ~5–20 КБ от 80 КБ; если
  факт замера окажется близко к границе, сначала ужимаются описания/примеры, бюджет не повышается.
- **Поведение:** `onecdev_add_metadata({ kind, name, configuration?, templateType? })` вызывает тот же
  `MetadataMutationService.addMetadata`, что и прежние 45 tools; для каждого из 45 `ROOT_ADD_KINDS`
  есть параметризованный успешный тест (включая `CommonTemplate` с `templateType`), а также ошибки
  неизвестного `kind`/`configuration`, нескольких корней без `configuration`, невалидного имени и
  `success: false` без post-mutation.
- **Пост-мутационный путь:** сохраняется существующее поведение add-ветки (вызов
  `afterMutation` после `result.success`); двойной post-mutation не меняется.
- **Совместимость:** `AiMcpToolInfo` и сообщения webview `ИИ и MCP` не меняют форму; `EXTENSION_MCP_TOOLS`
  (сейчас 123 записи, после замены 45 корневых на одну — 79) и тексты `AiSkillsInstaller` актуализированы;
  старые корневые имена удалены с планом миграции в `docs/mcp-paths.md` (§6.3) и записью в описании
  изменений PR.
- **Ресурс/справка:** `client.listResources()` возвращает `onecdev://guide/mcp-tools`, `readResource`
  отдаёт непустой markdown с правилами канона/добавления; `tools/list` ресурс не увеличивает.
- **Качество:** все связанные и полные тесты зелёные, `npm run compile` и `npm run lint` без ошибок;
  `coverage:changed` = 100% patch coverage; ручная проверка выбора инструмента агентом (см. Этап 4)
  подтверждает, что типовые запросы «создай справочник/документ/регистр/макет/реквизит» ведут к
  `onecdev_add_metadata` с правильным `kind` и к нужному дочернему tool.

## Затрагиваемые слои/файлы (по рецепту из docs/recipes/*.md)

Рецепты: `docs/recipes/mcp-server.md` (неинтерактивный контракт MCP, тесты каталога/матрицы, а также
уже существующие пункты про source-file и environment tools — их не затирать) + `docs/recipes/ui-commands.md`
(потребитель пути формы — не затрагивается) + `docs/recipes/refactoring.md` (декомпозиция регистрации).
Вспомогательный сценарий — новый пункт рецепта в `docs/recipes/mcp-server.md` (см. «Документация»).

- `src/ui/mcp/McpAddToolsRegistration.ts`: одна фабрика `registerAddMetadataTool` для корней (enum из
  `ROOT_ADD_KINDS`/`META_TYPES`), удаление `registerAddRootTool`/`buildRootDescription`/`exampleName`/
  `toSnakeCase`; сохранение фабрики и 11 дескрипторов дочерних tools; сжатие `buildChildDescription`.
- `src/ui/mcp/V8McpServer.ts`: актуализация комментария в `registerTools()` (строки 259–261); в
  `createSession()` — `instructions` для `McpServer` и регистрация guide-ресурса (не в `registerTools`,
  чтобы не менять мок-контракт всех тестов, вызывающих `registerTools`). Учесть, что `registerTools()`
  уже создаёт `MetadataSourceFiles` и включает `sourceFiles` в `McpRegistrationDeps`, а также вызывает
  `registerEnvironmentTools` и `registerSourceFileTools` — этот порядок и состав сохраняются.
- `src/infra/mcp/McpToolGuide.ts` (новый, без `vscode`): константы `MCP_GUIDE_RESOURCE_URI`,
  `MCP_GUIDE_MIME_TYPE`, `MCP_GUIDE_TEXT`, `MCP_SERVER_INSTRUCTIONS` — общие правила кратко (канон путей,
  выбор `kind`/дочерних tools, обязательные `confirm`, неинтерактивность).
- `src/ui/mcp/registration/McpGuideResource.ts` (новый): `registerMcpGuideResource(server)` через
  `server.registerResource`.
- `src/ui/mcp/registration/Mcp*Tools.ts` (`McpNavigationTools`, `McpConfigInfoTools`, `McpTemplateTools`,
  `McpExternalObjectTools`, `McpFormTools`, `McpSubsystemTools`, `McpRoleTools`, `McpConfigLifecycleTools`,
  `McpPropertyTools`, `McpRepositoryTools`, `McpDebugTools`, **`McpEnvironmentTools` (#356)**,
  **`McpSourceFileTools` (#357)**): сокращение `description` без изменения `inputSchema`/поведения;
  сохранение обязательных ключевых слов, проверяемых тестами. `McpSourceFileTools`: описания сейчас
  длинные (> 500 символов) — сжать до ≤300 с сохранением ключевых правил (канон, `fileKind`/`relativePath`
  ровно одно, пагинация, BOM/EOL, `.bsl`/бинарь не читаются). `McpEnvironmentTools`: сжать 3 описания,
  сохранить в `set_environment` указание на `onecdev_set_db_password` и «пароль не пишется в env.json»,
  в `set_db_password` — «не возвращается/не логируется».
- `src/infra/ai/AiMcpConfiguration.ts`: замена 45 записей `onecdev_add_*` (root) на одну
  `onecdev_add_metadata`; новые записи #356 (3) и #357 (2) уже есть — их не трогать/сохранить;
  `AiMcpToolInfo` не меняется; комментарий E8 обновляется.
- `src/infra/skills/AiSkillsInstaller.ts`: тексты ролей (`onecdev-mcp-required`,
  `onecdev-metadata-manager`) переводятся на `onecdev_add_metadata` с `kind`, убирается «отдельный
  инструмент на каждый тип»/«всего 45 root-tools»; дочерние имена остаются. Тексты #356/#357 про
  `onecdev_get/set_environment`, `onecdev_list/read_metadata_file` актуальны — проверить, что они не
  противоречат новым описаниям.
- `src/test/suite/mcpAddTools.test.ts`: новые ожидания (1 root-tool + 11 child), enum/паритет,
  параметризация по всем 45 `ROOT_ADD_KINDS`, ошибки `kind`/`configuration`, `CommonTemplate`.
- `src/test/suite/mcpToolsCatalog.test.ts`: счётчики 72 + 12 (вместо 72 + 56); актуализация 72
  golden-описаний после сжатия (схемы и имена не меняются, включая 5 новых инструментов #356/#357);
  исправление устаревших комментариев шапки («66» → 72, «45 root + 11 child = 56» → «1 root + 11 child
  = 12»).
- `src/test/suite/mcpNoUiAudit.test.ts`, `src/test/suite/support/mcpNoUiScenarios.ts`: матрица
  142 → 98, удаление 45 root-сценариев из `ADD_ROOT_TOOL_NAMES` (строки ~983–1028), сценарии
  `onecdev_add_metadata` (успех Catalog, успех CommonTemplate с `templateType`, ошибка неизвестной
  `configuration`), счётчики `direct=72/add=12/debug=14`; строка suite `add-tools (56)` → `(12)`;
  комментарии «72 прямых + 56 add-tools» / «стенд (56)» обновить. Сценарии #356/#357 уже есть в матрице
  (`directAudit` для environment/source-file) — сохранить их.
- `src/test/suite/mcpEnvironmentTools.test.ts` (#356): точные `title`/`description` не проверяет
  (только имена/поведение/секреты) — правок текстов не требует; прогнать как регрессию после сжатия
  описаний.
- `src/test/suite/mcpSourceFileTools.test.ts` (#357): проверяет **точные** `description` обоих tools
  (строки ~884–891) — обновить эталонные строки после сжатия в Этапе 3; `title` и `schemaKeys` не
  менять; тест паритета с `EXTENSION_MCP_TOOLS` проверяет только непустоту — остаётся зелёным.
- `src/test/suite/mcpToolsListBudget.test.ts` (новый) + `src/test/suite/support/mcpToolsCatalogBaseline.ts`
  (вынос общих baseline-сервисов из `mcpToolsCatalog.test.ts` для замера на реальном SDK). Baseline-хелпер
  должен либо вызывать `V8McpServer.registerTools` (он сам создаёт `MetadataSourceFiles` и заполняет
  `McpRegistrationDeps.sourceFiles`), либо при ручной сборке `McpRegistrationDeps` передавать
  `sourceFiles` — иначе компиляция/регистрация source-file tools упадёт.
- `src/test/suite/mcpGuideResource.test.ts` (новый): реальный SDK `InMemoryTransport`, `listResources`,
  `readResource`, `instructions`.
- `src/test/suite/mcpAddToolsOwnerKinds.test.ts`, `mcpHttpServiceAddTools.test.ts`: дочерние tools не
  меняются — должны остаться зелёными без правок (кроме импортов, если появятся).
- `src/test/suite/mcpDebugTools.test.ts`, `mcpCfeBatchTools.test.ts`,
  `mcpConfigLifecycleCfTools.test.ts`, `mcpRepositoryTools.test.ts`, `aiSkillsInstaller.test.ts`,
  `aiMcpConfiguration.test.ts`, `metadataSourceFiles.test.ts`, `configurationOperationGuardCommands.test.ts`:
  точечная актуализация ожиданий там, где изменились описания/тексты скиллов; паритет с
  `EXTENSION_MCP_TOOLS` сохраняется.
- Документация: `docs/mcp-paths.md` (§6, §6.3, §6.4; существующие §6.8 «Файлы исходных метаданных» и
  §6.9 «Настройка окружения проекта» не ломать), `docs/recipes/mcp-server.md` (добавить пункт, не
  затирая существующие пункты #356/#357), `docs/project-rules.md` (раздел MCP — при необходимости
  ссылка на ресурс/бюджет), комментарии в `McpAddToolsRegistration.ts`/`V8McpServer.ts`,
  `docs/plans/352-mcp-tools-catalog.md` (этот файл).

## Привязка к контрактам

- **`META_TYPES`:** `ROOT_ADD_KINDS` остаётся явным allowlist поддерживаемых корней с прежним
  обоснованием; enum-значения `kind` и маппинг значение→`MetaKind` выводятся из
  `ROOT_ADD_KINDS` + `META_TYPES[kind].label` (единственный источник правды, запрет №2). Дочерние
  `allowedOwnerKinds` по-прежнему выводятся из `META_TYPES.childTags` с двумя исключениями
  (`CommonAttribute`, `TabularSection`), тесты `mcpAddToolsOwnerKinds` не ослабляются.
- **`MetaPathResolver`/канон:** новых путей и файловых операций нет; добавление идёт через
  `McpMetadataPathService.resolveNode` + `MetadataMutationService.addMetadata` → `MetadataXmlCreator`.
  `kind` — русское название типа из `META_TYPES`, не путь; канонический сегмент создаваемого объекта
  остаётся `META_TYPES[kind].pathSegment` и документируется в §6.3. Инструменты #357 уже используют
  `resolveMetadataSourceNodeByCanonical`/`MetadataSourceFiles`, #356 — `resolveWorkspaceWriteTarget`
  для `env.json`; в #352 их контракты не меняются, только сокращаются описания.
- **`PropertySchema`/ruleset:** не затрагиваются; `templateType` использует существующие
  `TemplateType`/алиасы из `McpAddToolsRegistration.ts`.
- **MCP-правила:** только loopback/без UI; `destructiveHint: true` для add-инструментов; ошибки
  валидации — понятный текст, не `isError`-обход; post-mutation путь не переписывается; секреты/пути
  не логируются.
- **Слои:** `infra/mcp/McpToolGuide.ts` и `infra/ai/*`, `infra/skills/*` — без `vscode`;
  `ui/mcp/registration/McpGuideResource.ts` — ui→infra; `domain/` не трогается. `McpRegistrationDeps`
  уже содержит обязательное поле `readonly sourceFiles: MetadataSourceFiles` — новые/меняемые тестовые
  хелперы и моки `deps` обязаны его учитывать.

## Риски и ограничения

- **Ломка имён 45 корневых tools** — главный риск: внешние агенты/скрипты/старые установленные
  скиллы, вызывающие `onecdev_add_catalog` и т.п., получат «tool not found». Решение принято; митигация:
  обновление `AiSkillsInstaller` (переустановка ролей подхватит новые тексты), `EXTENSION_MCP_TOOLS`,
  полная таблица миграции в `docs/mcp-paths.md` §6.3, запись в PR/CHANGELOG.
- **Качество выбора инструмента:** один `add_metadata` с enum 45 значений должен быть не хуже 45
  отдельных имён. Митигация: enum из естественных русских названий, примеры в описании для корня и
  для дочернего вызова, короткий guide-ресурс, параметризованный тест всех 45 kind, ручной smoke
  агентом; дочерние tools с частыми именами не объединяются.
- **Golden-тесты:** `mcpToolsCatalog.test.ts` хранит 72 описания дословно (включая #356/#357) — правка
  описаний даст большой ожидаемый дифф; `mcpNoUiScenarios.ts` хранит явные списки имён и 142 сценария
  (включая environment/source-file) — правка матрицы обязательна, но сценарии #356/#357 сохраняются.
  Нельзя ослаблять golden до «contains»: сохраняем точные эталоны и schemaKeys.
- **Два каталога описаний:** `EXTENSION_MCP_TOOLS` (сейчас 123 записи; webview) и runtime-регистрация;
  паритет по именам проверяется частично (add-tools, CF/CFE, repository, source-file). Добавить явный
  тест: все runtime add-tools есть в `EXTENSION_MCP_TOOLS`, старых `onecdev_add_<root>` там нет,
  записи `onecdev_add_metadata` и новых #356/#357 присутствуют; форму `AiMcpToolInfo` не менять
  (контракт `src-ui/shared/types/ai.ts`).
- **`AiSkillsInstaller`:** тест `aiSkillsInstaller.test.ts` проверяет точную фразу «Для добавления
  используй отдельный инструмент на каждый тип» — обновить вместе с текстом роли; иначе RED.
- **Мок-серверы тестов:** регистрировать guide-ресурс в `createSession()` (реальный `McpServer`), а не
  в `registerTools()`, иначе десятки мок-серверов без `registerResource` упадут. `McpServer`
  `instructions` тоже задаётся в `createSession()`.
- **Новые инструменты #356/#357:** `McpSourceFileTools` имеет точные текстовые ассерты в
  `mcpSourceFileTools.test.ts` — правка описаний обязательна синхронно; `McpEnvironmentTools` описаний
  дословно не проверяет, но тесты безопасности (секреты не в ответе/логах/ошибках) должны остаться
  зелёными, поэтому нельзя менять логику/сообщения об ошибках/`title` без нужды. `McpRegistrationDeps`
  с `sourceFiles` затрагивает тестовые литералы `deps` (см. `configurationOperationGuardCommands.test.ts`).
- **Пост-мутация:** `MetadataMutationService.addMetadata` уже вызывает `suppressConfigurationReloadForFiles` →
  `markChangedConfigurationByFiles` → `refreshActionsView`, а add-tools дополнительно вызывают
  `ctx.afterMutation` → `gate.afterMutationIfSucceeded` (двойной путь). Решено: в #352 не исправлять,
  сохранить поведение и тесты, завести отдельное issue после подтверждения тестом.
- **BOM/EOL:** не затрагиваются — запись только через `MetadataXmlCreator`/`MetadataMutationService`;
  #356/#357 уже покрывают BOM/EOL/env.json своими тестами, в #352 не трогаем. Новые тесты не пишут в
  `example/` (только `fs.mkdtempSync`/временные каталоги).
- **Окружение:** в worktree нет `node_modules`/`dist`; перед Этапом 1 implementer/QA выполняет
  `npm ci --ignore-scripts` (не коммитить `package-lock.json`, если не изменился) и `npm run
  test:compile`. Замер размера делать только через реальный `@modelcontextprotocol/sdk` (Client +
  InMemoryTransport), не оценкой строк. На Windows/без дисплея — штатные разрешения Electron, на Linux
  `xvfb-run -a` (qa-gate.sh).
- **Размер и God-объекты:** `McpAddToolsRegistration.ts` после удаления генераторов описаний должен
  уменьшиться; новые чистые константы — в `infra/mcp/McpToolGuide.ts`, регистрация ресурса — отдельный
  маленький ui-модуль; порог ~800 строк не превышать.
- **SDK API:** `registerResource`, `instructions` и `Client.listResources` есть в `@modelcontextprotocol/sdk`
  ^1.29.0; точные сигнатуры проверить типами (`npm run compile`) и тестом на InMemoryTransport.

## Сигнатуры (контракт для implementer)

- `src/ui/mcp/McpAddToolsRegistration.ts`:
  - `export const ROOT_ADD_TOOL_NAME = 'onecdev_add_metadata' as const;`
  - `export interface RootAddKindOption { readonly kind: MetaKind; readonly label: string; readonly pathSegment: string; }`
  - `export function rootAddKindOptions(): readonly RootAddKindOption[]` — детерминированный список из
    `ROOT_ADD_KINDS` (label/pathSegment из `META_TYPES`), кэшируется на модуле.
  - `export function resolveRootAddKindByLabel(label: string): MetaKind` — нормализует `trim()` и
    регистр `ru-RU`; неизвестное значение → `Error` со списком допустимых label.
  - `export function registerAddRootTool(server: McpServer, ctx: RegistrationContext): void` — вместо
    прежней `(server, kind, ctx)`; регистрирует один `onecdev_add_metadata` со схемой
    `z.object({ kind: z.enum(<labels>), name: z.string(), configuration: z.string().optional(), templateType: z.string().optional() })`,
    `title: 'Добавить корневой объект метаданных'`, `annotations: { destructiveHint: true }`; handler
    парсит `name`, резолвит `kind`, для `CommonTemplate` нормализует `templateType`, вызывает
    `resolveConfigContext` и `ctx.mutations.addMetadata({ target: { kind:'root', ... } })`, при
    `result.success` — `ctx.afterMutation(result.changedFiles)` (как раньше).
  - `export function registerAddChildTool(server: McpServer, descriptor: ChildAddToolDescriptor, ctx: RegistrationContext): void` — без изменения контракта.
  - `export function registerAllAddTools(server: McpServer, ctx: RegistrationContext): void` — вызывает
    `registerAddRootTool(server, ctx)` один раз и прежний цикл по `CHILD_ADD_TOOLS`.
  - Удалить `toSnakeCase` (больше не используется) и его тест; `ChildAddToolDescriptor`, `CHILD_ADD_TOOLS`,
    `ROOT_ADD_KINDS`, `RegistrationContext`, `afterMutation` callback-типы сохранить.
- `src/infra/mcp/McpToolGuide.ts` (новый):
  - `export const MCP_GUIDE_RESOURCE_URI = 'onecdev://guide/mcp-tools';`
  - `export const MCP_GUIDE_MIME_TYPE = 'text/markdown';`
  - `export const MCP_GUIDE_TEXT: string;` — краткий markdown (канон путей, `add_metadata`+kind, дочерние
    add-tools, validate/confirm/неинтерактивность), без дублирования всего `docs/mcp-paths.md`.
  - `export const MCP_SERVER_INSTRUCTIONS: string;` — одна-две строки со ссылкой на ресурс и канон.
- `src/ui/mcp/registration/McpGuideResource.ts` (новый):
  - `export function registerMcpGuideResource(server: McpServer): void;` — `server.registerResource(
    'onecdev-guide', MCP_GUIDE_RESOURCE_URI, { title: 'Справка onecdev MCP', description: '...',
    mimeType: MCP_GUIDE_MIME_TYPE }, async (uri) => ({ contents: [{ uri: uri.href,
    mimeType: MCP_GUIDE_MIME_TYPE, text: MCP_GUIDE_TEXT }] }))`.
- `src/ui/mcp/V8McpServer.ts`:
  - в `createSession()`: `new McpServer({ name: 'onecdev', version: this.version, instructions:
    MCP_SERVER_INSTRUCTIONS })`, после `registerTools(server)` — `registerMcpGuideResource(server)`.
  - `registerTools` сигнатура не меняется; `McpRegistrationDeps` уже включает `sourceFiles`.
- `src/infra/ai/AiMcpConfiguration.ts`: `AiMcpToolInfo` без изменений; в `EXTENSION_MCP_TOOLS` одна запись
  `{ profile:'extension', name:'onecdev_add_metadata', description:'…', requirement:'kind — одно из …;
  name; configuration при нескольких корнях; templateType для общего макета' }` вместо 45 корневых;
  записи #356/#357 сохранить.
- `src/infra/skills/AiSkillsInstaller.ts`: константы/тексты ролей без новых экспортов; заменить
  фрагменты с «отдельный инструмент на каждый тип»/45 root-tools на `onecdev_add_metadata` с
  примерами `kind`; не ломать актуальные упоминания #356/#357.
- Тестовые контракты:
  - `src/test/suite/support/mcpToolsCatalogBaseline.ts`:
    `export function createCatalogBaselineServices(): CommandServices;`
    `export function createCatalogDebugController(): ConstructorParameters<typeof V8McpServer>[4];`
    `export interface ToolsListMeasurement { readonly toolCount: number; readonly jsonBytes: number;
    readonly totalDescriptionChars: number; readonly maxDescriptionChars: number;
    readonly tools: readonly { readonly name: string; readonly description: string }[]; }`
    `export async function measureToolsList(): Promise<ToolsListMeasurement>;` (реальный `McpServer` +
    `InMemoryTransport` + `Client`, baseline services, debug-контроллер-заглушка; вызывает приватный
    `V8McpServer.registerTools` через `as unknown` как в `mcpToolsCatalog.test.ts`, поэтому
    `MetadataSourceFiles`/`sourceFiles` создаются самим `registerTools`; если хелпер собирает `deps`
    вручную — обязан передать `sourceFiles`).
  - `src/test/suite/mcpToolsListBudget.test.ts`: константы финального бюджета
    `EXPECTED_TOOL_COUNT = 98`, `MAX_TOOLS_LIST_BYTES = 80_000`, `MAX_TOTAL_DESCRIPTION_CHARS = 18_000`,
    `MAX_DESCRIPTION_CHARS = 300`, а также зафиксированный baseline Этапа 1
    (`BASELINE_TOOL_COUNT = 142`, `BASELINE_TOOLS_LIST_BYTES = 122_912`,
    `BASELINE_TOTAL_DESCRIPTION_CHARS = 32_684`, `BASELINE_MAX_DESCRIPTION_CHARS = 1_224`) — в Этапе 1
    фиксируется baseline и счётчик 142, в Этапе 2 — промежуточный порог, в Этапе 3/4 — финальный.

## Этапы

### Этап 1: Baseline-замер на реальном SDK и каркас бюджет-теста (только тесты/фикстуры)

- файлы: `src/test/suite/support/mcpToolsCatalogBaseline.ts` (вынести `createBaselineServices` и
  debug-заглушку из `mcpToolsCatalog.test.ts`; учесть `sourceFiles`/`MetadataSourceFiles` в
  `McpRegistrationDeps`, если `deps` собирается вручную), `src/test/suite/mcpToolsCatalog.test.ts`
  (импорт вынесенного хелпера), `src/test/suite/mcpToolsListBudget.test.ts`.
- перед тестами: `npm ci --ignore-scripts` (в worktree нет `node_modules`), `npm run test:compile`.
- тесты: реальный SDK `Client` + `InMemoryTransport` + `McpServer`; вызвать полную регистрацию
  `V8McpServer.registerTools` с debug-заглушкой; измерить `toolCount`, `Buffer.byteLength(JSON.stringify(listTools), 'utf8')`,
  сумму/максимум `description`; на этом этапе assert: `toolCount === 142`, `jsonBytes > 0`, все имена
  уникальны, старые 45 root-имён и 5 новых инструментов #356/#357 присутствуют (документирует «до»).
  **Фактический результат Этапа 1 (HEAD `d955f65`):** 142 tools, `jsonBytes = 122 912`,
  `totalDescriptionChars = 32 684`, `maxDescriptionChars = 1 224` — зафиксировать эти константы и
  пояснение о расхождении с ~283 КБ из issue (issue, вероятно, считал pretty/HTTP-ответ; тест
  фиксирует компактную сериализацию `JSON.stringify(await client.listTools())` в UTF-8). Тест не
  должен требовать правок production.
- готово, когда: замер baseline выполнен и записан (142 tools / 122 912 байт / 32 684 символов / max
  1 224), `mcpToolsListBudget` и `mcpToolsCatalog` зелёные, `npm run compile` и `npm run lint` зелёные;
  `coverage:changed` для test-only изменений — N/A/зелёный по правилам гейта.

### Этап 2: Консолидация 45 корневых add-tools в `onecdev_add_metadata`

- файлы: `src/ui/mcp/McpAddToolsRegistration.ts` (новая фабрика, enum, удаление старых генераторов/
  `toSnakeCase`), `src/ui/mcp/V8McpServer.ts` (комментарий), `src/infra/ai/AiMcpConfiguration.ts`
  (замена 45 записей, сохранить 5 новых записей #356/#357), `src/infra/skills/AiSkillsInstaller.ts`,
  тесты: `mcpAddTools.test.ts`, `mcpToolsCatalog.test.ts` (счётчик 72+12, эталон 72 прямых не трогать;
  комментарии шапки «66»→72 и «45+11=56»→«1+11=12»), `mcpNoUiAudit.test.ts`, `support/mcpNoUiScenarios.ts`,
  `mcpToolsListBudget.test.ts` (нормализовать ожидание count=98 и промежуточный порог
  `jsonBytes < 122_912` и `<= 100_000` до сжатия описаний, зафиксировав новый замер),
  `aiSkillsInstaller.test.ts`.
- изменения: `registerAllAddTools` регистрирует один `onecdev_add_metadata` и 11 дочерних tools;
  `kind` — enum `META_TYPES[kind].label` для `ROOT_ADD_KINDS`; handler покрывает root-ветку и
  `CommonTemplate`/`templateType`; вызывать тот же `MetadataMutationService.addMetadata` и тот же
  post-mutation callback; обновить `EXTENSION_MCP_TOOLS` (одна запись `add_metadata` вместо 45,
  итого 79 записей; паритет с runtime), тексты ролей скиллов и их тест; в `mcpNoUiScenarios` заменить
  45 root-сценариев на сценарии `onecdev_add_metadata` (успех Catalog, успех CommonTemplate, ошибка
  неизвестной `configuration`), обновить счётчики матрицы 142→98 и комментарии (72/56/14 → 72/12/14,
  add-tools (56)→(12)); сценарии #356/#357 не удалять.
- тесты (ветки/параметризация):
  - юнит enum: `rootAddKindOptions()` содержит ровно 45 `ROOT_ADD_KINDS`, значения уникальны и равны
    `META_TYPES[kind].label`, `resolveRootAddKindByLabel` нормализует пробелы/регистр, неизвестный
    label бросает ошибку со списком;
  - регистрация: `registerAllAddTools` даёт ровно 1 `onecdev_add_metadata` + 11 дочерних, отсутствие 45
    старых имён, паритет с `EXTENSION_MCP_TOOLS` (включая новую запись и записи #356/#357);
  - параметризованный happy-path по всем 45 `ROOT_ADD_KINDS` через реальный `MetadataXmlCreator` на
    временном `configRoot` (`fs.mkdtempSync`) с проверкой `success`, `changedFiles`, создания XML и
    регистрации в `Configuration.xml`; для `CommonTemplate` — `templateType: 'Табличный документ'`,
    проверка `Templates/.../Ext/Template.xml`; для `Subsystem`/`Role`/`BusinessProcess` — ожидаемые
    файлы/теги по фактическому `META_TYPES`/существующему поведению;
  - ошибки: неизвестный `kind` (handler напрямую с mock-сервером), неизвестная `configuration`,
    несколько корней без `configuration` (ветки `resolveConfigContext`), `success:false` не вызывает
    `afterMutation`, post-mutation вызывается при успехе;
  - дочерние тесты `mcpAddToolsOwnerKinds`, `mcpHttpServiceAddTools` остаются зелёными без изменения
    контрактов; `mcpNoUiAudit` — 98 записей, все сценарии без UI; `mcpToolsCatalog` — 72 прямых + 12
    add; `mcpToolsListBudget` фиксирует count=98 и измеренный размер.
- готово, когда: связанные тесты зелёные, `compile`/`lint` зелёные, patch coverage 100% по изменённым
  production-файлам (включая все ветки `resolveRootAddKindByLabel` и root-handler), старые имена
  отсутствуют в runtime-каталоге и `EXTENSION_MCP_TOOLS`, `tools/list` уменьшился относительно
  baseline Этапа 1 (122 912 байт): count=98, `jsonBytes < 122_912` и `<= 100_000`.

### Этап 3: Сжатие и централизация описаний + guide-ресурс

- файлы: `src/infra/mcp/McpToolGuide.ts` (новый), `src/ui/mcp/registration/McpGuideResource.ts`
  (новый), `src/ui/mcp/McpAddToolsRegistration.ts` (короткое описание `add_metadata` и дочерних),
  все `src/ui/mcp/registration/Mcp*Tools.ts` (короткие описания с сохранением ключевых слов и ссылок
  на связанные tools), **включая `McpEnvironmentTools.ts` (#356) и `McpSourceFileTools.ts` (#357)**,
  `src/ui/mcp/V8McpServer.ts` (`instructions` + регистрация ресурса в `createSession`), тесты
  `mcpToolsCatalog.test.ts` (обновить 72 golden-описаний; `title`/схемы прежние), `mcpSourceFileTools.test.ts`
  (обновить точные ожидания `description` обоих tools; `title`/`schemaKeys` не менять),
  `mcpToolsListBudget.test.ts`, `mcpGuideResource.test.ts` (новый), точечно
  `mcpCfeBatchTools.test.ts`/`mcpDebugTools.test.ts` при необходимости сохранить проверяемые фразы.
  `mcpEnvironmentTools.test.ts` точных описаний не проверяет — правок не требует, но прогоняется.
- требования к описаниям: каждое ≤ 300 символов, сумма ≤ 18 000; для `add_metadata` — пример корня
  (`kind="Справочник"`) и отсылка к дочерним tools; для `add_template`/`add_column`/`add_method`/
  `add_url_template` — корректный пример владельца (исправить generic-пример справочника у
  `url_template`/`method` на HTTP-сервис/URL-шаблон); для mutation/repository/CFE — сохранить
  `confirm`, «необратим», `decision-required`, `isError`/`ACCESS_DENIED` и
  `onecdev.mcp.debugVariablesAccess` там, где их проверяют тесты; для `list/read_metadata_file` —
  сохранить ключи контракта (канонический путь, `fileKind`/`relativePath` ровно одно, пагинация,
  BOM/EOL, `.bsl`/бинарь не читаются); для environment — сохранить «пароль не возвращается/не
  логируется» и рекомендацию `onecdev_set_db_password`; убрать повторы общих правил и отправить за
  полными правилами в guide-ресурс.
- guide-ресурс: `registerMcpGuideResource` подключить в `V8McpServer.createSession()` (мок-серверы с
  `registerTools` не затронуты); `instructions` — короткая строка со ссылкой на
  `onecdev://guide/mcp-tools`; markdown содержит канон путей, порядок добавления
  (`workspace_overview` → `resolve_path`/`list_metadata` → `add_metadata`/дочерний add → `validate_*`),
  правила `templateType`/`confirm`/неинтерактивности; упомянуть чтение исходных метаданных
  (`list/read_metadata_file`) и настройку окружения (`get/set_environment`, `set_db_password`) без
  дублирования их контрактов.
- тесты:
  - `mcpGuideResource.test.ts`: реальный `McpServer` + `InMemoryTransport` + `Client`; вызвать
    `registerMcpGuideResource`; `listResources()` содержит URI и mimeType; `readResource({uri})` отдаёт
    `MCP_GUIDE_TEXT` с ключевыми разделами; `client.getInstructions()` содержит ссылку/канон (если
    API доступен — проверить компиляцией; иначе проверить через инициализацию сервера);
  - `mcpToolsListBudget.test.ts`: финальные пороги `jsonBytes <= 80_000`,
    `totalDescriptionChars <= 18_000`, `maxDescriptionChars <= 300`, count=98 (снижение ~35% от
    фактического baseline 122 912 байт; ожидаемо ~60–75 КБ); зафиксировать фактический «после» в
    комментарии рядом с baseline «до»; проверить, что новые 5 инструментов #356/#357 входят в подсчёт
    и проходят лимиты;
  - `mcpToolsCatalog.test.ts`: побайтовые новые описания 72 прямых tools (включая 5 новых), schemaKeys
    не меняются; `mcpSourceFileTools.test.ts` — новые точные описания; `mcpCfeBatchTools`/`mcpDebugTools`/
    `mcpEnvironmentTools` проходят (ключевые слова сохранены);
  - покрытие нового кода: обе ветки `registerMcpGuideResource` callback (успех), константы
    `MCP_GUIDE_*` импортируются тестом, ветка `if (debugging)` в `registerTools` уже покрыта.
- готово, когда: все связанные тесты, `compile`, `lint` зелёные; бюджет 80 000 байт / 18 000 символов
  / 300 символов подтверждён реальным SDK-замером (baseline 122 912 байт / 32 684 символа / max 1 224);
  patch coverage 100%.

### Этап 4: Финальная фиксация бюджета, регрессионные предохранители и ручная проверка выбора

- файлы: `src/test/suite/mcpToolsListBudget.test.ts` (окончательные константы и сообщения, проверка
  отсутствия удалённых имён и enum-состава), при необходимости `mcpAddTools.test.ts` (тест паритета
  `EXTENSION_MCP_TOOLS` ↔ runtime + отсутствие старых root-имён), комментарии в
  `mcpToolsCatalog.test.ts`/`mcpNoUiAudit.test.ts`/`support/mcpNoUiScenarios.ts` (устаревшие «66»,
  «45 root + 11 child = 56 add-tools» и любые старые счётчики исправить на актуальные: 72 прямых,
  1 root + 11 child = 12 add, 14 debug, 98/142).
- проверки: `measureToolsList()` стабильно даёт count=98 и `jsonBytes <= 80_000` (фактическое «после»
  зафиксировать рядом с baseline Этапа 1: 122 912 байт / 32 684 символа / max 1 224); повторить запуск
  теста дважды/на чистой сборке, убедиться в детерминированности; убедиться, что `tools/list` не включает
  debug-ресурсы/ресурс-описания; проверить, что `listTools()` возвращает `inputSchema` `add_metadata` с
  `enum` 45 значений.
- ручная проверка качества (выполняет сессия/QA на живом расширении, фиксируется в PR): через
  MCP-клиента задать агенту 5 запросов — «создай справочник Контрагенты», «создай документ
  РасходТовара», «создай регистр сведений КурсыВалют», «добавь реквизит ИНН в справочник», «создай
  общий макет с табличным документом»; убедиться, что агент выбирает `onecdev_add_metadata` с верным
  `kind` (или нужный дочерний tool), не путает `kind`/`templateType`, читает guide-ресурс при
  необходимости; дополнительно проверить, что #356/#357 инструменты остаются обнаружимыми и
  вызываются по назначению; зафиксировать результат и замечания в PR.
- готово, когда: бюджет-тест и все связанные тесты стабильно зелёные, ручной smoke пройден (или
  зафиксировано ограничение), `npm run compile`/`lint` зелёные.

### Документация (после реализации — `documenter`/сессия)

- `docs/mcp-paths.md`:
  - §6 таблица: строку `onecdev_add_* (корни)` заменить на `onecdev_add_metadata` (аргументы
    `kind`/`name`/`configuration?`/`templateType?`, канон результата), дети остаются ссылкой на §6.4;
    строки §6.8 (`list/read_metadata_file`) и §6.9 (`get/set_environment`, `set_db_password`) не менять,
    только при необходимости добавить ссылку на guide-ресурс в §6;
  - §6.3 переписать: вместо 45 строк — правило выбора `kind` (enum русских названий из `META_TYPES`),
    таблица/список соответствия `kind` → создаваемый объект/канонический корень, примеры вызова,
    примечание о миграции со старых `onecdev_add_<root>`; упомянуть guide-ресурс;
  - §6.4: уточнить, что дочерние tools не менялись; исправить примеры/ссылки, если нужно;
  - новые разделы §6.10 и т.п. не придумывать: миграция/правила встраиваются в §6.3 и (кратко) в §6;
  - §5.4/§1 — при необходимости сослаться на `onecdev_add_metadata` и ресурс.
- `docs/recipes/mcp-server.md`: добавить пункт «Изменение каталога/описаний MCP-инструментов» (или
  расширить существующий общий пункт), не затирая уже существующие пункты про source-file tools (#357,
  строки 21–40) и environment tools (#356, строки 58–67): файлы `McpAddToolsRegistration.ts`,
  `registration/*` (включая `McpEnvironmentTools.ts`/`McpSourceFileTools.ts`), `McpToolGuide.ts`,
  `McpGuideResource.ts`, `AiMcpConfiguration.ts`, `AiSkillsInstaller.ts`, тесты
  `mcpToolsCatalog.test.ts`, `mcpToolsListBudget.test.ts`, `mcpNoUiAudit.test.ts`,
  `mcpGuideResource.test.ts`, `mcpSourceFileTools.test.ts`; требование бюджет-теста и синхронизации
  `EXTENSION_MCP_TOOLS`/скиллов.
- `docs/project-rules.md` (раздел MCP-сервер): строка о бюджете `tools/list`/ресурсе-справке и о
  том, что описания не дублируют общие правила; не ломать правила #356/#357 (секреты в SecretStorage,
  границы workspace, read-only source files).
- `docs/architecture.md`/`docs/change-recipes.md` — только если появятся ссылки на новый ресурс/инструмент
  (уже существующие упоминания #356/#357 сохранить); `CLAUDE.md`/`README.md` не переписывать без
  необходимости (изменения публичного контракта только в `docs/mcp-paths.md` и PR-описании).
- Проверить и обновить протухшие комментарии в `src/ui/mcp/McpAddToolsRegistration.ts` (шапка про
  «один tool на каждый корневой MetaKind») и `src/ui/mcp/V8McpServer.ts` (строки 259–261), а также
  комментарии `mcpToolsCatalog.test.ts` («66» → 72, «45 root + 11 child = 56» → «1 root + 11 child =
  12»), `mcpNoUiAudit.test.ts`/`support/mcpNoUiScenarios.ts` (142/72/56/14 → 98/72/12/14).
