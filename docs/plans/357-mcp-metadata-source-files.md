# План: Доступ к файлам исходных метаданных по MCP (#357)

**Трек:** LARGE (FULL по триажу: новые MCP-инструменты и контракт канона путей). В одну сессию не помещается:
новый infra-сервис резолва/чтения, два MCP-инструмента, золотой каталог, no-UI матрица, документация и
проверки безопасности ФС. Разбит на 3 этапа; каждый этап оставляет дерево зелёным.

**Объём v1:** read-only инструменты для **файлов исходных метаданных** XML-выгрузки CF/CFE: XML объектов,
дескрипторы и тела форм, дескрипторы и содержимое макетов, `Rights.xml`, `CommandInterface.xml`,
вспомогательные XML/HTML/TXT (`Help.xml`, `Help/<lang>.html`, `Flowchart.xml`, `Content.xml`,
`Predefined.xml`, вложенные файлы `ExternalDataSource` и т.п.), `ConfigDumpInfo.xml`.

**Вне объёма #357 (осознанно):**
- чтение/редактирование исходников BSL (`ObjectModule.bsl`, модули форм и т.п.) — отдельная задача;
- generic-write произвольных XML/HTML/TXT — только доменные инструменты и mutation gate (BOM/EOL,
  валидация, поддержка/хранилище, post-mutation);
- `onecdev_search_metadata_files` (P2) — отдельное issue: поиск по содержимому требует своего контракта
  контекста/лимитов/производительности и не должен размывать `search_metadata` в v1.

## Архитектурное решение

### Инструменты v1

1. `onecdev_list_metadata_files` — перечисляет **реально существующие** файлы узла/каталога в области
   узла (не «ожидаемые» пути): `relativePath` от корня выбранной CF/CFE (`/` как разделитель),
   `fileKind`, `format`, `sizeBytes`, `readable`. Нужен для обнаружения фактических имён/раскладки:
   `Help.xml`/`Help/ru.html`, `Predefined.xml`, `Flowchart.xml`, `Content.xml`, `ConfigDumpInfo.xml`,
   `Template.txt`/`Template.bin`/`Template/ru.html`, плоских/глубоких дескрипторов, вложенных файлов
   внешних источников данных. `.bsl` в выдачу не попадает.
2. `onecdev_read_metadata_file` — возвращает сырой текст файла исходных метаданных по каноническому
   `path` и **ровно одному** селектору:
   - `fileKind` — структурный слот узла (основной способ);
   - `relativePath` — путь из выдачи `list_metadata_files` (для вспомогательных/вложенных файлов, у
     которых нет отдельного канонического узла). Это не произвольный ФС-путь: принимается только
     относительный путь от корня выбранной конфигурации, нормализуется, проверяется на отсутствие
     абсолютности/`..`/`\\`/диска/`NUL`, принадлежность области узла и физическому корню CF/CFE
     (`realpath`); выход за корень/область и симлинк-побег отвергаются.
   Отдаёт `relativePath`, `fileKind`, `format`, `sizeBytes`, `hasBom`, `eol`, `totalLines`, `offset`,
   `limit`, `returnedLines`, `truncated`, `byteTruncated`, `nextOffset?`, `content`. Бинарные файлы,
   BSL и неподдерживаемые расширения — ошибка инструмента (`isError`).

Почему не только `fileKind`: фиксированный enum не покрывает языковые HTML-страницы `Help/<lang>.html`,
вложенные `ExternalDataSource/Tables/...` и произвольные вспомогательные XML; `relativePath` из
`list` закрывает их без абсолютных путей и без обхода канона `path`.

### `fileKind` — структурные роли без дублирования `META_TYPES`

`MetadataSourceFileKind`:
`configurationXml`, `configDumpInfoXml`, `metadataXml`, `formDescriptor`, `formBody`,
`templateDescriptor`, `templateContent`, `rightsXml`, `commandInterfaceXml`, `helpXml`, `flowchartXml`,
`contentXml`, `predefinedXml`. В выдаче `list` дополнительно `auxiliary` для нераспознанных файлов
(в `read.fileKind` не принимается). Это роли файлов, а не карта «тип → папка»; папки/имена берутся из
`node.xmlPath`, `MetaPathResolver`, `ObjectLocation`.

Матрица применимости `fileKind` (ошибка с подсказкой, если слот не применим к типу узла):

