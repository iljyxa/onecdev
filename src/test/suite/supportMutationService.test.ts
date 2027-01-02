import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildEmptySupportBin,
  readSupportProjectState,
  supportBinPath,
  supportVendorDirPath,
  SupportInfoService,
} from '../../infra/support';
import {
  disableSupport,
  setConfigurationChangesAllowed,
  setObjectSupportMode,
} from '../../infra/support/SupportMutationService';
import { EXAMPLE_CF_ROOTS, buildSupportFixtureRoot } from './support/realConfigFixtures';
import {
  disposeTempRoot,
  makeTempRoot,
  minimalObjectXml,
  parseBinDocumentOrThrow,
  TEST_CONFIG_UUID,
  TEST_EDITABLE_UUID,
  writeFiles,
  writeSupportBin,
} from './support/supportUpdateFixtures';

function copyRealVendorCopy(configRoot: string): string {
  const sourceDir = path.join(EXAMPLE_CF_ROOTS['2.20'], 'Ext', 'ParentConfigurations');
  const sourceFile = fs.readdirSync(sourceDir).find((name) => name.toLowerCase().endsWith('.cf'));
  assert.ok(sourceFile, 'в фикстуре example нет копии поставщика .cf');
  const state = readSupportProjectState(configRoot);
  assert.ok(state, 'у тестового корня должна быть поддержка');
  fs.mkdirSync(path.dirname(state.vendorCopyPath), { recursive: true });
  fs.copyFileSync(path.join(sourceDir, sourceFile), state.vendorCopyPath);
  return state.vendorCopyPath;
}

function supportCode(configRoot: string, uuid: string): number | undefined {
  const state = readSupportProjectState(configRoot);
  return state?.document.records.find((record) => record.uuid === uuid.toLowerCase())?.code;
}

