import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  applySupportTransaction,
  buildSupportBackupDir,
} from '../../infra/support/SupportTransaction';
import { disposeTempRoot, makeTempRoot } from './support/supportUpdateFixtures';

suite('SupportTransaction — бэкапы, атомарная запись и откат', () => {
  test('buildSupportBackupDir: безопасная метка, суффикс при совпадении, .gitignore', () => {
    const root = makeTempRoot();
    try {
      const now = new Date('2027-01-02T03:04:05.678Z');
      const first = buildSupportBackupDir(root, 'mode-editable', now);
      assert.ok(first.endsWith(`2027-01-02T03-04-05-678Z-mode-editable`));
      assert.strictEqual(fs.existsSync(path.join(root, '.onecdev', '.gitignore')), true);
      fs.writeFileSync(path.join(first, 'file.txt'), 'busy', 'utf-8');
      const second = buildSupportBackupDir(root, 'mode-editable', now);
      assert.strictEqual(second, `${first}-2`);
      const fallback = buildSupportBackupDir(root, '', now);
      assert.ok(fallback.endsWith('-support'));
      // Пустой существующий каталог переиспользуется.
      const empty = buildSupportBackupDir(root, 'empty', now);
      assert.strictEqual(buildSupportBackupDir(root, 'empty', now), empty);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('запись текста/байтов и удаление файла/каталога с бэкапом', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'workspace');
      const configRoot = path.join(workspaceRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      const textFile = path.join(configRoot, 'Текст.xml');
      const bytesFile = path.join(configRoot, 'Данные.bin');
      const deleteFile = path.join(configRoot, 'Удалить.txt');
      const deleteDir = path.join(configRoot, 'Catalogs', 'Удалить');
      const createdFile = path.join(configRoot, 'Новый', 'Файл.txt');
      fs.writeFileSync(textFile, 'старый текст', 'utf-8');
      fs.writeFileSync(bytesFile, Buffer.from([1, 2, 3]));
      fs.writeFileSync(deleteFile, 'удалить', 'utf-8');
      fs.mkdirSync(deleteDir, { recursive: true });
      fs.writeFileSync(path.join(deleteDir, 'Module.bsl'), 'модуль', 'utf-8');

      const result = applySupportTransaction({
        workspaceRoot,
        configRoot,
        label: 'test',
        now: new Date('2027-01-02T00:00:00.000Z'),
        mutations: [
          { kind: 'write-text', path: textFile, content: 'новый текст' },
          { kind: 'write-bytes', path: bytesFile, content: Buffer.from([4, 5]) },
          { kind: 'delete', path: deleteFile },
          { kind: 'delete', path: deleteDir },
          { kind: 'write-text', path: createdFile, content: 'создан' },
        ],
      });
      assert.ok(result.backupDir);
      assert.strictEqual(fs.readFileSync(textFile, 'utf-8'), 'новый текст');
      assert.deepStrictEqual([...fs.readFileSync(bytesFile)], [4, 5]);
      assert.strictEqual(fs.existsSync(deleteFile), false);
      assert.strictEqual(fs.existsSync(deleteDir), false);
      assert.strictEqual(fs.readFileSync(createdFile, 'utf-8'), 'создан');
      assert.strictEqual(result.changedFiles.length, 5);
      assert.strictEqual(result.backups.length, 5);
      assert.strictEqual(fs.readFileSync(path.join(result.backupDir, 'files', 'Текст.xml'), 'utf-8'), 'старый текст');
      assert.strictEqual(fs.readFileSync(path.join(result.backupDir, 'files', 'Catalogs', 'Удалить', 'Module.bsl'), 'utf-8'), 'модуль');
    } finally {
      disposeTempRoot(root);
    }
  });

  test('создание только новых файлов не требует каталога бэкапа', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'workspace');
      const configRoot = path.join(workspaceRoot, 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      const newFile = path.join(configRoot, 'Sub', 'New.txt');
      const result = applySupportTransaction({
        workspaceRoot,
        configRoot,
        label: 'new-only',
        mutations: [{ kind: 'write-text', path: newFile, content: 'x' }],
      });
      assert.strictEqual(result.backupDir, undefined);
      assert.strictEqual(result.backups[0]?.backupPath, path.join('files', 'Sub', 'New.txt'));
      assert.strictEqual(fs.readFileSync(newFile, 'utf-8'), 'x');
    } finally {
      disposeTempRoot(root);
    }
  });

  test('ошибка записи откатывает уже изменённые и удалённые файлы и каталоги', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'workspace');
      const configRoot = path.join(workspaceRoot, 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      const existingFile = path.join(configRoot, 'Existing.xml');
      const deletedDir = path.join(configRoot, 'Catalogs', 'Удаляемый');
      const blocker = path.join(configRoot, 'Блокер');
      const newFile = path.join(configRoot, 'New.txt');
      fs.writeFileSync(existingFile, 'исходный', 'utf-8');
      fs.mkdirSync(deletedDir, { recursive: true });
      fs.writeFileSync(path.join(deletedDir, 'File.bsl'), 'модуль', 'utf-8');
      fs.writeFileSync(blocker, 'я файл, а не каталог', 'utf-8');

      assert.throws(() => applySupportTransaction({
        workspaceRoot,
        configRoot,
        label: 'rollback',
        mutations: [
          { kind: 'write-text', path: existingFile, content: 'изменённый' },
          { kind: 'write-text', path: newFile, content: 'созданный' },
          { kind: 'delete', path: deletedDir },
          { kind: 'write-text', path: path.join(blocker, 'Невозможный.txt'), content: 'сбой' },
        ],
      }));

      assert.strictEqual(fs.readFileSync(existingFile, 'utf-8'), 'исходный');
      assert.strictEqual(fs.existsSync(newFile), false);
      assert.strictEqual(fs.readFileSync(path.join(deletedDir, 'File.bsl'), 'utf-8'), 'модуль');
      assert.strictEqual(fs.readFileSync(blocker, 'utf-8'), 'я файл, а не каталог');
      assert.ok(!fs.readdirSync(configRoot).some((name) => name.endsWith('.tmp')));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('ошибка rename при записи байтов удаляет временный файл и откатывает изменения', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'workspace');
      const configRoot = path.join(workspaceRoot, 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      const targetDir = path.join(configRoot, 'Каталог.bin');
      const existing = path.join(configRoot, 'Existing.txt');
      fs.mkdirSync(targetDir);
      fs.writeFileSync(path.join(targetDir, 'inner.txt'), 'внутри', 'utf-8');
      fs.writeFileSync(existing, 'было', 'utf-8');

      assert.throws(() => applySupportTransaction({
        workspaceRoot,
        configRoot,
        label: 'rename-fail',
        mutations: [
          { kind: 'write-text', path: existing, content: 'стало' },
          { kind: 'write-bytes', path: targetDir, content: Buffer.from([1, 2]) },
        ],
      }));

      assert.strictEqual(fs.readFileSync(existing, 'utf-8'), 'было');
      assert.strictEqual(fs.readFileSync(path.join(targetDir, 'inner.txt'), 'utf-8'), 'внутри');
      assert.ok(!fs.readdirSync(configRoot).some((name) => name.endsWith('.tmp')));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('путь вне корня конфигурации отклоняется до любых изменений', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'workspace');
      const configRoot = path.join(workspaceRoot, 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      const outside = path.join(root, 'outside.txt');
      assert.throws(
        () => applySupportTransaction({
          workspaceRoot,
          configRoot,
          label: 'outside',
          mutations: [{ kind: 'write-text', path: outside, content: 'x' }],
        }),
        /Путь вне корня конфигурации/
      );
      assert.strictEqual(fs.existsSync(outside), false);
    } finally {
      disposeTempRoot(root);
    }
  });
});
