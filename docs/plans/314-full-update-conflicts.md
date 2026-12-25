# План: Полное обновление из хранилища с разрешением конфликтов локальных файлов (#314)

Основание: issue #314; ветка `feat/issue-314-full-update-conflicts` от `origin/main`.
Затрагивает подсистему хранилища (`docs/recipes/repository.md`), MCP-регистрацию (`docs/recipes/mcp-server.md`) и
кэши хешей/stat-индекс (`docs/architecture.md`, раздел «Stat-индекс рабочего дерева»). Рабочие правила — `CLAUDE.md`
и `docs/project-rules.md`; описание модели синхронизации — `docs/repository-file-sync.md`.

## Критерии приёмки

1. Команда UI `onecdev.repository.fullUpdate` и MCP-вызов полного обновления не выполняют шаг «Проверка локальных
   изменений», не показывают общий диалог подтверждения и не вызывают `UnloadedChangesScanner.scan` /
   `inspectRepositoryReplacement` до получения из хранилища.
2. Получение выполняется тем же пакетным запросом Конфигуратора `/ConfigurationRepositoryUpdateCfg -force` (с
   `-Extension` для расширения), без `-ObjectsFile` и без `-revised`; семантика `-force` не меняется.
3. После успешного получения выполняется полная выгрузка в временный каталог; при отказе получения файлы проекта не
   меняются; при отказе выгрузки файлы проекта не меняются, а результат/сообщение явно говорит об уже обновлённой базе.
4. Перед переносом строится трёхсторонний план (L — проект, R — выгрузка, B — хеш-кэш + эталоны захватов) через
   `RepositoryMergePlanner`/`RepositoryMergeApplier`:
   - совпадающие файлы не перезаписываются (`noop`);
   - файлы без локальных правок молча обновляются, добавляются и удаляются;
   - расхождения с локально изменёнными, добавленными, удалёнными файлами, двоичные файлы и файлы с несохранёнными
     редакторами дают один диалог конфликтов («Сравнить» / «Заменить» / закрытие = оставить локальные правки);
   - при отсутствии надёжной базовой линии или появлении новых локальных правок во время операции расходящиеся файлы
     не перезаписываются без явного решения пользователя/агента.
5. После применения: хеш-кэш описывает выгрузку из базы; оставленные локальные расхождения видны в рабочем наборе
   изменений как незагруженные; `Configuration.xml` и `ConfigDumpInfo.xml` обновлены согласованно; эталоны захватов
   (снимки единиц и root-манифест) обновлены без повторного хеширования файлов; обновлены кэш метаданных, навигатор,
   post-mutation и readonly-состояние; продолжение собственных захватов работает после полного обновления.
6. При вызове через MCP полное обновление выполняется без подтверждения запуска; при конфликтах возвращается
   структурированный результат (`outcome: 'conflict'`, список конфликтов, варианты решения, данные для сравнения,
   сведения о частично выполненной операции, `pendingId` и точный следующий вызов). Продолжение — отдельным вызовом
   `onecdev_repository_update` с `pendingId` и `resolution`, с проверкой актуальности состояния; при устаревании —
   `outcome: 'stale'` без записи. В MCP-режиме не вызываются модальные диалоги, уведомления с кнопками и окна
   сравнения VS Code.
7. Повторное полное обновление крупной конфигурации без локальных правок не перехеширует неизменённые файлы: при
   валидных `ConfigDumpInfo.xml` и тёплом `FileStatIndex` число прочитанных/перехешированных файлов проекта и
   неизменённых файлов выгрузки равно 0 (кроме файлов корня/новых/изменённых единиц). В журнал пишутся фазы, время
   каждой фазы, число просмотренных файлов и число реально прочитанных/перехешированных файлов. Замеры «до/после» на
   крупной конфигурации приложены к issue #314.
8. `npm run compile`, `npm run lint`, связанные тесты и `bash .claude/scripts/qa-gate.sh` — без ошибок; изменённый код
   покрыт на 100% (`coverage:changed`).

## Затрагиваемые слои/файлы (по рецепту `docs/recipes/repository.md`)

### infra (без `vscode`)

- `src/infra/repository/RepositoryFullUpdatePlan.ts` — **новый**: быстрый однопроходный сбор L/R/B для всей
  конфигурации, использование `FileStatIndex`, `HashCache`, `ConfigDumpInfo.xml` для пропуска неизменённых единиц,
  метрики и ленивое хеширование только расходящихся файлов.
- `src/infra/repository/RepositoryFullUpdateMetrics.ts` — **новый** (если не оставлять метрики в плане): тип метрик,
  `formatFullUpdateMetrics`, фазовая обёртка времени.
- `src/infra/repository/RepositoryFullUpdatePending.ts` — **новый**: сохранение pending-сессии MCP (копии версий
  выгрузки для конфликтов, метаданные, отпечатки состояния), проверка свежести, применение решения через
  `RepositoryMergeApplier`, очистка/ротация.
- `src/infra/repository/RepositoryMergePlanner.ts` — расширить `MergeFileState` необязательным `localStat` (для
  дешёвой перепроверки перед записью), добавить чистую классификацию конфликтов полного обновления.
- `src/infra/repository/RepositoryMergeApplier.ts` — режим консервативного поведения при новой локальной правке
  между планом и применением (`concurrentChange: 'skip'`), коллбэк `onConcurrentChange`, запись в кэш хеша из плана
  без повторного чтения записанного файла, поле результата со списком пропущенных файлов.
- `src/infra/repository/RepositoryLockSnapshotStore.ts` — приём готовых хешей для снимка единицы и root-манифеста
  (`captureFromDirectory`/`captureRootManifestFromHashes`), чтобы не перехешировать скопированные файлы.
- `src/infra/repository/RepositoryTempCleanup.ts` — раскладка каталога pending-сессий и очистка устаревших pending.
- `src/infra/cache/FileStatIndex.ts` — построение индекса из уже известных хешей и собранных `stat` (без повторного
  чтения файлов).
- `src/infra/cache/HashCache.ts` — использовать существующие `createHashSnapshot`/`saveHashCache`; при необходимости
  экспортировать helper сборки снапшота из готовой карты хешей поддерживаемых файлов (без чтения).
- `src/infra/repository/ConfigDumpInfoDiff.ts` — использовать существующие `diffConfigDumpInfo`/`extractDumpInfoUnit` и
  `readConfigDumpInfoFile`; при необходимости вынести чистую функцию сопоставления единицы выгрузки с областью файлов в
  `RepositoryFullUpdatePlan.ts` (без нового реестра имён — только `RepositoryObjectNames`/`RepositoryObjectScope`).
- `src/infra/repository/RepositoryReplacement.ts` — после удаления предпроверки единственный потребитель исчезает;
  удалить файл (`git rm`) в этапе 2, если `grep` подтверждает отсутствие других импортов.

### ui (команды, POST-mutation, readonly, навигатор)

- `src/ui/commands/repository/RepositoryFullUpdate.ts` — переписать публичный поток полного обновления: аренда №1
  (CLI получения + полная выгрузка), построение плана вне аренды, диалог конфликтов (UI) / deferred-конфликт (MCP),
  аренда №2 на проверку и применение, обновление кэшей/stat-индекса/эталонов/метаданных, post-mutation, продолжение
  захватов; удалить `RepositoryFullUpdateDeps.confirm` и шаг предпроверки.
- `src/ui/commands/repository/RepositoryFullUpdateApply.ts` — **новый** (разделение, чтобы не превышать ~800 строк):
  применение плана в аренде, запись `HashCache` полным снапшотом выгрузки, запись `FileStatIndex`, копирование
  `ConfigDumpInfo.xml`, обновление эталонов захватов, `saveMetadataCacheForEntryAsync`, уведомления/ошибки по фазам.
- `src/ui/commands/repository/RepositoryFileSyncShared.ts` — добавить очистку pending в `sweepRepositoryTempArtifacts`;
  при необходимости общий helper сбора эталонов захватов для базовой линии (без хеширования файлов).
