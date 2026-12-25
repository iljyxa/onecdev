import type { OperationProgress } from '../../domain/OperationProgress';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { runRepositoryLockFlow, runRepositoryUpdateFlow } from '../../ui/commands/repository/RepositoryLockSync';
import { resumeRepositoryLocks, resumeRepositoryLocksWithSummary } from '../../ui/commands/repository/RepositoryExistingLocks';
import {
  createNonInteractiveLockStatusContinuation,
  refreshRepositoryLockStatuses,
} from '../../ui/commands/repository/RepositoryLockStatusCommands';
import { runRepositoryUnlockFlow } from '../../ui/commands/repository/RepositoryUnlockSync';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  createNonInteractiveRepositoryDeps,
  createRepositoryFeedbackCollector,
  ensureRepositoryGuardFree,
  type RepositoryFileSyncDeps,
  type RepositoryFileSyncServices,
} from '../../ui/commands/repository/RepositoryFileSyncShared';
import { UiInteractionGuard } from './support/uiInteractionGuard';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import { RepositoryService, type RepositoryNodeRef, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { buildHashSnapshot, buildScopeKey, computeFileHash, saveHashCache, loadHashCache, resolveHashCacheFileStem } from '../../infra/cache/HashCache';
import { runRepositoryFullUpdate } from '../../ui/commands/repository/RepositoryFullUpdate';
import { UnloadedChangesScanner } from '../../infra/cache/UnloadedChangesScanner';
import { SupportInfoService } from '../../infra/support/SupportInfoService';
import { resolveObjectScope } from '../../infra/repository/RepositoryObjectScope';
import { buildRootDumpListName, dumpInfoOwnerToRepositoryFullName, getRootLockName, subordinateUnitFullName } from '../../infra/repository/RepositoryObjectNames';
import { diffConfigDumpInfo, extractDumpInfoUnit } from '../../infra/repository/ConfigDumpInfoDiff';
import { parseConfigDumpInfo } from '../../infra/xml/ConfigDumpInfoReader';
import { MAX_DUMP_ROUNDS } from '../../infra/repository/RepositoryDumpRounds';
import type { ConfigurationDumpRequest } from '../../infra/agent';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import type { MergeDiffPair } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import { getRepositoryMergeRoot, getRepositoryObjectsDir } from '../../infra/repository/RepositoryTempCleanup';
import { toLocalTimestamp } from '../../infra/repository/RepositoryLockState';
import { buildCommandDesignerArgs, decodeLogFile } from '../../ui/commands/repository/RepositoryCommandRunner';
import { lockFixturePath, PARTIAL_LOCKS_ROOT, PARTIAL_ROOT_ROOT, scenarioFixturePath } from './support/repositoryLockFixtures';
import { createPartialDumpFixture, type PartialDumpFixture } from './support/partialDumpFixture';
import { createTempDir, removeTempDir } from './support/tempDirectory';
import {
  bumpAllConfigDumpInfoVersions,
  bumpConfigDumpInfoVersion,
  removeChildObjectEntry,
  removeConfigDumpInfoEntry,
} from './support/configDumpInfoFixture';

/**
 * Issue #1 — `RepositoryLockSync` (lock/update) поверх общего
 * `configurationOperationGuard.runExclusive` + `RepositoryMergePlanner`/
 * `RepositoryMergeApplier`/`RepositoryLockSnapshotStore`.
 *
 * ВАЖНО (честная оценка объёма покрытия): полная матрица сценариев из плана
 * теста архитектора для этого файла (root-incremental во всех пороговых
 * вариантах, рекурсивная подсистема с довыгрузкой недостающих участников до
 * неподвижной точки, все комбинации сирот/skip-incomplete в конце цепочки)
 * ЗДЕСЬ покрыта ЧАСТИЧНО — базовые ветки (guard/busy, happy path без
 * конфликтов, конфликт × 3 исхода, несохранённый редактор, отключённая
 * настройка, корень нерекурсивно, корень рекурсивно без/с изменениями и один
 * fallback-сценарий, force/version на update) проверены полностью и
 * детерминированно; более глубокие комбинации (порог ROOT_INCREMENTAL_MAX_*,
 * многораундовая довыгрузка подсистемы) уже покрыты на уровне чистых функций
 * (`configDumpInfoDiff.test.ts`, `repositoryDumpPlan.test.ts`) и должны быть
 * доведены до сквозного сценария здесь отдельным заходом, если разработка
 * вскроет реальное расхождение — см. итоговый отчёт test-writer.
 *
 * Раздел 10 (подчинённые объекты с собственным XML, D1–D3): та же оговорка —
 * критерии приёмки 10.1.2/10.1.3/10.1.5/10.1.6/10.1.7 (оптимистичная выгрузка
 * подчинённых единиц раундами, root-incremental по единицам, D3 для рекурсивной
 * подсистемы) целиком зависят от НОВОГО внутреннего контракта между
 * `RepositoryLockSync` и `RepositoryDumpRounds`/`RepositoryDumpPlan.anchors`/
 * `expansion` (см. решение test-writer в `repositoryDumpPlan.test.ts` — форма
 * плана намеренно не зафиксирована синтетическим тестом заранее). Сами
 * строительные блоки (раскрытие подчинённых единиц, раунды, откат до якорей,
 * `MAX_DUMP_ROUNDS`, D1/D3 грамматика имён) уже покрыты ПОЛНОСТЬЮ и
 * параметризованно на уровне чистых функций: `repositoryObjectNames.test.ts`
 * (D1, D3, единицы), `repositoryDumpRounds.test.ts` (раунды, guard.isBusy,
 * оптимистичный список, откат до якорей, missing), `repositoryObjectScope.test.ts`
 * (`depth:'unit'`/`'tree'`, единицы в `resolveObjectScope`/`resolveUnitXmlRel`/
 * `resolveLockUnitByRelativePath`), `repositoryMergePlanner.test.ts` (регресс
 * D2b), `repositoryLockState.test.ts` (`lockModes`, правило старых записей),
 * `repositoryService.test.ts` (`isEditRestricted` по единицам, критерии
 * 10.1.3/10.1.9). Сквозная сборка этих блоков в наблюдаемое число вызовов
 * `dumpToTemp` для конкретных узлов (Контрагенты/Начисления/ИнтернетМагазин) —
 * предмет отдельного захода после того, как разработчик реализует конкретную
 * внутреннюю комбинацию (`RepositoryDumpPlan.buildRepositoryDumpPlan` →
 * `RepositoryLockSync.acquireObjectsDump` → `runDumpRounds`), а не до неё.
 * `partialDumpFixture` (`support/partialDumpFixture.ts`) — готовый детерминированный
 * дабл выгрузки для этих будущих сценариев, независимый от production-кода.
 */

function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => { map.set(key, value); return Promise.resolve(); },
    delete: (key: string) => { map.delete(key); return Promise.resolve(); },
  };
}

function notCalled(name: string): (...args: unknown[]) => never {
  return () => {
    throw new Error(`"${name}" не должен вызываться в этом сценарии`);
  };
}

interface Harness {
  workspaceRoot: string;
  configRoot: string;
  target: RepositoryTarget;
  repositoryService: RepositoryService;
  guard: ConfigurationOperationGuard;
  services: RepositoryFileSyncServices;
  outputLines: string[];
  refreshCacheForFilesCalls: string[][];
  treeRefreshCalls: number;
  actionsViewCalls: number;
  reloadCalls: number;
  markChangedCalls: string[][];
  suppressCalls: string[][];
}

/** Корень реальной выгрузки-эталона (см. CLAUDE.md TDD п.3 — только реальные фикстуры). */
const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');

/**
 * Рабочая область — РЕАЛЬНАЯ копия `example/2.21/src/cf` (displayName в
 * Configuration.xml — «ТорговыйУчет»). Тесты используют реальный `Справочник.Валюты`
 * (плоский XML, `Ext/ObjectModule.bsl`, без подчинённых с собственным XML) как
 * простой объект для happy-path/конфликтных сценариев, не завязанных на состав
 * подчинённых единиц.
 */
function createHarness(): Harness {
  const workspaceRoot = createTempDir('v8-lock-sync-');
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  fs.cpSync(EXAMPLE_CF, configRoot, { recursive: true });
  return buildHarnessAround(workspaceRoot, configRoot, 'ТорговыйУчет');
}

/**
 * ВРЕМЕННАЯ СИНТЕТИКА (issue #1, раздел 10.7, фикстура F1 — issue #48 форка):
 * реальной фикстуры вложенных подсистем (`Подсистема.A.Подсистема.B`) в `example/`
 * ещё нет — её должен добавить пользователь через Конфигуратор. До появления F1
 * механика раундов довыгрузки рекурсивной подсистемы (участники `<Content>`,
 * вложенные `<ChildObjects>`, предел `MAX_DUMP_ROUNDS`, D3-имя вложенной
 * подсистемы) проверяется на минимальном синтетическом дереве
 * подсистем/справочников — единственное узкое место, где правило «только
 * реальные фикстуры» временно не соблюдается (см. отчёт test-writer).
 */
function createSyntheticSubsystemHarness(): Harness {
  const workspaceRoot = createTempDir('v8-lock-sync-synthetic-');
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  fs.mkdirSync(configRoot, { recursive: true });
  // <Name> обязателен: resolveTargetByConfigRoot() читает реальное имя из
  // Configuration.xml (не из RepositoryTarget.displayName, задаваемого ниже
  // отдельно только для isLocked/isRootLocked-проверок) — без тега displayName
  // при резолве узла становится именем каталога ("cf"), а не "Тест".
  fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject><Name>Тест</Name></MetaDataObject>', 'utf-8');
  return buildHarnessAround(workspaceRoot, configRoot, 'Тест');
}

function buildHarnessAround(workspaceRoot: string, configRoot: string, displayName: string): Harness {
  const repositoryService = new RepositoryService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
  const target: RepositoryTarget = { configRoot, configKind: 'cf', displayName };
  const guard = new ConfigurationOperationGuard();
  const outputLines: string[] = [];
  const refreshCacheForFilesCalls: string[][] = [];
  let treeRefreshCalls = 0;
  let actionsViewCalls = 0;
  let reloadCalls = 0;
  const markChangedCalls: string[][] = [];
  const suppressCalls: string[][] = [];

  const services: RepositoryFileSyncServices = {
    configurationOperationGuard: guard,
    workspaceFolder: { uri: vscode.Uri.file(workspaceRoot), name: 'test', index: 0 },
    outputChannel: { appendLine: (line: string) => outputLines.push(line) } as unknown as vscode.OutputChannel,
    repositoryService,
    projectSecretStorage: {} as unknown as RepositoryFileSyncServices['projectSecretStorage'],
    supportService: undefined,
    suppressConfigurationReloadForFiles: (files: string[]) => suppressCalls.push(files),
    markChangedConfigurationByFiles: (files: string[]) => markChangedCalls.push(files),
    treeProvider: {
      refresh: () => { treeRefreshCalls += 1; },
      refreshCacheForFiles: (files: string[]) => { refreshCacheForFilesCalls.push(files); return true; },
    } as unknown as MetadataTreeProvider,
    refreshActionsView: () => { actionsViewCalls += 1; },
    reloadEntries: () => { reloadCalls += 1; return Promise.resolve(); },
  };

  return {
    workspaceRoot, configRoot, target, repositoryService, guard, services, outputLines,
    refreshCacheForFilesCalls,
    get treeRefreshCalls() { return treeRefreshCalls; },
    get actionsViewCalls() { return actionsViewCalls; },
    get reloadCalls() { return reloadCalls; },
    markChangedCalls, suppressCalls,
  };
}

function baseDeps(overrides: Partial<RepositoryFileSyncDeps> = {}): RepositoryFileSyncDeps {
  return {
    runRepositoryCli: notCalled('runRepositoryCli'),
    dumpToTemp: notCalled('dumpToTemp'),
    chooseConflictResolution: notCalled('chooseConflictResolution'),
    confirmRollback: notCalled('confirmRollback'),
    openDiffs: notCalled('openDiffs'),
    notifyBusy: () => undefined,
    notifyInfo: () => undefined,
    notifyWarning: () => undefined,
    notifyError: () => undefined,
    isFileSyncEnabled: () => true,
    getDirtyFilePaths: () => [],
    now: () => new Date('2024-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/** Узел РЕАЛЬНОГО справочника фикстуры (по умолчанию — 'Валюты', см. createHarness). */
function catalogNode(harness: Harness, objectName: string): RepositoryNodeRef {
  const xmlPath = path.join(harness.configRoot, 'Catalogs', `${objectName}.xml`);
  assert.ok(fs.existsSync(xmlPath), `ожидался реальный объект фикстуры Catalogs/${objectName}.xml`);
  return { nodeKind: 'Catalog', label: objectName, xmlPath };
}

function makeTempDump(seedFiles: Record<string, string>): { dir: string; dispose: () => void } {
  const dir = createTempDir('v8-lock-sync-dump-');
  for (const [rel, content] of Object.entries(seedFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return { dir, dispose: () => removeTempDir(dir) };
}

suite('RepositoryLockSync — ensureRepositoryGuardFree', () => {
  test('guard свободен → true, notifyBusy не вызывается', () => {
    const harness = createHarness();
    let notifyBusyCalls = 0;
    const deps = baseDeps({ notifyBusy: () => { notifyBusyCalls += 1; } });
    assert.strictEqual(ensureRepositoryGuardFree(harness.services, deps, 'Захват'), true);
    assert.strictEqual(notifyBusyCalls, 0);
  });

  test('guard занят → false, notifyBusy вызван, лог содержит держателя, аренда держателя цела', () => {
    const harness = createHarness();
    const lease = harness.guard.tryAcquire('Импорт конфигураций');
    let notifyBusyMessage: string | undefined;
    const deps = baseDeps({ notifyBusy: (message: string) => { notifyBusyMessage = message; } });

    const result = ensureRepositoryGuardFree(harness.services, deps, 'Захват');

    assert.strictEqual(result, false);
    assert.ok(notifyBusyMessage?.includes('Импорт конфигураций'));
    assert.ok(harness.outputLines.some((line) => line.includes('[repository][file-sync][busy]') && line.includes('"Импорт конфигураций"')));
    assert.strictEqual(harness.guard.heldBy, 'Импорт конфигураций');
    lease?.release();
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: guard/busy семантика', () => {
  test('guard занят ДО показа диалогов — busy, CLI не вызывается, state не меняется', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const lease = harness.guard.tryAcquire('Синхронизация с хранилищем');
    const deps = baseDeps();

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'busy');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), false);
    lease?.release();
  });

  // Настоящий TOCTOU-сценарий (guard свободен на предпроверке
  // ensureRepositoryGuardFree, но занят чужой арендой к моменту показа
  // askRecursiveMode/pickBoolean и последующего runExclusive) относится к
  // ОБВЯЗКЕ команды `onecdev.repository.lock` в `RepositoryCommands.ts` —
  // сам `runRepositoryLockFlow` получает уже разрешённый `recursive: boolean`
  // и делает единственную атомарную проверку через `guard.runExclusive`
  // (эквивалентно первому тесту этого suite). Гонка целиком между
  // предпроверкой и диалогом проверяется на уровне команды в
  // `configurationOperationGuardCommands.test.ts`.
});

suite('RepositoryLockSync — runRepositoryLockFlow: CLI failed/interrupted', () => {
  test('CLI status:"failed" → outcome "failed", notifyError вызван, guard освобождён, state не изменён', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    let notifyErrorCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => {
        assert.strictEqual(harness.guard.isBusy, true);
        return Promise.resolve({ status: 'failed', message: 'сбой сети' });
      },
      notifyError: () => { notifyErrorCalls += 1; },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(notifyErrorCalls, 1);
    assert.strictEqual(harness.guard.isBusy, false);
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), false);
  });

  test('CLI status:"interrupted" → outcome "interrupted", state не изменён', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'interrupted', message: 'отменено пользователем' }),
      notifyWarning: () => undefined,
      notifyInfo: () => undefined,
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'interrupted');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), false);
  });
});

