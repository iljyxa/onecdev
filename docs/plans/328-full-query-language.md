# План: Полная поддержка языка запросов 1С в конструкторе запросов (#328)

## Критерии приёмки

- Конструктор открывает, разбирает, редактирует и генерирует все статические конструкции языка запросов 1С:
  пакеты и временные таблицы (`;`, `ПОМЕСТИТЬ`/`INTO`, `УНИЧТОЖИТЬ`/`DROP`, ВТ как источники), полный синтаксис
  одиночного запроса и ветвей (`РАЗЛИЧНЫЕ`, `ПЕРВЫЕ`, все соединения, несколько и вложенные источники,
  подзапросы, `ГДЕ`, `СГРУППИРОВАТЬ ПО`, `ИМЕЮЩИЕ`, `УПОРЯДОЧИТЬ ПО`, `АВТОУПОРЯДОЧИВАНИЕ`,
  `ИТОГИ ... ПО ...` с `ТОЛЬКО ИЕРАРХИЯ`, `ОБЪЕДИНИТЬ`/`ОБЪЕДИНИТЬ ВСЕ`), все выражения, виртуальные
  таблицы и табличные функции, строчные комментарии `//` (блочных комментариев в языке запросов 1С нет),
  русские и английские ключевые слова.
- Для корпуса реальных запросов выполняется: `parseQueryDocument` → `generateQueryDocument` →
  `parseQueryDocument` даёт структурно равный `QueryDocument`; повторная генерация идемпотентна
  (`generate(parse(generate(x))) === generate(x)`). Все комментарии исходника сохраняются в модели и
  присутствуют в сгенерированном тексте в исходном порядке и написании.
- Бывшие намеренные отказы (`Временные таблицы (ПОМЕСТИТЬ) не поддерживаются`, `Комментарии ... не
  поддерживаются`, `Ограничение ПЕРВЫЕ ...`, `Объединения ...`, `Итоги ...`, `Вложенные запросы ...`,
  `Виртуальные таблицы ...`) удалены из `QueryParser.ts`, `QueryModel.ts`, `BslQueryLiteral.ts` и тестов;
  вместо них — позитивные тесты и явные причины отказа только для синтаксически/семантически некорректных
  конструкций. Непонятные конструкции не «пропускаются» как raw-текст.
- При любом отказе исходный BSL-текст и текст запроса не меняются (сохраняются существующие проверки
  `QueryBuilderViewProvider.confirm`: версия документа, snapshot диска, актуальность цели, `applyEdit`).
- Модель проходит валидацию перед генерацией: ссылки на ВТ проверяются по предыдущим инструкциям пакета,
  псевдонимы и параметры — на корректность, размещение `УПОРЯДОЧИТЬ ПО`/`ИТОГИ` в объединении и пакете —
  по правилам грамматики; допустимые платформенные конструкции не отклоняются эвристиками.
- Метаданные: для всех видов объектов, где платформа даёт таблицы запросов (включая `Перечисление`,
  `Константа`, табличные части), и для виртуальных таблиц регистров сведений, накопления, бухгалтерии,
  расчёта и других видов, где они есть, доступны таблицы, параметры, поля и типы. Временные таблицы и
  подзапросы дают вычисляемый набор полей и псевдонимов для автодополнения и валидации.
- UI: список/вкладки инструкций пакета, выбор активной, редактирование всех конструкций, предпросмотр всего
  пакета, автодополнение полей ВТ, созданной предыдущей инструкцией; протокол webview строго разбирает новый
  `QueryDocument` и отклоняет мусор без изменения состояния.
- BSL-литерал: ведущие комментарии запроса, пакеты, CRLF/LF и BOM исходного файла сохраняются; конкатенация,
  `СтрШаблон`, `%1`, неоднозначный `%N` без пробела после операнда и несколько литералов по-прежнему
  отклоняются (`5 % 2` с пробелом открывается).
- `npm run compile`, `npm run lint`, `bash .claude/scripts/qa-gate.sh` зелёные; 100% patch coverage на каждом
  этапе; обновлён `docs/bsl-language-support.md` (разделы «Конструктор запросов 1С»).

## Затрагиваемые слои/файлы (по рецептам)

Профильного рецепта для `domain/query` в `docs/recipes/` нет — это развитие существующей подсистемы #256 по
общим правилам `CLAUDE.md` (границы слоёв, запрет `any`, God-объекты, тесты). Для webview/сервиса применяется
`docs/recipes/ui-commands.md` (пункты «Новый view/webview», «Новый сервис инфры»): данные готовит сервис,
`ViewProvider` не читает XML/FS сам.

- `src/domain/query/` (чистый домен, без `vscode`/`fs`/`path`):
  - `QueryKeywords.ts` (новый) — русско-английские ключевые слова, канонические имена агрегатов/функций,
    зарезервированные слова (включая `ПЕРИОДАМИ`/`PERIODS`, `ДЛЯ`/`FOR`, `ИЗМЕНЕНИЯ`/`UPDATE`),
    направления сортировки, виды соединений;
  - `QueryTokenizer.ts` (изменяется) — lossless-поток токенов с комментариями/trivia; существующий
    `tokenizeQuery` сохраняет контракт для `SdblEditing.ts`;
  - `QueryModel.ts` (финально заменяет старую одно-запросную модель; этапы 1–4 могут временно держать новый
    AST в `QueryAst.ts`) — `QueryDocument`, инструкции, ветви, источники, соединения, итоги, AST выражений,
    `QueryForUpdate`/`QueryForUpdateTable` (`query.forUpdate`), `QueryTotalsPeriods` (`periods` у группировки
    `ИТОГИ`), `createEmptyQueryDocument`;
  - `QueryExpressionParser.ts`, `QueryExpressionFormatter.ts` (новые; старый `QueryExpression.ts` удаляется
    после миграции) — разбор/форматирование AST выражений с учётом комментариев и подзапросов;
  - `QueryParser.ts` (финально — новый парсер документа; до этапа 5 старый парсер сохраняется, новый живёт в
    `QueryDocumentParser.ts`) — `parseQueryDocument`, `parseQueryExpression`;
  - `QueryGenerator.ts` (финально — генератор документа; до этапа 5 — `QueryDocumentGenerator.ts`) —
    `generateQueryDocument` (включая каноническую печать `ДЛЯ ИЗМЕНЕНИЯ` после `ИНДЕКСИРОВАТЬ ПО`,
    `ПЕРИОДАМИ` после `ИЕРАРХИЯ`/`ТОЛЬКО ИЕРАРХИЯ`);
  - `QueryValidation.ts` (новый) — `validateQueryDocument` (структура, ВТ, псевдонимы, размещение секций,
    структура `forUpdate` и `periods`, roundtrip);
  - `QueryTableCatalog.ts` (новый) — доменный каталог особых правил таблиц запросов поверх `MetaKind`:
    доступность таблиц запросов и поддержка табличных частей объявляются один раз в
    `META_TYPES[kind].queryTables` (новый вид метаданных — одна запись в `META_TYPES`); обычная таблица
    вида строится из неё без записи в каталоге, а `QUERY_TABLE_KIND_DEFS` уточняет только особые
    правила грамматики (встроенные поля, виртуальные таблицы) для видов, которым они нужны. Префиксы
    не дублируются — берутся из `ONE_C_TYPE_NAMES`/`META_TYPES`.
    Декларации полей: правила `objectField` с источниками `dimensions`/`resources`/`attributes`/
    `standard`/`all`, `graphResource` и `QUERY_GRAPH_PERIOD_SUFFIXES` для ресурсов графика в
    `ДанныеГрафика`/`ScheduleData`, `getQueryBaseRegisterName` и правила полей базовых таблиц
    (`База<Имя>`/`Base<Имя>`): поля регистра-хозяина плюс производные базового регистра
    `baseRegisterField` (измерения → `<Измерение>Разрез`, ресурсы → `<Ресурс>База`) и `Период`, без
    статического `База` и без реквизитов базового регистра;
  - `QueryFieldResolver.ts` (новый) — вычисление полей/псевдонимов ВТ, подзапросов и источников (элемент
    с `nestedFields` даёт одну колонку — последнюю часть пути или псевдоним, поэтому подзапрос видит
    `Q.Товары`);
  - `QueryBuilderProtocol.ts` — DTO и сообщения webview под `QueryDocument`, включая `sessionId`
    (`QueryBuilderStateDto` и обязательный `sessionId` входящих `QueryBuilderUiIncomingMessage`),
    `expressionErrors`, `nestedFields`/`QuerySelectNestedFieldDto`, `indexBy` (в `QuerySelectStatement`),
    `forUpdate` и `periods` (в `QuerySelectQuery`/группировке `ИТОГИ`), `documentPending`;
  - `QuerySourceConversion.ts` — чистые преобразования вида источника «Таблица» ↔ «Подзапрос» для UI
    (`createDefaultSubqueryQuery`, `createDefaultSubquerySource`, `convertTableSourceToSubquery`,
    `convertSubquerySourceToTable`), сохраняющие псевдоним и комментарии;
  - `QueryBuilderUiState.ts` — чистая UI-логика пакета, активной инструкции, редактирования и
    автодополнения; проверка бюджета DTO перед отправкой `update`/`confirm` (`confirmQueryBuilderDocument`)
    с отправкой `documentPending` при превышении; константы сообщений блокировки
    (`QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE`, `QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE`) и
    очистка статуса блокировки после исправления последней ошибки выражения;
  - `QueryBuilderRowKeys.ts` — стабильные ключи строк UI-списков (поля выбора, соединения, группировки,
    объединения, сортировка, параметры источника, агрегаты и группировки итогов), не зависящие от индекса;
  - `QueryExpressionListText.ts` (новый) — разбор/форматирование текстовых списков конструктора:
    `parseQueryExpressionListText`/`formatQueryExpressionListText` для `ИНДЕКСИРОВАТЬ ПО` (комментарии из
    текста, включая `trailingComments`, сохраняются в AST выражений),
    `parseQueryNestedFieldsText`/`formatQueryNestedFieldsText` для `nestedFields` и
    `parseQueryForUpdateTablesText`/`formatQueryForUpdateTablesText` для таблиц `ДЛЯ ИЗМЕНЕНИЯ` (комментарии
    берутся только из нового текста: они видны и редактируются в поле, поэтому их отсутствие означает
    удаление, наследования от прежних элементов нет, повторяющиеся поля разбираются независимо; псевдоним
    вложенного поля берётся только из разобранного текста, явно удалённый псевдоним не восстанавливается);
  - `QueryDocumentBudget.ts` — общий бюджет DTO (`MAX_DOCUMENT_DEPTH = 512`, `MAX_DOCUMENT_NODES = 50_000`,
    `MAX_JSON_SERIALIZATION_DEPTH = 1024`, `withinDocumentSize`, `withinDocumentDepth`,
    `withinJsonSerializationDepth`, `queryDocumentBudgetViolation`) для строгого разбора
    сообщений webview, проверки в самом webview перед `update`/`confirm` и проверки запроса до открытия
    панели; подсчёт глубины согласован с DTO-парсером: плоские цепочки `binary`/`fieldAccess` и
    `comments` глубину не наращивают, чередование unary/binary и ветви `case` учитываются теми же
    правилами; отдельная проверка фактической вложенности JSON-контейнеров (объектов/массивов) до
    создания панели не даёт `JSON.stringify` переполнить стек на плоских цепочках 5000+.
- `src/domain/MetaObject.ts` (аддитивно) — `MetaObjectProperties.periodicity`, `MetaObjectProperties.registerType`
  (`<RegisterType>` регистра накопления: `Balance`/`Turnovers`), `MetaObjectProperties.actionPeriod`
  (`<ActionPeriod>` регистра расчёта), `MetaObjectProperties.baseCalculationRegisters`
  (`<BaseCalculationRegisters>`), `MetaObjectProperties.schedule` (`<Schedule>` регистра расчёта — ссылка
  на регистр сведений-график), `MetaChild.types` для корректных типов
  полей/периодичности/вида регистров; `src/infra/xml/ObjectXmlReader.ts` заполняет их без regex-парсинга
  XML вне `infra/xml`.
- `src/infra/fs/ObjectLocation.ts` (безопасность путей) — `getObjectXmlCandidates`/`findObjectXmlInFolder`
  валидируют имена объектов из `Configuration.xml`: безопасные сегменты пути (без разделителей,
  абсолютных/дисковых имён, `.`/`..` и недопустимых в Windows символов) и containment кандидата внутри
  `configRoot`; небезопасное имя даёт `[]`/`null`. Для существующего кандидата дополнительно проверяется
  физическая цель (`resolveRealPathInsideRoot`: `realpathSync` кандидата и корня возвращает проверенный
  путь внутри корня), поэтому существующий симлинк/джункшн наружу не читается и считается отсутствующим;
  чтение XML объекта, `Configuration.xml` и отпечатки выполняются по проверенному realpath, а не по
  исходному имени. Это снижает риск гонки, но не устраняет TOCTOU полностью: если между `realpathSync`
  и последующим открытием заменить промежуточный каталог проверенного пути симлинком наружу, чтение
  может выйти за корень; полная защита потребовала бы открытия по файловому дескриптору с проверкой
  каталога (`O_NOFOLLOW`/`openat`). `findRelativeObjectXmlInFolder` с containment относительно
  корня используется `MetadataCache` и `SubsystemXmlService` для относительных ссылок дочерних подсистем
  (`../../Продажи`). Через эту проверку идут `MetaPathResolver.resolveXml`/`resolveXmlCandidates` и
  `QueryMetadataService.resolveObject`, поэтому `../../outside` и абсолютные пути не читают файлы вне
  корня конфигурации.
- `src/infra/query/`:
  - `QueryMetadataService.ts` — полный каталог таблиц, табличные части, виртуальные таблицы, параметры, поля,
    типы, кэш полей; использует `MetaPathResolver.resolveXml`, `parseConfigXml`, `parseObjectXml` и
    `ONE_C_TYPE_NAMES`, без новых реестров префиксов; единая проверка доступности виртуальной таблицы
    (`isVirtualTableAvailable`: `requiresPeriodicity`, `requiresBalanceRegister` и `requiresActionPeriod`)
    для списка таблиц, схемы, параметров, групп полей и проверки дочерних таблиц; динамические виртуальные
    таблицы базовых регистров расчёта (`База<Имя>`/`Base<Имя>`) добавляются в список, поиск, параметры,
    поля и валидацию по `baseCalculationRegisters`; поля `ДанныеГрафика`/`ScheduleData` при заданном
    `<Schedule>` получают производные поля ресурсов связанного регистра сведений-графика с суффиксами
    `QUERY_GRAPH_PERIOD_SUFFIXES` (`БазовыйПериод`, `ПериодДействия`, `ПериодРегистрации`,
    `ФактическийПериодДействия`), без графика — остаются поля регистра расчёта; поля
    `База<Имя>`/`Base<Имя>` строятся из полей регистра-хозяина (измерения, ресурсы, реквизиты,
    стандартные поля) плюс производные поля базового регистра по `baseRegisterField` (измерения →
    `<Измерение>Разрез`, ресурсы → `<Ресурс>База`) и `Период`; при отсутствии базового регистра в
    выгрузке — только поля регистра-хозяина; `Configuration.xml` и XML объектов читаются по
    `resolveRealPathInsideRoot`, отпечатки считаются по проверенному пути; в отпечаток кэша полей входит
    отпечаток XML графика или базового регистра (или маркер отсутствия), поэтому их
    появление/изменение инвалидирует кэш;
  - `BslQueryLiteral.ts` — открытие/замена литерала с ведущими комментариями и пакетами; возвращает
    `QueryDocument`; `renderQueryLiteralEdit`/`renderQueryInsertion` и проверки конкатенации/шаблонов
    сохраняются;
  - `QueryConfigSelector.ts` — без изменений контракта.
- `src/ui/views/queryBuilder/`:
  - `QueryBuilderViewProvider.ts` — сессия хранит `sessionId`, `QueryDocument`, `configKind`,
    `catalogIncomplete`, `expressionErrors`, `lostDraft`, `pendingDocument`; входящие сообщения с чужим
    `sessionId` игнорируются, кроме `ready`: пересозданный webview мог взять из встроенного HTML старый
    `sessionId`, и такой `ready` получает текущее состояние с новым `sessionId` без применения изменений
    документа из этого сообщения; при открытии проверяются бюджет DTO и фактическая глубина JSON; собирает
    все таблицы документа рекурсивно (пакет,
    объединения, подзапросы), валидирует и применяет правку с прежними guard'ами; состояние и
    предпросмотр (`update`) валидируются по снимку каталога сессии (`validationOptions`, без повторного
    `readTables`), подтверждение перечитывает актуальный каталог через `freshValidationOptions` →
    `QueryMetadataService.readTables` и поля используемых таблиц через `getTableFields`
    (изменения XML после открытия панели подхватываются, в том числе ширина `*` табличной части; для CFE и
    неполного каталога признак неполноты сохраняется); до и после чтения полей сравнивается `snapshot`
    каталога, и при смене XML между чтениями `confirm` отклоняется сообщением о смене метаданных, не
    применяя правку по смешанному снимку; флаги `lostDraft`/`pendingDocument` снимает только
    валидный `update`, `confirm` при них отклоняется; `panelStatuses` (`WeakMap` по панели) запоминает
    последний отправленный статус, и после `update`, снявшего блокирующий черновик, хост сбрасывает
    показанный статус блокировки (`idle`, пустое сообщение), не стирая чужие статусы (валидация, ошибка
    сообщения и т.п.);
  - `queryBuilderMessages.ts` — публичная точка входа входящих сообщений (реэкспорт строгого разбора
    `parseQueryBuilderUiMessage`/`parseQueryDocumentDto` из `queryDocumentMessageParser.ts` без `any`,
    с ограничением глубины и обязательным положительным целым `sessionId`), чтобы не растить God-файл;
  - `src/ui/commands/query/QueryBuilderCommands.ts` — контракт команд не меняется.
