import * as assert from 'assert';
import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import type { UnloadedChanges } from '../../infra/cache/UnloadedChangesScanner';
import { WorkingSetFilterController } from '../../ui/tree/WorkingSetFilterController';

suite('WorkingSetFilterController — освобождение ресурсов после dispose', () => {
  test('завершение начатого rescan и публичные вызовы после dispose не вызывают хуки', async () => {
    const entry: ConfigEntry = { kind: 'cf', rootPath: path.join('project', 'src', 'cf') };
    let releaseScan!: () => void;
    const scan = new Promise<UnloadedChanges>((resolve) => {
      releaseScan = () => resolve(undefined as unknown as UnloadedChanges);
    });
    const statuses: number[] = [];
    const filters: number[] = [];
    const controller = new WorkingSetFilterController({
      scanner: {
        scan: () => scan,
        refreshFiles: (changes) => changes,
      },
      treeProvider: {
        getEntries: () => [entry],
        setWorkingSetFilter: () => { filters.push(filters.length); },
      },
      onDidChangeStatus: () => { statuses.push(statuses.length); },
    });

    await controller.rescan();
    controller.notifyFileChanged('before.bsl');
    controller.flushFileChanges();
    assert.strictEqual(statuses.length, 0);
    assert.strictEqual(filters.length, 0);

    const toggled = controller.toggle();
    assert.strictEqual(filters.length, 1);
    assert.strictEqual(statuses.length, 1);
    controller.dispose();
    const statusesAfterDispose = statuses.length;
    const filtersAfterDispose = filters.length;
    releaseScan();
    await toggled;

    assert.strictEqual(statuses.length, statusesAfterDispose);
    assert.strictEqual(filters.length, filtersAfterDispose);
    assert.deepStrictEqual(controller.getStatus(), { active: false, pending: false });

    await controller.toggle();
    await controller.rescan();
    controller.notifyFileChanged('after.bsl');
    controller.flushFileChanges();
    assert.strictEqual(statuses.length, statusesAfterDispose);
    assert.strictEqual(filters.length, filtersAfterDispose);
  });
});