suite('RepositoryLockSync — существующий захват вне проекта (#277)', () => {
  const owner = 'Справочник.Контрагенты';
  const form = `${owner}.Форма.ФормаЭлемента`;
  const unrelatedForm = 'Справочник.ПричиныВозврата.Форма.ФормаЭлемента';

  function reportOwnLocks(harness: Harness, names: readonly string[]): void {
    const state = harness.repositoryService.lockState;
    state.applyServerLocks(harness.target, {
      user: 'Admin',
      syncedAt: '2026-12-09T10:00:00',
      basedOnRevision: state.getRevision(),
      own: Object.fromEntries(names.map((name) => [name, {}])),
      foreign: {},
    });
  }

  const cases = [
    { kind: 'Catalog', title: 'объект', recursive: false, ownedUnits: [owner] },
    { kind: 'Form', title: 'форма', recursive: false, ownedUnits: [form] },
    { kind: 'Catalog', title: 'объект с формой вне состава выгрузки', recursive: true, ownedUnits: [owner, form] },
  ] as const;
  for (const { kind, title, recursive, ownedUnits } of cases) {
    test(`${title}: импортирует только известные собственные захваты из базы без CLI хранилища`, async () => {
      const harness = createHarness();
      const base = path.join(harness.workspaceRoot, 'base');
      fs.cpSync(EXAMPLE_CF, base, { recursive: true });
      const dump = createPartialDumpFixture(base, harness.target.displayName);
      dump.probeBusy = () => harness.guard.isBusy;
      try {
        const ownerNode = catalogNode(harness, 'Контрагенты');
        assert.ok(ownerNode.xmlPath);
        const ownerXml = ownerNode.xmlPath;
        const nodes: Record<typeof kind, RepositoryNodeRef> = {
          Catalog: ownerNode,
          Form: {
            nodeKind: 'Form',
            label: 'ФормаЭлемента',
            xmlPath: ownerXml,
            metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: ownerXml },
          },
        };
        const ownerModule = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
        const formModule = 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
        for (const rel of [ownerModule, formModule]) {
          fs.appendFileSync(path.join(base, rel), '\n// Непомещённая правка в базе\n');
        }
        const scopeKey = buildScopeKey('cf', harness.configRoot, '');
        saveHashCache(harness.workspaceRoot, {
          schemaVersion: 1, scopeKey, generatedAt: '',
          files: Object.fromEntries([ownerModule, formModule].map((rel) => [rel, computeFileHash(path.join(harness.configRoot, rel))])),
        });
        if (recursive) {
          fs.writeFileSync(ownerXml, removeChildObjectEntry(fs.readFileSync(ownerXml, 'utf8'), 'Form', 'ФормаЭлемента'));
          fs.appendFileSync(path.join(harness.configRoot, formModule), '\n// Независимая правка проекта\n');
        }
        const state = harness.repositoryService.lockState;
        reportOwnLocks(harness, [...ownedUnits, unrelatedForm]);
        state.applyLockRefusals(harness.target, [{ fullName: `${owner}.Форма.ФормаСписка`, user: 'Petrov' }], '2026-12-09T10:00:01');
        const outcome = await runRepositoryLockFlow(nodes[kind], recursive, harness.services, baseDeps({
          dumpToTemp: (target, request, services) => dump.dumpToTemp(target, request, services),
          isFileSyncEnabled: () => kind !== 'Form',
        }));

        assert.strictEqual(outcome, 'done');
        assert.deepStrictEqual(dump.calls, [{ names: [...ownedUnits], busy: true }]);
        for (const fullName of ownedUnits) {
          assert.strictEqual(state.getLockInfo(harness.target, fullName).state, 'own');
          assert.strictEqual(harness.repositoryService.snapshots.readSnapshotInfo(harness.target, fullName), undefined);
        }
        assert.strictEqual(harness.repositoryService.isRootLocked(harness.target), false);
        assert.strictEqual(harness.repositoryService.isLocked(harness.target, `${owner}.Форма.ФормаСписка`), false);
        assert.strictEqual(harness.repositoryService.isLocked(harness.target, unrelatedForm), false);
        assert.strictEqual(fs.readFileSync(path.join(harness.configRoot, ownerModule), 'utf8').includes('Непомещённая правка'), kind === 'Catalog');
        const localForm = fs.readFileSync(path.join(harness.configRoot, formModule), 'utf8');
        assert.strictEqual(localForm.includes('Непомещённая правка'), kind !== 'Catalog');
        assert.strictEqual(localForm.includes('Независимая правка'), recursive);
        const dir = getRepositoryObjectsDir(harness.workspaceRoot);
        assert.deepStrictEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
      } finally {
        dump.disposeAll();
        removeTempDir(harness.workspaceRoot);
      }
    });
  }

  test('свободный владелец с захваченной формой: предлагает продолжить работу с формой отдельно', async () => {
    const harness = createHarness();
    try {
      const state = harness.repositoryService.lockState;
      reportOwnLocks(harness, [form]);
      const errors: string[] = [];
      const outcome = await runRepositoryLockFlow(catalogNode(harness, 'Контрагенты'), true, harness.services, baseDeps({
        notifyError: (message) => { errors.push(message); },
      }));
      assert.strictEqual(outcome, 'failed');
      assert.match(errors.join(' '), /отдельно/);
      assert.strictEqual(state.getLockInfo(harness.target, owner).state, 'free');
      assert.strictEqual(state.getLockInfo(harness.target, form).state, 'own-elsewhere');
    } finally {
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('отрицательная отметка привязки переживает опрос владельца и блокирует локальное продолжение', async () => {
    const harness = createHarness();
    try {
      const { target, repositoryService } = harness;
      const state = repositoryService.lockState;
      state.recordUnmarkedLocks(target, [owner]);
      const sync = { user: 'Admin', syncedAt: '2026-12-09T10:00:00', foreign: {} };
      state.applyServerLocks(target, { ...sync, basedOnRevision: state.getRevision(), own: { [owner]: {} } });
      assert.strictEqual(state.getLockInfo(target, owner).state, 'own-elsewhere');
      const errors: string[] = [];
      assert.strictEqual(await runRepositoryLockFlow(catalogNode(harness, 'Контрагенты'), false, harness.services, baseDeps({
        notifyError: (message) => { errors.push(message); },
      })), 'failed');
      assert.match(errors.join(' '), /1С не отметила захват в текущей базе/);
      assert.strictEqual(repositoryService.isLocked(target, owner), false);
      state.applyServerLocks(target, { ...sync, basedOnRevision: state.getRevision(), own: {}, free: [owner] });
      assert.deepStrictEqual(state.getUnmarkedLocks(target), []);
    } finally {
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('рекурсивный импорт захваченного корня оставляет свободные единицы доступными только для чтения', async () => {
    const harness = createHarness();
    const dump = createPartialDumpFixture(EXAMPLE_CF, harness.target.displayName);
    try {
      const state = harness.repositoryService.lockState;
      const root = getRootLockName(harness.target);
      reportOwnLocks(harness, [root, form]);
      assert.strictEqual(await runRepositoryLockFlow(
        { nodeKind: 'configuration', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
        true, harness.services, baseDeps({ dumpToTemp: (target, request, services) => dump.dumpToTemp(target, request, services) })
      ), 'done');
      assert.strictEqual(state.isRootRecursiveLocked(harness.target), false);
      assert.deepStrictEqual(state.getImportedLocks(harness.target), [root, form]);
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, owner), false);
    } finally {
      dump.disposeAll();
      removeTempDir(harness.workspaceRoot);
    }
  });

  for (const failure of ['отказ выгрузки', 'нет XML объекта', 'форма отсутствует в проекте и базе']) {
    test(`${failure}: сохраняет режим чтения и допускает повторный импорт`, async () => {
      const harness = createHarness();
      const partial = makeTempDump({});
      try {
        const state = harness.repositoryService.lockState;
        const missingForm = failure === 'форма отсутствует в проекте и базе';
        const fullNames = missingForm ? [owner, `${owner}.Форма.ФормаТолькоВСтатусе`] : [owner];
        reportOwnLocks(harness, fullNames);
        const outcome = await runRepositoryLockFlow(catalogNode(harness, 'Контрагенты'), missingForm, harness.services, baseDeps({
          dumpToTemp: () => Promise.resolve(failure === 'отказ выгрузки' ? { ok: false, reason: 'база недоступна' } : { ok: true, ...partial }),
        }));
        assert.strictEqual(outcome, 'failed');
        assert.strictEqual(state.getLockInfo(harness.target, owner).state, 'own-elsewhere');
      } finally {
        partial.dispose();
        removeTempDir(harness.workspaceRoot);
      }
    });
  }

  for (const recursive of [false, true]) {
    test(`при освобождении импортированного захвата из ${recursive ? 'корня' : 'объекта'} используется версия базы после отмены`, async () => {
      const harness = createHarness();
      const base = path.join(harness.workspaceRoot, 'base');
      fs.cpSync(EXAMPLE_CF, base, { recursive: true });
      const active = createPartialDumpFixture(base, harness.target.displayName);
      const released = createPartialDumpFixture(EXAMPLE_CF, harness.target.displayName);
      try {
        const { repositoryService, target } = harness;
        const node = catalogNode(harness, 'Контрагенты');
        const rel = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
        const modulePath = path.join(harness.configRoot, rel);
        fs.appendFileSync(modulePath, '\n// Файл из предыдущего захвата\n');
        const scope = resolveObjectScope(harness.configRoot, owner, target, 'unit');
        assert.ok(scope);
        repositoryService.snapshots.captureFromProject(target, owner, scope, 'unit');
        const scopeKey = buildScopeKey('cf', harness.configRoot, '');
        saveHashCache(harness.workspaceRoot, {
          schemaVersion: 1, scopeKey, generatedAt: '', files: { [rel]: computeFileHash(modulePath) },
        });
        fs.appendFileSync(path.join(base, rel), '\n// Непомещённая правка в базе\n');
        reportOwnLocks(harness, [owner]);
        assert.strictEqual(await runRepositoryLockFlow(node, false, harness.services, baseDeps({
          dumpToTemp: (target, request, services) => active.dumpToTemp(target, request, services),
        })), 'done');
        assert.match(fs.readFileSync(modulePath, 'utf8'), /Непомещённая правка в базе/);
        assert.strictEqual(repositoryService.snapshots.readSnapshotInfo(target, owner), undefined);

        const unlockNode: RepositoryNodeRef = recursive
          ? { nodeKind: 'configuration', xmlPath: path.join(harness.configRoot, 'Configuration.xml') }
          : node;
        if (recursive) {
          saveHashCache(harness.workspaceRoot, buildHashSnapshot(scopeKey, harness.configRoot));
        }
        assert.strictEqual(await runRepositoryUnlockFlow(unlockNode, { recursive, force: true }, harness.services, baseDeps({
          runRepositoryCli: (request) => {
            assert.strictEqual(request.command, 'repository-unlock');
            return Promise.resolve({ status: 'done' });
          },
          dumpToTemp: (target, request, services) => released.dumpToTemp(target, request, services),
          confirmRollback: () => Promise.resolve(true),
        })), 'done');
        assert.deepStrictEqual(released.calls.map(({ names }) => names), [[owner]]);
        assert.deepStrictEqual(fs.readFileSync(modulePath), fs.readFileSync(path.join(EXAMPLE_CF, rel)));
        assert.strictEqual(repositoryService.isLocked(target, owner), false);
        assert.deepStrictEqual(repositoryService.lockState.getImportedLocks(target), []);
      } finally {
        active.disposeAll();
        released.disposeAll();
        removeTempDir(harness.workspaceRoot);
      }
    });

  }

  test('отказ «уже захвачен» без подтверждения не разрешает редактирование', async () => {
    const harness = createHarness();
    try {
      const errors: string[] = [];
      const outcome = await runRepositoryLockFlow(catalogNode(harness, 'Контрагенты'), false, harness.services, baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'failed', message: 'Уже захвачено', output: 'Ошибка захвата' }),
        notifyError: (message) => { errors.push(message); },
      }));
      assert.strictEqual(outcome, 'failed');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, owner), false);
      assert.match(errors.join(' '), /Проверьте владельца в Конфигураторе/);
    } finally {
      removeTempDir(harness.workspaceRoot);
    }
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: happy path без конфликтов', () => {
  test('без локальных изменений — молчаливое применение, снимок из temp, suppress до и после записи, refreshCacheForFiles, markChanged НЕ вызван', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const objectModulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
    fs.mkdirSync(path.dirname(objectModulePath), { recursive: true });
    fs.writeFileSync(objectModulePath, 'старое содержимое', 'utf-8');

    // Хеш-кэш соответствует ТЕКУЩЕМУ локальному содержимому — "не менялся с базы".
    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    saveHashCache(harness.workspaceRoot, {
      schemaVersion: 1, scopeKey, generatedAt: '',
      files: { 'Catalogs/Валюты/Ext/ObjectModule.bsl': computeFileHash(objectModulePath) },
    });

    const dump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'новое содержимое из хранилища' });
    const dumpToTempCalls: unknown[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => {
        assert.strictEqual(harness.guard.isBusy, true);
        return Promise.resolve({ status: 'done' });
      },
      dumpToTemp: (target: RepositoryTarget, request: ConfigurationDumpRequest) => {
        assert.strictEqual(harness.guard.isBusy, true, 'Выгрузка во temp обязана происходить в той же аренде.');
        dumpToTempCalls.push(request);
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(dumpToTempCalls.length, 1);
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'новое содержимое из хранилища');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), true);
    assert.ok(harness.markChangedCalls.length === 0, 'Без расхождения от базы markChangedConfigurationByFiles не должен вызываться.');
    assert.ok(harness.suppressCalls.length >= 1, 'suppressConfigurationReloadForFiles должен вызываться до записи файлов.');
    assert.ok(harness.refreshCacheForFilesCalls.length >= 1 || harness.treeRefreshCalls >= 1);
    assert.strictEqual(harness.actionsViewCalls >= 1, true);
    assert.strictEqual(harness.guard.isBusy, false);

    const cache = loadHashCache(harness.workspaceRoot, scopeKey);
    assert.strictEqual(cache.files['Catalogs/Валюты/Ext/ObjectModule.bsl'], computeFileHash(objectModulePath));
  });

  test('настройка синхронизации выключена — CLI и state применяются, но выгрузка/слияние не выполняются', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      isFileSyncEnabled: () => false,
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), true);
  });
});