- `src/ui/commands/repository/RepositoryObjectCommands.ts` — команда `onecdev.repository.fullUpdate` вызывает новый
  поток без дополнительных диалогов; формат вызова и регистрация в меню не меняются.
- `src/ui/commands/repository/RepositoryFileSyncDialogs.ts` — переиспользовать `chooseConflictResolutionModal`,
  `ConflictSummary`, `formatMergeDiffTitle`, `openMergeDiffs`, `showNotification`; для полного обновления передавать
  `operationLabel: 'Полное обновление'`. В MCP-режиме эти функции не вызываются.
- `src/ui/mcp/registration/McpRepositoryOperations.ts` — расширить `onecdev_repository_update` аргументами
  `full`, `pendingId`, `resolution`; обработка полного обновления и продолжения; структурированный результат; без
  подтверждения и без UI-вызовов. `RepositoryOperationInput`/описание инструмента и `docs/mcp-paths.md` (документацию
  обновит `documenter`).
- `src/ui/workspace/ProjectChangeState.ts` / `RepositoryDatabaseSync.ts` — проверить порядок
  `markConfigurationsClean` и `markChangedConfigurationByFiles` для оставленных локальных правок; изменений контракта
  не требуется, только корректный вызов и тест.

### Документация (после этапов — `documenter`)

- `docs/repository-file-sync.md` — раздел «Полное обновление из хранилища» (новый порядок фаз, дерево решений
  конфликтов, кэши/stat-индекс, эталоны, ограничения) и «Операции хранилища через MCP» (полное обновление, pending,
  stale, отсутствие UI-диалогов).
- `docs/mcp-paths.md` — §6.5: аргументы `full`/`pendingId`/`resolution`, формат результата `conflict`/`stale`.
- `docs/recipes/repository.md` — при необходимости добавить пункт про полное обновление и pending-сессии.
- Комментарии в коде — по фактическим изменениям; `docs/architecture.md` — если меняется контракт `FileStatIndex`
  (появление построения индекса из известных хешей).

## Привязка к контрактам

- `META_TYPES` / `MetaPathResolver`: новых типов и путей метаданных нет. Полное обновление работает с файлами
  выгрузки через существующие `RepositoryObjectScope` (`collectScopeFiles`, `resolveObjectScope`,
  `resolveLockUnitByRelativePath`) и `RepositoryObjectNames` (`dumpInfoOwnerToRepositoryFullName`,
  `getRootLockName`, `isRootLockName`). Новых словарей папок/типов не заводить; `Configuration.xml`/`ConfigDumpInfo.xml`
  — существующие константы `RepositoryObjectScope`/`CONFIG_DUMP_INFO_FILE`/`readConfigDumpInfoFile`.
- `PropertySchema`/ruleset формата: не затрагиваются; запись файлов — побайтовое копирование (BOM/EOL версии
  выгрузки сохраняются), XML-парсеры и редакторы не добавляются.
- `RepositoryMergePlanner`/`Applier` — единый механизм решения R/L/B и бэкапов; полное обновление не вводит второй
  алгоритм слияния, а только новый сбор состояний и консервативную проверку конкурентных правок.
- `HashCache`/`FileStatIndex` — единственные источники базовой линии и ускорителя; формат существующих файлов не
  ломается (новые поля не требуются; `FileStatIndex` остаётся `schemaVersion: 1`).
- `ConfigurationOperationGuard` — аренда только через `runRepositoryExclusive`; внутри аренды нет диалогов и
  `await`-уведомлений; `assertProjectWriteTarget` вызывается перед записью (`replaceDirectory` для полного обмена
  больше не нужен, проверка — на записываемых/удаляемых путях, как в `applyRepositoryMerge`).
- `RepositoryFileSyncDeps` — внешние точки остаются внедряемыми; MCP использует собирающие `notify*` и не вызывает
  UI-адаптеры; UI — существующие `DEFAULT_REPOSITORY_FILE_SYNC_DEPS` и диалоги.

## Риски и ограничения

1. **Производительность и корректность stat-индекса.** Главная причина исходной задержки — не только предпроверка
   `UnloadedChangesScanner`, но и полное перехеширование проекта/выгрузки в `RepositoryFullUpdate` (`buildHashSnapshotAsync`,
   `collectMergeFileStates`, `hashScopeFiles` по каждому захвату) и отсутствие сохранения `FileStatIndex` после полного
   обновления. После полного обновления файлы имеют свежие `mtime`/`ctime`; racy-окно 2 с исключает их из индекса, но
   только на последние записанные файлы. Индекс нужно строить из уже известных хешей и фактических `stat`, не делая
   повторного чтения; для файлов в racy-окне допустимо перехеширование на следующем проходе (не более файлов,
   записанных за последние 2 с). Не ослаблять проверку `size+mtime+ctime` и racy-окно ради скорости.
2. **Доверие `ConfigDumpInfo.xml`.** Пропуск хеширования неизменённых единиц выгрузки допустим только если проектный и
   новый `ConfigDumpInfo.xml` валидно разобраны, diff по `extractDumpInfoUnit` построен и для файла есть базовая линия
   `B`. При отсутствии/нечитаемости `ConfigDumpInfo.xml`, неизвестном владельце/единице или отсутствии `B` — считать
   файл требующим хеширования (консервативный fallback). Файлы корня (`Configuration.xml`, `Ext/**`) и файлы вне
   отображённых единиц хешировать по факту (их немного).
3. **Отсутствие надёжной базовой линии.** Нет хеш-кэша/эталона и файл есть локально и в выгрузке: сравнить L и R
   хешами; равные — `noop`, разные — конфликт (не перезаписывать). Локально добавленные (нет B и R) и локально
   удалённые (есть B, нет L, есть R) — конфликты по правилам `RepositoryMergePlanner`. Холодный кэш платит однократным
   чтением проекта; после операции пишутся и `HashCache`, и `FileStatIndex`.
4. **Новые локальные правки во время операции.** План строится вне аренды, между планом и применением пользователь
   может сохранить файл. `RepositoryMergeApplier` в режиме полного обновления перепроверяет локальный хеш перед каждой
   записью/удалением (по `localStat` как быстрый фильтр, при сомнении — хеш) и при расхождении не перезаписывает файл,
   возвращая его в `skippedConcurrentFiles`; UI переводит такой файл в конфликт и повторяет решение, MCP — формирует/
   обновляет pending и возвращает конфликт. Нельзя полагаться только на бэкап: бэкап не делает перезапись явно
   разрешённой.
5. **Полная замена каталога vs трёхстороннее слияние.** Полное обновление больше не делает `syncDirectorySnapshot` над
   всем `configRoot` (он удалял локальные файлы и менял раскладку). Применение — пофайлово через `RepositoryMergeApplier`
   с областью `all`; пустые каталоги чистятся `removeEmptyParentDirs` только внутри области. Нестандартная раскладка
   XML (flat ↔ deep) при полном обновлении трактуется консервативно (старый путь удаляется/новый добавляется как
   конфликты, без молчаливой потери); в тестах зафиксировать поведение.
6. **`ConfigDumpInfo.xml` не входит в хеш-кэш и `collectScopeFiles`.** Его нужно обрабатывать отдельно: после слияния
   скопировать из выгрузки (или удалить проектный, если в выгрузке нет), предварительно сохранив бэкап отличающейся
   проектной версии; добавить в `changedFiles`/`suppressConfigurationReloadForFiles`. Не включать в `HashCache`/
   `FileStatIndex` (существующее правило `isSupportedConfigFile`).
7. **Эталоны захватов.** Не вызывать `captureFromProject`/`hashScopeFiles` для обновления эталонов: снимки единиц
   брать из выгрузки с уже известными хешами (`repositoryHash`), root-манифест — из полной карты R-хешей (включая
   конфликтные файлы с R-хешем и исключая локально добавленные без R). Шаги снимков — только через best-effort
   обёртки `RepositorySnapshotSteps` с отчётом после аренды.
