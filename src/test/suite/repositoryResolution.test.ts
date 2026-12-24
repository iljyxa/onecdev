import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildScopeKey, computeFileHash, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import type { RepositoryConflictInfo } from '../../infra/repository/RepositoryConflictContract';
import { buildRepositoryScopeKey } from '../../infra/repository/RepositoryLockState';
import { hashScopeFiles } from '../../infra/repository/RepositoryLockSnapshotStore';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import { resolveObjectScope } from '../../infra/repository/RepositoryObjectScope';
import {
  PENDING_DECISION_TTL_MS,
  readPendingDecisionApplication,
  readPendingRepositoryDecision,
  writePendingRepositoryDecision,
  type PendingRepositoryDecision,
} from '../../infra/repository/RepositoryPendingDecisions';
import { RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import type { CommandServices } from '../../ui/commands/_shared';
import type { RepositoryFileSyncDeps } from '../../ui/commands/repository/RepositoryFileSyncShared';
import { resolveRepositoryPendingDecision } from '../../ui/commands/repository/RepositoryResolution';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { createTempDir, removeTempDir } from './support/tempDirectory';

const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const NOW = new Date('2024-01-01T00:00:00.000Z');
const CATALOG = 'Справочники.Валюты';
const UNIT = 'Справочник.Валюты';

function fakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key) => Promise.resolve(map.get(key)),
    store: (key, value) => { map.set(key, value); return Promise.resolve(); },
    delete: (key) => { map.delete(key); return Promise.resolve(); },
  };
}

function notCalled(name: string): (...args: unknown[]) => never {
  return () => { throw new Error(`"${name}" не должен вызываться`); };
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('ожидалось значение');
  }
  return value;
}

interface Harness {
  readonly workspaceRoot: string;
  readonly configRoot: string;
  readonly target: RepositoryTarget;
  readonly repositoryService: RepositoryService;
  readonly guard: ConfigurationOperationGuard;
  readonly tree: MetadataTreeProvider;
  readonly services: CommandServices;
  readonly suppressCalls: string[][];
  readonly reloadCalls: number[];
  readonly refreshCalls: number[];
  dispose(): void;
}

function createHarness(): Harness {
  const workspaceRoot = createTempDir('v8-resolution-');
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  fs.cpSync(EXAMPLE_CF, configRoot, { recursive: true });
  const repositoryService = new RepositoryService(workspaceRoot, new ProjectSecretStorage(fakeSecretStore(), workspaceRoot));
  const target: RepositoryTarget = { configRoot, configKind: 'cf', displayName: 'ТорговыйУчет' };
  const guard = new ConfigurationOperationGuard();
  const uri = vscode.Uri.file(workspaceRoot);
  const tree = new MetadataTreeProvider([{ rootPath: configRoot, kind: 'cf' }], uri, path.join(workspaceRoot, 'cache'));
  const suppressCalls: string[][] = [];
  const reloadCalls: number[] = [];
  const refreshCalls: number[] = [];
  const services = {
    configurationOperationGuard: guard,
    workspaceFolder: { uri, name: 'test', index: 0 },
    outputChannel: { appendLine: () => undefined },
    repositoryService,
    projectSecretStorage: {} as CommandServices['projectSecretStorage'],
    supportService: undefined,
    suppressConfigurationReloadForFiles: (files: string[]) => { suppressCalls.push(files); },
    markChangedConfigurationByFiles: () => undefined,
    treeProvider: tree,
    refreshActionsView: () => { refreshCalls.push(1); },
    reloadEntries: () => { reloadCalls.push(1); return Promise.resolve(); },
  } as unknown as CommandServices;
  return {
    workspaceRoot, configRoot, target, repositoryService, guard, tree, services,
    suppressCalls, reloadCalls, refreshCalls,
    dispose: () => {
      tree.dispose();
      removeTempDir(workspaceRoot);
    },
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
    now: () => NOW,
    ...overrides,
  };
}

let idCounter = 0;