| Узел (`path`) | `fileKind` → файл |
|---|---|
| `Конфигурация` / `Расширение` | `configurationXml` → `Configuration.xml` (`node.xmlPath`); `configDumpInfoXml` → `<root>/ConfigDumpInfo.xml`; `helpXml`/`flowchartXml`/`contentXml`/`predefinedXml` → `<root>/Ext/<File>.xml` при наличии |
| Корневой объект (`Справочники.X`, `Документы.X`, `Отчеты.X`, …), `Роль.X`, `Подсистема.X.Y` | `metadataXml` → `node.xmlPath` (роль/подсистема — их XML); `rightsXml` (только `Role`) → `resolveRightsXmlPath` → `Roles/X/Ext/Rights.xml`; `commandInterfaceXml` (только `Subsystem`) → `<homeDir>/Ext/CommandInterface.xml`; `helpXml`/`flowchartXml`/`contentXml`/`predefinedXml` → `<homeDir>/Ext/<File>.xml` |
| `Справочники.X` (и другие корневые объекты) | `metadataXml` → XML объекта; `homeDir` = `getObjectLocationFromXml(xmlPath).objectDir` |
| `Справочники.X.Форма.Y` (`Form`) | `formDescriptor` → `resolveChildFormDescriptor(ownerObjectXmlPath, label)`; `formBody` → `resolveChildFormXml(ownerObjectXmlPath, label)`; `metadataXml` — ошибка с подсказкой (у узла формы `xmlPath` принадлежит владельцу, см. `formNodePaths.ts`) |
| `ОбщиеФормы.Y` (`CommonForm`) | `formDescriptor` → `node.xmlPath`; `formBody` → `resolveFormXmlByDescriptor(node.xmlPath)` |
| `Справочники.X.Макет.Y` (`Template`) / `ОбщиеМакеты.Y` (`CommonTemplate`) | `templateDescriptor` → `node.xmlPath`; `templateContent` → файл по типу шаблона: XML-виды → `resolveTemplateContentXml(...)` (`Ext/Template.xml`), `TextDocument` → `…/Ext/Template.txt` (`resolveTextTemplateContentPath`), `BinaryData`/`AddIn` → `…/Ext/Template.bin` (чтение отвергнется как бинарное), `HTMLDocument` → `Ext/Template.xml` (HTML-страницы `Ext/Template/<lang>.html` доступны через `list` + `relativePath`) |
| Встроенные дочерние узлы (`Attribute`, `AddressingAttribute`, `StandardAttribute`, `TabularSection`, `Column`, `Dimension`, `Resource`, `EnumValue`, `Command`, `URLTemplate`, `Method`) | `metadataXml` → `ownerObjectXmlPath ?? node.xmlPath` (XML владельца); для `list`/`relativePath` область = область объекта-владельца |
| Любой узел с `homeDir` | `helpXml`/`flowchartXml`/`contentXml`/`predefinedXml` → `<homeDir>/Ext/<File>.xml`, если файл существует |

`homeDir`: для корня — `configRoot`; для формы — каталог формы (`dirname(dirname(formBody))`); для
макета — `dirname(dirname(resolveTemplateContentXml(...)))`; для остальных — `getObjectLocationFromXml`/
`resolveChildFormDescriptor`-арифметика без `getObjectLocationFromXml` для формы с именем `Forms`.
`resolveRightsXmlPath` из `infra/role/RoleRightsXml.ts` переиспользуется для `Rights.xml`, чтобы не
дублировать его плоскую/глубокую логику.

**Область узла для `list` и `relativePath`:**
- `Конфигурация`/`Расширение`: файлы в корне (нерекурсивно) + `<root>/Ext/**` рекурсивно; каталоги
  коллекций (`Catalogs/`, `Documents/`, …) не обходятся (для них есть дерево/`metadata_info`).
- Корневой объект / роль / подсистема: `<homeDir>/**` рекурсивно + дескриптор (`node.xmlPath`), если он
  лежит вне `homeDir` (плоская раскладка `Catalogs/X.xml`); для подсистемы вложенные `Subsystems/**`
  попадают в рекурсивный обход своего каталога.
- `Form`/`CommonForm`: каталог формы `<formHome>/**` + дескриптор `…/Forms/Y.xml` / `CommonForms/X.xml`.
- `Template`/`CommonTemplate`: каталог макета `<templateHome>/**` + дескриптор `…/Templates/Y.xml` /
  `CommonTemplates/X.xml` (включая `Ext/Template.txt`, `Ext/Template.bin`, `Ext/Template/<lang>.html`).
- Встроенный дочерний узел: область объекта-владельца.

**Правила списка/чтения:**
- Сортировка `list` детерминированная по `relativePath` (кодпоинты), `offset` 0-based, `limit` по
  умолчанию 200, максимум 1000; `total`, `truncated`, `nextOffset?`; `.bsl` (любой регистр) исключён;
  симлинки/джанкшены при обходе пропускаются.
- `format`: `xml` (`.xml`), `html` (`.html`/`.htm`), `text` (`.txt`), `binary` (`.bin` и известные
  бинарные расширения), `other`; `readable = format ∈ {xml, html, text}`. `read` дополнительно
  проверяет NUL-байты в начале файла и отвергает бинарный контент с расширением `.xml`.
