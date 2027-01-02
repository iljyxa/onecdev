import * as assert from 'assert';
import * as path from 'path';
import {
  parseSupportMergePlan,
  planSupportUpdate,
  type SupportMergePlan,
  type SupportMergePlanEntry,
} from '../../infra/support/SupportMergePlanner';
import {
  buildSyntheticSupportBin,
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  minimalObjectXml,
  TEST_CONFIG_UUID,
  TEST_REMOVED_UUID,
  writeFiles,
  writeSupportBin,
} from './support/supportUpdateFixtures';

const BASE_LINE = ['<?xml version="1.0" encoding="UTF-8"?>', '<MetaDataObject>', '<Base/>', '</MetaDataObject>', ''].join('\n');

function entryOf(plan: SupportMergePlan, rel: string): SupportMergePlanEntry | undefined {
  return plan.entries.find((entry) => entry.rel === rel);
}

function basicPlan(includeLocalDifferences: boolean): { plan: SupportMergePlan; root: string; dirs: { base: string; local: string; target: string } } {
  const root = makeTempRoot();
  const base = path.join(root, 'base');
  const local = path.join(root, 'local');
  const target = path.join(root, 'target');
  writeFiles(base, {
    'Configuration.xml': minimalConfigurationXml({ version: '1.0.0.1' }),
    'Catalogs/Объект.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Объект'),
    'Catalogs/Объект/Ext/ObjectModule.bsl': 'Процедура Старая()\nКонецПроцедуры\n',
    'Catalogs/Удаляемый.xml': BASE_LINE,
    'Catalogs/Локальный.xml': BASE_LINE,
    'Catalogs/Совпал.xml': BASE_LINE,
    'Catalogs/ЛокальноУдалён.xml': BASE_LINE,
    'Catalogs/ПоставщикУдалил.xml': BASE_LINE,
    'Catalogs/Глубокий.xml': BASE_LINE,
    'Bin/Файл.bin': Buffer.from([1, 2, 3]),
  });
  writeFiles(local, {
    'Configuration.xml': minimalConfigurationXml({ version: '1.0.0.1' }),
    'Catalogs/Объект.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Объект').replace('<Name>Объект</Name>', '<Name>Объект</Name><!-- local -->'),
    'Catalogs/Объект/Ext/ObjectModule.bsl': 'Процедура Локальная()\nКонецПроцедуры\n',
    'Catalogs/Удаляемый.xml': BASE_LINE,
    'Catalogs/Локальный.xml': BASE_LINE.replace('<Base/>', '<Local/>'),
    'Catalogs/Совпал.xml': BASE_LINE.replace('<Base/>', '<Same/>'),
    'Catalogs/ПоставщикУдалил.xml': BASE_LINE.replace('<Base/>', '<Local/>'),
    'Catalogs/ДобавленКонфликт.bsl': 'Локальная()\n',
    'Catalogs/Глубокий.xml': BASE_LINE,
    'Bin/Файл.bin': Buffer.from([1, 2, 3]),
    'Ext/ParentConfigurations/Config.cf': 'ignored',
    'ConfigDumpInfo.xml': 'ignored',
    '.onecdev/support/backups/x.bin': 'ignored',
  });
  writeFiles(target, {
    'Configuration.xml': minimalConfigurationXml({ version: '2.0.0.1' }),
    'Catalogs/Объект.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Объект').replace('<Name>Объект</Name>', '<Name>Объект</Name><!-- vendor -->'),
    'Catalogs/Объект/Ext/ObjectModule.bsl': 'Процедура Поставщика()\nКонецПроцедуры\n',
    'Catalogs/Добавляемый.xml': minimalObjectXml('Catalog', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Новый'),
    'Catalogs/Локальный.xml': BASE_LINE,
    'Catalogs/Совпал.xml': BASE_LINE.replace('<Base/>', '<Same/>'),
    'Catalogs/ЛокальноУдалён.xml': BASE_LINE.replace('<Base/>', '<Vendor/>'),
    'Catalogs/ДобавленКонфликт.bsl': 'Поставщик()\n',
    'Catalogs/Глубокий/Глубокий.xml': BASE_LINE.replace('<Base/>', '<Vendor/>'),
    'Bin/Файл.bin': Buffer.from([4, 5, 6, 7]),
  });
  const plan = planSupportUpdate({
    configRoot: local,
    baseXmlDir: base,
    targetXmlDir: target,
    oldVendorCf: path.join(root, 'old.cf'),
    newVendorCf: path.join(root, 'new.cf'),
    vendorName: 'Поставщик',
    baseVersion: '1.0.0.1',
    targetVersion: '2.0.0.1',
    workDir: root,
    includeLocalDifferences,
  });
  return { plan, root, dirs: { base, local, target } };
}

