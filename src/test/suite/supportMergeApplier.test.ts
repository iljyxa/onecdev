import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  applySupportUpdate,
  type SupportConflictPolicy,
} from '../../infra/support/SupportMergeApplier';
import {
  parseSupportMergePlan,
  planSupportUpdate,
  type SupportMergeChoice,
  type SupportMergePlan,
} from '../../infra/support/SupportMergePlanner';
import {
  supportBinPath,
  supportVendorCopyPath,
} from '../../infra/support';
import {
  buildSyntheticSupportBin,
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  minimalObjectXml,
  parseBinDocumentOrThrow,
  TEST_CONFIG_NAME,
  TEST_CONFIG_UUID,
  TEST_LOCKED_UUID,
  TEST_REMOVED_UUID,
  writeFiles,
  writeSupportBin,
  writeVendorCopy,
} from './support/supportUpdateFixtures';

interface UpdateFixture {
  readonly root: string;
  readonly configRoot: string;
  readonly baseDir: string;
  readonly targetDir: string;
  readonly oldVendorCf: string;
  readonly newVendorCf: string;
  readonly vendorCopyPath: string;
  readonly planFile: string;
  dispose(): void;
}

function setupUpdateFixture(): UpdateFixture {
  const root = makeTempRoot();
  const configRoot = path.join(root, 'project');
  const baseDir = path.join(root, 'base');
  const targetDir = path.join(root, 'target');
  const oldVendorCf = path.join(root, 'old-vendor.cf');
  const newVendorCf = path.join(root, 'new-vendor.cf');
  const planFile = path.join(root, 'plan.json');

  const baseConfig = minimalConfigurationXml({ version: '1.0.0.1' });
  const targetConfig = minimalConfigurationXml({ version: '2.0.0.1' });
  const mergeBase = 'line0\r\nline1\r\nline3\r\nline4\r\nline5\r\n';
  const mergeLocal = '\uFEFFline0\r\nL1\r\nline3\r\nline4\r\nline5\r\n';
  const mergeVendor = 'line0\nline1\nline3\nV4\nline5\n';
  const overlapBase = 'a\nb\nc\n';
  const overlapLocal = 'a\nLOCAL\nc\n';
  const overlapVendor = 'a\nVENDOR\nc\n';
  const removedXmlLocal = minimalObjectXml('Catalog', TEST_REMOVED_UUID, 'Снятый');

  writeFiles(baseDir, {
    'Configuration.xml': baseConfig,
    'Catalogs/Авто.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Авто').replace('<Name>Авто</Name>', '<Name>Авто</Name><!-- v1 -->'),
    'Catalogs/АвтоУдаление/Ext/ObjectModule.bsl': 'Удалить()\n',
    'Catalogs/Слияние.bsl': mergeBase,
    'Catalogs/СлияниеЛокальное.bsl': overlapBase,
    'Catalogs/ТолькоВендор.bin': Buffer.from([1, 2, 3]),
    'Catalogs/УдалитьПоПоставщику.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'УдалитьПоПоставщику'),
    'Catalogs/УдалитьОставить.xml': minimalObjectXml('Catalog', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'УдалитьОставить'),
    'Catalogs/УдалёнЛокально.xml': minimalObjectXml('Catalog', 'cccccccc-cccc-cccc-cccc-cccccccccccc', 'УдалёнЛокально'),
    'Catalogs/Снятый.xml': removedXmlLocal,
    'Catalogs/Снятый/Ext/ObjectModule.bsl': 'Старая()\n',
    'Catalogs/ЛокальнаяПравка.xml': minimalObjectXml('Catalog', 'dddddddd-dddd-dddd-dddd-dddddddddddd', 'ЛокальнаяПравка'),
    'Ext/ParentConfigurations.bin': buildSyntheticSupportBin({
      records: [
        { uuid: TEST_CONFIG_UUID, code: 1 },
        { uuid: TEST_REMOVED_UUID, code: 2 },
      ],
    }),
    'Ext/ParentConfigurations/ТестоваяКонфигурация.cf': 'OLD-VENDOR-CF',
  });
  writeFiles(configRoot, {
    'Configuration.xml': baseConfig,
    'Catalogs/Авто.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Авто').replace('<Name>Авто</Name>', '<Name>Авто</Name><!-- v1 -->'),
    'Catalogs/АвтоУдаление/Ext/ObjectModule.bsl': 'Удалить()\n',
    'Catalogs/Слияние.bsl': mergeLocal,
    'Catalogs/СлияниеЛокальное.bsl': overlapLocal,
    'Catalogs/ТолькоВендор.bin': Buffer.from([1, 2, 9]),
    'Catalogs/УдалитьПоПоставщику.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'УдалитьПоПоставщику')
      .replace('<Name>УдалитьПоПоставщику</Name>', '<Name>УдалитьПоПоставщику</Name><!-- local -->'),
    'Catalogs/УдалитьОставить.xml': minimalObjectXml('Catalog', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'УдалитьОставить')
      .replace('<Name>УдалитьОставить</Name>', '<Name>УдалитьОставить</Name><!-- local -->'),
    'Catalogs/Снятый.xml': removedXmlLocal,
    'Catalogs/Снятый/Ext/ObjectModule.bsl': 'Старая()\n',
    'Catalogs/ЛокальнаяПравка.xml': minimalObjectXml('Catalog', 'dddddddd-dddd-dddd-dddd-dddddddddddd', 'ЛокальнаяПравка')
      .replace('<Name>ЛокальнаяПравка</Name>', '<Name>ЛокальнаяПравка</Name><!-- local -->'),
  });
  writeSupportBin(configRoot, buildSyntheticSupportBin({
    records: [
      { uuid: TEST_CONFIG_UUID, code: 1 },
      { uuid: TEST_REMOVED_UUID, code: 2 },
    ],
  }));
  writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'OLD-VENDOR-CF');
  fs.writeFileSync(oldVendorCf, 'OLD-VENDOR-CF', 'utf-8');

  writeFiles(targetDir, {
    'Configuration.xml': targetConfig,
    'Catalogs/Авто.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Авто').replace('<Name>Авто</Name>', '<Name>Авто</Name><!-- v2 -->'),
    'Catalogs/Слияние.bsl': mergeVendor,
    'Catalogs/СлияниеЛокальное.bsl': overlapVendor,
    'Catalogs/ТолькоВендор.bin': Buffer.from([4, 5, 6]),
    'Catalogs/УдалёнЛокально.xml': minimalObjectXml('Catalog', 'cccccccc-cccc-cccc-cccc-cccccccccccc', 'УдалёнЛокально')
      .replace('<Name>УдалёнЛокально</Name>', '<Name>УдалёнЛокально</Name><!-- vendor -->'),
    'Catalogs/Снятый.xml': removedXmlLocal.replace('<Name>Снятый</Name>', '<Name>Снятый</Name><!-- vendor -->'),
    'Catalogs/Снятый/Ext/ObjectModule.bsl': 'Новая()\n',
    'Catalogs/ЛокальнаяПравка.xml': minimalObjectXml('Catalog', 'dddddddd-dddd-dddd-dddd-dddddddddddd', 'ЛокальнаяПравка'),
    'Ext/ParentConfigurations.bin': buildSyntheticSupportBin({
      vendorVersion: '2.0.0.1',
      vendorCopyMatches: true,
      changesForbidden: true,
      records: [
        { uuid: TEST_CONFIG_UUID, code: 0 },
        { uuid: TEST_REMOVED_UUID, code: 1 },
        { uuid: TEST_LOCKED_UUID, code: 0 },
      ],
    }),
  });
  fs.writeFileSync(newVendorCf, 'NEW-VENDOR-CF', 'utf-8');

  const plan = planSupportUpdate({
    configRoot,
    baseXmlDir: baseDir,
    targetXmlDir: targetDir,
    oldVendorCf,
    newVendorCf,
    vendorName: 'Поставщик',
    baseVersion: '1.0.0.1',
    targetVersion: '2.0.0.1',
    includeLocalDifferences: true,
  });
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), 'utf-8');
  return {
    root,
    configRoot,
    baseDir,
    targetDir,
    oldVendorCf,
    newVendorCf,
    vendorCopyPath: supportVendorCopyPath(configRoot, TEST_CONFIG_NAME),
    planFile,
    dispose: () => disposeTempRoot(root),
  };
}