- `read` отвергает: `.bsl` (сообщение про вне области), бинарные/неподдерживаемые расширения,
  отсутствие файла/каталога, оба или ни одного из `fileKind`/`relativePath`, недопустимый `relativePath`
  (абсолютный, `..`, `\\`, диск/`NUL`, выход из области/корня, симлинк-побег), неприменимый `fileKind`,
  отсутствие файла слота (ошибка с ожидаемым `relativePath`).
- Текст: BOM (`EF BB BF`) снимается с `content`, но `hasBom=true`; `content` — точный срез строк с
  исходными окончаниями; `eol`: `crlf|lf|cr|mixed|none`; `totalLines` — число физических строк (пустой
  файл — 0, `a\n` — 1); `limit` по умолчанию 200, максимум 1000; `byteTruncated` при превышении
  256 KiB (`MAX_METADATA_FILE_CONTENT_BYTES=262144`) с обрезкой по границе UTF-8 символа; `nextOffset`
  при наличии следующих строк.
- Безопасность: `configRoot` приводится к физическому `realpath` от каталога `configXmlPath`; каждый
  кандидат проверяется `resolveRealPathInsideRoot(configRootPhysical, candidate)` и на принадлежность
  физической области узла; `McpMetadataPathService.resolveObjectXmlPath` (абсолютный escape-hatch) не
  используется; `configuration` выбирает только существующий корень из дерева (штатный
  `resolveIndexedNode`), произвольных файловых путей не принимает.

## Критерии приёмки

- Зарегистрированы ровно два новых прямых MCP-инструмента: `onecdev_list_metadata_files` и
  `onecdev_read_metadata_file`; оба read-only, без UI, без записи файлов и без post-mutation вызовов.
- `onecdev_list_metadata_files` на CF/CFE/форме/макете/роли/подсистеме/корне возвращает фактически
  существующие файлы с относительными путями, `fileKind`/`format`/`sizeBytes`/`readable`, корректными
  `total/offset/limit/truncated/nextOffset`; `.bsl` отсутствуют; вложенные `Help/ru.html`,
  `Template.bin`, `ExternalDataSource/Tables/...` обнаруживаются.
- `onecdev_read_metadata_file` читает все слоты `fileKind` по матрице и вспомогательные файлы по
  `relativePath` из `list`; возвращает `hasBom/eol/totalLines/truncated/nextOffset/content`; при
  `offset/limit` срез соответствует исходному тексту без BOM с сохранением EOL; работает выбор CF/CFE
  через `configuration` (при нескольких корнях без `configuration` — понятная ошибка).
- Отказы: абсолютный/относительный выход за корень/область, `..`, `\\`, диск, `NUL`, симлинк-побег,
  `.bsl`, бинарный файл, неподдерживаемое расширение, оба/ни одного селектора, неприменимый `fileKind`,
  отсутствующий файл — `isError` с понятным русским сообщением; ни один отказ не читает файл вне
  выбранного CF/CFE.
- Новые тесты покрывают 100% изменённого production-кода (`coverage:changed`); golden-каталог
  `mcpToolsCatalog.test.ts` обновлён: 69 прямых инструментов (было 67), mock-размер 125 (69 + 56
  add-tools); `mcpNoUiAudit.test.ts` — 69 прямых и 139 всего (69 + 56 + 14 debug), в
  `support/mcpNoUiScenarios.ts` добавлены `DIRECT_TOOL_NAMES` и success/error сценарии для каждого
  нового инструмента; `EXTENSION_MCP_TOOLS` содержит обе записи.
- Документация: `docs/mcp-paths.md` (§6 таблица инструментов + новый §6.8 «Файлы исходных метаданных»
  с матрицей `path`→`fileKind`→файл, областью `relativePath`, лимитами, BOM/EOL и запретами),
  `docs/recipes/mcp-server.md` (рецепт нового сценария), `docs/change-recipes.md` (описание сценария),
  `docs/architecture.md` (модуль регистрации `McpSourceFileTools`).
- `npm run compile`, `npm run lint`, связанные suites и `bash .claude/scripts/qa-gate.sh` зелёные.

## Затрагиваемые слои/файлы (по рецепту docs/recipes/mcp-server.md)