8. **Диалоги и аренда.** Модальный диалог конфликтов и окна сравнения — строго вне аренды; уведомления — без `await`
   внутри аренды. Полное обновление использует две короткие аренды (получение+выгрузка; применение+кэши+снимки) или,
   если план/диалог не требуют Конфигуратора, аренду №2 только на проверку/применение; при занятости guard между
   арендами сообщать `busy` и отражать, что база уже обновлена, а файлы не перенесены.
9. **MCP и #315.** #315 удаляет интерактивные диалоги из всех MCP-инструментов в другой ветке. #314 не должен
   опираться на невлитые изменения #315: в `McpRepositoryOperations.ts` менять только схему/описание
   `onecdev_repository_update` и ветку полного обновления/продолжения, не переписывая существующие ветки
   `lock`/`unlock`/`update` и подтверждение. Полный MCP-сценарий уже самодостаточен: без `confirmOperation`, без
   `openDiffs`, без actions-уведомлений; после вливания #315 конфликтов по смыслу не будет. Структурированный результат
   аддитивен (существующие поля `outcome/units/changedFiles/conflicts/warnings/messages` сохраняются).
10. **Pending-сессия MCP.** Сохранять копии конфликтных версий выгрузки в
    `.onecdev/repository/pending/<scopeKey>/<pendingId>/repository/<rel>` и `pending.json` (атомарно через
    `writeFileAtomic`); полный временный каталог выгрузки можно освободить после копирования конфликтов и обновления
    эталонов. Новый запуск полного обновления той же цели инвалидирует старую pending-сессию (удаление через
    `removePathWithRetries`); `pruneFullUpdatePending` чистит просроченные сессии в `sweepRepositoryTempArtifacts`.
    Продолжение не применяет изменения, если цель/пути/конфигурация изменились, истёк TTL, хеши конфликтных файлов
    или `Configuration.xml`/`ConfigDumpInfo.xml` изменились, либо файл стал несохранённым в редакторе (для
    `replace`/`compare`); `keep-local` при несохранённом редакторе допустим (файл не пишется).
11. **Бинарные/удалённые/добавленные файлы.** `isTextMergeFile` и существующий отбор пар для `vscode.diff` не
    открывают окно для двоичных/отсутствующих сторон; они всё равно входят в диалог/результат MCP, получают бэкап
    существующей локальной версии и копию версии выгрузки; в журнал и MCP-результат пишется причина отсутствия diff.
    Не пытаться декодировать бинарные файлы как текст.
12. **Слои и God-объекты.** Вся логика без `vscode` — в `infra/`; UI-потоки — в `ui/commands/repository/`; новые
    файлы дробить по ответственности (не более ~800 строк); `any` не использовать; XML-парсинг — только существующими
    читателями `infra/xml/` (`readConfigDumpInfoFile`, XML редакторы).
13. **Совместимость сигнатур существующих вызовов.** `captureFromDirectory`, `applyRepositoryMerge`,
    `runRepositoryFullUpdate` используются тестами; новые параметры делать необязательными с прежним поведением по
    умолчанию, а изменённые тесты обновлять в том же этапе. `RepositoryFullUpdateDeps.confirm` удаляется только в
    этапе 2 вместе с обновлением всех тестов, ссылающихся на него.

## Сигнатуры (контракт для implementer)

### `src/infra/cache/FileStatIndex.ts`

```ts
export interface KnownFileStat {
  hash: string;
  stat: Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>;
}

/** Строит индекс из уже известных хешей и stat без чтения файлов; racy-файлы не попадают в индекс. */
export function createFileStatIndexFromKnown(
  scopeKey: string,
  entries: Readonly<Record<string, KnownFileStat>>,
  nowMs: number
): FileStatIndex;

/** Обновляет один файл в индексе (для точечного применения pending-решения). */
export function upsertFileStatEntry(
  index: FileStatIndex,
  rel: string,
  known: KnownFileStat | null,
  nowMs: number
): FileStatIndex;
```

### `src/infra/repository/RepositoryMergePlanner.ts`

```ts
export interface MergeFileState {
  // ...существующие поля...
  /** Статистика локального файла на момент плана — быстрый фильтр перепроверки перед записью. */
  localStat?: Pick<fs.Stats, 'size' | 'mtimeMs' | 'ctimeMs'>;
}

export type FullUpdateConflictKind = 'modified' | 'added' | 'deleted';

/** Классификация конфликта для диалога/структурированного ответа MCP. */
export function classifyMergeConflict(entry: MergePlanEntry): FullUpdateConflictKind;
```

### `src/infra/repository/RepositoryMergeApplier.ts`

```ts
export type MergeConcurrentPolicy = 'backup-and-write' | 'skip';

export interface ApplyRepositoryMergeOptions {
  // ...существующие поля...
  /** Поведение при изменении локального файла между планом и применением; по умолчанию — прежнее. */
  concurrentChange?: MergeConcurrentPolicy;
  /** Файлы, не перезаписанные/не удалённые из-за новой локальной правки. */
  onConcurrentChange?: (entry: MergePlanEntry, currentHash: string | null) => void;
  /** Писать в кэш хеш из плана (repositoryHash) вместо повторного чтения записанного файла. */
  usePlannedRepositoryHash?: boolean;
}

export interface MergeApplyResult {
  writtenFiles: string[];
  deletedFiles: string[];
  keptLocalFiles: string[];
  backups: MergeBackupEntry[];
  repositoryCopies: MergeRepositoryCopy[];
  /** Новые локальные правки, обнаруженные при применении. */
  skippedConcurrentFiles: MergePlanEntry[];
}
```

### `src/infra/repository/RepositoryLockSnapshotStore.ts`

```ts
captureFromDirectory(
  target: RepositoryTarget,
  fullName: string,
  sourceDir: string,
  scope: ObjectScope,
  keepFromProject?: readonly string[],
  depth?: ScopeDepth,
  subordinates?: readonly string[],
  /** Хеши файлов sourceDir по относительному пути; отсутствующие пересчитываются. */
  knownHashes?: Readonly<Record<string, string>>
): Record<string, string>;

captureRootManifestFromHashes(
  target: RepositoryTarget,
  hashes: Readonly<Record<string, string>>
): void;
```

### `src/infra/repository/RepositoryFullUpdateMetrics.ts` (или часть `RepositoryFullUpdatePlan.ts`)

```ts
export type FullUpdatePhase =
  | 'update-database' | 'dump' | 'plan' | 'project-scan' | 'dump-hash'
  | 'apply' | 'caches' | 'snapshots' | 'metadata' | 'navigator' | 'locks';

export interface FullUpdateMetrics {
  phases: Partial<Record<FullUpdatePhase, number>>;
  walkedProjectFiles: number;
  walkedDumpFiles: number;
  statIndexHits: number;
  statIndexMisses: number;
  hashedProjectFiles: number;
  hashedDumpFiles: number;
  skippedUnchangedDumpFiles: number;
  snapshotFilesCopied: number;
  snapshotFilesHashed: number;
  totalDurationMs: number;
}

export function createFullUpdateMetrics(): FullUpdateMetrics;
export function measureFullUpdatePhase<T>(
  metrics: FullUpdateMetrics, phase: FullUpdatePhase, clock: () => number, fn: () => Promise<T> | T
): Promise<T>;
export function formatFullUpdateMetrics(metrics: FullUpdateMetrics): string;
```

### `src/infra/repository/RepositoryFullUpdatePlan.ts`

