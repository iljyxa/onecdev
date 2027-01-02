import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import {
  PlatformCheckError,
  buildCheckArgs,
  buildCreateInfobaseArgs,
  buildLoadConfigArgs,
  runPlatformCheck,
} from '../../infra/platform';
import type { PlatformCheckRunnerDeps } from '../../infra/platform';
import { onecParamArgsToStrings, type ProcessRunResult } from '../../infra/process';

const FIXTURES = path.resolve(__dirname, '../../../src/test/fixtures/platform-check');

interface Invocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cancellationToken?: unknown;
}

type Handler = (options: Invocation) => ProcessRunResult | Promise<ProcessRunResult>;

function result(overrides: Partial<ProcessRunResult> = {}): ProcessRunResult {
  return { exitCode: 0, lastStdout: '', lastStderr: '', ...overrides };
}

function outPathOf(args: readonly string[]): string | undefined {
  const index = args.indexOf('/Out');
  return index >= 0 ? args[index + 1] : undefined;
}

function stageOf(args: readonly string[]): 'create' | 'load' | 'check' {
  if (args[0] === 'CREATEINFOBASE') {
    return 'create';
  }
  if (args.includes('/LoadConfigFromFiles')) {
    return 'load';
  }
  return 'check';
}

function writeOut(args: readonly string[], text: string | Buffer): void {
  const outPath = outPathOf(args);
  assert.ok(outPath, `в аргументах нет /Out: ${args.join(' ')}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text);
}

function createInvoker(handler?: Handler): {
  readonly invocations: Invocation[];
  readonly deps: PlatformCheckRunnerDeps;
} {
  const invocations: Invocation[] = [];
  const runProcess: NonNullable<PlatformCheckRunnerDeps['runProcess']> = async (options) => {
    const invocation: Invocation = {
      command: options.command,
      args: onecParamArgsToStrings(options.args),
      cancellationToken: options.cancellationToken,
    };
    invocations.push(invocation);
    if (handler) {
      return await handler(invocation);
    }
    const stage = stageOf(invocation.args);
    if (stage === 'check') {
      writeOut(invocation.args, '\uFEFFОшибок не обнаружено\n');
    }
    return result();
  };
  return { invocations, deps: { runProcess } };
}

suite('PlatformCheckRunner — временная ИБ и проверка платформой', () => {
  let root: string;
  let projectRoot: string;
  let mainConfigRoot: string;
  let extensionConfigRoot: string;
  let v8Path: string;
  let tempRoot: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-run-'));
    projectRoot = path.join(root, 'project');
    mainConfigRoot = path.join(projectRoot, 'src', 'cf');
    extensionConfigRoot = path.join(projectRoot, 'src', 'cfe', 'EVOLC');
    tempRoot = path.join(root, 'tmp');
    fs.mkdirSync(tempRoot, { recursive: true });
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    v8Path = path.join(binDir, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
    fs.writeFileSync(v8Path, '', 'utf-8');
    fs.chmodSync(v8Path, 0o755);
  });

  teardown(() => {
    removePathWithRetries(root);
  });

  function createMainConfig(): string {
    fs.mkdirSync(mainConfigRoot, { recursive: true });
    fs.writeFileSync(path.join(mainConfigRoot, 'Configuration.xml'), '<Configuration/>', 'utf-8');
    return mainConfigRoot;
  }

  function createExtensionConfig(): string {
    fs.mkdirSync(extensionConfigRoot, { recursive: true });
    fs.writeFileSync(path.join(extensionConfigRoot, 'Configuration.xml'), '<Configuration/>', 'utf-8');
    return extensionConfigRoot;
  }

  test('основная конфигурация /CheckModules: этапы, аргументы, очистка временной ИБ', async () => {
    createMainConfig();
    const { invocations, deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, '\uFEFFСинтаксических ошибок не обнаружено!\n');
      }
      return result();
    });
    const stages: string[] = [];
    const logs: string[] = [];

    const outcome = await runPlatformCheck({
      v8Path,
      projectRoot,
      mode: 'syntax',
      tempRoot,
      deps,
      log: (line) => logs.push(line),
      onStage: (event) => stages.push(`${event.stage}:${event.message}`),
    });

    assert.strictEqual(outcome.clean, true);
    assert.deepStrictEqual(outcome.diagnostics, []);
    assert.strictEqual(outcome.target, 'cf');
    assert.strictEqual(outcome.mode, 'syntax');
    assert.strictEqual(outcome.extensionName, undefined);
    assert.strictEqual(outcome.configRoot, mainConfigRoot);
    assert.strictEqual(outcome.checkLog, 'Синтаксических ошибок не обнаружено!\n');
    assert.deepStrictEqual(stages.map((item) => item.split(':')[0]), ['create-base', 'load-main', 'check']);
    assert.ok(logs.some((line) => line.includes('Создание временной базы')));
    assert.ok(logs.some((line) => line.includes('Синтаксический контроль модулей')));
    assert.strictEqual(invocations.length, 3);
    assert.strictEqual(invocations[0].args[0], 'CREATEINFOBASE');
    assert.ok(invocations[0].args[1].startsWith('File="'));
    assert.ok(invocations[0].args[1].includes(path.join('tmp', 'onecdev-platform-check-')));
    assert.ok(invocations[1].args.includes('/LoadConfigFromFiles'));
    assert.strictEqual(invocations[1].args[invocations[1].args.indexOf('/LoadConfigFromFiles') + 1], mainConfigRoot);
    assert.ok(invocations[2].args.includes('/CheckModules'));
    assert.ok(!invocations[2].args.includes('/CheckConfig'));
    assert.ok(invocations[2].args.includes('-Server'));
    assert.ok(invocations[2].args.includes('-ThinClient'));
    assert.ok(invocations[2].args.includes('-ThickClientOrdinaryApplication'));
    assert.ok(invocations[2].args.includes('-ExternalConnection'));
    assert.strictEqual(fs.readdirSync(tempRoot).length, 0, 'временный каталог должен быть удалён');
  });

  test('основная конфигурация /CheckConfig: ошибки из реального журнала, exit 101 не ошибка запуска', async () => {
    createMainConfig();
    const errorLog = fs.readFileSync(path.join(FIXTURES, 'checkconfig-errors.txt'));
    const { invocations, deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, errorLog);
        return result({ exitCode: 101 });
      }
      return result();
    });
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };

    const outcome = await runPlatformCheck({
      v8Path,
      projectRoot,
      configDir: mainConfigRoot,
      target: 'cf',
      mode: 'configuration',
      tempRoot,
      deps,
      cancellationToken: token,
    });

    assert.strictEqual(outcome.clean, false);
    assert.strictEqual(outcome.diagnostics.length, 4);
    assert.strictEqual(outcome.diagnostics[0].relativePath, path.join('CommonModules', 'GoogleПереводчик', 'Ext', 'Module.bsl'));
    assert.ok(invocations.every((item) => item.cancellationToken === token));
    const checkArgs = invocations[2].args;
    assert.ok(checkArgs.includes('/CheckConfig'));
    assert.ok(checkArgs.includes('-ConfigLogIntegrity'));
    assert.ok(!checkArgs.includes('/CheckModules'));
    assert.strictEqual(fs.readdirSync(tempRoot).length, 0);
  });

  test('расширение с основной конфигурацией: загрузка main → extension → проверка с -Extension', async () => {
    createMainConfig();
    createExtensionConfig();
    const extensionLog = fs.readFileSync(path.join(FIXTURES, 'checkconfig-extension-errors.txt'));
    const { invocations, deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, extensionLog);
        return result({ exitCode: 101 });
      }
      if (stageOf(invocation.args) === 'load' && invocation.args.includes('-Extension')) {
        return result({ exitCode: 0 });
      }
      return result();
    });
    const stages: string[] = [];

    const outcome = await runPlatformCheck({
      v8Path,
      projectRoot,
      configDir: extensionConfigRoot,
      extensionName: ' EVOLC ',
      mode: 'configuration',
      tempRoot,
      deps,
      onStage: (event) => stages.push(event.stage),
    });

    assert.strictEqual(outcome.target, 'cfe');
    assert.strictEqual(outcome.extensionName, 'EVOLC');
    assert.strictEqual(outcome.diagnostics.length, 1);
    assert.strictEqual(outcome.diagnostics[0].extensionName, 'EVOLC');
    assert.strictEqual(outcome.diagnostics[0].relativePath, path.join('Catalogs', 'ев_РабочийПроцесс', 'Ext', 'ObjectModule.bsl'));
    assert.deepStrictEqual(stages, ['create-base', 'load-main', 'load-extension', 'check']);
    assert.strictEqual(invocations.length, 4);
    const mainLoad = invocations[1].args;
    assert.strictEqual(mainLoad[mainLoad.indexOf('/LoadConfigFromFiles') + 1], mainConfigRoot);
    assert.ok(!mainLoad.includes('-Extension'));
    const extLoad = invocations[2].args;
    assert.strictEqual(extLoad[extLoad.indexOf('/LoadConfigFromFiles') + 1], extensionConfigRoot);
    assert.strictEqual(extLoad[extLoad.indexOf('-Extension') + 1], 'EVOLC');
    const checkArgs = invocations[3].args;
    assert.strictEqual(checkArgs[checkArgs.indexOf('-Extension') + 1], 'EVOLC');
    assert.ok(checkArgs.includes('/CheckConfig'));
  });

  test('расширение без основной конфигурации: без этапа load-main, configDir вычисляется', async () => {
    createExtensionConfig();
    const { invocations, deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, 'Ошибок не обнаружено');
      }
      return result();
    });

    const outcome = await runPlatformCheck({
      v8Path,
      projectRoot,
      target: 'cfe',
      extensionName: 'EVOLC',
      mode: 'configuration',
      tempRoot,
      deps,
    });

    assert.strictEqual(outcome.clean, true);
    assert.strictEqual(outcome.configRoot, extensionConfigRoot);
    assert.deepStrictEqual(invocations.map((item) => stageOf(item.args)), ['create', 'load', 'check']);
    assert.strictEqual(invocations[1].args[invocations[1].args.indexOf('/LoadConfigFromFiles') + 1], extensionConfigRoot);
  });

  test('некорректная цель и отсутствие исходников — invalid-target до запуска платформы', async () => {
    createMainConfig();
    const { invocations, deps } = createInvoker();
    const cases: Parameters<typeof runPlatformCheck>[0][] = [
      { v8Path, projectRoot, target: 'cfe', extensionName: '  ', mode: 'syntax', tempRoot, deps },
      { v8Path, projectRoot, target: 'cfe', mode: 'syntax', tempRoot, deps },
      { v8Path, projectRoot, target: 'cf', extensionName: 'EVOLC', mode: 'syntax', tempRoot, deps },
      {
        v8Path,
        projectRoot,
        configDir: path.join(root, 'missing'),
        mode: 'syntax',
        tempRoot,
        deps,
      },
    ];
    for (const options of cases) {
      await assert.rejects(runPlatformCheck(options), (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'invalid-target');
        return true;
      });
    }
    assert.strictEqual(invocations.length, 0);
    assert.strictEqual(fs.readdirSync(tempRoot).length, 0);
  });

  test('платформа не найдена — явная ошибка platform-not-found', async () => {
    createMainConfig();
    await assert.rejects(
      runPlatformCheck({
        v8Path: path.join(root, 'missing-1cv8.exe'),
        projectRoot,
        mode: 'syntax',
        tempRoot,
      }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'platform-not-found');
        assert.match(error.message, /Не удалось запустить проверку платформой 1С/);
        return true;
      }
    );
  });

  test('сбои подготовки: create/load с кодом и без /Out (stderr, stdout, без подробностей), очистка temp', async () => {
    createMainConfig();
    const failures: Handler[] = [
      () => result({ exitCode: 2, lastStderr: 'stderr detail' }),
      (invocation) => {
        if (stageOf(invocation.args) === 'load') {
          return result({ exitCode: 3, lastStdout: 'stdout detail' });
        }
        return result();
      },
      (invocation) => {
        if (stageOf(invocation.args) === 'load') {
          return result({ exitCode: 4 });
        }
        return result();
      },
    ];
    for (const handler of failures) {
      const { deps } = createInvoker(handler);
      await assert.rejects(
        runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps }),
        (error: unknown) => {
          assert.ok(error instanceof PlatformCheckError);
          assert.strictEqual(error.code, 'prepare-failed');
          return true;
        }
      );
      assert.strictEqual(fs.readdirSync(tempRoot).length, 0);
    }
  });

  test('parse status clean + exitCode!=0 трактуется как check-failed; длинный лог обрезается', async () => {
    createMainConfig();
    const longLog = `\uFEFF${'Очень длинное сообщение платформы '.repeat(30)}\nОшибок не обнаружено`;
    const { deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, longLog);
        return result({ exitCode: 7 });
      }
      return result();
    });
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'configuration', tempRoot, deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'check-failed');
        assert.match(error.message, /\/CheckConfig/);
        assert.match(error.message, /\.\.\./);
        return true;
      }
    );
  });

  test('unsupported: exit 0 без диагностик и без маркера (в том числе пустой/неизвестный журнал)', async () => {
    createMainConfig();
    const { deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, 'Пользователь ИБ не идентифицирован');
      }
      return result();
    });
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'unsupported');
        assert.match(error.message, /\/CheckModules/);
        assert.match(error.message, /Пользователь ИБ не идентифицирован/);
        return true;
      }
    );
  });

  test('диагностики важнее маркера успеха; ошибки платформы без подробностей дают check-failed', async () => {
    createMainConfig();
    const { deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, 'Ошибок не обнаружено\n{Справочник.X.МодульОбъекта(1,1)}: Ошибка');
      }
      return result();
    });
    const outcome = await runPlatformCheck({ v8Path, projectRoot, mode: 'configuration', tempRoot, deps });
    assert.strictEqual(outcome.clean, false);
    assert.strictEqual(outcome.diagnostics.length, 1);

    const failure = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        return result({ exitCode: 9 });
      }
      return result();
    });
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'configuration', tempRoot, deps: failure.deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'check-failed');
        assert.match(error.message, /платформа не вывела подробностей/);
        return true;
      }
    );
  });

  test('ошибка лицензии в /Out или stderr ловится даже при exit 0', async () => {
    createMainConfig();
    for (const where of ['log', 'stderr'] as const) {
      const { deps } = createInvoker((invocation) => {
        if (stageOf(invocation.args) === 'create') {
          if (where === 'log') {
            writeOut(invocation.args, 'Не найдена лицензия на использование программы');
          }
          return result({ lastStderr: where === 'stderr' ? 'Ошибка программы защиты' : '' });
        }
        return result();
      });
      await assert.rejects(
        runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps }),
        (error: unknown) => {
          assert.ok(error instanceof PlatformCheckError);
          assert.strictEqual(error.code, 'license');
          assert.match(error.message, /ошибке лицензии/);
          return true;
        }
      );
      assert.strictEqual(fs.readdirSync(tempRoot).length, 0);
    }
  });

  test('отмена, таймаут и исключение запуска процесса', async () => {
    createMainConfig();
    const canceled = createInvoker(() => result({ canceled: true }));
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps: canceled.deps }),
      (error: unknown) => error instanceof PlatformCheckError && error.code === 'canceled'
    );

    const timedOut = createInvoker(() => result({ timedOut: true }));
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps: timedOut.deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'launch-failed');
        assert.match(error.message, /по таймауту/);
        return true;
      }
    );

    const launchError = createInvoker(() => {
      throw new Error('spawn EACCES');
    });
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps: launchError.deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.strictEqual(error.code, 'launch-failed');
        assert.match(error.message, /spawn EACCES/);
        return true;
      }
    );

    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяем ветку не-Error значения
    const nonErrorThrow = createInvoker(() => Promise.reject('string failure'));
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps: nonErrorThrow.deps }),
      (error: unknown) => {
        assert.ok(error instanceof PlatformCheckError);
        assert.match(error.message, /string failure/);
        return true;
      }
    );
    assert.strictEqual(fs.readdirSync(tempRoot).length, 0);
  });

  test('ошибка удаления /Out-каталога читается как отсутствие лога; сбой очистки пишет предупреждение', async () => {
    createMainConfig();
    const dirAsLog = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        const outPath = outPathOf(invocation.args);
        assert.ok(outPath);
        fs.mkdirSync(outPath, { recursive: true });
      }
      return result();
    });
    await assert.rejects(
      runPlatformCheck({ v8Path, projectRoot, mode: 'syntax', tempRoot, deps: dirAsLog.deps }),
      (error: unknown) => error instanceof PlatformCheckError && error.code === 'unsupported'
    );

    const { deps } = createInvoker((invocation) => {
      if (stageOf(invocation.args) === 'check') {
        writeOut(invocation.args, 'Ошибок не обнаружено');
      }
      return result();
    });
    const logs: string[] = [];
    const outcome = await runPlatformCheck({
      v8Path,
      projectRoot,
      mode: 'configuration',
      tempRoot,
      log: (line) => logs.push(line),
      deps: {
        runProcess: deps.runProcess,
        removeTempDir: () => {
          throw new Error('access denied');
        },
      },
    });
    assert.strictEqual(outcome.clean, true);
    assert.ok(logs.some((line) => line.includes('не удалось удалить временный каталог')));
    removePathWithRetries(tempRoot);
  });

  test('чистые builders аргументов Конфигуратора', () => {
    assert.deepStrictEqual(buildCreateInfobaseArgs('C:\\tmp\\ib', 'C:\\tmp\\create.log'), [
      'CREATEINFOBASE',
      'File="C:\\tmp\\ib";',
      '/Out',
      'C:\\tmp\\create.log',
      '/DisableStartupDialogs',
      '/DisableStartupMessages',
    ]);
    assert.deepStrictEqual(buildLoadConfigArgs('base', 'cfg', 'load.log'), [
      'DESIGNER',
      '/F',
      'base',
      '/LoadConfigFromFiles',
      'cfg',
      '/Out',
      'load.log',
      '/DisableStartupDialogs',
      '/DisableStartupMessages',
    ]);
    assert.deepStrictEqual(buildLoadConfigArgs('base', 'cfg', 'load.log', 'EXT'), [
      'DESIGNER',
      '/F',
      'base',
      '/LoadConfigFromFiles',
      'cfg',
      '-Extension',
      'EXT',
      '/Out',
      'load.log',
      '/DisableStartupDialogs',
      '/DisableStartupMessages',
    ]);
    assert.deepStrictEqual(buildCheckArgs('base', 'syntax', 'check.log'), [
      'DESIGNER',
      '/F',
      'base',
      '/CheckModules',
      '-Server',
      '-ThinClient',
      '-ThickClientOrdinaryApplication',
      '-ExternalConnection',
      '/Out',
      'check.log',
      '/DisableStartupDialogs',
      '/DisableStartupMessages',
    ]);
    assert.deepStrictEqual(buildCheckArgs('base', 'configuration', 'check.log', 'EXT'), [
      'DESIGNER',
      '/F',
      'base',
      '/CheckConfig',
      '-ConfigLogIntegrity',
      '-Server',
      '-ThinClient',
      '-ThickClientOrdinaryApplication',
      '-ExternalConnection',
      '-Extension',
      'EXT',
      '/Out',
      'check.log',
      '/DisableStartupDialogs',
      '/DisableStartupMessages',
    ]);
  });
});