- `src/infra/fs/MetadataSourceFiles.ts` (новый, без `vscode`): типы `MetadataSourceFileKind`,
  `MetadataSourceListedFileKind`, `MetadataSourceFileFormat`, `MetadataSourceEol`, `MetadataSourceNode`,
  записи/результаты, константы лимитов; класс `MetadataSourceFiles` с `list()`/`read()`. Внутри —
  резолв `homeDir`/области узла, `fileKind` → кандидат, нормализация `relativePath`, realpath-проверки,
  обход каталога, классификация файлов, чтение/BOM/EOL/пагинация/лимит байт. Использует
  `MetaPathResolver` (`resolveFormXmlByDescriptor`, `resolveChildFormDescriptor`, `resolveChildFormXml`,
  `resolveTemplateContentXml`), `ObjectLocation` (`getObjectLocationFromXml`,
  `resolveRealPathInsideRoot`), `PathKey` (`isPathInsideRoot`, `pathKey`), `TemplateXml`
  (`readTemplateTypeFromXml`, `resolveTextTemplateContentPath`), `RoleRightsXml` (`resolveRightsXmlPath`).
  Не импортирует `ui/**`, `vscode`; не создаёт карту тип→папка.
- `src/ui/mcp/McpPathResolvers.ts`: `resolveMetadataSourceNodeByCanonical(paths, canonical, configuration)`
  — тонкий адаптер: `paths.resolveIndexedNode(...)` → поля `MetadataNode`/`root` в `MetadataSourceNode`
  (без разбора XML/построения путей; только извлечение `nodeKind`, `textLabel`, `xmlPath`,
  `ownerObjectXmlPath`, `root.xmlPath`, `root.textLabel`; ошибка, если у корня нет `xmlPath`).
- `src/ui/mcp/registration/McpSourceFileTools.ts` (новый): `registerSourceFileTools(server, deps)` —
  только схемы/`title`/`description` и `gate.wrap(() => deps.sourceFiles.list/read(...))`; никакой
  файловой логики и regex.
- `src/ui/mcp/registration/McpRegistrationDeps.ts`: `readonly sourceFiles: MetadataSourceFiles`.
- `src/ui/mcp/V8McpServer.ts`: импорт `MetadataSourceFiles`/`registerSourceFileTools`, создание
  экземпляра в `registerTools()`, вызов `registerSourceFileTools(server, deps)`.
- `src/infra/ai/AiMcpConfiguration.ts`: две записи в `EXTENSION_MCP_TOOLS` (profile `extension`,
  description/requirement в стиле соседних).
- Тесты:
  - `src/test/suite/metadataSourceFiles.test.ts` (новый, infra + резолвер): фикстуры
    `example/2.21/src/cf`, `example/2.21/src/cfe/EVOLC` (read-only) и временные каталоги
    (`fs.mkdtempSync`) для синтетических раскладок/BOM/EOL/бинарников/симлинков;
  - `src/test/suite/mcpSourceFileTools.test.ts` (новый, MCP через `InMemoryTransport`, по образцу
    `mcpMxlTools.test.ts`/`mcpFormTools.test.ts`);
  - `src/test/suite/mcpToolsCatalog.test.ts` (golden: +2 записи `EXPECTED_TOOLS`, счётчики 67→69,
    строка mock-размера 67→69; тексты title/description и `schemaKeys`);
  - `src/test/suite/mcpNoUiAudit.test.ts` (счётчики 67→69, 137→139, комментарии/сообщения);
  - `src/test/suite/support/mcpNoUiScenarios.ts` (`DIRECT_TOOL_NAMES` + `directAudit` success/error
    для двух инструментов, комментарий 67 прямых→69, debug count 137→139);
  - `src/test/suite/configurationOperationGuardCommands.test.ts` (точный литерал `McpRegistrationDeps`
    в тесте `execute_command` дополнить `sourceFiles`-заглушкой, если поле станет обязательным).
- Документация: `docs/mcp-paths.md`, `docs/recipes/mcp-server.md`, `docs/change-recipes.md`,
  `docs/architecture.md`. Исторический `docs/plans/315-mcp-no-ui.md` не правим.

## Привязка к контрактам

- **`META_TYPES`**: не меняется; новых записей и дублирующих словарей (`typeToFolder`, `FOLDER_MAP`)
  нет. Классификация узлов — по структурным `nodeKind` (`configuration`/`extension`, `Form`,
  `CommonForm`, `Template`, `CommonTemplate`, `Role`, `Subsystem`, встроенные дочерние) и существующим
  путям узла; папки коллекций не хардкодятся в новом сервисе.
- **`MetaPathResolver`**: для форм — `resolveChildFormDescriptor`/`resolveChildFormXml`/
  `resolveFormXmlByDescriptor` (не `getObjectLocationFromXml` для тела формы и не `node.xmlPath` у
  формы объекта); для макетов — `resolveTemplateContentXml` + `resolveTextTemplateContentPath`/
  `readTemplateTypeFromXml`; для встроенных узлов `metadataXml` — `ownerObjectXmlPath ?? node.xmlPath`.