- `src-ui/`:
  - `shared/types/queryBuilder.ts` — реэкспорт новых типов из `QueryBuilderProtocol.ts`;
  - `apps/query-builder/QueryBuilderApp.vue` — оболочка, список/вкладки инструкций (активная вкладка с
    контрастным текстом `--vscode-button-foreground`), предпросмотр всего пакета,
    ошибки/статус; редакторы выносятся в `apps/query-builder/components/`:
    `QuerySelectStatementEditor.vue` (включая многострочное `textarea` «ИНДЕКСИРОВАТЬ ПО», видимое пока
    есть `indexBy`, его ошибочный черновик или заполненное `ПОМЕСТИТЬ`, и раздел `ДЛЯ ИЗМЕНЕНИЯ` с
    чекбоксом «Блокировать таблицы», комментариями и `textarea` «Таблицы через запятую»),
    `QuerySelectBranchEditor.vue` (включая «Вложенные
    поля» у элемента выбора — многострочное `textarea` (`list-text`, `rows=2`), чтобы не терять перевод
    строки между комментарием и именем; удаление строки выбора очищает ошибку и черновик вложенных полей),
    `QuerySourceEditor.vue` (селектор вида источника «Таблица»/«Подзапрос» через `QuerySourceConversion`
    с сохранением псевдонима/комментариев, кнопка «Убрать скобки параметров» удаляет свойство
    `parameters`, тогда как удаление последнего параметра оставляет `[]` для `Функция()`; смена имени
    таблицы не сбрасывает `parameterKeys`, чтобы не терять черновики/ошибки параметров; ключи
    сбрасываются только при смене вида источника или внешней замене параметров),
    `QuerySelectBranchEditor.vue` (кнопки добавления источника-подзапроса и соединения-подзапроса),
    `QueryTotalsEditor.vue` (включая `ПЕРИОДАМИ`: периодичность, комментарии, необязательные
    начало/конец с кнопками добавления/удаления и «Добавить/Убрать ПЕРИОДАМИ»),
    `QueryExpressionInput.vue` (AST ↔ текст через
    `parseQueryExpression`/`formatQueryExpression`), `styles.css`.
- Тесты (`src/test/suite/`): новые `queryKeywordsTokenizer.test.ts`, `queryExpressionAst.test.ts`,
  `queryDocumentParser.test.ts`, `queryDocumentGenerator.test.ts`, `queryTableCatalog.test.ts`,
  `queryFieldResolver.test.ts`, `queryExpressionListText.test.ts`, `queryBuilderRowKeys.test.ts`;
  обновляются `queryEngine.test.ts`, `queryMetadata.test.ts`,
  `bslQueryLiteral.test.ts`, `queryBuilderMessages.test.ts`, `queryBuilderUiState.test.ts`,
  `queryBuilderViewProvider.test.ts`, `queryBuilderCommands.test.ts`, `queryBuilderE2E.test.ts`,
  `objectLocation.test.ts`, `metaPathResolver.test.ts`, `queryDocumentMessageParser.test.ts`,
  `queryDocumentValidation.test.ts`, `queryKeywordsTokenizer.test.ts`, `queryDocumentParser.test.ts`,
  `parseObjectXmlCache.test.ts`.
- Документация: `docs/bsl-language-support.md` (разделы «Конструктор запросов 1С» — этапы 7/documenter).

## Привязка к контрактам

- **`META_TYPES`**: `META_TYPES` — единый реестр типов метаданных (новый вид — одна запись в нём).
  Вид, предоставляющий таблицы запросов, объявляет это одним полем `queryTables:
  { supportsTabularSections }` в своей записи `META_TYPES`; `getQueryTableKindDef(kind)` строит из него
  обычную таблицу (и поддерживает нормализацию префикса по `META_TYPES`/`ONE_C_TYPE_NAMES`). Вторая запись
  в `QUERY_TABLE_KIND_DEFS` для такого вида не требуется. `QUERY_TABLE_KIND_DEFS` — доменные правила
  особой грамматики поверх `MetaKind` (встроенные поля и виртуальные таблицы с параметрами/полями/
  доступностью `requiresPeriodicity`/`requiresBalanceRegister`/`requiresActionPeriod`), а не реестр видов:
  туда попадают только виды, которым нужны такие правила (`Enum`, `Constant`, `InformationRegister`,
  `AccumulationRegister`, `AccountingRegister`, `CalculationRegister`); виды без правил
  (`Catalog`, `Document`, `DocumentJournal`, `ChartOfCharacteristicTypes`, `ChartOfAccounts`,
  `ChartOfCalculationTypes`, `ExchangePlan`, `BusinessProcess`, `Task`) описаны только в `META_TYPES`.
  Тест `queryTableCatalog.test.ts` выводит список видов запросов из `META_TYPES[kind].queryTables`
  (без фиксированного списка), проверяет для каждого `getQueryTableKindDef`, совпадение
  `supportsTabularSections`, префикс из `ONE_C_TYPE_NAMES` и что каждый ключ `QUERY_TABLE_KIND_DEFS`
  имеет `queryTables` в `META_TYPES`. Новый словарь `typeToPrefix` не заводится; для `Перечисление` и
  `Константа` используются уже имеющиеся записи `ONE_C_TYPE_NAMES`.
- **`MetaPathResolver`**: `QueryMetadataService` продолжает получать XML объектов только через
  `pathResolver.resolveXml(configRoot, kind, name)` и `resolveXmlCandidates`; пути в `QueryTableCatalog` и
  парсере не вычисляются. `parseConfigXml` задаёт состав объектов (`ConfigInfo.childObjects`),
  `MetaObject.kind` — вид. Имена объектов из `Configuration.xml` недоверенные: `ObjectLocation.ts`
  проверяет безопасные сегменты пути и containment кандидата внутри `configRoot`, поэтому попытка выхода
  за корень (`../../outside`, абсолютные пути, разделители в имени) даёт `null`/`[]`, а объект
  пропускается как отсутствующий (`incomplete: true`), без чтения файлов вне корня.
- **`PropertySchema`/`TypedFieldPropertyRules`/ruleset**: не расширяются. Для чтения типов и
  периодичности используется существующий `parseObjectXml`/`ObjectXmlReader`; изменения в
  `MetaObject.ts`/`ObjectXmlReader.ts` аддитивные и не меняют запись XML и правила `PropertySchema`.
- **Протокол webview ↔ расширение**: `src/domain/query/QueryBuilderProtocol.ts` — единственный источник
  типов; `src-ui/shared/types/queryBuilder.ts` только реэкспортирует, `hostMessages.ts`/`uiMessages.ts`
  подключают `QueryBuilderHostMessage`/`QueryBuilderUiMessage` как раньше. Все поля сообщений — JSON-safe
  (без `Date`, `Map`, функций). `queryBuilderMessages.ts` строго сводит `unknown` к `QueryDocument`
  (включая AST выражений, комментарии, подзапросы, объединения, итоги, `forUpdate` и `periods` с
  `periodicity`/`start`/`end` и комментариями) и отклоняет неизвестные поля/типы.
- **`Container`**: новых сервисов не требуется; `QueryBuilderViewProvider(extensionUri, QueryMetadataService)`
  остаётся composition root в `Container.ts`. Чистые резолверы полей/валидации вызываются из UI и
  `ViewProvider` без состояния.

## Конкретный дизайн модели

### Потеря данных и комментарии

Выбирается **семантически lossless AST с trivia-комментариями**: произвольные пробелы/переносы
нормализуются генератором (это явно допускает issue), но каждый комментарий `// ...`
сохраняется как `QueryComment` (`kind: 'line'`, `raw`) и привязывается к ближайшему узлу/секции/элементу
списка (`comments?: readonly QueryComment[]`), а комментарии в конце документа — в
`QueryDocument.trailingComments`. Парсер не выбрасывает комментарии: лексер отдаёт их как
`leadingComments` следующего значимого токена и `trailingComments` конца текста; парсер переносит их в
AST без изменения `raw`. Генератор печатает комментарии перед соответствующим узлом (с переводом строки и
отступом) и после последней инструкции. Последовательности `/*` и `*/` комментариями не являются и
разбираются как обычные символы `/` и `*`. Для корпуса проверяется, что последовательность `raw` всех комментариев
исходника совпадает с последовательностью в сгенерированном тексте.

Ключевые слова разбираются в русском и английском написании; AST хранит нормализованные имена
(агрегаты/функции — канонические русские, операторы — `<>`, направления/виды — enum), а генератор всегда
печатает канонические русские ключевые слова. Литералы, строки, числа, имена и псевдонимы сохраняются в
исходном написании (`raw`/`parts`/`name`), без преобразования через `Number` и без округления.

### Пакет и инструкции

```ts
export interface QueryDocument {
  readonly statements: readonly QueryStatement[];
  readonly trailingComments?: readonly QueryComment[];
}
export type QueryStatement = QuerySelectStatement | QueryDropStatement;

export interface QuerySelectStatement {
  readonly kind: 'select';
  readonly into?: string;              // ПОМЕСТИТЬ / INTO
  readonly query: QuerySelectQuery;
  readonly indexBy?: readonly QueryExpression[]; // ИНДЕКСИРОВАТЬ ПО (только с ПОМЕСТИТЬ)
  readonly terminated: boolean;        // ; после инструкции
  readonly comments?: readonly QueryComment[];
}
export interface QueryDropStatement {
  readonly kind: 'drop';
  readonly table: string;              // УНИЧТОЖИТЬ / DROP
  readonly terminated: boolean;
  readonly comments?: readonly QueryComment[];
}
```

Пакет — упорядоченный список инструкций. Между инструкциями `;` обязателен; завершающая `;` последней
инструкции сохраняется в `terminated`. Порядок инструкций — порядок массива; генератор всегда печатает
инструкции в этом порядке и ставит `;` между ними и после последней при `terminated: true`. Временная
таблица из `ПОМЕСТИТЬ` хранится по имени `into` и в последующих источниках — как `QueryTableSource.table`
без точек; принадлежность к ВТ определяет валидатор/резолвер по предыдущим инструкциям пакета.
`ИНДЕКСИРОВАТЬ ПО <поля>` (`INDEX BY`) допустим только в конце инструкции с `ПОМЕСТИТЬ`: список
выражений через запятую непустой, комментарии перед ключевым словом и первым полем сохраняются в
первом выражении, а комментарий перед `;` после списка индексирования привязывается к последнему
выражению `indexBy` (если нет `ДЛЯ ИЗМЕНЕНИЯ`; иначе — к последней таблице/разделу `forUpdate`),
поэтому порядок комментариев сохраняется
при roundtrip; генератор печатает `ИНДЕКСИРОВАТЬ ПО`, а каждое поле — с новой строки с отступом
табуляцией и запятой у всех, кроме последнего. `ИНДЕКСИРОВАТЬ ПО` без `ПОМЕСТИТЬ`, без `ПО`, с пустым
списком или пустым полем — ошибка `invalid`.

### Запрос, объединения, итоги и правила размещения

```ts
export interface QueryForUpdateTable {
  readonly name: string;               // имя/псевдоним источника, Справочник.У, Т.Поле
  readonly comments?: readonly QueryComment[];
}
export interface QueryForUpdate {
  readonly tables: readonly QueryForUpdateTable[]; // пустой список — все таблицы запроса
  readonly comments?: readonly QueryComment[];
}
export interface QuerySelectQuery {
  readonly head: QuerySelectBranch;
  readonly unions: readonly QueryUnionBranch[];
  readonly orderBy: readonly QueryOrderItem[];
  readonly autoOrder: boolean;
  readonly totals?: QueryTotals;
  readonly forUpdate?: QueryForUpdate; // ДЛЯ ИЗМЕНЕНИЯ / FOR UPDATE
}
export interface QueryUnionBranch {
  readonly all: boolean;               // ОБЪЕДИНИТЬ ВСЕ / UNION ALL
  readonly branch: QuerySelectBranch;
  readonly comments?: readonly QueryComment[];
}
export interface QuerySelectBranch {
  readonly allowed?: boolean;           // РАЗРЕШЕННЫЕ / ALLOWED
  readonly distinct: boolean;
  readonly top?: QueryTopClause;
  readonly select: readonly QuerySelectItem[];
  readonly from: QueryFromClause | null;
  readonly where?: QueryExpression;
  readonly groupBy: readonly QueryExpression[];
  readonly having?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export interface QuerySelectNestedField {
  readonly name: string;               // имя поля или '*'
  readonly alias?: string;             // Поле КАК Псевдоним
  readonly comments?: readonly QueryComment[];
}
export interface QuerySelectItem {
  readonly expression: QueryExpression;
  readonly nestedFields?: readonly QuerySelectNestedField[]; // Т.Товары.(...)
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}
export interface QueryTotals {
  readonly aggregates: readonly QueryTotalItem[];
  readonly groupBy: readonly QueryTotalsGroup[];
  readonly comments?: readonly QueryComment[];
}
export interface QueryTotalsPeriods {
  readonly periodicity: QueryExpression;
  readonly start?: QueryExpression;    // пропущенный слот — отсутствующее свойство
  readonly end?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export type QueryTotalsGroup =
  | { readonly kind: 'overall'; readonly comments?: readonly QueryComment[] } // ОБЩИЕ
  | {
      readonly kind: 'field';
      readonly expression: QueryExpression; // поле или выражение
      readonly hierarchy: 'none' | 'hierarchy' | 'onlyHierarchy'; // ИЕРАРХИЯ / ТОЛЬКО ИЕРАРХИЯ
      readonly periods?: QueryTotalsPeriods; // ПЕРИОДАМИ / PERIODS
      readonly comments?: readonly QueryComment[];
    };
```

`УПОРЯДОЧИТЬ ПО`, `АВТОУПОРЯДОЧИВАНИЕ` и `ИТОГИ` относятся только к `QuerySelectQuery` (после всех
ветвей `ОБЪЕДИНИТЬ`), а не к отдельной ветви. Парсер отвергает `УПОРЯДОЧИТЬ ПО`/`ИТОГИ` до
`ОБЪЕДИНИТЬ` и внутри ветвей объединения с явной причиной; необязательное `ВНЕШНЕЕ`/`OUTER` допускается
только после направления (`ЛЕВОЕ/ПРАВОЕ/ПОЛНОЕ [ВНЕШНЕЕ]`), а `ВНЕШНЕЕ ЛЕВОЕ`/`OUTER LEFT JOIN`,
`ВНЕШНЕЕ СОЕДИНЕНИЕ`/`OUTER JOIN` и `ВНУТРЕННЕЕ ВНЕШНЕЕ СОЕДИНЕНИЕ`/`INNER OUTER JOIN` отклоняются
как некорректный вид соединения; для пакета `ИТОГИ` запрещены у инструкции с
`into` (результат помещается в таблицу), `УПОРЯДОЧИТЬ ПО` у `ПОМЕСТИТЬ` разбирается и сохраняется, но
валидация/генератор не теряют его; по умолчанию порядок генерации: ветви/объединения → `УПОРЯДОЧИТЬ ПО`
→ `АВТОУПОРЯДОЧИВАНИЕ` → `ИТОГИ ... ПО ...` → `ДЛЯ ИЗМЕНЕНИЯ [Т1, Т2]` (в конце инструкции, после
`ИНДЕКСИРОВАТЬ ПО`). Для недопустимого сочетания тест ожидает отказ без правки текста.

`ДЛЯ ИЗМЕНЕНИЯ [Т1, Т2]` (`FOR UPDATE`) — необязательная секция `QuerySelectQuery` (`forUpdate`), список
таблиц через запятую может быть пустым (блокировка всех таблиц запроса), имена допускают точки
(`Справочник.У`, `Т.Поле`), первая часть не может быть зарезервированным/ключевым словом. Секция
разбирается после `УПОРЯДОЧИТЬ ПО`/`АВТОУПОРЯДОЧИВАНИЕ`/`ИТОГИ`/`ИНДЕКСИРОВАТЬ ПО`, допустима в
подзапросе; `ИНДЕКСИРОВАТЬ ПО` после `ДЛЯ ИЗМЕНЕНИЯ` и повтор секции — ошибки `invalid`. Комментарии перед
`ДЛЯ`/`ИЗМЕНЕНИЯ` относятся к `forUpdate.comments`, комментарии у имени/точек/запятых — к таблице, перед `;`
— к последней таблице (или разделу без таблиц); генератор печатает `ДЛЯ ИЗМЕНЕНИЯ` после
`ИНДЕКСИРОВАТЬ ПО` и сохраняет порядок комментариев при roundtrip.