// `setupConflict` — общая функция уровня модуля, объявлена ниже (hoisting).
suite('RepositoryLockSync — runRepositoryLockFlow: конфликт × {compare, replace, keep-local}', () => {
  test('choice="replace" — файл перезаписывается версией хранилища, диалог показан ВНЕ аренды (guard.isBusy=false)', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);

    let observedBusyDuringDialog: boolean | undefined;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => {
        observedBusyDuringDialog = harness.guard.isBusy;
        return Promise.resolve('replace');
      },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(observedBusyDuringDialog, false, 'Модальный диалог конфликта должен показываться ПОСЛЕ release() аренды.');
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'версия хранилища');
  });

  test('choice="compare" — файл перезаписывается версией хранилища, openDiffs вызван с текстовой парой', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);

    let openDiffsCalls = 0;
    let openedPairs: MergeDiffPair[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => Promise.resolve('compare'),
      openDiffs: (pairs: MergeDiffPair[]) => { openDiffsCalls += 1; openedPairs = pairs; },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(openDiffsCalls, 1);
    // Issue #63: слева — локальные правки (резервная копия), справа — файл проекта с версией хранилища.
    assert.strictEqual(openedPairs.length, 1);
    const mergeRoot = getRepositoryMergeRoot(harness.workspaceRoot);
    const normalize = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
    assert.ok(
      normalize(openedPairs[0].local).startsWith(normalize(mergeRoot + path.sep)),
      `левая сторона не в каталоге резервных копий: ${openedPairs[0].local}`
    );
    assert.strictEqual(openedPairs[0].repository, objectModulePath);
    assert.strictEqual(openedPairs[0].projectSide, 'repository');
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'версия хранилища');
  });

  test('choice="keep-local" — файл НЕ перезаписывается, помечается изменённым, хеш-кэш = хеш хранилища', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    // Хеш версии хранилища снимается ДО прогона потока: `runRepositoryLockFlow`
    // обязан удалить временный каталог выгрузки (`dispose()`) в finally, поэтому
    // после await-а каталога уже не существует.
    const repositoryHash = computeFileHash(path.join(dump.dir, 'Catalogs/Валюты/Ext/ObjectModule.bsl'));

    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => Promise.resolve('keep-local'),
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'локальная правка');
    assert.ok(harness.markChangedCalls.some((files) => files.some((f) => path.resolve(f) === path.resolve(objectModulePath))));

    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    const cache = loadHashCache(harness.workspaceRoot, scopeKey);
    assert.strictEqual(cache.files['Catalogs/Валюты/Ext/ObjectModule.bsl'], repositoryHash);
  });

  test('choice="skip" — слияние не применяется, файл не изменён, guard освобождён', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    const dumpDir = dump.dir;
    let openDiffsCalled = false;

    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => Promise.resolve('skip'),
      openDiffs: () => { openDiffsCalled = true; },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(openDiffsCalled, false);
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'локальная правка');
    assert.strictEqual(fs.existsSync(dumpDir), false, 'временная выгрузка должна быть удалена в finally');
    assert.strictEqual(harness.guard.isBusy, false);
  });

  test('несохранённый редактор (getDirtyFilePaths) принудительно даёт конфликт даже при отсутствии расхождения по хешу', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const objectModulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
    fs.mkdirSync(path.dirname(objectModulePath), { recursive: true });
    fs.writeFileSync(objectModulePath, 'содержимое', 'utf-8');
    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    saveHashCache(harness.workspaceRoot, {
      schemaVersion: 1, scopeKey, generatedAt: '',
      files: { 'Catalogs/Валюты/Ext/ObjectModule.bsl': computeFileHash(objectModulePath) },
    });
    const dump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'содержимое' });

    let conflictShown = false;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      getDirtyFilePaths: () => [objectModulePath],
      chooseConflictResolution: () => { conflictShown = true; return Promise.resolve('keep-local'); },
    });

    await runRepositoryLockFlow(node, false, harness.services, deps);
    assert.strictEqual(conflictShown, true, 'Несохранённый редактор должен приводить к конфликту, даже если содержимое совпадает.');
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: корень конфигурации', () => {
  function rootNode(harness: Harness): RepositoryNodeRef {
    return { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') };
  }

  test('корень нерекурсивно: выгрузка только по -listFile корня (buildRootDumpListName)', async () => {
    const harness = createHarness();
    const dump = makeTempDump({});
    const dumpRequests: unknown[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_target: RepositoryTarget, request: ConfigurationDumpRequest) => {
        dumpRequests.push(request);
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(rootNode(harness), false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isRootLocked(harness.target), true);
    assert.strictEqual(harness.repositoryService.isMetadataEditRestricted(harness.target), false);
    assert.deepStrictEqual(dumpRequests, [{ mode: 'partial', fullNames: [buildRootDumpListName(harness.target)] }]);
  });

  test('корень рекурсивно без изменений после update-info — Конфигуратор не запускается повторно (один вызов dumpToTemp)', async () => {
    const harness = createHarness();
    // Проектный ConfigDumpInfo.xml (реальный, из createHarness) идентичен тому,
    // что "вернёт" update-info-выгрузка — сравнивать не с чем, изменений нет.
    const configDumpInfoContent = fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
    const dump = makeTempDump({ 'ConfigDumpInfo.xml': configDumpInfoContent });

    let dumpCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_target: RepositoryTarget, request: ConfigurationDumpRequest) => {
        dumpCalls += 1;
        assert.deepStrictEqual(request, { mode: 'update-info' });
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(rootNode(harness), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(dumpCalls, 1, 'Без изменений в ConfigDumpInfo.xml второй (partial) запуск Конфигуратора не нужен.');
    assert.strictEqual(harness.repositoryService.isRootLocked(harness.target), true);
  });

  test('корень рекурсивно, нет проектного ConfigDumpInfo.xml — fallback на полную выгрузку (mode:"full") без запроса update-info', async () => {
    const harness = createHarness();
    // Реальная фикстура ставится вместе с собственным ConfigDumpInfo.xml (createHarness
    // копирует example/2.21/src/cf целиком) — файл нужно удалить явно, иначе
    // readConfigDumpInfoFile(projectInfo) находит его и ветка "нет проектного файла"
    // (acquireRootIncrementalDump, строки до первого deps.dumpToTemp) не выполняется.
    fs.rmSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'));
    const dump = makeTempDump({});
    const modes: string[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_target: RepositoryTarget, request: ConfigurationDumpRequest) => {
        modes.push(request.mode);
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(rootNode(harness), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    // Без проектного ConfigDumpInfo.xml сравнивать не с чем — код обязан пропустить
    // зондирующий запрос "update-info" и уйти сразу в полную выгрузку.
    assert.deepStrictEqual(modes, ['full']);
    assert.ok(
      harness.outputLines.some((line) => line.includes('нет проектного ConfigDumpInfo.xml — полная выгрузка')),
      `Ожидалось сообщение о fallback из-за отсутствия проектного ConfigDumpInfo.xml, получено: ${harness.outputLines.join(' | ')}`
    );
  });
});

suite('RepositoryLockSync — runRepositoryUpdateFlow', () => {
  test('force/version передаются в CLI, снимок пересоздаётся ТОЛЬКО если объект был захвачен (isLocked)', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    harness.repositoryService.lockState.applyLock(harness.target, { anchor: 'Справочник.Валюты', members: ['Справочник.Валюты'] });

    let observedExtraArgs: string[] | undefined;
    const dump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'из хранилища v125' });
    const deps = baseDeps({
      runRepositoryCli: (options: { command: string; target: RepositoryTarget; extraArgs: string[] }) => {
        observedExtraArgs = options.extraArgs;
        return Promise.resolve({ status: 'done' });
      },
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
    });

    const outcome = await runRepositoryUpdateFlow(node, { recursive: false, force: true, version: '125' }, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.ok(observedExtraArgs?.includes('-Force') ?? observedExtraArgs?.includes('-force'));
    assert.ok(observedExtraArgs?.some((arg) => arg === '125'));
  });

  test('незахваченный объект: update без снимка (пересъём не выполняется, но выгрузка/слияние всё равно происходят)', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const dump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'из хранилища' });
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
    });

    const outcome = await runRepositoryUpdateFlow(node, { recursive: false, force: false }, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), false, 'update не должен сам захватывать объект.');
  });

  test('выгрузка после update провалилась (dumpToTemp вернул ok:false) — CLI/state уже применены, ошибка выгрузки не откатывает update', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    let notifyErrorCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: false, reason: 'агент недоступен' }),
      notifyError: () => { notifyErrorCalls += 1; },
      notifyWarning: () => { notifyErrorCalls += 1; },
    });

    const outcome = await runRepositoryUpdateFlow(node, { recursive: false, force: false }, harness.services, deps);

    assert.strictEqual(outcome, 'done', 'CLI успешно отработал — сама операция update не должна считаться проваленной из-за сбоя довыгрузки.');
    assert.ok(notifyErrorCalls >= 1, 'Пользователь должен быть уведомлён о том, что автоматическая синхронизация файлов не удалась.');
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: узел без валидной цели', () => {
  test('xmlPath не резолвится в корень конфигурации — outcome "failed", state не меняется', async () => {
    const harness = createHarness();
    const node: RepositoryNodeRef = {
      nodeKind: 'Catalog',
      label: 'Валюты',
      xmlPath: path.join(harness.workspaceRoot, 'нет-такого-каталога', 'Валюты.xml'),
    };
    let notifyErrorCalls = 0;
    const deps = baseDeps({ notifyError: () => { notifyErrorCalls += 1; } });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(notifyErrorCalls, 1);
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: узел без label и сбой внутри аренды', () => {
  test('node.label не задан — fullName резолвится из <Name> XML объекта, метка операции берётся из target.displayName', async () => {
    const harness = createHarness();
    // Без node.label resolveFullName() падает обратно на <Name> из самого XML объекта
    // (RepositoryService.buildRootObjectFullName) — реальный Catalogs/Валюты.xml фикстуры
    // содержит настоящий <Catalog><Properties><Name>Валюты</Name>, синтетический XML не нужен.
    const xmlPath = path.join(harness.configRoot, 'Catalogs', 'Валюты.xml');
    const node: RepositoryNodeRef = { nodeKind: 'Catalog', xmlPath };
    const deps = baseDeps({ runRepositoryCli: () => Promise.resolve({ status: 'done' }), isFileSyncEnabled: () => false });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), true);
  });

  test('runRepositoryCli бросает исключение внутри аренды — reportFlowError, outcome "failed", guard освобождён', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    let notifyErrorCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => { throw new Error('сбой процесса'); },
      notifyError: () => { notifyErrorCalls += 1; },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(notifyErrorCalls, 1);
    assert.strictEqual(harness.guard.isBusy, false);
    assert.ok(harness.outputLines.some((line) => line.includes('[repository][file-sync][error]') && line.includes('сбой процесса')));
  });

  test('completeFetchSync бросает исключение (chooseConflictResolution упал) — outcome всё равно "done" (захват уже состоялся)', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    let notifyErrorCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => { throw new Error('диалог упал'); },
      notifyError: () => { notifyErrorCalls += 1; },
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done', 'захват (CLI+state) уже состоялся — сбой синхронизации файлов его не отменяет.');
    assert.strictEqual(notifyErrorCalls, 1);
    assert.ok(harness.outputLines.some((line) => line.includes('синхронизация файлов') && line.includes('диалог упал')));
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'локальная правка', 'слияние не должно было применяться при сбое диалога.');
  });
});

function setupConflict(harness: Harness) {
  const objectModulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
  fs.mkdirSync(path.dirname(objectModulePath), { recursive: true });
  fs.writeFileSync(objectModulePath, 'локальная правка', 'utf-8');
  const scopeKey = buildScopeKey('cf', harness.configRoot, '');
  saveHashCache(harness.workspaceRoot, {
    schemaVersion: 1, scopeKey, generatedAt: '',
    files: { 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'какой-то-другой-хеш-базы' },
  });
  const dump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': 'версия хранилища' });
  return { objectModulePath, dump };
}

