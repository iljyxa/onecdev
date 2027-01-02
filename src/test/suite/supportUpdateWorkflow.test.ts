import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type { CancellationLike } from '../../infra/process';
import {
  cleanupSupportPendingDir,
  createSupportPendingDir,
  formatSupportPlanSummary,
  prepareSupportUpdate,
  supportPendingRoot,
  supportPlanLocalDifferences,
} from '../../infra/support/SupportUpdateWorkflow';
import type {
  PreparedVendorUpdate,
  PrepareVendorUpdateOptions,
  SupportPlatformService,
} from '../../infra/support/SupportPlatformService';
import { planSupportUpdate, parseSupportMergePlan } from '../../infra/support/SupportMergePlanner';
import {
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  minimalObjectXml,
  TEST_CONFIG_NAME,
  TEST_CONFIG_UUID,
  writeFiles,
  writeSupportBin,
  writeVendorCopy,
} from './support/supportUpdateFixtures';
import { buildSyntheticSupportBin } from './support/supportUpdateFixtures';

suite('SupportUpdateWorkflow — подготовка плана, временные каталоги и сводка', () => {
  function setupWorkflowFixture() {
    const root = makeTempRoot();
    const workspaceRoot = path.join(root, 'workspace');
    const configRoot = path.join(workspaceRoot, 'src', 'cf');
    const baseXmlDir = path.join(root, 'base-xml');
    const targetXmlDir = path.join(root, 'target-xml');
    const oldVendorCf = path.join(root, 'old.cf');
    const newVendorCf = path.join(root, 'new.cf');
    writeFiles(configRoot, {
      'Configuration.xml': minimalConfigurationXml({ version: '1.0.0.1' }),
      'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Объект').replace('<Name>Объект</Name>', '<Name>Объект</Name><!-- local -->'),
    });
    writeSupportBin(configRoot, buildSyntheticSupportBin({
      records: [{ uuid: TEST_CONFIG_UUID, code: 1 }],
    }));
    writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'OLD-CF');
    fs.writeFileSync(oldVendorCf, 'OLD-CF', 'utf-8');
    fs.writeFileSync(newVendorCf, 'NEW-CF', 'utf-8');
    writeFiles(baseXmlDir, {
      'Configuration.xml': minimalConfigurationXml({ version: '1.0.0.1' }),
      'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Объект'),
    });
    writeFiles(targetXmlDir, {
      'Configuration.xml': minimalConfigurationXml({ version: '2.0.0.1' }),
      'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_CONFIG_UUID, 'Объект').replace('<Name>Объект</Name>', '<Name>Объект</Name><!-- vendor -->'),
    });
    const calls: PrepareVendorUpdateOptions[] = [];
    const platform = {
      prepareVendorUpdate: (options: PrepareVendorUpdateOptions): Promise<PreparedVendorUpdate> => {
        calls.push(options);
        return Promise.resolve({
          baseXmlDir,
          targetXmlDir,
          oldVendorCf,
          newVendorCf,
          baseIdentity: { uuid: TEST_CONFIG_UUID, version: '1.0.0.1', vendor: 'V', name: TEST_CONFIG_NAME },
          targetIdentity: { uuid: TEST_CONFIG_UUID, version: '2.0.0.1', vendor: 'V', name: TEST_CONFIG_NAME },
        });
      },
    } as unknown as SupportPlatformService;
    return { root, workspaceRoot, configRoot, baseXmlDir, targetXmlDir, oldVendorCf, newVendorCf, calls, platform };
  }

  test('готовит план с локальными отличиями и сохраняет его в JSON', async () => {
    const fixture = setupWorkflowFixture();
    try {
      const planFile = path.join(fixture.root, 'nested', 'plan.json');
      const vendorFile = path.join(fixture.root, 'vendor.cf');
      fs.writeFileSync(vendorFile, 'VENDOR', 'utf-8');
      const logs: string[] = [];
      const prepared = await prepareSupportUpdate({
        workspaceRoot: fixture.workspaceRoot,
        configRoot: fixture.configRoot,
        vendorFile,
        includeLocalDifferences: true,
        workDir: path.join(fixture.root, 'work'),
        planFile,
        platform: fixture.platform,
        log: (line) => logs.push(line),
      });
      assert.strictEqual(prepared.planFile, path.resolve(planFile));
      assert.strictEqual(prepared.workDir, path.resolve(fixture.root, 'work'));
      assert.strictEqual(fs.existsSync(planFile), true);
      const parsed = parseSupportMergePlan(fs.readFileSync(planFile, 'utf-8'));
      assert.strictEqual(parsed.conflicts.length, 1);
      assert.strictEqual(parsed.targetVersion, '2.0.0.1');
      assert.strictEqual(supportPlanLocalDifferences(parsed).length, 0, 'локальный файл также изменён поставщиком');
      assert.strictEqual(fixture.calls.length, 1);
      assert.strictEqual(fixture.calls[0].oldVendorCf, path.join(fixture.configRoot, 'Ext', 'ParentConfigurations', `${TEST_CONFIG_NAME}.cf`));
      assert.strictEqual(fixture.calls[0].targetFile, path.resolve(vendorFile));
      assert.strictEqual(fixture.calls[0].projectConfigRoot, path.resolve(fixture.configRoot));
      assert.deepStrictEqual(logs, []);
    } finally {
      disposeTempRoot(fixture.root);
    }
  });

  test('без planFile и workDir создаёт pending-каталог и очищает его', async () => {
    const fixture = setupWorkflowFixture();
    try {
      const prepared = await prepareSupportUpdate({
        workspaceRoot: fixture.workspaceRoot,
        configRoot: fixture.configRoot,
        platform: fixture.platform,
        cancellationToken: undefined as CancellationLike | undefined,
      });
      assert.strictEqual(prepared.planFile, undefined);
      assert.ok(prepared.workDir.startsWith(supportPendingRoot(fixture.workspaceRoot) + path.sep));
      assert.strictEqual(fs.existsSync(prepared.workDir), true);
      assert.strictEqual(fs.existsSync(path.join(fixture.workspaceRoot, '.onecdev', '.gitignore')), true);
      cleanupSupportPendingDir(fixture.workspaceRoot, prepared.workDir);
      assert.strictEqual(fs.existsSync(prepared.workDir), false);

      cleanupSupportPendingDir(fixture.workspaceRoot, undefined);
      const outside = path.join(fixture.root, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
      cleanupSupportPendingDir(fixture.workspaceRoot, outside);
      assert.strictEqual(fs.existsSync(outside), true);
    } finally {
      disposeTempRoot(fixture.root);
    }
  });

  test('createSupportPendingDir создаёт уникальные каталоги и cleanup их удаляет', () => {
    const root = makeTempRoot();
    try {
      const workspaceRoot = path.join(root, 'ws');
      const first = createSupportPendingDir(workspaceRoot);
      const second = createSupportPendingDir(workspaceRoot);
      assert.notStrictEqual(first, second);
      assert.ok(fs.existsSync(first));
      cleanupSupportPendingDir(workspaceRoot, first);
      cleanupSupportPendingDir(workspaceRoot, second);
      assert.strictEqual(fs.existsSync(first), false);
      assert.strictEqual(fs.existsSync(second), false);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('валидация входа: корень, поддержка, копия поставщика и файл обновления', async () => {
    const root = makeTempRoot();
    const unusedPlatform = {} as unknown as SupportPlatformService;
    try {
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: root,
          configRoot: path.join(root, 'missing'),
        }),
        /Не найден корень конфигурации/
      );
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      await assert.rejects(
        () => prepareSupportUpdate({ workspaceRoot: root, configRoot, platform: unusedPlatform }),
        /не находится на поддержке/
      );
      writeSupportBin(configRoot, buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] }));
      await assert.rejects(
        () => prepareSupportUpdate({ workspaceRoot: root, configRoot, platform: unusedPlatform }),
        /Не найдена копия конфигурации поставщика/
      );
      writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'CF');
      const badUpdate = path.join(root, 'bad.txt');
      fs.writeFileSync(badUpdate, 'x');
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: root,
          configRoot,
          vendorFile: badUpdate,
          platform: unusedPlatform,
        }),
        /Ожидается файл \.cf или \.cfu/
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('ошибка подготовки удаляет автоматически созданный pending-каталог, явный WorkDir остаётся', async () => {
    const fixture = setupWorkflowFixture();
    try {
      const failing = {
        prepareVendorUpdate: (): Promise<PreparedVendorUpdate> => Promise.reject(new Error('сбой подготовки')),
      } as unknown as SupportPlatformService;
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: fixture.workspaceRoot,
          configRoot: fixture.configRoot,
          platform: failing,
        }),
        /сбой подготовки/
      );
      const pendingRoot = supportPendingRoot(fixture.workspaceRoot);
      assert.strictEqual(
        fs.existsSync(pendingRoot) ? fs.readdirSync(pendingRoot).length : 0,
        0,
        'автоматический pending-каталог удалён после ошибки'
      );
      const explicitWorkDir = path.join(fixture.root, 'explicit-work');
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: fixture.workspaceRoot,
          configRoot: fixture.configRoot,
          platform: failing,
          workDir: explicitWorkDir,
        }),
        /сбой подготовки/
      );
      assert.strictEqual(fs.existsSync(explicitWorkDir), true, 'явный WorkDir не удаляется');
    } finally {
      disposeTempRoot(fixture.root);
    }
  });

  test('без platform берёт v8Path из опции или env.json и падает до запуска платформы', async () => {
    const fixture = setupWorkflowFixture();
    try {
      const missing = path.join(fixture.root, 'no-1cv8.exe');
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: fixture.workspaceRoot,
          configRoot: fixture.configRoot,
          v8Path: missing,
        }),
        /Не найден исполняемый файл 1С/
      );
      fs.writeFileSync(
        path.join(fixture.workspaceRoot, 'env.json'),
        JSON.stringify({ default: { '--path': missing } }),
        'utf-8'
      );
      await assert.rejects(
        () => prepareSupportUpdate({
          workspaceRoot: fixture.workspaceRoot,
          configRoot: fixture.configRoot,
        }),
        /Не найден исполняемый файл 1С/
      );
    } finally {
      disposeTempRoot(fixture.root);
    }
  });

  test('formatSupportPlanSummary и supportPlanLocalDifferences', () => {
    const root = makeTempRoot();
    try {
      const base = path.join(root, 'base');
      const local = path.join(root, 'local');
      const target = path.join(root, 'target');
      writeFiles(base, {
        'Catalogs/Конфликт.xml': '<base/>',
        'Catalogs/Локальный.xml': '<base/>',
      });
      writeFiles(local, {
        'Catalogs/Конфликт.xml': '<local/>',
        'Catalogs/Локальный.xml': '<local/>',
      });
      writeFiles(target, {
        'Catalogs/Конфликт.xml': '<vendor/>',
        'Catalogs/Локальный.xml': '<base/>',
      });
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
      assert.strictEqual(supportPlanLocalDifferences(plan).length, 1);
      const summary = formatSupportPlanSummary(plan);
      assert.ok(summary.includes('Поставщик: Поставщик, версия 1 → 2'));
      assert.ok(summary.includes('Изменений поставщика: 0, конфликтов: 1'));
      assert.ok(summary.includes('Локальных отличий от копии поставщика: 1'));
      assert.ok(summary.includes('Объекты:'));
      assert.ok(summary.includes('Конфликты:'));
      assert.ok(summary.includes('Catalogs/Конфликт.xml (Catalogs/Конфликт, xml)'));

      const emptyPlan = planSupportUpdate({
        configRoot: path.join(root, 'empty-local'),
        baseXmlDir: path.join(root, 'empty-base'),
        targetXmlDir: path.join(root, 'empty-target'),
        oldVendorCf: path.join(root, 'old.cf'),
        newVendorCf: path.join(root, 'new.cf'),
        vendorName: 'П',
        baseVersion: '',
        targetVersion: '',
      });
      const emptySummary = formatSupportPlanSummary(emptyPlan);
      assert.ok(emptySummary.includes('версия — → —'));
      assert.ok(!emptySummary.includes('Локальных отличий'));
      assert.ok(!emptySummary.includes('Объекты:'));
      assert.ok(!emptySummary.includes('Конфликты:'));
    } finally {
      disposeTempRoot(root);
    }
  });
});
