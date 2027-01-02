import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { encode } from 'iconv-lite';
import {
  SupportPlatformService,
  buildSupportCreateBaseArgs,
  buildSupportCreateDistributionArgs,
  buildSupportDumpCfgArgs,
  buildSupportDumpXmlArgs,
  buildSupportLoadCfgArgs,
  buildSupportLoadXmlArgs,
  buildSupportUpdateCfgArgs,
  buildSupportUpdateDbArgs,
  validateDistributionRequest,
  validateSupportUpdateFile,
  type SupportPlatformRunOptions,
  type SupportPlatformRunner,
} from '../../infra/support/SupportPlatformService';
import type { OnecParamArg } from '../../infra/process';
import {
  disposeTempRoot,
  makeTempRoot,
  minimalConfigurationXml,
  TEST_CONFIG_NAME,
  TEST_CONFIG_UUID,
  writeFiles,
} from './support/supportUpdateFixtures';

function argText(arg: OnecParamArg): string {
  return typeof arg === 'string' ? arg : `${arg.key}${arg.value}`;
}

function argsText(args: readonly OnecParamArg[]): string[] {
  return args.map(argText);
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function okResult(overrides: Partial<{ exitCode: number; canceled: boolean; timedOut: boolean; lastStderr: string; lastStdout: string }> = {}) {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    lastStdout: '',
    lastStderr: '',
    canceled: false,
    timedOut: false,
    ...overrides,
  };
}

interface RecordedRun {
  readonly options: SupportPlatformRunOptions;
  readonly args: string[];
}

const FAKE_V8_ROOT = makeTempRoot('onecdev-support-v8-');
const FAKE_V8 = path.join(FAKE_V8_ROOT, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
fs.writeFileSync(FAKE_V8, 'fake', 'utf-8');

function makeService(runner: SupportPlatformRunner, logs: string[] = []): SupportPlatformService {
  return new SupportPlatformService({
    v8Path: FAKE_V8,
    runner,
    log: (line) => logs.push(line),
  });
}

function defaultXmlRunner(
  calls: RecordedRun[],
  options: {
    readonly baseXml?: string;
    readonly targetXml?: string;
    readonly targetVersion?: string;
    readonly newVendorCf?: string;
  } = {}
): SupportPlatformRunner {
  return (run) => {
    const args = argsText(run.args);
    calls.push({ options: run, args });
    assert.strictEqual(args[0], 'DESIGNER');
    const dumpDir = flagValue(args, '/DumpConfigToFiles');
    if (dumpDir) {
      const isBase = path.basename(path.resolve(dumpDir)) === 'base-xml';
      if (isBase) {
        fs.mkdirSync(dumpDir, { recursive: true });
        writeFiles(dumpDir, {
          'Configuration.xml': options.baseXml
            ?? minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '1.0.0.1' }),
        });
      } else {
        fs.mkdirSync(dumpDir, { recursive: true });
        writeFiles(dumpDir, {
          'Configuration.xml': options.targetXml
            ?? minimalConfigurationXml({
              uuid: TEST_CONFIG_UUID,
              name: TEST_CONFIG_NAME,
              version: options.targetVersion ?? '2.0.0.1',
            }),
        });
      }
    }
    const dumpCfg = flagValue(args, '/DumpCfg');
    if (dumpCfg) {
      fs.mkdirSync(path.dirname(dumpCfg), { recursive: true });
      fs.writeFileSync(dumpCfg, options.newVendorCf ?? 'NEW-VENDOR-CF', 'utf-8');
    }
    return Promise.resolve(okResult());
  };
}

