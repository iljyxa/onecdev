import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as vscode from 'vscode';
import { DB_PASSWORD_ENV, resetCliDbPasswordFromEnvCache, runProcess } from '../../infra/process';
import { runInternalCliCommand } from '../../ui/commands/ext/ExtensionCommandRunner';
import { createFakeOnecExecutable } from './support/onecParamStub';

const SECRET = 'Секрет-Без-Argv-1"23';
const CLI_PATH = path.resolve(__dirname, '../../cli/onec-tools.js');
const EXAMPLE_CONFIG_XML = path.resolve(__dirname, '../../../example/2.21/src/cf/Configuration.xml');

interface CapturedDesignerRun {
  readonly args: string[];
  readonly rawArgs: string[];
  readonly paramContent: string;
  readonly paramFile: string;
  readonly passwordEnv: string | null;
}

function escapedForParamFile(value: string): string {
  return value.replace(/"/g, '""');
}

function createCaptureFakeDesigner(captureDir: string, captureFile: string): string {
  return createFakeOnecExecutable(captureDir, [
    'const record = {',
    '  args,',
    '  rawArgs,',
    '  paramContent: paramContent ?? "",',
    '  paramFile: paramFile ?? "",',
    `  passwordEnv: process.env[${JSON.stringify(DB_PASSWORD_ENV)}] ?? null,`,
    '};',
    `fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify(record) + '\\n');`,
  ].join('\n'));
}

function readCapturedDesignerRuns(captureFile: string): CapturedDesignerRun[] {
  return fs.readFileSync(captureFile, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CapturedDesignerRun);
}

function createOutputChannel(): { channel: vscode.OutputChannel; lines: string[] } {
  const lines: string[] = [];
  return {
    channel: { appendLine: (line: string) => { lines.push(line); } } as unknown as vscode.OutputChannel,
    lines,
  };
}

suite('Внутренний CLI — пароль передаётся через окружение, не через argv', function () {
  this.timeout(20_000);

  test('runInternalCliCommand убирает -Password из argv дочернего node и передаёт пароль в env', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cli-secret-'));
    const originalNodeOptions = process.env.NODE_OPTIONS;
    const originalElectron = process.env.ELECTRON_RUN_AS_NODE;
    const originalCapture = process.env.ONECDEV_TEST_CAPTURE;
    try {
      const workspaceRoot = path.join(dir, 'workspace');
      const cliPath = path.join(workspaceRoot, 'dist', 'cli', 'onec-tools.js');
      fs.mkdirSync(path.dirname(cliPath), { recursive: true });
      fs.writeFileSync(cliPath, '', 'utf-8');
      const captureFile = path.join(dir, 'capture.json');
      const hookPath = path.join(dir, 'capture-hook.js');
      fs.writeFileSync(hookPath, [
        "const fs = require('fs');",
        'fs.writeFileSync(process.env.ONECDEV_TEST_CAPTURE, JSON.stringify({',
        '  argv: process.argv.slice(1),',
        `  passwordEnv: process.env[${JSON.stringify(DB_PASSWORD_ENV)}] ?? null,`,
        '}));',
        'process.exit(0);',
      ].join('\n'), 'utf-8');

      process.env.NODE_OPTIONS = `--require ${JSON.stringify(hookPath)}`;
      process.env.ELECTRON_RUN_AS_NODE = '1';
      process.env.ONECDEV_TEST_CAPTURE = captureFile;

      const { channel, lines } = createOutputChannel();
      const result = await runInternalCliCommand(
        {
          cliArgs: ['dump-cf', '-InfoBasePath', '/base', '-UserName', 'Admin', '-Password', SECRET],
          progressTitle: 'Проверка',
          progressStartMessage: 'Запуск',
          successMessage: 'Готово',
          errorTitle: 'Ошибка',
          logPrefix: 'test',
          showSuccessMessage: false,
          showErrorMessage: false,
          onProgress: () => undefined,
        },
        { uri: { fsPath: workspaceRoot } as vscode.Uri, name: 'test', index: 0 },
        channel
      );

      assert.strictEqual(result, true);
      const captured = JSON.parse(fs.readFileSync(captureFile, 'utf-8')) as { argv: string[]; passwordEnv: string | null };
      assert.ok(!captured.argv.includes('-Password'), `-Password не должен уходить в argv: ${captured.argv.join(' ')}`);
      assert.ok(!captured.argv.join(' ').includes(SECRET), 'пароль не должен попадать в argv дочернего CLI');
      assert.strictEqual(captured.passwordEnv, SECRET, 'пароль обязан уйти через окружение');
      assert.ok(lines.some((line) => line.includes('-Password ********')), lines.join('\n'));
      assert.ok(!lines.join('\n').includes(SECRET), 'в журнале пароль тоже замаскирован');
    } finally {
      if (originalNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = originalNodeOptions;
      }
      if (originalElectron === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = originalElectron;
      }
      if (originalCapture === undefined) {
        delete process.env.ONECDEV_TEST_CAPTURE;
      } else {
        process.env.ONECDEV_TEST_CAPTURE = originalCapture;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runInternalCliCommand → дочерний CLI → 1cv8: /P в файле параметров, ONECDEV_DB_PASSWORD не утекает в 1cv8', async function () {
    if (process.platform === 'win32') {
      // POSIX-заглушка 1cv8 через sh; на Windows эти сценарии не исполняются.
      this.skip();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cli-chain-'));
    const originalElectron = process.env.ELECTRON_RUN_AS_NODE;
    try {
      const workspaceRoot = path.join(dir, 'workspace');
      const captureDir = path.join(dir, 'platform');
      fs.mkdirSync(workspaceRoot, { recursive: true });
      fs.mkdirSync(captureDir, { recursive: true });
      const captureFile = path.join(dir, 'capture.jsonl');
      const fakeV8 = createCaptureFakeDesigner(captureDir, captureFile);
      const infoBasePath = path.join(dir, 'база с пробелом');

      const userName = 'Админ';
      process.env.ELECTRON_RUN_AS_NODE = '1';
      const { channel, lines } = createOutputChannel();
      const result = await runInternalCliCommand(
        {
          cliArgs: [
            'update-configuration',
            '-InfoBasePath', infoBasePath,
            '-UserName', userName,
            '-V8Path', fakeV8,
            '-Password', SECRET,
          ],
          progressTitle: 'Применение',
          progressStartMessage: 'Запуск',
          successMessage: 'Готово',
          errorTitle: 'Ошибка',
          logPrefix: 'test',
          showSuccessMessage: false,
          showErrorMessage: false,
          onProgress: () => undefined,
        },
        { uri: { fsPath: workspaceRoot } as vscode.Uri, name: 'test', index: 0 },
        channel
      );

      assert.strictEqual(result, true, lines.join('\n'));
      const runs = readCapturedDesignerRuns(captureFile);
      assert.strictEqual(runs.length, 1);
      const [run] = runs;
      assert.ok(run.args.includes(`/P${SECRET}`), `1cv8 обязан получить /P из env: ${run.args.join(' ')}`);
      assert.ok(run.args.includes(`/N${userName}`), run.args.join(' '));
      assert.ok(run.paramContent.includes(`/P"${escapedForParamFile(SECRET)}"`), run.paramContent);
      assert.ok(run.paramContent.includes(`/F "${infoBasePath}"`), run.paramContent);
      assert.strictEqual(run.rawArgs.length, 1, `в argv 1cv8 только /@<файл>: ${run.rawArgs.join(' ')}`);
      assert.ok(run.rawArgs[0]?.startsWith('/@'), run.rawArgs[0]);
      assert.ok(!run.rawArgs.join(' ').includes(SECRET), 'пароль не должен быть в argv 1cv8');
      assert.strictEqual(run.passwordEnv, null, 'ONECDEV_DB_PASSWORD не должен наследоваться процессом 1cv8');
      assert.strictEqual(fs.existsSync(path.dirname(run.paramFile)), false, 'файл параметров удалён после завершения');
      assert.ok(!lines.join('\n').includes(SECRET), 'в журнале нет пароля');
    } finally {
      if (originalElectron === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = originalElectron;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('CLI читает пароль из ONECDEV_DB_PASSWORD, если -Password не передан, и сохраняет его между вызовами resolveConnection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-cli-env-read-'));
    const original = process.env[DB_PASSWORD_ENV];
    resetCliDbPasswordFromEnvCache();
    try {
      process.env[DB_PASSWORD_ENV] = SECRET;
      const { parseArgs } = await import('../../cli/core/args');
      const { resolveConnection } = await import('../../cli/core/connection');
      const v8Path = path.join(dir, process.platform === 'win32' ? '1cv8.exe' : '1cv8');
      fs.writeFileSync(v8Path, '', 'utf-8');
      fs.chmodSync(v8Path, 0o755);
      const options = parseArgs(['-InfoBasePath', '/base', '-V8Path', v8Path], new Set());
      const connection = resolveConnection(options);
      assert.strictEqual(connection.password, SECRET);
      assert.strictEqual(process.env[DB_PASSWORD_ENV], undefined, 'переменная не должна наследоваться процессом 1cv8');
      const second = resolveConnection(options);
      assert.strictEqual(second.password, SECRET, 'второй resolveConnection (фаза применения) не теряет пароль');
    } finally {
      resetCliDbPasswordFromEnvCache();
      if (original === undefined) {
        Reflect.deleteProperty(process.env, DB_PASSWORD_ENV);
      } else {
        process.env[DB_PASSWORD_ENV] = original;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of ['full', 'partial'] as const) {
    test(`sync-configuration-${mode}: пароль только из env доходит до обеих фаз (загрузка и применение)`, async function () {
      if (process.platform === 'win32') {
        // POSIX-заглушка 1cv8 через sh; на Windows эти сценарии не исполняются.
        this.skip();
      }
      this.timeout(30_000);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `onecdev-cli-sync-${mode}-`));
      try {
        const projectRoot = path.join(dir, 'project');
        const configDir = path.join(projectRoot, 'src', 'cf');
        fs.mkdirSync(configDir, { recursive: true });
        fs.copyFileSync(EXAMPLE_CONFIG_XML, path.join(configDir, 'Configuration.xml'));
        const captureDir = path.join(dir, 'platform');
        fs.mkdirSync(captureDir, { recursive: true });
        const captureFile = path.join(dir, 'capture.jsonl');
        const fakeV8 = createCaptureFakeDesigner(captureDir, captureFile);
        const infoBasePath = path.join(dir, 'база с пробелом');

        const cliArgs = [
          `sync-configuration-${mode}`,
          '-ProjectRoot', projectRoot,
          '-Target', 'cf',
          '-ConfigDir', configDir,
          '-InfoBasePath', infoBasePath,
          '-UserName', 'Admin',
          '-V8Path', fakeV8,
          ...(mode === 'partial' ? ['-Files', 'Configuration.xml'] : []),
        ];
        const result = await runProcess({
          command: process.execPath,
          args: [CLI_PATH, ...cliArgs],
          cwd: projectRoot,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            [DB_PASSWORD_ENV]: SECRET,
          },
          timeoutMs: 25_000,
        });

        assert.strictEqual(result.exitCode, 0, `stdout:\n${result.lastStdout}\nstderr:\n${result.lastStderr}`);
        assert.ok(!result.lastStdout.includes(SECRET), 'пароль не должен попадать в stdout CLI');
        assert.ok(!result.lastStderr.includes(SECRET), 'пароль не должен попадать в stderr CLI');
        const runs = readCapturedDesignerRuns(captureFile);
        assert.strictEqual(runs.length, 2, `ожидались две фазы запуска 1cv8: ${JSON.stringify(runs)}`);
        assert.ok(runs[0].args.includes('/LoadConfigFromFiles'), runs[0].args.join(' '));
        assert.ok(runs[1].args.includes('/UpdateDBCfg'), runs[1].args.join(' '));
        if (mode === 'partial') {
          assert.ok(runs[0].args.includes('-partial'), runs[0].args.join(' '));
        }
        for (const [index, run] of runs.entries()) {
          assert.ok(
            run.args.includes(`/P${SECRET}`),
            `фаза ${String(index + 1)} обязана получить пароль через /P: ${run.args.join(' ')}`
          );
          assert.ok(run.paramContent.includes(`/P"${escapedForParamFile(SECRET)}"`), run.paramContent);
          assert.ok(run.rawArgs.length === 1 && run.rawArgs[0]?.startsWith('/@'), run.rawArgs.join(' '));
          assert.strictEqual(run.passwordEnv, null, `фаза ${String(index + 1)}: ONECDEV_DB_PASSWORD не утекает в 1cv8`);
          assert.strictEqual(fs.existsSync(path.dirname(run.paramFile)), false, 'файл параметров удалён');
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
