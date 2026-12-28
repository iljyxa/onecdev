import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  FS_RENAME_MAX_RETRIES,
  renamePathWithRetries,
} from '../../infra/fs/PathRename';

interface FsModuleWithRename {
  renameSync: typeof fs.renameSync;
}

suite('PathRename.renamePathWithRetries (#342)', function () {
  this.timeout(30000);
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-path-rename-'));
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function withRenameMock(
    fault: (callIndex: number, oldPath: string, newPath: string) => Error | undefined,
    run: () => void
  ): number {
    const fsModule = require('fs') as FsModuleWithRename;
    const original = fsModule.renameSync;
    let calls = 0;
    fsModule.renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
      calls += 1;
      const error = fault(calls - 1, String(oldPath), String(newPath));
      if (error) {
        throw error;
      }
      original(oldPath, newPath);
    };
    try {
      run();
    } finally {
      fsModule.renameSync = original;
    }
    return calls;
  }

  function errorWithCode(code: string): Error {
    return Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  }

  test('повторяет EPERM/EACCES/EBUSY и переименовывает после освобождения', () => {
    const source = path.join(root, 'Старое');
    const target = path.join(root, 'Новое');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'файл.txt'), 'данные', 'utf-8');
    const codes = ['EPERM', 'EACCES', 'EBUSY'];

    const calls = withRenameMock(
      (callIndex) => (callIndex < codes.length ? errorWithCode(codes[callIndex]) : undefined),
      () => renamePathWithRetries(source, target)
    );

    assert.strictEqual(calls, codes.length + 1);
    assert.strictEqual(fs.existsSync(source), false);
    assert.strictEqual(fs.readFileSync(path.join(target, 'файл.txt'), 'utf-8'), 'данные');
  });

  test('не повторяет неретраибельную ошибку и пробрасывает её как есть', () => {
    const source = path.join(root, 'Старое');
    const target = path.join(root, 'Новое');
    fs.mkdirSync(source);

    let thrown: unknown;
    const calls = withRenameMock(
      () => errorWithCode('EIO'),
      () => {
        try {
          renamePathWithRetries(source, target);
        } catch (error) {
          thrown = error;
        }
      }
    );

    assert.strictEqual(calls, 1);
    assert.strictEqual((thrown as NodeJS.ErrnoException).code, 'EIO');
    assert.strictEqual(fs.existsSync(source), true);
  });

  test('исчерпывает попытки и пробрасывает последнюю ошибку', () => {
    const source = path.join(root, 'Старое');
    const target = path.join(root, 'Новое');
    fs.mkdirSync(source);

    let thrown: unknown;
    const calls = withRenameMock(
      () => errorWithCode('EPERM'),
      () => {
        try {
          renamePathWithRetries(source, target);
        } catch (error) {
          thrown = error;
        }
      }
    );

    assert.strictEqual(calls, FS_RENAME_MAX_RETRIES + 1);
    assert.strictEqual((thrown as NodeJS.ErrnoException).code, 'EPERM');
    assert.strictEqual(fs.existsSync(source), true);
  });
});
