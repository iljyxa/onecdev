import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectCurrentHashes } from '../../infra/cache/HashCache';
import { collectSelectiveLoadFiles, hashSelectiveLoadFiles, groupSelectiveLoadChanges, selectLoadChanges } from '../../infra/repository/SelectiveLoad';

suite('Выборочная загрузка объектов', () => {
  const target = { configRoot: '/config', configKind: 'cf' as const, displayName: 'Конфигурация' };
  const a = 'Catalogs/Первый/Ext/ObjectModule.bsl';
  const b = 'Catalogs/Второй.xml';
  const form = 'Catalogs/Первый/Forms/Форма/Ext/Form/Module.bsl';
  const diff = { added: [form], modified: [a, b], deleted: [] };

  test('группирует файлы по единицам хранилища и выбирает только его изменения', () => {
    assert.deepStrictEqual(groupSelectiveLoadChanges(target, [...diff.added, ...diff.modified], []), [
      { name: 'Справочник.Первый.Форма.Форма', changed: [form], deleted: [] },
      { name: 'Справочник.Первый', changed: [a], deleted: [] },
      { name: 'Справочник.Второй', changed: [b], deleted: [] },
    ]);
    assert.deepStrictEqual(selectLoadChanges(target, diff, ['Справочник.Первый']), [a]);
  });

  test('служебный XML макета не загружает изменения другого объекта', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-load-selection-'));
    try {
      const content = 'Catalogs/Первый/Templates/Макет/Ext/Template.txt';
      const parent = 'Catalogs/Первый.xml';
      const template = 'Catalogs/Первый/Templates/Макет.xml';
      for (const file of [content, parent, template]) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), 'test');
      }
      assert.throws(() => collectSelectiveLoadFiles(dir, [content], { added: [], modified: [content, parent], deleted: [] }), /Первый.xml/);
      assert.deepStrictEqual(collectSelectiveLoadFiles(dir, [content], { added: [], modified: [content], deleted: [] }), [template, parent, content]);
      fs.unlinkSync(path.join(dir, content));
      assert.throws(() => collectSelectiveLoadFiles(dir, [content], { added: [], modified: [content], deleted: [] }), /исчезли/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('хеши фиксируются из подготовленных файлов, исчезновение файла выявляется', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-load-hashes-'));
    try {
      fs.writeFileSync(path.join(dir, 'selected.xml'), 'old');
      fs.writeFileSync(path.join(dir, 'required.xml'), 'old');
      const files = ['selected.xml', 'required.xml'];
      const baseline = collectCurrentHashes(dir, files);
      fs.writeFileSync(path.join(dir, 'selected.xml'), 'new');
      assert.deepStrictEqual(hashSelectiveLoadFiles(dir, ['selected.xml'], files, baseline), collectCurrentHashes(dir, ['selected.xml']));
      fs.unlinkSync(path.join(dir, 'required.xml'));
      assert.throws(() => hashSelectiveLoadFiles(dir, ['selected.xml'], files, baseline), /исчез.*required.xml/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('корневые файлы и неподдерживаемые пути', () => {
    assert.deepStrictEqual(groupSelectiveLoadChanges(target, ['Configuration.xml', 'ConfigDumpInfo.xml', 'другое.xml'], []), [
      { name: '__configuration_root__', changed: ['Configuration.xml'], deleted: [] },
    ]);
  });

  test('пустой выбор исключает загрузку, удаление выбранного объекта отклоняется', () => {
    assert.deepStrictEqual(selectLoadChanges(target, diff, []), []);
    const deletion = { ...diff, deleted: [b] };
    assert.throws(() => selectLoadChanges(target, deletion, ['Справочник.Второй']), /удалени/);
    assert.deepStrictEqual(selectLoadChanges(target, deletion, ['Справочник.Первый']), [a]);
  });
});
