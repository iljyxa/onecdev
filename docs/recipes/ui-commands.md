# Рецепты: UI, команды, LSP, настройки

Часть справочника [«какие файлы трогать»](../change-recipes.md). Если требуется править сверх списка — задача решается в другом слое.

- **Новая команда:** класс в `ui/commands/...` с `readonly id` → регистрация в `CommandRegistry.registerAll` → `package.json → contributes.commands` → при меню узла `contributes.menus` c `when: viewItem =~ /…/` → при хоткее `contributes.keybindings`.
- **Новый потребитель пути формы** (MCP-инструмент или команда навигатора, которым нужно тело
  `Ext/Form.xml`, дескриптор формы или XML владельца по узлу дерева): только через
  `ui/tree/formNodePaths.ts` (`resolveObjectFormNodeParts`/`resolveFormBodyFromNode`) → арифметика путей —
  в `MetaPathResolver` (`resolveFormXmlByDescriptor`/`resolveChildFormDescriptor`/`resolveChildFormXml`;
  тело считается явно, не через `getObjectLocationFromXml` — его эвристика ломается на форме с именем
  `Forms`) → тело читается через `readFormXml`/`assertFormRootXml` (`infra/xml/form/FormShared.ts`) —
  guard по КОРНЕВОМУ элементу, а не по вхождению `<Form`. **`node.xmlPath` узла формы объекта — XML
  объекта-владельца** (адрес открытия по клику, его же читают панель свойств, гейт блокировок,
  заимствование CFE, декорации), трактовать его как путь формы нельзя: так `edit_form` писал правку поверх
  XML справочника. Тестовые узлы формы строить как продакшн-билдер (с `xmlPath` владельца). См.
  [metadata-navigator.md](../metadata-navigator.md#инвариант-узла-формы-xmlpath-принадлежит-владельцу).
- **Новый builder узла:** `ui/tree/nodeBuilders/<имя>.ts` → регистрация в диспетчере `metaObjectTreeBuilder.ts`. XML — только через `parseObjectXml`/`ObjectXmlReader`.
- **Новая декорация узла:** класс в `ui/tree/decorations/` (реализует `vscode.FileDecorationProvider`) → регистрация в `Container.wireTreeView` → суффикс `contextValue` — только в `TreeNode`.
- **Новый view/webview:** класс в `ui/views/<Имя>ViewProvider.ts` (без XML/FS) → данные готовит отдельный сервис → создание и команда открытия через `Container`.
- **Визуальный редактор MXL:** модель и операции — `domain/mxl/` (`MxlModel`, `MxlEditorProtocol`, `MxlEditOperations`, `MxlModelQueries`), XML — только в `infra/xml/mxl/` (`MxlXmlParser`/`MxlXmlRenderer`) и сервисе `MxlTemplateService.compile/decompile` (его же используют MCP `compile_mxl`/`decompile_mxl`); провайдер — `ui/views/mxl/MxlEditorViewProvider.ts`, разбор сообщений — `mxlEditorMessages.ts`, свойства ячейки — `infra/xml/mxl/MxlCellPropertySchema.ts` + `mxlPropertiesDto.ts` через общую схему `PropertySectionDto`; Vue — `src-ui/apps/mxl-editor/`; команда — `ui/commands/template/MxlEditorCommands.ts`. При изменении модели обновляйте `MxlEditorProtocol` и зеркало `src-ui/shared/types/mxlEditor.ts`. Подробности — [mxl-editor.md](../mxl-editor.md).
- **Новый сервис инфры:** класс в `infra/<подпапка>/<Имя>Service.ts` без `vscode`, `Logger` через конструктор → создать в `Container.bootstrap` → тест на пример из `example/`.
- **Новая возможность LSP:** completion/hover/diagnostics добавляются в `bsl-analyzer`, здесь проверяется интеграция `LspManager`. Резервные символы для Outline предоставляет `lsp/BslDocumentSymbolProvider`.
- **Новая настройка:** `package.json → contributes.configuration.properties` с префиксом `onecdev.<область>.<ключ>`, `description` на русском → читать только через `vscode.workspace.getConfiguration('onecdev')` в UI/Container → при рантайм-влиянии подписка на `onDidChangeConfiguration`.
- **Новый фильтр видимого дерева** (рядом с текстовым поиском и «изменённые и захваченные», #189): обход и
  копирование узлов — `ui/tree/TreeNodeFilters.ts`, включение — поле фильтра в `MetadataTreeProvider`
  (`getVisibleRoots` применяет фильтры по очереди: их пересечение); сопоставление узла с данными — в `infra/`
  строковыми операциями, без I/O на узел (запрет №11). Фильтр «изменённые и захваченные»: сканер хеш-кэша
  `infra/cache/UnloadedChangesScanner.ts` (async-снапшот через stat-индекс) → `infra/repository/WorkingSetIndex.ts`
  (ключ — полное имя единицы хранилища) → `ui/tree/WorkingSetFilterController.ts` (события файлов из watcher'а
  `Container`, `onDidChangeLocks`, полный пересчёт при `markConfigurationsClean` и событиях обновления
  хеш-кэша) → панель: request
  `toggleWorkingSetFilter` и поле состояния `workingSetFilter`. Кэш, созданный при первом открытии проекта,
  помечается отдельно и не служит эталоном для фильтра до операции с базой.
- **Новый watcher:** `FileSystemWatcher` — только в `Container` или `ui/support/`; обработчик делегирует в сервис.

- **Открытие BSL-модулей:** только реальные `file://` документы (виртуальная схема `onec://` удалена).
  Readonly модуля — через `ui/readonly/BslReadonlyGuard.ts`; readonly по захвату хранилища —
  `EditorReadonlyController` (`ui/readonly/EditorReadonlyController.ts`). Обе точки применяют переход к
  уже открытому ресурсу через общий адаптер `ui/readonly/sessionReadonly.ts`
  (`collectOpenTabs`/`runWithResourceActive`) и выбор маршрута `ui/readonly/readonlyTabSelection.ts`
  (`selectReadonlyApplyRoute`) — readonly-команда VS Code действует только на правую (основную) сторону
  активного редактора, поэтому левая file:-сторона diff переключается через временную вкладку.
