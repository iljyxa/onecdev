# Редактор конфигураций (onecdev)

## Назначение

Отображает структуру конфигураций и расширений 1С (XML-выгрузка) в виде дерева в Activity Bar VSCode. Поддерживает CF (основная конфигурация) и CFE (расширение).

Связанные модули: `MetadataTreeProvider.ts`, `MetadataNode.ts`, `MetadataGroups.ts`, `CommandRegistry.ts`, `ConfigFinder.ts`, `ModulePathResolver.ts`, `nodes/`.

## Внешние обработки и отчёты

Команда `onecdev.externalObject.import` принимает корневой файл иерархической XML-выгрузки или EPF/ERF. Для двоичных файлов Конфигуратор выполняет `CREATEINFOBASE` и `/DumpExternalDataProcessorOrReportToFiles` во временном каталоге. Подключение проекта к базе не требуется.

Например, для обработки «Сверка» расширение копирует дескриптор в `src/epf/Сверка/Сверка.xml`, а модуль в `src/epf/Сверка/Сверка/Ext/ObjectModule.bsl`. Для отчётов используется `src/erf`. Имя берётся из XML. Перед записью комплект проходит проверку в отдельном каталоге. Символические ссылки внутри исходников запрещены.

При открытии проекта, обновлении навигатора и после импорта `discoverExternalObjects` асинхронно собирает список файлов. `externalRoots` строит группы из этого списка отдельно от `ConfigEntry`. Пустые группы скрыты. Файлы подписаны путями относительно каталога объекта. Чтобы добавить заготовку, созданную командами EPF или ERF вне проекта, выберите её XML в команде импорта.

## Поиск конфигураций (ConfigFinder)

`findConfigurations(rootDir)` рекурсивно (до 10 уровней) обходит файловую систему воркспейса, пропуская `node_modules`, `.git`, `.cursor`, `dist`, `out`.

При нахождении `Configuration.xml` читает **первые 8 КБ** и определяет тип:
- `cfe` — если присутствует тег `<ConfigurationExtensionPurpose>`
- `cf` — во всех остальных случаях

Внутрь найденной конфигурации рекурсия не заходит — это предотвращает обнаружение вложенных Configuration.xml внутри самой конфигурации.

Результат — массив `ConfigEntry[]`:
```typescript
interface ConfigEntry {
  rootPath: string;   // абсолютный путь к каталогу с Configuration.xml
  kind: 'cf' | 'cfe';
}
```

## Дерево узлов (MetadataTreeProvider)

Реализует `vscode.TreeDataProvider<MetadataNode>`. Стратегия — **полностью ленивая загрузка**: каждый узел хранит `childrenLoader: () => MetadataNode[]`, который вычисляется только при раскрытии узла в UI.

### Иерархия дерева

```
Конфигурация (configuration / extension)
  └── Общие (group-common)
  │     ├── Подсистемы (Subsystem)
  │     ├── Общие модули (CommonModule)
  │     ├── Роли (Role)
  │     └── ... (16 подгрупп из COMMON_SUBGROUPS)
  └── Справочники (group-type)
  │     ├── МойСправочник (Catalog)
  │     │     ├── Реквизиты (group-type)
  │     │     │     └── Наименование (Attribute)
  │     │     ├── Табличные части (group-type)
  │     │     │     └── МояТЧ (TabularSection)
  │     │     │           └── Колонка (Column)
  │     │     ├── Формы (group-type)
  │     │     │     └── ФормаЭлемента (Form)
  │     │     └── ...
  │     └── ...
  └── Документы / Регистры / ...
```

### Синонимы объектов (ленивые)

Синоним каждого объекта загружается из его XML только при первом обращении через `Object.defineProperty` с getter:

```typescript
Object.defineProperty(node, 'tooltip', {
  get: getSynonym,   // читает XML и кэширует результат в cachedSynonym
  enumerable: true,
  configurable: true,
});
```

### OWN / BORROWED (для расширений CFE)

Для узлов расширения определяется признак заимствования по `namePrefix` из `Configuration.xml`:
- `OWN` (`[свой]`) — имя объекта начинается с `namePrefix`
- `BORROWED` (`[заим.]`) — имя не начинается с `namePrefix` (объект заимствован из основной конфигурации)

## Тип узла (MetadataNode)

