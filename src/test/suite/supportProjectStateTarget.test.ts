import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildEmptySupportBin,
  canonicalSupportRel,
  isCanonicalEmptySupportBin,
  isSupportInternalRel,
  isTextSupportFile,
  normalizeSupportRel,
  readSupportProjectState,
  resolveConfigRootFromFile,
  resolveSupportTarget,
  supportBinPath,
  supportFileKind,
  supportObjectKeyFromCanonicalRel,
  supportObjectLabel,
  supportVendorCopyPath,
  supportVendorDirPath,
} from '../../infra/support';
import {
  buildSyntheticSupportBin,
  createSupportProjectFixture,
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  minimalObjectXml,
  TEST_CONFIG_NAME,
  TEST_CONFIG_UUID,
  TEST_EDITABLE_UUID,
  writeFiles,
  writeSupportBin,
} from './support/supportUpdateFixtures';

suite('SupportProjectState и SupportTarget', () => {
  test('resolveConfigRootFromFile находит Configuration.xml для корня и вложенного файла', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Объект/Ext/ObjectModule.bsl': 'Процедура А()\nКонецПроцедуры\n',
      });
      assert.strictEqual(
        resolveConfigRootFromFile(path.join(configRoot, 'Configuration.xml')),
        path.resolve(configRoot)
      );
      assert.strictEqual(
        resolveConfigRootFromFile(path.join(configRoot, 'Catalogs', 'Объект', 'Ext', 'ObjectModule.bsl')),
        path.resolve(configRoot)
      );
      assert.strictEqual(resolveConfigRootFromFile(path.join(root, 'missing', 'File.xml')), undefined);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('resolveSupportTarget различает конфигурацию и объект, читает uuid и сообщает об отсутствии корня', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект'),
      });
      const configuration = resolveSupportTarget(path.join(configRoot, 'Configuration.xml'));
      assert.strictEqual(configuration.kind, 'configuration');
      assert.strictEqual(configuration.configRoot, path.resolve(configRoot));
      assert.strictEqual(configuration.uuid, TEST_CONFIG_UUID);
      const object = resolveSupportTarget(path.join(configRoot, 'Catalogs', 'Объект.xml'));
      assert.strictEqual(object.kind, 'object');
      assert.strictEqual(object.uuid, TEST_EDITABLE_UUID);
      assert.throws(
        () => resolveSupportTarget(path.join(root, 'no-root', 'Catalogs', 'Объект.xml')),
        /Не найден корень конфигурации/
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('normalizeSupportRel, canonicalSupportRel и isSupportInternalRel', () => {
    assert.strictEqual(normalizeSupportRel('.\\Catalogs\\Объект.xml'), 'Catalogs/Объект.xml');
    assert.strictEqual(canonicalSupportRel('Catalogs/Объект/Объект.xml'), 'Catalogs/Объект.xml');
    assert.strictEqual(canonicalSupportRel('Catalogs/Объект.xml'), 'Catalogs/Объект.xml');
    assert.strictEqual(canonicalSupportRel('Ext/ManagedApplicationModule.bsl'), 'Ext/ManagedApplicationModule.bsl');
    assert.strictEqual(canonicalSupportRel('Catalogs/Объект/Ext/ObjectModule.bsl'), 'Catalogs/Объект/Ext/ObjectModule.bsl');
    assert.strictEqual(canonicalSupportRel('Catalogs/Подчиненный/Имя/Имя.xml'), 'Catalogs/Подчиненный/Имя.xml');
    assert.strictEqual(canonicalSupportRel('Одиночный.xml'), 'Одиночный.xml');
    assert.strictEqual(canonicalSupportRel('Catalogs/Объект/Other.xml'), 'Catalogs/Объект/Other.xml');

    assert.strictEqual(isSupportInternalRel('ConfigDumpInfo.xml'), true);
    assert.strictEqual(isSupportInternalRel('Ext/ParentConfigurations.bin'), true);
    assert.strictEqual(isSupportInternalRel('Ext/ParentConfigurations/Конфиг.cf'), true);
    assert.strictEqual(isSupportInternalRel('.onecdev'), true);
    assert.strictEqual(isSupportInternalRel('.onecdev/support/backups'), true);
    assert.strictEqual(isSupportInternalRel('Configuration.xml'), false);
  });

  test('objectKey, label, fileKind и isTextSupportFile', () => {
    assert.strictEqual(supportObjectKeyFromCanonicalRel('Configuration.xml'), '');
    assert.strictEqual(supportObjectKeyFromCanonicalRel('Ext/ManagedApplicationModule.bsl'), '');
    assert.strictEqual(supportObjectKeyFromCanonicalRel('Catalogs/Объект.xml'), 'Catalogs/Объект');
    assert.strictEqual(supportObjectKeyFromCanonicalRel('Catalogs/Объект/Ext/ObjectModule.bsl'), 'Catalogs/Объект');
    assert.strictEqual(supportObjectKeyFromCanonicalRel('Catalogs/Объект'), 'Catalogs/Объект');
    assert.strictEqual(supportObjectKeyFromCanonicalRel('ОтдельныйФайл'), 'ОтдельныйФайл');
    assert.strictEqual(supportObjectLabel(''), 'Конфигурация');
    assert.strictEqual(supportObjectLabel('Catalogs/Объект'), 'Catalogs/Объект');

    assert.strictEqual(supportFileKind('Catalogs/Объект/Ext/ObjectModule.bsl'), 'module');
    assert.strictEqual(supportFileKind('Catalogs/Объект.xml'), 'xml');
    assert.strictEqual(supportFileKind('Ext/Картинка.png'), 'other');
    assert.strictEqual(isTextSupportFile('Catalogs/Объект/Ext/ObjectModule.bsl'), true);
    assert.strictEqual(isTextSupportFile('Catalogs/Объект.xml'), true);
    assert.strictEqual(isTextSupportFile('Ext/Файл.txt'), true);
    assert.strictEqual(isTextSupportFile('Ext/Страница.html'), true);
    assert.strictEqual(isTextSupportFile('Ext/Данные.json'), true);
    assert.strictEqual(isTextSupportFile('Ext/Картинка.png'), false);
  });

  test('supportVendorCopyPath использует имя конфигурации и проверяет опасные имена', () => {
    const configRoot = path.join('root', 'cf');
    assert.strictEqual(
      supportVendorCopyPath(configRoot, TEST_CONFIG_NAME),
      path.join(supportVendorDirPath(configRoot), `${TEST_CONFIG_NAME}.cf`)
    );
    assert.strictEqual(supportBinPath(configRoot), path.join(configRoot, 'Ext', 'ParentConfigurations.bin'));
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\0b']) {
      assert.throws(() => supportVendorCopyPath(configRoot, bad), /Недопустимое имя конфигурации/);
    }
  });

  test('readSupportProjectState: отсутствие, пустой .bin, валидный и повреждённый', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      assert.strictEqual(readSupportProjectState(configRoot), undefined);

      writeSupportBin(configRoot, buildEmptySupportBin('\uFEFF{6,0,1}'));
      assert.strictEqual(readSupportProjectState(configRoot), undefined);

      writeSupportBin(configRoot, buildSyntheticSupportBin({
        records: [{ uuid: TEST_CONFIG_UUID, code: 1 }],
      }));
      const state = readSupportProjectState(configRoot);
      assert.ok(state);
      assert.strictEqual(state.vendorCopyExists, false);
      assert.strictEqual(state.vendorCopyPath, supportVendorCopyPath(configRoot, TEST_CONFIG_NAME));
      assert.strictEqual(state.document.records.length, 1);

      writeSupportBin(configRoot, 'повреждён');
      assert.throws(() => readSupportProjectState(configRoot), /ParentConfigurations\.bin не распознан/);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('readSupportProjectState видит копию поставщика под именем конфигурации', () => {
    const fixture = createSupportProjectFixture();
    try {
      const state = readSupportProjectState(fixture.configRoot);
      assert.ok(state);
      assert.strictEqual(state.vendorCopyExists, true);
      assert.strictEqual(state.vendorCopyPath, fixture.vendorCopyPath);
    } finally {
      fixture.dispose();
    }
  });

  test('isCanonicalEmptySupportBin принимает BOM и пробелы', () => {
    assert.strictEqual(isCanonicalEmptySupportBin('\uFEFF{6,0,0,0,1,0}'), true);
    assert.strictEqual(isCanonicalEmptySupportBin(' { 6 , 0 , 0 , 0 , 1 , 0 } '), true);
    assert.strictEqual(isCanonicalEmptySupportBin('{6,1,0,0,1,0}'), false);
  });
});
