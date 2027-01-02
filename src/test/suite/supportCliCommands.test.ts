import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { CLI_COMMANDS } from '../../cli/commands';
import {
  parseSupportSetModeArgs,
  parseSupportDisableArgs,
  supportDisableSupport,
  supportSetMode,
} from '../../cli/commands/supportModeCommands';
import {
  parseSupportApplyUpdateArgs,
  parseSupportCompareArgs,
  parseSupportDecisions,
  parseSupportPrepareUpdateArgs,
  parseSupportUpdateArgs,
  supportApplyUpdate,
  supportCompare,
  supportPrepareUpdate,
  supportUpdate,
} from '../../cli/commands/supportUpdateCommands';
import {
  parseSupportDistributionArgs,
  supportCreateDistribution,
} from '../../cli/commands/supportDistributionCommand';
import { parseSupportMergePlan, planSupportUpdate } from '../../infra/support/SupportMergePlanner';
import {
  supportBinPath,
  supportVendorCopyPath,
} from '../../infra/support';
import type {
  CreateDistributionOptions,
  PreparedVendorUpdate,
  SupportPlatformService,
} from '../../infra/support/SupportPlatformService';
import {
  buildSyntheticSupportBin,
  createSupportProjectFixture,
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  minimalObjectXml,
  parseBinDocumentOrThrow,
  TEST_CONFIG_NAME,
  TEST_CONFIG_UUID,
  TEST_EDITABLE_UUID,
  writeFiles,
  writeSupportBin,
  writeVendorCopy,
} from './support/supportUpdateFixtures';

function fakePlatformFor(
  baseDir: string,
  targetDir: string,
  newVendorCf: string
): SupportPlatformService {
  return {
    prepareVendorUpdate: (): Promise<PreparedVendorUpdate> => Promise.resolve({
      baseXmlDir: baseDir,
      targetXmlDir: targetDir,
      oldVendorCf: path.join(baseDir, 'old.cf'),
      newVendorCf,
      baseIdentity: { uuid: TEST_CONFIG_UUID, version: '1.0.0.1', vendor: 'V', name: TEST_CONFIG_NAME },
      targetIdentity: { uuid: TEST_CONFIG_UUID, version: '2.0.0.1', vendor: 'V', name: TEST_CONFIG_NAME },
    }),
  } as unknown as SupportPlatformService;
}