suite('SupportMergePlanner — трёхсторонний план обновления', () => {
  test('план без локальных отличий: write/delete/conflicts и объекты', () => {
    const { plan, root } = basicPlan(false);
    try {
      assert.strictEqual(plan.version, 1);
      assert.strictEqual(plan.vendorName, 'Поставщик');
      assert.strictEqual(plan.baseVersion, '1.0.0.1');
      assert.strictEqual(plan.targetVersion, '2.0.0.1');
      assert.strictEqual(plan.workDir, path.resolve(root));

      const config = entryOf(plan, 'Configuration.xml');
      assert.strictEqual(config?.action, 'write');
      assert.strictEqual(config.conflict, false);
      assert.strictEqual(config.objectKey, '');
      assert.strictEqual(config.objectLabel, 'Конфигурация');
      assert.strictEqual(config.kind, 'xml');

      const objectXml = entryOf(plan, 'Catalogs/Объект.xml');
      assert.strictEqual(objectXml?.action, 'conflict-write');
      assert.strictEqual(objectXml.conflict, true);
      assert.strictEqual(objectXml.canMerge, true);
      assert.strictEqual(objectXml.conflictKind, 'modified');
      assert.strictEqual(objectXml.objectKey, 'Catalogs/Объект');
      assert.strictEqual(objectXml.baseRel, 'Catalogs/Объект.xml');
      assert.strictEqual(objectXml.targetRel, 'Catalogs/Объект.xml');
      assert.strictEqual(objectXml.localRel, 'Catalogs/Объект.xml');

      const module = entryOf(plan, 'Catalogs/Объект/Ext/ObjectModule.bsl');
      assert.strictEqual(module?.kind, 'module');
      assert.strictEqual(module.canMerge, true);
      assert.strictEqual(module.conflictKind, 'modified');

      const deleted = entryOf(plan, 'Catalogs/Удаляемый.xml');
      assert.strictEqual(deleted?.action, 'delete');
      assert.strictEqual(deleted.vendorHash, null);

      const added = entryOf(plan, 'Catalogs/Добавляемый.xml');
      assert.strictEqual(added?.action, 'write');
      assert.strictEqual(added.baseHash, null);
      assert.strictEqual(added.localHash, null);

      const localOnly = entryOf(plan, 'Catalogs/Локальный.xml');
      assert.strictEqual(localOnly, undefined, 'без includeLocalDifferences локальное отличие не попадает в план');
      assert.strictEqual(entryOf(plan, 'Catalogs/Совпал.xml'), undefined, 'совпавшие изменения не конфликт');

      const deletedLocally = entryOf(plan, 'Catalogs/ЛокальноУдалён.xml');
      assert.strictEqual(deletedLocally?.action, 'conflict-write');
      assert.strictEqual(deletedLocally.conflictKind, 'deleted-locally');
      assert.strictEqual(deletedLocally.canMerge, false);

      const deletedByVendor = entryOf(plan, 'Catalogs/ПоставщикУдалил.xml');
      assert.strictEqual(deletedByVendor?.action, 'conflict-delete');
      assert.strictEqual(deletedByVendor.conflictKind, 'deleted-by-vendor');
      assert.strictEqual(deletedByVendor.canMerge, false);

      const addedConflict = entryOf(plan, 'Catalogs/ДобавленКонфликт.bsl');
      assert.strictEqual(addedConflict?.action, 'conflict-write');
      assert.strictEqual(addedConflict.conflictKind, 'added');
      assert.strictEqual(addedConflict.canMerge, false, 'слияние добавленного без базы недоступно');

      const deep = entryOf(plan, 'Catalogs/Глубокий.xml');
      assert.strictEqual(deep?.action, 'write');
      assert.strictEqual(deep.targetRel, 'Catalogs/Глубокий/Глубокий.xml');

      const binary = entryOf(plan, 'Bin/Файл.bin');
      assert.strictEqual(binary?.kind, 'other');
      assert.strictEqual(binary.action, 'write');

      assert.strictEqual(entryOf(plan, 'Ext/ParentConfigurations.bin'), undefined);
      assert.strictEqual(entryOf(plan, 'Ext/ParentConfigurations/Config.cf'), undefined);
      assert.strictEqual(entryOf(plan, 'ConfigDumpInfo.xml'), undefined);
      assert.strictEqual(entryOf(plan, '.onecdev/support/backups/x.bin'), undefined);

      assert.strictEqual(plan.conflicts.length, 5);
      assert.ok(plan.autoChanges.every((entry) => entry.action === 'write' || entry.action === 'delete'));
      assert.strictEqual(plan.skippedRemoved.length, 0);

      const objectSummary = plan.objects.find((item) => item.objectKey === 'Catalogs/Объект');
      assert.ok(objectSummary);
      assert.strictEqual(objectSummary.changes, 2);
      assert.strictEqual(objectSummary.conflicts, 2);
      assert.strictEqual(plan.objects.find((item) => item.objectKey === 'Catalogs/Удаляемый')?.changes, 1);
      assert.deepStrictEqual(
        plan.objects.map((item) => item.objectLabel),
        [...plan.objects.map((item) => item.objectLabel)].sort((a, b) => a.localeCompare(b))
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('includeLocalDifferences добавляет локальные отличия как noop с localOnly', () => {
    const { plan, root } = basicPlan(true);
    try {
      const localOnly = entryOf(plan, 'Catalogs/Локальный.xml');
      assert.strictEqual(localOnly?.action, 'noop');
      assert.strictEqual(localOnly.localOnly, true);
      assert.strictEqual(localOnly.conflict, false);
      assert.strictEqual(localOnly.canMerge, false);
      assert.strictEqual(localOnly.objectKey, 'Catalogs/Локальный');
      assert.strictEqual(entryOf(plan, 'Catalogs/Совпал.xml'), undefined);
      assert.ok(plan.entries.some((entry) => entry.rel === 'Configuration.xml' && entry.localOnly !== true));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('includeLocalDifferences: файлы только локально и только в базе/цели дают noop с локальными ссылками', () => {
    const root = makeTempRoot();
    try {
      const base = path.join(root, 'base');
      const local = path.join(root, 'local');
      const target = path.join(root, 'target');
      const config = minimalConfigurationXml();
      const baseOnly = minimalObjectXml('Catalog', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'ТолькоБазовый');
      const localOnly = minimalObjectXml('Catalog', 'cccccccc-cccc-cccc-cccc-cccccccccccc', 'ТолькоЛокальный');
      writeFiles(base, { 'Configuration.xml': config, 'Catalogs/ТолькоБазовый.xml': baseOnly });
      writeFiles(local, { 'Configuration.xml': config, 'Catalogs/ТолькоЛокальный.xml': localOnly });
      writeFiles(target, { 'Configuration.xml': config, 'Catalogs/ТолькоБазовый.xml': baseOnly });
      const plan = planSupportUpdate({
        configRoot: local,
        baseXmlDir: base,
        targetXmlDir: target,
        oldVendorCf: path.join(root, 'old.cf'),
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'Поставщик',
        baseVersion: '1',
        targetVersion: '2',
        includeLocalDifferences: true,
      });
      const addedLocally = entryOf(plan, 'Catalogs/ТолькоЛокальный.xml');
      assert.strictEqual(addedLocally?.action, 'noop');
      assert.strictEqual(addedLocally.localOnly, true);
      assert.strictEqual(addedLocally.baseRel, undefined);
      assert.strictEqual(addedLocally.targetRel, undefined);
      assert.strictEqual(addedLocally.localRel, 'Catalogs/ТолькоЛокальный.xml');

      const absentLocally = entryOf(plan, 'Catalogs/ТолькоБазовый.xml');
      assert.strictEqual(absentLocally?.action, 'noop');
      assert.strictEqual(absentLocally.localOnly, true);
      assert.strictEqual(absentLocally.baseRel, 'Catalogs/ТолькоБазовый.xml');
      assert.strictEqual(absentLocally.targetRel, 'Catalogs/ТолькоБазовый.xml');
      assert.strictEqual(absentLocally.localRel, undefined);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('снятые с поддержки объекты пропускают изменения поставщика, включая локально удалённый XML', () => {
    const root = makeTempRoot();
    try {
      const base = path.join(root, 'base');
      const local = path.join(root, 'local');
      const target = path.join(root, 'target');
      const removedXml = minimalObjectXml('Catalog', TEST_REMOVED_UUID, 'Снят');
      writeFiles(base, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Снят.xml': removedXml,
        'Catalogs/Снят/Ext/ObjectModule.bsl': 'Старая()\n',
        'Catalogs/Активен.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Активен'),
      });
      writeFiles(local, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Снят/Ext/ObjectModule.bsl': 'Старая()\n',
        'Catalogs/Активен.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Активен'),
      });
      writeFiles(target, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Снят.xml': removedXml.replace('<Name>Снят</Name>', '<Name>Снят</Name><!-- vendor -->'),
        'Catalogs/Снят/Ext/ObjectModule.bsl': 'Новая()\n',
        'Catalogs/Активен.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Активен')
          .replace('<Name>Активен</Name>', '<Name>Активен</Name><!-- vendor -->'),
      });
      writeSupportBin(local, buildSyntheticSupportBin({
        bom: false,
        records: [
          { uuid: TEST_CONFIG_UUID, code: 1 },
          { uuid: TEST_REMOVED_UUID, code: 2 },
        ],
      }));
      const plan = planSupportUpdate({
        configRoot: local,
        baseXmlDir: base,
        targetXmlDir: target,
        oldVendorCf: path.join(root, 'old.cf'),
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'Поставщик',
        baseVersion: '1',
        targetVersion: '2',
      });
      assert.strictEqual(entryOf(plan, 'Catalogs/Активен.xml')?.action, 'write');
      const removedEntries = plan.entries.filter((entry) => entry.objectKey === 'Catalogs/Снят');
      assert.strictEqual(removedEntries.length, 2);
      assert.ok(removedEntries.every((entry) => entry.action === 'skip-removed'));
      assert.ok(removedEntries.every((entry) => !entry.conflict));
      assert.strictEqual(entryOf(plan, 'Catalogs/Снят.xml')?.localRel, undefined);
      assert.strictEqual(plan.skippedRemoved.length, 2);
      assert.strictEqual(plan.conflicts.length, 0);
      assert.strictEqual(plan.objects.some((item) => item.objectKey === 'Catalogs/Снят'), false);
      assert.ok(plan.objects.some((item) => item.objectKey === 'Catalogs/Активен'));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('дубликат uuid: более строгий режим не даёт считать объект снятым; снятая конфигурация пропускается', () => {
    const root = makeTempRoot();
    try {
      const base = path.join(root, 'base');
      const local = path.join(root, 'local');
      const target = path.join(root, 'target');
      const configV1 = minimalConfigurationXml({ version: '1' });
      const configV2 = minimalConfigurationXml({ version: '2' });
      const objectV1 = minimalObjectXml('Catalog', TEST_REMOVED_UUID, 'Объект');
      const objectV2 = minimalObjectXml('Catalog', TEST_REMOVED_UUID, 'Объект').replace('<Name>Объект</Name>', '<Name>Объект</Name><!-- v2 -->');
      writeFiles(base, { 'Configuration.xml': configV1, 'Catalogs/Объект.xml': objectV1 });
      writeFiles(local, { 'Configuration.xml': configV1, 'Catalogs/Объект.xml': objectV1 });
      writeFiles(target, { 'Configuration.xml': configV2, 'Catalogs/Объект.xml': objectV2 });
      writeSupportBin(local, buildSyntheticSupportBin({
        bom: false,
        records: [
          { uuid: TEST_CONFIG_UUID, code: 1 },
          { uuid: TEST_REMOVED_UUID, code: 2 },
          { uuid: TEST_REMOVED_UUID, code: 0 },
          { uuid: TEST_REMOVED_UUID, code: 9 as unknown as 0 },
        ],
      }));
      const plan = planSupportUpdate({
        configRoot: local,
        baseXmlDir: base,
        targetXmlDir: target,
        oldVendorCf: path.join(root, 'old.cf'),
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'Поставщик',
        baseVersion: '1',
        targetVersion: '2',
      });
      assert.strictEqual(entryOf(plan, 'Catalogs/Объект.xml')?.action, 'write');
      assert.strictEqual(plan.skippedRemoved.length, 0);

      writeSupportBin(local, buildSyntheticSupportBin({
        bom: false,
        records: [{ uuid: TEST_CONFIG_UUID, code: 2 }],
      }));
      const skippedConfig = planSupportUpdate({
        configRoot: local,
        baseXmlDir: base,
        targetXmlDir: target,
        oldVendorCf: path.join(root, 'old.cf'),
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'Поставщик',
        baseVersion: '1',
        targetVersion: '2',
      });
      assert.strictEqual(entryOf(skippedConfig, 'Configuration.xml')?.action, 'skip-removed');
      assert.strictEqual(entryOf(skippedConfig, 'Configuration.xml')?.objectKey, '');
    } finally {
      disposeTempRoot(root);
    }
  });

  test('parseSupportMergePlan: валидация, значения по умолчанию и пересчёт сводок', () => {
    const minimalEntries = [
      { rel: 'A.xml', canonicalRel: 'A.xml', objectKey: 'A', objectLabel: 'A', action: 'write', conflict: false, localHash: null },
      { rel: 'B.xml', canonicalRel: 'B.xml', objectKey: 'B', objectLabel: 'B', action: 'conflict-write', conflict: true, localHash: 'l' },
      { rel: 'C.xml', canonicalRel: 'C.xml', objectKey: 'C', objectLabel: 'C', action: 'skip-removed', conflict: false, localHash: null },
    ];
    const parsed = parseSupportMergePlan(JSON.stringify({
      version: 1,
      configRoot: '/cfg',
      baseXmlDir: '/base',
      targetXmlDir: '/target',
      oldVendorCf: '/old.cf',
      newVendorCf: '/new.cf',
      vendorName: 'V',
      entries: minimalEntries,
    }));
    assert.strictEqual(parsed.baseVersion, '');
    assert.strictEqual(parsed.targetVersion, '');
    assert.strictEqual(parsed.workDir, undefined);
    assert.strictEqual(parsed.conflicts.length, 1);
    assert.strictEqual(parsed.autoChanges.length, 1);
    assert.strictEqual(parsed.skippedRemoved.length, 1);
    assert.strictEqual(parsed.objects.length, 2);
    assert.strictEqual(parsed.objects.find((item) => item.objectKey === 'A')?.changes, 1);
    assert.strictEqual(parsed.objects.some((item) => item.objectKey === 'C'), false);

    const withObjects = parseSupportMergePlan(JSON.stringify({
      version: 1,
      configRoot: '/cfg',
      baseXmlDir: '/base',
      targetXmlDir: '/target',
      oldVendorCf: '/old.cf',
      newVendorCf: '/new.cf',
      vendorName: 'V',
      baseVersion: '1',
      targetVersion: '2',
      workDir: '/work',
      entries: [],
      objects: [{ objectKey: 'X', objectLabel: 'X', changes: 1, conflicts: 0 }],
    }));
    assert.strictEqual(withObjects.workDir, '/work');
    assert.strictEqual(withObjects.objects.length, 1);

    assert.throws(() => parseSupportMergePlan('не json'), /не является JSON/);
    assert.throws(() => parseSupportMergePlan('null'), /не содержит объект плана/);
    assert.throws(() => parseSupportMergePlan('[]'), /не содержит объект плана/);
    assert.throws(() => parseSupportMergePlan('{"version":1}'), /неверный формат/);
    assert.throws(() => parseSupportMergePlan(JSON.stringify({
      version: 1,
      configRoot: '/cfg',
      baseXmlDir: '/base',
      targetXmlDir: '/target',
      oldVendorCf: '/old.cf',
      newVendorCf: '/new.cf',
      vendorName: 'V',
      entries: [null],
    })), /некорректную запись/);
    assert.throws(() => parseSupportMergePlan(JSON.stringify({
      version: 1,
      configRoot: '/cfg',
      baseXmlDir: '/base',
      targetXmlDir: '/target',
      oldVendorCf: '/old.cf',
      newVendorCf: '/new.cf',
      vendorName: 'V',
      entries: [{ rel: ' ', action: 'noop' }],
    })), /некорректную запись/);
    assert.throws(() => parseSupportMergePlan(JSON.stringify({
      version: 1,
      configRoot: '/cfg',
      baseXmlDir: '/base',
      targetXmlDir: '/target',
      oldVendorCf: '/old.cf',
      newVendorCf: '/new.cf',
      vendorName: 'V',
      entries: [{ rel: 'A.xml', action: 'delete-everything' }],
    })), /некорректную запись/);
  });
});
