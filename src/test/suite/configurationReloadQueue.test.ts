import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigurationReloadQueue } from '../../infra/cache/ConfigurationReloadQueue';
import { prepareCaches } from '../../infra/cache/PrepareCaches';
import { skipWithoutCorpus } from './support/corpus';

suite('ConfigurationReloadQueue #282', () => {
  test('ручной запрос после watcher меняет получателя, последующий watcher сохраняет его', async () => {
    const reports: string[] = [];
    const passes: boolean[] = [];
    const queue = new ConfigurationReloadQueue(async ({ isCurrent, report }) => {
      await Promise.resolve();
      passes.push(isCurrent());
      if (isCurrent()) {
        report?.({ operation: 'Чтение', phase: 'Кэши', step: 1, steps: 2 });
      }
    });
    const first = queue.request();
    assert.strictEqual(queue.request(() => reports.push('первый')), first);
    assert.strictEqual(queue.request(() => reports.push('второй')), first);
    assert.strictEqual(queue.request(), first);
    await first;
    assert.deepStrictEqual(passes, [false, true]);
    assert.deepStrictEqual(reports, ['второй']);
    await queue.request();
    assert.deepStrictEqual(reports, ['второй']);
  });

  test('после ошибки повторное чтение сохраняет инвалидацию корневого XML', async () => {
    const root = path.resolve('src/cf');
    const invalidated: string[][] = [];
    const queue = new ConfigurationReloadQueue(({ observe }) => {
      invalidated.push([...observe([])]);
      return invalidated.length === 1 ? Promise.reject(new Error('ошибка чтения')) : Promise.resolve();
    });
    await assert.rejects(queue.request(undefined, root), /ошибка чтения/);
    await queue.request();
    await queue.request();
    assert.deepStrictEqual(invalidated, [[root], [root], []]);
  });

  for (const extension of ['bsl', 'xml']) {
    test(`сохранение ${extension} после расчёта хешей отменяет публикацию старого результата`, async function () {
      this.timeout(30000);
      skipWithoutCorpus(this);
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-reload-'));
      try {
        const rootPath = path.join(project, 'src', 'cf');
        const entries = [{ kind: 'cf' as const, rootPath }];
        fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cf'), rootPath, { recursive: true });
        const file = path.join(rootPath, 'Catalogs', extension === 'xml' ? 'Банки.xml' : 'Module.bsl');
        const published: number[] = [];
        const invalidated: string[][] = [];
        const queue: ConfigurationReloadQueue = new ConfigurationReloadQueue(async ({ observe, isCurrent }) => {
          const roots = observe(entries);
          invalidated.push([...roots]);
          const result = await prepareCaches(project, entries, undefined, undefined, roots);
          if (invalidated.length === 1) {
            assert.strictEqual(queue.sourceChanged(path.join(project, 'other.xml')), false);
            fs.appendFileSync(file, '\n');
            assert.ok(queue.sourceChanged(file));
            assert.ok(queue.sourceChanged(file));
          }
          if (isCurrent()) { published.push(result.changed.length); }
        });
        await queue.request();
        assert.deepStrictEqual(published, [1]);
        assert.deepStrictEqual(invalidated, [[], extension === 'xml' ? [rootPath] : []]);
        assert.strictEqual(queue.sourceChanged(file), false);
      } finally {
        fs.rmSync(project, { recursive: true, force: true });
      }
    });
  }
});
