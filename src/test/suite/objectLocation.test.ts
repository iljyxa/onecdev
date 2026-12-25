/**
 * `SupportInfoService` (в отличие от других резолверов XML объекта)
 * не находил объект в плоской выгрузке `<root>/<folder>/<name>.xml` — искали
 * только глубокую `<root>/<folder>/<name>/<name>.xml`. `findObjectXmlInFolder`
 * — единая функция поиска (deep → flat → null), которую переиспользуют
 * `MetaPathResolver.resolveXml`, `RepositoryService.resolveOwnerObjectXmlPath`
 * и `SupportInfoService.resolveOwnerXml`.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findObjectXmlInFolder,
  findRelativeObjectXmlInFolder,
  getObjectXmlCandidates,
  isRealPathInsideRoot,
  resolveRealPathInsideRoot,
} from '../../infra/fs/ObjectLocation';
import { findObjectXmlInFolder as findObjectXmlInFolderViaIndex } from '../../infra/fs';

suite('findObjectXmlInFolder', () => {
  let tempRoot: string;

  setup(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-object-location-'));
  });

  teardown(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('находит объект в глубокой раскладке (<folder>/<name>/<name>.xml), когда плоской нет', () => {
    const deepPath = path.join(tempRoot, 'CommonModules', 'Общий', 'Общий.xml');
    fs.mkdirSync(path.dirname(deepPath), { recursive: true });
    fs.writeFileSync(deepPath, '<MetaDataObject/>', 'utf-8');

    const result = findObjectXmlInFolder(tempRoot, 'CommonModules', 'Общий');

    assert.strictEqual(result, deepPath);
  });

  test('находит объект в плоской раскладке (<folder>/<name>.xml), когда глубокой нет', () => {
    const flatPath = path.join(tempRoot, 'CommonModules', 'Общий.xml');
    fs.mkdirSync(path.dirname(flatPath), { recursive: true });
    fs.writeFileSync(flatPath, '<MetaDataObject/>', 'utf-8');

    const result = findObjectXmlInFolder(tempRoot, 'CommonModules', 'Общий');

    assert.strictEqual(result, flatPath);
  });

  test('при наличии обеих раскладок отдаёт приоритет глубокой (порядок: deep → flat)', () => {
    const folderDir = path.join(tempRoot, 'CommonModules');
    const deepPath = path.join(folderDir, 'Общий', 'Общий.xml');
    const flatPath = path.join(folderDir, 'Общий.xml');
    fs.mkdirSync(path.dirname(deepPath), { recursive: true });
    fs.writeFileSync(deepPath, '<MetaDataObject/>', 'utf-8');
    fs.writeFileSync(flatPath, '<MetaDataObject/>', 'utf-8');

    const result = findObjectXmlInFolder(tempRoot, 'CommonModules', 'Общий');

    assert.strictEqual(result, deepPath);
  });

  test('возвращает null, если ни глубокого, ни плоского файла нет, но папка категории существует', () => {
    fs.mkdirSync(path.join(tempRoot, 'CommonModules'), { recursive: true });

    const result = findObjectXmlInFolder(tempRoot, 'CommonModules', 'Отсутствующий');

    assert.strictEqual(result, null);
  });

  test('возвращает null, если папка категории отсутствует вовсе', () => {
    const result = findObjectXmlInFolder(tempRoot, 'НетТакойПапки', 'Что-угодно');

    assert.strictEqual(result, null);
  });

  test('реэкспортируется через infra/fs/index.ts (export *)', () => {
    const deepPath = path.join(tempRoot, 'Catalogs', 'Спр', 'Спр.xml');
    fs.mkdirSync(path.dirname(deepPath), { recursive: true });
    fs.writeFileSync(deepPath, '<MetaDataObject/>', 'utf-8');

    assert.strictEqual(findObjectXmlInFolderViaIndex(tempRoot, 'Catalogs', 'Спр'), deepPath);
  });

  test('отклоняет имена объектов с выходом за корень и небезопасные сегменты пути', () => {
    const root = path.join(tempRoot, 'config');
    const outsidePath = path.join(tempRoot, 'outside.xml');
    fs.mkdirSync(path.join(root, 'Catalogs', 'a'), { recursive: true });
    fs.writeFileSync(outsidePath, '<MetaDataObject/>', 'utf-8');
    fs.writeFileSync(path.join(root, 'Catalogs', 'a', 'b.xml'), '<MetaDataObject/>', 'utf-8');

    const unsafeNames = [
      '../../outside',
      '..\\..\\outside',
      '/abs',
      'C:\\abs',
      'a/b',
      '..',
      '.',
      '',
      'name..part',
    ];
    for (const name of unsafeNames) {
      assert.deepStrictEqual(getObjectXmlCandidates(root, 'Catalogs', name), [], name);
      assert.strictEqual(findObjectXmlInFolder(root, 'Catalogs', name), null, name);
    }
    assert.deepStrictEqual(getObjectXmlCandidates(root, 'Catalogs/sub', 'Нормальный'), []);
    assert.deepStrictEqual(getObjectXmlCandidates(root, '../Catalogs', 'Нормальный'), []);
  });

  test('isRealPathInsideRoot проверяет физическую цель и не считает несуществующий путь безопасным', () => {
    const root = path.join(tempRoot, 'config-real');
    const insidePath = path.join(root, 'Catalogs', 'Объект.xml');
    const outsidePath = path.join(tempRoot, 'outside-real.xml');
    fs.mkdirSync(path.dirname(insidePath), { recursive: true });
    fs.writeFileSync(insidePath, '<MetaDataObject/>', 'utf-8');
    fs.writeFileSync(outsidePath, '<MetaDataObject/>', 'utf-8');

    assert.strictEqual(isRealPathInsideRoot(root, insidePath), true);
    assert.strictEqual(isRealPathInsideRoot(root, outsidePath), false);
    assert.strictEqual(isRealPathInsideRoot(root, path.join(root, 'Нет.xml')), false);
    assert.strictEqual(resolveRealPathInsideRoot(root, insidePath), fs.realpathSync(insidePath));
    assert.strictEqual(resolveRealPathInsideRoot(root, outsidePath), undefined);
    assert.strictEqual(resolveRealPathInsideRoot(root, path.join(root, 'Нет.xml')), undefined);
  });

  test('findObjectXmlInFolder и findRelativeObjectXmlInFolder отклоняют симлинк наружу', function () {
    const root = path.join(tempRoot, 'config-link');
    const outsideDir = path.join(tempRoot, 'outside-link');
    const outsideXml = path.join(outsideDir, 'Объект', 'Объект.xml');
    const relativeOutsideDir = path.join(tempRoot, 'outside-relative');
    const relativeOutsideXml = path.join(relativeOutsideDir, 'Далеко', 'Далеко.xml');
    fs.mkdirSync(path.dirname(outsideXml), { recursive: true });
    fs.writeFileSync(outsideXml, '<MetaDataObject/>', 'utf-8');
    fs.mkdirSync(path.dirname(relativeOutsideXml), { recursive: true });
    fs.writeFileSync(relativeOutsideXml, '<MetaDataObject/>', 'utf-8');
    fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
    try {
      fs.symlinkSync(
        path.dirname(outsideXml),
        path.join(root, 'Catalogs', 'Объект'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      fs.symlinkSync(
        relativeOutsideDir,
        path.join(root, 'Subsystems'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'EINVAL') {
        this.skip();
        return;
      }
      throw error;
    }

    assert.strictEqual(findObjectXmlInFolder(root, 'Catalogs', 'Объект'), null);
    assert.strictEqual(
      findRelativeObjectXmlInFolder(root, root, 'Subsystems', 'Далеко'),
      null
    );

    const normalPath = path.join(root, 'Catalogs', 'Нормальный', 'Нормальный.xml');
    fs.mkdirSync(path.dirname(normalPath), { recursive: true });
    fs.writeFileSync(normalPath, '<MetaDataObject/>', 'utf-8');
    assert.strictEqual(findObjectXmlInFolder(root, 'Catalogs', 'Нормальный'), normalPath);
  });

  test('findRelativeObjectXmlInFolder разрешает ссылку с .. внутри корня и отклоняет выход за корень', () => {
    const root = path.join(tempRoot, 'config-relative');
    const subsystemXml = path.join(root, 'Subsystems', 'Продажи.xml');
    const homeDir = path.join(root, 'Subsystems', 'Продажи');
    const outsidePath = path.join(tempRoot, 'outside.xml');
    fs.mkdirSync(path.join(homeDir, 'Subsystems'), { recursive: true });
    fs.writeFileSync(subsystemXml, '<MetaDataObject/>', 'utf-8');
    fs.writeFileSync(outsidePath, '<MetaDataObject/>', 'utf-8');

    assert.strictEqual(
      findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', '../../Продажи'),
      subsystemXml
    );
    assert.strictEqual(
      findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', '../../../../outside'),
      null
    );
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', '/abs'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', '\\abs'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', 'C:\\abs'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', ''), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', 'a\0b'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, '', 'Продажи'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, '../Subsystems', 'Продажи'), null);
    assert.strictEqual(findRelativeObjectXmlInFolder(root, homeDir, 'Subsystems', 'НетТакой'), null);
  });
});