suite('SupportPlatformService — аргументы, валидация, извлечение и поставка', () => {
  suiteTeardown(() => disposeTempRoot(FAKE_V8_ROOT));

  test('построители аргументов конфигуратора', () => {
    const db = path.join('tmp', 'db');
    const out = path.join('tmp', 'out.log');
    const cf = path.join('tmp', 'config.cf');
    assert.deepStrictEqual(argsText(buildSupportLoadCfgArgs(db, cf, out)), [
      'DESIGNER', '/F', path.resolve(db), '/LoadCfg', path.resolve(cf),
      '/DisableStartupDialogs', '/DisableStartupMessages', '/Out', path.resolve(out),
    ]);
    assert.ok(argsText(buildSupportUpdateCfgArgs(db, cf, out)).includes('/UpdateCfg'));
    const dumpXml = argsText(buildSupportDumpXmlArgs(db, path.join('tmp', 'xml'), out));
    assert.ok(dumpXml.includes('/DumpConfigToFiles'));
    assert.ok(dumpXml.includes('Hierarchical'));
    assert.ok(argsText(buildSupportDumpCfgArgs(db, cf, out)).includes('/DumpCfg'));
    const loadXml = argsText(buildSupportLoadXmlArgs(db, path.join('tmp', 'xml'), out));
    assert.ok(loadXml.includes('/LoadConfigFromFiles'));
    assert.ok(loadXml.includes('Hierarchical'));
    assert.ok(argsText(buildSupportUpdateDbArgs(db, out)).includes('/UpdateDBCfg'));
    assert.deepStrictEqual(argsText(buildSupportCreateBaseArgs(db)), [
      'CREATEINFOBASE',
      `File="${path.resolve(db)}";`,
    ]);
    const cfOnly = argsText(buildSupportCreateDistributionArgs(db, { outputCf: cf }, out));
    assert.ok(cfOnly.includes('-cffile'));
    assert.ok(!cfOnly.includes('-cfufile'));
    const withUpdate = argsText(buildSupportCreateDistributionArgs(
      db,
      { outputCf: cf, outputCfu: path.join('tmp', 'update.cfu'), previousCf: path.join('tmp', 'prev.cf') },
      out
    ));
    assert.ok(withUpdate.includes('-cfufile'));
    assert.ok(withUpdate.includes('-f'));
    assert.ok(withUpdate.includes(path.resolve(path.join('tmp', 'prev.cf'))));
  });

  test('validateSupportUpdateFile проверяет расширение, существование, файл и размер', () => {
    const root = makeTempRoot();
    try {
      assert.throws(() => validateSupportUpdateFile('  '), /Не указан файл/);
      assert.throws(() => validateSupportUpdateFile(path.join(root, 'file.txt')), /Ожидается файл \.cf или \.cfu/);
      assert.throws(() => validateSupportUpdateFile(path.join(root, 'missing.cf')), /не найден/);
      const dirPath = path.join(root, 'dir.cf');
      fs.mkdirSync(dirPath);
      assert.throws(() => validateSupportUpdateFile(dirPath), /не является файлом/);
      const empty = path.join(root, 'empty.cf');
      fs.writeFileSync(empty, '');
      assert.throws(() => validateSupportUpdateFile(empty), /пуст/);
      const validCf = path.join(root, 'valid.cf');
      fs.writeFileSync(validCf, 'data');
      validateSupportUpdateFile(validCf);
      const validCfu = path.join(root, 'valid.CFU');
      fs.writeFileSync(validCfu, 'data');
      validateSupportUpdateFile(validCfu);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('validateDistributionRequest проверяет суффиксы, предыдущий файл, каталог и перезапись', () => {
    const root = makeTempRoot();
    try {
      const outDir = path.join(root, 'out');
      fs.mkdirSync(outDir);
      const cf = path.join(outDir, 'dist.cf');
      const cfu = path.join(outDir, 'dist.cfu');
      const prev = path.join(outDir, 'prev.cf');
      fs.writeFileSync(prev, 'prev');

      assert.throws(() => validateDistributionRequest({ outputCf: ' ' }), /Не указан путь/);
      assert.throws(() => validateDistributionRequest({ outputCf: path.join(outDir, 'dist.zip') }), /суффикс "\.cf"/);
      assert.throws(
        () => validateDistributionRequest({ outputCf: cf, outputCfu: path.join(outDir, 'bad.zip'), previousCf: prev }),
        /суффикс "\.cfu"/
      );
      assert.throws(
        () => validateDistributionRequest({ outputCf: cf, outputCfu: path.join(outDir, ''), previousCf: prev }),
        /суффикс "\.cfu"/
      );
      assert.throws(
        () => validateDistributionRequest({ outputCf: cf, outputCfu: cfu }),
        /нужен предыдущий файл/
      );
      assert.throws(
        () => validateDistributionRequest({ outputCf: cf, outputCfu: cfu, previousCf: path.join(outDir, 'prev.cfu') }),
        /должен быть \.cf/
      );
      assert.throws(
        () => validateDistributionRequest({ outputCf: cf, outputCfu: cfu, previousCf: path.join(outDir, 'missing.cf') }),
        /не найден/
      );
      assert.throws(
        () => validateDistributionRequest({ outputCf: path.join(root, 'absent-dir', 'dist.cf') }),
        /Каталог назначения не существует/
      );
      fs.writeFileSync(cf, 'exists');
      assert.throws(() => validateDistributionRequest({ outputCf: cf }), /уже существует/);
      validateDistributionRequest({ outputCf: cf, overwrite: true });
      validateDistributionRequest({ outputCf: cf, outputCfu: cfu, previousCf: prev, overwrite: true });
    } finally {
      disposeTempRoot(root);
    }
  });

  test('prepareVendorUpdate: .cfu обновляет базу и выгружает новую версию и .cf', async () => {
    const root = makeTempRoot();
    try {
      const projectConfigRoot = path.join(root, 'project');
      const workDir = path.join(root, 'work');
      const oldVendorCf = path.join(root, 'old.cf');
      const targetFile = path.join(root, 'update.cfu');
      writeFiles(projectConfigRoot, {
        'Configuration.xml': minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '2.0.0.1' }),
      });
      fs.writeFileSync(oldVendorCf, 'OLD', 'utf-8');
      fs.writeFileSync(targetFile, 'UPDATE', 'utf-8');
      const calls: RecordedRun[] = [];
      const logs: string[] = [];
      const service = makeService(defaultXmlRunner(calls), logs);
      const prepared = await service.prepareVendorUpdate({
        workDir,
        projectConfigRoot,
        oldVendorCf,
        targetFile,
      });
      assert.strictEqual(prepared.baseIdentity.version, '1.0.0.1');
      assert.strictEqual(prepared.targetIdentity.version, '2.0.0.1');
      assert.strictEqual(prepared.oldVendorCf, path.resolve(oldVendorCf));
      assert.strictEqual(prepared.baseXmlDir, path.join(path.resolve(workDir), 'base-xml'));
      assert.strictEqual(prepared.targetXmlDir, path.join(path.resolve(workDir), 'target-xml'));
      assert.strictEqual(fs.readFileSync(prepared.newVendorCf, 'utf-8'), 'NEW-VENDOR-CF');
      assert.ok(calls.some((call) => call.args.includes('/UpdateCfg')));
      assert.ok(calls.some((call) => call.args.includes(path.resolve(targetFile))));
      assert.ok(logs.length > 0);
    } finally {
      disposeTempRoot(root);
    }
  });

  test('prepareVendorUpdate: .cf загружается в отдельную базу, сравнение с текущей копией не запускает выгрузку .cf', async () => {
    const root = makeTempRoot();
    try {
      const projectConfigRoot = path.join(root, 'project');
      const workDir = path.join(root, 'work');
      const oldVendorCf = path.join(root, 'old.cf');
      const targetCf = path.join(root, 'vendor.cf');
      writeFiles(projectConfigRoot, {
        'Configuration.xml': minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '2.0.0.1' }),
      });
      fs.writeFileSync(oldVendorCf, 'OLD', 'utf-8');
      fs.writeFileSync(targetCf, 'NEW', 'utf-8');
      const calls: RecordedRun[] = [];
      const service = makeService(defaultXmlRunner(calls));
      const prepared = await service.prepareVendorUpdate({
        workDir,
        projectConfigRoot,
        oldVendorCf,
        targetFile: targetCf,
      });
      assert.ok(!calls.some((call) => call.args.includes('/UpdateCfg')));
      assert.ok(calls.some((call) => call.args.includes('/LoadCfg') && call.args.includes(path.resolve(targetCf))));
      assert.strictEqual(fs.readFileSync(prepared.newVendorCf, 'utf-8'), 'NEW-VENDOR-CF');

      const compareCalls: RecordedRun[] = [];
      const compareDir = path.join(root, 'compare-work');
      const compareService = makeService(defaultXmlRunner(compareCalls));
      const compared = await compareService.prepareVendorUpdate({
        workDir: compareDir,
        projectConfigRoot,
        oldVendorCf,
      });
      assert.strictEqual(compared.targetXmlDir, compared.baseXmlDir);
      assert.strictEqual(compared.newVendorCf, path.resolve(oldVendorCf));
      assert.strictEqual(compared.targetIdentity.version, '1.0.0.1');
      assert.ok(!compareCalls.some((call) => call.args.includes('/DumpCfg')));
    } finally {
      disposeTempRoot(root);
    }
  });

  test('prepareVendorUpdate отклоняет несовместимые и неизменённые конфигурации', async () => {
    const root = makeTempRoot();
    try {
      const projectConfigRoot = path.join(root, 'project');
      const oldVendorCf = path.join(root, 'old.cf');
      const targetCf = path.join(root, 'vendor.cf');
      writeFiles(projectConfigRoot, {
        'Configuration.xml': minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '2' }),
      });
      fs.writeFileSync(oldVendorCf, 'OLD', 'utf-8');
      fs.writeFileSync(targetCf, 'NEW', 'utf-8');

      const missingProjectService = makeService(defaultXmlRunner([]));
      await assert.rejects(
        () => missingProjectService.prepareVendorUpdate({
          workDir: path.join(root, 'w0'),
          projectConfigRoot: path.join(root, 'no-project'),
          oldVendorCf,
        }),
        /Не найден корень конфигурации проекта/
      );
      await assert.rejects(
        () => makeService(defaultXmlRunner([])).prepareVendorUpdate({
          workDir: path.join(root, 'w1'),
          projectConfigRoot,
          oldVendorCf: path.join(root, 'missing.cf'),
        }),
        /не найден/
      );
      const badOldExt = path.join(root, 'old.cfu');
      fs.writeFileSync(badOldExt, 'x');
      await assert.rejects(
        () => makeService(defaultXmlRunner([])).prepareVendorUpdate({
          workDir: path.join(root, 'w2'),
          projectConfigRoot,
          oldVendorCf: badOldExt,
        }),
        /должна быть файлом \.cf/
      );
      const badTarget = path.join(root, 'bad.txt');
      fs.writeFileSync(badTarget, 'x');
      await assert.rejects(
        () => makeService(defaultXmlRunner([])).prepareVendorUpdate({
          workDir: path.join(root, 'w3'),
          projectConfigRoot,
          oldVendorCf,
          targetFile: badTarget,
        }),
        /Ожидается файл \.cf или \.cfu/
      );
      await assert.rejects(
        () => makeService(defaultXmlRunner([], {
          baseXml: minimalConfigurationXml({ uuid: 'ffffffff-ffff-ffff-ffff-ffffffffffff', name: TEST_CONFIG_NAME, version: '1' }),
        })).prepareVendorUpdate({
          workDir: path.join(root, 'w4'),
          projectConfigRoot,
          oldVendorCf,
          targetFile: targetCf,
        }),
        /Копия поставщика не совместима/
      );
      await assert.rejects(
        () => makeService(defaultXmlRunner([], {
          targetXml: minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: 'ДругоеИмя', version: '3' }),
        })).prepareVendorUpdate({
          workDir: path.join(root, 'w5'),
          projectConfigRoot,
          oldVendorCf,
          targetFile: targetCf,
        }),
        /Новая конфигурация поставщика не совместима/
      );
      await assert.rejects(
        () => makeService(defaultXmlRunner([], { targetVersion: '1.0.0.1' })).prepareVendorUpdate({
          workDir: path.join(root, 'w6'),
          projectConfigRoot,
          oldVendorCf,
          targetFile: targetCf,
        }),
        /Версия конфигурации поставщика не изменилась/
      );
      await assert.rejects(
        () => makeService(defaultXmlRunner([], {
          baseXml: minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '' }),
          targetXml: minimalConfigurationXml({ uuid: TEST_CONFIG_UUID, name: TEST_CONFIG_NAME, version: '' }),
        })).prepareVendorUpdate({
          workDir: path.join(root, 'w7'),
          projectConfigRoot,
          oldVendorCf,
          targetFile: targetCf,
        }),
        /Версия конфигурации поставщика не изменилась \(без версии\)/
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('createDistribution создаёт .cf/.cfu через staging и перезаписывает при -Overwrite', async () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      const workDir = path.join(root, 'work');
      const outDir = path.join(root, 'out');
      fs.mkdirSync(outDir);
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const previousCf = path.join(outDir, 'prev.cf');
      fs.writeFileSync(previousCf, 'PREV', 'utf-8');
      const outputCf = path.join(outDir, 'dist.cf');
      const outputCfu = path.join(outDir, 'dist.cfu');
      const calls: RecordedRun[] = [];
      const runner: SupportPlatformRunner = (run) => {
        const args = argsText(run.args);
        calls.push({ options: run, args });
        if (args[0] === 'CREATEINFOBASE') {
          return Promise.resolve(okResult());
        }
        if (args.includes('/CreateDistributionFiles')) {
          const stagingCf = flagValue(args, '-cffile');
          const stagingCfu = flagValue(args, '-cfufile');
          if (stagingCf) {
            fs.mkdirSync(path.dirname(stagingCf), { recursive: true });
            fs.writeFileSync(stagingCf, 'CF-BYTES', 'utf-8');
          }
          if (stagingCfu) {
            fs.mkdirSync(path.dirname(stagingCfu), { recursive: true });
            fs.writeFileSync(stagingCfu, 'CFU-BYTES', 'utf-8');
          }
        }
        return Promise.resolve(okResult());
      };
      const service = makeService(runner);
      const result = await service.createDistribution({
        workDir,
        configRoot,
        outputCf,
        outputCfu,
        previousCf,
      });
      assert.deepStrictEqual(result, { outputCf, outputCfu });
      assert.strictEqual(fs.readFileSync(outputCf, 'utf-8'), 'CF-BYTES');
      assert.strictEqual(fs.readFileSync(outputCfu, 'utf-8'), 'CFU-BYTES');
      assert.ok(calls.some((call) => call.args[0] === 'CREATEINFOBASE'));
      assert.ok(calls.some((call) => call.args.includes('/UpdateDBCfg')));
      assert.ok(calls.some((call) => call.args.includes('-f') && call.args.includes(path.resolve(previousCf))));
      const stagingLeftovers = fs.readdirSync(outDir).filter((name) => name.startsWith('.'));
      assert.deepStrictEqual(stagingLeftovers, []);

      await assert.rejects(
        () => service.createDistribution({ workDir, configRoot, outputCf, outputCfu, previousCf }),
        /уже существует/
      );
      const overwritten = await service.createDistribution({
        workDir,
        configRoot,
        outputCf,
        outputCfu,
        previousCf,
        overwrite: true,
      });
      assert.strictEqual(overwritten.outputCf, outputCf);

      const cfOnly = path.join(outDir, 'only.cf');
      const onlyResult = await service.createDistribution({ workDir, configRoot, outputCf: cfOnly });
      assert.deepStrictEqual(onlyResult, { outputCf: cfOnly });
      assert.strictEqual(fs.readFileSync(cfOnly, 'utf-8'), 'CF-BYTES');

      const blockedCfu = path.join(outDir, 'blocked.cfu');
      fs.mkdirSync(blockedCfu);
      await assert.rejects(
        () => service.createDistribution({
          workDir,
          configRoot,
          outputCf: path.join(outDir, 'blocked.cf'),
          outputCfu: blockedCfu,
          previousCf,
          overwrite: true,
        })
      );
      assert.deepStrictEqual(
        fs.readdirSync(outDir).filter((name) => name.startsWith('.')),
        [],
        'staging .cfu очищается после ошибки перемещения'
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('createDistribution: отсутствие конфигурации и отсутствие созданных файлов', async () => {
    const root = makeTempRoot();
    try {
      const outDir = path.join(root, 'out');
      fs.mkdirSync(outDir);
      const outputCf = path.join(outDir, 'dist.cf');
      const outputCfu = path.join(outDir, 'dist.cfu');
      await assert.rejects(
        () => makeService(() => Promise.resolve(okResult())).createDistribution({
          workDir: path.join(root, 'work'),
          configRoot: path.join(root, 'missing'),
          outputCf,
        }),
        /Не найден корень конфигурации/
      );

      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const noFilesService = makeService(() => Promise.resolve(okResult()));
      await assert.rejects(
        () => noFilesService.createDistribution({ workDir: path.join(root, 'w1'), configRoot, outputCf }),
        /без создания файла поставки \.cf/
      );
      const onlyCfRunner: SupportPlatformRunner = (run) => {
        const args = argsText(run.args);
        if (args.includes('/CreateDistributionFiles')) {
          const stagingCf = flagValue(args, '-cffile');
          if (stagingCf) {
            fs.writeFileSync(stagingCf, 'CF', 'utf-8');
          }
        }
        return Promise.resolve(okResult());
      };
      const previousCf = path.join(outDir, 'prev.cf');
      fs.writeFileSync(previousCf, 'PREV');
      await assert.rejects(
        () => makeService(onlyCfRunner).createDistribution({
          workDir: path.join(root, 'w2'),
          configRoot,
          outputCf,
          outputCfu,
          previousCf,
        }),
        /без создания файла обновления \.cfu/
      );
      assert.strictEqual(fs.existsSync(outputCf), false, 'staging очищается при сбое');
    } finally {
      disposeTempRoot(root);
    }
  });

  test('конструктор без runner/log: значения по умолчанию и проверка корня', async () => {
    const root = makeTempRoot();
    try {
      const outputCf = path.join(root, 'dist.cf');
      const service = new SupportPlatformService({ v8Path: FAKE_V8 });
      await assert.rejects(
        () => service.createDistribution({
          workDir: path.join(root, 'work'),
          configRoot: path.join(root, 'missing'),
          outputCf,
        }),
        /Не найден корень конфигурации/
      );

      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      await assert.rejects(
        () => service.createDistribution({
          workDir: path.join(root, 'work-default'),
          configRoot,
          outputCf,
        }),
        /spawn |Не удалось создать временную базу|Конфигуратор/
      );
    } finally {
      disposeTempRoot(root);
    }
  });

  test('ошибки и отмена запуска Конфигуратора и декодирование журналов', async () => {
    const root = makeTempRoot();
    try {
      const configRoot = path.join(root, 'cf');
      writeFiles(configRoot, { 'Configuration.xml': minimalConfigurationXml() });
      const outDir = path.join(root, 'out');
      fs.mkdirSync(outDir);
      const outputCf = path.join(outDir, 'dist.cf');

      await assert.rejects(
        () => makeService(() => Promise.resolve(okResult({ canceled: true }))).createDistribution({
          workDir: path.join(root, 'w1'),
          configRoot,
          outputCf,
        }),
        /Операция отменена/
      );
      await assert.rejects(
        () => makeService((run) => {
          const args = argsText(run.args);
          if (args[0] === 'CREATEINFOBASE') {
            return Promise.resolve(okResult());
          }
          return Promise.resolve(okResult({ canceled: true }));
        }).createDistribution({ workDir: path.join(root, 'w-cancel'), configRoot, outputCf }),
        /Операция отменена/
      );
      await assert.rejects(
        () => makeService(() => Promise.resolve(okResult({ exitCode: 2, timedOut: false }))).createDistribution({
          workDir: path.join(root, 'w2'),
          configRoot,
          outputCf,
        }),
        /Не удалось создать временную базу.*код 2|код 2/
      );
      await assert.rejects(
        () => makeService((run) => {
          const args = argsText(run.args);
          if (args[0] === 'CREATEINFOBASE') {
            return Promise.resolve(okResult({ exitCode: 1, lastStderr: 'stderr-boom' }));
          }
          return Promise.resolve(okResult());
        }).createDistribution({ workDir: path.join(root, 'w3'), configRoot, outputCf }),
        /Не удалось создать временную базу.*stderr-boom/
      );
      await assert.rejects(
        () => makeService((run) => {
          const args = argsText(run.args);
          if (args[0] === 'CREATEINFOBASE') {
            return Promise.resolve(okResult());
          }
          const out = flagValue(args, '/Out');
          if (out) {
            fs.writeFileSync(out, `Ошибка загрузки: код 2`, 'utf-8');
          }
          return Promise.resolve(okResult({ exitCode: 0 }));
        }).createDistribution({ workDir: path.join(root, 'w4'), configRoot, outputCf }),
        /Конфигуратор: .*Ошибка загрузки/
      );
      await assert.rejects(
        () => makeService((run) => {
          const args = argsText(run.args);
          if (args[0] === 'CREATEINFOBASE') {
            return Promise.resolve(okResult());
          }
          const out = flagValue(args, '/Out');
          if (out) {
            fs.writeFileSync(out, '');
          }
          return Promise.resolve(okResult({ exitCode: 3, lastStdout: 'stdout-detail' }));
        }).createDistribution({ workDir: path.join(root, 'w5'), configRoot, outputCf }),
        /Конфигуратор: .*stdout-detail/
      );
      await assert.rejects(
        () => makeService((run) => {
          const args = argsText(run.args);
          if (args[0] === 'CREATEINFOBASE') {
            return Promise.resolve(okResult());
          }
          return Promise.resolve(okResult({ exitCode: 4 }));
        }).createDistribution({ workDir: path.join(root, 'w6'), configRoot, outputCf }),
        /Конфигуратор: .*код 4/
      );

      const logVariants: readonly { readonly name: string; readonly bytes: Buffer }[] = [
        {
          name: 'utf16le',
          bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Ошибка UTF16LE', 'utf16le')]),
        },
        {
          name: 'utf16be',
          bytes: Buffer.concat([Buffer.from([0xfe, 0xff]), encode('Ошибка UTF16BE', 'utf16-be')]),
        },
        {
          name: 'utf8-bom',
          bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Ошибка UTF8 BOM', 'utf-8')]),
        },
        {
          name: 'win1251',
          bytes: encode('Ошибка Win1251', 'win1251'),
        },
      ];
      for (const variant of logVariants) {
        await assert.rejects(
          () => makeService((run) => {
            const args = argsText(run.args);
            if (args[0] === 'CREATEINFOBASE') {
              return Promise.resolve(okResult());
            }
            const out = flagValue(args, '/Out');
            if (out) {
              fs.writeFileSync(out, variant.bytes);
            }
            return Promise.resolve(okResult());
          }).createDistribution({ workDir: path.join(root, `w-${variant.name}`), configRoot, outputCf }),
          new RegExp(`Ошибка ${variant.name === 'win1251' ? 'Win1251' : variant.name.replace('utf16le', 'UTF16LE').replace('utf16be', 'UTF16BE').replace('utf8-bom', 'UTF8 BOM')}`),
          variant.name
        );
      }
    } finally {
      disposeTempRoot(root);
    }
  });
});