function loadPlan(fixture: UpdateFixture) {
  return parseSupportMergePlan(fs.readFileSync(fixture.planFile, 'utf-8'));
}

function choicesForAllConflicts(plan: ReturnType<typeof loadPlan>, choice: SupportMergeChoice): Record<string, SupportMergeChoice> {
  const result: Record<string, SupportMergeChoice> = {};
  for (const entry of plan.conflicts) {
    result[entry.rel] = choice;
  }
  return result;
}

suite('SupportMergeApplier — применение обновления с решениями по конфликтам', () => {
  test('применяет автоизменения, решения take-vendor/keep-own/merge и обновляет .bin и копию поставщика', () => {
    const fixture = setupUpdateFixture();
    try {
      const plan = loadPlan(fixture);
      const decisions: Record<string, SupportMergeChoice> = {
        'Catalogs/Слияние.bsl': 'merge',
        'Catalogs/СлияниеЛокальное.bsl': 'merge',
        'Catalogs/УдалитьПоПоставщику.xml': 'take-vendor',
        'Catalogs/УдалитьОставить.xml': 'keep-own',
        'Catalogs/УдалёнЛокально.xml': 'take-vendor',
        'Catalogs/ТолькоВендор.bin': 'take-vendor',
      };
      const result = applySupportUpdate({
        workspaceRoot: fixture.root,
        plan,
        decisions,
        now: new Date('2027-01-02T00:00:00.000Z'),
      });

      assert.strictEqual(result.supportBinUpdated, true);
      assert.strictEqual(result.vendorCopyUpdated, true);
      assert.strictEqual(fs.readFileSync(fixture.vendorCopyPath, 'utf-8'), 'NEW-VENDOR-CF');
      assert.ok(result.backupDir);
      assert.strictEqual(fs.readFileSync(path.join(result.backupDir, 'files', path.relative(fixture.configRoot, fixture.vendorCopyPath)), 'utf-8'), 'OLD-VENDOR-CF');

      const bin = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(bin.header.changesForbidden, false, 'флаг проекта сохраняется');
      assert.strictEqual(bin.header.vendorCopyMatches, false);
      assert.strictEqual(bin.header.vendorVersion, '2.0.0.1');
      const codes = new Map(bin.records.map((record) => [record.uuid, record.code]));
      assert.strictEqual(codes.get(TEST_CONFIG_UUID), 1, 'режим существующей записи проекта сохранён');
      assert.strictEqual(codes.get(TEST_REMOVED_UUID), 2, 'режим removed сохранён');
      assert.strictEqual(codes.get(TEST_LOCKED_UUID), 0, 'новая запись взята из поставщика');

      assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/Авто.xml'), 'utf-8').includes('<!-- v2 -->'), true);
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/АвтоУдаление')), false, 'пустые родительские каталоги удалены');
      assert.deepStrictEqual([...fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/ТолькоВендор.bin'))], [4, 5, 6]);
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалитьПоПоставщику.xml')), false);
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалитьОставить.xml')), true);
      assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/УдалёнЛокально.xml'), 'utf-8').includes('<!-- vendor -->'), true);

      const merged = fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/Слияние.bsl'), 'utf-8');
      assert.ok(merged.startsWith('\uFEFF'), 'BOM локального файла сохранён');
      assert.ok(merged.includes('L1'));
      assert.ok(merged.includes('V4'));
      assert.ok(merged.includes('\r\n'));
      assert.ok(!merged.replace(/\r\n/g, '').includes('\n'));
      assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/СлияниеЛокальное.bsl'), 'utf-8'), 'a\nLOCAL\nc\n');

      assert.ok(result.mergedFiles.includes(path.join(fixture.configRoot, 'Catalogs/Слияние.bsl')));
      assert.ok(result.keptFiles.includes(path.join(fixture.configRoot, 'Catalogs/СлияниеЛокальное.bsl')));
      assert.ok(result.keptFiles.includes(path.join(fixture.configRoot, 'Catalogs/УдалитьОставить.xml')));
      assert.ok(!result.keptFiles.includes(path.join(fixture.configRoot, 'Catalogs/ЛокальнаяПравка.xml')));
      assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/ЛокальнаяПравка.xml'), 'utf-8').includes('<!-- local -->'), true);
      assert.ok(result.deletedFiles.includes(path.join(fixture.configRoot, 'Catalogs/УдалитьПоПоставщику.xml')));
      assert.ok(result.skippedRemovedFiles.includes(path.join(fixture.configRoot, 'Catalogs/Снятый.xml')));
      assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/Снятый/Ext/ObjectModule.bsl'), 'utf-8'), 'Старая()\n');
      assert.ok(result.changedFiles.includes(supportBinPath(fixture.configRoot)));
      assert.ok(result.changedFiles.includes(fixture.vendorCopyPath));
    } finally {
      fixture.dispose();
    }
  });

  test('конфликты без решений отклоняются с перечнем файлов; project не меняется', () => {
    const fixture = setupUpdateFixture();
    try {
      const plan = loadPlan(fixture);
      const before = fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8');
      assert.throws(
        () => applySupportUpdate({ workspaceRoot: fixture.root, plan, conflictPolicy: 'fail' }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Обновление содержит конфликты, требующие решения/);
          assert.ok(error.message.includes('Catalogs/Слияние.bsl'));
          assert.ok(error.message.includes('Catalogs/УдалитьПоПоставщику.xml'));
          return true;
        }
      );
      assert.strictEqual(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'), before);
    } finally {
      fixture.dispose();
    }
  });

  test('политики конфликтов: merge для несливаемого = keep-own, take-vendor и keep-own', () => {
    const fixture = setupUpdateFixture();
    try {
      const plan = loadPlan(fixture);
      const decisions: Record<string, SupportMergeChoice> = {};
      for (const entry of plan.conflicts) {
        if (entry.rel === 'Catalogs/Слияние.bsl') {
          decisions[entry.rel] = 'merge';
        } else if (entry.rel === 'Catalogs/УдалитьОставить.xml' || entry.rel === 'Catalogs/ТолькоВендор.bin') {
          decisions[entry.rel] = 'merge';
        } else {
          decisions[entry.rel] = 'keep-own';
        }
      }
      // Явное решение merge для несливаемого конфликта превращается в keep-own.
      const result = applySupportUpdate({ workspaceRoot: fixture.root, plan, decisions });
      assert.ok(result.keptFiles.includes(path.join(fixture.configRoot, 'Catalogs/ТолькоВендор.bin')));
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалитьПоПоставщику.xml')), true);
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалёнЛокально.xml')), false);
      assert.ok(result.keptFiles.includes(path.join(fixture.configRoot, 'Catalogs/УдалитьОставить.xml')));
    } finally {
      fixture.dispose();
    }
  });

  test('глобальная политика ConflictPolicy применяется ко всем конфликтам', () => {
    for (const policy of ['keep-own', 'take-vendor', 'merge'] as SupportConflictPolicy[]) {
      const fixture = setupUpdateFixture();
      try {
        const plan = loadPlan(fixture);
        const result = applySupportUpdate({ workspaceRoot: fixture.root, plan, conflictPolicy: policy });
        if (policy === 'keep-own') {
          assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалитьПоПоставщику.xml')), true);
          assert.ok(result.keptFiles.length > 0);
        } else if (policy === 'take-vendor') {
          assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Catalogs/УдалитьПоПоставщику.xml')), false);
          assert.strictEqual(fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/СлияниеЛокальное.bsl'), 'utf-8'), 'a\nVENDOR\nc\n');
        } else {
          assert.strictEqual(
            fs.readFileSync(path.join(fixture.configRoot, 'Catalogs/СлияниеЛокальное.bsl'), 'utf-8'),
            'a\nLOCAL\nc\n'
          );
          assert.ok(result.mergedFiles.length > 0);
          assert.ok(result.keptFiles.some((file) => file.endsWith('СлияниеЛокальное.bsl')));
        }
      } finally {
        fixture.dispose();
      }
    }
  });

  test('явное решение по canonicalRel и неизвестное решение', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'project');
      const baseDir = path.join(root, 'base');
      const targetDir = path.join(root, 'target');
      const oldVendorCf = path.join(root, 'old.cf');
      const newVendorCf = path.join(root, 'new.cf');
      const objectLocal = minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Объект');
      writeFiles(baseDir, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Объект.xml': objectLocal });
      writeFiles(configRoot, {
        'Configuration.xml': minimalConfigurationXml(),
        'Catalogs/Объект/Объект.xml': objectLocal.replace('</Properties>', '<!-- local --></Properties>'),
      });
      writeFiles(targetDir, {
        'Configuration.xml': minimalConfigurationXml({ version: '2' }),
        'Catalogs/Объект.xml': objectLocal.replace('</Properties>', '<!-- vendor --></Properties>'),
      });
      writeSupportBin(configRoot, buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] }));
      writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'old');
      fs.writeFileSync(oldVendorCf, 'old', 'utf-8');
      fs.writeFileSync(newVendorCf, 'new', 'utf-8');
      const plan = planSupportUpdate({
        configRoot,
        baseXmlDir: baseDir,
        targetXmlDir: targetDir,
        oldVendorCf,
        newVendorCf,
        vendorName: 'V',
        baseVersion: '1',
        targetVersion: '2',
      });
      const conflict = plan.conflicts[0];
      assert.ok(conflict);
      assert.strictEqual(conflict.rel, 'Catalogs/Объект/Объект.xml');
      assert.strictEqual(conflict.canonicalRel, 'Catalogs/Объект.xml');
      const result = applySupportUpdate({
        workspaceRoot: root,
        plan,
        decisions: { [conflict.canonicalRel]: 'take-vendor' },
      });
      assert.ok(result.writtenFiles.includes(path.join(configRoot, 'Catalogs/Объект/Объект.xml')));
      assert.strictEqual(
        fs.readFileSync(path.join(configRoot, 'Catalogs/Объект/Объект.xml'), 'utf-8').includes('<!-- vendor -->'),
        true
      );
      assert.throws(
        () => applySupportUpdate({
          workspaceRoot: root,
          plan,
          decisions: { [conflict.rel]: 'unknown' as unknown as SupportMergeChoice },
        }),
        /Неизвестное решение по конфликту/
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('устаревший план (файл изменён после планирования) отклоняется', () => {
    const fixture = setupUpdateFixture();
    try {
      const plan = loadPlan(fixture);
      fs.appendFileSync(path.join(fixture.configRoot, 'Catalogs/Авто.xml'), '<!-- changed after plan -->', 'utf-8');
      assert.throws(
        () => applySupportUpdate({
          workspaceRoot: fixture.root,
          plan,
          decisions: choicesForAllConflicts(plan, 'keep-own'),
        }),
        /Файл изменён после построения плана/
      );
    } finally {
      fixture.dispose();
    }
  });

  test('план сравнения с текущей копией и план без .bin отклоняются; нужна поддержка и разрешение изменений', () => {
    const fixture = setupUpdateFixture();
    try {
      const plan = loadPlan(fixture);
      assert.throws(
        () => applySupportUpdate({
          workspaceRoot: fixture.root,
          plan: { ...plan, oldVendorCf: plan.newVendorCf, baseXmlDir: plan.targetXmlDir },
        }),
        /План не содержит обновления поставщика/
      );
      const root = makeTempRoot();
      try {
        const configRoot = path.join(root, 'cf');
        writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
        assert.throws(
          () => applySupportUpdate({ workspaceRoot: root, plan: { ...plan, configRoot } }),
          /не находится на поддержке/
        );
        writeSupportBin(configRoot, buildSyntheticSupportBin({
          changesForbidden: true,
          records: [{ uuid: TEST_CONFIG_UUID, code: 1 }],
        }));
        assert.throws(
          () => applySupportUpdate({ workspaceRoot: root, plan: { ...plan, configRoot } }),
          /Изменения конфигурации запрещены/
        );
      } finally {
        disposeTempRoot(root);
      }
    } finally {
      fixture.dispose();
    }
  });

  test('путь записи вне корня, отсутствие нового .cf и пустой target без Configuration/.bin', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'project');
      const baseDir = path.join(root, 'base');
      const targetDir = path.join(root, 'target');
      const oldVendorCf = path.join(root, 'old.cf');
      writeFiles(baseDir, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.xml': '<A/>' });
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.xml': '<A/>' });
      writeFiles(targetDir, { 'Catalogs/Файл.xml': '<B/>' });
      writeSupportBin(configRoot, buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] }));
      writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'old');
      fs.writeFileSync(oldVendorCf, 'old', 'utf-8');
      const plan = planSupportUpdate({
        configRoot,
        baseXmlDir: baseDir,
        targetXmlDir: targetDir,
        oldVendorCf,
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'V',
        baseVersion: '1',
        targetVersion: '2',
      });
      assert.throws(
        () => applySupportUpdate({ workspaceRoot: root, plan }),
        /Не найден новый файл конфигурации поставщика/
      );
      assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs/Файл.xml'), 'utf-8'), '<A/>');

      const traversalPlan = {
        ...plan,
        entries: [{ ...plan.entries[0], rel: '../evil.xml', action: 'write' as const, conflict: false }],
        conflicts: [],
        newVendorCf: path.join(root, 'new.cf'),
      };
      fs.writeFileSync(traversalPlan.newVendorCf, 'new', 'utf-8');
      assert.throws(
        () => applySupportUpdate({ workspaceRoot: root, plan: traversalPlan }),
        /вне допустимого каталога/
      );
      const dotPlan = {
        ...traversalPlan,
        entries: [{ ...plan.entries[0], rel: '.', action: 'write' as const, conflict: false }],
      };
      assert.throws(
        () => applySupportUpdate({ workspaceRoot: root, plan: dotPlan }),
        /вне допустимого каталога/
      );

      const result = applySupportUpdate({ workspaceRoot: root, plan });
      assert.strictEqual(result.supportBinUpdated, true);
      const bin = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(configRoot), 'utf-8'));
      assert.strictEqual(bin.header.vendorVersion, '2');
      assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs/Файл.xml'), 'utf-8'), '<B/>');
    } finally {
      disposeTempRoot(root);
    }
  });

  test('без изменений .bin и копии поставщика они не перезаписываются', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'project');
      const baseDir = path.join(root, 'base');
      const targetDir = path.join(root, 'target');
      const oldVendorCf = path.join(root, 'old.cf');
      const newVendorCf = path.join(root, 'new.cf');
      const binText = buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] });
      writeFiles(baseDir, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.xml': '<A/>' });
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.xml': '<A/>' });
      writeFiles(targetDir, {
        'Catalogs/Файл.xml': '<B/>',
        'Ext/ParentConfigurations.bin': binText,
      });
      writeSupportBin(configRoot, binText);
      writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'same-bytes');
      fs.writeFileSync(oldVendorCf, 'same-bytes', 'utf-8');
      fs.writeFileSync(newVendorCf, 'same-bytes', 'utf-8');
      const plan = planSupportUpdate({
        configRoot,
        baseXmlDir: baseDir,
        targetXmlDir: targetDir,
        oldVendorCf,
        newVendorCf,
        vendorName: 'V',
        baseVersion: '1',
        targetVersion: '2',
      });
      const result = applySupportUpdate({ workspaceRoot: root, plan });
      assert.strictEqual(result.supportBinUpdated, false);
      assert.strictEqual(result.vendorCopyUpdated, false);
      assert.ok(result.writtenFiles.includes(path.join(configRoot, 'Catalogs/Файл.xml')));
      assert.ok(!result.changedFiles.includes(supportBinPath(configRoot)));
      assert.ok(!result.changedFiles.includes(supportVendorCopyPath(configRoot, TEST_CONFIG_NAME)));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('решение merge с недоступными файлами и keep-own сохраняют файл', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'project');
      const baseDir = path.join(root, 'base');
      const targetDir = path.join(root, 'target');
      const oldVendorCf = path.join(root, 'old.cf');
      const newVendorCf = path.join(root, 'new.cf');
      writeFiles(baseDir, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.bsl': 'base\n' });
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml(), 'Catalogs/Файл.bsl': 'local\n' });
      writeFiles(targetDir, { 'Configuration.xml': minimalConfigurationXml({ version: '2' }), 'Catalogs/Файл.bsl': 'vendor\n' });
      writeSupportBin(configRoot, buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] }));
      writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'old');
      fs.writeFileSync(oldVendorCf, 'old', 'utf-8');
      fs.writeFileSync(newVendorCf, 'new', 'utf-8');
      const plan = planSupportUpdate({
        configRoot,
        baseXmlDir: baseDir,
        targetXmlDir: targetDir,
        oldVendorCf,
        newVendorCf,
        vendorName: 'V',
        baseVersion: '1',
        targetVersion: '2',
      });
      const conflict = plan.conflicts[0];
      assert.ok(conflict);
      const decision: Record<string, SupportMergeChoice> = { [conflict.rel]: 'merge' };
      const broken = {
        ...plan,
        conflicts: [{ ...conflict, canMerge: false }],
        entries: [plan.entries.find((entry) => entry.conflict) ? { ...conflict, canMerge: false } : conflict],
      };
      const kept = applySupportUpdate({ workspaceRoot: root, plan: broken, decisions: decision });
      assert.ok(kept.keptFiles.includes(path.join(configRoot, 'Catalogs/Файл.bsl')));
      assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs/Файл.bsl'), 'utf-8'), 'local\n');

      const missingBaseRel = {
        ...plan,
        entries: [{ ...conflict, canMerge: true, baseRel: undefined, localRel: undefined }],
        conflicts: [{ ...conflict, canMerge: true, baseRel: undefined, localRel: undefined }],
      };
      const keptAgain = applySupportUpdate({ workspaceRoot: root, plan: missingBaseRel, decisions: decision });
      assert.ok(keptAgain.keptFiles.includes(path.join(configRoot, 'Catalogs/Файл.bsl')));

      const withoutTargetVersion: SupportMergePlan = {
        ...plan,
        targetVersion: '',
        entries: [],
        conflicts: [],
      };
      applySupportUpdate({ workspaceRoot: root, plan: withoutTargetVersion });

      const conflictWithoutTargetRel: SupportMergePlan = {
        ...plan,
        entries: [{ ...conflict, targetRel: undefined }],
        conflicts: [{ ...conflict, targetRel: undefined }],
      };
      applySupportUpdate({
        workspaceRoot: root,
        plan: conflictWithoutTargetRel,
        decisions: { [conflict.rel]: 'take-vendor' },
      });
      assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs/Файл.bsl'), 'utf-8'), 'vendor\n');

      fs.writeFileSync(path.join(configRoot, 'Catalogs/Файл.bsl'), 'local\n', 'utf-8');
      const writeWithoutTargetRel: SupportMergePlan = {
        ...plan,
        entries: [{
          ...conflict,
          action: 'write',
          conflict: false,
          canMerge: false,
          targetRel: undefined,
        }],
        conflicts: [],
      };
      applySupportUpdate({ workspaceRoot: root, plan: writeWithoutTargetRel });
      assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs/Файл.bsl'), 'utf-8'), 'vendor\n');
    } finally {
      disposeTempRoot(root);
    }
  });
});
