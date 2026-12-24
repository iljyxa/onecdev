import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { computeFileHash } from '../../infra/cache/HashCache';
import type { RepositoryConflictInfo } from '../../infra/repository/RepositoryConflictContract';
import {
  PENDING_DECISION_TTL_MS,
  discardPendingRepositoryDecision,
  isValidPendingDecisionId,
  readPendingDecisionApplication,
  readPendingDecisionResult,
  readPendingRepositoryDecision,
  recordPendingDecisionApplication,
  recordPendingDecisionResult,
  verifyPendingRepositoryDecision,
  writePendingRepositoryDecision,
  type PendingRepositoryDecision,
  type RepositoryResolutionResult,
} from '../../infra/repository/RepositoryPendingDecisions';
import { createTempDir, removeTempDir } from './support/tempDirectory';

const NOW = new Date('2024-01-01T00:00:00.000Z');

function makeWorkspace(): string {
  return createTempDir('v8-pending-decisions-');
}

function conflict(rel: string, overrides: Partial<RepositoryConflictInfo> = {}): RepositoryConflictInfo {
  return {
    path: rel,
    kind: 'conflict-write',
    localPath: path.join('/ws', 'src', 'cf', rel),
    repositoryPath: path.join('/ws', '.onecdev', 'repository', 'merge', 'scope', 'backup', 'repository', rel),
    localHash: 'local-hash',
    repositoryHash: 'repo-hash',
    baseHash: 'base-hash',
    writable: true,
    options: ['compare', 'replace', 'keep-local'],
    ...overrides,
  };
}

function pending(overrides: Partial<PendingRepositoryDecision> = {}): PendingRepositoryDecision {
  return {
    id: 'decision-1',
    operation: 'update',
    createdAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + PENDING_DECISION_TTL_MS).toISOString(),
    targetScopeKey: 'scope',
    path: 'Справочники.Контрагенты',
    objectLabel: 'Контрагенты',
    recursive: false,
    conflicts: [conflict('Catalogs/Контрагенты.xml')],
    payload: { kind: 'merge', backupDir: '/ws/backup', changedFiles: [] },
    ...overrides,
  };
}

const emptyResult: RepositoryResolutionResult = {
  outcome: 'done',
  changedFiles: [],
  conflicts: [],
  backups: [],
  warnings: [],
  messages: [],
};

