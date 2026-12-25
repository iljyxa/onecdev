import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import type { SecretStore } from '../../infra/ai/AiSecretStorage';
import { buildMergeBackupDir } from '../../infra/repository/RepositoryMergeApplier';
import { pruneFullUpdatePending } from '../../infra/repository/RepositoryFullUpdatePending';
import { RepositoryService } from '../../infra/repository/RepositoryService';
import {
  DEFAULT_MERGE_BACKUP_RETENTION,
  disposeOnError,
  disposeOnErrorAsync,
  getRepositoryMergeRoot,
  getRepositoryObjectsDir,
  getRepositoryPendingDir,
  getRepositoryPendingRoot,
  pruneMergeBackups,
  prunePendingDecisions,
  OBJECTS_FILE_MAX_AGE_MS,
  pruneRepositoryObjectsFiles,
  readDirOrEmpty,
} from '../../infra/repository/RepositoryTempCleanup';
import { describeFsError, removePathWithRetries } from '../../infra/fs/PathRemoval';

/**
 * Issue #64 — раскладка и очистка временных артефактов хранилища
 * (`.onecdev/repository/objects`, `.onecdev/repository/merge`). Каталоги и файлы —
 * собственные служебные артефакты расширения во временной рабочей области, их формат
 * имён задают `createObjectsFileForNode` и `buildMergeBackupDir`.
 */

const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const NOW = new Date('2024-01-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function createFakeSecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => { map.set(key, value); return Promise.resolve(); },
    delete: (key: string) => { map.delete(key); return Promise.resolve(); },
  };
}

const createdWorkspaces: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-repo-temp-cleanup-'));
  createdWorkspaces.push(dir);
  return dir;
}

// Тесты про накопление временных файлов сами не должны их оставлять.
teardown(() => {
  createdWorkspaces.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

/** Каталог бэкапа в формате `buildMergeBackupDir` — единственный источник формата имени. */
function makeBackup(workspaceRoot: string, scope: string, at: Date, label = 'lock'): string {
  const dir = buildMergeBackupDir(workspaceRoot, scope, label, at);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Configuration.xml'), 'копия', 'utf-8');
  return dir;
}

function writeFile(filePath: string, content = ''): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

suite('RepositoryTempCleanup — раскладка каталогов (issue #64)', () => {
  test('objects/, merge/ и pending/ лежат под .onecdev/repository рабочей области', () => {
    const root = path.join(os.tmpdir(), 'ws');
    assert.strictEqual(getRepositoryObjectsDir(root), path.join(root, '.onecdev', 'repository', 'objects'));
    assert.strictEqual(getRepositoryMergeRoot(root), path.join(root, '.onecdev', 'repository', 'merge'));
    assert.strictEqual(getRepositoryPendingDir(root), path.join(root, '.onecdev', 'repository', 'pending'));
    assert.strictEqual(getRepositoryPendingRoot(root), getRepositoryPendingDir(root));
  });

  test('createObjectsFileForNode пишет файл в getRepositoryObjectsDir, buildMergeBackupDir — под getRepositoryMergeRoot', () => {
    const workspaceRoot = makeWorkspace();
    const configRoot = path.join(workspaceRoot, 'src', 'cf');
    fs.cpSync(EXAMPLE_CF, configRoot, { recursive: true });
    const service = new RepositoryService(workspaceRoot, new ProjectSecretStorage(createFakeSecretStore(), workspaceRoot));

    const objects = service.createObjectsFileForNode(
      { nodeKind: 'Catalog', label: 'Валюты', xmlPath: path.join(configRoot, 'Catalogs', 'Валюты.xml') },
      false
    );

    assert.strictEqual(path.dirname(objects.filePath), getRepositoryObjectsDir(workspaceRoot));
    assert.ok(fs.existsSync(objects.filePath));
    assert.strictEqual(
      path.dirname(path.dirname(buildMergeBackupDir(workspaceRoot, 'scope', 'lock', NOW))),
      getRepositoryMergeRoot(workspaceRoot)
    );
  });
});

suite('RepositoryTempCleanup — pruneRepositoryObjectsFiles', () => {
  test('каталога objects/ нет — пустой результат', () => {
    assert.deepStrictEqual(pruneRepositoryObjectsFiles(makeWorkspace(), NOW), []);
  });

  test('удаляются только обычные *.xml: note.txt и подкаталог с именем *.xml остаются', () => {
    const workspaceRoot = makeWorkspace();
    const dir = getRepositoryObjectsDir(workspaceRoot);
    const first = path.join(dir, `${'a'.repeat(40)}-1.xml`);
    const second = path.join(dir, `${'b'.repeat(40)}-2.XML`);
    writeFile(first, '<Objects/>');
    writeFile(second, '<Objects/>');
    writeFile(path.join(dir, 'note.txt'), 'заметка');
    fs.mkdirSync(path.join(dir, 'x.xml'));

    const removed = pruneRepositoryObjectsFiles(workspaceRoot, NOW);

    assert.deepStrictEqual([...removed].sort(), [first, second].sort());
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['note.txt', 'x.xml']);
  });

  test('свежие файлы (метка в имени младше часа) остаются — их Конфигуратор может работать в другом хосте (#77)', () => {
    const workspaceRoot = makeWorkspace();
    const dir = getRepositoryObjectsDir(workspaceRoot);
    const nowMs = NOW.getTime();
    const stale = path.join(dir, `scope-${String(nowMs - OBJECTS_FILE_MAX_AGE_MS - 1)}.xml`);
    const boundary = path.join(dir, `scope-${String(nowMs - OBJECTS_FILE_MAX_AGE_MS)}.xml`);
    const fresh = path.join(dir, `scope-${String(nowMs - 1000)}.xml`);
    for (const filePath of [stale, boundary, fresh]) {
      writeFile(filePath, '<Objects/>');
    }

    assert.deepStrictEqual(pruneRepositoryObjectsFiles(workspaceRoot, NOW), [stale]);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), [path.basename(boundary), path.basename(fresh)].sort());
  });

  test('файл без метки времени в имени — возраст по mtime', () => {
    const workspaceRoot = makeWorkspace();
    const dir = getRepositoryObjectsDir(workspaceRoot);
    const old = path.join(dir, 'old.xml');
    const recent = path.join(dir, 'recent.xml');
    writeFile(old, '<Objects/>');
    writeFile(recent, '<Objects/>');
    const nowSeconds = NOW.getTime() / 1000;
    fs.utimesSync(old, nowSeconds - 2 * 3600, nowSeconds - 2 * 3600);
    fs.utimesSync(recent, nowSeconds - 60, nowSeconds - 60);

    assert.deepStrictEqual(pruneRepositoryObjectsFiles(workspaceRoot, NOW), [old]);
  });

  test('objects — обычный файл: ошибка чтения каталога пробрасывается', () => {
    const workspaceRoot = makeWorkspace();
    writeFile(getRepositoryObjectsDir(workspaceRoot), 'не каталог');
    assert.throws(() => pruneRepositoryObjectsFiles(workspaceRoot, NOW), /ENOTDIR/);
  });
});