`ПЕРИОДАМИ(периодичность[, начало[, конец]])` (`PERIODS`) — модификатор группировки поля в `ИТОГИ`
(`QueryTotalsPeriods`): обязательна только периодичность, пропущенные начало/конец хранятся
отсутствующими свойствами `start`/`end` (`ПЕРИОДАМИ(Неделя,,)`, `ПЕРИОДАМИ(Неделя, , &Кон)`), больше трёх
аргументов — ошибка. `ПЕРИОДАМИ` и `ИЕРАРХИЯ`/`ТОЛЬКО ИЕРАРХИЯ` допустимы в любом порядке, повтор
модификатора — ошибка; генератор печатает канонический порядок `ИЕРАРХИЯ` → `ПЕРИОДАМИ`. Комментарии перед
`ПЕРИОДАМИ`/`(` относятся к `periods.comments`, а комментарии у аргументов, запятых, закрывающей `)` и
перед `;` — к ближайшему присутствующему аргументу слева; если `ПЕРИОДАМИ` уже разобран, комментарии
последующих `ИЕРАРХИЯ`/`ТОЛЬКО ИЕРАРХИЯ` привязываются к последнему присутствующему аргументу (`end`,
затем `start`, затем `periodicity`), поэтому roundtrip сохраняет порядок комментариев.

`РАЗРЕШЕННЫЕ`/`ALLOWED` (и `РАЗЛИЧНЫЕ`/`ПЕРВЫЕ` в заголовке выбора) распознаются модификаторами
заголовка только если следующий токен начинает элемент списка выбора либо цепочку допустимых следующих
модификаторов перед ним; после точки, запятой, `КАК` или границы списка слово остаётся именем или
квалификатором поля (`SELECT ALLOWED.A, 1 FROM T AS ALLOWED`, `SELECT ALLOWED, 1 FROM T`,
`SELECT РАЗЛИЧНЫЕ ALLOWED.A FROM T`, `SELECT ПЕРВЫЕ 1 ALLOWED.A FROM T`), а порядок
`РАЗРЕШЕННЫЕ` → `РАЗЛИЧНЫЕ` → `ПЕРВЫЕ` по-прежнему проверяется с синтаксической ошибкой.

Выборка вложенной таблицы в списке выбора: `Т.Товары.(Номенклатура, Количество КАК Кол) [КАК Строки]`,
`Т.Товары.(*)` и `Т.Товары.*`. Для формы со скобками путь остаётся в `expression` (`QueryNameExpression`),
а поля — в `nestedFields` (`{ name, alias?, comments? }`; `*` — `name: '*'`); `Т.Товары.*` разбирается как
имя из трёх частей без `nestedFields`. Псевдоним элемента и полей, комментарии пути и полей сохраняются;
хвостовые комментарии элемента с `nestedFields` (перед `КАК`, `ПОМЕСТИТЬ` или `;`) привязываются к
последнему вложенному полю (генератор печатает путь раньше списка полей, иначе порядок комментариев
нарушился бы), поэтому roundtrip сохраняет порядок; у элемента без `nestedFields` они относятся к
выражению. Генератор и форматтер печатают `Т.Товары.(Поле1, Поле2 КАК П)` и roundtrip сохраняет структуру. Пустой
список, висячая запятая, число/оператор вместо имени, зарезервированное имя или псевдоним, незакрытая
скобка — ошибка `invalid`; незавершённый `Т.Товары.` без списка полей отклоняет парсер выражений.
В резолвере полей элемент с `nestedFields` даёт **одну** колонку, а не отдельные колонки вложенных полей:
без псевдонима имя колонки — последняя часть пути (`Т.Товары.(Номенклатура, Количество)` → `Товары`), с
явным псевдонимом — псевдоним (`... КАК Строки` → `Строки`); в подзапросе эта колонка видна следующему
запросу как `Q.Товары`. `inferQuerySelectItemName` для одного вложенного поля по-прежнему возвращает его
псевдоним/имя (`*`, несколько полей или пустое имя — `undefined`).

### Источники, соединения, подзапросы

```ts
export interface QueryFromClause {
  readonly source: QuerySource;
  readonly joins: readonly QueryJoin[];
}
export type QuerySource = QueryTableSource | QuerySubquerySource;
export interface QueryTableSource {
  readonly kind: 'table';
  readonly table: string;              // Справочник.Номенклатура, РегистрНакопления.ТоварыНаСкладах.Остатки, Вт, &Таблица
  readonly parameters?: readonly (QueryExpression | null)[]; // параметры; null — пропущенный позиционный слот
  readonly alias?: string;
  readonly comments?: readonly QueryComment[];
}
export interface QuerySubquerySource {
  readonly kind: 'subquery';
  readonly query: QuerySelectQuery;
  readonly alias: string;              // обязателен для подзапроса в ИЗ
  readonly comments?: readonly QueryComment[];
}
export interface QueryExplicitJoin {
  readonly kind: Exclude<QueryJoinKind, 'cross'>; // inner | left | right | full
  readonly source: QuerySource;
  readonly condition: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export interface QueryCommaJoin {
  readonly kind: 'cross';              // источник через запятую (декартово произведение)
  readonly source: QuerySource;
  readonly condition?: undefined;
  readonly comments?: readonly QueryComment[];
}
export type QueryJoin = QueryExplicitJoin | QueryCommaJoin;
```

Подзапросы в `ИЗ`, `ГДЕ`, `ИМЕЮЩИЕ`, `ПО`, `ВЫБОР`, списке выбора и т.д. — `QuerySubquerySource` /
`QuerySubqueryExpression` с `QuerySelectQuery`. Табличная функция (`Функция(...)`) разбирается как
существительное с параметрами (`parameters`), отличить метаданные от функции можно по имени/каталогу без
потери текста; неизвестная табличная функция не отвергается парсером, а проверяется валидацией при наличии
контекста.

### AST выражений

```ts
export type QueryExpression =
  | QueryLiteralExpression | QueryParameterExpression | QueryNameExpression
  | QueryUnaryExpression | QueryBinaryExpression | QueryBetweenExpression
  | QueryInExpression | QueryLikeExpression | QueryIsNullExpression
  | QueryRefsExpression | QueryCastExpression | QueryCaseExpression
  | QueryCallExpression | QueryFieldAccessExpression
  | QuerySubqueryExpression | QueryParenExpression;

export interface QueryLiteralExpression {
  readonly kind: 'literal';
  readonly literalKind: 'string' | 'number' | 'boolean' | 'null';
  readonly raw: string;                // "текст", 1.5, ИСТИНА/TRUE, NULL
  readonly comments?: readonly QueryComment[];
}
export interface QueryParameterExpression {
  readonly kind: 'parameter';
  readonly name: string;               // без &, сохраняется регистр
  readonly comments?: readonly QueryComment[];
}
export interface QueryNameExpression {
  readonly kind: 'name';
  readonly parts: readonly string[];   // Т, Т.Поле, Справочник.Номенклатура
  readonly comments?: readonly QueryComment[];
}
export interface QueryUnaryExpression {
  readonly kind: 'unary';
  readonly operator: '+' | '-' | 'NOT';
  readonly operand: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export type QueryBinaryOperator =
  | '+' | '-' | '*' | '/' | '%'
  | '=' | '<>' | '<' | '<=' | '>' | '>='
  | 'AND' | 'OR';
export interface QueryBinaryExpression {
  readonly kind: 'binary';
  readonly operator: QueryBinaryOperator;
  readonly left: QueryExpression;
  readonly right: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export interface QueryBetweenExpression {
  readonly kind: 'between';
  readonly value: QueryExpression;
  readonly low: QueryExpression;
  readonly high: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}
export interface QueryExpressionList {
  readonly items: readonly QueryExpression[];
}
interface QueryInExpressionBase {
  readonly kind: 'in';
  readonly target: QueryExpressionList | QuerySelectQuery;
  readonly hierarchy: boolean;         // [НЕ] В ИЕРАРХИИ
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}
export interface QueryInSingleExpression extends QueryInExpressionBase {
  readonly value: QueryExpression;
}
/** Групповое вхождение `(Выражение 1, ..., Выражение N) В (...)`/`IN`. */
export interface QueryInValuesExpression extends QueryInExpressionBase {
  readonly values: readonly QueryExpression[];
}
export type QueryInExpression = QueryInSingleExpression | QueryInValuesExpression;
export interface QueryLikeExpression {
  readonly kind: 'like';
  readonly value: QueryExpression;
  readonly pattern: QueryExpression;
  /** Символ экранирования после СПЕЦСИМВОЛ / ESCAPE. */
  readonly escape?: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}
export interface QueryIsNullExpression {
  readonly kind: 'isNull';
  readonly value: QueryExpression;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}
/** Проверка принадлежности выражения типу: `Выражение ССЫЛКА Тип`. */
export interface QueryRefsExpression {
  readonly kind: 'refs';
  readonly value: QueryExpression;
  readonly type: QueryTypeReference;
  readonly negated: boolean;
  readonly comments?: readonly QueryComment[];
}
export interface QueryTypeReference {
  readonly parts: readonly string[];   // Справочник.Номенклатура
  readonly parameters?: readonly string[]; // СТРОКА(10), ЧИСЛО(15, 2)
  readonly comments?: readonly QueryComment[];
}
export interface QueryCastExpression {
  readonly kind: 'cast';
  readonly value: QueryExpression;
  readonly type: QueryTypeReference;
  readonly comments?: readonly QueryComment[];
}
export interface QueryCaseBranch {
  readonly when: QueryExpression;
  readonly then: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export interface QueryCaseExpression {
  readonly kind: 'case';
  readonly operand?: QueryExpression;  // ВЫБОР Выражение КОГДА ... (может отсутствовать)
  readonly branches: readonly QueryCaseBranch[];
  readonly otherwise?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export interface QueryCallExpression {
  readonly kind: 'call';
  readonly name: string;               // каноническое имя агрегата/функции
  readonly distinct: boolean;          // СУММА(РАЗЛИЧНЫЕ ...)
  readonly star: boolean;              // КОЛИЧЕСТВО(*)
  readonly arguments: readonly QueryExpression[];
  readonly comments?: readonly QueryComment[];
}
/** Доступ к полю результата выражения: `ВЫРАЗИТЬ(...).Номер`. */
export interface QueryFieldAccessExpression {
  readonly kind: 'fieldAccess';
  readonly value: QueryExpression;
  readonly field: string;
  readonly comments?: readonly QueryComment[];
}
export interface QuerySubqueryExpression {
  readonly kind: 'subquery';
  readonly query: QuerySelectQuery;
  readonly comments?: readonly QueryComment[];
}
export interface QueryParenExpression {
  readonly kind: 'paren';
  readonly expression: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
```

Приоритеты: `ИЛИ` < `И` < `НЕ` < сравнения/`МЕЖДУ`/`В`/`ПОДОБНО`/`ЕСТЬ NULL` <
`+ -` < `* / %` < унарные `+ -` < первичные (литералы, параметры, имена, вызовы, `ВЫРАЗИТЬ`, `ВЫБОР`,
скобки, подзапрос). Поддержаны все агрегаты (`СУММА`, `КОЛИЧЕСТВО`, `МИН`, `МАКС`, `СРЕДНЕЕ` и англ.
синонимы), `РАЗЛИЧНЫЕ` у агрегата, `КОЛИЧЕСТВО(*)`, любые функции с 0..N аргументами, квалифицированные
имена и имена после точки, совпадающие с ключевыми словами; `ПОДОБНО ... СПЕЦСИМВОЛ`,
`ССЫЛКА Тип` (`refs`), доступ к полю (`fieldAccess`) и групповое вхождение
`(Выражение1, Выражение2, ...) [НЕ] В/IN (список или подзапрос)` с узлом `in.values` (не менее двух
левых выражений). Комментарий внутри квалифицированного имени (`Т. //c\nКод`) не даёт подсказке
заменить часть имени; части после точки (`Т.Выбор`, `Т.Конец`, `Т.Не`) не считаются управляющими
токенами предпроверки `ВЫБОР`/`КОНЕЦ`/`НЕ`.

### Метаданные, виртуальные таблицы и поля

`QueryTableCatalog.ts` — декларативные правила по `MetaKind`:

- обычные таблицы: все виды с `META_TYPES[kind].queryTables`, включая `Enum`/`Constant`; табличные части
  добавляются для видов, где они есть; стандартные реквизиты переводятся через
  `getStandardAttributeQueryName` и фильтруются по `MetaObjectProperties` (как сейчас);
- виртуальные таблицы: `РегистрСведений` (`СрезПоследних`, `СрезПервых` только у периодического
  регистра — `requiresPeriodicity: true`; параметры `Период`, `Условие` по необходимости, поля —
  измерения/ресурсы/реквизиты + `Период`), `РегистрНакопления` (`Остатки`, `Обороты`,
  `ОстаткиИОбороты`; `Остатки` и `ОстаткиИОбороты` доступны только балансовому регистру —
  `requiresBalanceRegister: true`, у оборотного `RegisterType = Turnovers` их нет, `Обороты` есть у
  всех), `РегистрБухгалтерии` (`Остатки`, `Обороты`, `ОстаткиИОбороты`,
  `ДвиженияССубконто`, `ОборотыДтКт`), `РегистрРасчета` (`ДействияПериода`, `ДанныеГрафика` только при
  `<ActionPeriod>true</ActionPeriod>` — измерения, ресурсы, реквизиты и `Период` регистра расчёта плюс при
  заданном `<Schedule>` производные поля ресурсов связанного регистра сведений-графика с суффиксами
  `БазовыйПериод`, `ПериодДействия`, `ПериодРегистрации`, `ФактическийПериодДействия`
  (`QUERY_GRAPH_PERIOD_SUFFIXES`, без графика производных полей нет), `БазовыеДанные`,
  `ФактическийПериодДействия` (алиасы `ФактическиеДействия`, `ActualActionPeriod`),
  а также динамические `База<Имя>`/`Base<Имя>` по каждому базовому регистру из
  `<BaseCalculationRegisters>` — поля регистра-хозяина (измерения, ресурсы, реквизиты, стандартные поля)
  и производные поля базового регистра (`<Измерение>Разрез`, `<Ресурс>База` по `baseRegisterField`)
  плюс `Период`; при отсутствии базового регистра в выгрузке — только поля регистра-хозяина), а также
  виртуальные таблицы планов/иных видов, где их
  предоставляет платформа (реестр расширяемый, тест сверяет состав ключей с `META_TYPES`).
  `QueryMetadataService` (`listTables`/`readTables`, `getTableSchema`/`getTableFields`,
  `getVirtualTableParameters`, `getTableFieldGroups`, проверка дочерних таблиц) через единую
  `isVirtualTableAvailable` скрывает виртуальные таблицы с `requiresPeriodicity: true` у
  непериодического регистра, с `requiresBalanceRegister: true` у регистра накопления с
  `MetaObjectProperties.registerType = 'Turnovers'` и с `requiresActionPeriod: true` у регистра расчёта
  без `<ActionPeriod>true</ActionPeriod>` (`false`, отсутствие или пустой тег — `actionPeriod` не
  `true`); для `Balance` или регистра без тега доступны все три таблицы. Канонические имена статических
  виртуальных таблиц —
  русские; английские имена платформы хранятся как `aliases` (`SliceLast`, `SliceFirst`, `Balance`,
  `Turnovers`, `BalanceAndTurnovers`, `RecordsWithSubconto`, `TurnoversDrCr`, `ActionPeriod`,
  `ScheduleData`, `BaseData`, `ActualActionPeriod`) и сводятся к русскому канону при
  поиске/нормализации; у `ФактическийПериодДействия` есть устаревший русский алиас
  `ФактическиеДействия` (канон взят по справке 1С, проверка на реальной платформе целевой версии
  не выполнялась); спорные `RecordsWithSubconto`, `TurnoversDrCr` требуют сверки со справкой целевой
  платформы. Число
  позиционных параметров: накопительные `Остатки` — 2 (`Период`, `Условие`), `Обороты` — 4
  (`НачалоПериода`, `КонецПериода`, `Периодичность`, `Условие`), `ОстаткиИОбороты` — 5
  (`НачалоПериода`, `КонецПериода`, `Периодичность`, `МетодДополнения`, `Условие`); бухгалтерские
  `Остатки` — 4 (`Период`, `УсловиеСчета`, `Субконто`, `Условие`), `Обороты` — 8
  (`НачалоПериода`, `КонецПериода`, `Периодичность`, `УсловиеСчета`, `Субконто`, `Условие`,
  `УсловиеКорСчета`, `КорСубконто`), `ОстаткиИОбороты` — 7 (`НачалоПериода`, `КонецПериода`,
  `Периодичность`, `МетодДополнения`, `УсловиеСчета`, `Субконто`, `Условие`), `ОборотыДтКт` — 8
  (`НачалоПериода`, `КонецПериода`, `Периодичность`, `УсловиеСчетаДт`, `СубконтоДт`,
  `УсловиеСчетаКт`, `СубконтоКт`, `Условие`); все необязательны с позиционными пропусками. Имена
  отборов `ОборотыДтКт` и порядок 7 позиций бухгалтерских `ОстаткиИОбороты` требуют сверки с
  официальной справкой платформы. Для виртуальных таблиц задаются:
  - параметры (`name`, `optional`, `repeatable`, `description`);
  - правила полей: поля объекта с ролью `dimensions|resources|attributes|standard|all`, суффикс ресурса
    (`Остаток`, `Оборот`, `Приход`, `Расход`, `НачальныйОстаток`, `КонечныйОстаток`), производные поля
    графика (`graphResource` с суффиксами `QUERY_GRAPH_PERIOD_SUFFIXES`), статические поля
    (`Период`, `Счет`, `Субконто1..N`, `КорСчет`, `Разрез`, `База`) и типы (`Строка`, `Число`, `Дата`, `Булево`,
    `Ссылка...`, `Составной`). Поля-ресурсы виртуальных таблиц получают корректные имена с суффиксами и
    типы из XML/декларации; производные поля графика получают имя/синоним `<Ресурс><Суффикс>` и тип
    ресурса. У `ОстаткиИОбороты` (накопительных и бухгалтерских) ресурсы получают и поле
    с суффиксом `Оборот` (`...Оборот`) в дополнение к `НачальныйОстаток`, `Приход`, `Расход`,
    `КонечныйОстаток`; поле раскрывается через `*` и переносится в ВТ через `ПОМЕСТИТЬ` (резолвер).
