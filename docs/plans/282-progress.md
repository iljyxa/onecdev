# Прогресс длительных операций (#282)

База — origin/main. Трек LARGE. Рецепты [команд](../recipes/ui-commands.md), [базы](../recipes/database.md) и [хранилища](../recipes/repository.md). См. [замеры reloadEntries](../architecture.md#замер-фаз-reloadentries-строки-perf) и [правила UX](../vscode-extension-best-practices.md).

## Критерии приёмки

- Одна операция владеет строкой состояния и сообщением навигатора до окончания последнего await, включая очистку и обновление дерева. Для короткой работы индикатор не появляется. Отмена доступна только во время прерываемой работы. Старые callbacks и таймеры после завершения или замены операции ничего не меняют.
- Импорт CF/CFE через CLI и агент показывает подготовку, выгрузку, перенос, кэши и навигатор. В пакете видны текущая цель, её номер и размер пакета отдельно от номера шага. Общий reload показывать один раз. Полное обновление показывает также проверку и обновление базы, различает ошибку до и после изменения базы, после переноса файлов и при обновлении кэшей.
- Для хешей учитывается каждый проверенный файл, включая повторное использование. Для метаданных отдельное сообщение. Знаменатель только из имеющегося списка. Для неизвестного объёма видны активность и время. Процент агента исчезает при смене шага. Общий процент не вычисляется.
- Фильтр показывает число проверенных конфигураций и файлов над деревом, собственные захваты доступны сразу. Перезапуск и выключение инвалидируют старые события. Сохранение файла и фоновая сверка остаются тихими.
- Загрузка в базу различает поиск, подготовку, загрузку и применение, включая переход к полной. Пакеты CFE, ручная сверка и продолжение захватов #281 показывают цель и число завершённых целей без повторного подсчёта при fallback.

## Общие контракты и ограничения

В новом src/domain/OperationProgress.ts определить следующий контракт (все поля данных readonly).

```ts
interface ProgressCount { done: number; total?: number }
interface OperationProgress {
  operation: string;
  target?: string;
  targets?: ProgressCount;
  step: number;
  steps: number;
  phase: string;
  files?: ProgressCount;
  percent?: number;
}
type ReportProgress = (event: OperationProgress) => void;
type ReportFiles = (done: number, total?: number) => void;
```

В src/ui/commands/operationProgress.ts экспортировать
`formatOperationProgress(event: OperationProgress, elapsedMs: number): string` и
`startOperationProgress(services: Pick<CommandServices, 'setTreeProcessingState'>): { report: ReportProgress; dispose(): void }`.
Шаги с единицы, targets.done — завершённые цели, текущая до завершения имеет номер done + 1. Время с начала этапа. Для общих подопераций передавать функцию отчёта, а не создавать нового владельца. Существующий setTreeProcessingState и WorkingSetFilterStatus.message достаточны. Внутренние имена этапов определяет сценарий, избегать разбора текста локализованных сообщений. Для новых параметров существующих функций использовать необязательный последний аргумент, сохраняя прежних потребителей.

META_TYPES, MetaPathResolver, PropertySchema, TypedFieldPropertyRules и XML ruleset остаются без изменений. Использовать текущие перечислители и построители, сохранять байты XML, BOM/EOL, исключения при зеркалировании, порядок подавления watcher и finishPostMutation. В domain и infra нет vscode. Не менять границы аренды guard, не ждать уведомлений под арендой. Не добавлять логику в большие файлы, выносить её в профильные модули. В тестах использовать временные копии example/2.21/src/cf и cfe/EVOLC, никогда не писать в example.

## Этапы и владение файлами

Каждый этап начинает с регрессии, завершает связанными тестами, compile и lint. После этапа 1 независимы 2, 3 и 4. Этапы 5 и 6 используют готовые результаты 3 и 4, могут идти параллельно при соблюдении границ. У каждого этапа отдельный файл тестов в src/test/suite либо соответствующие существующие тесты. Одновременные сборки с очисткой out не запускать.

### 1. Общий контракт и представление

- Владение — два новых файла из раздела контрактов, тест operationProgress.test.ts. Для показа использовать существующие begin/update/endConfigurationOperationStatus из ext/ExtensionCommandRunner.ts и setTreeProcessingState. При необходимости выделить адаптер статуса из runner с обратным экспортом до начала этапа 4.
- Отложить первый показ на 300 мс, объединять частые события примерно до 10 обновлений/с с доставкой последнего, обновлять секунды при отсутствии данных. Снимать таймеры и балансировать begin/end ровно один раз. Для тестов отделить управление временем от VS Code.
- Проверить известный и неизвестный размер, нулевой счётчик, этапы и цель, смену фазы с процентом, короткую работу, частый поток, тишину, повторное закрытие, старый report и dispose после нового запуска.

### 2. Фильтр

- Владение — infra/cache/FileStatIndex.ts, UnloadedChangesScanner.ts, ui/tree/WorkingSetFilterController.ts, их тесты. Добавить `onFiles?: ReportFiles` последним параметром buildHashSnapshotWithStatIndexAsync и scan. Считать после accumulator.record. Для параллельного Promise.all суммировать последние значения по конфигурациям текущего поколения. Оповещать onDidChangeStatus без перестроения дерева на каждый файл.
- Тесты — холодный и повторный проход с индексом, отсутствие baseline, две конфигурации, ошибка одной, устаревшие сообщения после rescan и toggle, сохранение без полного пересчёта. Проверить видимость захватов до завершения.

### 3. Файлы, кэши и отзывчивость

- Владение — infra/agent/DirectorySnapshot.ts, infra/cache/HashCache.ts, MetadataCache.ts, infra/fs/ConfigurationChangeDetector.ts, Container.ts, ui/tree/MetadataTreeProvider.ts, новые профильные модули фоновой работы, при необходимости vite.node.config.ts и их тесты. Не менять FileStatIndex.ts. Предоставить рядом с синхронными функциями `syncDirectorySnapshotAsync(sourceDir: string, targetDir: string, onFiles?: ReportFiles): Promise<void>`, `collectSnapshotProjectFilesAsync(sourceDir: string, targetDir: string): Promise<string[]>`, `buildHashSnapshotAsync(scopeKey: string, configDir: string, onFiles?: ReportFiles): Promise<HashCacheSnapshot>`, `saveMetadataCacheForEntryAsync(projectRoot: string, scopeKey: string, entry: ConfigEntry): Promise<void>`.
- Использовать существующие асинхронные примитивы или фоновый процесс с теми же синхронными построителями. Проверить наличие точки входа в сборке и запуск под Electron и из тестов. Не публиковать частичный кэш. В reloadEntries избежать повторной блокировки на подготовке и чтении, дождаться результата перед refresh, исключить применение устаревшей подготовки. Сохранить синхронные API для остальных потребителей.
- Исходные замеры оркестратора на увеличенной временной 2.21 (6161 файл) — хеши 136 мс, построение метаданных 5762 мс, чтение 422 мс, cpSync 891 мс. Сравнить холодный и готовый проход с периодическим таймером в вызывающем процессе. Проверить промежуточные события, идентичность снимков, удаление лишнего, сохранение исключений, ошибку и очистку ресурсов.

### 4. Импорт и загрузка

- Владение — ui/commands/ext/{configurationOperation,ExtensionCommands,ExtensionCommandRunner}.ts, infra/agent/AgentOperationService.ts, cli/commands/{refreshHashCache,importConfiguration,importGitChanges}.ts и профильные модули этих сценариев, тесты. Начать с импорта. В ConfigurationProgressHooks добавить `readonly onProgress?: ReportProgress`, передавать контекст цели из пакетного цикла. Общий владелец охватывает reloadEntries. Подключить API этапа 3 после его готовности. Оставить самостоятельный режим runner для вызовов без внешнего владельца.
- Разделить прерывание процесса и длительность общего статуса. Для CLI использовать структурированные события из места фактической работы, фильтровать служебные строки, ограничивать частоту на источнике, не ломать вывод CLI. Для агента привязывать процент к текущей операции Конфигуратора. Не дублировать уведомления на вложенных шагах.
- Тесты — CF/CFE, CLI/агент, одиночный и пакетный импорт, задержанный reload, отмена процесса и ошибка переноса, частичная загрузка, отказ и переход к полной, сбой применения. Проверить последовательность и завершение единственного индикатора.

### 5. Хранилище

- Владение — ui/commands/repository/{RepositoryFullUpdate,RepositoryExistingLocks,RepositoryLockStatusCommands,RepositoryCommandRunner,RepositoryDatabaseSync,RepositoryFileSyncShared}.ts и соответствующие тесты. Охватить inspectRepositoryReplacement → CLI update → acquireFullDump → applyFullDump → finishPostMutation → resumeRepositoryLocks. Зафиксировать факт успешного обновления базы до выгрузки и факт переноса до кэшей. Сохранить обработку предупреждений, явно сообщить, что применилось и что осталось несогласованным. Использовать асинхронные операции этапа 3.
- #281 уже реализована в syncEligibleLocks/importBatch. Передать необязательный `report?: ReportProgress` в resumeRepositoryLocks и внутренние шаги. Считать завершённые объекты при разбиении неудачного пакета, не учитывать неудачную попытку повторно. Ручную сверку подключить в refreshRepositoryLockStatuses, не включать в polling.
- Тесты — отказ пользователя, занятый guard, ошибка update, dump и применения, ошибка кэша, очистка temp, несколько собственных захватов с fallback и частичным результатом, несколько целей ручной и фоновой сверки.

### 6. Пакеты CFE

- Владение — ui/commands/ext/{CfeBatchCommands,CfeBatchCommandRunner}.ts, cli/commands/{loadCfeAll,dumpCfeAll,cfeBatchShared}.ts и их тесты. Передавать `report?: ReportProgress` из команды в runner и события из существующих циклов CLI через механизм этапа 4. Не менять CfeBatchReport и формат манифеста.
- Проверить выгрузку и загрузку двух целей, пропуск, сбой второй, отмену, отсутствие лишнего показа при пустом списке и сохранение итогового отчёта.

## Завершение

После интеграции повторить замеры с холодным и готовым кэшем, зафиксировать ограничения проверки без подключения к 1С. Выполнить QA по origin/main, ревью и актуализацию профильных документов по [протоколу LARGE](../agentic-pipeline.md#трек-large-архитектор-и-реализатор).