```ts
export interface FullUpdatePlanOptions {
  target: RepositoryTarget;
  configRoot: string;
  dumpDir: string;
  baseHashes: Readonly<Record<string, string>>;
  snapshotHashes?: Readonly<Record<string, string>>;
  statIndex?: FileStatIndex;
  dirtyRelativePaths: readonly string[];
  now: () => number;
  onFiles?: ReportFiles;
  metrics?: FullUpdateMetrics;
}

export interface FullUpdatePlanResult {
  plan: MergePlan;
  /** Полная карта хешей файлов выгрузки (R) для HashCache/эталонов; без ConfigDumpInfo.xml. */
  dumpHashes: Readonly<Record<string, string>>;
  /** Фактические хеши локальных файлов и их stat — для FileStatIndex. */
  localEntries: Readonly<Record<string, KnownFileStat>>;
  /** Соответствие проектного относительного пути пути в выгрузке (для раскладок XML). */
  dumpRelByProjectRel: Readonly<Record<string, string>>;
  /** Путь ConfigDumpInfo.xml в выгрузке (если есть) и признак изменения относительно проекта. */
  configDumpInfoSource: string | null;
  configDumpInfoChanged: boolean;
  hasReliableBaseline: boolean;
  metrics: FullUpdateMetrics;
}

export async function planRepositoryFullUpdate(options: FullUpdatePlanOptions): Promise<FullUpdatePlanResult>;

/** Быстрая перепроверка локальное состояние против плана; возвращает файлы с новыми правками. */
export function findConcurrentlyChangedEntries(
  plan: MergePlan,
  configRoot: string,
  now: () => number
): Promise<MergePlanEntry[]>;
```

Требования к алгоритму `planRepositoryFullUpdate`:
- один проход `readdir` по проекту и один по выгрузке (расширение существующих `walkSupportedFiles` не использовать
  для каждого файла повторно; собрать списки и переиспользовать их для плана, stat-индекса, снапшотов);
- локальные файлы читать только при отсутствии/несовпадении записи `statIndex` (либо рации/истёкшем stat); для
  отсутствующих в индексе считать `statIndexMisses` и хешировать;
- для выгрузки хешировать только файлы, которые не покрыты «неизменённой единицей» по `ConfigDumpInfo.xml` при
  надёжной базовой линии, а также файлы без базового хеша/файлы корня; остальным брать `repositoryHash = baseHash` и
  увеличивать `skippedUnchangedDumpFiles`;
- `dirtyRelativePaths` отметить `forceConflict`;
- `localEntries` включать только поддерживаемые `isSupportedConfigFile` пути (для `FileStatIndex`), но план и
  `dumpHashes` — по всем файлам выгрузки (кроме `ConfigDumpInfo.xml`);
- при ошибке чтения/парсинга `ConfigDumpInfo.xml` не падать: полный fallback-хеш с записью причины в журнал/метрики;
- вернуть `MergePlan` с действиями по существующей таблице `decideAction`, без второго решателя.

### `src/infra/repository/RepositoryFullUpdatePending.ts`

```ts
export interface PendingConflictRecord {
  rel: string;
  dumpRel?: string;
  kind: FullUpdateConflictKind;
  localHash: string | null;
  repositoryHash: string | null;
  baseHash: string | null;
  dirty: boolean;
  hasBaseline: boolean;
  binary: boolean;
}

export interface FullUpdatePendingRecord {
  schemaVersion: 1;
  id: string;
  createdAt: string;
  target: RepositoryTarget;
  scopeKey: string;
  entries: PendingConflictRecord[];
  /** Хеши файлов состояния (конфликты + Configuration.xml + ConfigDumpInfo.xml) на момент возврата conflict. */
  guardHashes: Record<string, string | null>;
}

export interface FullUpdatePendingView {
  id: string;
  createdAt: string;
  conflictCount: number;
  options: readonly MergeChoice[];
  nextCall: {
    tool: 'onecdev_repository_update';
    arguments: {
      path: string;
      configuration?: string;
      full: true;
      pendingId: string;
      resolution: MergeChoice;
    };
  };
}

export function saveFullUpdatePending(
  workspaceRoot: string,
  target: RepositoryTarget,
  plan: FullUpdatePlanResult,
  conflictEntries: readonly MergePlanEntry[],
  dumpDir: string,
  dirtyRelativePaths: readonly string[],
  now: () => Date
): FullUpdatePendingRecord;

export function loadFullUpdatePending(
  workspaceRoot: string, target: RepositoryTarget, id: string
): FullUpdatePendingRecord | undefined;

export function buildPendingRepositoryDir(
  workspaceRoot: string, target: RepositoryTarget, id: string
): string;

export function loadPendingConflictPlan(
  workspaceRoot: string, record: FullUpdatePendingRecord
): { plan: MergePlan; dumpDir: string };

export function verifyFullUpdatePendingFreshness(
  workspaceRoot: string,
  record: FullUpdatePendingRecord,
  dirtyAbsolutePaths: readonly string[],
  now: () => Date
): { fresh: true } | { fresh: false; reasons: string[]; dirtyConflicts: string[] };

export function discardFullUpdatePending(
  workspaceRoot: string, target: RepositoryTarget, id: string
): void;

export function pruneFullUpdatePending(
  workspaceRoot: string, now: Date, maxAgeMs?: number
): string[];
```

Константы: `FULL_UPDATE_PENDING_SCHEMA_VERSION = 1`, `FULL_UPDATE_PENDING_TTL_MS = 24 * 60 * 60 * 1000`.
Раскладка путей — через новые функции `getRepositoryPendingDir(workspaceRoot)` в `RepositoryTempCleanup.ts`; удаление —
только `removePathWithRetries`; запись JSON — `writeFileAtomic`.
При `saveFullUpdatePending`: перед удалением полной выгрузки скопировать в `repository/<rel>` все конфликтные файлы,
присутствующие в выгрузке (с `repositoryHash !== null`), записать `pending.json`; при `conflict-delete` копия не
нужна. `guardHashes` — для конфликтных `rel` (`localHash`) и для `Configuration.xml`/`ConfigDumpInfo.xml` (текущие
хеши после применения silent-части, `null` если файла нет). `loadPendingConflictPlan` строит `MergePlan` с действиями
`conflict-write`/`conflict-delete` из записей, `dumpDir = repository/`; для `compare`/`replace`/`keep-local` применяется
существующий `applyRepositoryMerge`.

### `src/ui/commands/repository/RepositoryFullUpdate.ts`

```ts
export interface RepositoryFullUpdateServices extends RepositoryFileSyncServices,
  Pick<CommandServices, 'markConfigurationsClean'> {}

export interface RepositoryFullUpdateOptions {
  /** 'ui' — диалог конфликтов; 'mcp' — без диалогов/уведомлений с кнопками, конфликт возвращается как pending. */
  mode?: 'ui' | 'mcp';
  /** Продолжение конфликтной MCP-операции. */
  pending?: { id: string; choice: MergeChoice };
  report?: ReportProgress;
}

export interface RepositoryFullUpdateDeps {
  saveHashCache?: typeof saveHashCache;
  saveFileStatIndex?: typeof saveFileStatIndex;
}

export interface RepositoryFullUpdateConflict {
  path: string;
  kind: FullUpdateConflictKind;
  binary: boolean;
  dirty: boolean;
  hasBaseline: boolean;
  localHash: string | null;
  repositoryHash: string | null;
  baseHash: string | null;
  comparison: {
    local: { path: string; exists: boolean; hash: string | null };
    repository: { path: string; exists: boolean; hash: string | null };
  };
  options: readonly MergeChoice[];
}

export interface RepositoryFullUpdateResult {
  outcome: 'done' | 'conflict' | 'stale' | 'failed' | 'interrupted' | 'busy';
  target: RepositoryTarget;
  changedFiles: string[];
  deletedFiles: string[];
  keptLocalFiles: string[];
  conflicts: RepositoryFullUpdateConflict[];
  pending?: FullUpdatePendingView;
  staleReasons?: string[];
  backupDir?: string;
  warnings: string[];
  messages: string[];
  databaseUpdated: boolean;
  fileSyncCompleted: boolean;
  locksResumed: boolean;
  metrics: FullUpdateMetrics;
}

export async function runRepositoryFullUpdate(
  target: RepositoryTarget,
  services: RepositoryFullUpdateServices,
  deps: RepositoryFileSyncDeps = DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  options: RepositoryFullUpdateOptions = {},
  fullUpdateDeps: RepositoryFullUpdateDeps = {}
): Promise<RepositoryFullUpdateResult>;
```