- динамические виртуальные таблицы базовых регистров расчёта: `ObjectXmlReader` читает
  `<BaseCalculationRegisters>` в `MetaObjectProperties.baseCalculationRegisters` (элементы
  `<xr:Item>CalculationRegister.Имя</xr:Item>` — берётся часть после последней точки — или прямой
  дочерний элемент с именем регистра; пустые пропускаются) и `<Schedule>` в
  `MetaObjectProperties.schedule` (текст ссылки на регистр сведений-график; пустой тег — `undefined`).
  `getQueryVirtualTableDefs(kind, baseRegisters?)`
  и `findQueryVirtualTableDef(kind, name, baseRegisters?)` для каждого базового регистра дают
  `База<Имя>`/`Base<Имя>`: канон зависит от алфавита имени (начинается с латинской буквы →
  `Base<Имя>`, иначе `База<Имя>`), второй вариант — алиас; параметры — отдельный
  `BASE_REGISTER_PARAMETERS` (`ИзмеренияОсновного`, `ИзмеренияБазового`, `Разрезы` — 3 необязательные
  позиции по справке «Получение базовых данных в регистрах расчета»), а не `CALCULATION_PARAMETERS`
  `БазовыеДанные`; поля — измерения, ресурсы, реквизиты и
  стандартные поля (`standard`) регистра-хозяина плюс производные поля базового регистра по
  `baseRegisterField`: каждое измерение базового регистра с суффиксом `Разрез` (`<Измерение>Разрез`),
  каждый ресурс с суффиксом `База` (`<Ресурс>База`), плюс `Период`; реквизиты базового регистра и
  статическое поле `База` не входят. `getQueryBaseRegisterName` выделяет имя базового регистра из имени
  таблицы, `requiresPeriodicity: false`. `QueryMetadataService` берёт группы полей хозяина из XML
  текущего регистра, а производные поля — из XML базового регистра (`CalculationRegister` с этим
  именем); если базовый регистр не найден в выгрузке, производных полей нет, остаются поля
  регистра-хозяина. Состав и типы производных полей (`Разрез`/`База`) и суффиксы графика требуют сверки
  со справкой платформы. Общая `БазовыеДанные`/`BaseData` сохранена; регистр без
  базовых регистров (или с пустым `<BaseCalculationRegisters/>`) динамических таблиц не получает.
  `normalizeQueryTableName` сводит варианты `База<Имя>`/`Base<Имя>` к канону по алфавиту суффикса
  только для трёхчастного имени регистра расчёта, `isQueryBaseRegisterTableName` отличает их от
  `База`/`Base` без суффикса (статическая `БазовыеДанные` с префиксом `База` не совпадает), а резолвер
  полей помечает такие таблицы происхождением `virtual`.
- `QueryMetadataFieldDto.type?: string` — тип поля; `MetaChild.types?: readonly string[]` (локальные
  имена `<Type>` из XML) заполняется `ObjectXmlReader.toMetaChild`; `MetaObjectProperties.periodicity?`
  заполняется из `<InformationRegisterPeriodicity>`/`<Periodicity>` для периодических регистров;
  `MetaObjectProperties.registerType?` — из `<RegisterType>` регистра накопления (`Balance`/`Turnovers`);
  `MetaObjectProperties.actionPeriod?` — из `<ActionPeriod>` (`true`/`false`, пустой/отсутствующий тег —
  `undefined`); `MetaObjectProperties.baseCalculationRegisters?` — из `<BaseCalculationRegisters>`;
  `MetaObjectProperties.schedule?` — из `<Schedule>`.
- `QueryMetadataService`:
  - `listTables`/`readTables` возвращают объекты, их табличные части и виртуальные таблицы (с
    `virtualTable?: string`, `parameters?: readonly QueryVirtualTableParameter[]`), включая статические
    ВТ, доступные по свойствам объекта, и динамические таблицы базовых регистров расчёта; поля
    `ДанныеГрафика`/`ScheduleData` при `<Schedule>` разрешают связанный регистр сведений (часть после
    последней точки) и добавляют производные поля его ресурсов с суффиксами `QUERY_GRAPH_PERIOD_SUFFIXES`,
    без графика — только поля регистра расчёта;
  - `getTableFields(configRoot, tableName)` понимает 3-частное имя: для регистров третья часть
    разрешается как виртуальная таблица по каталогу (с учётом базовых регистров и алиасов), для
    справочников/документов — как табличная часть (её схема начинается со стандартных полей `Ссылка`
    с типом `Ссылка` и `НомерСтроки` с типом `Число`, затем идут колонки); `getVirtualTableParameters`,
    `getTableSchema`, `getTableFieldGroups` и проверка дочерних таблиц применяют ту же доступность и тот же список;
  - имена объектов из `Configuration.xml` передаются только через `MetaPathResolver.resolveXml`/
    `resolveXmlCandidates` и `ObjectLocation`, которые валидируют безопасные сегменты пути и containment
    внутри `configRoot`: небезопасные имена (`../../outside`, абсолютные пути, разделители в имени) дают
    `null`/`[]` и пропускаются как отсутствующие, не читая файлы вне корня; для существующего кандидата
    `resolveRealPathInsideRoot` возвращает физическую цель (`realpathSync` кандидата и корня) внутри
    корня, и именно этот путь используется для `statSync`/`parseObjectXml`/`parseConfigXml` и
    отпечатков, поэтому существующий симлинк/джункшн наружу считается отсутствующим и не отдаёт
    отпечаток; остаточная гонка TOCTOU (замена промежуточного каталога проверенного пути симлинком
    между `realpathSync` и открытием) не устранена и требует открытия по файловому дескриптору для
    полной защиты;
  - кэш таблиц по отпечатку `Configuration.xml` дополняется кэшем полей объекта по отпечатку XML (без
    повторного `parseObjectXml` на каждый запрос поля); нижний кэш `parseObjectXml` (`ParseObjectXmlCache`)
    использует тот же отпечаток `mtimeMs:size:ctimeMs` (отсутствие файла — маркер `missing`), поэтому
    изменение размера или содержимого XML при неизменном `mtimeMs` (ctime меняется при перезаписи даже
    на ту же длину) инвалидирует оба уровня; в отпечаток кэша полей регистра расчёта
    входит отпечаток XML связанного графика или базового регистра (или маркер `schedule:missing`/`base:missing`),
    поэтому появление/изменение их XML инвалидирует кэш; битый/отсутствующий XML не бросает исключение.

### Валидация и вычисление полей

`validateQueryDocument(document, options?)` возвращает `string[]` (как `validationErrors` UI):

- непустой документ, непустой список выбора, корректные массивы группировки/сортировки/соединений
  (пустые допустимы), непустые группировки `ИТОГИ` и корректный массив агрегатов `ИТОГИ` (пустой
  допустим — `ИТОГИ ПО ...` без списка агрегатов), корректные идентификаторы и зарезервированные слова
  псевдонимов, обязательный псевдоним `QuerySubquerySource`, непустое условие `ПО`;
- проверка ссылок на ВТ: множество ВТ пополняется по `select`-инструкциям с `into` в порядке пакета;
  известная ВТ должна быть создана раньше и не уничтожена; повторное `ПОМЕСТИТЬ` с тем же именем без
  промежуточного `УНИЧТОЖИТЬ` (сравнение без учёта регистра и без нормализации префиксов видов), как и
  использование локально уничтоженной ВТ и повторное `УНИЧТОЖИТЬ` — ошибка с номером инструкции и именем;
  `QueryTableSource.table` без точки, для
  которой локального `ПОМЕСТИТЬ` не было, считается возможной внешней ВТ из общего
  `МенеджерВременныхТаблиц` BSL-кода — такое чтение и `УНИЧТОЖИТЬ` не блокируются; если передан
  `options.metadataTables`, проверяется существование квалифицированной таблицы (неизвестные — явная
  ошибка, а не молчаливый пропуск; имена без точки этой проверке не подлежат);
  параметр-таблица `&Имя` в источнике `ИЗ` допустим (проверка метаданных для него не выполняется,
  ширина `*` неизвестна), а в `УНИЧТОЖИТЬ`/`ДЛЯ ИЗМЕНЕНИЯ` отклоняется;
- проверка параметров виртуальных таблиц по `options.virtualTables` (количество
  опциональных/повторяемых, `null`-пропуск только для необязательного; в том числе динамических ВТ
  базовых регистров `База<Имя>`/`Base<Имя>` с тремя параметрами `BASE_REGISTER_PARAMETERS`);
- `QuerySelectItem` с `*`: допустим без агрегата или в `КОЛИЧЕСТВО(*)`; `*` с `РАЗЛИЧНЫЕ`/другими
  агрегатами — ошибка; проверка AST выражений (непустые списки `В`, `in.values` — массив из двух и
  более выражений, скобки, типы `ВЫРАЗИТЬ` и т.д. уже обеспечена парсером, но валидация проверяет
  структуру модели от webview);
- `indexBy` (`ИНДЕКСИРОВАТЬ ПО`): допустим только у инструкции с `ПОМЕСТИТЬ` (иначе `ИНДЕКСИРОВАТЬ ПО
  допустимо только в инструкции с ПОМЕСТИТЬ.`), должен быть непустым массивом выражений (иначе `список
  полей ИНДЕКСИРОВАТЬ ПО пуст или имеет неверный вид.`), каждое выражение проверяется `validateExpression`;
- `nestedFields` элемента выбора: непустой массив объектов `{ name, alias?, comments? }`; `name` —
  идентификатор или `*` (зарезервированные слова запрещены), `alias` проходит `validateAlias`, комментарии
  проверяются `validateComments`; не-массив, пустой список, `null`-элемент, некорректное имя/псевдоним —
  ошибка;
- `forUpdate` запроса: объект с массивом `tables` записей `{ name, comments? }` (имя таблицы — корректное
  имя до трёх частей через `validateTableName`), комментарии раздела и таблиц проверяются
  `validateComments`; неверная структура/имя/комментарии — ошибка;
- `periods` у группировки поля `ИТОГИ`: объект с обязательным выражением `periodicity` и необязательными
  выражениями `start`/`end` и комментариями; отсутствие периодичности, неверная структура или выражения —
  ошибка;
- правила размещения `УПОРЯДОЧИТЬ ПО`/`ИТОГИ`/`ДЛЯ ИЗМЕНЕНИЯ` (см. выше), корректная структура `ИТОГИ`
  (не-массив агрегатов и пустые группировки — ошибка);
- глубина подзапросов и вложенность выражений считаются раздельно: переход к `source.query` или
  подзапросу в выражении увеличивает только глубину запросов, а выражения каждого запроса
  валидируются с локальной глубины 0 (допустимо сочетание 64 вложенных подзапросов и вложенного `ВЫБОР`);
- число выходных колонок ветвей `ОБЪЕДИНИТЬ`: при переданных `options.metadataFields` ширина `*`/`Т.*`
  считается по схеме источника, временные таблицы и подзапросы дают ширину без схемы; ширина каждой
  ветви кэшируется в `StatementContext.branchWidths` на время инструкции, поэтому повторные `*` и
  проверка `ОБЪЕДИНИТЬ` не обходят вложенные подзапросы повторно (30 уровней `ВЫБРАТЬ *, * ИЗ (...)` —
  линейное время), неизвестная ширина
  и битые структуры не считаются доказанным несовпадением; псевдонимы источников в одной ветви без учёта
  регистра должны быть уникальны (у подзапроса отдельная область проверки);
- контрольный roundtrip: `generateQueryDocument(document)` разбирается `parseQueryDocument`; при ошибке
  возвращается причина; идемпотентность генерации проверяется тестами, а не только валидацией.

`QueryFieldResolver.ts` вычисляет автодополнение:

- `collectQueryMetadataTables(document)` — все квалифицированные таблицы (обычные/виртуальные) из всех
  инструкций, ветвей объединений, вложенных подзапросов и выражений (включая левые выражения, цель
  группового `in.values`, выражения `indexBy` и аргументы `periodicity`/`start`/`end` в `ПЕРИОДАМИ`),
  без ВТ и дублей (для запроса полей хостом);
- `resolveQueryDocumentFields(document, context)` проходит инструкции по порядку, накапливает поля ВТ:
  псевдоним `КАК` → имя поля; имя `Т.Поле` → `Поле`; `*` раскрывается по полям источников (если они
  известны, иначе помечается как неизвестный набор без отказа); элемент с `nestedFields` даёт **одну**
  колонку (псевдоним элемента, если он есть, иначе последняя часть пути выражения — `Т.Товары.(...)` →
  `Товары`; `*`/несколько полей вложенных не раскрываются), бюджет `MAX_QUERY_RESOLVED_FIELDS` резервирует
  на неё одну запись, а в подзапросе колонка видна как `Q.Товары`; `inferQuerySelectItemName` для одного
  вложенного поля по-прежнему возвращает его псевдоним/имя (`*`, несколько полей или пустое имя —
  `undefined`); для подзапроса в `ИЗ` поля берутся из его списка выбора; соединения добавляют поля своих
  источников; обходы выражения и документа итеративны. `statementTempTables` хранит ленивые снимки ВТ:
  версии операций создания/уничтожения материализуются только при чтении конкретного индекса (без полной
  копии словаря перед каждой инструкцией и квадратичного роста на длинном пакете);
- `availableQueryBuilderFields(ui)` возвращает `QueryBuilderAvailableFields` —
  `{ head, unions, statement }`, где каждый элемент — `{ value: 'Псевдоним.Поле', label }` — для
  источников активной инструкции с учётом ВТ предыдущих инструкций и подзапросов (`head` — основная ветвь,
  `unions[i]` — ветвь `ОБЪЕДИНИТЬ` по индексу, `statement` — объединённый список для `УПОРЯДОЧИТЬ ПО` и
  `ИТОГИ`); поля виртуальной таблицы берутся из
  `state.fields[tableName]` (ключ — полное имя `РегистрНакопления.X.Остатки`). Подсказки
  (`QueryExpressionSuggestions`) не предлагают и не подставляют полное имя источника после точки,
  следующей за `)` (скобка выражения, вызов функции, `ВЫРАЗИТЬ`): `(Т.Ссылка).Код` не превращается в
  `(Т.Ссылка).Т.Код`, а обычная замена `Т.Ко` → `Т.Код` сохранена.

### UI и протокол