- **`ObjectLocation`/`PathKey`**: `getObjectLocationFromXml(...).objectDir` для `homeDir` обычных
  объектов/ролей/подсистем; `isPathInsideRoot` для лексической проверки; `resolveRealPathInsideRoot` —
  обязательная физическая проверка каждого читаемого/листингуемого пути относительно выбранного CF/CFE.
- **`McpMetadataPathService`/`McpPathResolvers`**: только `paths.resolveIndexedNode` (канон + выбор
  конфигурации); `resolveObjectXmlPath` с абсолютным escape-hatch не вызывается. Канон `path` остаётся
  единственным способом адресовать узел; `relativePath` — только идентификатор файла из `list` внутри
  области узла (не канон метаданных и не произвольный ФС-путь).
- **`RoleRightsXml.resolveRightsXmlPath`** и **`TemplateXml`**: переиспользуются как единственные
  источники правил для `Rights.xml` и типа/файла содержимого макета; новых правил формата нет.
- **`McpMutationGate`**: read-only инструменты используют только `gate.wrap`/`gate.ok` (ошибки →
  `isError`); `assertNode*`/`afterMutation*` не вызываются, файлы не меняются, post-mutation путь не
  задействован. UI-диалогов/уведомлений нет.
- **`FormShared`**: `read` отдаёт сырой текст без XML-валидации/парсинга; `formBody` определяется
  резолвером, а не догадкой по `xmlPath`.
- **`AiMcpConfiguration.EXTENSION_MCP_TOOLS`**: паритет с зарегистрированными именами; тесты
  `mcpToolsCatalog`/нового suite проверяют наличие записей (расширить проверку паритета на два новых
  имени).

## Сигнатуры (контракт для implementer)

- `src/infra/fs/MetadataSourceFiles.ts`:
  - `export type MetadataSourceFileKind = 'configurationXml' | 'configDumpInfoXml' | 'metadataXml' | 'formDescriptor' | 'formBody' | 'templateDescriptor' | 'templateContent' | 'rightsXml' | 'commandInterfaceXml' | 'helpXml' | 'flowchartXml' | 'contentXml' | 'predefinedXml';`
  - `export type MetadataSourceListedFileKind = MetadataSourceFileKind | 'auxiliary';`
  - `export type MetadataSourceFileFormat = 'xml' | 'html' | 'text' | 'binary' | 'other';`
  - `export type MetadataSourceTextFormat = 'xml' | 'html' | 'text';`
  - `export type MetadataSourceEol = 'crlf' | 'lf' | 'cr' | 'mixed' | 'none';`
  - `export interface MetadataSourceNode { readonly canonicalPath: string; readonly configuration: string; readonly nodeKind: string; readonly label: string; readonly xmlPath?: string; readonly ownerObjectXmlPath?: string; readonly configXmlPath: string; }`
  - `export interface MetadataSourceFileEntry { readonly relativePath: string; readonly fileKind: MetadataSourceListedFileKind; readonly format: MetadataSourceFileFormat; readonly sizeBytes: number; readonly readable: boolean; }`
  - `export interface MetadataSourceFileListOptions { readonly offset?: number; readonly limit?: number; }`
  - `export interface MetadataSourceFileListResult { readonly configuration: string; readonly path: string; readonly files: readonly MetadataSourceFileEntry[]; readonly total: number; readonly offset: number; readonly limit: number; readonly truncated: boolean; readonly nextOffset?: number; }`
  - `export interface MetadataSourceFileReadOptions { readonly fileKind?: MetadataSourceFileKind; readonly relativePath?: string; readonly offset?: number; readonly limit?: number; }`
  - `export interface MetadataSourceFileReadResult { readonly configuration: string; readonly path: string; readonly fileKind: MetadataSourceListedFileKind; readonly relativePath: string; readonly format: MetadataSourceTextFormat; readonly sizeBytes: number; readonly hasBom: boolean; readonly eol: MetadataSourceEol; readonly totalLines: number; readonly offset: number; readonly limit: number; readonly returnedLines: number; readonly truncated: boolean; readonly byteTruncated: boolean; readonly nextOffset?: number; readonly content: string; }`
  - `export const METADATA_SOURCE_FILE_KINDS: readonly MetadataSourceFileKind[]` (используется в zod-enum и документации);
  - `export const DEFAULT_METADATA_FILE_LIMIT = 200; export const MAX_METADATA_FILE_LIMIT = 1000; export const MAX_METADATA_FILE_CONTENT_BYTES = 262144;`
  - `export class MetadataSourceFiles { list(node: MetadataSourceNode, options?: MetadataSourceFileListOptions): MetadataSourceFileListResult; read(node: MetadataSourceNode, options: MetadataSourceFileReadOptions): MetadataSourceFileReadResult; }`