suite('RepositoryTempCleanup — pruneMergeBackups', () => {
  test('каталога merge/ нет — пустой результат', () => {
    assert.deepStrictEqual(pruneMergeBackups(makeWorkspace(), NOW), []);
  });

  test('файлы на уровне корня и scope, неразборчивые имена и метки из будущего не трогаются', () => {
    const workspaceRoot = makeWorkspace();
    const mergeRoot = getRepositoryMergeRoot(workspaceRoot);
    const scopeDir = path.join(mergeRoot, 'scopeA');
    writeFile(path.join(mergeRoot, 'readme.txt'));
    writeFile(path.join(scopeDir, '2023-01-01T00-00-00-000Z-lock'));
    fs.mkdirSync(path.join(scopeDir, 'foo'), { recursive: true });
    fs.mkdirSync(path.join(scopeDir, '2023-13-45T00-00-00-000Z-lock'), { recursive: true });
    fs.mkdirSync(path.join(scopeDir, '2023-01-01T00-00-00-000Z'), { recursive: true });
    const future = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() + HOUR));

    assert.deepStrictEqual(pruneMergeBackups(workspaceRoot, NOW), []);
    assert.ok(fs.existsSync(path.join(mergeRoot, 'readme.txt')));
    assert.ok(fs.existsSync(path.join(scopeDir, '2023-01-01T00-00-00-000Z-lock')));
    assert.ok(fs.existsSync(path.join(scopeDir, 'foo')));
    assert.ok(fs.existsSync(path.join(scopeDir, '2023-13-45T00-00-00-000Z-lock')));
    assert.ok(fs.existsSync(path.join(scopeDir, '2023-01-01T00-00-00-000Z')));
    assert.ok(fs.existsSync(future));
  });

  test('возраст: старше 7 дней удаляется, 6 дней и ровно maxAgeMs остаются', () => {
    const workspaceRoot = makeWorkspace();
    const old = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - 8 * DAY));
    const fresh = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - 6 * DAY));
    const boundary = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - DEFAULT_MERGE_BACKUP_RETENTION.maxAgeMs), 'update');

    assert.deepStrictEqual(pruneMergeBackups(workspaceRoot, NOW), [old]);
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(boundary));
  });

  test('лимит на scope: из 22 свежих в A удаляются 2 самых старых, единственный в B не тронут', () => {
    const workspaceRoot = makeWorkspace();
    const scopeA = Array.from({ length: 22 }, (_, index) => makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - (index + 1) * 60_000)));
    const scopeB = makeBackup(workspaceRoot, 'scopeB', new Date(NOW.getTime() - 22 * 60_000));

    const removed = pruneMergeBackups(workspaceRoot, NOW);

    assert.deepStrictEqual(removed, [scopeA[20], scopeA[21]]);
    scopeA.slice(0, 20).forEach((dir) => assert.ok(fs.existsSync(dir), dir));
    assert.ok(fs.existsSync(scopeB));
  });

  test('опустевший scope удаляется, непустой остаётся', () => {
    const workspaceRoot = makeWorkspace();
    const mergeRoot = getRepositoryMergeRoot(workspaceRoot);
    makeBackup(workspaceRoot, 'emptied', new Date(NOW.getTime() - 8 * DAY));
    makeBackup(workspaceRoot, 'kept', new Date(NOW.getTime() - 8 * DAY));
    makeBackup(workspaceRoot, 'kept', new Date(NOW.getTime() - HOUR));

    pruneMergeBackups(workspaceRoot, NOW);

    assert.deepStrictEqual(fs.readdirSync(mergeRoot), ['kept']);
    assert.strictEqual(fs.readdirSync(path.join(mergeRoot, 'kept')).length, 1);
  });

  test('собственная политика {maxAgeMs: 1ч, maxPerScope: 1}', () => {
    const workspaceRoot = makeWorkspace();
    const newest = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - 10 * 60_000));
    const second = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - 20 * 60_000));
    const tooOld = makeBackup(workspaceRoot, 'scopeB', new Date(NOW.getTime() - 2 * HOUR));

    const removed = pruneMergeBackups(workspaceRoot, NOW, { maxAgeMs: HOUR, maxPerScope: 1 });

    assert.deepStrictEqual([...removed].sort(), [second, tooOld].sort());
    assert.ok(fs.existsSync(newest));
  });

  for (const label of ['lock', 'update', 'unlock']) {
    test(`сквозной формат buildMergeBackupDir, метка "${label}": 8 дней — удалён, 1 час — остаётся`, () => {
      const workspaceRoot = makeWorkspace();
      const old = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - 8 * DAY), label);
      const fresh = makeBackup(workspaceRoot, 'scopeA', new Date(NOW.getTime() - HOUR), label);

      assert.deepStrictEqual(pruneMergeBackups(workspaceRoot, NOW), [old]);
      assert.ok(fs.existsSync(fresh));
    });
  }

  test('merge — обычный файл: ошибка пробрасывается', () => {
    const workspaceRoot = makeWorkspace();
    writeFile(getRepositoryMergeRoot(workspaceRoot), 'не каталог');
    assert.throws(() => pruneMergeBackups(workspaceRoot, NOW), /ENOTDIR/);
  });
});