function buildSubsystemXml(name: string, refs: string[], childSubsystems: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<MetaDataObject>
  <Subsystem>
    <Properties>
      <Name>${name}</Name>
      <Synonym/>
      ${refs.length > 0
        ? `<Content>${refs.map((ref) => `<xr:Item xsi:type="xr:MDObjectRef">${ref}</xr:Item>`).join('')}</Content>`
        : '<Content/>'}
    </Properties>
    ${childSubsystems.length > 0
      ? `<ChildObjects>${childSubsystems.map((child) => `<Subsystem>${child}</Subsystem>`).join('')}</ChildObjects>`
      : '<ChildObjects/>'}
  </Subsystem>
</MetaDataObject>`;
}

function subsystemNode(harness: Harness, name: string): RepositoryNodeRef {
  const xmlPath = path.join(harness.configRoot, 'Subsystems', `${name}.xml`);
  return { nodeKind: 'Subsystem', label: name, xmlPath };
}

// временно синтетика: ждёт фикстуру F1 (issue #48) — заменить на реальную вложенную подсистему
suite('RepositoryLockSync — runRepositoryLockFlow: рекурсивная подсистема — довыгрузка недостающих участников (временно синтетика: ждёт фикстуру F1, issue #48)', () => {
  test('несколько раундов довыгрузки до неподвижной точки: новый объект найден в раунде 1, раунд 2 ничего не находит — 2 вызова dumpToTemp', async () => {
    const harness = createSyntheticSubsystemHarness();
    fs.mkdirSync(path.join(harness.configRoot, 'Subsystems'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.configRoot, 'Subsystems', 'Продажи.xml'),
      buildSubsystemXml('Продажи', ['Catalog.Товары'], []),
      'utf-8'
    );
    fs.mkdirSync(path.join(harness.configRoot, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(harness.configRoot, 'Catalogs', 'Товары.xml'), '<MetaDataObject/>', 'utf-8');

    let calls = 0;
    // Версия хранилища подсистемы (Subsystems/Продажи.xml) отличается от локальной —
    // это законный конфликт по её СОБСТВЕННОМУ XML (без хеш-кэша нет способа отличить
    // «локально не менялось» от «изменилось»), поэтому choice="replace" — принять версию
    // хранилища (в проекте правок не было, сценарий проверяет сам механизм довыгрузки).
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      chooseConflictResolution: () => Promise.resolve('replace'),
      dumpToTemp: () => {
        calls += 1;
        if (calls === 1) {
          // Первая (основная) выгрузка подсистемы: сервер уже содержит новый объект "Новый",
          // ещё не известный локальному проекту.
          const dump = makeTempDump({
            'Subsystems/Продажи.xml': buildSubsystemXml('Продажи', ['Catalog.Товары', 'Catalog.Новый'], []),
            'Catalogs/Товары.xml': '<MetaDataObject/>',
          });
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
        }
        // Раунд довыгрузки: приходит только сам новый объект, без обновлённой подсистемы —
        // следующий раунд не найдёт в нём ничего нового и завершит цикл.
        const dump = makeTempDump({ 'Catalogs/Новый.xml': '<MetaDataObject/>' });
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(subsystemNode(harness, 'Продажи'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(calls, 2, 'основная выгрузка + ровно один продуктивный раунд довыгрузки.');
    assert.strictEqual(fs.existsSync(path.join(harness.configRoot, 'Catalogs', 'Новый.xml')), true, 'найденный довыгрузкой объект должен быть слит в проект.');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Новый'), true, 'найденный довыгрузкой участник должен попасть в состав захвата.');
  });

  /**
   * Р4.3: раунд N+1 раскрывается ТОЛЬКО по XML единиц, найденных именно в раунде N
   * (из каталога ЭТОГО раунда), а не повторным перечитыванием owner'а — поэтому
   * бесконечная цепочка строится не через повторные Content подсистемы-владельца
   * (как было раньше), а через цепочку ВЛОЖЕННЫХ подсистем: XML каждого уровня,
   * попавший в раунд, ссылается на следующий уровень в СВОИХ ChildObjects.
   */
  function nestedSubsystemXmlRel(chain: readonly string[]): string {
    const tail = chain.slice(1).flatMap((name) => ['Subsystems', name]);
    return `${['Subsystems', chain[0], ...tail].join('/')}/${chain[chain.length - 1]}.xml`;
  }

  test(`лимит ${String(MAX_DUMP_ROUNDS)} раундов: цепочка вложенных подсистем длиннее лимита — довыгрузка останавливается на границе`, async () => {
    const harness = createSyntheticSubsystemHarness();
    fs.mkdirSync(path.join(harness.configRoot, 'Subsystems'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.configRoot, 'Subsystems', 'Продажи.xml'),
      buildSubsystemXml('Продажи', ['Catalog.Товары'], []),
      'utf-8'
    );
    fs.mkdirSync(path.join(harness.configRoot, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(harness.configRoot, 'Catalogs', 'Товары.xml'), '<MetaDataObject/>', 'utf-8');

    // Уровней в цепочке заведомо больше лимита раундов, чтобы дойти до обрыва.
    const levels = Array.from({ length: MAX_DUMP_ROUNDS + 1 }, (_v, i) => `Level${String(i + 1)}`);
    let calls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      // Собственный XML корневой подсистемы отличается от локального (в ChildObjects
      // появляется первый уровень цепочки) — законный конфликт без хеш-кэша.
      chooseConflictResolution: () => Promise.resolve('replace'),
      dumpToTemp: () => {
        calls += 1;
        if (calls === 1) {
          const dump = makeTempDump({
            'Subsystems/Продажи.xml': buildSubsystemXml('Продажи', ['Catalog.Товары'], [levels[0]]),
            'Catalogs/Товары.xml': '<MetaDataObject/>',
          });
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
        }
        // Раунд K находит уровень levels[K-1] и сразу выгружает его собственный XML
        // со ссылкой на следующий уровень цепочки — раскрытие продолжается неограниченно.
        const levelIndex = calls - 2;
        const chain = ['Продажи', ...levels.slice(0, levelIndex + 1)];
        const dump = makeTempDump({
          [nestedSubsystemXmlRel(chain)]: buildSubsystemXml(levels[levelIndex], [], [levels[levelIndex + 1]]),
        });
        return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(subsystemNode(harness, 'Продажи'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done', 'достижение предела раундов не отменяет уже выполненный захват.');
    assert.strictEqual(calls, MAX_DUMP_ROUNDS, `основная выгрузка + ровно ${String(MAX_DUMP_ROUNDS - 1)} продуктивных раунда — дальше цикл обязан остановиться.`);
    assert.ok(
      harness.outputLines.some((line) => line.includes('достигнут предел') && line.includes(String(MAX_DUMP_ROUNDS))),
      'должен быть залогирован факт достижения предела раундов.'
    );
    let fullName = 'Подсистема.Продажи';
    // Найдены и слиты все уровни, кроме последнего (найденного бы только в раунде MAX_DUMP_ROUNDS+1).
    for (let index = 0; index < MAX_DUMP_ROUNDS - 1; index += 1) {
      fullName = subordinateUnitFullName(fullName, 'Subsystem', levels[index]);
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, fullName), true, `${levels[index]} должен быть найден в пределах лимита раундов.`);
      const chain = ['Продажи', ...levels.slice(0, index + 1)];
      assert.strictEqual(fs.existsSync(path.join(harness.configRoot, nestedSubsystemXmlRel(chain))), true, `${levels[index]} должен быть слит в проект.`);
    }
    const beyondLimit = subordinateUnitFullName(fullName, 'Subsystem', levels[MAX_DUMP_ROUNDS - 1]);
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, beyondLimit), false, 'уровень за пределом лимита раундов не может быть найден.');
  });

  test('раунд довыгрузки провалился — цикл останавливается с предупреждением в журнале, ранее найденное сохраняется', async () => {
    const harness = createSyntheticSubsystemHarness();
    fs.mkdirSync(path.join(harness.configRoot, 'Subsystems'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.configRoot, 'Subsystems', 'Продажи.xml'),
      buildSubsystemXml('Продажи', ['Catalog.Товары'], []),
      'utf-8'
    );
    fs.mkdirSync(path.join(harness.configRoot, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(harness.configRoot, 'Catalogs', 'Товары.xml'), '<MetaDataObject/>', 'utf-8');

    const level1 = subordinateUnitFullName('Подсистема.Продажи', 'Subsystem', 'Level1');
    const level2 = subordinateUnitFullName(level1, 'Subsystem', 'Level2');
    let calls = 0;
    const notifyWarningCalls: { message: string; guardBusy: boolean }[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      chooseConflictResolution: () => Promise.resolve('replace'),
      notifyWarning: (message: string) => { notifyWarningCalls.push({ message, guardBusy: harness.guard.isBusy }); },
      dumpToTemp: () => {
        calls += 1;
        if (calls === 1) {
          const dump = makeTempDump({
            'Subsystems/Продажи.xml': buildSubsystemXml('Продажи', ['Catalog.Товары'], ['Level1']),
            'Catalogs/Товары.xml': '<MetaDataObject/>',
          });
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
        }
        if (calls === 2) {
          // Раунд 1 успешен и находит Level1, чей собственный XML ссылается на Level2 —
          // иначе цикл остановился бы после первого же раунда и сбой довыгрузки Level2 не был бы достигнут.
          const dump = makeTempDump({
            [nestedSubsystemXmlRel(['Продажи', 'Level1'])]: buildSubsystemXml('Level1', [], ['Level2']),
          });
          return Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose });
        }
        // Раунд 2 (довыгрузка Level2) — сбой выгрузки.
        return Promise.resolve({ ok: false, reason: 'сеть недоступна' });
      },
    });

    const outcome = await runRepositoryLockFlow(subsystemNode(harness, 'Продажи'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done', 'сбой довыгрузки НЕ отменяет уже выполненный захват.');
    assert.strictEqual(calls, 3, 'основная выгрузка + успешный раунд Level1 + провалившийся раунд Level2.');
    assert.ok(
      harness.outputLines.some((line) => line.includes('довыгрузка') && line.includes('не удалась') && line.includes('сеть недоступна')),
      'должен быть залогирован факт сбоя довыгрузки.'
    );
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, level1), true, 'участник, найденный до сбоя, остаётся в составе захвата.');
    assert.strictEqual(fs.existsSync(path.join(harness.configRoot, nestedSubsystemXmlRel(['Продажи', 'Level1']))), true, 'участник, найденный до сбоя, должен быть слит в проект.');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, level2), false, 'участник, обнаруженный только в провалившемся раунде, не может быть довыгружен.');
    assert.strictEqual(notifyWarningCalls.length, 1, 'о недовыгруженном участнике должно быть выдано ровно одно предупреждение пользователю.');
    assert.ok(notifyWarningCalls[0].message.includes('1'), 'сообщение должно называть число недовыгруженных единиц.');
    assert.strictEqual(notifyWarningCalls[0].guardBusy, false, 'предупреждение о missing показывается ПОСЛЕ освобождения аренды guard.');
  });

  test('вложенная дочерняя подсистема: единица с каноничным D3-именем находится и захватывается отдельно от корневой', async () => {
    const harness = createSyntheticSubsystemHarness();
    fs.mkdirSync(path.join(harness.configRoot, 'Subsystems', 'Продажи', 'Subsystems', 'Розница'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.configRoot, 'Subsystems', 'Продажи.xml'),
      buildSubsystemXml('Продажи', ['Catalog.Товары'], ['Розница']),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(harness.configRoot, 'Subsystems', 'Продажи', 'Subsystems', 'Розница', 'Розница.xml'),
      buildSubsystemXml('Розница', ['Document.ЗаказПокупателя'], []),
      'utf-8'
    );
    fs.mkdirSync(path.join(harness.configRoot, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(harness.configRoot, 'Catalogs', 'Товары.xml'), '<MetaDataObject/>', 'utf-8');
    fs.mkdirSync(path.join(harness.configRoot, 'Documents', 'ЗаказПокупателя'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.configRoot, 'Documents', 'ЗаказПокупателя', 'ЗаказПокупателя.xml'),
      '<MetaDataObject/>',
      'utf-8'
    );

    const dump = makeTempDump({
      'Subsystems/Продажи.xml': buildSubsystemXml('Продажи', ['Catalog.Товары'], ['Розница']),
      'Subsystems/Продажи/Subsystems/Розница/Розница.xml': buildSubsystemXml('Розница', ['Document.ЗаказПокупателя'], []),
      'Catalogs/Товары.xml': '<MetaDataObject/>',
      'Documents/ЗаказПокупателя/ЗаказПокупателя.xml': '<MetaDataObject/>',
    });
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
    });

    const outcome = await runRepositoryLockFlow(subsystemNode(harness, 'Продажи'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.ok(
      !harness.outputLines.some((line) => line.includes('область файлов не определена') && line.includes('Розница')),
      'вложенная подсистема — обычная единица со своей областью (Р10/D3), резолв не должен падать.'
    );
    // D3: вложенная подсистема называется по цепочке предков, а не коротким именем.
    const nestedFullName = subordinateUnitFullName('Подсистема.Продажи', 'Subsystem', 'Розница');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, nestedFullName), true, 'состав захвата (state) включает дочернюю подсистему под каноничным D3-именем.');
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: область объекта не определена', () => {
  test('fullName узла не резолвится ни в проекте, ни в выгрузке — лог, объект пропущен, остальной поток не ломается', async () => {
    const harness = createHarness();
    // xmlPath указывает на РЕАЛЬНЫЙ существующий файл (чтобы резолвился корень конфигурации),
    // но label подставлен так, что итоговый fullName не соответствует никакому реальному объекту.
    const real = catalogNode(harness, 'Валюты');
    const node: RepositoryNodeRef = { nodeKind: 'Catalog', label: 'НесуществующийОбъект', xmlPath: real.xmlPath };
    const dump = makeTempDump({});
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
    });

    const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.ok(harness.outputLines.some((line) => line.includes('область файлов не определена') && line.includes('НесуществующийОбъект')));
  });
});

suite('RepositoryLockSync — runRepositoryLockFlow: корень рекурсивно — режим "partial" (изменённые/добавленные/удалённые владельцы)', () => {
  /**
   * Реальный `example/2.21/src/cf/ConfigDumpInfo.xml` даёт ~105 единиц (см.
   * `ConfigDumpInfoReader`/`extractDumpInfoUnit`) — этого достаточно, чтобы доля
   * ОДНОГО изменённого владельца оставалась далеко ниже порога
   * `ROOT_INCREMENTAL_MAX_SHARE` без «тихих» синтетических объектов-заполнителей:
   * знаменатель уже даёт настоящая конфигурация фикстуры.
   */
  function readProjectConfigDumpInfo(harness: Harness): string {
    return fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
  }

  test('изменён один владелец (доля ниже порога) — частичная выгрузка ровно по нему, ConfigDumpInfo.xml заменён', async () => {
    const harness = createHarness();
    const projectInfo = readProjectConfigDumpInfo(harness);
    const nextInfo = bumpConfigDumpInfoVersion(projectInfo, 'Catalog.Валюты.ObjectModule', '0000000000000000000000000000000000000a');
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });

    const modulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
    const originalModuleContent = fs.readFileSync(modulePath, 'utf-8');
    const repositoryModuleContent = `${originalModuleContent}\n// правка из хранилища`;
    const partialDump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': repositoryModuleContent });

    const requests: ConfigurationDumpRequest[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      // Локальный модуль отличается от версии хранилища и хеш-кэш пуст — законный
      // конфликт по правилам трёхстороннего слияния; "replace" принимает версию хранилища.
      chooseConflictResolution: () => Promise.resolve('replace'),
      dumpToTemp: (_target, request) => {
        requests.push(request);
        return Promise.resolve(request.mode === 'update-info'
          ? { ok: true, dir: infoDump.dir, dispose: infoDump.dispose }
          : { ok: true, dir: partialDump.dir, dispose: partialDump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.deepStrictEqual(requests.map((r) => r.mode), ['update-info', 'partial']);
    assert.deepStrictEqual(requests[1], { mode: 'partial', fullNames: ['Справочник.Валюты'] });
    assert.strictEqual(fs.readFileSync(modulePath, 'utf-8'), repositoryModuleContent);
    assert.strictEqual(fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8'), nextInfo, 'проектный ConfigDumpInfo.xml обязан замениться версией из выгрузки.');
    assert.strictEqual(harness.repositoryService.isRootLocked(harness.target), true);
  });

  test('добавленный владелец → ChildObjects Configuration.xml пополняется', async () => {
    const tempRoot = createTempDir('v8-lock-sync-root-added-');
    try {
      fs.cpSync(EXAMPLE_CF, tempRoot, { recursive: true });
      const guard = new ConfigurationOperationGuard();
      const outputLines: string[] = [];
      let reloadCalls = 0;
      const repositoryService = new RepositoryService(tempRoot, new ProjectSecretStorage(createFakeSecretStore(), tempRoot));
      const target = repositoryService.resolveTargetByConfigRoot(tempRoot);
      assert.ok(target, 'предпосылка: реальная фикстура example/2.21/src/cf должна резолвиться в target.');
      const services: RepositoryFileSyncServices = {
        configurationOperationGuard: guard,
        workspaceFolder: { uri: vscode.Uri.file(tempRoot), name: 'test', index: 0 },
        outputChannel: { appendLine: (line: string) => outputLines.push(line) } as unknown as vscode.OutputChannel,
        repositoryService,
        projectSecretStorage: {} as unknown as RepositoryFileSyncServices['projectSecretStorage'],
        supportService: undefined,
        suppressConfigurationReloadForFiles: () => undefined,
        markChangedConfigurationByFiles: () => undefined,
        treeProvider: { refresh: () => undefined, refreshCacheForFiles: () => true } as unknown as MetadataTreeProvider,
        refreshActionsView: () => undefined,
        reloadEntries: () => { reloadCalls += 1; return Promise.resolve(); },
      };

      // «Добавленный» владелец имитируется НАОБОРОТ: реальный минимальный справочник
      // "Регионы" (один XML-файл, БЕЗ Ext/форм/макетов; одна запись ConfigDumpInfo;
      // одна строка ChildObjects) удаляется из КОПИИ ПРОЕКТА — для diff-а он окажется
      // присутствующим только в "next" (реальном, немодифицированном) ConfigDumpInfo.xml,
      // т.е. добавленным в хранилище.
      const regionyXmlPath = path.join(tempRoot, 'Catalogs', 'Регионы.xml');
      assert.ok(fs.existsSync(regionyXmlPath), 'предпосылка: реальная фикстура содержит Catalogs/Регионы.xml.');
      fs.rmSync(regionyXmlPath);
      fs.writeFileSync(
        path.join(tempRoot, 'ConfigDumpInfo.xml'),
        removeConfigDumpInfoEntry(fs.readFileSync(path.join(tempRoot, 'ConfigDumpInfo.xml'), 'utf-8'), 'Catalog.Регионы'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(tempRoot, 'Configuration.xml'),
        removeChildObjectEntry(fs.readFileSync(path.join(tempRoot, 'Configuration.xml'), 'utf-8'), 'Catalog', 'Регионы'),
        'utf-8'
      );

      // "Следующий" ConfigDumpInfo.xml — реальный НЕМОДИФИЦИРОВАННЫЙ файл фикстуры:
      // "Регионы" там присутствует, поэтому diff распознаёт владельца как "добавленный".
      const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': fs.readFileSync(path.join(EXAMPLE_CF, 'ConfigDumpInfo.xml'), 'utf-8') });
      const partialDumpDir = createTempDir('v8-lock-sync-added-partial-');
      fs.mkdirSync(path.join(partialDumpDir, 'Catalogs'), { recursive: true });
      fs.copyFileSync(path.join(EXAMPLE_CF, 'Catalogs', 'Регионы.xml'), path.join(partialDumpDir, 'Catalogs', 'Регионы.xml'));

      const deps = baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: (_t, request) => Promise.resolve(request.mode === 'update-info'
          ? { ok: true, dir: infoDump.dir, dispose: infoDump.dispose }
          : { ok: true, dir: partialDumpDir, dispose: () => removeTempDir(partialDumpDir) }),
      });

      const outcome = await runRepositoryLockFlow(
        { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(tempRoot, 'Configuration.xml') },
        true,
        services,
        deps
      );

      assert.strictEqual(outcome, 'done');
      assert.strictEqual(fs.existsSync(regionyXmlPath), true, 'файл владельца, добавленного в хранилище, обязан быть восстановлен в проекте.');
      const configXmlText = fs.readFileSync(path.join(tempRoot, 'Configuration.xml'), 'utf-8');
      assert.ok(configXmlText.includes('<Catalog>Регионы</Catalog>'), 'новый владелец должен появиться в ChildObjects Configuration.xml.');
      assert.strictEqual(reloadCalls, 1, 'структурное изменение (новый ChildObjects) требует полного reloadEntries.');
    } finally {
      removeTempDir(tempRoot);
    }
  });

  test('частичная выгрузка изменённого владельца провалилась — outcome "done" (захват уже состоялся), лог сбоя', async () => {
    const harness = createHarness();
    const projectInfo = readProjectConfigDumpInfo(harness);
    const nextInfo = bumpConfigDumpInfoVersion(projectInfo, 'Catalog.Валюты.ObjectModule', '0000000000000000000000000000000000000b');
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });
    let partialCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_t, request) => {
        if (request.mode === 'update-info') {
          return Promise.resolve({ ok: true, dir: infoDump.dir, dispose: infoDump.dispose });
        }
        partialCalls += 1;
        return Promise.resolve({ ok: false, reason: 'сервер хранилища недоступен' });
      },
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done', 'сама операция захвата корня уже выполнена CLI-командой — сбой довыгрузки объектов её не отменяет.');
    assert.strictEqual(partialCalls, 1);
    assert.ok(harness.outputLines.some((line) => line.includes('сервер хранилища недоступен')));
  });

  test('сбой выгрузки update-info (ConfigDumpInfo.xml) — fallback на full, лог причины', async () => {
    const harness = createHarness();
    // Проектный ConfigDumpInfo.xml — уже реальный, непустой (createHarness) — правка не нужна.
    const fullDump = makeTempDump({});
    const modes: string[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_t, request) => {
        modes.push(request.mode);
        if (request.mode === 'update-info') {
          return Promise.resolve({ ok: false, reason: 'сеть недоступна' });
        }
        return Promise.resolve({ ok: true, dir: fullDump.dir, dispose: fullDump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.deepStrictEqual(modes, ['update-info', 'full']);
    assert.ok(harness.outputLines.some((line) => line.includes('сбой выгрузки ConfigDumpInfo.xml') && line.includes('сеть недоступна')));
  });

  test('новый ConfigDumpInfo.xml из базы не разбирается (пуст при непустом проектном) — fallback на full', async () => {
    const harness = createHarness();
    // Проектный ConfigDumpInfo.xml — уже реальный, непустой (createHarness) — правка не нужна.
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': 'битый-не-xml' });
    const fullDump = makeTempDump({});
    const modes: string[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_t, request) => {
        modes.push(request.mode);
        return Promise.resolve(request.mode === 'update-info'
          ? { ok: true, dir: infoDump.dir, dispose: infoDump.dispose }
          : { ok: true, dir: fullDump.dir, dispose: fullDump.dispose });
      },
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.deepStrictEqual(modes, ['update-info', 'full']);
    assert.ok(harness.outputLines.some((line) => line.includes('ConfigDumpInfo.xml из базы не разобран')));
  });

  test('доля изменённых владельцев выше порога — fallback на full; сбой полной выгрузки — outcome "done" (захват уже состоялся)', async () => {
    const harness = createHarness();
    const projectInfo = readProjectConfigDumpInfo(harness);
    // Правка ВСЕХ значений configVersion реальной конфигурации — гарантированно 100%
    // владельцев считаются изменившимися (заведомо выше ROOT_INCREMENTAL_MAX_SHARE),
    // без добавления "тихих" объектов: имена и структура файла остаются настоящими,
    // меняются только версии (реверс шестнадцатеричной строки).
    const nextInfo = bumpAllConfigDumpInfoVersions(projectInfo);
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });
    const modes: string[] = [];
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: (_t, request) => {
        modes.push(request.mode);
        if (request.mode === 'update-info') {
          return Promise.resolve({ ok: true, dir: infoDump.dir, dispose: infoDump.dispose });
        }
        // Fallback-выгрузка (full) тоже проваливается — сама операция захвата уже состоялась.
        return Promise.resolve({ ok: false, reason: 'диск переполнен' });
      },
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.deepStrictEqual(modes, ['update-info', 'full']);
    assert.ok(harness.outputLines.some((line) => line.includes('изменено владельцев больше порога')));
    assert.ok(harness.outputLines.some((line) => line.includes('диск переполнен')));
  });

  test('изменён владелец, choice="keep-local" — хеш-манифест корня получает хеш ХРАНИЛИЩА через overrides, а не оставленного локального содержимого', async () => {
    const harness = createHarness();
    const projectInfo = readProjectConfigDumpInfo(harness);
    const nextInfo = bumpConfigDumpInfoVersion(projectInfo, 'Catalog.Валюты.ObjectModule', '0000000000000000000000000000000000000c');
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });

    const modulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
    const originalModuleContent = fs.readFileSync(modulePath, 'utf-8');
    const localModuleContent = `${originalModuleContent}\n// локальная правка`;
    fs.writeFileSync(modulePath, localModuleContent, 'utf-8');
    const repositoryModuleContent = `${originalModuleContent}\n// версия хранилища`;
    const partialDump = makeTempDump({ 'Catalogs/Валюты/Ext/ObjectModule.bsl': repositoryModuleContent });
    // Хеш версии хранилища снимается ДО запуска потока: applyMergeWithPostMutation
    // вызывает dump.dispose() в finally, temp-каталог выгрузки к концу теста уже удалён.
    const repositoryHash = computeFileHash(path.join(partialDump.dir, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl'));

    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      chooseConflictResolution: () => Promise.resolve('keep-local'),
      dumpToTemp: (_target, request) => Promise.resolve(request.mode === 'update-info'
        ? { ok: true, dir: infoDump.dir, dispose: infoDump.dispose }
        : { ok: true, dir: partialDump.dir, dispose: partialDump.dispose }),
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(fs.readFileSync(modulePath, 'utf-8'), localModuleContent, 'keep-local — локальный файл не трогается.');
    const manifestHashes = harness.repositoryService.snapshots.readRootManifestHashes(harness.target);
    assert.ok(manifestHashes);
    assert.strictEqual(
      manifestHashes['Catalogs/Валюты/Ext/ObjectModule.bsl'],
      repositoryHash,
      'Эталон отмены обязан отражать версию ХРАНИЛИЩА для keep-local файла, а не оставленную локальную (иначе изменения будут потеряны при следующем сравнении с базой).'
    );
  });

  /**
   * Reviewer #4 (issue #1, раздел 10): keep-local на "conflict-delete" — локальный файл,
   * которого НЕТ в версии хранилища (repositoryHash===null). Такой файл не должен
   * попадать в манифест корня вовсе: если его хеш просто зафиксировать как "эталон",
   * следующая отмена захвата (unlock) навсегда "простит" файл, которого хранилище
   * никогда не содержало, и не предложит его удалить при откате.
   */
  test('Р4: keep-local на conflict-delete — локальный файл без версии хранилища исключается из манифеста корня', async () => {
    const harness = createHarness();
    const projectInfo = readProjectConfigDumpInfo(harness);
    const nextInfo = bumpConfigDumpInfoVersion(projectInfo, 'Catalog.Валюты.ObjectModule', '0000000000000000000000000000000000000d');
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });

    // Выгрузка содержит ВЕСЬ реальный каталог владельца НЕМОДИФИЦИРОВАННЫМ (главный XML
    // + весь Ext/) — единственный конфликт в сценарии обязан быть только из-за
    // "осиротевшего" локального файла ниже, а не из-за отсутствия других частей владельца
    // в выгрузке (без этого «неполная выгрузка» защитила бы вообще все файлы владельца).
    const partialDumpDir = createTempDir('v8-lock-sync-orphan-partial-');
    fs.mkdirSync(path.join(partialDumpDir, 'Catalogs'), { recursive: true });
    fs.copyFileSync(path.join(EXAMPLE_CF, 'Catalogs', 'Валюты.xml'), path.join(partialDumpDir, 'Catalogs', 'Валюты.xml'));
    fs.cpSync(path.join(EXAMPLE_CF, 'Catalogs', 'Валюты'), path.join(partialDumpDir, 'Catalogs', 'Валюты'), { recursive: true });

    // Локальный файл, которого НИКОГДА не было и нет в версии хранилища (нет хеш-кэша,
    // поэтому localHash !== baseHash===null) — законный "conflict-delete".
    const orphanPath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ЧерновыеЗаметки.txt');
    fs.writeFileSync(orphanPath, 'локальный черновик, которого никогда не было в хранилище', 'utf-8');

    let conflictCount = -1;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      chooseConflictResolution: (summary) => {
        conflictCount = summary.conflictCount;
        return Promise.resolve('keep-local');
      },
      dumpToTemp: (_target, request) => Promise.resolve(request.mode === 'update-info'
        ? { ok: true, dir: infoDump.dir, dispose: infoDump.dispose }
        : { ok: true, dir: partialDumpDir, dispose: () => removeTempDir(partialDumpDir) }),
    });

    const outcome = await runRepositoryLockFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      true,
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(conflictCount, 1, 'предпосылка: единственный конфликт в сценарии — осиротевший локальный файл (остальной владелец совпадает с хранилищем).');
    assert.strictEqual(fs.existsSync(orphanPath), true, 'keep-local не должен удалять локальный файл.');

    const diff = harness.repositoryService.snapshots.diffRootManifest(harness.target);
    assert.ok(diff.hasManifest);
    assert.ok(
      diff.owners.includes('Справочник.Валюты'),
      `владелец локального файла без версии хранилища обязан считаться расхождением сразу после захвата, иначе он «прощён» навсегда (получено owners=${JSON.stringify(diff.owners)}).`
    );
  });
});