- `src/ui/mcp/McpPathResolvers.ts`:
  - `export function resolveMetadataSourceNodeByCanonical(paths: McpMetadataPathService, canonical: string, configuration?: string): MetadataSourceNode;`
- `src/ui/mcp/registration/McpSourceFileTools.ts`:
  - `export function registerSourceFileTools(server: McpServer, deps: McpRegistrationDeps): void;`
- `src/ui/mcp/registration/McpRegistrationDeps.ts`:
  - в `McpRegistrationDeps` добавить `readonly sourceFiles: MetadataSourceFiles;`
- Точные контракты инструментов (для golden-каталога; тексты можно уточнить вместе с тестом):
  - `onecdev_list_metadata_files`: title `'Список файлов исходных метаданных'`; description
    `'Перечисляет реально существующие файлы исходных метаданных выбранного узла: XML объектов, дескрипторы и тела форм, дескрипторы и содержимое макетов, Rights.xml, CommandInterface.xml и вспомогательные XML. Возвращает относительные пути от корня конфигурации, вид файла, формат, размер и признак читаемости. Принимает канонический путь узла.'`;
    схема `z.object({ path: z.string(), configuration: z.string().optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() })`;
    `schemaKeys: { path: false, configuration: true, offset: true, limit: true }`.
  - `onecdev_read_metadata_file`: title `'Чтение файла исходных метаданных'`; description
    `'Возвращает сырой текст файла исходных метаданных узла по каноническому пути: XML объекта, дескриптор или тело формы, дескриптор или содержимое макета, Rights.xml, CommandInterface.xml, вспомогательный XML/HTML/TXT. Укажите ровно одно из fileKind (структурный вид файла) или relativePath (путь из onecdev_list_metadata_files). Поддерживает постраничное чтение по строкам (offset/limit), сообщает размер, BOM, EOL и признак усечения. Бинарные файлы и BSL-модули не читаются.'`;
    схема `z.object({ path: z.string(), configuration: z.string().optional(), fileKind: z.enum(METADATA_SOURCE_FILE_KINDS).optional(), relativePath: z.string().optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() })`;
    `schemaKeys: { path: false, configuration: true, fileKind: true, relativePath: true, offset: true, limit: true }`.

## Риски и ограничения

- **Дескриптор vs тело формы.** У узла `Form` `node.xmlPath` — XML объекта-владельца, у `CommonForm` —
  дескриптор; брать `node.xmlPath` как тело/дескриптор формы нельзя. Обязательные тесты на CF
  (`Справочники.Контрагенты.Форма.ФормаЭлемента`, `ОбщиеФормы.X`) и CFE (`ев_...` форма) проверяют
  содержимое `Form.xml`/дескриптора и совпадение с резолверами.
- **Макеты всех типов.** Учитывать глубокую/плоскую раскладку дескриптора (`Templates/X/X.xml` и
  `Templates/X.xml`, `CommonTemplates/X.xml`), `Template.txt`/`Template.bin`/`Ext/Template/<lang>.html`,
  отсутствие файла содержимого (ошибка с ожидаемым путём), отказ чтения `.bin`; не подменять `Template.xml`
  для `TextDocument`/`BinaryData`.
- **Подсистемы.** Не переиспользовать `resolveCommandInterfaceXmlByCanonical` как есть: его формула
  `dirname(xmlPath)/basename(xmlPath,'.xml')/Ext/CommandInterface.xml` на глубокой раскладке
  `Subsystems/X/X.xml` даёт лишний сегмент; новый сервис считает `homeDir` через `ObjectLocation`
  (`objectDir`) и даёт `Subsystems/X/Ext/CommandInterface.xml` в обеих раскладках. Существующий
  ресолвер в этой задаче не меняем (потенциальный отдельный фикс).
- **Внешние источники данных и вложенные структуры.** Дочерние `Tables/Cubes/...` не имеют канонических
  узлов в индексе; доступ к ним — через `list` корневого узла (`<homeDir>/**`) и `read` по
  `relativePath`; scope ограничивает область объекта, так что соседние объекты/конфигурации недоступны.
- **Границы ФС/симлинки/алиасы workspace.** Корень конфигурации может быть открыт через симлинк-путь;
  физический `realpath` корня используется для containment, поэтому alias-корень не ломает проверку;
  симлинки внутри области, ведущие за корень или на другой объект, отвергаются/пропускаются. Для
  Windows-тестов использовать junction (как в существующих suites) и `skip` только там, где создание
  ссылки невозможно.
- **Лимиты/производительность.** Полный обход `homeDir` для `total` ограничен размером объекта;
  корень конфигурации не обходит коллекции. `limit` (200/1000) и байтовый предел 256 KiB защищают ответ;
  одна гигантская строка обрезается с `byteTruncated=true` (её хвост не добирается — зафиксировать в
  docs/тесте). Чтение файла в память целиком допустимо для XML-выгрузки, но тест на обрезку обязателен.
