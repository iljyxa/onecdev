import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { buildHashSnapshot, buildScopeKey, computeFileHash, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { applyRepositoryMerge } from '../../infra/repository/RepositoryMergeApplier';
import type { MergePlanEntry } from '../../infra/repository/RepositoryMergePlanner';
import { buildRepositoryScopeKey } from '../../infra/repository/RepositoryLockState';
import { RepositoryService, type RepositoryTarget } from '../../infra/repository/RepositoryService';
import { createFullUpdateMetrics } from '../../infra/repository/RepositoryFullUpdateMetrics';
import {
  buildPendingRepositoryDir,
  discardFullUpdatePending,
  FULL_UPDATE_PENDING_TTL_MS,
  loadFullUpdatePending,
  loadPendingConflictPlan,
  pruneFullUpdatePending,
  saveFullUpdatePending,
  verifyFullUpdatePendingFreshness,
  type FullUpdatePendingRecord,
} from '../../infra/repository/RepositoryFullUpdatePending';
import { planRepositoryFullUpdate, type FullUpdatePlanResult } from '../../infra/repository/RepositoryFullUpdatePlan';
import { getRepositoryPendingDir } from '../../infra/repository/RepositoryTempCleanup';
import { bumpConfigDumpInfoVersion } from './support/configDumpInfoFixture';

const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const NOW = new Date('2030-01-01T00:00:00.000Z');
const NOW_MS = NOW.getTime();
const HOUR = 60 * 60 * 1000;
const REL_MOD = 'Catalogs/Валюты.xml';
const REL_DEL = 'Catalogs/Валюты/Ext/Help.xml';
const REL_ADD = 'Catalogs/Валюты/Ext/Локальный.bsl';
const REL_BIN = 'Ext/ParentConfigurations.bin';
const REL_DIRTY = 'Catalogs/Валюты/Ext/ObjectModule.bsl';

function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => { map.set(key, value); return Promise.resolve(); },
    delete: (key: string) => { map.delete(key); return Promise.resolve(); },
  };
}

const createdRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdRoots.push(dir);
  return dir;
}

teardown(() => {
  createdRoots.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function makeWorkspace(): {
  workspaceRoot: string;
  configRoot: string;
  target: RepositoryTarget;
  scopeKey: string;
} {
  const workspaceRoot = makeTempDir('v8-pending-ws-');
  const configRoot = path.join(workspaceRoot, 'src', 'cf');
  fs.mkdirSync(path.dirname(configRoot), { recursive: true });
  fs.cpSync(EXAMPLE_CF, configRoot, { recursive: true });
  const service = new RepositoryService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));
  const target = service.resolveTargetByConfigRoot(configRoot);
  assert.ok(target);
  const scopeKey = buildScopeKey(target.configKind, target.configRoot, target.extensionName ?? '');
  saveHashCache(workspaceRoot, buildHashSnapshot(scopeKey, configRoot));
  return { workspaceRoot, configRoot, target, scopeKey };
}

function makeDump(mutate?: (dir: string) => void): string {
  const dir = makeTempDir('v8-pending-dump-');
  fs.cpSync(EXAMPLE_CF, dir, { recursive: true });
  mutate?.(dir);
  return dir;
}

interface PendingFixture {
  workspaceRoot: string;
  configRoot: string;
  target: RepositoryTarget;
  scopeKey: string;
  dumpDir: string;
  plan: FullUpdatePlanResult;
  record: FullUpdatePendingRecord;
}