function createCliProject() {
  const fixture = createSupportProjectFixture();
  const baseDir = path.join(fixture.root, 'base-xml');
  const targetDir = path.join(fixture.root, 'target-xml');
  const newVendorCf = path.join(fixture.root, 'new-vendor.cf');
  const configXml = minimalConfigurationXml({ version: '1.0.0.1' });
  const objectXml = minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект');
  const targetObjectXml = objectXml.replace('</Properties>', '<!-- vendor --></Properties>');
  writeFiles(baseDir, { 'Configuration.xml': configXml, 'Catalogs/Объект.xml': objectXml });
  writeFiles(targetDir, {
    'Configuration.xml': minimalConfigurationXml({ version: '2.0.0.1' }),
    'Catalogs/Объект.xml': targetObjectXml,
    'Catalogs/Новый.xml': minimalObjectXml('Catalog', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Новый'),
  });
  fs.writeFileSync(newVendorCf, 'NEW-VENDOR-CF', 'utf-8');
  return { fixture, baseDir, targetDir, newVendorCf };
}

suite('CLI поддержки — парсинг, регистрация и команды', () => {
  test('команды зарегистрированы в CLI_COMMANDS', () => {
    for (const name of [
      'support-set-mode',
      'support-disable-support',
      'support-compare',
      'support-prepare-update',
      'support-apply-update',
      'support-update',
      'support-create-distribution',
    ]) {
      assert.strictEqual(typeof CLI_COMMANDS[name], 'function', `${name} не зарегистрирована`);
    }
  });

  test('parseSupportSetModeArgs/parseSupportDisableArgs: режимы, TargetXml и корни проекта', () => {
    const fixture = createSupportProjectFixture();
    try {
      assert.throws(() => parseSupportSetModeArgs({ Mode: 'bad' }), /Mode must be one of/);
      assert.throws(
        () => parseSupportSetModeArgs({ Mode: 'removed', ConfigRoot: fixture.configRoot }),
        /TargetXml is required/
      );
      const objectXml = path.join(fixture.configRoot, 'Catalogs', 'Объект.xml');
      const fromTarget = parseSupportSetModeArgs({
        Mode: 'editable',
        TargetXml: objectXml,
        ProjectRoot: fixture.root,
      });
      assert.strictEqual(fromTarget.configRoot, path.resolve(fixture.configRoot));
      assert.strictEqual(fromTarget.targetXmlPath, path.resolve(objectXml));
      assert.strictEqual(fromTarget.workspaceRoot, path.resolve(fixture.root));

      const srcRoot = path.join(fixture.root, 'src', 'cf');
      writeFiles(srcRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const heuristic = parseSupportSetModeArgs({
        Mode: 'allow-changes',
        ConfigRoot: srcRoot,
      });
      assert.strictEqual(heuristic.workspaceRoot, path.resolve(fixture.root));
      assert.strictEqual(heuristic.targetXmlPath, undefined);

      const arbitrary = parseSupportSetModeArgs({
        Mode: 'forbid-changes',
        ConfigRoot: fixture.configRoot,
      });
      assert.strictEqual(arbitrary.workspaceRoot, process.cwd());

      const defaultRoot = parseSupportSetModeArgs({
        Mode: 'allow-changes',
        ProjectRoot: fixture.root,
      });
      assert.strictEqual(defaultRoot.configRoot, path.join(path.resolve(fixture.root), 'src', 'cf'));
      assert.throws(
        () => parseSupportSetModeArgs({ Mode: 'allow-changes', TargetXml: path.join(fixture.root, 'missing.xml') }),
        /Не найден корень конфигурации/
      );

      const disabled = parseSupportDisableArgs({
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
      });
      assert.strictEqual(disabled.configRoot, path.resolve(fixture.configRoot));
      assert.strictEqual(disabled.workspaceRoot, path.resolve(fixture.root));
    } finally {
      fixture.dispose();
    }
  });

  test('supportSetMode и supportDisableSupport исполняют файловые операции', () => {
    const fixture = createSupportProjectFixture();
    try {
      const objectXml = path.join(fixture.configRoot, 'Catalogs', 'Объект.xml');
      assert.strictEqual(supportSetMode({
        Mode: 'removed',
        TargetXml: objectXml,
        ProjectRoot: fixture.root,
      }), 0);
      const bin = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(bin.records.find((record) => record.uuid === TEST_EDITABLE_UUID)?.code, 2);

      assert.strictEqual(supportSetMode({
        Mode: 'forbid-changes',
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
      }), 0);
      let header = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(header.header.changesForbidden, true);

      assert.strictEqual(supportSetMode({
        Mode: 'allow-changes',
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
      }), 0);
      header = parseBinDocumentOrThrow(fs.readFileSync(supportBinPath(fixture.configRoot), 'utf-8'));
      assert.strictEqual(header.header.changesForbidden, false);

      assert.strictEqual(supportDisableSupport({
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
      }), 0);
      assert.strictEqual(fs.existsSync(supportVendorCopyPath(fixture.configRoot, TEST_CONFIG_NAME)), false);
      assert.strictEqual(fs.existsSync(path.join(fixture.configRoot, 'Ext', 'ParentConfigurations')), false);
      assert.strictEqual(supportDisableSupport({
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
      }), 0);
    } finally {
      fixture.dispose();
    }
  });

  test('parseSupportCompareArgs/PrepareUpdateArgs/UpdateArgs/ApplyUpdateArgs и решения', () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'src', 'cf');
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const compare = parseSupportCompareArgs({
        ConfigRoot: configRoot,
        VendorFile: path.join(root, 'vendor.cf'),
        PlanFile: path.join(root, 'plan.json'),
        WorkDir: path.join(root, 'work'),
        V8Path: process.execPath,
      });
      assert.strictEqual(compare.configRoot, path.resolve(configRoot));
      assert.strictEqual(compare.workspaceRoot, path.resolve(root));
      assert.strictEqual(compare.vendorFile, path.resolve(root, 'vendor.cf'));
      assert.strictEqual(compare.planFile, path.resolve(root, 'plan.json'));
      assert.strictEqual(compare.workDir, path.resolve(root, 'work'));
      assert.strictEqual(compare.v8Path, process.execPath);

      const explicit = parseSupportCompareArgs({
        ConfigRoot: configRoot,
        ProjectRoot: root,
      });
      assert.strictEqual(explicit.workspaceRoot, path.resolve(root));
      assert.strictEqual(explicit.vendorFile, undefined);

      assert.throws(
        () => parseSupportPrepareUpdateArgs({ ConfigRoot: configRoot, PlanFile: path.join(root, 'p.json') }),
        /UpdateFile is required/
      );
      assert.throws(
        () => parseSupportPrepareUpdateArgs({ ConfigRoot: configRoot, UpdateFile: path.join(root, 'u.cfu') }),
        /PlanFile is required/
      );
      const prepare = parseSupportPrepareUpdateArgs({
        ConfigRoot: configRoot,
        UpdateFile: path.join(root, 'u.cfu'),
        PlanFile: path.join(root, 'p.json'),
        ProjectRoot: root,
      });
      assert.strictEqual(prepare.vendorFile, path.resolve(root, 'u.cfu'));
      assert.strictEqual(prepare.planFile, path.resolve(root, 'p.json'));

      assert.throws(() => parseSupportApplyUpdateArgs({}), /PlanFile is required/);
      assert.throws(
        () => parseSupportApplyUpdateArgs({ PlanFile: path.join(root, 'p.json'), ConflictPolicy: 'bad' }),
        /ConflictPolicy must be one of/
      );
      const apply = parseSupportApplyUpdateArgs({
        PlanFile: path.join(root, 'p.json'),
        DecisionsFile: path.join(root, 'd.json'),
        ProjectRoot: root,
      });
      assert.strictEqual(apply.workspaceRoot, path.resolve(root));
      assert.strictEqual(apply.conflictPolicy, 'fail');
      assert.strictEqual(apply.decisionsFile, path.resolve(root, 'd.json'));
      const applyDefault = parseSupportApplyUpdateArgs({ PlanFile: path.join(root, 'p.json') });
      assert.strictEqual(applyDefault.workspaceRoot, process.cwd());
      assert.strictEqual(applyDefault.decisionsFile, undefined);
      assert.strictEqual(
        parseSupportApplyUpdateArgs({ PlanFile: path.join(root, 'p.json'), ConflictPolicy: 'merge', ProjectRoot: root }).conflictPolicy,
        'merge'
      );

      assert.throws(
        () => parseSupportUpdateArgs({ ConfigRoot: configRoot }),
        /UpdateFile is required/
      );
      const update = parseSupportUpdateArgs({
        ConfigRoot: configRoot,
        UpdateFile: path.join(root, 'u.cfu'),
        ConflictPolicy: 'keep-own',
        WorkDir: path.join(root, 'w'),
        ProjectRoot: root,
        V8Path: process.execPath,
      });
      assert.strictEqual(update.conflictPolicy, 'keep-own');
      assert.strictEqual(update.workDir, path.resolve(root, 'w'));
      assert.strictEqual(update.v8Path, process.execPath);
      assert.strictEqual(
        parseSupportUpdateArgs({ ConfigRoot: configRoot, UpdateFile: path.join(root, 'u.cfu'), ProjectRoot: root }).conflictPolicy,
        'fail'
      );
      assert.strictEqual(
        parseSupportUpdateArgs({
          ConfigRoot: configRoot,
          UpdateFile: path.join(root, 'u.cfu'),
          ConflictPolicy: '   ',
          ProjectRoot: root,
        }).conflictPolicy,
        'fail'
      );

      assert.deepStrictEqual(parseSupportDecisions('{"a.xml":"take-vendor"}'), { 'a.xml': 'take-vendor' });
      assert.deepStrictEqual(parseSupportDecisions('{"decisions":{"b.xml":"keep-own"}}'), { 'b.xml': 'keep-own' });
      assert.throws(() => parseSupportDecisions('{"decisions":[]}'), /Неизвестное решение/);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('supportCompare/supportPrepareUpdate удаляют автосозданный pending-каталог при ошибке подготовки', async () => {
    const fixture = createSupportProjectFixture();
    try {
      const failing = {
        prepareVendorUpdate: (): Promise<PreparedVendorUpdate> => Promise.reject(new Error('сбой подготовки')),
      } as unknown as SupportPlatformService;
      const pendingRoot = path.join(fixture.root, '.onecdev', 'support', 'pending');
      const updateFile = path.join(fixture.root, 'update.cfu');
      fs.writeFileSync(updateFile, 'CFU', 'utf-8');
      const runs = [
        () => supportCompare({
          ConfigRoot: fixture.configRoot,
          ProjectRoot: fixture.root,
          V8Path: process.execPath,
        }, failing),
        () => supportPrepareUpdate({
          ConfigRoot: fixture.configRoot,
          ProjectRoot: fixture.root,
          UpdateFile: updateFile,
          PlanFile: path.join(fixture.root, 'plan.json'),
          V8Path: process.execPath,
        }, failing),
      ];
      for (const run of runs) {
        await assert.rejects(run, /сбой подготовки/);
        assert.strictEqual(
          fs.existsSync(pendingRoot) ? fs.readdirSync(pendingRoot).length : 0,
          0,
          'pending-каталог удалён после ошибки'
        );
      }
    } finally {
      fixture.dispose();
    }
  });

  test('parseSupportDecisions отклоняет некорректный JSON и решения', () => {
    assert.throws(() => parseSupportDecisions('{'), /не является JSON/);
    assert.throws(() => parseSupportDecisions('[]'), /должен содержать объект/);
    assert.throws(() => parseSupportDecisions('null'), /должен содержать объект/);
    assert.throws(() => parseSupportDecisions('"x"'), /должен содержать объект/);
    assert.throws(() => parseSupportDecisions('{"a.xml":"unknown"}'), /Неизвестное решение/);
  });

  test('parseSupportDistributionArgs проверяет параметры и берёт копию поставщика по умолчанию', () => {
    const fixture = createSupportProjectFixture();
    try {
      const outDir = path.join(fixture.root, 'out');
      fs.mkdirSync(outDir);
      const outputCf = path.join(outDir, 'dist.cf');
      assert.throws(
        () => parseSupportDistributionArgs({ ConfigRoot: fixture.configRoot, ProjectRoot: fixture.root }),
        /OutputCf is required/
      );
      const cfOnly = parseSupportDistributionArgs({
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
        OutputCf: outputCf,
      });
      assert.strictEqual(cfOnly.overwrite, false);
      assert.strictEqual(cfOnly.outputCfu, undefined);
      assert.strictEqual(cfOnly.previousCf, undefined);
      const withCfu = parseSupportDistributionArgs({
        ConfigRoot: fixture.configRoot,
        ProjectRoot: fixture.root,
        OutputCf: outputCf,
        OutputCfu: path.join(outDir, 'dist.cfu'),
        Overwrite: true,
        WorkDir: path.join(fixture.root, 'work'),
        V8Path: process.execPath,
      });
      assert.strictEqual(withCfu.outputCfu, path.resolve(outDir, 'dist.cfu'));
      assert.strictEqual(withCfu.previousCf, path.resolve(fixture.vendorCopyPath));
      assert.strictEqual(withCfu.overwrite, true);
      assert.strictEqual(withCfu.workDir, path.resolve(fixture.root, 'work'));

      const noVendorFixture = createSupportProjectFixture({ vendorCopy: false });
      try {
        const noVendorOut = path.join(noVendorFixture.root, 'out');
        fs.mkdirSync(noVendorOut);
        assert.throws(
          () => parseSupportDistributionArgs({
            ConfigRoot: noVendorFixture.configRoot,
            ProjectRoot: noVendorFixture.root,
            OutputCf: path.join(noVendorOut, 'dist.cf'),
            OutputCfu: path.join(noVendorOut, 'dist.cfu'),
          }),
          /нужен предыдущий файл/
        );
      } finally {
        noVendorFixture.dispose();
      }
    } finally {
      fixture.dispose();
    }
  });

  test('supportApplyUpdate применяет план с файлом решений и без него', () => {
    const fixture = createSupportProjectFixture();
    try {
      const baseDir = path.join(fixture.root, 'base');
      const targetDir = path.join(fixture.root, 'target');
      const oldVendorCf = path.join(fixture.root, 'old.cf');
      const newVendorCf = path.join(fixture.root, 'new.cf');
      const configXml = minimalConfigurationXml({ version: '1.0.0.1' });
      const objectXml = path.join(fixture.configRoot, 'Catalogs', 'Объект.xml');
      writeFiles(baseDir, { 'Configuration.xml': configXml, 'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект') });
      writeFiles(targetDir, {
        'Configuration.xml': minimalConfigurationXml({ version: '2.0.0.1' }),
        'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект').replace('</Properties>', '<!-- vendor --></Properties>'),
      });
      fs.writeFileSync(oldVendorCf, 'OLD', 'utf-8');
      fs.writeFileSync(newVendorCf, 'NEW', 'utf-8');
      const plan = planSupportUpdate({
        configRoot: fixture.configRoot,
        baseXmlDir: baseDir,
        targetXmlDir: targetDir,
        oldVendorCf,
        newVendorCf,
        vendorName: 'V',
        baseVersion: '1',
        targetVersion: '2',
      });
      const planFile = path.join(fixture.root, 'plan.json');
      fs.writeFileSync(planFile, JSON.stringify(plan), 'utf-8');
      const decisionsFile = path.join(fixture.root, 'decisions.json');
      fs.writeFileSync(
        decisionsFile,
        JSON.stringify({ decisions: { 'Catalogs/Объект.xml': 'take-vendor' } }),
        'utf-8'
      );
      assert.strictEqual(supportApplyUpdate({
        PlanFile: planFile,
        DecisionsFile: decisionsFile,
        ProjectRoot: fixture.root,
      }), 0);
      assert.strictEqual(fs.readFileSync(objectXml, 'utf-8').includes('<!-- vendor -->'), true);

      // Второй сценарий: только новый файл, .bin и копия поставщика не меняются.
      const root2 = makeTempRoot();
      try {
        const configRoot = path.join(root2, 'cf');
        const base2 = path.join(root2, 'base');
        const target2 = path.join(root2, 'target');
        const old2 = path.join(root2, 'old.cf');
        const new2 = path.join(root2, 'new.cf');
        const sameConfig = minimalConfigurationXml();
        const binText = buildSyntheticSupportBin({ records: [{ uuid: TEST_CONFIG_UUID, code: 1 }] });
        writeFiles(configRoot, { 'Configuration.xml': sameConfig });
        writeSupportBin(configRoot, binText);
        writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'SAME');
        writeFiles(base2, { 'Configuration.xml': sameConfig });
        writeFiles(target2, {
          'Configuration.xml': sameConfig,
          'Catalogs/Новый.txt': 'новый файл',
          'Ext/ParentConfigurations.bin': binText,
        });
        fs.writeFileSync(old2, 'SAME', 'utf-8');
        fs.writeFileSync(new2, 'SAME', 'utf-8');
        const plan2 = planSupportUpdate({
          configRoot,
          baseXmlDir: base2,
          targetXmlDir: target2,
          oldVendorCf: old2,
          newVendorCf: new2,
          vendorName: 'V',
          baseVersion: '1',
          targetVersion: '1',
        });
        const plan2File = path.join(root2, 'plan.json');
        fs.writeFileSync(plan2File, JSON.stringify(plan2), 'utf-8');
        assert.strictEqual(supportApplyUpdate({ PlanFile: plan2File, ProjectRoot: root2 }), 0);
        assert.strictEqual(fs.readFileSync(path.join(configRoot, 'Catalogs', 'Новый.txt'), 'utf-8'), 'новый файл');
      } finally {
        disposeTempRoot(root2);
      }
    } finally {
      fixture.dispose();
    }
  });

  test('supportCompare/supportPrepareUpdate/supportUpdate с тестовой платформой и ветки очистки', async () => {
    const project = createCliProject();
    try {
      const platform = fakePlatformFor(project.baseDir, project.targetDir, project.newVendorCf);
      const updateFile = path.join(project.fixture.root, 'vendor.cfu');
      fs.writeFileSync(updateFile, 'UPDATE', 'utf-8');

      assert.strictEqual(await supportCompare({
        ConfigRoot: project.fixture.configRoot,
        ProjectRoot: project.fixture.root,
        V8Path: process.execPath,
      }, platform), 0);
      const pendingRoot = path.join(project.fixture.root, '.onecdev', 'support', 'pending');
      assert.strictEqual(fs.existsSync(pendingRoot) ? fs.readdirSync(pendingRoot).length : 0, 0);

      const planFile = path.join(project.fixture.root, 'plans', 'plan.json');
      const workDir = path.join(project.fixture.root, 'explicit-work');
      assert.strictEqual(await supportCompare({
        ConfigRoot: project.fixture.configRoot,
        ProjectRoot: project.fixture.root,
        PlanFile: planFile,
        WorkDir: workDir,
      }, platform), 0);
      assert.strictEqual(fs.existsSync(planFile), true);
      assert.strictEqual(fs.existsSync(workDir), true);

      const preparePlanFile = path.join(project.fixture.root, 'plans', 'prepare.json');
      assert.strictEqual(await supportPrepareUpdate({
        ConfigRoot: project.fixture.configRoot,
        ProjectRoot: project.fixture.root,
        UpdateFile: updateFile,
        PlanFile: preparePlanFile,
        WorkDir: path.join(project.fixture.root, 'prepare-work'),
      }, platform), 0);
      assert.strictEqual(fs.existsSync(preparePlanFile), true);
      const prepared = parseSupportMergePlan(fs.readFileSync(preparePlanFile, 'utf-8'));
      assert.strictEqual(prepared.targetVersion, '2.0.0.1');

      const updateWork = path.join(project.fixture.root, 'update-work');
      assert.strictEqual(await supportUpdate({
        ConfigRoot: project.fixture.configRoot,
        ProjectRoot: project.fixture.root,
        UpdateFile: updateFile,
        ConflictPolicy: 'take-vendor',
        WorkDir: updateWork,
      }, platform), 0);
      assert.strictEqual(
        fs.readFileSync(path.join(project.fixture.configRoot, 'Catalogs', 'Объект.xml'), 'utf-8').includes('<!-- vendor -->'),
        true
      );

      await assert.rejects(
        () => supportCompare({ ConfigRoot: path.join(project.fixture.root, 'missing'), ProjectRoot: project.fixture.root }),
        /Не найден корень конфигурации/
      );
      await assert.rejects(
        () => supportPrepareUpdate({
          ConfigRoot: path.join(project.fixture.root, 'missing'),
          ProjectRoot: project.fixture.root,
          UpdateFile: updateFile,
          PlanFile: path.join(project.fixture.root, 'x.json'),
        }),
        /Не найден корень конфигурации/
      );
    } finally {
      project.fixture.dispose();
    }
  });

  test('supportUpdate без платформы: ошибка разрешения 1cv8 и очистка pending-каталога', async () => {
    const fixture = createSupportProjectFixture();
    try {
      const updateFile = path.join(fixture.root, 'vendor.cfu');
      fs.writeFileSync(updateFile, 'UPDATE', 'utf-8');
      await assert.rejects(
        () => supportUpdate({
          ConfigRoot: fixture.configRoot,
          ProjectRoot: fixture.root,
          UpdateFile: updateFile,
          V8Path: path.join(fixture.root, 'missing', '1cv8.exe'),
        }),
        /Не найден исполняемый файл 1С/
      );
      const pendingRoot = path.join(fixture.root, '.onecdev', 'support', 'pending');
      assert.strictEqual(fs.readdirSync(pendingRoot).length, 0);
    } finally {
      fixture.dispose();
    }
  });

  test('supportCreateDistribution с тестовой платформой, без WorkDir и с ошибкой конфигурации по умолчанию', async () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      const outDir = path.join(root, 'out');
      const workDir = path.join(root, 'work');
      fs.mkdirSync(outDir);
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const previousCf = path.join(outDir, 'prev.cf');
      fs.writeFileSync(previousCf, 'PREV', 'utf-8');
      const outputCf = path.join(outDir, 'dist.cf');
      const outputCfu = path.join(outDir, 'dist.cfu');
      const received: CreateDistributionOptions[] = [];
      const platform = {
        createDistribution: (options: CreateDistributionOptions) => {
          received.push(options);
          if (options.outputCfu) {
            fs.writeFileSync(options.outputCfu, 'CFU', 'utf-8');
          }
          fs.writeFileSync(options.outputCf, 'CF', 'utf-8');
          return Promise.resolve({
            outputCf: options.outputCf,
            ...(options.outputCfu ? { outputCfu: options.outputCfu } : {}),
          });
        },
      } as unknown as SupportPlatformService;
      assert.strictEqual(await supportCreateDistribution({
        ConfigRoot: configRoot,
        ProjectRoot: root,
        OutputCf: outputCf,
        OutputCfu: outputCfu,
        PreviousCf: previousCf,
        WorkDir: workDir,
        V8Path: process.execPath,
      }, platform), 0);
      assert.strictEqual(fs.readFileSync(outputCf, 'utf-8'), 'CF');
      assert.strictEqual(fs.readFileSync(outputCfu, 'utf-8'), 'CFU');
      assert.strictEqual(received[0]?.workDir, path.resolve(workDir));

      const cfOnly = path.join(outDir, 'only.cf');
      assert.strictEqual(await supportCreateDistribution({
        ConfigRoot: configRoot,
        ProjectRoot: root,
        OutputCf: cfOnly,
        V8Path: process.execPath,
      }, platform), 0);
      assert.strictEqual(fs.readFileSync(cfOnly, 'utf-8'), 'CF');
      assert.ok(received[1]?.workDir);
      assert.strictEqual(fs.existsSync(received[1]?.workDir), false, 'временный каталог без WorkDir удалён');

      const fakeV8 = path.join(root, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
      fs.writeFileSync(fakeV8, 'fake', 'utf-8');
      await assert.rejects(
        () => supportCreateDistribution({
          ConfigRoot: path.join(root, 'missing'),
          ProjectRoot: root,
          OutputCf: path.join(outDir, 'missing.cf'),
          V8Path: fakeV8,
        }),
        /Не найден корень конфигурации/
      );
      fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({ default: { '--path': fakeV8 } }), 'utf-8');
      await assert.rejects(
        () => supportCreateDistribution({
          ConfigRoot: path.join(root, 'missing'),
          ProjectRoot: root,
          OutputCf: path.join(outDir, 'missing-env.cf'),
        }),
        /Не найден корень конфигурации/
      );
    } finally {
      disposeTempRoot(root);
    }
  });
});
