# Визуальный редактор табличных документов MXL

Редактор открывает `Ext/Template.xml` табличного макета в webview и сохраняет его через
`MxlTemplateService` — тот же сервис, что используют MCP-инструменты `onecdev_compile_mxl` и
`onecdev_decompile_mxl`. Модель редактора и MCP-DSL не расходятся: в основе лежит общая
каноническая модель `MxlDefinition` (`sheet` + `areas` + палитры).

## Открытие

- Щелчок по узлу `Template`/`CommonTemplate` с типом `SpreadsheetDocument` в навигаторе открывает
  редактор (`MetadataCache` → `singleClickAction: 'openMxlEditor'` → команда `onecdev.mxl.openEditor`).
- В контекстном меню узла макета есть пункт **Открыть MXL-макет**.
- Команда **MXL: открыть визуальный редактор** проверяет тип макета; для остальных типов выводится
  предупреждение.
- Внешний вид и команды: `src/ui/commands/template/MxlEditorCommands.ts`, `src/ui/views/mxl/MxlEditorViewProvider.ts`.

## Модель и операции

- `domain/mxl/MxlModel.ts` — типы `MxlDefinition`, `MxlSheetRowDefinition`, `MxlAreaDefinition`,
  стилей и шрифтов. Поля `styles.color`/`backColor`, `valign: top|center|bottom`, `areas[].type`
  (`Rows`/`Columns`/`Rectangle`) и координаты совместимы с legacy-формой `areas[].rows`.
- `domain/mxl/MxlEditOperations.ts` — чистые операции: текст и свойства ячейки, объединение и
  разъединение, ширина колонок, высота строк, добавление/удаление строк, добавление/изменение/удаление
  областей. `prepareEditorDefinition` приводит legacy-DSL и `sheet` к каноническому виду.
- `domain/mxl/MxlModelQueries.ts` — поиск ячейки, сбор параметров/деталей и DTO областей (координаты
  областей в XML/Rectangle — с нуля).
- `domain/mxl/MxlEditorProtocol.ts` — протокол webview ↔ extension host и DTO состояния; зеркало
  типов для Vue — `src-ui/shared/types/mxlEditor.ts`.

## Webview

`src-ui/apps/mxl-editor/MxlEditorApp.vue` рисует сетку с виртуальной отрисовкой по видимой области
прокрутки. `domain/mxl/MxlEditorGrid.ts` строит геометрию строк/колонок и плейсхолдеры для всех
видимых ячеек, включая пустые строки и новые строки после `addRow`; объединённые ячейки рисуются
одним прямоугольником. Якоря merge с `rowspan` индексируются при сборке раскладки по покрываемым
строкам, поэтому при прокрутке находятся и те, что начались выше окна, а покрытие считается только
в окрестности видимых строк/колонок без полного сканирования листа. Редактор поддерживает редактирование текста двойным щелчком, панель свойств
ячейки (строится хостом из `MXL_CELL_PROPERTY_SCHEMA` через общую схему `PropertySectionDto`),
панели областей и параметров, отмену/повтор, сохранение и перезагрузку. XML-логики в webview нет:
`domain/mxl/MxlEditorClient.ts` один раз отправляет `ready` и остальные операции (`selectCell`,
`edit`, `undo`, `redo`, `save`, `reload`) с `sessionId`, а хост возвращает новое состояние и статус.

## Сохранение и сохранность XML

`MxlTemplateService.compile` вызывает `renderMxlXml` (`infra/xml/mxl/MxlXmlRenderer.ts` — фасад;
точечная правка вынесена в `MxlXmlPatcher` и `MxlXmlBlocks`, генерация новых блоков/документа — в
`MxlXmlBlocksGenerator`, палитры — в `MxlXmlPaletteRegistry`, сравнение моделей — в `MxlModelComparison`):
- для существующего файла правится только изменившееся: BOM, EOL, незнакомые top-level-узлы,
  `drawing`/`ext`, неизменённые строки и прежние записи палитр сохраняются; при отсутствии правок
  возвращается исходный текст байт-в-байт;
- в изменённой строке патчатся только затронутые ячейки/узлы: соседние ячейки, их `v8:item` других
  языков, незнакомые дочерние узлы и атрибуты `<rowsItem>/<row>/<c>`, а также нетекстовое `<tl>`
  (например, картинки) сохраняются;
- новые палитры/строки дописываются, изменённые записи палитр заменяются на месте;
- новый файл создаётся через `writeNewExportFile`.

После записи провайдер вызывает `MxlTemplateService.validate` (структурная проверка, аналогичная
`validate_mxl`) и показывает ошибки/предупреждения в webview. Изменения помечают конфигурацию
изменённой (`afterMutation`) и подавляют лишнюю перезагрузку watcher'ом. В multi-root провайдер
разрешает проект-владельца макета по пути дескриптора (`WorkspaceProjects.ownerOf`), поэтому
блокировки поддержки/хранилища, запись и пометка изменений относятся к нужному проекту.

## Ограничения записи

- Поддержка: `SupportInfoService.isLocked` / `hasChangesForbidden` → причина `support` или
  `supportChangesForbidden`; хранилище: `RepositoryService.isEditRestricted` → `repository`.
  В readonly-режиме операции редактирования и сохранение отклоняются (и в UI, и на хосте).
- Внешнее изменение файла (watcher `onSourceFileChanged` или несовпадение текста на диске при
  сохранении) блокирует запись до перезагрузки (`reload`). Удалённый файл также блокирует сохранение.

## Тесты и фикстуры

- `src/test/fixtures/mxl/rich-2.20.xml` (BOM + CRLF, `drawing`/`ext`, merged-ячейки) и
  `rich-2.21.xml` (BOM + LF) — реальные структуры форматов.
- `src/test/suite/mxlXmlModel.test.ts` — разбор/сборка, byte-equal roundtrip, сохранение
  BOM/EOL/незнакомых узлов, реальный `example/2.20`, DSL-схема, resolve путей.
- `src/test/suite/mxlEditOperations.test.ts`, `mxlEditorUiModel.test.ts`,
  `mxlEditorViewProvider.test.ts`, `mxlEditorCommand.test.ts` — операции, протокол, панель свойств,
  геометрия/виртуализация сетки (включая прокрутку с глубоким `rowspan` и отсутствие полного
  сканирования), ready-поток клиента, сценарии провайдера с fake-webview (включая
  multi-root выбор проекта), команда и контекстное меню.
- `src/test/e2e/mxlEditor.e2e.ts` — реальный E2E-тест в Extension Host с DOM webview через CDP:
  открытие макета, отрисовка сетки и пустых ячеек, редактирование двойным щелчком, добавление
  строки, сохранение и проверка записанного `Template.xml`. Запускается в `npm run test:e2e`:
  `runE2ETests` выделяет свободный порт `--remote-debugging-port` и передаёт его тесту; подключение
  к webview использует встроенные `fetch`/`WebSocket` Node без новых зависимостей.