async function createPendingFixture(): Promise<PendingFixture> {
  const workspace = makeWorkspace();
  const { workspaceRoot, configRoot, target, scopeKey } = workspace;
  fs.appendFileSync(path.join(configRoot, REL_MOD), '\n<!-- Локальная правка -->', 'utf-8');
  fs.writeFileSync(path.join(configRoot, REL_ADD), '// добавлен локально\r\n', 'utf-8');
  fs.rmSync(path.join(configRoot, REL_DEL), { force: true });
  fs.appendFileSync(path.join(configRoot, REL_BIN), Buffer.from([1, 2, 3]));
  fs.appendFileSync(path.join(configRoot, REL_DIRTY), '\n// локальная правка\r\n', 'utf-8');
  const dumpDir = makeDump((dir) => {
    fs.appendFileSync(path.join(dir, REL_MOD), '\n<!-- Версия хранилища -->', 'utf-8');
    fs.appendFileSync(path.join(dir, REL_DEL), '\n<!-- Версия хранилища -->', 'utf-8');
    fs.appendFileSync(path.join(dir, REL_BIN), Buffer.from([4, 5, 6]));
    fs.appendFileSync(path.join(dir, REL_DIRTY), '\n// версия хранилища\r\n', 'utf-8');
    const infoPath = path.join(dir, 'ConfigDumpInfo.xml');
    fs.writeFileSync(infoPath, bumpConfigDumpInfoVersion(fs.readFileSync(infoPath, 'utf-8'), 'Catalog.Валюты', 'versions-pending'), 'utf-8');
  });
  const baseHashes = loadHashCache(workspaceRoot, scopeKey).files;
  const plan = await planRepositoryFullUpdate({
    target,
    configRoot,
    dumpDir,
    baseHashes,
    dirtyRelativePaths: [REL_MOD],
    now: () => NOW_MS,
  });
  assert.ok(plan.plan.conflicts.length >= 4, 'предпосылка: конфликты модификации, добавления, удаления и двоичного файла');
  const record = saveFullUpdatePending(
    workspaceRoot,
    target,
    plan,
    plan.plan.conflicts,
    dumpDir,
    [REL_MOD],
    () => NOW
  );
  return { workspaceRoot, configRoot, target, scopeKey, dumpDir, plan, record };
}

function pendingJsonPath(workspaceRoot: string, target: RepositoryTarget, id: string): string {
  return path.join(path.dirname(buildPendingRepositoryDir(workspaceRoot, target, id)), 'pending.json');
}