function writePending(
  harness: Harness,
  overrides: Partial<PendingRepositoryDecision> & { readonly conflicts: readonly RepositoryConflictInfo[] }
): PendingRepositoryDecision {
  idCounter += 1;
  const decision: PendingRepositoryDecision = {
    id: `decision-${String(idCounter)}`,
    operation: 'update',
    createdAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + PENDING_DECISION_TTL_MS).toISOString(),
    targetScopeKey: buildRepositoryScopeKey(harness.target),
    path: CATALOG,
    objectLabel: 'Валюты',
    recursive: false,
    payload: { kind: 'merge', backupDir: path.join(harness.workspaceRoot, 'backup'), changedFiles: [] },
    ...overrides,
  };
  writePendingRepositoryDecision(harness.workspaceRoot, decision);
  return decision;
}

function backupDir(harness: Harness): string {
  return path.join(harness.workspaceRoot, 'backup');
}

function prepareWriteConflict(
  harness: Harness,
  rel: string,
  localContent: Buffer | string,
  repositoryContent: Buffer | string
): RepositoryConflictInfo {
  const localPath = path.join(harness.configRoot, rel);
  const repositoryPath = path.join(backupDir(harness), 'repository', rel);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.mkdirSync(path.dirname(repositoryPath), { recursive: true });
  fs.writeFileSync(localPath, localContent);
  fs.writeFileSync(repositoryPath, repositoryContent);
  return {
    path: rel,
    kind: 'conflict-write',
    localPath,
    repositoryPath,
    localHash: computeFileHash(localPath),
    repositoryHash: computeFileHash(repositoryPath),
    baseHash: 'base',
    writable: true,
    options: ['compare', 'replace', 'keep-local'],
  };
}

function prepareDeleteConflict(harness: Harness, rel: string, localContent: string): RepositoryConflictInfo {
  const localPath = path.join(harness.configRoot, rel);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, localContent, 'utf-8');
  return {
    path: rel,
    kind: 'conflict-delete',
    localPath,
    repositoryPath: null,
    localHash: computeFileHash(localPath),
    repositoryHash: null,
    baseHash: null,
    writable: true,
    options: ['compare', 'replace', 'keep-local'],
  };
}

function catalogXmlRel(): string {
  return 'Catalogs/Валюты.xml';
}

