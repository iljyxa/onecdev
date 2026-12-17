import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  collectSnapshotProjectFiles, collectSnapshotProjectFilesAsync, mirrorDirectorySnapshotAsync,
  syncDirectorySnapshotAsync, syncSelectedSnapshotFilesAsync,
} from '../../infra/agent/DirectorySnapshot';
import { buildHashSnapshot, buildHashSnapshotAsync } from '../../infra/cache/HashCache';
import { loadMetadataCache, saveMetadataCacheForEntryAsync } from '../../infra/cache/MetadataCache';
import { cacheWorkerPath } from '../../infra/cache/BackgroundTask';
import { prepareCaches } from '../../infra/cache/PrepareCaches';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { skipWithoutCorpus } from './support/corpus';

suite('Фоновые операции с выгрузкой', function () {
  this.timeout(30000);
  let project: string;
  let source: string;
  let target: string;
  setup(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-async-'));
    source = path.join(project, 'source');
    target = path.join(project, 'target');
    fs.mkdirSync(path.join(source, 'Ext'), { recursive: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, 'Ext', 'Module.bsl'), 'Тест');
    fs.writeFileSync(path.join(source, 'Config.xml'), '<xml/>');
    fs.writeFileSync(path.join(target, 'Gone.xml'), '');
  });
  teardown(() => fs.rmSync(project, { recursive: true, force: true }));

  test('общий модуль Vite находит собранную точку входа worker в dist', () => {
    const dist = path.resolve(__dirname, '../../../dist');
    const worker = cacheWorkerPath(path.join(dist, 'chunks'));
    assert.strictEqual(worker, path.join(dist, 'cacheWorker.js'));
    assert.ok(fs.statSync(worker).isFile());
  });

  test('пакеты двух конфигураций сохраняют порядок и связи внутри каждого дерева', async function () {
    skipWithoutCorpus(this);
    fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cf'), source, { recursive: true });
    fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC'), target, { recursive: true });
    const entries = [{ kind: 'cf', rootPath: source }, { kind: 'cfe', rootPath: target }] as const;
    const { snapshots } = await prepareCaches(project, [...entries]);
    assert.deepStrictEqual([...snapshots.keys()], [source, target]);
    for (const snapshot of snapshots.values()) {
      assert.deepStrictEqual(snapshot.root, loadMetadataCache(project, snapshot.scopeKey)?.root);
    }
  });

  test('считает проверенные файлы и получает тот же снимок, что CLI', async () => {
    const sync: number[] = [];
    const counts: number[] = [];
    const before = buildHashSnapshot('cf', source, done => sync.push(done));
    const after = await buildHashSnapshotAsync('cf', source, done => counts.push(done));
    assert.deepStrictEqual(after.files, before.files);
    assert.deepStrictEqual(sync, [1, 2]);
    assert.deepStrictEqual(counts, sync);
  });

  test('полная замена включает удалённые файлы и сообщает об ошибке источника', async () => {
    assert.deepStrictEqual(await collectSnapshotProjectFilesAsync(source, target), collectSnapshotProjectFiles(source, target));
    await syncDirectorySnapshotAsync(source, target);
    assert.ok(!fs.existsSync(source));
    assert.ok(!fs.existsSync(path.join(target, 'Gone.xml')));
    assert.ok(fs.existsSync(path.join(target, 'Config.xml')));
    await assert.rejects(syncDirectorySnapshotAsync(source, target), /Каталог источника не найден/);
  });

  test('зеркало сохраняет источник, выборочная загрузка ограничена списком', async () => {
    const counts: number[][] = [];
    await syncSelectedSnapshotFilesAsync(source, target, ['Gone.xml', 'Config.xml'], (done, total) => counts.push([done, Number(total)]));
    assert.deepStrictEqual(counts, [[1, 2], [2, 2]]);
    assert.deepStrictEqual(fs.readdirSync(target), ['Config.xml']);
    fs.writeFileSync(path.join(target, 'Gone.xml'), '');
    await syncSelectedSnapshotFilesAsync(source, target, ['Ext'], done => assert.strictEqual(done, 1));
    const copied: number[] = [];
    await mirrorDirectorySnapshotAsync(source, target, done => copied.push(done));
    assert.strictEqual(copied[copied.length - 1], 2);
    assert.deepStrictEqual(fs.readdirSync(target), fs.readdirSync(source));
    await assert.rejects(syncSelectedSnapshotFilesAsync(source, target, ['../file']), /за пределы/);
  });

  test('холодный и готовый кэши доступны к завершению подготовки дерева', async function () {
    skipWithoutCorpus(this);
    fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cf'), source, { recursive: true });
    const entry = { rootPath: source, kind: 'cf' as const };
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const messages: string[] = [];
    const cold = await prepareCaches(project, [entry], message => messages.push(message)).finally(() => clearInterval(timer));
    assert.ok(ticks > 0);
    assert.strictEqual(cold.created, 1);
    assert.strictEqual(cold.changed.length, 0);
    assert.ok(messages.some(message => message.includes('метаданных')));
    assert.ok(messages.some(message => message.includes('хеш')));
    assert.deepStrictEqual(cold.timings.map(timing => timing.phase), ['hash-cache', 'metadata-cache', 'detect']);
    fs.appendFileSync(path.join(source, 'Config.xml'), ' ');
    const counts: number[] = [];
    const warm = await prepareCaches(project, [entry], undefined, done => counts.push(done));
    assert.strictEqual(counts[counts.length - 1], Object.keys(buildHashSnapshot('cf', source).files).length);
    const forced = await prepareCaches(project, [entry], undefined, undefined, new Set([source]));
    assert.strictEqual(forced.created, 1);
    assert.strictEqual(warm.created, 0);
    assert.strictEqual(warm.changed[0].changedFilesCount, 1);
    assert.deepStrictEqual(warm.snapshots.get(source)?.root, cold.snapshots.get(source)?.root);
    const tree = new MetadataTreeProvider([], vscode.Uri.file(project), project);
    try {
      await tree.reloadExternalObjects(false);
      await tree.updatePreparedEntries([entry], warm.snapshots, () => false);
      assert.deepStrictEqual(tree.getEntries(), []);
      await tree.updatePreparedEntries([entry], warm.snapshots, () => true);
      const root = tree.getAutomationRoots()[0];
      assert.strictEqual(tree.getParent(tree.getChildren(root)[0]), root);
      assert.strictEqual(tree.getAutomationRoots()[0].label, warm.snapshots.get(source)?.root.label);
    } finally {
      tree.dispose();
    }
    await saveMetadataCacheForEntryAsync(project, 'test', entry);
    assert.deepStrictEqual(loadMetadataCache(project, 'test')?.root, warm.snapshots.get(source)?.root);
    await assert.rejects(saveMetadataCacheForEntryAsync(project, 'missing', { ...entry, rootPath: target }));
    assert.strictEqual(loadMetadataCache(project, 'missing'), null);
  });
});