suite('RepositoryPendingDecisions — манифест, результат и проверка хешей', () => {
  const cleanup: string[] = [];
  teardown(() => cleanup.splice(0).forEach((dir) => removeTempDir(dir)));

  test('запись и чтение манифеста; отсутствующий/битый/чужой id и истёкший манифест — undefined', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const decision = pending();
    writePendingRepositoryDecision(root, decision);

    assert.deepStrictEqual(readPendingRepositoryDecision(root, decision.id, NOW), decision);
    assert.strictEqual(readPendingRepositoryDecision(root, 'another-id', NOW), undefined);
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, new Date(NOW.getTime() + PENDING_DECISION_TTL_MS + 1)), undefined);

    const manifestPath = path.join(root, '.onecdev', 'repository', 'pending', decision.id, 'manifest.json');
    fs.writeFileSync(manifestPath, 'не json', 'utf-8');
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...decision, expiresAt: undefined }), 'utf-8');
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...decision, expiresAt: decision.expiresAt, id: 'other' }), 'utf-8');
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
    fs.writeFileSync(manifestPath, 'null', 'utf-8');
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
    fs.writeFileSync(manifestPath, '"строка"', 'utf-8');
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
  });

  test('результат и отметка применения сохраняются, читаются и различают выбор', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const decision = pending();
    writePendingRepositoryDecision(root, decision);
    const result = { ...emptyResult, outcome: 'done' as const, messages: ['готово'] };
    recordPendingDecisionResult(root, decision.id, result);

    assert.deepStrictEqual(readPendingDecisionResult(root, decision.id), result);
    assert.strictEqual(readPendingDecisionApplication(root, decision.id), undefined);

    recordPendingDecisionApplication(root, decision.id, 'replace', result);
    assert.deepStrictEqual(readPendingDecisionApplication(root, decision.id), { resolution: 'replace', result });
    assert.deepStrictEqual(readPendingDecisionResult(root, decision.id), result);

    discardPendingRepositoryDecision(root, decision.id);
    assert.strictEqual(readPendingRepositoryDecision(root, decision.id, NOW), undefined);
    assert.strictEqual(readPendingDecisionResult(root, decision.id), undefined);
    assert.strictEqual(readPendingDecisionApplication(root, decision.id), undefined);
  });

  test('readPendingDecisionResult/Application возвращают undefined для повреждённых файлов', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const decision = pending();
    writePendingRepositoryDecision(root, decision);
    const dir = path.join(root, '.onecdev', 'repository', 'pending', decision.id);
    fs.writeFileSync(path.join(dir, 'result.json'), '[]', 'utf-8');
    assert.strictEqual(readPendingDecisionResult(root, decision.id), undefined);
    fs.writeFileSync(path.join(dir, 'result.json'), '{}', 'utf-8');
    assert.strictEqual(readPendingDecisionResult(root, decision.id), undefined);
    fs.writeFileSync(path.join(dir, 'application.json'), '{}', 'utf-8');
    assert.strictEqual(readPendingDecisionApplication(root, decision.id), undefined);
    fs.writeFileSync(path.join(dir, 'application.json'), JSON.stringify({ resolution: 'replace' }), 'utf-8');
    assert.strictEqual(readPendingDecisionApplication(root, decision.id), undefined);
  });

  test('проверка хешей: совпадение — ok, изменение/удаление/появление локального файла — changed с актуальными хешами', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const configRoot = path.join(root, 'src', 'cf');
    const rel = 'Catalogs/Контрагенты.xml';
    const localPath = path.join(configRoot, rel);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, 'локальная версия', 'utf-8');
    const unchanged = pending({
      conflicts: [conflict(rel, { localPath, localHash: computeFileHash(localPath) })],
    });
    assert.deepStrictEqual(verifyPendingRepositoryDecision(root, unchanged), { ok: true });

    fs.writeFileSync(localPath, 'изменённая версия', 'utf-8');
    const modified = verifyPendingRepositoryDecision(root, unchanged);
    assert.strictEqual(modified.ok, false);
    assert.ok(!modified.ok);
    assert.deepStrictEqual(modified.changed, [rel]);
    assert.strictEqual(modified.conflicts[0].localHash, computeFileHash(localPath));
    assert.strictEqual(modified.conflicts[0].localPath, localPath);

    fs.rmSync(localPath);
    const deleted = verifyPendingRepositoryDecision(root, pending({
      conflicts: [conflict(rel, { localPath, localHash: 'ожидался-другой-хеш' })],
    }));
    assert.ok(!deleted.ok);
    assert.strictEqual(deleted.conflicts[0].localHash, null);
    assert.strictEqual(deleted.conflicts[0].localPath, null);
  });

  test('проверка хешей: файл с localHash:null появился локально при известном корне конфигурации', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const configRoot = path.join(root, 'src', 'cf');
    const existingRel = 'Catalogs/Существующий.xml';
    const existingLocal = path.join(configRoot, existingRel);
    fs.mkdirSync(path.dirname(existingLocal), { recursive: true });
    fs.writeFileSync(existingLocal, 'есть', 'utf-8');
    const appearedRel = 'Catalogs/Новый.xml';
    const appearedLocal = path.join(configRoot, appearedRel);
    fs.writeFileSync(appearedLocal, 'появился', 'utf-8');
    const decision = pending({
      conflicts: [
        conflict(existingRel, { localPath: existingLocal, localHash: computeFileHash(existingLocal) }),
        conflict(appearedRel, { kind: 'conflict-write', localPath: null, localHash: null, repositoryHash: 'repo' }),
      ],
    });
    const result = verifyPendingRepositoryDecision(root, decision);
    assert.ok(!result.ok);
    assert.deepStrictEqual(result.changed, [appearedRel]);
    assert.strictEqual(result.conflicts[0].localHash, computeFileHash(appearedLocal));
  });

  test('проверка хешей: при configRoot появление файла с localPath:null/localHash:null — changed', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const configRoot = path.join(root, 'src', 'cf');
    const rel = 'Catalogs/Новый.xml';
    const localPath = path.join(configRoot, rel);
    const decision = pending({
      configRoot,
      conflicts: [conflict(rel, { localPath: null, localHash: null, repositoryHash: 'repo' })],
    });
    assert.deepStrictEqual(verifyPendingRepositoryDecision(root, decision), { ok: true });

    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, 'появился', 'utf-8');
    const appeared = verifyPendingRepositoryDecision(root, decision);
    assert.ok(!appeared.ok);
    assert.deepStrictEqual(appeared.changed, [rel]);
    assert.strictEqual(appeared.conflicts[0].localPath, localPath);
    assert.strictEqual(appeared.conflicts[0].localHash, computeFileHash(localPath));
  });

  test('проверка хешей: legacy-манифест без configRoot использует переданный корень конфигурации', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    const configRoot = path.join(root, 'src', 'cf');
    const rel = 'Catalogs/Новый.xml';
    const localPath = path.join(configRoot, rel);
    const decision = pending({
      conflicts: [conflict(rel, { localPath: null, localHash: null, repositoryHash: 'repo' })],
    });
    assert.deepStrictEqual(verifyPendingRepositoryDecision(root, decision), { ok: true });
    assert.deepStrictEqual(verifyPendingRepositoryDecision(root, decision, configRoot), { ok: true });

    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, 'появился', 'utf-8');
    assert.deepStrictEqual(verifyPendingRepositoryDecision(root, decision), { ok: true });
    const appeared = verifyPendingRepositoryDecision(root, decision, configRoot);
    assert.ok(!appeared.ok);
    assert.deepStrictEqual(appeared.changed, [rel]);
    assert.strictEqual(appeared.conflicts[0].localPath, localPath);
  });

  test('недопустимый id (traversal и абсолютный путь) отклоняется до пути к каталогу решения', () => {
    const root = makeWorkspace();
    cleanup.push(root);
    for (const id of ['../outside', '..', 'a/b', 'a\\b', '/abs', 'C:\\abs', 'C:abs', '']) {
      assert.strictEqual(isValidPendingDecisionId(id), false, id);
      assert.throws(() => readPendingRepositoryDecision(root, id, NOW), /Недопустимый идентификатор/);
      assert.throws(() => discardPendingRepositoryDecision(root, id), /Недопустимый идентификатор/);
    }
    assert.strictEqual(isValidPendingDecisionId('decision-1'), true);
    assert.throws(
      () => writePendingRepositoryDecision(root, pending({ id: '../escape' })),
      /Недопустимый идентификатор/
    );
  });
});