suite('RepositoryResolution — слияние конфликтов без повторного CLI', function () {
  // setup/teardown копируют и удаляют реальную фикстуру example/2.21/src/cf; на Windows
  // под нагрузкой параллельных шардов копирование может превысить дефолтные 2 с Mocha.
  this.timeout(15_000);
  let harness: Harness;
  setup(() => { harness = createHarness(); });
  teardown(() => { harness.dispose(); });

  for (const resolution of ['replace', 'compare'] as const) {
    test(`${resolution}: файл заменяется побайтово (BOM/EOL), локальный — в бэкап, хеш-кэш и post-mutation обновлены, повтор — replay`, async () => {
      const rel = catalogXmlRel();
      const localContent = Buffer.from('локальные байты без BOM\n', 'utf-8');
      const repositoryContent = Buffer.from('\uFEFF<MetaDataObject>\r\n  <Catalog/>\r\n</MetaDataObject>\r\n', 'utf-8');
      const conflict = prepareWriteConflict(harness, rel, localContent, repositoryContent);
      const pending = writePending(harness, { conflicts: [conflict] });

      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: resolution },
        harness.services,
        baseDeps()
      );

      assert.strictEqual(result.outcome, 'done');
      assert.deepStrictEqual(result.changedFiles, [conflict.localPath]);
      assert.deepStrictEqual(result.conflicts, []);
      assert.strictEqual(result.replay, undefined);
      assert.deepStrictEqual(fs.readFileSync(must(conflict.localPath)), repositoryContent);
      assert.strictEqual(result.backups.length, 1);
      assert.deepStrictEqual(fs.readFileSync(result.backups[0]), localContent);
      const cache = loadHashCache(harness.workspaceRoot, buildScopeKey('cf', harness.configRoot, ''));
      assert.strictEqual(cache.files[rel], computeFileHash(must(conflict.repositoryPath)));
      assert.ok(harness.suppressCalls.some((files) => files.includes(must(conflict.localPath))));
      assert.ok(harness.refreshCalls.length > 0);

      const suppressedBeforeReplay = harness.suppressCalls.length;
      const refreshedBeforeReplay = harness.refreshCalls.length;
      const replay = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: resolution },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(replay.outcome, 'done');
      assert.strictEqual(replay.replay, true);
      assert.deepStrictEqual(replay.changedFiles, [conflict.localPath]);
      assert.strictEqual(harness.suppressCalls.length, suppressedBeforeReplay);
      assert.strictEqual(harness.refreshCalls.length, refreshedBeforeReplay);
      assert.deepStrictEqual(fs.readFileSync(must(conflict.localPath)), repositoryContent);

      await assert.rejects(
        resolveRepositoryPendingDecision(
          { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'keep-local' },
          harness.services,
          baseDeps()
        ),
        /другим выбором/
      );
    });
  }

  test('keep-local закрывает решение без изменения файлов и возвращает конфликты', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локальная версия', 'версия хранилища');
    const pending = writePending(harness, { operation: 'lock', conflicts: [conflict] });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'keep-local' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.deepStrictEqual(result.conflicts, [conflict]);
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'локальная версия');
    assert.ok(readPendingDecisionApplication(harness.workspaceRoot, pending.id));
  });

  test('conflict-delete удаляет файл и опустевшие каталоги, пишет бэкап и чистит хеш-кэш', async () => {
    const rel = 'Catalogs/Валюты/Ext/Лишний.xml';
    const conflict = prepareDeleteConflict(harness, rel, '<лишний/>');
    const pending = writePending(harness, { conflicts: [conflict] });
    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    saveHashCache(harness.workspaceRoot, {
      schemaVersion: 1, scopeKey, generatedAt: '', files: { [rel]: computeFileHash(must(conflict.localPath)) },
    });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(fs.existsSync(must(conflict.localPath)), false);
    assert.deepStrictEqual(result.changedFiles, [conflict.localPath]);
    assert.strictEqual(result.backups.length, 1);
    assert.strictEqual(fs.readFileSync(result.backups[0], 'utf-8'), '<лишний/>');
    assert.strictEqual(loadHashCache(harness.workspaceRoot, scopeKey).files[rel], undefined);
    assert.ok(harness.reloadCalls.length > 0, 'удаление файла — структурное изменение');
  });

  test('conflict-delete без локального файла (localHash:null) не падает и не создаёт бэкап', async () => {
    const rel = 'Catalogs/Валюты/Ext/Пропавший.xml';
    const conflict: RepositoryConflictInfo = {
      path: rel,
      kind: 'conflict-delete',
      localPath: null,
      repositoryPath: null,
      localHash: null,
      repositoryHash: null,
      baseHash: null,
      writable: true,
      options: ['compare', 'replace', 'keep-local'],
    };
    const pending = writePending(harness, { conflicts: [conflict] });
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.deepStrictEqual(result.backups, []);
  });

  test('conflict-write без локального файла создаёт файл и находит цель через дерево', async () => {
    const rel = 'Catalogs/Валюты/Ext/Созданный.xml';
    const repositoryPath = path.join(backupDir(harness), 'repository', rel);
    fs.mkdirSync(path.dirname(repositoryPath), { recursive: true });
    fs.writeFileSync(repositoryPath, '\uFEFF<созданный/>\r\n');
    const conflict: RepositoryConflictInfo = {
      path: rel,
      kind: 'conflict-write',
      localPath: null,
      repositoryPath,
      localHash: null,
      repositoryHash: computeFileHash(repositoryPath),
      baseHash: null,
      writable: true,
      options: ['compare', 'replace', 'keep-local'],
    };
    const pending = writePending(harness, { conflicts: [conflict] });
    const localPath = path.join(harness.configRoot, rel);

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.changedFiles, [localPath]);
    assert.deepStrictEqual(fs.readFileSync(localPath), fs.readFileSync(repositoryPath));
  });

  test('изменение Configuration.xml в решении структурно — reloadEntries', async () => {
    const conflict = prepareWriteConflict(harness, 'Configuration.xml', 'локальный', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'done');
    assert.ok(harness.reloadCalls.length > 0);
  });

  test('изменившийся локальный файл — state-changed без перезаписи и без отметки применения', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'исходная правка', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    fs.writeFileSync(must(conflict.localPath), 'новая правка', 'utf-8');

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'state-changed');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.ok(result.decision);
    assert.strictEqual(result.decision.kind, 'state-changed');
    assert.deepStrictEqual(result.decision.options, ['compare', 'replace', 'keep-local']);
    assert.strictEqual(result.decision.data?.conflictDecisionId, undefined);
    assert.deepStrictEqual(result.decision.continueWith, {
      tool: 'onecdev_repository_update',
      arguments: { path: CATALOG },
    });
    assert.strictEqual(result.conflicts[0].localHash, computeFileHash(must(conflict.localPath)));
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'новая правка');
    assert.strictEqual(readPendingDecisionApplication(harness.workspaceRoot, pending.id), undefined);
  });

  test('state-changed сохраняет актуальные параметры повтора (configuration/recursive/confirm)', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'исходная правка', 'версия хранилища');
    const pending = writePending(harness, { operation: 'lock', recursive: true, conflicts: [conflict] });
    fs.writeFileSync(must(conflict.localPath), 'новая правка', 'utf-8');

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, configuration: 'ТорговыйУчет', conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'state-changed');
    assert.strictEqual(result.decision?.data?.conflictDecisionId, undefined);
    assert.deepStrictEqual(result.decision?.continueWith, {
      tool: 'onecdev_repository_lock',
      arguments: { path: CATALOG, configuration: 'ТорговыйУчет', recursive: true, confirm: true },
    });
  });

  test('появление файла при localPath:null без абсолютных путей — state-changed по корню цели', async () => {
    const rel = 'Catalogs/Валюты/Ext/Появился.xml';
    const localPath = path.join(harness.configRoot, rel);
    const repositoryPath = path.join(backupDir(harness), 'repository', rel);
    fs.mkdirSync(path.dirname(repositoryPath), { recursive: true });
    fs.writeFileSync(repositoryPath, 'версия хранилища');
    const conflict: RepositoryConflictInfo = {
      path: rel,
      kind: 'conflict-write',
      localPath: null,
      repositoryPath,
      localHash: null,
      repositoryHash: computeFileHash(repositoryPath),
      baseHash: null,
      writable: true,
      options: ['compare', 'replace', 'keep-local'],
    };
    const pending = writePending(harness, { conflicts: [conflict] });
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, 'появился', 'utf-8');

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'state-changed');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.strictEqual(result.conflicts[0].localPath, localPath);
    assert.strictEqual(result.conflicts[0].localHash, computeFileHash(localPath));
    assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), 'появился');
  });

  test('отказ на середине цикла возвращает накопленные changedFiles/backups/warnings и обновляет кэш', async () => {
    const first = prepareWriteConflict(harness, 'Catalogs/Валюты/Ext/Первый.xml', 'локальный-1', 'версия-1');
    const second = prepareWriteConflict(harness, 'Catalogs/Валюты/Ext/Второй.xml', 'локальный-2', 'версия-2');
    fs.rmSync(must(second.repositoryPath));
    const pending = writePending(harness, { conflicts: [first, second] });
    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    saveHashCache(harness.workspaceRoot, {
      schemaVersion: 1, scopeKey, generatedAt: '', files: { [first.path]: 'старый-хеш' },
    });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'failed');
    assert.deepStrictEqual(result.changedFiles, [first.localPath]);
    assert.deepStrictEqual(result.conflicts, [second]);
    assert.strictEqual(result.backups.length, 1);
    assert.strictEqual(fs.readFileSync(result.backups[0], 'utf-8'), 'локальный-1');
    assert.match(result.warnings.join('\n'), /Второй\.xml/);
    assert.strictEqual(fs.readFileSync(must(first.localPath), 'utf-8'), 'версия-1');
    assert.strictEqual(fs.readFileSync(must(second.localPath), 'utf-8'), 'локальный-2');
    assert.strictEqual(loadHashCache(harness.workspaceRoot, scopeKey).files[first.path], computeFileHash(must(first.localPath)));
  });

  test('отказ после удаления без локального файла сохраняет накопленные удаления и чистит кэш', async () => {
    const deletedRel = 'Catalogs/Валюты/Ext/Удалённый.xml';
    const deleted: RepositoryConflictInfo = {
      path: deletedRel,
      kind: 'conflict-delete',
      localPath: null,
      repositoryPath: null,
      localHash: null,
      repositoryHash: null,
      baseHash: null,
      writable: true,
      options: ['compare', 'replace', 'keep-local'],
    };
    const second = prepareWriteConflict(harness, 'Catalogs/Валюты/Ext/Второй.xml', 'локальный-2', 'версия-2');
    fs.rmSync(must(second.repositoryPath));
    const pending = writePending(harness, { conflicts: [deleted, second] });
    const scopeKey = buildScopeKey('cf', harness.configRoot, '');
    saveHashCache(harness.workspaceRoot, {
      schemaVersion: 1, scopeKey, generatedAt: '', files: { [deletedRel]: 'старый-хеш' },
    });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'failed');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.deepStrictEqual(result.backups, []);
    assert.deepStrictEqual(result.conflicts, [second]);
    assert.match(result.warnings.join('\n'), /Второй\.xml/);
    assert.strictEqual(loadHashCache(harness.workspaceRoot, scopeKey).files[deletedRel], undefined);
  });

  test('отсутствующая сохранённая версия хранилища — failed с предупреждением', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    fs.rmSync(must(conflict.repositoryPath));
    const pending = writePending(harness, { conflicts: [conflict] });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'failed');
    assert.match(result.warnings.join('\n'), /версия хранилища/);
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'локально');

    const withoutCopy = writePending(harness, {
      conflicts: [{ ...conflict, repositoryPath: null }],
    });
    const noCopyResult = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: withoutCopy.id, conflictResolution: 'replace' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(noCopyResult.outcome, 'failed');
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'локально');
  });

  test('сбой записи при применении решения — failed с причиной из ошибки', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    const mutable = harness.services as unknown as { suppressConfigurationReloadForFiles: (files: string[]) => void };
    const original = mutable.suppressConfigurationReloadForFiles;
    mutable.suppressConfigurationReloadForFiles = () => { throw new Error('сбой записи'); };
    try {
      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(result.outcome, 'failed');
      assert.match(result.warnings.join('\n'), /сбой записи/);
      assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'локально');
    } finally {
      mutable.suppressConfigurationReloadForFiles = original;
    }
  });

  test('изменение файла между проверкой и арендой — state-changed без перезаписи', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    const guard = harness.guard as unknown as {
      runExclusive: (label: string, operation: () => Promise<unknown>) => Promise<unknown>;
    };
    const original = guard.runExclusive.bind(harness.guard);
    guard.runExclusive = (label, operation) => original(label, async () => {
      fs.writeFileSync(must(conflict.localPath), 'гонка', 'utf-8');
      return await operation();
    });
    try {
      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(result.outcome, 'state-changed');
      assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'гонка');
    } finally {
      guard.runExclusive = original;
    }
  });

  test('неизвестный, истёкший и чужая цель id отклоняются', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: 'нет-такого', conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      ),
      /не найдено/
    );
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: 'Справочники.Контрагенты', conflictDecisionId: pending.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      ),
      /другой цели/
    );
    const expired = writePending(harness, {
      conflicts: [conflict],
      expiresAt: new Date(NOW.getTime() - 1).toISOString(),
    });
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: expired.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      ),
      /не найдено/
    );
  });

  test('недопустимый выбор и неопознанная цель отклоняются', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
        harness.services,
        baseDeps()
      ),
      /Недопустимый выбор/
    );

    const wrongScope = writePending(harness, { conflicts: [conflict], targetScopeKey: 'другой-scope' });
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: wrongScope.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      ),
      /Не удалось определить конфигурацию/
    );
    const broken = writePending(harness, {
      conflicts: [{ ...conflict, localPath: null, localHash: null, repositoryHash: 'repo' }],
      targetScopeKey: 'другой-scope',
    });
    (harness.tree as unknown as { getEntries: () => unknown[] }).getEntries = () =>
      [{ rootPath: path.join(harness.workspaceRoot, 'нет-конфигурации'), kind: 'cf' }];
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: broken.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      ),
      /Не удалось определить конфигурацию/
    );
  });

  test('занятый guard — busy без изменения файлов', async () => {
    const conflict = prepareWriteConflict(harness, catalogXmlRel(), 'локально', 'версия хранилища');
    const pending = writePending(harness, { conflicts: [conflict] });
    const lease = harness.guard.tryAcquire('Другая операция');
    assert.ok(lease);
    try {
      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'replace' },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(result.outcome, 'busy');
      assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'локально');
    } finally {
      lease.release();
    }
  });
});