Поток `runRepositoryFullUpdate` (общий для UI и MCP):
1. `ensureRepositoryGuardFree` до любых действий; при занятости — `outcome: 'busy'` без вызова Конфигуратора.
2. Если `options.pending` — ветка продолжения: загрузить pending, проверить свежесть (гард свободен, запись есть и не
   просрочена, `guardHashes` совпали, нет блокирующих dirty-конфликтов для `replace`/`compare`); при неуспехе —
   `outcome: 'stale'`, файлы не трогать. Иначе в аренде применить выбранный `choice` через `applyRepositoryMerge`
   (`dumpDir` = pending `repository/`, `patchHashes` не трогает хеш-кэш — базовая линия уже выгрузка), обновить
   `FileStatIndex`, удалить pending, post-mutation (kept-local помечаются изменёнными), затем resume locks.
3. Основной поток: аренда №1 `runRepositoryExclusive` — `/ConfigurationRepositoryUpdateCfg -force` (через
   `buildRepositoryUpdateRequest(target, undefined, target.displayName, { force: true })`) и `deps.dumpToTemp(target,
   { mode: 'full' })`; освободить аренду, сохранив `dispose` выгрузки. Ошибки получения/выгрузки/отсутствие
   `Configuration.xml` — соответствующий `outcome` и `databaseUpdated`/`fileSyncCompleted`; файлы не менять.
4. Вне аренды: `planRepositoryFullUpdate` с `baseHashes = loadBaseHashes`, `snapshotHashes` из root-манифеста/снимков
   собственных захватов (без `hashScopeFiles`), `statIndex = loadFileStatIndex`, `dirtyRelativePaths`; записать
   метрики и строку `[repository][file-sync][perf] full-update ...` в outputChannel. При `mode: 'ui'` и наличии
   конфликтов — один `chooseConflictResolutionModal({ operationLabel: 'Полное обновление', objectLabel:
   target.displayName, conflictCount, files })`; закрытие/Esc = `keep-local`. При `mode: 'mcp'` диалог не вызывается.
5. Проверка новых локальных правок (`findConcurrentlyChangedEntries`); для UI при новых правках — перевести их в
   конфликт и повторить шаг 4 (диалог), для MCP — `conflict`/pending. Перед применением в аренде №2
   `runRepositoryExclusive` повторно проверить, что guard свободен; `applyRepositoryMerge` с
   `concurrentChange: 'skip'`, `usePlannedRepositoryHash: true`, `beforeWrite` = `suppressConfigurationReloadForFiles`,
   `assertProjectWriteTarget` на пути записи, `backupDir` из `buildOperationBackupDir(..., 'update')`.
   - UI: при `skippedConcurrentFiles` не терять их — вернуть в конфликт и повторить выбор/применение; при выборе
     `compare`/`replace` конфликтные файлы перезаписываются после бэкапа; `keep-local` — локальные остаются, копия
     выгрузки кладётся в `backupDir/repository/<rel>`.
   - MCP: при конфликтах и при `skippedConcurrentFiles` не запрашивать UI; silent-часть применяется, конфликтные
     файлы остаются, копии выгрузки сохраняются в pending; `outcome: 'conflict'`, `databaseUpdated: true`,
     `fileSyncCompleted: false`; при отсутствии конфликтов — `done`.
6. Внутри аренды №2 после применения: сохранить полный `HashCacheSnapshot` из `dumpHashes` (только
   `isSupportedConfigFile`, `initializedLocally` сбрасывается), сохранить `FileStatIndex` из финальных фактических
   хешей/stat (`createFileStatIndexFromKnown`, для записанных файлов обновить `stat`), скопировать/удалить
   `ConfigDumpInfo.xml` с бэкапом отличия, обновить эталоны захватов (`captureRootManifestFromHashes` для
   рекурсивного корня, `captureFromDirectory(..., knownHashes)` для каждой своей захваченной единицы; сбой — best-
   effort через `capture*Step`), `saveMetadataCacheForEntryAsync`, `markConfigurationsClean([target.configRoot])`,
   `deps.assertProjectWriteTarget` уже проверен. Ошибки кэшей — предупреждение, файлы проекта уже новые; выгрузка
   освобождается после копирования/снимков.
7. После аренды: `finishPostMutation(services, { changedFiles, keptDivergentFiles: keptLocalAbsPaths + conflict-delete
   keep-local, structural })`, `supportService?.loadConfig(target.configRoot, { invalidateCache: true })`,
   `reportSnapshotFailures`, `reportMergeOutcome` только в UI-режиме (для MCP — структурированный результат, без
   `openDiffs`/кнопок); `resumeRepositoryLocks` отдельной арендой, если нет pending/незавершённой файловой части
   (для MCP pending — после финального решения) и цель подключена; обновление UI (`refreshRepositoryUi` при
   необходимости) и уведомления.
8. Все ветки ошибок заполняют `databaseUpdated`/`fileSyncCompleted` и не теряют путь бэкапов
   (`reportBackupsAfterFailure` в UI; в MCP — `warnings`/`backupDir`).

### `src/ui/mcp/registration/McpRepositoryOperations.ts`

Расширение существующего инструмента `onecdev_repository_update` (без нового имени инструмента и без изменения
смысла существующих аргументов):

```ts
const repositoryUpdateInput = z.object({
  path: z.string(),
  configuration: z.string().optional(),
  recursive: z.boolean().optional(),
  version: z.number().int().positive().optional(),
  /** Полное обновление корня конфигурации/расширения без подтверждения и предпроверки. */
  full: z.boolean().optional(),
  /** Продолжение ожидающей конфликтной full-операции. */
  pendingId: z.string().min(1).optional(),
  resolution: z.enum(['compare', 'replace', 'keep-local']).optional(),
});
```

Правила валидации (ошибка инструмента `isError`):
- `pendingId` и `resolution` задаются только вместе; `pendingId`/`resolution` допустимы только с `full: true`
  (или считать их подразумевающими full-продолжение — зафиксировать одно правило: **требовать `full: true`**, не
  ломать существующие вызовы);
- `full: true` допустим только для корня (`Конфигурация`/`Расширение`, `nodeKind === 'configuration' | 'extension'`),
  несовместим с `version` и не требует `recursive`; для не-корня — понятная ошибка канона;
- при `full: true` поле `confirmOperation` не вызывается; UI-депсы не используются.

Ответ инструмента (аддитивно к существующим полям):

```ts
interface RepositoryUpdateToolResult {
  path: string;
  target: string;
  outcome: 'done' | 'conflict' | 'stale' | 'failed' | 'interrupted' | 'busy' | 'cancelled';
  fullUpdate?: true;
  recursive: boolean;
  units: string[];
  changedFiles: string[];       // абсолютные пути записанных/удалённых файлов silent-части/применения
  deletedFiles?: string[];
  conflicts: string[];          // относительные пути конфликтов (совместимость с lock/update)
  conflictDetails?: RepositoryFullUpdateConflict[];
  pending?: FullUpdatePendingView;
  staleReasons?: string[];
  backupDir?: string;
  databaseUpdated?: boolean;
  fileSyncCompleted?: boolean;
  locksResumed?: boolean;
  warnings: string[];
  messages: string[];
  metrics?: FullUpdateMetrics;
}
```

- `compare` в MCP: применить вариант выгрузки (бэкап локальной версии + запись/удаление) **без** окон сравнения,
  вернуть `backupDir` и пути копий (данные для сравнения уже в `conflictDetails.comparison`); `replace` — то же без
  требования diff; `keep-local` — оставить локальные файлы, копии выгрузки сохранить в бэкапе/pending-каталоге и
  пометить расхождения. UI-кнопки/окна не вызываются ни в одном варианте.
- Для MCP-потока `flow`-депсы: `notify*` только складывают строки в `messages/warnings` (без `ctx.flow.notifyInfo`
  с actions), `openDiffs` не вызывается, `chooseConflictResolution` в full-режиме не вызывается; при ошибке
  приложения/свежести — `outcome: 'stale'` или `failed` без UI.