```typescript
class MetadataNode extends vscode.TreeItem {
  nodeKind: NodeKind;           // ~50 литеральных типов
  xmlPath?: string;             // путь к XML-файлу объекта
  childrenLoader?: () => MetadataNode[];
  ownershipTag?: 'OWN' | 'BORROWED';
}
```

`contextValue` = `nodeKind` или `nodeKind-hasXml` (суффикс `-hasXml` добавляется при наличии `xmlPath`). Доступность команд меню навигатора вычисляет `collectNodeActions`.

### Контекстное меню объектов

«Свойства» расположены в конце меню объекта после разделителя. Действия «Захватить в хранилище»,
«Поместить в хранилище» и «Освободить в хранилище» находятся на верхнем уровне, а «Получить»,
«Получить версию…» и «История» — в подменю «Другие операции хранилища». Меню форм открывает
VS Code и применяет команды к форме под правым кликом. В меню остальных объектов подменю
раскрывается под своим пунктом, если в панели не хватает места для раскрытия сбоку.

При подключённом хранилище команда «Добавить» для группы объектов верхнего уровня доступна после
захвата корня соответствующей конфигурации или расширения текущим пользователем. Для команды «Удалить»
также нужен захват самого объекта. Прямые вызовы команд навигатора и инструментов MCP проверяют захват
перед записью. Для изменения состава дочерних элементов действует проверка захвата их владельца.

### Инвариант узла формы: `xmlPath` принадлежит владельцу

У узла формы **объекта** (`nodeKind === 'Form'`, `Справочники.X.Форма.Y`) `xmlPath` — это XML
**объекта-владельца** (`Catalogs/X.xml`), а не путь формы. Так задумано: `resolveLeafXmlPath`
(`ui/tree/nodeBuilders/metaObjectTreeBuilder.ts`, симметрично `infra/cache/MetadataCache.ts`) задаёт адрес
открытия по клику, и то же поле читают панель свойств (`PropertiesTargetResolver`), гейт блокировок
(`McpMutationGate`), заимствование в CFE и декорации. Смена контракта затронула бы шесть потребителей поля (перечислены основные).
У общей формы (`nodeKind === 'CommonForm'`) `xmlPath` — дескриптор `CommonForms/X.xml`, поэтому на ней
ошибочная трактовка «работала», и дефект выглядел плавающим.

Следствие: поле по названию «лжёт», поэтому **адрес самой формы обязан выводиться арифметикой, а не
читаться из `xmlPath`**. Единая точка — `ui/tree/formNodePaths.ts`
(`resolveObjectFormNodeParts` → XML владельца + имя формы, `resolveFormBodyFromNode` → тело
`…/Ext/Form.xml`), внутри — `MetaPathResolver.resolveChildFormXml`/`resolveChildFormDescriptor`/
`resolveFormXmlByDescriptor`. Модуль лежит в `ui/tree/`, а не в `ui/mcp/`: MCP-инструменты и команды
навигатора (`onecdev.form.info`/`validate`/`remove`) — равноправные потребители дерева, адаптер в одном
из них связал бы их между собой.