- **BOM/EOL/строки.** `content` не содержит BOM, `hasBom` сообщает исходное наличие; EOL внутри `content`
  сохраняется побайтно (CRLF/LF/CR), `eol` — сводка; `totalLines` не считает фантомную строку после
  завершающего перевода; смешанные EOL дают `mixed`. Эти правила закрепить тестами на временных файлах,
  а не только на CRLF-фикстурах.
- **Безопасность.** Никаких абсолютных путей и `..`; `relativePath` нормализуется и проверяется против
  физического корня и физической области узла; `McpMetadataPathService.resolveObjectXmlPath` не
  используется. Ошибки не должны раскрывать содержимое вне области; `isError` формируется `gate.wrap`.
- **Golden/no-UI.** `mcpToolsCatalog.test.ts` сравнивает title/description/schemaKeys дословно, матрица
  no-UI — точные числа 69/139; обновлять их в том же этапе, что и регистрацию, иначе связанные тесты
  красные. `registerAllTools` mock-размер становится 125 (69 + 56 add-tools).
- **Покрытие 100%.** Ветви `list`/`read` (включая редкие ошибки applicability, отсутствие `homeDir`,
  симлинк-побег, NUL, пустой файл, offset за концом, byte boundary UTF-8) покрыть прямыми тестами;
  `/* c8 ignore */` — только с обоснованием для недостижимой defensive-ветки.
- **Границы слоёв.** Вся ФС-логика в `infra/fs/MetadataSourceFiles.ts` (без `vscode`); `ui/mcp/**`
  только адаптирует `MetadataNode` и регистрирует схемы; сервис не раздувать (>~500 строк — вынести
  разбор путей/области при необходимости), без `any`.

## Этапы

### Этап 1: Infra-сервис файлов исходных метаданных + резолвер узла

- файлы: `src/infra/fs/MetadataSourceFiles.ts` (новый), `src/ui/mcp/McpPathResolvers.ts`
  (`resolveMetadataSourceNodeByCanonical`), `src/test/suite/metadataSourceFiles.test.ts` (новый).
- тесты (фикстуры `example/2.21/src/cf` и `example/2.21/src/cfe/EVOLC` read-only + временные каталоги):
  - резолв `fileKind` для всех применимых узлов матрицы и ошибки неприменимости: корень CF/CFE
    (`Configuration.xml`, `ConfigDumpInfo.xml`), `Справочники.Контрагенты` (`metadataXml`), форма
    объекта `ФормаЭлемента` (дескриптор `Forms/ФормаЭлемента.xml`, тело `Ext/Form.xml`, не XML
    владельца), `ОбщиеФормы.*`, макет `Справочники.Контрагенты.Макет.ЗагрузкаИзФайла` и
    `Отчеты.Запасы.Макет.ОсновнаяСхемаКомпоновкиДанных`, `Роли.Администратор` (`metadataXml`,
    `rightsXml`), `Подсистема.Продажи` (в т.ч. вложенная `Розница`, ошибка отсутствующего
    `CommandInterface.xml`, успех на временной копии с `Ext/CommandInterface.xml`), встроенный дочерний
    узел (`Реквизит` → XML владельца), `Справочники.Валюты` (`helpXml` / `list` находит `Help.xml` и
    `Ext/Help/ru.html`); CFE-узел (`Роли.ев_ОсновнаяРоль`, `Справочники.ев_РабочийПроцесс`).
  - `templateContent` на временных макетах типов `SpreadsheetDocument`/`TextDocument`/`BinaryData`/
    `HTMLDocument` (выбор `.xml`/`.txt`/`.bin`, отказ бинарного, `HTML`-страница через `relativePath`).
  - `list`: области узлов (root = корневые файлы + `Ext/**` без `Catalogs/`; объект = `homeDir/**` +
    плоский дескриптор; форма/макет = home + дескриптор; inline-child = область владельца); сортировка,
    `total/offset/limit/truncated/nextOffset`, фильтр `.bsl` (разный регистр), пропуск симлинков,
    `format`/`readable` для xml/html/txt/bin/unknown, `auxiliary`-классификация, отсутствующий `homeDir`/
    дескриптор.
  - `read`: все `eol` (`crlf`,`lf`,`cr`,`mixed`,`none`), `hasBom` true/false, пустой файл, файл без
    переводов, файл с завершающим переводом, срез `offset/limit` с сохранением исходных EOL,
    `offset` за концом, `nextOffset`; байтовый лимит: многострочный файл меньше лимита, превышение на
    границе многобайтового UTF-8 символа, одна строка > лимита (`byteTruncated`);
  - отказы: оба/ни одного селектора; `relativePath` absolute/`..`/`\\`/диск/`NUL`/пустой/выход из
    области/выход из корня/симлинк-джанкшен наружу; `.bsl`; бинарный `.bin`; `.xml` с NUL; неподдерживаемое
    расширение; отсутствующий файл/каталог; `metadataXml` на форме/макете; `formBody` на объекте;
    `rightsXml` на объекте; `commandInterfaceXml` на роли; `metadataXml` на корне;
  - резолвер: несколько конфигураций без `configuration`/неизвестная `configuration`, отсутствие
    `xmlPath` у корня (stub `McpMetadataPathService`).
