/**
 * Общие правила MCP-сервера onecdev для ИИ-агентов (#352).
 *
 * Полные таблицы путей и контрактов — в `docs/mcp-paths.md`; здесь только
 * короткая справка, которую клиент читает по запросу как MCP-ресурс, чтобы не
 * раздувать `tools/list` повторами общих правил в каждом описании.
 * Модуль без `vscode`, чтобы константы могли использовать и тесты, и CLI.
 */
export const MCP_GUIDE_RESOURCE_URI = 'onecdev://guide/mcp-tools';

export const MCP_GUIDE_MIME_TYPE = 'text/markdown';

export const MCP_GUIDE_TEXT: string = [
  '# onecdev MCP — краткая справка',
  '',
  '## Канонические пути',
  '- Только русский канон: коллекции во множественном числе (`Справочники.Контрагенты`, `Документы.РасходТовара`, '
    + '`РегистрыСведений.КурсыВалют`), подсистемы и псевдо-корни — в единственном (`Подсистема.Продажи.Розница`, '
    + '`Конфигурация`, `Расширение`).',
  '- Сегменты CamelCase через точку; английские алиасы (`Catalog.X`) и legacy-формы отклоняются.',
  '- Реквизиты и табличные части — прямые сегменты (`Справочники.Контрагенты.ИНН`). Внутри ТЧ и URL-шаблона '
    + 'сегмент-контейнер возвращается: `Справочники.Контрагенты.ТабличнаяЧасть.КонтактныеЛица.Реквизит.ФИО`, '
    + '`HTTPСервисы.X.URLШаблон.T.Метод.M`.',
  '- При нескольких конфигурациях или расширениях передавайте `configuration` (имя из `onecdev_workspace_overview`).',
  '',
  '## Порядок работы',
  '1. `onecdev_workspace_overview` — конфигурации, расширения, корни и счётчики.',
  '2. Найти существующий путь: `onecdev_resolve_path` (проверка канона и `exists`), `onecdev_list_metadata`, '
    + '`onecdev_tree`, `onecdev_search_metadata`.',
  '3. Создать корневой объект: `onecdev_add_metadata({ kind, name, configuration?, templateType?, synonym?, comment?, properties?, type? })`; `kind` — '
    + 'русское название типа из enum (например, `"Справочник"`, `"Документ"`, `"Регистр сведений"`, `"Общий макет"`). '
    + 'Для `"Общий макет"` `templateType` задаёт содержимое (по умолчанию `"Табличный документ"`). '
    + '`synonym`, `comment`, `properties` и `type` (у типизированных видов) применяются сразу при создании.',
  '4. Дочерние элементы — отдельные `onecdev_add_*`: `add_attribute`, `add_addressing_attribute`, '
    + '`add_tabular_section`, `add_command`, `add_template`, `add_dimension`, `add_resource`, `add_enum_value`, '
    + '`add_column`, `add_url_template`, `add_method`. `path` — владелец; для `add_column` — табличная часть '
    + '(`Справочники.X.КонтактныеЛица`), для `add_url_template` — HTTP-сервис (`HTTPСервисы.X`), для `add_method` — '
    + 'URL-шаблон (`HTTPСервисы.X.URLШаблон.T`). У дочерних tools те же `synonym`, `comment`, `properties`, а у '
    + 'типизированных — `type`. Формы — `onecdev_add_form` (`parentPath`, `name`, …); вложенные '
    + 'подсистемы — `onecdev_compile_subsystem`.',
  '5. Проверить результат: `onecdev_validate_metadata`, `onecdev_validate_configuration`, `onecdev_validate_form`, '
    + '`onecdev_validate_subsystem`, `onecdev_validate_role`, `onecdev_validate_mxl`, `onecdev_validate_skd`, '
    + '`onecdev_validate_command_interface`, `onecdev_validate_external_object`.',
  '',
  '## Неинтерактивность и подтверждения',
  '- MCP никогда не показывает диалоги, QuickPick и уведомления редактора; ошибки возвращаются как `isError` с '
    + 'понятным текстом.',
  '- `confirm: true` обязателен для необратимых операций (`onecdev_load_cf`, `onecdev_load_all_cfe`) и запуска '
    + 'Конфигуратора с подключением к базе проекта. Сборка внешнего объекта (`onecdev_build_external_object`) '
    + 'запускает Конфигуратор во временной файловой ИБ и `confirm` не требует. '
    + 'В `onecdev_execute_command` `refresh` выполняется сразу без `confirm`; '
    + '`updateChangedConfigurations` загружает изменения проекта в базу; сначала вызывайте без `confirm` — если нужна полная загрузка с перезаписью '
    + 'конфигурации базы, вернётся `decision-required` с `continueWith`. `confirm: true` действует на весь исходный '
    + 'выбор целей (включая `all: true`), поэтому перед подтверждением сузьте выбор до `configurations` с точным именем '
    + 'из `onecdev_workspace_overview` (не `targetLabel` из `decision.data`) или убедитесь, что согласны на полную '
    + 'загрузку всех выбранных. Если часть целей уже выполнена (`completed`), повторите вызов для оставшихся целей по '
    + 'их точным именам: `continueWith` с исходным списком может вернуть `invalid-selection`. `importConfigurations` '
    + 'выгружает конфигурации из базы в проект с перезаписью локальных исходников и требует `confirm: true`. '
    + 'Без подтверждения возвращается `decision-required` с конкретными выбранными именами в `decision.continueWith`; '
    + 'локальные файлы сохраняются. Подтверждение также разрешает ответ «Да» на вопросы Конфигуратора.',
  '- Мутации проходят проверки поддержки и захвата хранилища; XML и файлы меняйте только через инструменты onecdev.',
  '',
  '## Файлы исходных метаданных',
  '- `onecdev_list_metadata_files` и `onecdev_read_metadata_file` читают XML-выгрузку CF/CFE по каноническому пути. '
    + 'В `read_metadata_file` передавайте ровно одно из `fileKind` или `relativePath` (из списка); есть пагинация '
    + '`offset`/`limit`, возвращаются размер, `BOM`, `EOL` и признак усечения.',
  '- `.bsl`-модули и бинарные файлы этими инструментами не читаются.',
  '',
  '## Окружение проекта',
  '- `onecdev_get_environment` и `onecdev_set_environment` читают и меняют несекретные поля `env.json` '
    + '(`ibConnection`, `dbUser`, `platformPath`, `v8Version`); смена `ibConnection`/`dbUser` сбрасывает сохранённый пароль.',
  '- `onecdev_set_db_password` сохраняет пароль базы в SecretStorage; пароль не возвращается, не логируется и не '
    + 'пишется в `env.json` — в ответе только `dbPasswordSet`.',
  '- `onecdev_list_database_extensions` читает список расширений, подключённых к базе проекта, и отмечает '
    + '`connectedToProject` для уже выгруженных в `src/cfe`; инструмент только читает и не показывает UI.',
  '',
  '## Проверка платформой 1С',
  '- `onecdev_check_platform` запускает `/CheckModules` (`mode: "syntax"`) или `/CheckConfig` '
    + '(`mode: "configuration"`) во временной файловой ИБ: возвращает `clean` и `diagnostics` '
    + '(relativePath, line, column, severity, message). Проект и база не изменяются, UI не показывается; '
    + 'для расширения укажите `target: "cfe"` и `extension`.',
].join('\n');

export const MCP_SERVER_INSTRUCTIONS: string =
  'Инструменты onecdev работают с каноническими русскими путями (Справочники.Контрагенты). '
  + 'Полные правила и порядок работы — в MCP-ресурсе onecdev://guide/mcp-tools; необратимые операции требуют confirm: true.';