`QueryBuilderStateDto` переходит с `model` на `document` и `activeStatementIndex`;
`QueryBuilderUiMessage`/`QueryBuilderHostMessage` работают с `document`; webview также отправляет
хосту `expressionErrors` со списком ошибок разбора выражений и `documentPending` (без документа), когда
локальный документ изменён, но не отправлен (например, сверх бюджета DTO). Vue-оболочка показывает
список инструкций пакета (вкладки с подписями «ВЫБРАТЬ … ПОМЕСТИТЬ Вт», «УНИЧТОЖИТЬ Вт»), кнопки
добавления/удаления/перемещения, выбор активной, редактор активной инструкции (поля/источники/соединения/
ветви объединения/итоги/сортировка/параметры ВТ/подзапросы, `ИНДЕКСИРОВАТЬ ПО` пока есть `indexBy`, его
ошибочный черновик или заполненное `ПОМЕСТИТЬ`, «Вложенные поля» у элемента выбора — многострочное
`textarea`, раздел
`ДЛЯ ИЗМЕНЕНИЯ` с чекбоксом «Блокировать таблицы»/комментариями/списком таблиц, `ПЕРИОДАМИ` в редакторе
`ИТОГИ` с периодичностью/комментариями/необязательными началом и концом), предпросмотр всего
пакета и ошибки. Удаление строки выбора очищает ошибку и черновик вложенных полей этой строки, чтобы
подтверждение не осталось заблокированным.
Выражения редактируются как текст через `QueryExpressionInput.vue`: на blur/ввод текст разбирается
`parseQueryExpression`, при ошибке показывается локальная ошибка без отправки некорректного AST, при
успехе — обновляется AST с сохранением существующих `comments`. Текстовые списки `ИНДЕКСИРОВАТЬ ПО`
(многострочное `textarea`), «Вложенные поля» (`textarea`, чтобы не терять перевод строки между
комментарием и именем) и «Таблицы через запятую» (`ДЛЯ ИЗМЕНЕНИЯ`)
разбираются/форматируются `QueryExpressionListText.ts` (`parseQueryExpressionListText`/
`formatQueryExpressionListText`, `parseQueryNestedFieldsText`/`formatQueryNestedFieldsText`,
`parseQueryForUpdateTablesText`/`formatQueryForUpdateTablesText`); комментарии из нового текста
сохраняются (включая `trailingComments`), а при их отсутствии не наследуются от прежних элементов:
комментарии видны и редактируются в поле, поэтому удалённый комментарий должен исчезнуть и из AST,
повторяющиеся поля разбираются независимо; невалидный ввод (в том числе только комментарий) отклоняется с причиной,
показывает локальную ошибку и регистрируется в `ui.expressionErrors`, блокируя подтверждение; у вложенных
полей псевдоним берётся только из разобранного текста (явно удалённый псевдоним не восстанавливается).
Комментарии модели показываются в редакторе и не теряются при структурных
правках. Строковые списки редактируются со стабильными ключами из `QueryBuilderRowKeys` (поля выбора,
соединения, группировки, объединения, сортировка, параметры источника, агрегаты и группировки итогов)
вместо индексов; Vue-редакторы сравнивают `props` и локальный объект через `toRaw`, чтобы собственное
обновление не сбрасывало ключи строк и не пересоздавало редакторы с черновиками, а внешняя замена модели
пересоздаёт ключи (`resetQueryBuilderRowKeys`). В `QuerySourceEditor` переименование таблицы не сбрасывает
`parameterKeys` (ключи сбрасываются только при смене вида источника или внешней замене массива
параметров), поэтому черновик/ошибка параметра сохраняются. Активная вкладка инструкции использует
контрастный текст `--vscode-button-foreground`. При ошибках выражений переключение, добавление, удаление и
перемещение инструкций блокируются с сообщением статуса
(`QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE`); исправление последней ошибки выражения
(`clearQueryBuilderExpressionError`) очищает такой статус и статус блокировки подтверждения
(`QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE`), не затрагивая прочие сообщения (валидация, хост, бюджет).
Webview проверяет документ общим бюджетом DTO (`QueryDocumentBudget.ts`: `MAX_DOCUMENT_NODES = 50_000`,
`MAX_DOCUMENT_DEPTH = 512`) перед отправкой `update`/`confirm`: при превышении отправка не выполняется,
отправляется `documentPending` без документа, локальный документ сохраняется, показывается понятное
сообщение (`QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE`). Подсчёт глубины согласован с DTO-парсером: плоские
цепочки `binary`/`fieldAccess` и `comments` глубину не наращивают (600+ слагаемых проходят `confirm`),
а чередование unary/binary и вложенные `case` ограничиваются так же, как в парсере. `cloneQueryDocument`
итеративный (без `JSON.stringify`), сохраняет прототип и собственный ключ `__proto__`,
`undefined`/`null`, работает с reactive Proxy Vue; плоские цепочки `fieldAccess` из 5000+ `.Б` и суммы
из 5000 слагаемых проходят клон и отправку `update`/`confirm` без `RangeError`; при фактическом
подтверждении хоста сумма длиннее `MAX_QUERY_FLAT_CHAIN = 1024` отклоняется контрольным roundtrip
`validateQueryDocument` (ошибка разбора, документ не меняется). Фактическая глубина вложенности
JSON-контейнеров проверяется `withinJsonSerializationDepth` (`MAX_JSON_SERIALIZATION_DEPTH = 1024`)
до создания панели: запрос с цепочкой `fieldAccess` глубже лимита отклоняется предупреждением без
изменения BSL, не доходя до `WebviewHtmlFactory`/`JSON.stringify`. Vue-обёртка подписывает все
исходящие сообщения текущим `sessionId` (включая стартовое `ready`, которое отправляется из
`onMounted` через `sink`, а не напрямую `messageBus`; `messageBus.start()` вызывается до `app.mount`),
а хост игнорирует сообщения с чужим номером после переоткрытия панели, кроме `ready`: `ready` со старым
`sessionId` от пересозданного webview получает текущее состояние и не меняет документ. Хост хранит в сессии `sessionId`, `expressionErrors`, `lostDraft` и
`pendingDocument`: подтверждение блокируется при `lostDraft` (приоритет),
затем при `pendingDocument`, затем при ошибках выражений; при перезагрузке webview (`ready`) с
`expressionErrors` или `pendingDocument` хост фиксирует потерю ввода (`lostDraft = true`, `expressionErrors`
очищается, `pendingDocument` сохраняется, если был), показывает сообщение и блокирует `confirm` до
валидного `update` с документом. Флаги `lostDraft`/`pendingDocument` снимает только валидный `update`;
`confirm` при выставленных флагах хост отклоняет без обработки документа (успешный `confirm` возможен
только когда флагов нет). `documentPending` только выставляет `pendingDocument`. Хост запоминает последний
статус панели (`panelStatuses` — `WeakMap` по панели) и после успешного `update`, снявшего
`lostDraft`/`pendingDocument`, сбрасывает статус блокировки черновика (`queryBuilderStatus` с
`kind: 'idle'` и пустым сообщением), если последним был именно такой статус; чужие статусы (валидация,
ошибка сообщения и т.п.) не стираются. При открытии статического запроса до показа панели документ проверяется тем же разбором
`parseQueryDocumentDto`, бюджетом DTO и фактической глубиной JSON (`withinJsonSerializationDepth`): при
превышении показывается предупреждение, панель не открывается.
Сессия хранит `configKind` выбранной конфигурации и `catalogIncomplete`; для CFE (`kind !== 'cf'`) каталог
таблиц расширения не считается полным каталогом доступных таблиц, поэтому проверка отсутствия таблицы в
метаданных отключается, структурная валидация и контрольный roundtrip сохраняются; для основной
конфигурации проверка остаётся (оба пути `create`/`open`). Состояние и предпросмотр (`update`)
валидируются по снимку каталога сессии (`validationOptions`, без повторного `readTables` на каждое
изменение), поэтому таблица, колонка табличной части или параметр, добавленные в XML после открытия
панели, могут не появиться в предпросмотре/`validationErrors` до подтверждения. Снимок влияет на состояние
и предпросмотр; `confirm` перечитывает актуальный каталог через `freshValidationOptions` →
`QueryMetadataService.readTables`, а также поля используемых таблиц через `getTableFields`
(сервис инвалидирует кэш по отпечаткам XML и возвращает `snapshot`), сверяет `snapshot` до и после
чтения полей (при параллельном обновлении выгрузки подтверждение отклоняется сообщением о смене
метаданных) и при успешном полном повторном чтении проверяет запрос по
его результату, поэтому изменения (в том числе восстановление неполного каталога после открытия панели и
ширина `*` табличной части) подхватываются при `confirm`. При `error` или `incomplete` повторного чтения (а также для CFE)
передаются только структурные опции; признак неполноты исходного снимка (`catalogIncomplete`) действует
для состояния и предпросмотра, но не подменяет результат повторного чтения при подтверждении.

### Безопасная замена BSL-литерала

`locateQueryLiteralTarget` больше не отклоняет ведущие комментарии запроса: `looksLikeQuery` использует
`tokenizeQueryStream`, пропуская комментарии/пробелы, и проверяет первый значимый токен
`ВЫБРАТЬ`/`SELECT` (также допускается пакет, начинающийся с `УНИЧТОЖИТЬ`/`DROP` только если он
разбирается; пустой/не-запрос — `not-found`). Возвращается `QueryDocument` (поле `document`).
`renderQueryLiteralEdit`/`renderQueryInsertion` и `encodeBslStringLiteral` не меняют контракт; ведущие
комментарии и пакет входят в `queryText`, экранирование кавычек, префикс `|` на строках, `indent` и `eol`
документа сохраняются. Проверки `isBslLiteralConcatenated`, `isBslStringTemplateCall`,
`hasBslQueryPlaceholders`, нескольких литералов остаются без изменений и покрываются тестами;
`hasBslQueryPlaceholders` проверяет содержимое строкового токена как текст `/%\d/u` без повторной
токенизации, поэтому `//` внутри строки (`"https://x/%1"`) не скрывает плейсхолдер.

## Сигнатуры (контракт для implementer)

Новые/изменённые публичные типы и функции (финальные имена модулей; на этапах 1–4 новые файлы могут
называться `QueryAst.ts`, `QueryDocumentParser.ts`, `QueryDocumentGenerator.ts`, `QueryValidation.ts`,
`QueryExpressionFormatter.ts`, затем переносятся `git mv` в финальные имена без изменения экспортов):

```ts
// src/domain/query/QueryTokenizer.ts
export type QueryTokenKind = 'word' | 'parameter' | 'string' | 'number' | 'symbol' | 'comment';
export interface QueryCommentTrivia {
  readonly kind: 'line';
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}
export interface QueryToken {
  readonly kind: QueryTokenKind;
  readonly raw: string;
  readonly upper: string;
  readonly start: number;
  readonly end: number;
  readonly closed?: boolean;
  readonly leadingComments?: readonly QueryCommentTrivia[];
}
export interface QueryTokenStream {
  readonly tokens: readonly QueryToken[]; // только значимые токены
  readonly trailingComments: readonly QueryCommentTrivia[];
}
export function tokenizeQuery(text: string): QueryToken[]; // прежний контракт для SdblEditing
export function tokenizeQueryStream(text: string): QueryTokenStream;
```

```ts
// src/domain/query/QueryKeywords.ts
export function canonicalQueryKeyword(raw: string): string | undefined;
export function canonicalAggregateName(raw: string): QueryAggregateFunction | undefined;
export function canonicalFunctionName(raw: string): string; // известные функции -> русский канон
export function isReservedAliasWord(word: string): boolean;
export function sortDirectionByKeyword(word: string): QuerySortDirection | undefined;
export function joinKindByKeywords(...words: readonly string[]): QueryJoinKind | undefined;
```

```ts
// src/domain/query/QueryModel.ts
export type QueryJoinKind = 'inner' | 'left' | 'right' | 'full' | 'cross';
export type QuerySortDirection = 'asc' | 'desc';
export type QueryAggregateFunction = 'СУММА' | 'КОЛИЧЕСТВО' | 'МИН' | 'МАКС' | 'СРЕДНЕЕ';
export const QUERY_AGGREGATE_FUNCTIONS: readonly QueryAggregateFunction[];
export interface QueryComment { readonly kind: 'line'; readonly raw: string; }
export function isValidQueryCommentRaw(raw: string): boolean;
export interface QueryDocument /* ... см. дизайн ... */;
export type QueryStatement = QuerySelectStatement | QueryDropStatement;
export interface QuerySelectStatement /* ... */;
export interface QueryDropStatement /* ... */;
export interface QueryForUpdateTable { readonly name: string; readonly comments?: readonly QueryComment[]; }
export interface QueryForUpdate { readonly tables: readonly QueryForUpdateTable[]; readonly comments?: readonly QueryComment[]; }
export interface QuerySelectQuery /* ... forUpdate?: QueryForUpdate ... */;
export interface QueryUnionBranch /* ... */;
export interface QuerySelectBranch /* ... */;
export interface QueryTopClause { readonly count: string; readonly comments?: readonly QueryComment[]; }
export interface QueryFromClause /* ... */;
export type QuerySource = QueryTableSource | QuerySubquerySource;
export interface QueryTableSource /* ... */;
export interface QuerySubquerySource /* ... */;
export interface QueryJoin /* ... */;
export interface QuerySelectNestedField /* ... */;
export interface QuerySelectItem /* ... */;
export interface QueryOrderItem /* ... */;
export interface QueryTotalItem /* ... */;
export interface QueryTotals /* ... */;
export interface QueryTotalsPeriods {
  readonly periodicity: QueryExpression;
  readonly start?: QueryExpression;
  readonly end?: QueryExpression;
  readonly comments?: readonly QueryComment[];
}
export type QueryTotalsGroup /* ... periods?: QueryTotalsPeriods ... */;
export type QueryExpression = /* ... см. дизайн ... */;
export type QueryInExpression = QueryInSingleExpression | QueryInValuesExpression;
export type QueryExpressionList = { readonly items: readonly QueryExpression[] };
export function createEmptyQueryDocument(): QueryDocument;
export function createEmptySelectStatement(): QuerySelectStatement;
```

```ts
// src/domain/query/QueryExpressionParser.ts
export type QueryExpressionParseResult =
  | { readonly ok: true; readonly expression: QueryExpression }
  | { readonly ok: false; readonly reason: string; readonly kind?: 'unsupported' };
export interface QueryExpressionParserHost {
  parseSubquery(tokens: readonly QueryToken[], openParenIndex: number): ParsedRange<QuerySelectQuery>;
}
export function parseExpressionRange(
  tokens: readonly QueryToken[],
  start: number,
  end: number,
  host?: QueryExpressionParserHost
): QueryExpressionParseResult;
export function formatQueryExpression(expression: QueryExpression): string;

// src/domain/query/QueryParser.ts
export type QueryParseFailure = { readonly ok: false; readonly kind: 'unsupported' | 'invalid'; readonly reason: string };
export type QueryDocumentParseResult =
  | { readonly ok: true; readonly document: QueryDocument }
  | QueryParseFailure;
export function parseQueryDocument(source: string): QueryDocumentParseResult;
export function parseQueryExpression(source: string): QueryExpressionParseResult;

// src/domain/query/QueryGenerator.ts
export function generateQueryDocument(document: QueryDocument): string;

// src/domain/query/QueryValidation.ts
export interface QueryValidationOptions {
  readonly metadataTables?: ReadonlySet<string>; // нормализованные полные имена таблиц
  readonly virtualTables?: Readonly<Record<string, readonly QueryVirtualTableParameter[]>>;
  readonly maxDepth?: number;
}
export function validateQueryDocument(document: QueryDocument, options?: QueryValidationOptions): string[];
```

```ts
// src/domain/query/QueryTableCatalog.ts
export interface QueryVirtualTableParameter {
  readonly name: string;
  readonly optional: boolean;
  readonly repeatable: boolean;
  readonly description: string;
}
export interface QueryVirtualFieldDef {
  readonly name: string;
  readonly synonym?: string;
  readonly type?: string;
}
export type QueryVirtualFieldSource = 'dimensions' | 'resources' | 'attributes' | 'standard' | 'all';
export type QueryVirtualFieldRule =
  | { readonly kind: 'objectField'; readonly source: QueryVirtualFieldSource; readonly suffix?: string; readonly type?: string }
  | { readonly kind: 'baseRegisterField'; readonly source: 'dimensions' | 'resources'; readonly suffix: string }
  | { readonly kind: 'graphResource'; readonly suffix: string }
  | { readonly kind: 'static'; readonly field: QueryVirtualFieldDef };
export interface QueryVirtualConditionalFieldRule {
  readonly requirePeriodicity: boolean;
  readonly field: QueryVirtualFieldDef;
}
export interface QueryVirtualTableDef {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly requiresPeriodicity: boolean;
  readonly requiresBalanceRegister?: boolean;
  readonly requiresActionPeriod?: boolean;
  readonly parameters: readonly QueryVirtualTableParameter[];
  readonly fields: readonly QueryVirtualFieldRule[];
  readonly conditionalFields?: readonly QueryVirtualConditionalFieldRule[];
}
export interface QueryTableKindDef {
  readonly kind: MetaKind;
  readonly supportsTabularSections: boolean;
  readonly builtInFields?: readonly QueryVirtualFieldDef[];
  readonly virtualTables: readonly QueryVirtualTableDef[];
}
export const QUERY_TABLE_KIND_DEFS: Readonly<Partial<Record<MetaKind, QueryTableKindDef>>>;
export function getQueryTableKindDef(kind: MetaKind): QueryTableKindDef | undefined;
export function findQueryVirtualTableDef(
  kind: MetaKind,
  virtualTableName: string,
  baseCalculationRegisters?: readonly string[]
): QueryVirtualTableDef | undefined;
export function getQueryVirtualTableDefs(
  kind: MetaKind,
  baseCalculationRegisters?: readonly string[]
): readonly QueryVirtualTableDef[];
export function isQueryBaseRegisterTableName(virtualTableName: string): boolean;
export function getQueryBaseRegisterName(virtualTableName: string): string | undefined;
export const QUERY_GRAPH_PERIOD_SUFFIXES: readonly string[]; // БазовыйПериод, ПериодДействия, ПериодРегистрации, ФактическийПериодДействия
export interface QueryObjectFieldGroups {
  readonly dimensions: readonly QueryMetadataFieldDto[];
  readonly resources: readonly QueryMetadataFieldDto[];
  readonly attributes: readonly QueryMetadataFieldDto[];
  readonly standard: readonly QueryMetadataFieldDto[];
}
export function buildVirtualTableFields(
  def: QueryVirtualTableDef,
  groups: QueryObjectFieldGroups,
  options?: {
    readonly periodic?: boolean;
    readonly scheduleResources?: readonly QueryMetadataFieldDto[];
    readonly baseGroups?: QueryObjectFieldGroups;
  }
): readonly QueryMetadataFieldDto[];
```

```ts
// src/domain/query/QueryFieldResolver.ts
export interface QueryResolvedField extends QueryMetadataFieldDto {
  readonly qualifiedName: string;
  readonly origin: 'metadata' | 'virtual' | 'temp' | 'subquery';
}
export interface QueryResolvedSource {
  readonly alias: string;
  readonly table: string;
  readonly fields: readonly QueryResolvedField[];
}
export interface QueryFieldResolverContext {
  readonly metadataFields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}
export interface QueryStatementSources {
  readonly head: readonly QueryResolvedSource[];
  readonly unions: readonly (readonly QueryResolvedSource[])[];
}
export interface QueryDocumentFieldsResult {
  readonly tempTables: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
  readonly statementSources: readonly QueryStatementSources[];
  /** Ленивые снимки ВТ до начала каждой инструкции. */
  readonly statementTempTables: readonly Readonly<
    Record<string, readonly QueryMetadataFieldDto[]>
  >[];
}
export function collectQueryMetadataTables(document: QueryDocument): readonly string[];
export function inferQuerySelectItemName(item: QuerySelectItem): string | undefined;
export function resolveQueryDocumentFields(
  document: QueryDocument,
  context: QueryFieldResolverContext
): QueryDocumentFieldsResult;
```