suite('RepositoryResolution — отмена захвата: снимки и откат', function () {
  this.timeout(15_000);
  let harness: Harness;
  setup(() => { harness = createHarness(); });
  teardown(() => { harness.dispose(); });

  function snapshotSubject(harness: Harness, content: string | Buffer = 'версия хранилища'): void {
    const rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
    const filePath = path.join(harness.configRoot, rel);
    fs.writeFileSync(filePath, content);
    const scope = must(resolveObjectScope(harness.configRoot, UNIT, harness.target, 'unit'));
    harness.repositoryService.snapshots.captureFromProject(harness.target, UNIT, scope, 'unit', []);
  }

  function unlockConflict(rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl'): RepositoryConflictInfo {
    const localPath = path.join(harness.configRoot, rel);
    return {
      path: rel,
      kind: 'conflict-write',
      localPath,
      repositoryPath: null,
      localHash: computeFileHash(localPath),
      repositoryHash: 'эталон-хранилища',
      baseHash: null,
      writable: false,
      options: ['replace', 'keep-local'],
    };
  }

  test('keep-local удаляет снимки штатно, файлы не меняет', async () => {
    snapshotSubject(harness);
    const localPath = path.join(harness.configRoot, 'Catalogs/Валюты/Ext/ObjectModule.bsl');
    fs.writeFileSync(localPath, 'локальная правка', 'utf-8');
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [unlockConflict()],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'keep-local' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(result.changedFiles, []);
    assert.strictEqual(result.conflicts.length, 1);
    assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), 'локальная правка');
    assert.strictEqual(harness.repositoryService.snapshots.readSnapshotInfo(harness.target, UNIT), undefined);
  });

  for (const resolution of ['rollback', 'replace'] as const) {
    test(`${resolution}: откат по снимку восстанавливает байты эталона, удаляет лишние файлы и снимки`, async () => {
      const rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
      const snapshotBytes = Buffer.from('\uFEFF// версия хранилища\r\n', 'utf-8');
      snapshotSubject(harness, snapshotBytes);
      const localPath = path.join(harness.configRoot, rel);
      fs.writeFileSync(localPath, 'локальная правка\n', 'utf-8');
      const extraRel = 'Catalogs/Валюты/Ext/Лишний.bsl';
      const extraPath = path.join(harness.configRoot, extraRel);
      fs.writeFileSync(extraPath, 'лишний', 'utf-8');
      const scopeKey = buildScopeKey('cf', harness.configRoot, '');
      saveHashCache(harness.workspaceRoot, {
        schemaVersion: 1, scopeKey, generatedAt: '', files: { [rel]: 'старый-хеш', [extraRel]: 'хеш-лишнего' },
      });
      const pending = writePending(harness, {
        operation: 'unlock',
        conflicts: [unlockConflict(rel)],
        payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
      });

      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: resolution },
        harness.services,
        baseDeps()
      );

      assert.strictEqual(result.outcome, 'done');
      assert.deepStrictEqual(fs.readFileSync(localPath), snapshotBytes);
      assert.strictEqual(fs.existsSync(extraPath), false);
      assert.ok(result.changedFiles.includes(localPath));
      assert.ok(result.changedFiles.includes(extraPath));
      assert.strictEqual(result.backups.length, 2);
      assert.strictEqual(
        fs.readFileSync(must(result.backups.find((item) => item.endsWith('ObjectModule.bsl'))), 'utf-8'),
        'локальная правка\n'
      );
      const cache = loadHashCache(harness.workspaceRoot, scopeKey);
      assert.strictEqual(cache.files[rel], computeFileHash(localPath));
      assert.strictEqual(cache.files[extraRel], undefined);
      assert.ok(harness.reloadCalls.length > 0);
      assert.strictEqual(harness.repositoryService.snapshots.readSnapshotInfo(harness.target, UNIT), undefined);
    });
  }

  test('rollback с конфликтом без localPath восстанавливает абсолютный путь по configRoot для подавления перечитывания', async () => {
    snapshotSubject(harness, 'версия хранилища');
    const rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
    const localPath = path.join(harness.configRoot, rel);
    fs.rmSync(localPath);
    const conflict: RepositoryConflictInfo = {
      path: rel,
      kind: 'conflict-delete',
      localPath: null,
      repositoryPath: null,
      localHash: null,
      repositoryHash: null,
      baseHash: null,
      writable: false,
      options: ['replace', 'keep-local'],
    };
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });

    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );

    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), 'версия хранилища');
    assert.ok(harness.suppressCalls.some((files) => files.includes(localPath)));
  });

  test('глубина снимка: tree учитывается при рекурсивной отмене, иначе unit', async () => {
    const rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
    for (const item of [
      { recursive: false, depth: 'tree' as const },
      { recursive: true, depth: 'tree' as const },
      { recursive: false, depth: 'unit' as const },
    ]) {
      const filePath = path.join(harness.configRoot, rel);
      fs.writeFileSync(filePath, 'эталон', 'utf-8');
      const scope = must(resolveObjectScope(harness.configRoot, UNIT, harness.target, 'unit'));
      harness.repositoryService.snapshots.captureFromDirectory(
        harness.target, UNIT, harness.configRoot, scope, [], item.depth, undefined
      );
      fs.writeFileSync(filePath, 'правка', 'utf-8');
      const pending = writePending(harness, {
        operation: 'unlock',
        recursive: item.recursive,
        conflicts: [unlockConflict(rel)],
        payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
      });
      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(result.outcome, 'done');
      assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), 'эталон');
    }
  });

  test('отсутствующий снимок и неопределённая область — failed без изменения файлов', async () => {
    const conflict = unlockConflict();
    const beforeContent = fs.readFileSync(must(conflict.localPath), 'utf-8');
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'failed');
    assert.match(result.warnings.join('\n'), /снимок/i);
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), beforeContent);

    const unknownSubject = 'Справочник.НетТакого';
    const dir = harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, unknownSubject);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 3, files: [], hashes: {}, depth: 'unit' }), 'utf-8');
    const second = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [unknownSubject], changedFiles: [] },
    });
    const noScope = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: second.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(noScope.outcome, 'failed');
    assert.match(noScope.warnings.join('\n'), /область файлов/);
  });

  test('снимок с файлом вне области сравнения игнорирует такой файл', async () => {
    snapshotSubject(harness);
    const rel = 'Catalogs/Валюты/Ext/ObjectModule.bsl';
    const localPath = path.join(harness.configRoot, rel);
    fs.writeFileSync(localPath, 'правка', 'utf-8');
    const manifestPath = path.join(harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, UNIT), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { files: string[]; hashes: Record<string, string> };
    const outside = 'Catalogs/Валюты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
    manifest.files.push(outside);
    manifest.hashes[outside] = 'вне-области';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf-8');
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [unlockConflict(rel)],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(fs.readFileSync(localPath, 'utf-8'), 'версия хранилища');
  });

  test('state-changed для отмены предлагает rollbackFiles и keep-local', async () => {
    snapshotSubject(harness);
    const conflict = unlockConflict();
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });
    fs.writeFileSync(must(conflict.localPath), 'изменено после решения', 'utf-8');
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'state-changed');
    assert.ok(result.decision);
    assert.deepStrictEqual(result.decision.options, ['rollbackFiles', 'keep-local']);
    assert.strictEqual(result.decision.data?.conflictDecisionId, undefined);
    assert.deepStrictEqual(result.decision.continueWith, {
      tool: 'onecdev_repository_unlock',
      arguments: { path: CATALOG },
    });
    assert.strictEqual(fs.readFileSync(must(conflict.localPath), 'utf-8'), 'изменено после решения');
  });

  test('ошибка удаления снимка — предупреждение, решение всё равно завершено', async () => {
    snapshotSubject(harness);
    const conflict = unlockConflict();
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });
    const snapshots = harness.repositoryService.snapshots as unknown as { discard: (...args: unknown[]) => void };
    const original = snapshots.discard;
    snapshots.discard = () => { throw new Error('EPERM'); };
    try {
      const result = await resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'keep-local' },
        harness.services,
        baseDeps()
      );
      assert.strictEqual(result.outcome, 'done');
      assert.match(result.warnings.join('\n'), /EPERM/);
    } finally {
      snapshots.discard = original;
    }
  });

  test('откат корневого снимка восстанавливает Configuration.xml и обновляет дерево структурно', async () => {
    const rootName = getRootLockName(harness.target);
    const rootScope = { kind: 'root' as const, fullName: rootName };
    const projectHashes = hashScopeFiles(harness.configRoot, rootScope);
    const snapshotDir = harness.repositoryService.snapshots.resolveSnapshotDir(harness.target, rootName);
    const storageContent = Buffer.from('\uFEFF<Конфигурация-хранилища/>\r\n', 'utf-8');
    const hashes: Record<string, string> = {};
    for (const rel of Object.keys(projectHashes)) {
      const source = path.join(harness.configRoot, rel);
      const destination = path.join(snapshotDir, 'files', rel);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      if (rel === 'Configuration.xml') {
        fs.writeFileSync(destination, storageContent);
      } else {
        fs.copyFileSync(source, destination);
      }
      hashes[rel] = computeFileHash(destination);
    }
    fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify({
      version: 3, files: Object.keys(hashes), hashes, depth: 'unit',
    }), 'utf-8');
    const conflict = unlockConflict('Configuration.xml');
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [rootName], changedFiles: [] },
    });
    const result = await resolveRepositoryPendingDecision(
      { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'rollback' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'done');
    assert.deepStrictEqual(fs.readFileSync(path.join(harness.configRoot, 'Configuration.xml')), storageContent);
    assert.ok(harness.reloadCalls.length > 0);
  });

  test('рекурсивная отмена корня с keep-local очищает корневой манифест', async () => {
    const rel = 'Catalogs/Валюты.xml';
    const conflict = unlockConflict(rel);
    harness.repositoryService.snapshots.captureRootManifest(harness.target);
    assert.ok(harness.repositoryService.snapshots.readRootManifestHashes(harness.target));
    const rootName = getRootLockName(harness.target);
    const pending = writePending(harness, {
      operation: 'unlock',
      recursive: true,
      path: 'Конфигурация',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [rootName], changedFiles: [] },
    });
    const result = await resolveRepositoryPendingDecision(
      { path: 'Конфигурация', conflictDecisionId: pending.id, conflictResolution: 'keep-local' },
      harness.services,
      baseDeps()
    );
    assert.strictEqual(result.outcome, 'done');
    assert.strictEqual(harness.repositoryService.snapshots.readRootManifestHashes(harness.target), undefined);
  });

  test('недопустимый выбор для отмены отклоняется; удалённый манифест не читается', async () => {
    const conflict = unlockConflict();
    const pending = writePending(harness, {
      operation: 'unlock',
      conflicts: [conflict],
      payload: { kind: 'rollback', snapshotSubjects: [UNIT], changedFiles: [] },
    });
    await assert.rejects(
      resolveRepositoryPendingDecision(
        { path: CATALOG, conflictDecisionId: pending.id, conflictResolution: 'compare' },
        harness.services,
        baseDeps()
      ),
      /Недопустимый выбор/
    );
    assert.strictEqual(readPendingRepositoryDecision(harness.workspaceRoot, pending.id, NOW)?.id, pending.id);
  });
});