function writePendingFile(root: string, scope: string, id: string, content: string): string {
  const dir = path.join(root, scope, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pending.json'), content, 'utf-8');
  return dir;
}

function copyRecord(record: FullUpdatePendingRecord, patch: Partial<FullUpdatePendingRecord>): FullUpdatePendingRecord {
  return { ...record, ...patch };
}

function expectStale(
  result: ReturnType<typeof verifyFullUpdatePendingFreshness>
): { reasons: string[]; dirtyConflicts: string[] } {
  if (result.fresh) {
    assert.fail('ожидалась устаревшая pending-сессия');
  }
  return { reasons: result.reasons, dirtyConflicts: result.dirtyConflicts };
}

suite('RepositoryFullUpdatePending — сохранение, раскладка и загрузка', () => {
  test('pending сохраняется атомарно: копии конфликтных версий, guardHashes, записи без копии', async () => {
    const fixture = await createPendingFixture();
    const { workspaceRoot, configRoot, target, scopeKey, dumpDir, plan, record } = fixture;

    assert.strictEqual(record.schemaVersion, 1);
    assert.match(record.id, /^[A-Za-z0-9-]+$/);
    assert.strictEqual(record.createdAt, NOW.toISOString());
    assert.strictEqual(record.scopeKey, buildRepositoryScopeKey(target));
    assert.strictEqual(record.target.configRoot, target.configRoot);
    assert.strictEqual(record.target.configKind, target.configKind);

    const entries = new Map(record.entries.map((entry) => [entry.rel, entry]));
    const mod = entries.get(REL_MOD);
    assert.ok(mod);
    assert.strictEqual(mod.kind, 'modified');
    assert.strictEqual(mod.dirty, true);
    assert.strictEqual(mod.hasBaseline, true);
    assert.strictEqual(mod.binary, false);
    assert.strictEqual(mod.localHash, computeFileHash(path.join(configRoot, REL_MOD)));
    assert.strictEqual(mod.repositoryHash, computeFileHash(path.join(dumpDir, REL_MOD)));
    assert.ok(mod.baseHash);

    const added = entries.get(REL_ADD);
    assert.ok(added);
    assert.strictEqual(added.kind, 'added');
    assert.strictEqual(added.repositoryHash, null);
    assert.strictEqual(added.baseHash, null);
    assert.strictEqual(added.hasBaseline, false);

    const deleted = entries.get(REL_DEL);
    assert.ok(deleted);
    assert.strictEqual(deleted.kind, 'deleted');
    assert.strictEqual(deleted.localHash, null);
    assert.ok(deleted.repositoryHash);

    const binary = entries.get(REL_BIN);
    assert.ok(binary);
    assert.strictEqual(binary.binary, true);

    const repositoryDir = buildPendingRepositoryDir(workspaceRoot, target, record.id);
    assert.strictEqual(
      repositoryDir,
      path.join(getRepositoryPendingDir(workspaceRoot), buildRepositoryScopeKey(target), record.id, 'repository')
    );
    assert.strictEqual(record.scopeKey, buildRepositoryScopeKey(target));
    assert.ok(scopeKey);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(repositoryDir, REL_MOD)),
      fs.readFileSync(path.join(dumpDir, REL_MOD))
    );
    assert.deepStrictEqual(
      fs.readFileSync(path.join(repositoryDir, REL_DEL)),
      fs.readFileSync(path.join(dumpDir, REL_DEL))
    );
    assert.strictEqual(fs.existsSync(path.join(repositoryDir, REL_ADD)), false, 'для conflict-delete копии быть не должно');

    assert.strictEqual(record.guardHashes[REL_MOD], mod.localHash);
    assert.strictEqual(record.guardHashes[REL_DEL], null);
    assert.strictEqual(
      record.guardHashes['Configuration.xml'],
      computeFileHash(path.join(configRoot, 'Configuration.xml'))
    );
    assert.strictEqual(
      record.guardHashes['ConfigDumpInfo.xml'],
      computeFileHash(path.join(configRoot, 'ConfigDumpInfo.xml'))
    );

    const jsonPath = pendingJsonPath(workspaceRoot, target, record.id);
    assert.ok(fs.existsSync(jsonPath));
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as FullUpdatePendingRecord;
    assert.strictEqual(parsed.id, record.id);
    const sessionEntries = fs.readdirSync(path.dirname(jsonPath));
    assert.ok(!sessionEntries.some((name) => name.endsWith('.tmp')), 'атомарная запись не оставляет временных файлов');

    const loaded = loadFullUpdatePending(workspaceRoot, target, record.id);
    assert.ok(loaded);
    assert.strictEqual(loaded.id, record.id);
    assert.strictEqual(loaded.createdAt, record.createdAt);
    assert.strictEqual(loaded.scopeKey, record.scopeKey);
    assert.strictEqual(loaded.target.configRoot, record.target.configRoot);
    assert.deepStrictEqual(loaded.guardHashes, record.guardHashes);
    assert.strictEqual(loaded.entries.length, record.entries.length);

    const { plan: conflictPlan, dumpDir: pendingDumpDir } = loadPendingConflictPlan(workspaceRoot, loaded);
    assert.strictEqual(pendingDumpDir, repositoryDir);
    assert.strictEqual(conflictPlan.hasConflicts, true);
    assert.strictEqual(conflictPlan.conflicts.length, loaded.entries.length);
    const byRel = new Map(conflictPlan.entries.map((entry) => [entry.rel, entry]));
    assert.strictEqual(byRel.get(REL_MOD)?.action, 'conflict-write');
    assert.strictEqual(byRel.get(REL_DEL)?.action, 'conflict-write');
    assert.strictEqual(byRel.get(REL_ADD)?.action, 'conflict-delete');
    assert.deepStrictEqual(conflictPlan.silent, []);
    assert.ok(plan.dumpHashes);
    assert.strictEqual(loadPendingConflictPlan(workspaceRoot, copyRecord(loaded, { entries: [] })).plan.hasConflicts, false);
  });

  test('после удаления полного dump-каталога решение применяется из копий pending', async () => {
    const fixture = await createPendingFixture();
    const { workspaceRoot, configRoot, target, dumpDir, record } = fixture;
    const { plan, dumpDir: pendingDumpDir } = loadPendingConflictPlan(workspaceRoot, record);
    fs.rmSync(dumpDir, { recursive: true, force: true });
    const backupDir = makeTempDir('v8-pending-backup-');

    const merge = applyRepositoryMerge({
      projectRoot: workspaceRoot,
      target,
      dumpDir: pendingDumpDir,
      plan,
      choice: 'replace',
      backupDir,
      patchHashes: () => undefined,
      beforeWrite: () => undefined,
    });

    assert.ok(merge.writtenFiles.includes(path.join(configRoot, REL_MOD)));
    assert.ok(merge.writtenFiles.includes(path.join(configRoot, REL_DEL)));
    assert.ok(merge.deletedFiles.includes(path.join(configRoot, REL_ADD)));
    assert.ok(fs.existsSync(path.join(configRoot, REL_DEL)));
    assert.ok(fs.readFileSync(path.join(configRoot, REL_MOD), 'utf-8').endsWith('<!-- Версия хранилища -->'));
  });

  test('новый pending той же цели инвалидирует старую сессию', async () => {
    const fixture = await createPendingFixture();
    const { workspaceRoot, target, plan, dumpDir } = fixture;
    const firstDir = path.dirname(buildPendingRepositoryDir(workspaceRoot, target, fixture.record.id));
    const second = saveFullUpdatePending(
      workspaceRoot,
      target,
      plan,
      plan.plan.conflicts,
      dumpDir,
      [REL_MOD],
      () => new Date(NOW.getTime() + 1000)
    );

    assert.strictEqual(fs.existsSync(firstDir), false);
    assert.strictEqual(loadFullUpdatePending(workspaceRoot, target, fixture.record.id), undefined);
    assert.ok(fs.existsSync(path.dirname(buildPendingRepositoryDir(workspaceRoot, target, second.id))));
  });

  test('dumpRel и отсутствующие корневые файлы сохраняются в pending', () => {
    const workspace = makeWorkspace();
    const { workspaceRoot, configRoot, target } = workspace;
    const dumpDir = makeTempDir('v8-pending-dump-');
    const dumpRel = 'Catalogs/Валюты-старое.xml';
    fs.mkdirSync(path.join(dumpDir, 'Catalogs'), { recursive: true });
    fs.writeFileSync(path.join(dumpDir, dumpRel), '<dump/>', 'utf-8');
    fs.rmSync(path.join(configRoot, 'ConfigDumpInfo.xml'), { force: true });
    const localPath = path.join(configRoot, REL_MOD);
    const dumpHash = computeFileHash(path.join(dumpDir, dumpRel));
    const entry: MergePlanEntry = {
      rel: REL_MOD,
      dumpRel,
      repositoryHash: dumpHash,
      localHash: computeFileHash(localPath),
      baseHash: null,
      action: 'conflict-write',
    };
    const plan: FullUpdatePlanResult = {
      plan: { entries: [entry], conflicts: [entry], silent: [], skipped: [], hasConflicts: true },
      dumpHashes: { [dumpRel]: dumpHash },
      localEntries: {},
      dumpRelByProjectRel: { [REL_MOD]: dumpRel },
      configDumpInfoSource: null,
      configDumpInfoChanged: false,
      hasReliableBaseline: false,
      metrics: createFullUpdateMetrics(),
    };

    const record = saveFullUpdatePending(workspaceRoot, target, plan, [entry], dumpDir, [], () => NOW);

    assert.strictEqual(record.entries[0].dumpRel, dumpRel);
    assert.strictEqual(record.guardHashes['ConfigDumpInfo.xml'], null);
    assert.ok(record.guardHashes['Configuration.xml']);
    const copyPath = path.join(buildPendingRepositoryDir(workspaceRoot, target, record.id), REL_MOD);
    assert.strictEqual(fs.readFileSync(copyPath, 'utf-8'), '<dump/>');
  });

  test('loadFullUpdatePending: отсутствует, небезопасный id, другой target, битый контракт', async () => {
    const fixture = await createPendingFixture();
    const { workspaceRoot, target, record } = fixture;
    const jsonPath = pendingJsonPath(workspaceRoot, target, record.id);

    assert.strictEqual(loadFullUpdatePending(workspaceRoot, target, 'нет-такого'), undefined);
    assert.strictEqual(loadFullUpdatePending(workspaceRoot, target, '../чужой'), undefined);
    const otherTarget: RepositoryTarget = { ...target, configRoot: path.join(path.dirname(target.configRoot), 'other') };
    assert.strictEqual(loadFullUpdatePending(workspaceRoot, otherTarget, record.id), undefined);

    const original = fs.readFileSync(jsonPath, 'utf-8');
    const malformed: string[] = [
      '{не json',
      'null',
      '[]',
      '"строка"',
      JSON.stringify({ ...JSON.parse(original) as object, schemaVersion: 2 }),
      JSON.stringify({ ...JSON.parse(original) as object, id: 'другой' }),
      JSON.stringify({ ...JSON.parse(original) as object, scopeKey: 'другой' }),
      JSON.stringify({ ...JSON.parse(original) as object, id: 5 }),
      JSON.stringify({ ...JSON.parse(original) as object, scopeKey: 5 }),
      JSON.stringify({ ...JSON.parse(original) as object, createdAt: 5 }),
      JSON.stringify({ ...JSON.parse(original) as object, target: null }),
      JSON.stringify({ ...JSON.parse(original) as object, entries: {} }),
      JSON.stringify({ ...JSON.parse(original) as object, guardHashes: [] }),
      JSON.stringify({ ...JSON.parse(original) as object, target: { ...record.target, configRoot: 'x' } }),
      JSON.stringify({ ...JSON.parse(original) as object, target: { configRoot: 5 } }),
    ];
    for (const bad of malformed) {
      fs.writeFileSync(jsonPath, bad, 'utf-8');
      assert.strictEqual(loadFullUpdatePending(workspaceRoot, target, record.id), undefined, bad);
    }
    fs.writeFileSync(jsonPath, original, 'utf-8');
    assert.ok(loadFullUpdatePending(workspaceRoot, target, record.id));
  });
});