suite('SupportMutationService — смена режимов и снятие с поддержки', () => {
  test('setObjectSupportMode переводит объект в removed/locked/editable и создаёт бэкап', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      copyRealVendorCopy(fixture.configRoot);
      const uuid = readUuid(fixture.prihodTovaraXmlPath);
      const binBefore = fs.readFileSync(fixture.configRoot + '/Ext/ParentConfigurations.bin', 'utf-8');
      assert.ok(binBefore.startsWith('\uFEFF'));

      const removed = setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.prihodTovaraXmlPath,
        mode: 'removed',
        now: new Date('2027-01-02T00:00:00.000Z'),
      });
      assert.strictEqual(removed.changesForbidden, false);
      assert.strictEqual(removed.changedFiles.length, 1);
      assert.ok(removed.backupDir);
      assert.notStrictEqual(removed.previousText, removed.nextText);
      assert.strictEqual(fs.readFileSync(removed.backupDir + '/files/Ext/ParentConfigurations.bin', 'utf-8'), binBefore);
      assert.strictEqual(supportCode(fixture.configRoot, uuid), 2);
      const binAfter = fs.readFileSync(fixture.configRoot + '/Ext/ParentConfigurations.bin', 'utf-8');
      assert.ok(binAfter.startsWith('\uFEFF'), 'BOM сохранён');

      const repeated = setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.prihodTovaraXmlPath,
        mode: 'removed',
      });
      assert.strictEqual(repeated.changesForbidden, false);
      assert.strictEqual(repeated.changedFiles.length, 0);
      assert.strictEqual(repeated.backupDir, undefined);
      assert.strictEqual(repeated.previousText, repeated.nextText);

      const locked = setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.prihodTovaraXmlPath,
        mode: 'locked',
      });
      assert.strictEqual(locked.changedFiles.length, 1);
      assert.strictEqual(supportCode(fixture.configRoot, uuid), 0);

      setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.kontragentyXmlPath,
        mode: 'editable',
      });
      assert.strictEqual(supportCode(fixture.configRoot, readUuid(fixture.kontragentyXmlPath)), 1);
    } finally {
      fixture.dispose();
    }
  });

  test('setObjectSupportMode отклоняет конфигурацию, чужой корень, объект вне поддержки и отсутствие uuid', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      assert.throws(
        () => setObjectSupportMode({
          workspaceRoot: fixture.tempDir,
          configRoot: fixture.configRoot,
          targetXmlPath: fixture.configurationXmlPath,
          mode: 'editable',
        }),
        /Режим поддержки конфигурации меняется/
      );
      const otherRoot = makeTempRoot();
      try {
        writeFiles(otherRoot, {
          'Configuration.xml': minimalObjectXml('Configuration', TEST_CONFIG_UUID, 'Другая'),
          'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект'),
        });
        assert.throws(
          () => setObjectSupportMode({
            workspaceRoot: fixture.tempDir,
            configRoot: fixture.configRoot,
            targetXmlPath: path.join(otherRoot, 'Catalogs', 'Объект.xml'),
            mode: 'editable',
          }),
          /не принадлежит указанному корню/
        );
      } finally {
        disposeTempRoot(otherRoot);
      }
      assert.throws(
        () => setObjectSupportMode({
          workspaceRoot: fixture.tempDir,
          configRoot: fixture.configRoot,
          targetXmlPath: fixture.ownCatalogXmlPath,
          mode: 'removed',
        }),
        /отсутствует в данных поддержки/
      );
      const noUuidRoot = makeTempRoot();
      try {
        writeFiles(noUuidRoot, {
          'Configuration.xml':
            '<MetaDataObject><Configuration uuid="11111111-1111-1111-1111-111111111111"></Configuration></MetaDataObject>',
          'Catalogs/БезUuid.xml': '<MetaDataObject><Catalog uuid="not-a-guid"></Catalog></MetaDataObject>',
        });
        assert.throws(
          () => setObjectSupportMode({
            workspaceRoot: noUuidRoot,
            configRoot: noUuidRoot,
            targetXmlPath: path.join(noUuidRoot, 'Catalogs', 'БезUuid.xml'),
            mode: 'editable',
          }),
          /Не удалось определить uuid объекта/
        );
      } finally {
        disposeTempRoot(noUuidRoot);
      }
    } finally {
      fixture.dispose();
    }
  });

  test('запрет изменений: редактирование требует копию поставщика и снимает запрет', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      assert.throws(
        () => setObjectSupportMode({
          workspaceRoot: fixture.tempDir,
          configRoot: fixture.configRoot,
          targetXmlPath: fixture.prihodTovaraXmlPath,
          mode: 'editable',
        }),
        /Не найдена копия конфигурации поставщика/
      );
      copyRealVendorCopy(fixture.configRoot);
      const uuid = readUuid(fixture.prihodTovaraXmlPath);
      const result = setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.prihodTovaraXmlPath,
        mode: 'removed',
      });
      assert.strictEqual(result.changesForbidden, false);
      const parsed = parseBinDocumentOrThrow(fs.readFileSync(result.changedFiles[0], 'utf-8'));
      assert.strictEqual(parsed.header.changesForbidden, false);
      assert.strictEqual(parsed.header.vendorCopyMatches, false);
      assert.strictEqual(parsed.records.find((record) => record.uuid === uuid)?.code, 2);
    } finally {
      fixture.dispose();
    }
  });

  test('в режиме запрета смена на locked не снимает флаг и не требует копии поставщика', () => {
    const fixture = buildSupportFixtureRoot('forbidden');
    try {
      const uuid = readUuid(fixture.avansovyOtchetXmlPath);
      assert.strictEqual(supportCode(fixture.configRoot, uuid), 0);
      const result = setObjectSupportMode({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        targetXmlPath: fixture.avansovyOtchetXmlPath,
        mode: 'locked',
      });
      assert.strictEqual(result.changedFiles.length, 0);
      assert.strictEqual(result.changesForbidden, true);
      const parsed = parseBinDocumentOrThrow(fs.readFileSync(fixture.configRoot + '/Ext/ParentConfigurations.bin', 'utf-8'));
      assert.strictEqual(parsed.header.changesForbidden, true);
    } finally {
      fixture.dispose();
    }
  });

  test('setConfigurationChangesAllowed: запрет/разрешение, отсутствие копии и идемпотентность', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      const forbidden = setConfigurationChangesAllowed({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        allowed: false,
      });
      assert.strictEqual(forbidden.changesForbidden, true);
      assert.strictEqual(forbidden.changedFiles.length, 1);
      assert.ok(forbidden.backupDir);
      let parsed = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(parsed.header.changesForbidden, true);
      assert.strictEqual(parsed.header.vendorCopyMatches, true, 'без копии поставщика флаг копии = 1');

      assert.throws(
        () => setConfigurationChangesAllowed({
          workspaceRoot: fixture.tempDir,
          configRoot: fixture.configRoot,
          allowed: true,
        }),
        /Не найдена копия конфигурации поставщика/
      );
      copyRealVendorCopy(fixture.configRoot);
      const allowed = setConfigurationChangesAllowed({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        allowed: true,
      });
      assert.strictEqual(allowed.changesForbidden, false);
      assert.strictEqual(allowed.changedFiles.length, 1);
      parsed = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(parsed.header.changesForbidden, false);
      assert.strictEqual(parsed.header.vendorCopyMatches, false);

      const again = setConfigurationChangesAllowed({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        allowed: true,
      });
      assert.strictEqual(again.changedFiles.length, 0);
      assert.strictEqual(again.backupDir, undefined);
    } finally {
      fixture.dispose();
    }
  });

  test('запрет изменений при существующей копии поставщика оставляет флаг копии = 0', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      copyRealVendorCopy(fixture.configRoot);
      setConfigurationChangesAllowed({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        allowed: false,
      });
      const parsed = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(parsed.header.changesForbidden, true);
      assert.strictEqual(parsed.header.vendorCopyMatches, false);
    } finally {
      fixture.dispose();
    }
  });

  test('disableSupport пишет пустой .bin с BOM, удаляет копию поставщика и сохраняет бэкап', () => {
    const fixture = buildSupportFixtureRoot('normal');
    try {
      const vendorCopy = copyRealVendorCopy(fixture.configRoot);
      const binBefore = fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8');
      const info = new SupportInfoService({ appendLine: () => undefined });
      info.loadConfig(fixture.configRoot);
      assert.strictEqual(info.isLocked(fixture.prihodTovaraXmlPath), false);

      const result = disableSupport({
        workspaceRoot: fixture.tempDir,
        configRoot: fixture.configRoot,
        now: new Date('2027-01-02T01:02:03.000Z'),
      });
      assert.strictEqual(result.changesForbidden, false);
      assert.strictEqual(result.previousText, binBefore);
      assert.strictEqual(result.nextText, buildEmptySupportBin(binBefore));
      assert.strictEqual(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'), buildEmptySupportBin(binBefore));
      assert.strictEqual(fs.existsSync(supportVendorDirPath(fixture.configRoot)), false);
      assert.strictEqual(fs.existsSync(vendorCopy), false);
      assert.ok(result.backupDir);
      assert.strictEqual(
        fs.readFileSync(path.join(result.backupDir, 'files', 'Ext', 'ParentConfigurations.bin'), 'utf-8'),
        binBefore
      );
      assert.strictEqual(fs.existsSync(path.join(result.backupDir, 'files', 'Ext', 'ParentConfigurations')), true);

      info.loadConfig(fixture.configRoot, { invalidateCache: true });
      assert.strictEqual(info.getSupportMode(fixture.prihodTovaraXmlPath), 0);

      const again = disableSupport({ workspaceRoot: fixture.tempDir, configRoot: fixture.configRoot });
      assert.strictEqual(again.changedFiles.length, 0);
      assert.strictEqual(again.backupDir, undefined);
      assert.strictEqual(again.previousText, undefined);
      assert.strictEqual(again.nextText, undefined);
      assert.strictEqual(again.changesForbidden, false);
    } finally {
      fixture.dispose();
    }
  });

  test('disableSupport с пустым .bin удаляет только оставшийся каталог поставщика', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, {
        'Configuration.xml': '<MetaDataObject><Configuration uuid="11111111-1111-1111-1111-111111111111"/></MetaDataObject>',
        'Ext/ParentConfigurations/Old.cf': 'bytes',
      });
      writeSupportBin(configRoot, buildEmptySupportBin());
      const vendorDir = path.join(configRoot, 'Ext', 'ParentConfigurations');
      const result = disableSupport({ workspaceRoot: root, configRoot });
      assert.deepStrictEqual(result.changedFiles, [vendorDir]);
      assert.strictEqual(result.previousText, undefined);
      assert.strictEqual(result.nextText, undefined);
      assert.ok(result.backupDir);
      assert.strictEqual(fs.existsSync(vendorDir), false);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('disableSupport возвращает «нет изменений» при отсутствии данных поддержки', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, { 'Configuration.xml': '<MetaDataObject><Configuration/>' });
      const result = disableSupport({ workspaceRoot: root, configRoot });
      assert.deepStrictEqual(result.changedFiles, []);
      assert.strictEqual(result.backupDir, undefined);
      assert.strictEqual(result.previousText, undefined);
      assert.strictEqual(result.nextText, undefined);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('операции над .bin требуют данные поддержки и валидный файл', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, {
        'Configuration.xml': '<MetaDataObject><Configuration uuid="11111111-1111-1111-1111-111111111111"/></MetaDataObject>',
      });
      assert.throws(
        () => setConfigurationChangesAllowed({ workspaceRoot: root, configRoot, allowed: false }),
        /не находится на поддержке/
      );
      writeSupportBin(configRoot, 'мусор');
      assert.throws(
        () => setConfigurationChangesAllowed({ workspaceRoot: root, configRoot, allowed: false }),
        /ParentConfigurations\.bin не распознан/
      );
      assert.throws(
        () => disableSupport({ workspaceRoot: root, configRoot }),
        /ParentConfigurations\.bin не распознан/
      );
    } finally {
      disposeTempRoot(root);
    }
  });
});

function readUuid(xmlPath: string): string {
  const head = fs.readFileSync(xmlPath, 'utf-8').slice(0, 4096);
  const match = /uuid="([0-9a-fA-F-]{36})"/.exec(head);
  assert.ok(match);
  return match[1].toLowerCase();
}