suite('RepositoryTempCleanup — prunePendingDecisions', () => {
  test('каталога pending/ нет — пустой результат', () => {
    assert.deepStrictEqual(prunePendingDecisions(makeWorkspace(), NOW), []);
  });

  test('истёкший манифест удаляется, свежий остаётся; файлы и каталоги без манифеста — по возрасту mtime', () => {
    const workspaceRoot = makeWorkspace();
    const root = getRepositoryPendingRoot(workspaceRoot);
    const expired = path.join(root, 'expired');
    const fresh = path.join(root, 'fresh');
    writeFile(path.join(expired, 'manifest.json'), JSON.stringify({ expiresAt: new Date(NOW.getTime() - 1).toISOString() }));
    writeFile(path.join(fresh, 'manifest.json'), JSON.stringify({ expiresAt: new Date(NOW.getTime() + HOUR).toISOString() }));
    writeFile(path.join(root, 'not-a-dir.txt'), 'x');
    const oldWithoutManifest = path.join(root, 'old-without-manifest');
    const freshWithoutManifest = path.join(root, 'fresh-without-manifest');
    fs.mkdirSync(oldWithoutManifest, { recursive: true });
    fs.mkdirSync(freshWithoutManifest, { recursive: true });
    const oldTime = NOW.getTime() / 1000 - 2 * DAY / 1000;
    const freshTime = NOW.getTime() / 1000 - HOUR / 1000;
    fs.utimesSync(oldWithoutManifest, oldTime, oldTime);
    fs.utimesSync(freshWithoutManifest, freshTime, freshTime);
    writeFile(path.join(root, 'broken', 'manifest.json'), 'не json');
    const brokenTime = NOW.getTime() / 1000 - 2 * DAY / 1000;
    fs.utimesSync(path.join(root, 'broken'), brokenTime, brokenTime);
    const oldWithoutExpiry = path.join(root, 'old-without-expiry');
    writeFile(path.join(oldWithoutExpiry, 'manifest.json'), '{}');
    fs.utimesSync(oldWithoutExpiry, brokenTime, brokenTime);
    const oldInvalidExpiry = path.join(root, 'old-invalid-expiry');
    writeFile(path.join(oldInvalidExpiry, 'manifest.json'), JSON.stringify({ expiresAt: 'не дата' }));
    fs.utimesSync(oldInvalidExpiry, brokenTime, brokenTime);
    const freshInvalidExpiry = path.join(root, 'fresh-invalid-expiry');
    writeFile(path.join(freshInvalidExpiry, 'manifest.json'), JSON.stringify({ expiresAt: 'не дата' }));
    fs.utimesSync(freshInvalidExpiry, freshTime, freshTime);
    const futureWithoutManifest = path.join(root, 'future-without-manifest');
    fs.mkdirSync(futureWithoutManifest, { recursive: true });
    const futureTime = NOW.getTime() / 1000 + HOUR / 1000;
    fs.utimesSync(futureWithoutManifest, futureTime, futureTime);

    const removed = prunePendingDecisions(workspaceRoot, NOW);

    assert.deepStrictEqual(
      [...removed].sort(),
      [expired, oldWithoutManifest, path.join(root, 'broken'), oldWithoutExpiry, oldInvalidExpiry].sort()
    );
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(freshInvalidExpiry));
    assert.ok(fs.existsSync(freshWithoutManifest));
    assert.ok(fs.existsSync(futureWithoutManifest));
    assert.ok(fs.existsSync(path.join(root, 'not-a-dir.txt')));
  });

  test('очистка #315 и #314 не удаляет pending-артефакты другого формата', () => {
    const workspaceRoot = makeWorkspace();
    const root = getRepositoryPendingRoot(workspaceRoot);
    const oldTime = NOW.getTime() / 1000 - 2 * DAY / 1000;
    const scopeDir = path.join(root, 'scope-key-314');
    const sessionDir = path.join(scopeDir, 'session-314');
    writeFile(path.join(sessionDir, 'pending.json'), JSON.stringify({
      createdAt: new Date(NOW.getTime() - 2 * DAY).toISOString(),
    }));
    fs.utimesSync(sessionDir, oldTime, oldTime);
    fs.utimesSync(scopeDir, oldTime, oldTime);
    const decisionDir = path.join(root, 'decision-315');
    writeFile(path.join(decisionDir, 'manifest.json'), JSON.stringify({
      expiresAt: new Date(NOW.getTime() - 1).toISOString(),
    }));
    writeFile(path.join(decisionDir, 'result.json'), '{}');
    fs.utimesSync(decisionDir, oldTime, oldTime);

    assert.deepStrictEqual(prunePendingDecisions(workspaceRoot, NOW), [decisionDir]);
    assert.ok(fs.existsSync(path.join(sessionDir, 'pending.json')), '#314-сессия не удалена очисткой #315');

    writeFile(path.join(decisionDir, 'manifest.json'), JSON.stringify({
      expiresAt: new Date(NOW.getTime() - 1).toISOString(),
    }));
    writeFile(path.join(decisionDir, 'result.json'), '{}');
    fs.utimesSync(decisionDir, oldTime, oldTime);
    const removedBy314 = pruneFullUpdatePending(workspaceRoot, NOW);

    assert.deepStrictEqual(removedBy314, [sessionDir]);
    assert.strictEqual(fs.existsSync(sessionDir), false);
    assert.ok(fs.existsSync(path.join(decisionDir, 'manifest.json')), '#315-решение не удалено очисткой #314');
    assert.ok(fs.existsSync(path.join(decisionDir, 'result.json')));
  });
});