- `full: true` без `pendingId` и без конфликтов возвращает `done`; с конфликтами — `outcome: 'conflict'`,
  `pending.id/pending.options/pending.nextCall` и `conflictDetails` (включая `comparison.local/repository`,
  `exists`, `hash`, `binary`, `dirty`, `hasBaseline`, `options`). Повторный вызов с `pendingId` + `resolution`
  возвращает `done`/`stale`/`busy`, без `pending` при успехе.

## Этапы

### Этап 1: Эффективный план полного обновления и безопасное применение (infra)

- файлы:
  - новый `src/infra/repository/RepositoryFullUpdatePlan.ts` (и при необходимости
    `src/infra/repository/RepositoryFullUpdateMetrics.ts`);
  - `src/infra/repository/RepositoryMergePlanner.ts` (`localStat`, `classifyMergeConflict`);
  - `src/infra/repository/RepositoryMergeApplier.ts` (`concurrentChange`, `onConcurrentChange`,
    `usePlannedRepositoryHash`, `skippedConcurrentFiles`);
  - `src/infra/repository/RepositoryLockSnapshotStore.ts` (`knownHashes`, `captureRootManifestFromHashes`);
  - `src/infra/cache/FileStatIndex.ts` (`createFileStatIndexFromKnown`, `upsertFileStatEntry`).
- тесты (новые/расширение):
  - новый `src/test/suite/repositoryFullUpdatePlan.test.ts`:
    - временные копии `example/2.21/src/cf`, `example/2.20/src/cf`, `example/2.21/src/cfe/EVOLC` в
      `fs.mkdtempSync`; не писать в `example/`;
    - ветки: одинаковый `ConfigDumpInfo.xml` + тёплый stat-индекс → `hashedProjectFiles === 0`,
      `hashedDumpFiles === 0` для неизменённых единиц, `skippedUnchangedDumpFiles > 0`, файлы корня обработаны;
    - изменённая единица (правка XML/BSL + новая версия в `ConfigDumpInfo.xml`) хеширует только её файлы и
      классифицирует `write`/`conflict-write`/`noop`; добавленная/удалённая единица;
    - отсутствующий/битый `ConfigDumpInfo.xml`, отсутствующий/частичный `HashCache`, отсутствующий `FileStatIndex`,
      racy stat, локально изменённый/добавленный/удалённый файл, двоичный файл, `dirtyRelativePaths` →
      `forceConflict`, нечитаемая выгрузка/пустой каталог (ошибки);
    - проверка `metrics` (walked/hashed/statHits/statMisses/skipped) и `formatFullUpdateMetrics`;
    - проверка `dumpHashes`/`localEntries`/`dumpRelByProjectRel`/`configDumpInfoSource/Changed`; отсутствие
      `ConfigDumpInfo.xml` в карте файлов.
  - `src/test/suite/repositoryMergePlanner.test.ts`: `classifyMergeConflict` и `localStat`.
  - `src/test/suite/repositoryMergeApplier.test.ts`: `concurrentChange: 'skip'` (файл изменён между планом и
    применением — не записан/не удалён, `skippedConcurrentFiles`, `onConcurrentChange`), отсутствие бэкапа для
    пропущенного, `usePlannedRepositoryHash` (хеш кэша из плана, файл не перечитывается — проверить через реальный
    файл и совпадение хеша), сохранение прежнего поведения по умолчанию, `conflict-write/delete` + skip.
  - `src/test/suite/fileStatIndex.test.ts`: `createFileStatIndexFromKnown` (валидные, racy/будущее, пустой вход),
    `upsertFileStatEntry` (добавление/обновление/удаление/racy).
  - `src/test/suite/repositoryLockSnapshotStore.test.ts`: `knownHashes` (снимок без перехеширования, отсутствующий
    хеш — пересчёт), `captureRootManifestFromHashes`.
- готово, когда: новые и затронутые тесты зелёные; `npm run compile` и `npm run lint` чистые; существующие потоки
  захвата/получения/отмены работают с прежними сигнатурами по умолчанию; 100% patch coverage новых модулей
  (прогон `coverage:changed` можно выполнить в конце этапа).

### Этап 2: Полное обновление UI без предпроверки и с разрешением конфликтов

- файлы:
  - `src/ui/commands/repository/RepositoryFullUpdate.ts` (новая сигнатура/результат, удаление `confirm` и
    `inspectRepositoryReplacement`, поток аренд и диалог конфликтов);
  - новый `src/ui/commands/repository/RepositoryFullUpdateApply.ts` (применение, кэши, stat-индекс, `ConfigDumpInfo`,
    эталоны, метаданные, уведомления);
  - `src/ui/commands/repository/RepositoryObjectCommands.ts` (вызов и обработка результата команды);
  - удалить `src/infra/repository/RepositoryReplacement.ts` (если других импортов нет — проверить `grep`);
  - при необходимости расширить `RepositoryFileSyncShared.ts`/`RepositoryFileSyncDialogs.ts` только в части
    общих helper'ов и текста `operationLabel`; `RepositoryFileSyncDialogs.chooseConflictResolutionModal` не менять по
    контракту.
- поведение:
  - шаг «Проверка локальных изменений» и общий confirm удалены; прогресс-фазы нового потока (7 для подключённой
    цели / 6 без продолжения захватов, без шага предпроверки);
  - `/ConfigurationRepositoryUpdateCfg -force` без `-revised` и `-ObjectsFile`; полная выгрузка в temp; при ошибке
    получения/выгрузки файлы не меняются;
  - трёхсторонний план, конфликты одним модальным диалогом (Сравнить/Заменить/Esc=keep-local), локальные
    добавленные/удалённые, бинарные, dirty; новые правки между планом и применением не перезаписываются;
  - после применения: полный снапшот `HashCache`, `FileStatIndex` из факта (без перехеширования), `ConfigDumpInfo.xml`
    заменён/удалён с бэкапом, `Configuration.xml` через общий план, эталоны из выгрузки с готовыми хешами,
    метаданные, поддержка, навигатор/post-mutation, сохранение локальных конфликтов как незагруженных изменений
    (`markConfigurationsClean` затем `finishPostMutation` с `keptDivergentFiles`), собственные захваты после
    успешной файловой части;
  - ошибки кэшей/снимков/дерева: частичное выполнение отражается в результате/сообщениях, бэкапы не теряются.