```ts
// src/domain/query/QueryBuilderProtocol.ts
export type QueryDocumentDto = QueryDocument;
export type QuerySelectStatementDto = QuerySelectStatement;
export type QuerySelectItemDto = QuerySelectItem;
export type QuerySelectNestedFieldDto = QuerySelectNestedField;
export type QuerySourceDto = QuerySource;
export type QueryJoinDto = QueryJoin;
export type QueryExpressionDto = QueryExpression;
export interface QueryMetadataTableDto {
  readonly name: string;
  readonly kind: MetaKind;
  readonly objectName: string;
  readonly tabularSection?: string;
  readonly virtualTable?: string;
  readonly parameters?: readonly QueryVirtualTableParameter[];
}
export interface QueryMetadataFieldDto {
  readonly name: string;
  readonly synonym?: string;
  readonly type?: string;
}
export interface QueryBuilderStateDto {
  readonly sessionId: number;
  readonly mode: 'create' | 'edit';
  readonly document: QueryDocument;
  readonly activeStatementIndex: number;
  readonly previewQuery: string;
  readonly validationErrors: readonly string[];
  readonly tables: readonly QueryMetadataTableDto[];
  readonly fields: Readonly<Record<string, readonly QueryMetadataFieldDto[]>>;
}
export type QueryBuilderUiMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'update'; readonly document: QueryDocument }
  | { readonly type: 'requestTableFields'; readonly table: string }
  | { readonly type: 'expressionErrors'; readonly errors: readonly string[] }
  | { readonly type: 'documentPending' }
  | { readonly type: 'confirm'; readonly document: QueryDocument }
  | { readonly type: 'cancel' };
export type QueryBuilderUiIncomingMessage =
  QueryBuilderUiMessage & { readonly sessionId: number };
export type QueryBuilderHostMessage =
  | { readonly type: 'queryBuilderState'; readonly state: QueryBuilderStateDto; readonly replaceDocument: boolean }
  | { readonly type: 'queryBuilderPreview'; readonly previewQuery: string; readonly validationErrors: readonly string[] }
  | { readonly type: 'queryBuilderStatus'; readonly kind: QueryBuilderStatusKind; readonly message: string };
```

```ts
// src/ui/views/queryBuilder/queryBuilderMessages.ts
// публичная точка входа: реэкспорт строгого разбора из queryDocumentMessageParser.ts
export function parseQueryBuilderUiMessage(raw: unknown): QueryBuilderUiIncomingMessage | undefined;
```

```ts
// src/domain/query/QueryBuilderUiState.ts
export interface QueryBuilderFieldOption { readonly value: string; readonly label: string; }
export interface QueryBuilderAvailableFields {
  readonly head: readonly QueryBuilderFieldOption[];
  readonly unions: readonly (readonly QueryBuilderFieldOption[])[];
  readonly statement: readonly QueryBuilderFieldOption[];
}
export interface QueryBuilderUiState {
  state: QueryBuilderStateDto;
  document: QueryDocument;
  activeStatementIndex: number;
  selectedField: string;
  statusMessage: string;
  statusKind: QueryBuilderStatusKind;
  expressionErrors: Record<string, string>;
}
export interface QueryBuilderUiSink { send(message: QueryBuilderUiMessage): void; }
export const QUERY_BUILDER_DOCUMENT_BUDGET_MESSAGE: string;
export const QUERY_BUILDER_EXPRESSION_STATEMENT_BLOCK_MESSAGE: string;
export const QUERY_BUILDER_EXPRESSION_CONFIRM_MESSAGE: string;
export function createQueryBuilderUiState(initialState: QueryBuilderStateDto): QueryBuilderUiState;
export function setQueryBuilderExpressionError(ui: QueryBuilderUiState, id: string, message: string): void;
export function clearQueryBuilderExpressionError(ui: QueryBuilderUiState, id: string): void;
export function cloneQueryDocument(document: QueryDocument): QueryDocument;
export function activeQueryStatement(ui: QueryBuilderUiState): QueryStatement | undefined;
export function selectQueryBuilderStatement(ui: QueryBuilderUiState, index: number): void;
export function applyQueryBuilderDocument(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, next: QueryDocument): void;
export function confirmQueryBuilderDocument(ui: QueryBuilderUiState, sink: QueryBuilderUiSink): void;
export function updateQueryBuilderStatement(
  ui: QueryBuilderUiState,
  sink: QueryBuilderUiSink,
  index: number,
  update: (statement: QueryStatement) => QueryStatement
): void;
export function setQueryBuilderDistinct(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void;
export function setQueryBuilderTop(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: string | undefined): void;
export function setQueryBuilderAutoOrder(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void;
export function setQueryBuilderTrailingSemicolon(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, value: boolean): void;
export function addQueryBuilderSelectStatement(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, into?: string): void;
export function addQueryBuilderDropStatement(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, table?: string): void;
export function removeQueryBuilderStatement(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, index: number): void;
export function moveQueryBuilderStatement(ui: QueryBuilderUiState, sink: QueryBuilderUiSink, index: number, offset: -1 | 1): void;
export function availableQueryBuilderFields(ui: QueryBuilderUiState): QueryBuilderAvailableFields;
export function requestQueryBuilderTableFields(sink: QueryBuilderUiSink, table: string): void;
export function requestInitialQueryBuilderFields(ui: QueryBuilderUiState, sink: QueryBuilderUiSink): void;
export function applyQueryBuilderHostState(ui: QueryBuilderUiState, message: QueryBuilderStateHostMessage): void;
export function applyQueryBuilderHostPreview(ui: QueryBuilderUiState, message: QueryBuilderPreviewHostMessage): void;
export function applyQueryBuilderHostStatus(ui: QueryBuilderUiState, message: QueryBuilderStatusHostMessage): void;
```

```ts
// src/domain/query/QueryDocumentBudget.ts
export const MAX_DOCUMENT_DEPTH = 512;
export const MAX_DOCUMENT_NODES = 50_000;
export const MAX_JSON_SERIALIZATION_DEPTH = 1024;
export type QueryDocumentBudgetViolation = 'depth' | 'nodes';
export function withinDocumentSize(raw: unknown): boolean;
/** Глубина согласована с DTO-парсером: плоские binary/fieldAccess и comments не наращивают уровень. */
export function withinDocumentDepth(raw: unknown): boolean;
/** Фактическая вложенность JSON-объектов/массивов (для JSON.stringify до открытия панели). */
export function withinJsonSerializationDepth(raw: unknown): boolean;
export function queryDocumentBudgetViolation(raw: unknown): QueryDocumentBudgetViolation | undefined;
```

```ts
// src/domain/query/QuerySourceConversion.ts
export function createDefaultSubqueryQuery(): QuerySelectQuery;
export function createDefaultSubquerySource(alias?: string): QuerySubquerySource;
export function convertTableSourceToSubquery(source: QueryTableSource): QuerySubquerySource;
export function convertSubquerySourceToTable(source: QuerySubquerySource): QueryTableSource;
```

```ts
// src/domain/query/QueryExpressionListText.ts
export type QueryExpressionListTextParseResult =
  | { readonly ok: true; readonly expressions: readonly QueryExpression[] }
  | { readonly ok: false; readonly reason: string };
export type QueryNestedFieldsTextParseResult =
  | { readonly ok: true; readonly fields: readonly QuerySelectNestedField[] }
  | { readonly ok: false; readonly reason: string };
export type QueryForUpdateTablesTextParseResult =
  | { readonly ok: true; readonly tables: readonly QueryForUpdateTable[] }
  | { readonly ok: false; readonly reason: string };
export function formatQueryExpressionListText(expressions: readonly QueryExpression[]): string;
export function parseQueryExpressionListText(text: string): QueryExpressionListTextParseResult;
export function formatQueryNestedFieldsText(fields: readonly QuerySelectNestedField[]): string;
export function parseQueryNestedFieldsText(text: string): QueryNestedFieldsTextParseResult;
export function formatQueryForUpdateTablesText(tables: readonly QueryForUpdateTable[]): string;
export function parseQueryForUpdateTablesText(text: string): QueryForUpdateTablesTextParseResult;
```

```ts
// src/infra/query/QueryMetadataService.ts
export type QueryMetadataField = QueryMetadataFieldDto;
export interface QueryMetadataTable extends QueryMetadataTableDto { readonly kind: MetaKind; }
export interface QueryTableSchema {
  readonly table: QueryMetadataTable;
  readonly fields: readonly QueryMetadataField[];
  readonly virtualTable?: QueryVirtualTableDef;
}
export interface QueryTablesResult {
  readonly tables: readonly QueryMetadataTable[];
  readonly error?: string;
  readonly incomplete?: boolean;
  readonly snapshot?: string;
}
export interface QueryTableFieldGroups extends QueryObjectFieldGroups {}
export class QueryMetadataService {
  readTables(configRoot: string): QueryTablesResult;
  listTables(configRoot: string): QueryMetadataTable[];
  getTableFields(configRoot: string, tableName: string): QueryMetadataField[];
  getVirtualTableParameters(configRoot: string, tableName: string, virtualTable: string): readonly QueryVirtualTableParameter[];
  getTableSchema(configRoot: string, tableName: string): QueryTableSchema | undefined;
  getTableFieldGroups(configRoot: string, tableName: string): QueryTableFieldGroups | undefined;
}

// src/infra/query/BslQueryLiteral.ts
export type QueryTargetResult =
  | { readonly kind: 'ok'; readonly target: QueryLiteralTarget; readonly document: QueryDocument }
  | { readonly kind: 'not-found'; readonly reason: string }
  | { readonly kind: 'rejected'; readonly reason: string };
// locateQueryLiteralTarget, createQueryInsertionTarget, renderQueryLiteralEdit, renderQueryInsertion — прежние сигнатуры
```

```ts
// src/domain/MetaObject.ts (аддитивно)
export interface MetaObjectProperties {
  readonly hierarchical?: boolean;
  readonly hasOwners?: boolean;
  readonly periodicity?: string;
  readonly registerType?: string;
  readonly actionPeriod?: boolean;
  readonly baseCalculationRegisters?: readonly string[];
  readonly schedule?: string;
}
export interface MetaChild {
  // ... существующие поля ...
  readonly types?: readonly string[];
}
```

## Этапы

### Этап 1: Ключевые слова, lossless-лексер и парсер AST выражений

- Цель: заложить доменный фундамент без изменения старого контракта `QueryModel`/`QueryParser` (старый UI
  и тесты продолжают работать).
- Файлы: новые `src/domain/query/QueryKeywords.ts`, `src/domain/query/QueryAst.ts` (типы из раздела
  «Дизайн»), `src/domain/query/QueryExpressionParser.ts`, `src/domain/query/QueryExpressionFormatter.ts`;
  изменения `src/domain/query/QueryTokenizer.ts`; тесты `queryKeywordsTokenizer.test.ts`,
  `queryExpressionAst.test.ts`.
- Сигнатуры: `tokenizeQueryStream`, `QueryTokenStream`, `QueryCommentTrivia`, `QueryToken.leadingComments`
  (аддитивно); `parseExpressionRange`, `parseQueryExpression`-совместимый `QueryExpressionParseResult`,
  `formatQueryExpression`; `canonicalQueryKeyword`, `canonicalAggregateName`,
  `canonicalFunctionName`, `isReservedAliasWord`, `sortDirectionByKeyword`, `joinKindByKeywords`;
  типы `QueryExpression` и все его варианты из дизайна.
- Тесты:
  - лексер: русские/английские слова, параметры, строки `""`/`''` и незакрытые, числа/десятичные,
    двухсимвольные операторы, `!!`? (не символ языка), строчные `//` (до `\n`/`\r\n`/EOF), привязка
    комментариев к следующему токену и trailing-комментарии; `/* */` не комментарии и токенизируется как
    символы `/` и `*`; прежний `tokenizeQuery` сохраняет комментарии как токены (регресс существующих тестов);
  - парсер выражений: все узлы AST, приоритеты `И/ИЛИ/НЕ`, арифметика, сравнения (`!=`→`<>`),
    `[НЕ] МЕЖДУ`, `[НЕ] В`/`[НЕ] В ИЕРАРХИИ`, списки/подзапросы через реальный `QuerySubqueryHost`
    (заглушка хоста — только для ошибок и некорректного диапазона),
    `ПОДОБНО`, `ЕСТЬ [НЕ] NULL`, `ВЫРАЗИТЬ` с типами/параметрами, `ВЫБОР` с операндом и без, вызовы с
    0..N аргументами, агрегаты с `РАЗЛИЧНЫЕ`/`*`, литералы `ИСТИНА/ЛОЖЬ/NULL/TRUE/FALSE`, имена после
    точки с ключевыми словами, вложенные скобки; все негативные случаи переносятся из `badExpressions`
    старого `queryEngine.test.ts` (пустые списки `В`, незакрытые скобки, `СУММА(*)`, лишние токены и т.д.);
    `formatQueryExpression` → `parseExpressionRange` roundtrip и идемпотентность; комментарии внутри
    выражения сохраняются в `comments` и при форматировании; операнды предикатов (`ЕСТЬ NULL`, `МЕЖДУ`,
    `В`, `ПОДОБНО`, `ССЫЛКА`) с унарным `НЕ`/сравнениями форматируются в скобках, чтобы повторный разбор
    не менял приоритет (`(НЕ А) ЕСТЬ NULL`, а не `НЕ А ЕСТЬ NULL`); `QuerySubqueryHost` с токенами
    `(ВЫБРАТЬ 1` без закрывающей скобки возвращает `{ ok: false, reason }` без `TypeError`.
  - покрытие 100% по новым модулям: пустой ввод, лишний токен, неожиданный символ, каждый вариант ошибки
    парсера, каждый вариант AST-узла, строчные комментарии, отсутствие/наличие хоста подзапроса.
- Готово, когда: новые модули не импортируют `vscode`/`fs`/`path` и не используют `any`; прежние тесты
  `queryEngine`/`bslQueryLiteral`/`queryBuilder*` зелёные; compile/lint чистые.

### Этап 2: Парсер документа запроса (пакет, полный синтаксис, комментарии)

- Цель: реализовать новый `parseQueryDocument` для всех конструкций языка, ещё не подключая его к UI.
- Файлы: новый `src/domain/query/QueryDocumentParser.ts` (или финальный `QueryParser.ts` после
  переноса), `src/domain/query/QueryAst.ts` дополняется `QueryTopClause`, `QueryTotals`, `QueryUnionBranch`
  и т.д., тесты `queryDocumentParser.test.ts`.
- Сигнатуры: `parseQueryDocument(source: string): QueryDocumentParseResult`;
  `parseQueryExpression(source: string): QueryExpressionParseResult` (обёртка с хостом подзапросов);
  `QueryExpressionParserHost.parseSubquery(tokens, openParenIndex)`.
- Тесты (таблица реальных запросов, без I/O):
  - пакеты: `ВЫБРАТЬ ... ПОМЕСТИТЬ Вт; ВЫБРАТЬ ... ИЗ Вт; УНИЧТОЖИТЬ Вт;`, `INTO`/`DROP`, несколько
    `ПОМЕСТИТЬ`/результатов, завершающая `;` и её отсутствие, пустые инструкции/двойная `;` — явная
    ошибка; `ИНДЕКСИРОВАТЬ ПО ...`/`INDEX BY` в конце инструкции с `ПОМЕСТИТЬ`, поля-выражения и
    комментарии, ошибки: без `ПОМЕСТИТЬ`, без `ПО`, пустой список/поле, висячая запятая; лишний токен
    после инструкции `ВЫБРАТЬ` — отдельная причина без совета про `;`;
  - выборка вложенной таблицы в списке выбора: `Т.Товары.(Номенклатура, Количество КАК Кол)`,
    `Т.Товары.(*)`, `Т.Товары.*`, псевдонимы, комментарии пути/полей, круглые скобки; ошибки пустого
    списка, висячей запятой, недопустимого имени/псевдонима, незакрытой скобки и незавершённого пути
    `Т.Товары.`;
  - одиночный запрос: `РАЗЛИЧНЫЕ`, `ПЕРВЫЕ N`/`TOP`, все виды соединений (необязательное
    `ВНЕШНЕЕ`/`OUTER` принимается только в допустимом порядке; `ВНЕШНЕЕ ЛЕВОЕ`/`OUTER LEFT JOIN`
    отклоняются), несколько соединений, соединения с подзапросом/ВТ/виртуальной таблицей,
    `ГДЕ`, `СГРУППИРОВАТЬ ПО`, `ИМЕЮЩИЕ`, `УПОРЯДОЧИТЬ ПО` с направлениями, `АВТОУПОРЯДОЧИВАНИЕ`,
    `ИТОГИ` с агрегатами и `ПО ОБЩИЕ`, `ПО полю ИЕРАРХИЯ`, `ТОЛЬКО ИЕРАРХИЯ`, `ПЕРИОДАМИ`/`PERIODS` с
    необязательными границами периода, комментариями и порядком с `ИЕРАРХИЯ`, `ДЛЯ ИЗМЕНЕНИЯ`/`FOR UPDATE`
    с необязательным списком таблиц, комментариями и ошибками;
  - `ОБЪЕДИНИТЬ`/`ОБЪЕДИНИТЬ ВСЕ`/`UNION ALL`, правила размещения `УПОРЯДОЧИТЬ ПО`/`ИТОГИ` после
    ветвей; негативные: `УПОРЯДОЧИТЬ ПО` до `ОБЪЕДИНИТЬ`, `ИТОГИ` у `ПОМЕСТИТЬ` — `kind: 'invalid'` с
    причиной; `joinKindByKeywords` и парсер отклоняют `ВНЕШНЕЕ` перед `ЛЕВОЕ`/`ПРАВОЕ`/`ПОЛНОЕ`
    (`OUTER LEFT JOIN`), а также `ВНЕШНЕЕ` без направления (`OUTER JOIN`) и
    `ВНУТРЕННЕЕ ВНЕШНЕЕ СОЕДИНЕНИЕ`/`INNER OUTER JOIN`;
  - подзапросы в `ИЗ`, `ГДЕ`, `ИМЕЮЩИЕ`, `ПО`, списке выбора, `ВЫБОР`; обязательный псевдоним в `ИЗ`;
    табличные функции/виртуальные таблицы с параметрами (`Остатки(&Дата, Условие)`), вложенные
    подзапросы произвольной глубины до лимита (превышение — `unsupported` с причиной, без падения);
  - комментарии `//` во всех позициях (до/после инструкций, между токенами, внутри списков, в конце
    файла); русские и английские ключевые слова; квалифицированные имена после точки;
  - ошибки: пустой текст, несбалансированные скобки/незакрытая строка/блочный комментарий `/* */` как
    недопустимые символы, отсутствие обязательных секций, пустые списки, неверные псевдонимы, лишние
    токены — все с явной причиной и `kind: 'invalid'`; `parseQueryDocument` не возвращает частично
    собранный документ.
  - 100% ветвей парсера: каждый оператор/секция, обе формы `ВЫБОР`, ошибки ожидания ключевого слова,
    границы выражений, все состояния пакета.