suite('RepositoryTempCleanup — disposeOnError / disposeOnErrorAsync', () => {
  function counter(): { dispose(): void; readonly calls: number } {
    let calls = 0;
    return { dispose: () => { calls += 1; }, get calls() { return calls; } };
  }

  test('disposeOnError: успех — результат тела, dispose не вызывается', () => {
    const resource = counter();
    assert.strictEqual(disposeOnError(resource, () => 42), 42);
    assert.strictEqual(resource.calls, 0);
  });

  test('disposeOnError: исключение — dispose ровно один раз, наружу та же ошибка', () => {
    const resource = counter();
    const error = new Error('сбой');
    assert.throws(() => disposeOnError(resource, () => { throw error; }), (thrown) => thrown === error);
    assert.strictEqual(resource.calls, 1);
  });

  test('disposeOnErrorAsync: успех — результат тела, dispose не вызывается', async () => {
    const resource = counter();
    assert.strictEqual(await disposeOnErrorAsync(resource, () => Promise.resolve('ok')), 'ok');
    assert.strictEqual(resource.calls, 0);
  });

  test('disposeOnErrorAsync: reject — dispose ровно один раз, наружу та же ошибка', async () => {
    const resource = counter();
    const error = new Error('reject');
    await assert.rejects(disposeOnErrorAsync(resource, () => Promise.reject(error)), (thrown) => thrown === error);
    assert.strictEqual(resource.calls, 1);
  });

  test('disposeOnErrorAsync: синхронный throw внутри async-тела — dispose один раз', async () => {
    const resource = counter();
    const error = new Error('throw');
    // eslint-disable-next-line @typescript-eslint/require-await -- проверяется именно async-тело без await
    await assert.rejects(disposeOnErrorAsync(resource, async () => { throw error; }), (thrown) => thrown === error);
    assert.strictEqual(resource.calls, 1);
  });
});