suite('RepositoryLockSync — runRepositoryUpdateFlow: корень рекурсивно, ранее захваченный (issue #1)', () => {
  test('получение (update) без изменений на уже рекурсивно захваченном корне — хеш-манифест всё равно пересоздаётся (shouldCaptureRootManifest по isRootRecursiveLocked)', async () => {
    const harness = createHarness();
    // Реальный проектный ConfigDumpInfo.xml (из createHarness) идентичен тому,
    // что "вернёт" update-info-выгрузка — сравнивать не с чем, изменений нет.
    const configDumpInfoContent = fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
    const dump = makeTempDump({ 'ConfigDumpInfo.xml': configDumpInfoContent });
    // Корень уже захвачен рекурсивно РАНЕЕ (в этом сценарии проверяется именно
    // update, а не сам захват) — operation==='update', поэтому shouldCaptureRootManifest
    // обязан сработать через ВТОРОЙ операнд (isRootRecursiveLocked), не через первый.
    harness.repositoryService.lockState.applyLock(harness.target, {
      anchor: getRootLockName(harness.target),
      members: [getRootLockName(harness.target)],
      recursiveRoot: true,
    });

    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
    });

    const outcome = await runRepositoryUpdateFlow(
      { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') },
      { recursive: true, force: false },
      harness.services,
      deps
    );

    assert.strictEqual(outcome, 'done');
    assert.ok(harness.repositoryService.snapshots.readRootManifestHashes(harness.target), 'Манифест обязан быть создан даже для update — операция всё ещё держит корень захваченным рекурсивно.');
  });
});

/**
 * Issue #6: отказ захвата. Вывод /Out — реальный lock-refused.out.txt (платформа 8.5.1): отказы
 * по Банкам, макету ЗагрузкаИзФайла и корню «ТорговыйУчет» (Petrov). Отмечаются только
 * объекты, которые пытались захватить.
 */
suite('RepositoryLockSync — отказ захвата помечает чужие захваты (issue #6)', () => {
  const refusedOutput = (): string => decodeLogFile(fs.readFileSync(lockFixturePath('8.5.1', 'lock-refused.out.txt')));
  const NOW = new Date(2026, 8, 27, 14, 30, 0);

  function objectsFiles(harness: Harness): string[] {
    const dir = getRepositoryObjectsDir(harness.workspaceRoot);
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  test('нерекурсивный захват Банков: Банки — чужой (Petrov, время отказа), прочие из вывода не отмечены; UI обновлён; итог failed', async () => {
    const harness = createHarness();
    let notifyErrorCalls = 0;
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'failed', message: 'Ошибка захвата объектов в хранилище', output: refusedOutput() }),
      notifyError: () => { notifyErrorCalls += 1; },
      now: () => NOW,
    });

    const outcome = await runRepositoryLockFlow(catalogNode(harness, 'Банки'), false, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(notifyErrorCalls, 1);
    assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Банки'),
      { state: 'foreign', user: 'Petrov', lockedAt: undefined, observedAt: toLocalTimestamp(NOW) });
    assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Контрагенты.Макет.ЗагрузкаИзФайла'), { state: 'free' });
    assert.deepStrictEqual(harness.repositoryService.getRootLockInfo(harness.target), { state: 'free' });
    assert.ok(harness.treeRefreshCalls >= 1 && harness.actionsViewCalls >= 1);
    assert.ok(harness.outputLines.some((line) => line.includes('[repository][locks]') && line.includes('Справочник.Банки')));
    assert.deepStrictEqual(objectsFiles(harness), []);
  });

  test('рекурсивный захват Контрагентов: отмечен подчинённый макет, Банки и корень — нет', async () => {
    const harness = createHarness();
    const node: RepositoryNodeRef = { nodeKind: 'Catalog', label: 'Контрагенты', xmlPath: path.join(harness.configRoot, 'Catalogs', 'Контрагенты.xml') };
    const deps = baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'failed', message: 'Ошибка захвата', output: refusedOutput() }),
      now: () => NOW,
    });

    await runRepositoryLockFlow(node, true, harness.services, deps);

    assert.strictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Контрагенты.Макет.ЗагрузкаИзФайла').state, 'foreign');
    assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Банки'), { state: 'free' });
    assert.deepStrictEqual(harness.repositoryService.getRootLockInfo(harness.target), { state: 'free' });
  });

  const noMarks: [string, (harness: Harness, deps: RepositoryFileSyncDeps) => Promise<unknown>, RepositoryFileSyncDeps['runRepositoryCli']][] = [
    ['получение с тем же выводом', (harness, deps) => runRepositoryUpdateFlow(catalogNode(harness, 'Банки'), { recursive: false, force: false }, harness.services, deps),
      () => Promise.resolve({ status: 'failed', message: 'Ошибка', output: refusedOutput() })],
    ['прерванный захват', (harness, deps) => runRepositoryLockFlow(catalogNode(harness, 'Банки'), false, harness.services, deps),
      () => Promise.resolve({ status: 'interrupted', message: 'отменено' })],
    ['отказ без вывода', (harness, deps) => runRepositoryLockFlow(catalogNode(harness, 'Банки'), false, harness.services, deps),
      () => Promise.resolve({ status: 'failed', message: 'сбой сети' })],
    ['вывод без строк отказа', (harness, deps) => runRepositoryLockFlow(catalogNode(harness, 'Банки'), false, harness.services, deps),
      () => Promise.resolve({ status: 'failed', message: 'сбой', output: 'Ошибка захвата объектов в хранилище' })],
  ];
  for (const [title, act, cli] of noMarks) {
    test(`${title} — отметок нет, UI не обновляется`, async () => {
      const harness = createHarness();
      await act(harness, baseDeps({ runRepositoryCli: cli, now: () => NOW }));
      assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Банки'), { state: 'free' });
      assert.strictEqual(harness.treeRefreshCalls, 0);
    });
  }
});

/**
 * Issue #87: частичный отказ захвата. Код 1, но в /Out есть строки успеха по попытанным
 * единицам — сервер их захватил. Вывод — реальный /Out платформы 8.5.1 (фикстуры
 * 2.21-partial-locks, 2.21-partial-root); выгрузка — createPartialDumpFixture над копией
 * example/2.21/src/cf (Конфигуратор с базой в тестах недоступен).
 */