**Новый потребитель, которому нужен путь формы** (тело, дескриптор, каталог формы), обязан идти через
этот адаптер. Трактовка `node.xmlPath` узла формы как пути формы воспроизводит исходный дефект: до
исправления `validate_form` давал ложное «AutoCommandBar element missing» (разбирал XML справочника как
форму), `compile_form` строил `Catalogs/X.xml/Ext/Form.xml` и падал на ENOTDIR (и для общей формы тоже),
а `edit_form` **писал правку формы поверх XML объекта метаданных**. Вторая линия защиты — guard по
корневому элементу в `infra/xml/form/FormShared.ts` (см.
[mcp-paths.md](./mcp-paths.md#формы-тело-и-дескриптор)).

Тестовая ловушка: фикстура узла формы должна строиться так же, как продакшн-билдер — с `xmlPath`
владельца. Прежняя фикстура в `mcpToolsCatalog.test.ts` вела `xmlPath` прямо на `Ext/Form.xml`, чего
билдер не делает никогда, — `edit_form` был зелёным в тестах и разрушающим в жизни. Тест на контракт
узла — `formNodeContract.test.ts`.

## Дескриптор-ориентированная архитектура (nodes/)

Каждый тип узла описан отдельным файлом-дескриптором `NodeDescriptor`:

```typescript
interface NodeDescriptor {
  icon: string;                         // имя SVG-иконки
  folderName?: string;                  // папка в выгрузке (Catalogs, Documents, ...)
  children?: ReadonlyArray<ChildTag>;   // допустимые дочерние теги XML
  singleClickCommand?: CommandId;       // команда при одиночном клике
}
```

`MetadataTreeProvider` использует дескрипторы через `getNodeDescriptor(kind)` — реестр `NODE_DESCRIPTORS` в `nodes/index.ts`. Никаких `switch/case` по типу узла в провайдере нет.

### Дочерние теги (ChildTag / CHILD_TAG_CONFIG)

Конфигурация в `_types.ts`:

| ChildTag | XML-тег | Метка группы | NodeKind |
|---|---|---|---|
| `Attribute` | `Attribute` | Реквизиты | `Attribute` |
| `TabularSection` | `TabularSection` | Табличные части | `TabularSection` |
| `Form` | `Form` | Формы | `Form` |
| `Command` | `Command` | Команды | `Command` |
| `Template` | `Template` | Макеты | `Template` |
| `Dimension` | `Dimension` | Измерения | `Dimension` |
| `Resource` | `Resource` | Ресурсы | `Resource` |
| `EnumValue` | `EnumValue` | Значения | `EnumValue` |
| `URLTemplate` | `URLTemplate` | URL-шаблоны | `URLTemplate` |
| `Method` | `Method` | Методы | `Method` |

### Контейнерные дочерние узлы: ТЧ→Колонка и HTTPСервис→URLШаблон→Метод

У части дочерних типов есть собственные вложенные листья — контейнерный узел
хранит список своих детей, а не только простое значение. Первый прецедент —
табличная часть с колонками, второй — HTTP-сервис с трёхуровневой
вложенностью `HTTPService → URLTemplate → Method`: `URLTemplate` — контейнер
(со своими свойствами `Template`), `Method` — его лист (`HTTPMethod`,
`Handler`).

Оба прецедента переиспользуют один и тот же слот `MetaChild.columns`
(`domain/MetaObject.ts`): для ТЧ там лежат колонки (`Attribute`), для
`URLTemplate` — методы (`Method`). Узел дерева для контейнера строится
**симметрично в двух источниках**:
- `infra/cache/MetadataCache.ts` собирает дочерние элементы из XML, а `MetadataCacheFormat.ts`
  восстанавливает контекст контейнера для основного UI (webview `UniversalPanelViewProvider`);
- `ui/tree/nodeBuilders/metaObjectTreeBuilder.ts` — те же билдеры для нативного
  `TreeView` и панели свойств.

Имя родителя-контейнера при обращении к листу передаётся отдельным
параллельным полем контекста — `tabularSectionName` у колонки, `urlTemplateName`
у метода (`ui/tree/TreeNodeModel.ts`, `domain/CanonicalNames.ts`). Это
осознанное дублирование одного и того же смыслового слота под разные
контейнеры, а не переименование существующего поля и не новый параллельный
реестр типов (см. запрет №2 в `CLAUDE.md`).

Полный канон путей `HTTPСервисы.X.URLШаблон.T[.Метод.M]` и состав
MCP-инструментов `onecdev_add_url_template`/`onecdev_add_method` — в
[mcp-paths.md](./mcp-paths.md).

## Команды навигатора (CommandRegistry)

Основные команды:

| Команда | Описание | Когда доступна |
|---|---|---|
| `onecdev.revealActiveModule` | Показать объект активного модуля в навигаторе | Палитра команд и настраиваемое сочетание клавиш |
| `onecdev.refresh` | Обновить дерево | Всегда (toolbar) |
| `onecdev.openXmlFile` | Открыть XML объекта | `.*-hasXml$` |
| `onecdev.openObjectModule` | Открыть модуль объекта | Catalog, Document, ... |
| `onecdev.openManagerModule` | Открыть модуль менеджера | Catalog, Document, Enum, ... |
| `onecdev.openConstantModule` | Открыть модуль константы | `Constant-hasXml` |
| `onecdev.openFormModule` | Открыть модуль формы | CommonForm, Form |
| `onecdev.openCommandModule` | Открыть модуль команды | CommonCommand, Command |
| `onecdev.openServiceModule` | Открыть модуль сервиса | WebService, HTTPService |
| `onecdev.openCommonModuleCode` | Открыть модуль | `CommonModule-hasXml` |

`Container` отслеживает создание, изменение и удаление `Configuration.xml`. При ручном обновлении
навигатор показывает подготовку кэшей и перестроение дерева. Пока [идёт подготовка](./architecture.md#прогресс-длительных-операций),
доступно предыдущее дерево. Новый набор корней публикуется целиком.

Команда показа открывает навигатор, раскрывает путь к объекту активного BSL-модуля и прокручивает дерево до узла. Активная вкладка и позиция курсора сохраняются. Для модуля формы выделяется узел формы. Поиск и фильтр «Только изменённые и захваченные» действуют и при показе из редактора. Если они скрывают узел, команда сообщает об этом.

Настройка `onecdev.navigator.autoReveal` по умолчанию выключена. При её включении переключение на BSL-модуль выделяет узел с сохранением фокуса редактора. Если навигатор скрыт, выделение видно при следующем открытии панели.

### Фильтр «Только изменённые и захваченные»

При включении фильтра дерево сразу показывает собственные захваты из локального кэша. Статус
над деревом виден даже при пустом списке. Например, «Фильтр: подсчёт изменений… · конфигураций 1 из 3 ·
файлов 824 · 2 с» показывает число завершённых проверок конфигураций, общее число проверенных файлов
и время обхода. Учитываются и файлы, для которых подошёл сохранённый хеш. Захваты и снятие захватов
отражаются в дереве во время подсчёта. По его завершении к захватам добавляются объекты с изменениями,
не загруженными в базу. Повторный запуск сбрасывает счётчики. Точечный пересчёт после сохранения
файла проходит без уведомлений. После загрузки в базу активный фильтр сразу начинает пересчёт по
обновлённому эталону. Объект, с которого снят захват при помещении и у которого нет незагруженных
изменений, исчезает из дерева по завершении пересчёта автоматически.
Если обход выгрузки завершился с ошибкой, захваченные объекты остаются видны, а статус предупреждает,
что список изменений может быть неполным.

## Резолвинг путей к BSL-модулям (ModulePathResolver)

`getObjectLocationFromXml(xmlPath)` определяет структуру выгрузки по пути XML:

- **Глубокая структура**: `<Root>/<Folder>/<Name>/<Name>.xml` → `objectDir = <Root>/<Folder>/<Name>`
- **Плоская структура**: `<Root>/<Folder>/<Name>.xml` → `objectDir = <Root>/<Folder>/<Name>`

Все функции используют `firstExisting(candidates)` — возвращает первый существующий путь из списка:

| Функция | Путь |
|---|---|
| `getObjectModulePath` | `{objectDir}/Ext/ObjectModule.bsl` |
| `getManagerModulePath` | `{objectDir}/Ext/ManagerModule.bsl` |
| `getConstantModulePath` | `{objectDir}/Ext/ValueManagerModule.bsl` |
| `getServiceModulePath` | `{objectDir}/Ext/Module.bsl` |
| `getCommonFormModulePath` | `{objectDir}/Ext/Form/Module.bsl` |
| `getCommonCommandModulePath` | `{objectDir}/Ext/CommandModule.bsl` |
| `getCommonModuleCodePath` | `{objectDir}/Ext/Module.bsl` |
| `getFormModulePathForChild` | `{objectDir}/Forms/{name}/Ext/Form/Module.bsl` |
| `resolveChildFormXml` (тело формы) | `{objectDir}/Forms/{name}/Ext/Form.xml` |
| `resolveChildFormDescriptor` | `{objectDir}/Forms/{name}.xml` |
| `resolveFormXmlByDescriptor` | `<dir>/<имя>/Ext/Form.xml` по `<dir>/<имя>.xml` |
| `getCommandModulePathForChild` | `{objectDir}/Commands/{name}/Ext/CommandModule.bsl` |

`resolveObjectXmlPath(configRoot, objectType, objectName)` находит XML объекта: сначала пробует глубокую структуру, затем плоскую.

Сам поиск «глубокая форма → плоская форма» — не логика `MetaPathResolver`, а отдельная функция
`findObjectXmlInFolder(configRoot, folderName, objectName)` в `infra/fs/ObjectLocation.ts`: сначала
`<configRoot>/<folderName>/<objectName>/<objectName>.xml`, при отсутствии —
`<configRoot>/<folderName>/<objectName>.xml`, иначе `null`. Имя папки категории вычисляет вызывающий
код (обычно `getMetaFolder(kind)` из `META_TYPES`), у самой функции своего словаря «тип → папка» нет —
поэтому ей может пользоваться и код, не привязанный к реестру типов. Её вызывают:
`MetaPathResolver.resolveXml` (резолвинг XML объекта по типу и имени), `RepositoryService.
resolveOwnerObjectXmlPath` (поиск владельца для проверки захвата хранилища), `SupportInfoService.
resolveOwnerXml` (поиск владельца для режима поддержки BSL-модуля, см.
[bsl-language-support.md](./bsl-language-support.md#определение-режима-поддержки-bsl-модуля)),
`MetadataCache` и `SubsystemXmlService` (XML корневых подсистем в `Subsystems/` и вложенных — в
`Subsystems/` «дома» родителя) и `ConfigurationValidationService` (проверка, что у каждого объекта
из `ChildObjects` есть XML; здесь важен только факт наличия, поэтому приоритет раскладок на результат
не влияет).

## Readonly файлов при захвате в хранилище

Файлы объектов проекта, подключённого к хранилищу, редактируемы только если объект захвачен и режим
поддержки разрешает правку (`RepositoryService.isEditRestricted` + `SupportInfoService`). Захват
проверяется на уровне **единицы хранилища**: форма, макет, перерасчёт, таблица/куб внешнего источника и
вложенная подсистема — отдельные объекты хранилища. Поэтому при нерекурсивном захвате справочника файлы
его форм и макетов остаются только для чтения, при рекурсивном — становятся редактируемыми; команды
объекта (`Commands/**`) входят в сам объект.

Значок узла и признак редактируемости содержимого формы/макета (дерево, панель свойств,
`set_property_by_path`/`set_type`/`compile_form`/`edit_form` и другие MCP-инструменты содержимого)
считаются по захвату САМОЙ единицы, а не владельца — см.
[repository-file-sync.md](./repository-file-sync.md#readonly). Добавление/удаление/переименование формы
по-прежнему проверяется по владельцу — это изменение его состава.

После захвата и отмены захвата `EditorReadonlyController` (`ui/readonly/`) переключает readonly уже
открытых вкладок (в том числе правой стороны диффа) без переоткрытия: видимые — сразу, скрытые — при
активации; несохранённый документ становится readonly только после сохранения или отката правок. `files.readonlyInclude` соблюдается (снятие readonly идёт командой `reset…ReadonlyInSession`).
Старые записи `state.json` без режима захвата делают редактируемыми и файлы подчинённых, как до issue #1.
Подробно — [repository-file-sync.md](./repository-file-sync.md#readonly).

## Известные ограничения

Поиск XML объекта «глубокая форма → плоская форма» ещё не везде сведён к `findObjectXmlInFolder`.
Собственные копии этой логики остаются в `infra/cfe/CfeBorrowService.ts` (`resolveSourceXml`),
`infra/xml/SubsystemToolsService.ts` (проверка и чтение дочерних подсистем; при чтении, если нет
глубокой формы, берётся плоская без проверки её существования), `infra/xml/MetadataXmlRemover.ts`
(проверка наличия XML), `infra/cache/MetadataCache.ts` (XML макета в `Templates/`) и
`ui/tree/nodeBuilders/*`. Отдельно — `infra/xml/ExchangePlanContentService.ts`
(`resolveExchangePlanXml`): он проверяет раскладки в обратном порядке, сначала плоскую, поэтому при
одновременном наличии обоих файлов его результат расходится с `findObjectXmlInFolder`. При изменении
порядка/правил поиска в `findObjectXmlInFolder` эти места нужно проверять отдельно.

## Иконки (nodes/presentation/)

`getIconUris(nodeKind, ownershipTag, extensionUri)` возвращает пару URI для светлой и тёмной темы. Для заимствованных объектов (`BORROWED`) добавляет суффикс `-borrowed` к имени иконки.

`getIconName(kind)` в `iconMap.ts` читает `descriptor.icon` и возвращает имя SVG-файла. Иконки хранятся в `src/icons/light/` и `src/icons/dark/`.

## Панель свойств: где живёт порядок ключей и секция «Формы»

Порядок и состав ключей свойств корневого объекта в панели задаёт `ui/views/properties/propertyKeyOrder.ts`
(`getRootPropertyKeyOrder(rootMetaKind)`). В `infra/xml/PropertySchema.ts` хранятся подписи
(`PROPERTY_TITLE_RU`), варианты выбора (`ENUM_OPTIONS`), классификация тегов по типу значения
и ключи свойств выбора форм (`FORM_PROPERTY_KEYS_BY_KIND`).
Состав свойств стандартного реквизита берётся из шаблонов ruleset через `standardAttributePropertyKeys`.

Секция «Формы» (контрол выбора формы `PropertyFormsSection.vue`) показывается у всех видов, у которых по
эталону есть свойства форм: справочник, план видов характеристик, документ, обработка, отчёт, регистры (сведений, накопления,
бухгалтерии, расчёта), перечисление, план обмена, бизнес-процесс, задача, планы счетов и видов расчёта,
журнал документов, критерий отбора, хранилище настроек, константа, а также корень конфигурации и
расширения. Состав ключей по виду — `FORM_PROPERTY_KEYS_BY_KIND` (`infra/xml/PropertySchema.ts`), методика
снятия и оговорка про виды без экземпляров в эталоне —
[xml-format-rulesets.md](./xml-format-rulesets.md#свойства-выбора-форм-по-виду-метаданных). Секцию
проставляет `applyFormPropertySection` по `isFormPropertyKey`; заголовок — константа
`FORM_PROPERTY_SECTION` (`propertyKeyOrder.ts`), с которой webview сравнивает
`card.section.title` (`src-ui/apps/properties/views/PropertiesView.vue`). Литерал `'Формы'`
в расширении не дублируется — его стережёт `formSectionContract.test.ts`.

В панели свойств наведите указатель на значок рядом с названием поля или перейдите к значку клавишей
Tab. Подсказка показывает ключ свойства и доступные пояснения, в том числе о наследовании и
собственном ограничении на запись. Escape закрывает подсказку. В группах и в алфавитном списке
блокировка всего объекта по поддержке или хранилищу отображается в заголовке панели.

## Отдельно: панель «Изменения метаданных»

Рядом с навигатором в том же контейнере активности `onecdev` есть независимая webview-панель
`onecdevChanges` — семантический `git status` в терминах объектов метаданных (stage/unstage/discard/
commit/diff). Она держит свою модель данных изменений (`ChangesModel` из `infra/git/*`, а не
`MetadataCache`), но её дерево **повторяет навигаторную иерархию** этой панели, обрезанную только до
изменённых объектов и их предков: `MetadataChangesViewProvider` для каждого изменённого объекта находит
его узел в `MetadataTreeProvider` (`findNode` по `nodeKind`+`textLabel`) и поднимается `getParent` до
корня конфигурации, собирая реальную цепочку групп (`Общее → Общие модули → ...`, `Справочники → ...` и
т.д.); для удалённых объектов (уже отсутствующих в дереве) цепочка синтезируется из `META_TYPES`. Секция
«Прочие» (файлы вне структуры выгрузки) исключение — она остаётся плоской, у таких файлов нет
владеющего объекта. Переиспользуется и сам Vue-компонент дерева
(`src-ui/shared/components/tree/UniversalTree*.vue`), что и у `UniversalPanelViewProvider`.
Подробности, включая ограничения синтеза для удалённых объектов и производительность поиска узла, — в
[git-metadata-changes.md](./git-metadata-changes.md#известные-ограничения).

## Дисковый кэш дерева

Снимок `.onecdev/meta/<hash>.json` версии 18 хранит пути XML относительно корня выгрузки
с разделителем `/`. Для плоского объекта снимок также фиксирует наличие соседнего каталога.
При построении из XML и при чтении снимка один конструктор восстанавливает абсолютные пути,
git-декорации, цели добавления и контекст владельца. Раскрытие ветки использует дерево в памяти.
При смене версии схемы или отпечатка выгрузки расширение пересобирает снимок из XML.