/**
 * Issue #103 — удаление с повторами и описание сбоя ФС без пути из message Node: на Windows
 * путь в message приходит в неверной кодировке (`\\?\c:\Ïðîåêòû\…`).
 */
suite('RepositoryTempCleanup — removePathWithRetries/describeFsError/readDirOrEmpty (issue #103)', () => {
  const cases: { name: string; make: (root: string) => string }[] = [
    {
      name: 'непустой каталог',
      make: (root) => {
        const dir = path.join(root, 'snap');
        writeFile(path.join(dir, 'files', 'Catalogs', 'Валюты.xml'), '<x/>');
        writeFile(path.join(dir, 'manifest.json'), '{}');
        return dir;
      },
    },
    {
      name: 'файл',
      make: (root) => {
        const file = path.join(root, 'manifest.json');
        writeFile(file, '{}');
        return file;
      },
    },
    { name: 'пути нет', make: (root) => path.join(root, 'нет-такого') },
  ];
  for (const item of cases) {
    test(`removePathWithRetries: ${item.name} — путь исчезает, без исключения`, () => {
      const target = item.make(makeWorkspace());
      removePathWithRetries(target);
      assert.strictEqual(fs.existsSync(target), false);
    });
  }

  const garbled = "EPERM: operation not permitted, rmdir '\\\\?\\c:\\Ïðîåêòû\\x'";
  const describeCases: { name: string; error: unknown; expected: string }[] = [
    { name: 'Error со строковым code', error: Object.assign(new Error(garbled), { code: 'EPERM' }), expected: 'EPERM' },
    { name: 'Error без code', error: new Error('диск отключён'), expected: 'диск отключён' },
    { name: 'Error с числовым code', error: Object.assign(new Error('сбой'), { code: 13 }), expected: 'сбой' },
    { name: 'строка', error: 'просто строка', expected: 'просто строка' },
    { name: 'объект', error: { reason: 'x' }, expected: '[object Object]' },
  ];
  for (const item of describeCases) {
    test(`describeFsError: ${item.name}`, () => {
      const described = describeFsError(item.error);
      assert.strictEqual(described, item.expected);
      assert.ok(!described.includes('Ïðîåêòû'));
    });
  }

  test('readDirOrEmpty: каталога нет — пустой список', () => {
    assert.deepStrictEqual(readDirOrEmpty(path.join(makeWorkspace(), 'нет')), []);
  });

  test('readDirOrEmpty: каталог есть — его записи', () => {
    const root = makeWorkspace();
    writeFile(path.join(root, 'a.txt'), 'a');
    fs.mkdirSync(path.join(root, 'b'));
    assert.deepStrictEqual(readDirOrEmpty(root).map((entry) => entry.name).sort(), ['a.txt', 'b']);
  });
});