suite('RepositoryLockSync — частичный отказ захвата (issue #87)', () => {
  const NOW = new Date(2026, 8, 27, 14, 30, 0);
  const OBSERVED_AT = toLocalTimestamp(NOW);
  const PRICHINY = 'Справочник.ПричиныВозврата';
  const PRICHINY_FORM = 'Справочник.ПричиныВозврата.Форма.ФормаЭлемента';
  const ROLI = 'Справочник.РолиКонтактныхЛиц';
  const ROLI_FORM = 'Справочник.РолиКонтактныхЛиц.Форма.ФормаЭлемента';
  const PRICHINY_FORM_MODULE = path.join('Catalogs', 'ПричиныВозврата', 'Forms', 'ФормаЭлемента', 'Ext', 'Form', 'Module.bsl');

  const partialOutput = (log: string): string => decodeLogFile(fs.readFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', log)));
  const refusedCli = (output: string): RepositoryFileSyncDeps['runRepositoryCli'] =>
    () => Promise.resolve({ status: 'failed', message: 'Ошибка захвата объектов в хранилище', output });

  interface Notifications { info: string[]; warning: string[]; error: string[] }
  function notifications(): Notifications & Pick<RepositoryFileSyncDeps, 'notifyInfo' | 'notifyWarning' | 'notifyError'> {
    const info: string[] = [];
    const warning: string[] = [];
    const error: string[] = [];
    return {
      info, warning, error,
      notifyInfo: (message: string) => { info.push(message); },
      notifyWarning: (message: string) => { warning.push(message); },
      notifyError: (message: string) => { error.push(message); },
    };
  }

  /** Источник выгрузки — копия эталона; `edit` меняет версию хранилища относительно проекта. */
  function createSource(edit: (sourceRoot: string) => void = () => undefined): { root: string; dispose: () => void } {
    const root = createTempDir('v8-partial-lock-source-');
    fs.cpSync(EXAMPLE_CF, root, { recursive: true });
    edit(root);
    return { root, dispose: () => removeTempDir(root) };
  }

  function recursiveCatalog(harness: Harness, name: string): RepositoryNodeRef {
    return catalogNode(harness, name);
  }

  function snapshotExists(harness: Harness, fullName: string): boolean {
    return harness.repositoryService.snapshots.readSnapshotInfo(harness.target, fullName) !== undefined;
  }

  function withFixture(harness: Harness, fixture: PartialDumpFixture): RepositoryFileSyncDeps['dumpToTemp'] {
    fixture.probeBusy = () => harness.guard.isBusy;
    return (target, request, services) => fixture.dumpToTemp(target, request, services);
  }

  test('lock-refused при нерекурсивном захвате Валют: полный успех — info, без предупреждений и чужих отметок', async () => {
    const harness = createHarness();
    const fixture = createPartialDumpFixture(EXAMPLE_CF, 'ТорговыйУчет');
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(decodeLogFile(fs.readFileSync(lockFixturePath('8.5.1', 'lock-refused.out.txt')))),
        dumpToTemp: withFixture(harness, fixture),
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(catalogNode(harness, 'Валюты'), false, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Валюты'), true);
      assert.deepStrictEqual(fixture.calls.map((call) => [call.names, call.busy]), [[['Справочник.Валюты'], true]]);
      assert.ok(snapshotExists(harness, 'Справочник.Валюты'));
      assert.deepStrictEqual(notes.info, ['Объекты «Валюты» захвачены.']);
      assert.deepStrictEqual([notes.warning, notes.error], [[], []]);
      assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, 'Справочник.Банки'), { state: 'free' });
      assert.ok(!harness.outputLines.some((line) => line.includes('частичный захват')));
      assert.strictEqual(harness.guard.isBusy, false);
    } finally {
      fixture.disposeAll();
    }
  });

  test('рекурсивно ПричиныВозврата, отказ по форме: якорь захвачен, форма — чужая, файлы формы не тронуты, одно предупреждение', async () => {
    const harness = createHarness();
    const source = createSource((root) => fs.appendFileSync(path.join(root, PRICHINY_FORM_MODULE), '\n// версия хранилища Petrov\n'));
    const fixture = createPartialDumpFixture(source.root, 'ТорговыйУчет');
    const projectFormModule = path.join(harness.configRoot, PRICHINY_FORM_MODULE);
    const formBefore = fs.readFileSync(projectFormModule, 'utf-8');
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
        dumpToTemp: withFixture(harness, fixture),
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), true);
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY_FORM), false);
      assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM),
        { state: 'foreign', user: 'Petrov', lockedAt: undefined, observedAt: OBSERVED_AT });
      assert.strictEqual(harness.repositoryService.lockState.getLockGroup(harness.target, PRICHINY), undefined);
      assert.ok(fixture.calls.length > 0 && fixture.calls.every((call) => call.busy), 'выгрузка — в той же аренде');
      assert.strictEqual(fs.readFileSync(projectFormModule, 'utf-8'), formBefore, 'версия чужого захвата не сливается в проект');
      assert.ok(snapshotExists(harness, PRICHINY));
      assert.ok(!snapshotExists(harness, PRICHINY_FORM));
      assert.strictEqual(notes.warning.length, 1);
      assert.ok(notes.warning[0].includes(`${PRICHINY_FORM} (Petrov)`), notes.warning[0]);
      assert.deepStrictEqual([notes.info, notes.error], [[], []]);
      assert.ok(harness.outputLines.some((line) => line.startsWith('[repository][locks] частичный захват') && line.includes(PRICHINY_FORM)));
    } finally {
      fixture.disposeAll();
      source.dispose();
    }
  });

  test('рекурсивно РолиКонтактныхЛиц, отказ по якорю: форма захвачена, якорь — чужой и не записан', async () => {
    const harness = createHarness();
    const fixture = createPartialDumpFixture(EXAMPLE_CF, 'ТорговыйУчет');
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(partialOutput('lock-recursive-anchor-refused.out.txt')),
        dumpToTemp: withFixture(harness, fixture),
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'РолиКонтактныхЛиц'), true, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, ROLI_FORM), true);
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, ROLI), false);
      assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, ROLI),
        { state: 'foreign', user: 'Petrov', lockedAt: undefined, observedAt: OBSERVED_AT });
      assert.strictEqual(harness.repositoryService.lockState.getLockGroup(harness.target, ROLI), undefined);
      assert.ok(snapshotExists(harness, ROLI_FORM));
      assert.ok(!snapshotExists(harness, ROLI));
      assert.strictEqual(notes.warning.length, 1);
      assert.ok(notes.warning[0].includes(`${ROLI} (Petrov)`));
      assert.deepStrictEqual(notes.error, []);
    } finally {
      fixture.disposeAll();
    }
  });

  test('повторный захват уже своего якоря при чужой форме: строк успеха нет — отказ, якорь остаётся захваченным, форма чужая', async () => {
    const harness = createHarness();
    harness.repositoryService.lockState.applyLock(harness.target, { anchor: PRICHINY, members: [PRICHINY], mode: 'recursive' });
    const notes = notifications();
    const deps = baseDeps({
      runRepositoryCli: refusedCli(partialOutput('lock-recursive-own-and-refused.out.txt')),
      now: () => NOW,
      ...notes,
    });

    const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), true);
    assert.strictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM).state, 'foreign');
    assert.strictEqual(notes.error.length, 1);
    assert.deepStrictEqual([notes.info, notes.warning], [[], []]);
  });

  function configurationNode(harness: Harness): RepositoryNodeRef {
    return { nodeKind: 'configuration', label: 'Конфигурация', xmlPath: path.join(harness.configRoot, 'Configuration.xml') };
  }

  const rootOutput = (): string => decodeLogFile(fs.readFileSync(scenarioFixturePath(PARTIAL_ROOT_ROOT, '8.5.1', 'lock-root-recursive-refused.out.txt')));

  test('корень рекурсивно, отказ по Банкам: корень захвачен рекурсивно, Банки — чужие и вне слияния, манифест снят', async () => {
    const harness = createHarness();
    const banksXml = path.join(harness.configRoot, 'Catalogs', 'Банки.xml');
    const banksBefore = fs.readFileSync(banksXml, 'utf-8');
    const source = createSource((root) => {
      fs.appendFileSync(path.join(root, 'Catalogs', 'Банки.xml'), '<!-- версия хранилища Petrov -->\n');
      fs.appendFileSync(path.join(root, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl'), '\n// версия хранилища\n');
    });
    const fixture = createPartialDumpFixture(source.root, 'ТорговыйУчет');
    const projectInfo = fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
    const nextInfo = bumpConfigDumpInfoVersion(
      bumpConfigDumpInfoVersion(projectInfo, 'Catalog.Валюты.ObjectModule', '0000000000000000000000000000000000000a'),
      'Catalog.Банки', '0000000000000000000000000000000000000b'
    );
    const infoDump = makeTempDump({ 'ConfigDumpInfo.xml': nextInfo });
    const notes = notifications();
    try {
      const fixtureDump = withFixture(harness, fixture);
      const deps = baseDeps({
        runRepositoryCli: refusedCli(rootOutput()),
        // Валюты: локальная и версия хранилища различаются при пустом хеш-кэше — законный конфликт.
        chooseConflictResolution: () => Promise.resolve('replace'),
        dumpToTemp: (target, request, services) => (request.mode === 'update-info'
          ? Promise.resolve({ ok: true, dir: infoDump.dir, dispose: infoDump.dispose })
          : fixtureDump(target, request, services)),
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(configurationNode(harness), true, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      const { repositoryService, target } = harness;
      assert.strictEqual(repositoryService.lockState.isRootRecursiveLocked(target), true);
      assert.strictEqual(repositoryService.isRootLocked(target), true, 'строка успеха корня в выводе есть');
      assert.strictEqual(repositoryService.isLocked(target, 'Справочник.Банки'), false);
      assert.strictEqual(repositoryService.getLockInfo(target, 'Справочник.Банки').state, 'foreign');
      assert.strictEqual(repositoryService.isLocked(target, 'Справочник.Валюты'), true);
      assert.ok(repositoryService.snapshots.readRootManifestHashes(target));
      assert.strictEqual(fs.readFileSync(banksXml, 'utf-8'), banksBefore);
      assert.ok(fs.readFileSync(path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl'), 'utf-8').includes('версия хранилища'));
      // Базовая линия проекта не сдвигается на версии отказанных единиц: иначе следующий
      // инкремент корня не увидел бы Банки изменёнными, а их файлы так и не были бы слиты.
      const projectInfoAfter = fs.readFileSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'), 'utf-8');
      assert.strictEqual(projectInfoAfter, projectInfo);
      const nextDiff = diffConfigDumpInfo(parseConfigDumpInfo(projectInfoAfter), parseConfigDumpInfo(nextInfo), extractDumpInfoUnit);
      assert.ok(nextDiff.changedOwners.map((owner) => dumpInfoOwnerToRepositoryFullName(owner, target)).includes('Справочник.Банки'));
      assert.strictEqual(notes.warning.length, 1);
      assert.ok(notes.warning[0].includes('Справочник.Банки (Petrov)'));
      assert.deepStrictEqual(notes.error, []);
    } finally {
      fixture.disposeAll();
      source.dispose();
      infoDump.dispose();
    }
  });

  test('корень рекурсивно без проектного ConfigDumpInfo.xml: полная выгрузка сливается областью all без фильтра', async () => {
    const harness = createHarness();
    fs.rmSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml'));
    const full = createSource();
    const requests: string[] = [];
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(rootOutput()),
        dumpToTemp: (_target, request) => {
          requests.push(request.mode);
          return Promise.resolve({ ok: true, dir: full.root, dispose: full.dispose });
        },
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(configurationNode(harness), true, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.deepStrictEqual(requests, ['full']);
      assert.ok(fs.existsSync(path.join(harness.configRoot, 'ConfigDumpInfo.xml')), 'полная выгрузка слита целиком');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, 'Справочник.Банки'), false);
      assert.strictEqual(notes.warning.length, 1);
    } finally {
      full.dispose();
    }
  });

  test('синхронизация файлов выключена: состояние и отметки записаны, выгрузки нет, предупреждение, done', async () => {
    const harness = createHarness();
    const notes = notifications();
    const deps = baseDeps({
      runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
      isFileSyncEnabled: () => false,
      now: () => NOW,
      ...notes,
    });

    const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), true);
    assert.strictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM).state, 'foreign');
    assert.strictEqual(notes.warning.length, 1);
    assert.deepStrictEqual([notes.info, notes.error], [[], []]);
  });

  test('выгрузка не удалась: состояние записано, предупреждения о синхронизации и о частичном захвате, done', async () => {
    const harness = createHarness();
    const notes = notifications();
    const deps = baseDeps({
      runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
      dumpToTemp: () => Promise.resolve({ ok: false, reason: 'база недоступна' }),
      now: () => NOW,
      ...notes,
    });

    const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

    assert.strictEqual(outcome, 'done');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), true);
    assert.strictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM).state, 'foreign');
    assert.strictEqual(notes.warning.length, 2);
    assert.ok(notes.warning.some((message) => message.startsWith('Не удалось синхронизировать файлы') && message.includes('база недоступна')));
    assert.ok(notes.warning.some((message) => message.includes(`${PRICHINY_FORM} (Petrov)`)));
    assert.deepStrictEqual(notes.error, []);
  });

  test('получение с выводом частичного захвата: failed, состояние захвата не меняется', async () => {
    const harness = createHarness();
    const notes = notifications();
    const deps = baseDeps({
      runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
      now: () => NOW,
      ...notes,
    });

    const outcome = await runRepositoryUpdateFlow(recursiveCatalog(harness, 'ПричиныВозврата'), { recursive: true, force: false }, harness.services, deps);

    assert.strictEqual(outcome, 'failed');
    assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), false);
    assert.deepStrictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM), { state: 'free' });
    assert.strictEqual(notes.error.length, 1);
  });

  /** Форма есть только в выгрузке: проект не знает её — она приходит extraMembers раундов. */
  function removeFormFromProject(harness: Harness): void {
    const catalogXml = path.join(harness.configRoot, 'Catalogs', 'ПричиныВозврата.xml');
    fs.writeFileSync(catalogXml, removeChildObjectEntry(fs.readFileSync(catalogXml, 'utf-8'), 'Form', 'ФормаЭлемента'), 'utf-8');
    const formsDir = path.join(harness.configRoot, 'Catalogs', 'ПричиныВозврата', 'Forms');
    fs.rmSync(path.join(formsDir, 'ФормаЭлемента.xml'));
    fs.rmSync(path.join(formsDir, 'ФормаЭлемента'), { recursive: true, force: true });
  }

  test('отказанная форма среди extraMembers раундов не записывается и не восстанавливается в проекте', async () => {
    const harness = createHarness();
    removeFormFromProject(harness);
    const fixture = createPartialDumpFixture(EXAMPLE_CF, 'ТорговыйУчет');
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
        dumpToTemp: withFixture(harness, fixture),
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.ok(fixture.calls.some((call) => call.names.includes(PRICHINY_FORM)), 'форма пришла раундом выгрузки');
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY), true);
      assert.strictEqual(harness.repositoryService.isLocked(harness.target, PRICHINY_FORM), false);
      assert.strictEqual(harness.repositoryService.lockState.getLockGroup(harness.target, PRICHINY), undefined);
      assert.strictEqual(harness.repositoryService.getLockInfo(harness.target, PRICHINY_FORM).state, 'foreign');
      assert.strictEqual(fs.existsSync(path.join(harness.configRoot, 'Catalogs', 'ПричиныВозврата', 'Forms', 'ФормаЭлемента.xml')), false);
      assert.strictEqual(notes.warning.length, 1);
    } finally {
      fixture.disposeAll();
    }
  });

  test('сбой записи состояния после выгрузки в частичном пути: каталоги выгрузки удалены, failed, guard свободен', async () => {
    const harness = createHarness();
    removeFormFromProject(harness);
    const fixture = createPartialDumpFixture(EXAMPLE_CF, 'ТорговыйУчет');
    const dumpDirs: string[] = [];
    const stateFile = path.join(harness.workspaceRoot, '.onecdev', 'repository', 'state.json');
    const notes = notifications();
    try {
      const deps = baseDeps({
        runRepositoryCli: refusedCli(partialOutput('lock-recursive-subordinate-refused.out.txt')),
        dumpToTemp: async (target, request, services) => {
          const result = await fixture.dumpToTemp(target, request, services);
          if (result.ok) {
            dumpDirs.push(result.dir);
          }
          // Каталог на месте state.json: следующая запись состояния (extraMembers) падает с EISDIR.
          fs.rmSync(stateFile, { recursive: true, force: true });
          fs.mkdirSync(stateFile, { recursive: true });
          return result;
        },
        now: () => NOW,
        ...notes,
      });

      const outcome = await runRepositoryLockFlow(recursiveCatalog(harness, 'ПричиныВозврата'), true, harness.services, deps);

      assert.strictEqual(outcome, 'failed');
      assert.strictEqual(harness.guard.isBusy, false);
      assert.ok(dumpDirs.length > 0);
      assert.ok(dumpDirs.every((dir) => !fs.existsSync(dir)), 'выгрузка освобождена при сбое записи состояния');
      assert.strictEqual(notes.error.length, 1);
    } finally {
      fixture.disposeAll();
    }
  });
});