- Готово, когда: тесты парсера зелёные, старые тесты не изменены и зелёные; новых зависимостей
  «сверху вниз» нет.

### Этап 3: Генератор документа, валидация и roundtrip-корпус

- Цель: детерминированная каноническая генерация и семантическая валидация документа.
- Файлы: новые `src/domain/query/QueryDocumentGenerator.ts`, `src/domain/query/QueryValidation.ts`,
  тесты `queryDocumentGenerator.test.ts` (или общий `queryDocument.test.ts`).
- Сигнатуры: `generateQueryDocument(document: QueryDocument): string`;
  `validateQueryDocument(document: QueryDocument, options?: QueryValidationOptions): string[]`.
- Тесты:
  - генерация всех конструкций из этапа 2: канонические русские ключевые слова, отступы табами,
    скобки AST (`paren`), операторы, литералы без изменений, `ИТОГИ` и объединения, `ПЕРИОДАМИ` после
    `ИЕРАРХИЯ`, `ДЛЯ ИЗМЕНЕНИЯ` после `ИНДЕКСИРОВАТЬ ПО`, пакет и `;`,
    параметры виртуальных таблиц, подзапросы; golden-строки для ключевых примеров;
  - roundtrip-корпус: для каждого позитивного запроса `parse→generate→parse` deepStrictEqual и
    `generate(parse(generate)) === generate`; отдельно корпус с комментариями — порядок и `raw` всех
    комментариев совпадают, включая ведущие/замыкающие и комментарии внутри выражений, а также
    комментарии `ДЛЯ ИЗМЕНЕНИЯ` и `ПЕРИОДАМИ`;
  - валидация: ошибки пустых инструкций/полей/группировок/итогов, неверных имён/псевдонимов, пустого
    `ПО`, отсутствия псевдонима подзапроса, `indexBy` без `ПОМЕСТИТЬ`/пустого списка, некорректных
    `nestedFields`, `forUpdate` (структура, имена таблиц, комментарии) и `periods` (структура,
    обязательная периодичность, выражения границ, комментарии); ссылки на ВТ: использование внешней ВТ до `ПОМЕСТИТЬ` (имя без точки, которого нет
    среди локальных), ссылка на имя из общего `МенеджерВременныхТаблиц` и `УНИЧТОЖИТЬ` неизвестной
    локально таблицы — допустимы; использование ВТ после локального `УНИЧТОЖИТЬ` и повторное
    уничтожение — ошибки; корректный пакет с ВТ — без ошибок; `metadataTables` —
    известная/неизвестная таблица; проверка `*`/агрегатов; невалидный AST от webview (например,
    неизвестный `kind` через `as unknown` в тесте) — ошибка без исключения; ошибка контрольного
    roundtrip недостижима для валидной модели (ветка покрывается моделью, которая проходит структурные
    проверки, но ломает генерацию, либо помечается `/* c8 ignore */` с обоснованием только если
    действительно недостижима); кэш ширины ветвей: 30 уровней `ВЫБРАТЬ *, * ИЗ (...)` с повторными `*`
    валидируются за линейное время без экспоненциального обхода; `BASE_REGISTER_PARAMETERS` принимает
    ровно 3 позиции `(&MainDimensions, &BaseDimensions, &Разрезы)`.
  - 100% patch coverage по генератору/валидации: все варианты AST, комментарии, ошибки, пустой документ.
- Готово, когда: compile/lint/тесты зелёные; старый `QueryParser`/`QueryGenerator` всё ещё работают для
  текущего UI.

### Этап 4: Полный каталог метаданных, виртуальные таблицы и типы

- Цель: дать парсеру/UI полную схему таблиц, параметров, полей и типов, не меняя старый UI-контракт.
- Файлы: новый `src/domain/query/QueryTableCatalog.ts`, изменения `src/domain/query/QueryBuilderProtocol.ts`
  (аддитивные поля DTO), `src/domain/MetaObject.ts`, `src/infra/xml/ObjectXmlReader.ts`,
  `src/infra/query/QueryMetadataService.ts`, `src/infra/fs/ObjectLocation.ts` (валидация имён из
  `Configuration.xml`); тесты `queryTableCatalog.test.ts`, обновление
  `queryMetadata.test.ts`, `objectLocation.test.ts`, `metaPathResolver.test.ts`.
- Сигнатуры: `QUERY_TABLE_KIND_DEFS`, `getQueryTableKindDef`, `findQueryVirtualTableDef`,
  `getQueryVirtualTableDefs`, `isQueryBaseRegisterTableName`, `getQueryBaseRegisterName`,
  `QUERY_GRAPH_PERIOD_SUFFIXES`, `buildVirtualTableFields`,
  `QueryVirtualTableParameter`, `QueryVirtualTableDef`, `QueryTableKindDef`;
  `QueryMetadataTableDto.virtualTable?`, `parameters?`, `QueryMetadataFieldDto.type?`;
  `MetaObjectProperties.periodicity?`, `actionPeriod?`, `baseCalculationRegisters?`, `schedule?`,
  `MetaChild.types?`;
  методы `QueryMetadataService` из раздела
  сигнатур (`getVirtualTableParameters`, `getTableSchema`, `getTableFieldGroups`), расширенный
  `getTableFields`.
- Тесты:
  - `example/2.21/src/cf` и `example/2.21/src/cfe/EVOLC`: обычные таблицы, табличные части, виртуальные
    таблицы для имеющихся регистров (сведения/накопления и др.), параметры, поля с суффиксами и типами;
    существующие проверки полей справочника/регистра/расширения сохраняются (аддитивные поля не ломают
    `deepStrictEqual`, где DTO сравнивается целиком — при необходимости добавить `type` в ожидания);
  - временная конфигурация со всеми видами с `META_TYPES[kind].queryTables` (минимальные XML для Catalog,
    Document, DocumentJournal, Enum, Constant, InformationRegister с `InformationRegisterPeriodicity`,
    AccumulationRegister, AccountingRegister, CalculationRegister, ChartOf*, ExchangePlan, BusinessProcess,
    Task): список таблиц, поля `Перечисление` (`Ссылка`, `Порядок`), `Константа` (`Значение`), типы из
    `types`; `periodicity`, `registerType`, `actionPeriod` и `baseCalculationRegisters` парсятся
    `ObjectXmlReader` из XML и без блока;
  - виртуальные таблицы: `СрезПоследних`/`СрезПервых` (периодический/непериодический, `Период`),
    `Остатки`/`Обороты`/`ОстаткиИОбороты` накопления (суффиксы ресурсов, включая `Оборот` у
    `ОстаткиИОбороты`), бухгалтерии (счёт/субконто/корсчёт; у `ОстаткиИОбороты` 7 позиций, у
    накопительных — 5), расчёта (включая `ДанныеГрафика` только при `<ActionPeriod>true</ActionPeriod>`);
    параметры (обязательные/опциональные/повторяемые); `RegisterType`:
    у оборотного регистра накопления (`Turnovers`) доступна только `Обороты`, у балансового (`Balance`)
    и регистра без тега — все три, ограничение единое для списка таблиц, схемы, параметров ВТ, групп
    полей и дочерних таблиц; `<Schedule>` регистра расчёта и поля `ДанныеГрафика`/`ScheduleData`: при
    графике — производные поля ресурсов графика с суффиксами `БазовыйПериод`, `ПериодДействия`,
    `ПериодРегистрации`, `ФактическийПериодДействия` (синонимы и типы), без графика — только поля
    регистра расчёта, изменение XML графика инвалидирует кэш полей; канон статической ВТ
    `ФактическийПериодДействия` с алиасами `ФактическиеДействия`/`ActualActionPeriod`; базовые регистры
    расчёта
    (`<BaseCalculationRegisters>`): динамические `База<Имя>`/`Base<Имя>` с каноном по алфавиту,
    алиасом, параметрами `BASE_REGISTER_PARAMETERS` (`ИзмеренияОсновного`, `ИзмеренияБазового`,
    `Разрезы`), полями регистра-хозяина
    (измерения/ресурсы/реквизиты/стандартные поля) и производными базового регистра
    `<Измерение>Разрез`/`<Ресурс>База` плюс `Период`, без статического `База` и реквизитов базового
    регистра; при отсутствии базового регистра в выгрузке — только поля регистра-хозяина, без
    динамических таблиц у регистра без базовых регистров; неизвестная виртуальная
    таблица/неизвестный объект/битый XML/отсутствующий `Configuration.xml` — пустой результат/ошибка без
    исключения; имена объектов из `Configuration.xml` с выходом за корень (`../../outside`, абсолютные
    пути, `a/b`) не читают XML вне корня (`ObjectLocation`/`MetaPathResolver`/`QueryMetadataService`,
    `resolveXml`/`resolveXmlCandidates` → `null`/`[]`, объект пропускается с `incomplete`), а симлинк/
    джункшн наружу (включая сам `Configuration.xml` перед чтением) отклоняется проверкой `realpath`;
    чтение объекта, `Configuration.xml` и расчёт отпечатков идут по проверенному `resolveRealPathInsideRoot`
    пути, а не по исходному имени; относительные дочерние подсистемы (`../../Продажи`)
    находятся внутри корня в `SubsystemXmlService`/`MetadataCache`; изменение размера или содержимого XML
    при неизменном `mtimeMs` (включая правку той же длины — меняется `ctimeMs`) обновляет и верхний,
    и нижний (`ParseObjectXmlCache`) кэш; кэш таблиц и
    полей (повторный вызов не читает XML заново — проверить по mtime/смене файла и инвалидации, включая
    отпечаток зависимости графика/базового регистра); `snapshot` результата `readTables` стабилен при
    неизменных файлах и меняется при изменении XML объекта (его используют для проверки единой версии
    схемы при подтверждении); `ParseObjectXmlCache` проверяется на реальном
    `ObjectXmlReader.read` по размеру/ctime/mtime и имени файла;
  - тест привязки: список видов с таблицами запросов выводится из `META_TYPES[kind].queryTables`;
    для каждого вида `getQueryTableKindDef` определён, `supportsTabularSections` совпадает с
    `META_TYPES`, префикс есть в `ONE_C_TYPE_NAMES`; каждый ключ `QUERY_TABLE_KIND_DEFS` имеет
    `queryTables` в `META_TYPES`;
    `QueryMetadataTableDto.kind` нормализуется; `QueryBuilderStateDto` старые поля `model` ещё
    поддерживаются до этапа 5 (аддитивность) — либо этап 4 не меняет `QueryBuilderStateDto`, только
    `QueryMetadataTableDto`/`QueryMetadataFieldDto` (предпочтительно: `tables` уже передаются в state).
- Готово, когда: тесты метаданных зелёные на фикстурах и temp XML; новый каталог покрыт 100%;
  существующий UI компилируется и его тесты зелёные.

### Этап 5: Миграция контракта UI, хоста и BSL-литерала на `QueryDocument`

- Цель: переключить всё расширение и webview с одно-запросной `QueryModel` на документ, удалить старые
  модули и эвристические отказы, сохранить паритет по одиночному запросу и базовую работу с пакетом.
- Файлы:
  - перенос/замена доменных модулей: `QueryAst.ts` → `QueryModel.ts` (удалить старый одно-запросный
    `QueryModel.ts`), `QueryDocumentParser.ts` → `QueryParser.ts` (удалить старый парсер),
    `QueryDocumentGenerator.ts` → `QueryGenerator.ts` (удалить старый генератор), `QueryValidation.ts`
    (удалить `QueryExpression.ts`); экспорт `parseQueryDocument`/`generateQueryDocument`/
    `validateQueryDocument`/`createEmptyQueryDocument`;
  - `src/domain/query/QueryBuilderProtocol.ts`, `QueryBuilderUiState.ts`;
  - `src/ui/views/queryBuilder/queryBuilderMessages.ts` + новый `queryDocumentMessageParser.ts`,
    `QueryBuilderViewProvider.ts`;
  - `src/infra/query/BslQueryLiteral.ts`;
  - `src-ui/shared/types/queryBuilder.ts`, `src-ui/apps/query-builder/QueryBuilderApp.vue` (базовый
    рендер документа/активной инструкции и предпросмотра пакета; полный редактор — этап 6);
  - тесты: обновить `queryEngine.test.ts` (перенести позитивные/негативные проверки в API документа;
    бывшие отказы `ПОМЕСТИТЬ`, комментарии, `ПЕРВЫЕ`, `ОБЪЕДИНИТЬ`, `ИТОГИ`, подзапросы, виртуальные
    таблицы становятся позитивными, остаются негативные синтаксические), `bslQueryLiteral.test.ts`,
    `queryBuilderMessages.test.ts`, `queryBuilderUiState.test.ts`, `queryBuilderViewProvider.test.ts`,
    `queryBuilderCommands.test.ts`, `queryBuilderE2E.test.ts`.
- Сигнатуры: все из разделов `QueryBuilderProtocol`, `QueryBuilderUiState`, `BslQueryLiteral`; строгий
  парсер сообщений `queryDocumentMessageParser.ts` (публичная точка входа —
  `queryBuilderMessages.ts`, см. раздел выше):
  ```ts
  export function parseQueryDocumentDto(raw: unknown): QueryDocument | undefined;
  export function parseQueryBuilderUiMessage(raw: unknown): QueryBuilderUiIncomingMessage | undefined;
  ```
- Тесты:
  - протокол: валидный документ с пакетом/комментариями/подзапросом/объединением/итогами/виртуальной
    таблицей/выражениями проходит; мусор (не объект, неверный kind, лишние/неизвестные поля, неверные
    enum, бесконечная/слишком глубокая вложенность, `null` в обязательных местах) → `undefined`;
    `update`/`confirm` с `document`; `requestTableFields` с пустым/нестроковым table отклоняется;
  - `QueryBuilderUiState`: клонирование документа, выбор активной инструкции (в т.ч. вне диапазона),
    `applyQueryBuilderDocument`, обновление инструкции, `setQueryBuilderDistinct`/`Top`/`AutoOrder`/
    `TrailingSemicolon` (семантика для активной/последней инструкции по дизайну), добавление/удаление/
    перемещение инструкций с границами (первая/последняя), `requestInitialQueryBuilderFields` по всем
    таблицам документа (пакет/подзапросы/объединения) без дублей и ВТ; `availableQueryBuilderFields` для
    базовой модели (полный резолвер ВТ/подзапросов — этап 6, но интерфейс уже готов);
  - `ViewProvider`: сессия хранит документ; `update` → предпросмотр всего пакета и ошибки валидации;
    `confirm` применяет `WorkspaceEdit` только при валидной модели и неизменном документе; все
    существующие guard-тесты (версия, dirty/disk, устаревшая цель, `applyEdit=false`, отсутствующий
    `Configuration.xml`) мигрируют на `document` и остаются зелёными; `collectQueryTables` заменяется на
    рекурсивный сбор из домена и покрывается пакетом/подзапросом;
  - `BslQueryLiteral`: литерал с ведущими `//` открывается и возвращает `document` с
    комментариями; пакет открывается; прежние отказы (конкатенация, `СтрШаблон`, `%1`, несколько
    литералов, не-запрос) остаются; BOM/EOL тесты E2E обновляются под новый контракт;
  - `queryBuilderE2E`: существующие сценарии (создание с соединением, LF, повторное открытие с
    группировкой) переводятся на `document`/`replaceDocument` и зелёные.
  - 100% patch coverage по изменённым файлам (ветки парсера сообщений, UI-хелперов, хост-обработчиков).
- Готово, когда: старые `QueryModel`/`QueryParser`/`QueryGenerator`/`QueryExpression` удалены; нет
  строк-отказов про временные таблицы/комментарии/ПЕРВЫЕ/объединения/итоги/подзапросы/виртуальные
  таблицы; compile/lint/все связанные тесты зелёные.