suite('RepositoryFullUpdatePending — проверка свежести', () => {
  test('свежая сессия, TTL, будущая метка, некорректная дата', async () => {
    const { workspaceRoot, record } = await createPendingFixture();
    const verify = (r: FullUpdatePendingRecord, offsetMs: number) =>
      verifyFullUpdatePendingFreshness(workspaceRoot, r, [], () => new Date(NOW_MS + offsetMs));

    assert.deepStrictEqual(verify(record, 0), { fresh: true });
    assert.deepStrictEqual(verify(record, FULL_UPDATE_PENDING_TTL_MS), { fresh: true });
    const expired = expectStale(verify(record, FULL_UPDATE_PENDING_TTL_MS + 1));
    assert.ok(expired.reasons.some((reason) => /истёк/i.test(reason)));
    assert.deepStrictEqual(expired.dirtyConflicts, []);
    assert.deepStrictEqual(verify(copyRecord(record, { createdAt: new Date(NOW_MS + HOUR).toISOString() }), 0), { fresh: true });
    expectStale(verify(copyRecord(record, { createdAt: 'не дата' }), 0));
  });

  test('изменение, удаление и появление конфликтных файлов делает сессию устаревшей', async () => {
    const { workspaceRoot, configRoot, record } = await createPendingFixture();

    fs.appendFileSync(path.join(configRoot, REL_MOD), '\n<!-- правка после pending -->', 'utf-8');
    const changed = expectStale(verifyFullUpdatePendingFreshness(workspaceRoot, record, [], () => new Date(NOW_MS)));
    assert.ok(changed.reasons.some((reason) => reason.includes(REL_MOD)));

    const fixtureDeleted = await createPendingFixture();
    fs.rmSync(path.join(fixtureDeleted.configRoot, REL_MOD), { force: true });
    const deleted = expectStale(
      verifyFullUpdatePendingFreshness(fixtureDeleted.workspaceRoot, fixtureDeleted.record, [], () => new Date(NOW_MS))
    );
    assert.ok(deleted.reasons.some((reason) => reason.includes(REL_MOD)));

    const fixtureAppeared = await createPendingFixture();
    assert.strictEqual(fixtureAppeared.record.guardHashes[REL_DEL], null);
    fs.writeFileSync(path.join(fixtureAppeared.configRoot, REL_DEL), '<!-- появился -->', 'utf-8');
    const appeared = expectStale(
      verifyFullUpdatePendingFreshness(fixtureAppeared.workspaceRoot, fixtureAppeared.record, [], () => new Date(NOW_MS))
    );
    assert.ok(appeared.reasons.some((reason) => reason.includes(REL_DEL)));
  });

  test('изменение Configuration.xml и ConfigDumpInfo.xml блокирует продолжение', async () => {
    for (const rel of ['Configuration.xml', 'ConfigDumpInfo.xml']) {
      const { workspaceRoot, configRoot, record } = await createPendingFixture();
      fs.appendFileSync(path.join(configRoot, rel), '\n<!-- правка -->', 'utf-8');
      const result = expectStale(verifyFullUpdatePendingFreshness(workspaceRoot, record, [], () => new Date(NOW_MS)));
      assert.ok(result.reasons.some((reason) => reason.includes(rel)), rel);
    }
  });

  test('отсутствующая или повреждённая копия выгрузки делает сессию устаревшей', async () => {
    const missing = await createPendingFixture();
    const missingCopy = path.join(buildPendingRepositoryDir(missing.workspaceRoot, missing.target, missing.record.id), REL_MOD);
    fs.rmSync(missingCopy, { force: true });
    const missingResult = expectStale(
      verifyFullUpdatePendingFreshness(missing.workspaceRoot, missing.record, [], () => new Date(NOW_MS))
    );
    assert.ok(missingResult.reasons.some((reason) => reason.includes(REL_MOD)));

    const corrupt = await createPendingFixture();
    const corruptCopy = path.join(buildPendingRepositoryDir(corrupt.workspaceRoot, corrupt.target, corrupt.record.id), REL_MOD);
    fs.writeFileSync(corruptCopy, 'повреждено', 'utf-8');
    const corruptResult = expectStale(
      verifyFullUpdatePendingFreshness(corrupt.workspaceRoot, corrupt.record, [], () => new Date(NOW_MS))
    );
    assert.ok(corruptResult.reasons.some((reason) => reason.includes(REL_MOD)));
  });

  test('dirty-конфликты возвращаются отдельно, контракт и цель проверяются', async () => {
    const { workspaceRoot, configRoot, record } = await createPendingFixture();
    const dirtyConflict = verifyFullUpdatePendingFreshness(
      workspaceRoot,
      record,
      [path.join(configRoot, REL_MOD)],
      () => new Date(NOW_MS)
    );
    assert.deepStrictEqual(dirtyConflict, { fresh: false, reasons: [], dirtyConflicts: [REL_MOD] });

    const dirtyOther = verifyFullUpdatePendingFreshness(
      workspaceRoot,
      record,
      [path.join(configRoot, 'Catalogs/Банки.xml')],
      () => new Date(NOW_MS)
    );
    assert.deepStrictEqual(dirtyOther, { fresh: true });

    const badContract = expectStale(verifyFullUpdatePendingFreshness(
      workspaceRoot,
      copyRecord(record, { schemaVersion: 2 as 1 }),
      [],
      () => new Date(NOW_MS)
    ));
    assert.ok(badContract.reasons.some((reason) => /формат/i.test(reason)));

    const badScope = expectStale(verifyFullUpdatePendingFreshness(
      workspaceRoot,
      copyRecord(record, { scopeKey: 'другая-цель' }),
      [],
      () => new Date(NOW_MS)
    ));
    assert.ok(badScope.reasons.some((reason) => /цел/i.test(reason)));
  });
});