- тесты:
  - новый `src/test/suite/repositoryFullUpdate.test.ts` (или переработка suite в `repositoryLockSync.test.ts`):
    - временные копии `example/2.21/src/cf`, `example/2.20/src/cf`, `example/2.21/src/cfe/EVOLC`; harness с
      `ConfigurationOperationGuard`, `RepositoryService`, fake `runRepositoryCli`/`dumpToTemp`;
    - сценарии: чистое обновление без подтверждения и без вызова сканера; успех с обновлением/добавлением/удалением
      файлов; совпадающие файлы не перезаписываются; локально изменённый/добавленный/удалённый/двоичный/dirty файл →
      конфликт; три выбора (`compare` — бэкап + запись + `openDiffs` только для текста с существующей проектной
      стороной, `replace`, `keep-local` — локальный сохранён, копия выгрузки в `backupDir/repository`); отсутствие
      базовой линии → консервативный конфликт; локальная правка во время операции (в колбэке/между plan и apply) →
      файл не перезаписан, конфликт/повтор; ошибки update/dump/empty dump/apply/кэшей/снимков/reload/remove;
      занятость guard до старта и между арендами (база обновлена — файлы нет); `resumeRepositoryLocks` после
      успеха и отказ при pending; `Configuration.xml` и `ConfigDumpInfo.xml` согласованы; `HashCache` описывает
      выгрузку (в т.ч. для keep-local), `FileStatIndex` записан, `UnloadedChangesScanner.scan` видит оставленные
      правки; эталоны (root manifest/unit snapshot) содержат версию выгрузки и не вызывают `hashScopeFiles`;
      readonly/`openMergeDiffs` `writable` для захваченных/незахваченных файлов.
    - ветки прогресса/метрик/бэкапов/ошибок — все для 100% patch coverage.
  - обновить `src/test/suite/configurationOperationGuardCommands.test.ts` (#192): вместо «запрашивает
    подтверждение до аренды» — команда стартует без confirm, guard проверяется до CLI/выгрузки; отклонение
    не-корневого узла сохраняется; проверки аренды на этапах.
  - обновить `src/test/suite/repositoryLockSync.test.ts` (старые 17 сценариев #192 переписать под новую
    сигнатуру/поток; убрать ожидания `confirm`/шага 1; сохранить ветки занятости, ошибок, кэшей, concurrent-edit,
    рекурсивного захвата; новые тесты — в отдельном suite).
  - `src/test/suite/repositoryFileSyncDialogs.test.ts` — если меняется текст/подпись операции, не ломать конвенцию
    diff.
- готово, когда: UI-поток не вызывает `scanUnloadedChanges`/`inspectRepositoryReplacement`, все связанные тесты
  зелёные, compile/lint чистые, нет незавершённых заглушек; `RepositoryReplacement.ts` удалён или явно оставлен с
  обоснованием (других потребителей нет).

### Этап 3: MCP-полное обновление, pending-конфликты и продолжение

- файлы:
  - новый `src/infra/repository/RepositoryFullUpdatePending.ts`;
  - `src/infra/repository/RepositoryTempCleanup.ts` (`getRepositoryPendingDir`, константа/раскладка);
  - `src/ui/commands/repository/RepositoryFileSyncShared.ts` (очистка pending в `sweepRepositoryTempArtifacts`);
  - `src/ui/commands/repository/RepositoryFullUpdate.ts`/`RepositoryFullUpdateApply.ts` (ветка `mode: 'mcp'`,
    `pending`, `stale`, сохранение копий конфликтов, удаление pending, post-mutation/`resumeRepositoryLocks` после
    финала);
  - `src/ui/mcp/registration/McpRepositoryOperations.ts` (схема `full/pendingId/resolution`, валидация, вызов
    ядра, структурированный ответ, без confirm/UI).
- тесты:
  - новый `src/test/suite/repositoryFullUpdatePending.test.ts`: сохранение/загрузка pending (атомарность, копии
    конфликтных файлов, отсутствие копии для `conflict-delete`), `guardHashes`, `loadPendingConflictPlan`,
    `verifyFullUpdatePendingFreshness` (файл изменён/удалён/появился, `Configuration.xml`/`ConfigDumpInfo.xml`
    изменены, dirty-файл для replace/compare блокирует, для keep-local разрешён, TTL истёк, цель/контракт не
    совпадает), `discardFullUpdatePending`, `pruneFullUpdatePending` (возраст, метки из будущего, пустые каталоги,
    ошибка удаления), отсутствие полного dump-каталога после сохранения pending.
  - расширить `src/test/suite/mcpRepositoryOperations.test.ts` (временные копии `example/2.21/src/cf`/`EVOLC`,
    `createLockWorkspace`/`createPartialDumpFixture`):
    - `update` с `full: true` на `Конфигурация`/`Расширение`: без `confirmOperation`, без `chooseConflictResolution`,
      без actions/уведомлений с кнопками, без `openDiffs`; успешный `done` и применённые файлы;
    - конфликт → `outcome: 'conflict'`, `conflicts` (совместимое поле) и `conflictDetails` (comparison local/
      repository пути, `exists`, хеши, `binary`, `dirty`, `hasBaseline`, `options`), `pending` с `id/options/
      nextCall`, `databaseUpdated: true`, `fileSyncCompleted: false`; silent-файлы уже применены, конфликтные не
      перезаписаны; полный dump освобождён, копии конфликтов сохранены;
    - продолжение `full: true` + `pendingId` + `resolution`: `replace`, `compare` (без открытия окон, возвращены
      бэкапы/копии), `keep-local` (локальный файл сохранён, копия выгрузки на месте, расхождение помечено как
      незагруженное); после успеха pending удалён, caches/stat/эталоны/`resumeRepositoryLocks` отработали;
    - `stale`: файл изменён между вызовами, запущен другой full-update (инвалидировал pending), цель/путь не
      совпадают, TTL/guard/ошибка отсутствия pending → `outcome: 'stale'`, файлы не тронуты, `staleReasons`;
    - валидация аргументов: `full: true` не для корня, `version`+`full`, `pendingId` без `resolution`/наоборот,
      `resolution` без `full` → `isError`; busy guard → `busy` без confirm;
    - для существующих `lock/unlock/update`/подтверждений сценарии без регрессий (backward compatibility).
  - `src/test/suite/repositoryTempCleanup.test.ts`, `repositoryTempCleanupFlows.test.ts`,
    `repositoryFileSyncShared.test.ts`: новая раскладка/очистка pending и вызов в sweep; ошибки удаления не срывают
    операцию.
- готово, когда: MCP-сценарий не вызывает ни одного UI-адаптера; все тесты этапа зелёные; compile/lint чистые;
  существующий `onecdev_repository_update` без `full` ведёт себя как раньше.

### Этап 4: Метрики, производительность и регрессия тёплого кэша

- файлы:
  - `src/infra/repository/RepositoryFullUpdateMetrics.ts`/`RepositoryFullUpdatePlan.ts` — финализировать формат
    строки `[repository][file-sync][perf] full-update ...` (обязательно поля фаз, `walkedProjectFiles`,
    `walkedDumpFiles`, `statIndexHits/Misses`, `hashedProjectFiles`, `hashedDumpFiles`, `skippedUnchangedDumpFiles`,
    `snapshotFilesCopied/Hashed`, `totalDurationMs`), запись строки даже при ошибке после планирования (в `finally`
    оркестратора, с фактическими счётчиками).
  - `src/ui/commands/repository/RepositoryFullUpdate.ts` — гарантировать запись метрик в outputChannel и передачу
    `metrics` в MCP-результат; не включать секреты/абсолютные пароли.
  - `src/infra/cache/FileStatIndex.ts`/`UnloadedChangesScanner.ts` — только если тест тёплого сканера выявит
    перехеширование из-за отсутствия/рации индекса после full update; контракт формата индекса не менять.
- тесты:
  - новый `src/test/suite/repositoryFullUpdatePerformance.test.ts`: временная копия `example/2.21/src/cf`,
    расширенная до сопоставимого числа файлов (например, >1000 поддерживаемых файлов, генерируемых в temp без
    записи в `example/`; допустимо параметризовать размер через константу/окружение, но базовый набор должен быть
    детерминированным):
    - холодный кэш (нет `.json`/`.stat.json`) => `hashedProjectFiles > 0`, затем после операции сохранены оба кэша;
    - прогретый кэш + неизменённый `ConfigDumpInfo.xml` => `hashedProjectFiles === 0`,
      `hashedDumpFiles === 0` (кроме корневых/непокрытых файлов), `skippedUnchangedDumpFiles` соответствует числу
      неизменённых файлов; повторный запуск не увеличивает время экспоненциально; счётчики стабильны;
    - изменена одна единица/один файл => хешируется только изменённая единица, остальные пропущены;
    - после полного обновления `UnloadedChangesScanner.scan` с тёплым индексом (`now` инжектируется как будущее)
      не перехеширует неизменённые файлы и видит локальные конфликты; при racy-файлах перехеширует только их.
  - дополнить `src/test/suite/repositoryFullUpdate.test.ts` проверкой строки лога/полей метрик и `finally` при
    ошибке; `repositoryLockSync.test.ts` — отсутствие `hashScopeFiles` при обновлении эталонов (счётчики
    `snapshotFilesHashed === 0`).
- готово, когда: счётчики/логи проверены автоматическими тестами; `coverage:changed` зелёный; выполнены ручные
  замеры (ниже) и их результаты приложены к issue #314.

### Этап 5 (после этапов 1–4, вне кода): документация и финальный гейт

- `documenter` обновляет `docs/repository-file-sync.md`, `docs/mcp-paths.md`, при необходимости
  `docs/recipes/repository.md` и комментарии.
- Сессия задачи: `bash .claude/scripts/qa-gate.sh`, `reviewer` (FULL/LARGE), PR; ручные результаты — в issue/PR.

## Ручные проверки на реальном хранилище/Конфигураторе

Тестами не покрываются (нужны платформа, реальное хранилище, большой объём); выполнить на стенде не ниже 8.5.1
(зафиксировать точную версию и тип хранилища в комментарии к issue #314) и записать результат в issue:

1. **Параметры получения и семантика `-force`.** На копии реальной конфигурации с файловым/сетевым хранилищем:
   - локально изменить захваченный объект в базе (через импорт), запустить полное обновление; убедиться, что в базе
     локальные изменения захваченного объекта сохранились, новые объекты появились, удалённые отсутствуют;
   - в журнале «1С Редактор» проверить строку запуска: `/ConfigurationRepositoryUpdateCfg -force`, без
     `-ObjectsFile` и без `-revised` (для расширения — с `-Extension`);
   - проверить, что после обновления собственные захваты продолжают редактироваться (readonly снят/сохранён
     корректно, «Продолжить редактирование» не требуется либо отрабатывает штатно).
2. **Конфликты UI.** Локально изменить/добавить/удалить файлы (XML, BSL, двоичный макет, файл с несохранённым
   редактором), получить из хранилища версию с расхождениями:
   - один диалог со списком конфликтов; «Сравнить» открывает diff «бэкап ↔ файл проекта» только для текстовых
     существующих файлов, бэкап сохранён; «Заменить» сохраняет бэкап и применяет выгрузку; Esc оставляет локальные
     файлы и кладёт копию выгрузки;
   - файлы без локальных правок обновились/добавились/удалены; совпадающие не перезаписаны (проверить `mtime`);
   - отсутствующая базовая линия (удалить `.onecdev/cache`/снимки) — расходящиеся файлы не перезаписываются без
     решения;
   - правка файла во время открытого диалога/применения — новая версия не затирает её молча;
   - ошибка получения/выгрузки/применения — файлы и бэкапы в ожидаемом состоянии, сообщение отражает обновление базы.
3. **Рабочий набор изменений и кэши.** После `keep-local` открыть список незагруженных изменений/рабочий набор:
   оставленные файлы видны как изменённые; `Configuration.xml`/`ConfigDumpInfo.xml` соответствуют выгрузке; после
   повторного полного обновления без правок нет конфликтов и нет перезаписи неизменённых файлов; own-lock снимки
   соответствуют версии выгрузки (отмена захвата возвращает версию хранилища).
4. **MCP-сценарий.** Через реальный MCP-клиент (Streamable HTTP) вызвать `onecdev_repository_update` с
   `full: true` на корне:
   - без подтверждения/диалогов/уведомлений с кнопками/окон сравнения; при конфликте получить `outcome: 'conflict'`,
     `conflictDetails` и `pending.nextCall`; проверить наличие копий выгрузки в pending-каталоге;
   - выполнить продолжение с `replace`, `compare`, `keep-local`; между вызовами изменить конфликтный файл — получить
     `stale` без записи; проверить `busy` и отсутствие UI-вызовов;
   - убедиться, что после успешного продолжения pending удалён, файлы/кэши/эталоны/readonly согласованы.
5. **Производительность (обязательно приложить замеры до/после к issue).** На крупной конфигурации с сопоставимым
   числом файлов (ориентир из issue — >10 000 файлов, например «ЗарплатаИУправлениеПерсоналомКОРП») выполнить
   полное обновление:
   - **до изменений**: зафиксировать прежний лог/время шага «Проверка локальных изменений» (ориентир 10 544 файла /
     1318 с), версию платформы, число файлов и `ConfigDumpInfo.xml`;
   - **холодный кэш**: удалить/переименовать `.onecdev/cache/*.json` и `*.stat.json`, выполнить полное обновление,
     записать строку `[repository][file-sync][perf] full-update ...` (фазы, walked/hashed/skipped);
   - **прогретый кэш**: подождать >2 с после операции (либо после прогрева), повторить полное обновление без
     локальных правок; в логе ожидаются `hashedProjectFiles = 0`, `hashedDumpFiles` только для изменённых/корневых
     файлов (при неизменённом `ConfigDumpInfo.xml` — 0), общее время без задержки на десятки минут;
   - **изменена одна единица**: изменить один объект в хранилище/выгрузке, повторить; хешируется только изменённая
     единица, остальные пропущены;
   - приложить сводную таблицу «сценарий / число файлов / время фаз / walked / hashed / skipped / итог» к issue #314
     (секреты и пароли в лог/issue не попадают).
6. Результаты ручных проверок фиксировать комментарием к issue #314 (версия платформы, тип хранилища, команда/лог,
   до/после, ожидаемое/фактическое) и ссылкой в теле PR; автоматизировать недоступное тестами — не пытаться
   подменять заглушками.

## Общие требования к реализации

- TDD: каждый этап начинается с падающих тестов; тесты — на реальных фикстурах во временных каталогах, без записи в
  `example/`; 100% покрытие изменённого кода (`docs/coverage-gate.md`).
- Запрет №18: внутри аренды `ConfigurationOperationGuard` — никаких диалогов и `await`-уведомлений; все диалоги,
  `openDiffs`, `notify*` — после `release()`; загрузка/сохранение кэшей, не требующих 1С, не должна удерживать аренду
  дольше необходимого (план и диалог — вне аренды).
- Пути/удаление/атомарная запись: только `RepositoryTempCleanup`/`removePathWithRetries`/`describeFsError`,
  `mkdirInsideServiceDir`/`writeFileAtomic`; секреты не логировать.
- BOM/EOL: файлы выгрузки копируются побайтово (`copyFileSync`), текст не перекодируется; XML не править regex'ом и
  не генерировать вручную, для `Configuration.xml` используется существующий план/редакторы.
- Слои: `infra/**` без `vscode`; `ui/**` без regex-парсинга XML; сервисы — через `Container`/существующие
  зависимости; новых `new Service` в командах нет; файлы ≤ ~800 строк, без `any`.
- Один этап — один запуск `implementer`; после каждого этапа — связанные тесты, `npm run compile`, `npm run lint`;
  после последнего — `qa-gate.sh`, `reviewer`, `documenter`, PR с `Closes #314`.

## Доработка по RETURN ревьюера

- Базовая линия неподдерживаемых `isSupportedConfigFile` файлов хранится в `FileStatIndex` (аддитивные `baselineHash` и tombstone `deleted: true` для локально удалённых файлов, `schemaVersion: 1`) и сохраняется при пересборке индекса сканером; `HashCache` по-прежнему содержит только поддерживаемые файлы. Тёплое полное обновление не перехеширует неподдерживаемые файлы неизменённых единиц; локально добавленный файл без baseline не удаляется молча, а удалённый сохраняет конфликт на следующем обновлении.
- `measureFullUpdatePhase` учитывает вложенность: `totalDurationMs` — только время фаз верхнего уровня, `phases` — каждая фаза.
- `resumeRepositoryLocks` возвращает `'done'|'busy'|'failed'`; `locksResumed` в результате полного обновления истинен только при `'done'`.
- `skippedConcurrentFiles` обновляют/удаляют запись в `FileStatIndex` по фактическому состоянию файла.
- `loadFullUpdatePending` валидирует все пути и поля записи (безопасные относительные POSIX-пути без `..`/абсолютных/дисковых префиксов); повреждённый или подменённый pending даёт `stale` без записи вне `configRoot`.
- `finalizeFullUpdateInLease` сначала сохраняет `HashCache`/`FileStatIndex`; при их ошибке `ConfigDumpInfo.xml` не меняется.
- `changedFiles`/`deletedFiles`/`keptLocalFiles` результата пополняются сразу после каждого применённого шага, чтобы частичное выполнение было видно при последующей ошибке.
- `pruneFullUpdatePending` удаляет опустевший scope-каталог через `removePathWithRetries`, ошибки удаления не срывают очистку.