- готово, когда: новый suite зелёный, `npm run compile`, `npm run lint`; изменение ветвей нового кода
  покрыто 100% (прямой прогон/`coverage:changed`), существующие suites не затронуты (регистрации MCP
  ещё нет).

### Этап 2: MCP-регистрация, контракт инструментов, golden/no-UI/AI-каталоги

- файлы: `src/ui/mcp/registration/McpSourceFileTools.ts` (новый),
  `src/ui/mcp/registration/McpRegistrationDeps.ts`, `src/ui/mcp/V8McpServer.ts`,
  `src/infra/ai/AiMcpConfiguration.ts`, `src/test/suite/mcpSourceFileTools.test.ts` (новый),
  `src/test/suite/mcpToolsCatalog.test.ts`, `src/test/suite/mcpNoUiAudit.test.ts`,
  `src/test/suite/support/mcpNoUiScenarios.ts`,
  `src/test/suite/configurationOperationGuardCommands.test.ts` (если нужен литерал `deps`).
- изменения: зарегистрировать `onecdev_list_metadata_files` и `onecdev_read_metadata_file` через
  `gate.wrap`; `McpRegistrationDeps.sourceFiles`; записи `EXTENSION_MCP_TOOLS`; обновить счётчики и
  эталонные `title`/`description`/`schemaKeys` в `mcpToolsCatalog`; добавить `DIRECT_TOOL_NAMES` и
  success/error сценарии для обоих инструментов в no-UI матрицу и счётчики 69/139.
- тесты `mcpSourceFileTools.test.ts` (InMemoryTransport + реальный `MetadataTreeProvider` на
  копии/фикстуре CF и CFE): успешные вызовы `list`/`read` для объекта, формы, макета, роли, подсистемы,
  корня, вспомогательного `Help/ru.html` через `relativePath`; проверка JSON-полей и точного среза;
  `configuration: 'ТорговыйУчет'`/`'EVOLC'` и ошибка без `configuration` при двух корнях; отказы
  (`isError`): неканонический путь, отсутствующий узел, оба/ни одного селектора, traversal/absolute
  `relativePath`, `.bsl`, бинарник, неприменимый `fileKind`; проверка, что вызовы не меняют файлы
  (snapshot/`fs.statSync` mtime) и не вызывают UI; проверка наличия обоих имён в
  `EXTENSION_MCP_TOOLS` и zod-схемы (`schema.shape`/safeParse для required/optional).
- готово, когда: новые и все связанные suites (`mcpSourceFileTools`, `metadataSourceFiles`,
  `mcpToolsCatalog`, `mcpNoUiAudit`, `mcpFormPathResolvers`/`mcpMetadataPathService` при необходимости)
  зелёные, `npm run compile`, `npm run lint`, `coverage:changed` — 100% изменённых файлов.

### Этап 3: Документация контракта (documenter/implementer)

- файлы: `docs/mcp-paths.md` (§6 таблица: две строки инструментов; новый §6.8 «Файлы исходных
  метаданных»: матрица `path`→`fileKind`→файл, области `list`/`relativePath`, поля ответа, лимиты
  200/1000 и 256 KiB, BOM/EOL, запреты/безопасность, примеры вызова, явные не-цели BSL/write/search),
  `docs/recipes/mcp-server.md` (пункт «Изменение MCP-инструментов чтения файлов исходных метаданных»
  с файлами/тестами/доками), `docs/change-recipes.md` (описание сценария в строке `mcp-server.md`),
  `docs/architecture.md` (добавить `McpSourceFileTools` в перечень `ui/mcp/registration/*` и при
  необходимости `infra/fs/MetadataSourceFiles`).
- тесты: нерантайм-изменения; `qa-gate.sh` распознаёт docs-only как tests N/A; проверить ссылки/якоря
  и отсутствие расхождений с сигнатурами/схемой (сверить с `EXPECTED_TOOLS`).
- готово, когда: документация соответствует реализованному контракту, ссылки валидны, `npm run lint`
  зелёный; после последнего этапа — общий QA-гейт, `reviewer` (FULL/LARGE), затем PR.