suite('#281 — пакетное продолжение собственных захватов', function () {
  // Сценарии копируют реальную фикстуру и гоняют полный обход файлов проекта; на Windows
  // под нагрузкой параллельных шардов сценарий полного обновления не укладывается в дефолтные 2 с Mocha.
  this.timeout(15_000);
  const owner = 'Справочник.Контрагенты';
  const form = `${owner}.Форма.ФормаСписка`;
  const currency = 'Справочник.Валюты';

  test('кнопка ручной сверки выгружает пакет и сохраняет локальную правку и копию базы', async () => {
    const h = createHarness();
    const base = path.join(h.workspaceRoot, 'base');
    fs.cpSync(EXAMPLE_CF, base, { recursive: true });
    const fixture = createPartialDumpFixture(base, h.target.displayName);
    try {
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      const relative = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
      const local = path.join(h.configRoot, relative);
      saveHashCache(h.workspaceRoot, buildHashSnapshot(buildScopeKey('cf', h.configRoot), h.configRoot));
      fs.appendFileSync(local, '\n// Проект');
      fs.appendFileSync(path.join(base, relative), '\n// База');
      const warnings: string[] = [];
      let resumed: ReturnType<typeof resumeRepositoryLocksWithSummary> | undefined;
      let summary: Awaited<ReturnType<typeof resumeRepositoryLocksWithSummary>> | undefined;
      const deps = baseDeps({
        dumpToTemp: fixture.dumpToTemp.bind(fixture),
        notifyWarning: (message) => { warnings.push(message); },
      });
      await refreshRepositoryLockStatuses(
        { nodeKind: 'configuration', xmlPath: path.join(h.configRoot, 'Configuration.xml') },
        h.services, { info: () => undefined, warning: () => undefined, error: (message) => assert.fail(message) },
        {
          offer: (message, action) => {
            assert.match(message, /вне проекта — 3/);
            action.run();
          },
          resume: (target, members) => {
            resumed = resumeRepositoryLocksWithSummary(target, h.services, deps, members).then((value) => {
              summary = value;
              return value;
            });
          },
        }
      );
      assert.ok(resumed);
      await resumed;
      assert.ok(summary);
      assert.deepStrictEqual([...summary.adopted].sort(), [owner, form, currency].sort());
      assert.deepStrictEqual(summary.failed, []);
      assert.strictEqual(summary.keptLocal, 1);
      assert.match(summary.warnings.join(' '), /синхронизировано захватов — 3/);
      assert.deepStrictEqual(summary.messages, []);
      assert.deepStrictEqual(fixture.calls.map(({ names }) => [...names].sort()), [[owner, form, currency].sort()]);
      assert.deepStrictEqual([...h.repositoryService.lockState.getImportedLocks(h.target)].sort(), [owner, form, currency].sort());
      assert.match(fs.readFileSync(local, 'utf8'), /Проект$/);
      const log = h.outputLines.find((line) => line.includes('Копии версий из базы:'));
      assert.ok(log);
      const copyPath = log.slice(log.indexOf(': ') + 2, -1);
      assert.match(fs.readFileSync(copyPath, 'utf8'), /База$/);
      assert.match(warnings.join(' '), /синхронизировано захватов — 3.*Локальные правки сохранены/);
    } finally {
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });

  test('пакет пишет хеши одним обновлением перед перечитыванием дерева', async () => {
    const h = createHarness();
    const base = path.join(h.workspaceRoot, 'base');
    fs.cpSync(EXAMPLE_CF, base, { recursive: true });
    const fixture = createPartialDumpFixture(base, h.target.displayName);
    try {
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      const configXml = path.join(h.configRoot, 'Configuration.xml');
      const restored = 'Catalogs/Контрагенты.xml';
      const deleted = 'Catalogs/Валюты/Ext/ManagerModule.bsl';
      fs.unlinkSync(path.join(h.configRoot, restored));
      fs.writeFileSync(configXml, removeChildObjectEntry(fs.readFileSync(configXml, 'utf8'), 'Catalog', 'Контрагенты'));
      fs.unlinkSync(path.join(base, deleted));
      const key = buildScopeKey('cf', h.configRoot);
      const before = buildHashSnapshot(key, h.configRoot);
      saveHashCache(h.workspaceRoot, before);
      let fileNotifications = 0;
      let reloads = 0;
      await resumeRepositoryLocks(h.target, {
        ...h.services,
        reloadEntries: () => {
          reloads += 1;
          const hashes = loadHashCache(h.workspaceRoot, key).files;
          assert.strictEqual(hashes[restored], computeFileHash(path.join(base, restored)));
          assert.strictEqual(hashes[deleted], undefined);
          assert.strictEqual(hashes['Configuration.xml'], computeFileHash(configXml));
        },
      }, baseDeps({
        dumpToTemp: fixture.dumpToTemp.bind(fixture),
        onChangedFiles: (files) => {
          if (files.length > 0) {
            fileNotifications += 1;
            assert.deepStrictEqual(loadHashCache(h.workspaceRoot, key).files, before.files);
          }
        },
      }));
      assert.ok(fileNotifications > 1);
      assert.strictEqual(reloads, 1);
      assert.match(fs.readFileSync(configXml, 'utf8'), /<Catalog>Контрагенты<\/Catalog>/);
      assert.strictEqual(fs.existsSync(path.join(h.configRoot, deleted)), false);
      assert.strictEqual(h.repositoryService.lockState.getImportedLocks(h.target).length, 3);
    } finally {
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });

  for (const blockedFile of ['хеш-кэш', 'состояние захватов']) {
    test(`сбой записи (${blockedFile}) оставляет редактирование закрытым`, async () => {
      const h = createHarness();
      const base = path.join(h.workspaceRoot, 'base');
      fs.cpSync(EXAMPLE_CF, base, { recursive: true });
      const fixture = createPartialDumpFixture(base, h.target.displayName);
      const repository = h.repositoryService;
      const key = buildScopeKey('cf', h.configRoot);
      const file = 'Catalogs/Валюты.xml';
      let blocked = false;
      const subscription = repository.lockStatus.onDidSync(() => {
        if (blockedFile === 'состояние захватов' && !blocked
          && loadHashCache(h.workspaceRoot, key).files[file] === computeFileHash(path.join(base, file))) {
          const stateFile = path.join(h.workspaceRoot, '.onecdev', 'repository', 'state.json');
          fs.unlinkSync(stateFile);
          fs.mkdirSync(stateFile);
          blocked = true;
        }
      });
      try {
        fs.appendFileSync(path.join(base, file), '\n<!-- Из базы -->');
        saveHashCache(h.workspaceRoot, buildHashSnapshot(key, h.configRoot));
        await repository.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
        const messages: string[] = [];
        await resumeRepositoryLocks(h.target, h.services, baseDeps({
          dumpToTemp: fixture.dumpToTemp.bind(fixture),
          onChangedFiles: (files) => {
            if (blockedFile === 'хеш-кэш' && files.includes(path.join(h.configRoot, file))) {
              const cacheFile = `${resolveHashCacheFileStem(h.workspaceRoot, key)}.json`;
              fs.unlinkSync(cacheFile);
              fs.mkdirSync(cacheFile);
              blocked = true;
            }
          },
          notifyError: (message) => { messages.push(message); },
          notifyWarning: (message) => { messages.push(message); },
        }));
        assert.strictEqual(blocked, true);
        assert.strictEqual(messages.length, 1);
        assert.strictEqual(repository.isLocked(h.target, currency), false);
        assert.deepStrictEqual(repository.lockState.getImportedLocks(h.target), []);
      } finally {
        subscription.dispose();
        fixture.disposeAll();
        removeTempDir(h.workspaceRoot);
      }
    });
  }

  test('освобождённые во время слияния захваты остаются закрытыми и не меняют файлы', async () => {
    const h = createHarness();
    const base = path.join(h.workspaceRoot, 'base');
    fs.cpSync(EXAMPLE_CF, base, { recursive: true });
    const fixture = createPartialDumpFixture(base, h.target.displayName);
    try {
      const database = path.join(h.workspaceRoot, '1cv8ddb.1CD');
      fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
      await h.repositoryService.saveBinding(h.target, { repoPath: database, repoUser: 'Admin', repoPassword: '' });
      const cacheKey = buildScopeKey('cf', h.configRoot);
      saveHashCache(h.workspaceRoot, buildHashSnapshot(cacheKey, h.configRoot));
      for (const file of ['Catalogs/Валюты.xml', 'Catalogs/Контрагенты.xml']) {
        fs.appendFileSync(path.join(base, file), '\n<!-- Из базы -->');
      }
      const warnings: string[] = [];
      await resumeRepositoryLocks(h.target, h.services, baseDeps({
        dumpToTemp: fixture.dumpToTemp.bind(fixture),
        onChangedFiles: (files) => {
          if (files.includes(path.join(h.configRoot, 'Catalogs/Валюты.xml'))) {
            fs.copyFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', '1cv8ddb.1CD'), database);
          }
        },
        notifyWarning: (message) => { warnings.push(message); },
      }));
      assert.doesNotMatch(fs.readFileSync(path.join(h.configRoot, 'Catalogs/Контрагенты.xml'), 'utf8'), /Из базы/);
      assert.strictEqual(h.repositoryService.isLocked(h.target, owner), false);
      assert.strictEqual(h.repositoryService.isLocked(h.target, currency), false);
      assert.match(warnings.join(' '), /Не удалось синхронизировать — 3/);
      assert.strictEqual(loadHashCache(h.workspaceRoot, cacheKey).files['Catalogs/Валюты.xml'], computeFileHash(path.join(base, 'Catalogs/Валюты.xml')));
    } finally {
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });

  test('смена захватов во время выгрузки и отметка привязки оставляют проблемные единицы закрытыми', async () => {
    const h = createHarness();
    const fixture = createPartialDumpFixture(EXAMPLE_CF, h.target.displayName);
    try {
      const database = path.join(h.workspaceRoot, '1cv8ddb.1CD');
      fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
      await h.repositoryService.saveBinding(h.target, { repoPath: database, repoUser: 'Admin', repoPassword: '' });
      const state = h.repositoryService.lockState;
      state.recordUnmarkedLocks(h.target, [currency]);
      const warnings: string[] = [];
      await resumeRepositoryLocks(h.target, h.services, baseDeps({
        dumpToTemp: async (target, request, services) => {
          assert.deepStrictEqual(request, { mode: 'partial', fullNames: [owner, form] });
          const dump = await fixture.dumpToTemp(target, request, services);
          fs.copyFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', '1cv8ddb.1CD'), database);
          return dump;
        },
        notifyWarning: (message) => { warnings.push(message); },
      }));
      assert.strictEqual(h.repositoryService.isLocked(h.target, owner), false);
      assert.strictEqual(h.repositoryService.isLocked(h.target, currency), false);
      assert.match(warnings.join(' '), /Не удалось синхронизировать — 3/);
      assert.ok(h.outputLines.some((line) => line.includes(currency) && line.includes('в текущей базе')));
      assert.ok(h.outputLines.some((line) => line.includes(owner) && line.includes('больше не подтверждён')));
    } finally {
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });

  for (const change of ['сверка недоступна', 'появилась отметка привязки']) {
    test(`${change} после выгрузки: захват не регистрируется`, async () => {
      const h = createHarness();
      const fixture = createPartialDumpFixture(EXAMPLE_CF, h.target.displayName);
      try {
        const database = path.join(h.workspaceRoot, '1cv8ddb.1CD');
        fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
        await h.repositoryService.saveBinding(h.target, { repoPath: database, repoUser: 'Admin', repoPassword: '' });
        const state = h.repositoryService.lockState;
        state.applyLock(h.target, { anchor: form, members: [form, currency], mode: 'object' });
        const warnings: string[] = [];
        await resumeRepositoryLocks(h.target, h.services, baseDeps({
          dumpToTemp: async (target, request, services) => {
            const dump = await fixture.dumpToTemp(target, request, services);
            if (change === 'сверка недоступна') {
              fs.unlinkSync(database);
            } else {
              state.recordUnmarkedLocks(target, [owner]);
            }
            return dump;
          },
          notifyWarning: (message) => { warnings.push(message); },
        }));
        assert.strictEqual(h.repositoryService.isLocked(h.target, owner), false);
        assert.match(warnings.join(' '), /Не удалось синхронизировать — 1/);
        assert.ok(h.outputLines.some((line) => line.includes(owner) && line.includes('больше не подтверждён')));
      } finally {
        fixture.disposeAll();
        removeTempDir(h.workspaceRoot);
      }
    });
  }

  test('при отказе общей выгрузки продолжает исправный объект и сообщает о двух разных сбоях', async () => {
    const h = createHarness();
    const fixture = createPartialDumpFixture(EXAMPLE_CF, h.target.displayName);
    const empty = makeTempDump({});
    try {
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      const warnings: string[] = [];
      const affected: string[] = [];
      const calls: string[][] = [];
      const deps = baseDeps({
        dumpToTemp: async (target, request, services, onProgress) => {
          onProgress?.({ operation: 'Агент', step: 1, steps: 1, phase: 'Выгрузка', percent: 45 });
          assert.strictEqual(request.mode, 'partial');
          const names = [...request.fullNames];
          calls.push(names);
          if (names.length > 1 || names.includes(form)) {
            throw new Error('Выгрузка отклонена');
          }
          if (names.includes(currency)) {
            return { ok: true, ...empty };
          }
          return fixture.dumpToTemp(target, request, services);
        },
        notifyWarning: (message) => { warnings.push(message); },
        onAffectedUnits: (units) => { affected.push(...units); },
      });
      const events: OperationProgress[] = [];
      await resumeRepositoryLocks(h.target, h.services, deps, [], event => events.push(event));
      assert.strictEqual(events.filter(event => event.percent === 45).length, 4);
      const attempts = events.filter(event => event.phase === 'Выгрузка захватов' && event.percent === undefined);
      assert.deepStrictEqual(attempts.map(event => event.targets?.done), [0, 0, 1, 2]);
      assert.deepStrictEqual(attempts.slice(1).map(event => event.target), calls.slice(1).flat());
      assert.deepStrictEqual(events[events.length - 1]?.targets, { done: 3, total: 3 });
      assert.deepStrictEqual(calls[0].sort(), [owner, form, currency].sort());
      assert.deepStrictEqual(calls.slice(1).flat().sort(), [owner, form, currency].sort());
      assert.deepStrictEqual(h.repositoryService.lockState.getImportedLocks(h.target), [owner]);
      assert.deepStrictEqual(affected, [owner]);
      assert.match(warnings.join(' '), /синхронизировано захватов — 1.*Не удалось синхронизировать — 2/);
      assert.ok(h.outputLines.some((line) => line.includes(form) && line.includes('Выгрузка отклонена')));
      assert.ok(h.outputLines.some((line) => line.includes(currency) && /выгруз/i.test(line)));
    } finally {
      empty.dispose();
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });

  test('повторный запуск оставляет уже зарегистрированные захваты и отбрасывает сведения старого опроса', async () => {
    const h = createHarness();
    try {
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      const state = h.repositoryService.lockState;
      state.applyLock(h.target, { anchor: owner, members: [owner, form, currency], mode: 'object', imported: true });
      const unknown = 'Справочник.УстаревшийЗахват';
      state.applyReportedOwnLocks(h.target, { fullNames: [unknown], user: 'Admin', observedAt: '2026-12-10T00:00:00' });
      const warnings: string[] = [];
      await resumeRepositoryLocks(h.target, h.services, baseDeps({
        notifyWarning: (message) => { warnings.push(message); },
      }), [owner]);
      assert.strictEqual(h.repositoryService.isLocked(h.target, unknown), false);
      assert.strictEqual(h.repositoryService.isLocked(h.target, owner), true);
      assert.match(warnings.join(' '), /Не удалось синхронизировать — 1/);
      assert.ok(h.outputLines.some((line) => line.includes(unknown) && line.includes('сервер не подтвердил')));
    } finally {
      removeTempDir(h.workspaceRoot);
    }
  });

  test('без кандидатов операция завершается тихо, сбой сверки сообщается в журнале и уведомлении', async () => {
    const h = createHarness();
    const errors: string[] = [];
    const deps = baseDeps({ notifyError: (message) => { errors.push(message); } });
    try {
      assert.strictEqual(await resumeRepositoryLocks(h.target, h.services, deps), 'done');
      assert.strictEqual(errors.length, 0);
      assert.strictEqual(await resumeRepositoryLocks(h.target, h.services, deps, [owner]), 'failed');
      assert.match(errors.pop() ?? '', /не удалось подтвердить актуальное состояние/);
      await h.repositoryService.saveBinding(h.target, { repoPath: path.join(h.workspaceRoot, 'missing'), repoUser: 'Admin', repoPassword: '' });
      assert.strictEqual(await resumeRepositoryLocks(h.target, h.services, deps), 'failed');
      assert.match(errors.pop() ?? '', /1cv8ddb/);
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      h.repositoryService.lockState.applyLock(h.target, { anchor: owner, members: [owner, form, currency], mode: 'object' });
      assert.strictEqual(await resumeRepositoryLocks(h.target, h.services, deps), 'done');
      assert.strictEqual(errors.length, 0);
      const held = h.guard.tryAcquire('Другая операция');
      try {
        assert.strictEqual(await resumeRepositoryLocks(h.target, h.services, deps), 'busy');
      } finally {
        held?.release();
      }
    } finally {
      removeTempDir(h.workspaceRoot);
    }
  });

  test('полное обновление регистрирует захваты после изменения файлов', async () => {
    const h = createHarness();
    const fixture = createPartialDumpFixture(EXAMPLE_CF, h.target.displayName);
    const full = path.join(h.workspaceRoot, 'full');
    fs.cpSync(EXAMPLE_CF, full, { recursive: true });
    const addedRel = 'Catalogs/Валюты/Ext/НовыйМодуль.bsl';
    fs.writeFileSync(path.join(full, addedRel), '// новый модуль\r\n');
    try {
      await h.repositoryService.saveBinding(h.target, { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' });
      saveHashCache(h.workspaceRoot, buildHashSnapshot(buildScopeKey('cf', h.configRoot), h.configRoot));
      let disposed = false;
      const events: OperationProgress[] = [];
      const writeChecks: { readonly targetPath: string; readonly replaceDirectory?: boolean }[] = [];
      const result = await runRepositoryFullUpdate(h.target, {
        ...h.services,
        markConfigurationsClean: () => undefined,
        assertProjectWriteTarget: (targetPath, options) => {
          writeChecks.push({ targetPath, replaceDirectory: options?.replaceDirectory });
        },
      }, baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: (target, request, services) => {
          if (request.mode === 'full') {
            assert.match(h.guard.heldBy ?? '', /Обновление/);
            return Promise.resolve({ ok: true, dir: full, dispose: () => { disposed = true; } });
          }
          assert.strictEqual(h.reloadCalls, 1);
          assert.match(h.guard.heldBy ?? '', /Синхронизация собственных захватов/);
          return fixture.dumpToTemp(target, request, services);
        },
      }), { report: event => events.push(event) });
      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(result.locksResumed, true);
      assert.ok(events.every(event => event.steps === 7));
      assert.deepStrictEqual(events[events.length - 1]?.targets, { done: 3, total: 3 });
      assert.strictEqual(h.guard.heldBy, undefined);
      assert.strictEqual(disposed, true);
      assert.ok(writeChecks.length > 0);
      assert.ok(writeChecks.every(check => check.replaceDirectory === undefined));
      assert.ok(writeChecks.some(check => check.targetPath === path.join(h.configRoot, addedRel)));
      assert.deepStrictEqual([...h.repositoryService.lockState.getImportedLocks(h.target)].sort(), [owner, form, currency].sort());
    } finally {
      fixture.disposeAll();
      removeTempDir(h.workspaceRoot);
    }
  });
});

suite('Полное обновление из хранилища (#192)', function () {
  // Сценарии копируют реальную фикстуру и несколько раз обходят файлы проекта; на Windows
  // под нагрузкой параллельных шардов это дольше дефолтных 2 с Mocha (было до 1.8 с).
  this.timeout(15_000);
  const unit = 'Справочник.Валюты';
  const xml = 'Catalogs/Валюты.xml';
  const scenarios = [
    'success', 'recursive', 'keep-local', 'clean', 'busy', 'update-failed', 'interrupted',
    'update-error', 'dump-failed', 'dump-error', 'empty-dump', 'cache-error', 'concurrent-edit',
    'busy-between-leases', 'apply-error', 'reload-error',
  ] as const;
  for (const scenario of scenarios) {
    test(scenario, async () => {
      const h = createHarness();
      try {
        const { target } = h;
        const snapshot = h.repositoryService.snapshots;
        const root = getRootLockName(target);
        h.repositoryService.lockState.applyLock(target, scenario === 'recursive'
          ? { anchor: root, members: [root, unit], mode: 'recursive', recursiveRoot: true }
          : { anchor: unit, members: [unit, 'Справочник.Удалённый'], mode: 'object' });
        const scope = resolveObjectScope(h.configRoot, unit, target, 'unit');
        assert.ok(scope);
        snapshot.captureFromProject(target, unit, scope);
        if (scenario === 'clean') {
          snapshot.captureEmpty(target, 'Справочник.Удалённый');
        }
        if (scenario === 'recursive') {
          snapshot.captureRootManifest(target);
        }
        snapshot.captureFromProject = () => {
          throw new Error('captureFromProject не должен вызываться при полном обновлении');
        };
        snapshot.captureRootManifest = () => {
          throw new Error('captureRootManifest не должен вызываться при полном обновлении');
        };
        const stateFile = path.join(h.workspaceRoot, '.onecdev', 'repository', 'state.json');
        const state = fs.readFileSync(stateFile, 'utf8');
        const cacheKey = buildScopeKey('cf', h.configRoot);
        const localXml = path.join(h.configRoot, xml);
        const unrelatedDirty = path.join(h.workspaceRoot, 'outside.bsl');
        const localOnly = path.join(h.configRoot, 'local-only.txt');
        const dump = path.join(h.workspaceRoot, 'dump');
        fs.cpSync(EXAMPLE_CF, dump, { recursive: true });
        fs.appendFileSync(path.join(dump, xml), '\n<!-- Версия хранилища -->');
        const dumpInfoPath = path.join(dump, 'ConfigDumpInfo.xml');
        fs.writeFileSync(dumpInfoPath, bumpConfigDumpInfoVersion(fs.readFileSync(dumpInfoPath, 'utf8'), 'Catalog.Валюты', 'versions-192'), 'utf8');
        const dumpHash = computeFileHash(path.join(dump, xml));
        saveHashCache(h.workspaceRoot, buildHashSnapshot(cacheKey, h.configRoot));
        const hasLocalEdit = scenario !== 'clean';
        if (hasLocalEdit) {
          fs.appendFileSync(localXml, '\n<!-- Локальная правка -->');
        }
        fs.writeFileSync(localOnly, 'Локальный файл');
        const calls: string[] = [];
        const errors: string[] = [];
        const infos: string[] = [];
        const warnings: string[] = [];
        const busyMessages: string[] = [];
        let overlappingLease: ReturnType<ConfigurationOperationGuard['tryAcquire']>;
        const events: OperationProgress[] = [];
        let result: Awaited<ReturnType<typeof runRepositoryFullUpdate>> | undefined;
        const supportService = new SupportInfoService(h.services.outputChannel);
        const scanner = new UnloadedChangesScanner(h.workspaceRoot, () => h.workspaceRoot ? Date.now() + 3_600_000 : 0);
        const run = () => runRepositoryFullUpdate(target, {
          ...h.services,
          suppressConfigurationReloadForFiles: files => {
            if (scenario === 'apply-error') {
              assert.ok(h.guard.heldBy);
              fs.rmSync(dump, { recursive: true, force: true });
            }
            h.services.suppressConfigurationReloadForFiles(files);
          },
          reloadEntries: async () => {
            assert.strictEqual(h.guard.heldBy, undefined);
            if (scenario === 'reload-error') { throw new Error('Сбой дерева'); }
            await h.services.reloadEntries();
          },
          supportService: scenario === 'clean' ? undefined : supportService,
          markConfigurationsClean: (roots) => {
            assert.ok(h.guard.heldBy);
            assert.deepStrictEqual(roots, [h.configRoot]);
            calls.push('clean');
          },
        }, baseDeps({
          getDirtyFilePaths: () => scenario === 'success' ? [localXml, unrelatedDirty] : [],
          notifyBusy: (message) => { calls.push('busy'); busyMessages.push(message); },
          notifyWarning: (message) => { warnings.push(message); errors.push(message); },
          notifyError: (message) => { warnings.push(message); errors.push(message); },
          notifyInfo: (message) => { infos.push(message); },
          chooseConflictResolution: () => {
            calls.push('choice');
            if (scenario === 'busy-between-leases') {
              overlappingLease = h.guard.tryAcquire('Загрузка');
            }
            return Promise.resolve(scenario === 'keep-local' ? 'keep-local' : 'replace');
          },
          runRepositoryCli: (request) => {
            const lease = h.guard.heldBy;
            assert.ok(lease);
            assert.strictEqual(request.target, target);
            assert.deepStrictEqual(buildCommandDesignerArgs(request.command, request.extraArgs), [
              '/ConfigurationRepositoryUpdateCfg', '-force',
            ]);
            calls.push('update');
            if (scenario === 'update-error') {
              throw new Error('Сбой получения');
            }
            if (scenario === 'update-failed' || scenario === 'interrupted') {
              return Promise.resolve({ status: scenario === 'interrupted' ? 'interrupted' : 'failed', message: 'Сбой получения' });
            }
            return Promise.resolve({ status: 'done' });
          },
          dumpToTemp: (_target, request, _services, onProgress) => {
            onProgress?.({ operation: 'Агент', step: 1, steps: 1, phase: 'Выгрузка', percent: 25 });
            assert.ok(h.guard.heldBy);
            assert.deepStrictEqual(request, { mode: 'full' });
            calls.push('dump');
            if (scenario === 'dump-failed') {
              return Promise.resolve({ ok: false, reason: 'Сбой выгрузки' });
            }
            if (scenario === 'dump-error') {
              throw new Error('Сбой выгрузки');
            }
            if (scenario === 'empty-dump') {
              fs.unlinkSync(path.join(dump, 'Configuration.xml'));
            }
            return Promise.resolve({ ok: true, dir: dump, dispose: () => {
              calls.push('dispose');
              removeTempDir(dump);
            } });
          },
        }), { report: event => events.push(event) }, {
          saveHashCache: (projectRoot, baseline) => {
            assert.ok(h.guard.heldBy);
            calls.push('cache');
            if (scenario === 'cache-error') {
              throw new Error('Сбой записи кэша');
            }
            if (scenario === 'concurrent-edit') {
              fs.appendFileSync(localXml, '\n<!-- Правка после замены -->');
            }
            if (scenario !== 'keep-local') {
              assert.ok(!fs.existsSync(localOnly));
              assert.match(fs.readFileSync(localXml, 'utf8'), /Версия хранилища/);
            }
            saveHashCache(projectRoot, baseline);
          },
        });

        if (scenario === 'busy') {
          await h.guard.runExclusive('Загрузка', async () => {
            result = await run();
          });
        } else {
          result = await run();
          overlappingLease?.release();
        }
        assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), state);
        if (scenario === 'success') {
          assert.deepStrictEqual([...new Set(events.map(event => event.step))], [1, 2, 3, 4, 5, 6]);
          assert.deepStrictEqual(events.filter(event => event.percent !== undefined).map(event => event.step), [2]);
          assert.ok(events.every(event => event.steps === 6 && event.target === target.displayName));
          assert.ok(events.some(event => event.step === 3 && event.files && event.files.done > 0));
        }
        if (scenario === 'keep-local') {
          assert.deepStrictEqual(calls, ['update', 'dump', 'choice', 'cache', 'clean', 'dispose']);
          assert.match(fs.readFileSync(localXml, 'utf8'), /Локальная правка/);
          assert.ok(fs.existsSync(localOnly));
          assert.strictEqual(loadHashCache(h.workspaceRoot, cacheKey).files[xml], dumpHash);
          assert.deepStrictEqual(snapshot.readSnapshotHashes(target, unit)?.[xml], dumpHash);
          assert.deepStrictEqual(h.markChangedCalls.length > 0, true);
          assert.strictEqual(h.reloadCalls, 0);
          assert.strictEqual(h.actionsViewCalls, 1);
          assert.ok(h.outputLines.some((line) => line.startsWith('[support] cf:')));
          assert.strictEqual(result?.metrics.snapshotFilesHashed, 0, 'эталоны обновляются из готовых хешей без hashScopeFiles');
          assert.match(infos.join('\n'), /локальные файлы оставлены/);
          return;
        }
        if (scenario === 'apply-error') {
          assert.match(errors.join(' '), /база уже обновлена/);
          assert.match(errors.join(' '), /замена файлов не завершена/);
          assert.ok(calls.includes('choice'));
          assert.ok(calls.includes('dispose'));
          assert.strictEqual(fs.existsSync(localOnly), true);
          assert.match(fs.readFileSync(localXml, 'utf8'), /Локальная правка/);
          return;
        }
        if (scenario === 'reload-error') {
          assert.match(errors.join(' '), /база уже обновлена/);
          assert.match(errors.join(' '), /файлы проекта заменены.*Сбой дерева/);
          assert.ok(calls.includes('dispose'));
          return;
        }
        const succeeded = ['success', 'recursive', 'clean', 'concurrent-edit', 'cache-error'].includes(scenario);
        if (succeeded) {
          if (scenario === 'concurrent-edit') {
            const changed = await scanner.scan({ kind: 'cf', rootPath: h.configRoot });
            assert.deepStrictEqual([...changed.changed], [xml]);
          } else {
            assert.strictEqual(computeFileHash(localXml), dumpHash);
          }
          const expected = scenario === 'cache-error'
            ? ['update', 'dump', 'choice', 'cache', 'dispose']
            : ['update', 'dump', 'choice', 'cache', 'clean', 'dispose'];
          assert.deepStrictEqual(calls, expected);
          assert.deepStrictEqual(snapshot.readSnapshotHashes(target, unit)?.[xml], dumpHash);
          assert.strictEqual(result?.metrics.snapshotFilesHashed, 0, 'эталоны обновляются из готовых хешей без hashScopeFiles');
          if (scenario === 'recursive') {
            assert.deepStrictEqual(snapshot.diffRootManifest(target), { owners: [], hasManifest: true });
          } else {
            assert.deepStrictEqual(snapshot.readSnapshotHashes(target, 'Справочник.Удалённый'), {});
          }
          assert.strictEqual(h.reloadCalls, 1);
          assert.strictEqual(h.actionsViewCalls, 1);
          assert.strictEqual(h.outputLines.some((line) => line.startsWith('[support] cf:')), scenario !== 'clean');
          if (scenario !== 'concurrent-edit' && scenario !== 'cache-error') {
            assert.strictEqual(loadHashCache(h.workspaceRoot, cacheKey).files[xml], dumpHash);
            assert.strictEqual(loadHashCache(h.workspaceRoot, cacheKey).files['local-only.txt'], undefined);
          }
          if (scenario === 'cache-error') {
            assert.match(warnings.join('\n'), /не удалось обновить кэши/);
          } else {
            assert.deepStrictEqual(errors, []);
            assert.match(infos.join('\n'), /обновлена из хранилища, файлы проекта заменены/);
            assert.strictEqual(fs.existsSync(localOnly), false);
          }
        } else {
          assert.match(fs.readFileSync(localXml, 'utf8'), /Локальная правка/);
          assert.ok(fs.existsSync(localOnly));
          assert.strictEqual(h.reloadCalls, 0);
          switch (scenario) {
            case 'busy':
              assert.deepStrictEqual(calls, ['busy']);
              assert.ok(busyMessages.length > 0);
              break;
            case 'busy-between-leases':
              assert.deepStrictEqual(calls, ['update', 'dump', 'choice', 'busy', 'dispose']);
              break;
            case 'update-failed':
            case 'interrupted':
            case 'update-error':
              assert.deepStrictEqual(calls, ['update']);
              assert.match(errors.join('\n'), /Сбой получения/);
              break;
            default:
              assert.deepStrictEqual(calls, ['update', 'dump', ...(scenario === 'empty-dump' ? ['dispose'] : [])]);
              assert.match(errors.join('\n'), /база уже обновлена.*Импортировать из базы/);
          }
        }
      } finally {
        removeTempDir(h.workspaceRoot);
      }
    });
  }
});

suite('#315 — неинтерактивные депсы хранилища и регрессия UI-диалогов', () => {
  test('UI-профиль по умолчанию показывает модальный диалог конфликта и уведомление', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    const ui = new UiInteractionGuard();
    try {
      const deps: RepositoryFileSyncDeps = {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
        getDirtyFilePaths: () => [],
      };

      const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      assert.ok(ui.violations.some((item) => item.api === 'showWarningMessage'), JSON.stringify(ui.violations));
      assert.ok(ui.violations.some((item) => item.api === 'showInformationMessage'), JSON.stringify(ui.violations));
      // Esc/закрытие модального диалога = keep-local: локальная правка не потеряна.
      assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'локальная правка');
    } finally {
      ui.dispose();
      dump.dispose();
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('UI-профиль отмены захвата показывает диалог отката и сохраняет локальные файлы при закрытии', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    const lock = await runRepositoryLockFlow(node, false, harness.services, baseDeps({
      runRepositoryCli: () => Promise.resolve({ status: 'done' }),
      dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      chooseConflictResolution: () => Promise.resolve('replace'),
    }));
    assert.strictEqual(lock, 'done');
    assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'версия хранилища');
    fs.writeFileSync(objectModulePath, 'правка после захвата', 'utf-8');
    const ui = new UiInteractionGuard();
    try {
      const outcome = await runRepositoryUnlockFlow(node, { recursive: false, force: false }, harness.services, {
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        getDirtyFilePaths: () => [],
      });
      assert.strictEqual(outcome, 'done');
      assert.ok(ui.violations.some((item) => item.api === 'showWarningMessage'), JSON.stringify(ui.violations));
      assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'правка после захвата');
    } finally {
      ui.dispose();
      dump.dispose();
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('MCP-профиль захвата не вызывает UI, отдаёт конфликты и решение, сохраняет копию хранилища', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { objectModulePath, dump } = setupConflict(harness);
    const ui = new UiInteractionGuard();
    try {
      const capture = createRepositoryFeedbackCollector();
      const deps = createNonInteractiveRepositoryDeps(baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      }), capture);

      const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

      assert.strictEqual(outcome, 'decision-required');
      ui.assertNoUi();
      assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), 'локальная правка');
      assert.strictEqual(capture.conflicts.length, 1);
      const [info] = capture.conflicts;
      assert.strictEqual(info.path, 'Catalogs/Валюты/Ext/ObjectModule.bsl');
      assert.strictEqual(info.kind, 'conflict-write');
      assert.ok(info.localPath);
      assert.ok(info.repositoryPath);
      assert.strictEqual(fs.readFileSync(info.repositoryPath, 'utf-8'), 'версия хранилища');
      assert.ok(info.localHash);
      assert.ok(info.repositoryHash);
      assert.ok(info.baseHash);
      assert.strictEqual(info.writable, true);
      assert.deepStrictEqual(info.options, ['compare', 'replace', 'keep-local']);
      assert.strictEqual(capture.decisions.length, 1);
      assert.strictEqual(capture.decisions[0].kind, 'conflict-resolution');
      assert.deepStrictEqual(capture.decisions[0].options, ['compare', 'replace', 'keep-local']);
    } finally {
      ui.dispose();
      dump.dispose();
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('MCP-профиль отмены захвата: решение с rollbackFiles без UI; rollbackFiles=true откатывает файлы', async () => {
    for (const rollbackFiles of [undefined, true]) {
      const harness = createHarness();
      const node = catalogNode(harness, 'Валюты');
      const objectModulePath = path.join(harness.configRoot, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
      const originalContent = fs.readFileSync(objectModulePath, 'utf-8');
      const fixture = createPartialDumpFixture(EXAMPLE_CF, harness.target.displayName);
      const ui = new UiInteractionGuard();
      try {
        assert.strictEqual(await runRepositoryLockFlow(node, false, harness.services, baseDeps({
          runRepositoryCli: () => Promise.resolve({ status: 'done' }),
          dumpToTemp: fixture.dumpToTemp.bind(fixture),
          chooseConflictResolution: () => Promise.resolve('replace'),
        })), 'done');
        fs.writeFileSync(objectModulePath, 'правка после захвата', 'utf-8');
        const capture = createRepositoryFeedbackCollector();
        const deps = createNonInteractiveRepositoryDeps(baseDeps({
          runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        }), capture, { rollbackFiles });

        const outcome = await runRepositoryUnlockFlow(node, { recursive: false, force: false }, harness.services, deps);

        assert.strictEqual(outcome, rollbackFiles === true ? 'done' : 'decision-required');
        ui.assertNoUi();
        assert.strictEqual(fs.readFileSync(objectModulePath, 'utf-8'), rollbackFiles === true ? originalContent : 'правка после захвата');
        assert.strictEqual(capture.conflicts.length, 1);
        assert.strictEqual(capture.conflicts[0].kind, 'conflict-write');
        assert.strictEqual(capture.conflicts[0].localPath, objectModulePath);
        assert.strictEqual(capture.conflicts[0].repositoryPath, null);
        assert.deepStrictEqual(capture.conflicts[0].options, ['replace', 'keep-local']);
        if (rollbackFiles === true) {
          assert.strictEqual(capture.decisions.length, 0);
          assert.strictEqual(harness.repositoryService.snapshots.readSnapshotInfo(harness.target, 'Справочник.Валюты'), undefined);
        } else {
          assert.strictEqual(capture.decisions.length, 1);
          assert.strictEqual(capture.decisions[0].reason, 'rollback-conflicts');
          assert.deepStrictEqual(capture.decisions[0].options, ['rollbackFiles', 'keep-local']);
          assert.ok(harness.repositoryService.snapshots.readSnapshotInfo(harness.target, 'Справочник.Валюты'));
        }
      } finally {
        ui.dispose();
        fixture.disposeAll();
        removeTempDir(harness.workspaceRoot);
      }
    }
  });

  test('MCP-профиль не открывает сравнение при compare и собирает предупреждения об ошибке выгрузки', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const { dump } = setupConflict(harness);
    const ui = new UiInteractionGuard();
    try {
      const capture = createRepositoryFeedbackCollector();
      const deps = createNonInteractiveRepositoryDeps(baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: () => Promise.resolve({ ok: true, dir: dump.dir, dispose: dump.dispose }),
      }), capture, { conflictResolution: 'compare' });

      const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      ui.assertNoUi();
      assert.strictEqual(capture.decisions.length, 0);
    } finally {
      ui.dispose();
      dump.dispose();
      removeTempDir(harness.workspaceRoot);
    }

    const failedHarness = createHarness();
    const failedUi = new UiInteractionGuard();
    try {
      const capture = createRepositoryFeedbackCollector();
      const deps = createNonInteractiveRepositoryDeps(baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: () => Promise.resolve({ ok: false, reason: 'диск переполнен' }),
      }), capture);

      const outcome = await runRepositoryLockFlow(catalogNode(failedHarness, 'Валюты'), false, failedHarness.services, deps);

      assert.strictEqual(outcome, 'done');
      failedUi.assertNoUi();
      assert.match(capture.warnings.join('\n'), /Не удалось синхронизировать файлы.*диск переполнен/);
    } finally {
      failedUi.dispose();
      removeTempDir(failedHarness.workspaceRoot);
    }
  });

  test('MCP-профиль: сбой снимка попадает в warnings операции, а не в UI', async () => {
    const harness = createHarness();
    const node = catalogNode(harness, 'Валюты');
    const fixture = createPartialDumpFixture(EXAMPLE_CF, harness.target.displayName);
    const snapshots = harness.repositoryService.snapshots;
    const originalCapture = snapshots.captureFromDirectory.bind(snapshots);
    // Внешний сбой записи снимка (занятый файл на Windows) подменяем на исключение:
    // проверяется best-effort обработка и передача предупреждения в результат MCP.
    snapshots.captureFromDirectory = () => { throw new Error('снимок занят'); };
    const ui = new UiInteractionGuard();
    try {
      const capture = createRepositoryFeedbackCollector();
      const deps = createNonInteractiveRepositoryDeps(baseDeps({
        runRepositoryCli: () => Promise.resolve({ status: 'done' }),
        dumpToTemp: fixture.dumpToTemp.bind(fixture),
      }), capture);

      const outcome = await runRepositoryLockFlow(node, false, harness.services, deps);

      assert.strictEqual(outcome, 'done');
      ui.assertNoUi();
      assert.match(capture.warnings.join('\n'), /не сохранено снимков захвата/);
    } finally {
      snapshots.captureFromDirectory = originalCapture;
      ui.dispose();
      fixture.disposeAll();
      removeTempDir(harness.workspaceRoot);
    }
  });

  test('неинтерактивное продолжение статусов складывает предложение в предупреждения', () => {
    const notices: string[] = [];
    const continuation = createNonInteractiveLockStatusContinuation((message) => { notices.push(message); });
    continuation.offer('«Цель»: собственных захватов вне проекта — 1.', {
      label: 'Продолжить редактирование для всех',
      run: () => { throw new Error('UI-действие не должно выполняться само'); },
    });
    continuation.resume({ configRoot: '/tmp/цель', configKind: 'cf', displayName: 'Цель' }, []);
    assert.deepStrictEqual(notices, ['«Цель»: собственных захватов вне проекта — 1. Действие: «Продолжить редактирование для всех».']);
  });

  test('resumeRepositoryLocksWithSummary возвращает сводку с ошибкой сверки в warnings', async () => {
    const h = createHarness();
    try {
      const summary = await resumeRepositoryLocksWithSummary(h.target, h.services, baseDeps({
        notifyError: () => undefined,
        notifyWarning: () => undefined,
      }), ['Справочник.Валюты']);
      assert.match(summary.warnings.join('\n'), /не удалось подтвердить актуальное состояние захватов/i);
      assert.deepStrictEqual(summary.adopted, []);
      assert.deepStrictEqual(summary.failed, []);
    } finally {
      removeTempDir(h.workspaceRoot);
    }
  });
});