### Этап 6: Полный редактор UI, автодополнение ВТ/подзапросов и виртуальных таблиц

- Цель: закрыть UI-требования issue: вкладки/список инструкций, выбор активной, редактирование всех
  конструкций, поля ВТ и подзапросов для автодополнения, предпросмотр всего пакета.
- Файлы:
  - `src/domain/query/QueryFieldResolver.ts` (новый) с чистыми функциями из сигнатур;
  - `src/domain/query/QueryBuilderUiState.ts` — `availableQueryBuilderFields` через резолвер,
    `requestInitialQueryBuilderFields` через `collectQueryMetadataTables`;
  - `src/domain/query/QueryBuilderProtocol.ts` — при необходимости `QueryBuilderStateDto.fields`/
    `tables` для виртуальных таблиц (уже объявлены) и финальные DTO;
  - `src/ui/views/queryBuilder/QueryBuilderViewProvider.ts` — первичная загрузка полей всех метаданных
    таблиц документа (включая виртуальные — ключ полного имени) и по `requestTableFields`; контекст
    `validateQueryDocument(document, { metadataTables })` с множеством известных таблиц (нормализация
    имён);
  - `src-ui/apps/query-builder/components/QuerySelectStatementEditor.vue` (включая `ДЛЯ ИЗМЕНЕНИЯ`
    и многострочное поле `ИНДЕКСИРОВАТЬ ПО`), `QuerySelectBranchEditor.vue`, `QuerySourceEditor.vue`
    (переименование таблицы не сбрасывает ключи параметров), `QueryTotalsEditor.vue` (включая
    `ПЕРИОДАМИ`), `QueryExpressionInput.vue`; обновление `QueryBuilderApp.vue`, `styles.css`;
  - тесты `queryFieldResolver.test.ts`, `queryExpressionListText.test.ts`, расширение
    `queryBuilderUiState.test.ts`, `queryBuilderViewProvider.test.ts`, `queryBuilderE2E.test.ts`.
- Сигнатуры: `collectQueryMetadataTables`, `inferQuerySelectItemName`, `resolveQueryDocumentFields`,
  `QueryResolvedField`, `QueryResolvedSource`, `QueryDocumentFieldsResult`, `QueryFieldResolverContext`;
  UI-хелперы `moveQueryBuilderStatement`, `addQueryBuilderSelectStatement`,
  `addQueryBuilderDropStatement`, `removeQueryBuilderStatement`, `updateQueryBuilderStatement`.
- Тесты:
  - резолвер полей: ВТ из `ПОМЕСТИТЬ` с псевдонимами (`КАК`), без псевдонима (`Т.Поле` → `Поле`),
    `*` по известным/неизвестным полям, вложенная выборка одной колонкой (`Т.Товары.(...)` → `Товары`,
    явный псевдоним → псевдоним, `Q.Товары` в подзапросе), бюджет
    раскрытия `MAX_QUERY_RESOLVED_FIELDS`, ВТ в последующих инструкциях, соединения с ВТ, подзапрос в `ИЗ`
    (поля его `select`), вложенные подзапросы, объединения (поля последующих инструкций не смешиваются),
    виртуальная таблица берёт поля из `metadataFields` по полному имени (включая `...Оборот` у
    `ОстаткиИОбороты`); пустой документ/источник без
    псевдонима/пустая таблица; `inferQuerySelectItemName` для имени/квалифицированного имени/вызова/
    одного вложенного поля; `collectQueryMetadataTables` обходит выражения `indexBy`;
  - резолвер: маркер `*` в источнике делает набор полей неизвестным (`fieldsKnown: false`) и не попадает
    в `fields`;
  - UI-state: автодополнение полей ВТ, созданной предыдущей инструкцией, для активной инструкции;
    активная инструкция `УНИЧТОЖИТЬ` не даёт полей; смена активной; операции добавления/удаления/
    перемещения сохраняют комментарии и `terminated`; `trailingSemicolon` переключает завершение
    последней инструкции; предпросмотр (через `update`) содержит весь пакет; ошибки валидации
    показываются, но локальный документ не откатывается; преобразование вида источника
    (`QuerySourceConversion`) сохраняет псевдоним/комментарии и даёт пустой `table`/дефолтный подзапрос;
    итеративный `cloneQueryDocument` сохраняет
    прототип/собственный `__proto__`/`undefined` и работает с reactive Proxy; плоские цепочки
    `fieldAccess` 5000+ `.Б` и суммы из 5000 слагаемых проходят клон и отправку `update`/`confirm` без
    `RangeError` (тест с фиктивным sink проверяет клонирование и накопление сообщений в массиве, но не
    подтверждает приём цепочки реальным `postMessage` VS Code; фактическое подтверждение суммы >1024
    отклоняется контрольным roundtrip);
    `withinJsonSerializationDepth` ограничивает фактическую вложенность JSON-контейнеров 1024;
  - ViewProvider: игнорирование сообщений с чужим `sessionId` после переоткрытия панели и восстановление
    текущего сеанса по `ready` со старым `sessionId`, отказ открытия
    по фактической глубине JSON; отказ `confirm` при смене `snapshot` каталога между `readTables` и
    `getTableFields`; запрос полей для виртуальной таблицы (`РегистрНакопления.ТоварыНаСкладах.Остатки`),
    подзапроса и пакета; повторный запрос не дублирует; `collectQueryMetadataTables` не просит поля ВТ;
    подтверждение пакета с ВТ проходит `validateQueryDocument` и сохраняет порядок/комментарии;
    состояние/предпросмотр используют снимок каталога без повторного `readTables`, а `confirm`
    перечитывает каталог и подхватывает объект, добавленный в XML после открытия панели (снимок влияет
    на состояние и предпросмотр; при успешном полном повторном чтении `confirm` проверяет по его
    результату, а при ошибке/неполном чтении — только структурно, как и для CFE); потеря
    черновика (`lostDraft`/`pendingDocument`) блокирует `confirm` до валидного `update`, а успешный
    `update` снимает статус блокировки черновика, не стирая чужие статусы;
  - Vue-компоненты проверяются compile/typecheck и E2E (fake webview получает/отправляет новый протокол,
    начальное состояние содержит документ/активную инструкцию/таблицы); поведенческая логика — в
    `QueryBuilderUiState` и `QueryFieldResolver`, чтобы не тащить Vue-рантайм в unit.
  - 100% patch coverage по резолверу/хелперам/изменениям ViewProvider.
- Готово, когда: все конструкции из issue открываются, редактируются и генерируются через UI-логику;
  compile (tsc + vue-tsc)/lint/связанные тесты зелёные.

### Этап 7: E2E-корпус, граничные случаи BSL, производительность, документация и очистка

- Цель: подтвердить приёмку issue на реальных сценариях и убрать остатки старого поведения.
- Файлы: `src/test/suite/queryBuilderE2E.test.ts`, `src/test/suite/bslQueryLiteral.test.ts`,
  при необходимости `src/domain/query/QueryParser.ts`/`QueryTokenizer.ts` (лимиты глубины/защита),
  `docs/bsl-language-support.md`; тесты производительности/лимитов в `queryDocumentParser.test.ts`.
- Тесты:
  - E2E на временных BSL-файлах и метаданных `example/2.21/src/cf` (и `example/2.21/src/cfe/EVOLC`, где
    уместно): открытие пакета с `ПОМЕСТИТЬ`/`УНИЧТОЖИТЬ`, виртуальными таблицами, `ОБЪЕДИНИТЬ`,
    `ИТОГИ`, `ПЕРВЫЕ`, подзапросами, комментариями `//`, рус/англ ключевыми словами; правка через
    `update`/`confirm`; проверка, что все комментарии сохранились в BSL-литерале, порядок инструкций и
    завершающие `;` корректны; повторное открытие сохранённого запроса даёт тот же документ (roundtrip);
  - BSL-границы: файл с BOM и CRLF, файл с LF; литерал с ведущими комментариями; пакет с `;`;
    кавычки/апострофы и символы `/*` внутри строки; отказ при конкатенации/`СтрШаблон`/`%1`/нескольких
    литералах не меняет файл; цель правки устарела/документ изменён — файл не меняется;
  - проверка отсутствия старого отказа: тест на тексте, где раньше было «Временные таблицы
    (ПОМЕСТИТЬ) не поддерживаются», теперь проходит парсер и генератор; поиск по `src/` не находит
    старых сообщений-отказов в `QueryParser.ts`/`BslQueryLiteral.ts` (тест или review-чеклист);
  - производительность/устойчивость: большой запрос (тысячи токенов/сотни полей) разбирается и
    генерируется за линейное время без падений; глубокая вложенность (скобки/подзапросы) ограничена
    явным лимитом с `kind: 'unsupported'` и причиной, без stack overflow; повторные `getTableFields`
    используют кэш;
  - `queryEngine.test.ts`: удалить/заменить устаревшие ожидания отказов, добавить явный тест-регресс
    «пакет с ВТ и комментариями» на уровне домена;
  - документация: переписать раздел «Конструктор запросов 1С» в `docs/bsl-language-support.md`:
    поддерживаемый синтаксис (пакет/ВТ/виртуальные таблицы/объединения/итоги/подзапросы/комментарии),
    правила размещения, ограничения (динамическая сборка BSL, лимиты вложенности), каталог метаданных и
    виртуальных таблиц, протокол/архитектура и список тестов; убрать раздел «Отклоняемые конструкции»
    или заменить его актуальным списком синтаксических/семантических ошибок.
- Готово, когда: все тесты issue и полный `bash .claude/scripts/qa-gate.sh` зелёные, 100% patch coverage,
  документация соответствует поведению, `reviewer` не находит нарушений слоёв/контрактов.

## Риски и ограничения

- **Потеря комментариев/trivia**: главный риск при нормализации форматирования. Митигация: комментарии
  привязываются на уровне лексера к следующему токену/trailing, переносятся в AST; инвариантный тест
  сверяет последовательность `raw` комментариев исходника и сгенерированного текста на корпусе; отдельные
  тесты для комментариев между токенами, внутри списков, в конце файла, внутри выражений и после `;`,
  включая комментарии `ДЛЯ ИЗМЕНЕНИЯ` и `ПЕРИОДАМИ` (у аргументов, запятых и закрывающей `)`). В
  `QueryExpressionListText` комментарии берутся только из нового текста (они видны и редактируются в
  поле, поэтому удалённый комментарий не наследуется); поле «Вложенные поля» — многострочное `textarea`,
  чтобы не терять перевод строки между комментарием и именем.
- **BOM/EOL и безопасная замена BSL-литерала**: `WorkspaceEdit` должен работать с исходным `TextDocument`
  (EOL из `document.eol`, BOM файла не дублировать/не терять), `readFileText` для snapshot сравнивает без
  BOM; тесты на BOM+CRLF и LF; `encodeBslStringLiteral` не меняет контракт, экранирует `"` и ставит `|`
  на каждой строке, включая строки комментариев и пакеты. Не заменять литерал, если он часть конкатенации/
  `СтрШаблон`/плейсхолдеров: `%`, слитный со следующей цифрой (`%1`, `%2`), считается неоднозначным
  плейсхолдером даже после операнда (`5 %2` отклоняется), а однозначный остаток `5 % 2` с пробелом
  открывается; комментарии лексер отбрасывает (`// %1` допустим); содержимое строкового токена запроса
  проверяется как обычный текст `/%\d/u` без повторной токенизации, поэтому `//` внутри строки
  (`"https://x/%1"`) не скрывает плейсхолдер.
- **Совместимость существующих тестов и API**: удаление `QueryModel`/`QueryParser`/`QueryGenerator`/
  `QueryExpression` в этапе 5 ломает все их потребители; миграция выполняется одним этапом вместе с
  протоколом, Vue и тестами, до этого новые модули сосуществуют со старыми. `tokenizeQuery` сохраняет
  прежний контракт для `SdblEditing.ts`; `MetaObject`/`ObjectXmlReader` изменения только аддитивные.
  Проверить `queryBuilderViewProvider.test.ts` (большой набор guard-тестов) и `queryMetadata.test.ts`
  (`deepStrictEqual` DTO) — обновить ожидания, не ослабляя проверки.
- **Ложные отказы/пропуск конструкций**: нельзя вводить эвристические запреты (`ПЕРВЫЕ`, `ИТОГИ`,
  `ПОМЕСТИТЬ`, виртуальные таблицы, подзапросы) и нельзя принимать неизвестное как raw. Парсер разбирает
  полную грамматику; синтаксически некорректное — `invalid` с причиной, а превышение `MAX_QUERY_DEPTH = 64`
  (вложенность скобок/подзапросов/выражений, цепочки `НЕ` и `+`/`-`) или `MAX_QUERY_FLAT_CHAIN = 1024`
  (плоская бинарная цепочка) — `kind: 'unsupported'` без частичного документа и без изменения текста;
  правила размещения `УПОРЯДОЧИТЬ ПО`/`ИТОГИ` проверяются явно; спорные платформенные конструкции
  (например, табличные функции) не отклоняются парсером без необходимости, а проверяются валидацией при
  наличии метаданных.
- **Округление/форматирование литералов**: не преобразовывать числа через `Number`, не нормализовать
  строки/даты; хранить `raw`; `!=`→`<>` и канонические русские ключевые слова — единственная
  нормализация; AST парсера канонизирует имена функций/агрегатов, чтобы `parse→generate→parse` был
  структурно равен при англ. исходнике.
- **Производительность**: большие пакеты и тысячи объектов в `Configuration.xml`; список таблиц с
  виртуальными таблицами может раздуть состояние webview. Митигация: кэш таблиц и полей по отпечатку
  файлов (с отпечатками обоих путей-кандидатов XML и зависимостей XML графика/базового регистра),
  ленивая загрузка полей по `requestTableFields`,
  линейный лексер/парсер без regex-бэктрекинга, лимиты `MAX_QUERY_DEPTH = 64` (глубина вложенности) и
  `MAX_QUERY_FLAT_CHAIN = 1024` (плоские бинарные цепочки) с явным отказом `unsupported`, итеративные
  разбор/форматирование/валидация/обход резолвера и клонирование документа (`cloneQueryDocument` без
  `JSON.stringify`), устойчивость к плоским цепочкам 5000+ узлов, проверка фактической JSON-глубины
  `withinJsonSerializationDepth` до открытия панели (`MAX_JSON_SERIALIZATION_DEPTH = 1024`),
  отсутствие повторного `parseObjectXml`
  на каждый запрос и `readTables` на каждое `update` (снимок каталога, перечитывание при `confirm`);
  тест большого запроса.
- **God-объекты (~800 строк)**: парсер/генератор/валидация/резолвер/форматтер/парсер сообщений и Vue
  дробятся на отдельные модули/компоненты (см. «Затрагиваемые слои/файлы»); контролировать размер при
  ревью, не складывать все ветки AST в один `QueryParser.ts`/`queryBuilderMessages.ts`.
- **Границы слоёв и `any`**: домен не импортирует `vscode`/`fs`/`path`; `infra/query` не импортирует
  `vscode`; UI не парсит XML; в строгом разборе сообщений webview использовать только `unknown` и явные
  type guard/`asRecord`, без `as any`; `QueryBuilderStateDto`/`QueryDocument` остаются JSON-safe.
- **Совместимость метаданных и `META_TYPES`**: не создавать новый словарь префиксов видов; каталог
  `QueryTableCatalog` ключуется `MetaKind`, префиксы — из `ONE_C_TYPE_NAMES`, тест проверяет соответствие
  `META_TYPES`; новые поля `MetaChild.types`/`MetaObjectProperties.periodicity`/`registerType`/
  `actionPeriod`/`baseCalculationRegisters`/`schedule` заполняются только в `infra/xml/ObjectXmlReader`,
  без regex вне `infra/xml` и без изменения `PropertySchema`/ruleset. Имена объектов из `Configuration.xml`
  недоверенные: `ObjectLocation` проверяет безопасные сегменты, containment и физическую цель
  (`resolveRealPathInsideRoot`/`realpathSync`) внутри корня выгрузки (проверка действует для
  `MetaPathResolver` и `QueryMetadataService`), поэтому существующий симлинк/джункшн наружу не читается;
  чтение XML объекта и `Configuration.xml`, а также `statSync`-отпечатки выполняются по проверенному
  realpath, а не по исходному имени; остаточная гонка TOCTOU при замене промежуточного каталога
  проверенного пути между `realpathSync` и открытием сохраняется и для полной защиты требует открытия
  по файловому дескриптору;
  относительные дочерние подсистемы
  ищутся `findRelativeObjectXmlInFolder` с containment относительно корня; кэши `QueryMetadataService` и
  `ParseObjectXmlCache` согласованы по отпечатку `mtimeMs:size:ctimeMs`; кэш полей регистра расчёта
  учитывает отпечаток XML графика из `<Schedule>` и базового регистра из `<BaseCalculationRegisters>`.
  Суффиксы производных полей `ДанныеГрафика` и состав полей `База<Имя>` (поля регистра-хозяина и
  производные `<Измерение>Разрез`/`<Ресурс>База`) требуют сверки со справкой платформы; канон
  `ФактическийПериодДействия` взят по справке 1С (проверка
  на реальной платформе целевой версии не выполнялась).
- **Поведение при отказе**: все существующие guard'ы `QueryBuilderViewProvider.confirm` (версия документа,
  закрытие/переоткрытие, disk snapshot, актуальность цели, `applyEdit`) сохраняются для `QueryDocument`;
  при ошибке валидации/разбора сообщения панель показывает статус, документ не меняется.