suite('RepositoryFullUpdatePending — удаление и очистка', () => {
  test('discardFullUpdatePending удаляет сессию, повтор и небезопасный id безопасны', async () => {
    const { workspaceRoot, target, record } = await createPendingFixture();
    const sessionDir = path.dirname(buildPendingRepositoryDir(workspaceRoot, target, record.id));

    discardFullUpdatePending(workspaceRoot, target, '../чужой');
    assert.ok(fs.existsSync(sessionDir));
    discardFullUpdatePending(workspaceRoot, target, record.id);
    assert.strictEqual(fs.existsSync(sessionDir), false);
    discardFullUpdatePending(workspaceRoot, target, record.id);
    assert.strictEqual(loadFullUpdatePending(workspaceRoot, target, record.id), undefined);
  });

  test('pruneFullUpdatePending: возраст, метки из будущего, пустые каталоги, пользовательский TTL', () => {
    const workspaceRoot = makeTempDir('v8-pending-prune-');
    const root = getRepositoryPendingDir(workspaceRoot);
    assert.deepStrictEqual(pruneFullUpdatePending(workspaceRoot, NOW), []);

    const oldA = writePendingFile(root, 'scopeA', 'old-a', JSON.stringify({ createdAt: new Date(NOW_MS - FULL_UPDATE_PENDING_TTL_MS - 1).toISOString() }));
    const freshA = writePendingFile(root, 'scopeA', 'fresh-a', JSON.stringify({ createdAt: new Date(NOW_MS - FULL_UPDATE_PENDING_TTL_MS).toISOString() }));
    const futureA = writePendingFile(root, 'scopeA', 'future-a', JSON.stringify({ createdAt: new Date(NOW_MS + HOUR).toISOString() }));
    const oldB = writePendingFile(root, 'scopeB', 'old-b', JSON.stringify({ createdAt: new Date(NOW_MS - 2 * FULL_UPDATE_PENDING_TTL_MS).toISOString() }));

    const removed = pruneFullUpdatePending(workspaceRoot, NOW);

    assert.deepStrictEqual([...removed].sort(), [oldA, oldB].sort());
    assert.strictEqual(fs.existsSync(oldA), false);
    assert.ok(fs.existsSync(freshA));
    assert.ok(fs.existsSync(futureA));
    assert.strictEqual(fs.existsSync(oldB), false);
    assert.strictEqual(fs.existsSync(path.join(root, 'scopeB')), false, 'опустевший scope удаляется');
    assert.ok(fs.existsSync(path.join(root, 'scopeA')));

    const customOld = writePendingFile(root, 'scopeC', 'old-c', JSON.stringify({ createdAt: new Date(NOW_MS - 2 * HOUR).toISOString() }));
    const customFresh = writePendingFile(root, 'scopeC', 'fresh-c', JSON.stringify({ createdAt: new Date(NOW_MS - 30 * 60 * 1000).toISOString() }));
    assert.deepStrictEqual([...pruneFullUpdatePending(workspaceRoot, NOW, HOUR)].sort(), [freshA, customOld].sort());
    assert.ok(fs.existsSync(customFresh));
    assert.ok(fs.existsSync(futureA));
  });

  test('pruneFullUpdatePending пропускает нечитаемые и некорректные записи, не срывая очистку остальных', () => {
    const workspaceRoot = makeTempDir('v8-pending-prune-bad-');
    const root = getRepositoryPendingDir(workspaceRoot);
    const badJson = writePendingFile(root, 'scope', 'bad-json', '{не json');
    const badShape = writePendingFile(root, 'scope', 'bad-shape', 'null');
    const noDate = writePendingFile(root, 'scope', 'no-date', '{}');
    const badDate = writePendingFile(root, 'scope', 'bad-date', JSON.stringify({ createdAt: 'не дата' }));
    const readErrorDir = path.join(root, 'scope', 'dir-instead-json');
    fs.mkdirSync(path.join(readErrorDir, 'pending.json'), { recursive: true });
    const expired = writePendingFile(root, 'scope', 'expired', JSON.stringify({ createdAt: new Date(NOW_MS - FULL_UPDATE_PENDING_TTL_MS - 1).toISOString() }));
    fs.writeFileSync(path.join(root, 'scope', 'file.txt'), 'не каталог', 'utf-8');
    fs.writeFileSync(path.join(root, 'stray.txt'), 'не каталог', 'utf-8');
    fs.mkdirSync(path.join(root, 'empty-scope'), { recursive: true });

    const removed = pruneFullUpdatePending(workspaceRoot, NOW);

    assert.deepStrictEqual(removed, [expired]);
    for (const kept of [badJson, badShape, noDate, badDate, readErrorDir]) {
      assert.ok(fs.existsSync(kept), kept);
    }
    assert.strictEqual(fs.existsSync(path.join(root, 'empty-scope')), false);
  });
});
