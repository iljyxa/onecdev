import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildCliSecretEnv,
  createOnecParamFile,
  DB_PASSWORD_ENV,
  extractCliPassword,
  fusedOnecParamArg,
  onecParamArgsToStrings,
  pruneStaleOnecParamDirs,
  readCliDbPasswordFromEnv,
  resetCliDbPasswordFromEnvCache,
  runProcessWithOnecParamFile,
  serializeOnecParamFileArgs,
  spawnWithOnecParamFile,
  withOnecParamFile,
  type OnecParamArg,
} from '../../infra/process';

const SECRET = 'Секрет 1"23';

function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (fs.existsSync(filePath)) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`файл не появился за ${String(timeoutMs)} мс: ${filePath}`));
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

function waitForExit(child: { once(event: 'exit', listener: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
  });
}

function writeCaptureHook(dir: string): string {
  const hookPath = path.join(dir, 'capture-hook.js');
  fs.writeFileSync(hookPath, [
    "const fs = require('fs');",
    'const argv = process.argv.slice(1);',
    "let paramArg = argv.find((arg) => arg.startsWith('/@'));",
    'if (!paramArg) {',
    '  // Node на Windows как main-скрипт нормализует /@C:\\... в C:\\@C:\\...',
    '  const normalized = argv.find((arg) => /^[A-Za-z]:[\\\\/]@[A-Za-z]:[\\\\/]/.test(arg));',
    '  if (normalized) { paramArg = "/@" + normalized.slice(normalized.indexOf("@") + 1); }',
    '}',
    "let content = '';",
    "if (paramArg && fs.existsSync(paramArg.slice(2))) { content = fs.readFileSync(paramArg.slice(2), 'utf-8'); }",
    'fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv, paramArg, content }));',
    "if (process.env.HOOK_MODE === 'stay') {",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);',
    '}',
    "process.exit(Number(process.env.HOOK_EXIT || '0'));",
  ].join('\n'), 'utf-8');
  return hookPath;
}

function hookEnv(hookPath: string, captureFile: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: `--require ${JSON.stringify(hookPath)}`,
    CAPTURE_FILE: captureFile,
    ...extra,
  };
}

interface CapturedProcess {
  readonly argv: string[];
  readonly paramArg: string;
  readonly content: string;
}

function readCapture(captureFile: string): CapturedProcess {
  return JSON.parse(fs.readFileSync(captureFile, 'utf-8')) as CapturedProcess;
}

suite('OnecParamFile — сериализация и квотирование', () => {
  test('сериализует полный вектор: значения в кавычках, внутренняя кавычка удвоена', () => {
    const args: OnecParamArg[] = [
      'DESIGNER',
      '/F', 'C:\\База с пробелом',
      fusedOnecParamArg('/N', 'Админ'),
      fusedOnecParamArg('/P', SECRET),
      '/ConfigurationRepositoryF', '\\\\srv\\repo',
      '/ConfigurationRepositoryP', 'пароль хранилища',
      '/Out', 'C:\\out dir\\log.txt',
      '/DisableStartupDialogs',
    ];
    assert.strictEqual(
      serializeOnecParamFileArgs(args),
      'DESIGNER /F "C:\\База с пробелом" /N"Админ" /P"Секрет 1""23" '
        + '/ConfigurationRepositoryF "\\\\srv\\repo" /ConfigurationRepositoryP "пароль хранилища" '
        + '/Out "C:\\out dir\\log.txt" /DisableStartupDialogs'
    );
  });

  test('CREATEINFOBASE, пустые значения и одиночные ключи получают корректное квотирование', () => {
    assert.strictEqual(
      serializeOnecParamFileArgs(['CREATEINFOBASE', 'File="C:\\base";', '/DisableStartupDialogs', '/Out', 'C:\\log file.txt']),
      'CREATEINFOBASE "File=""C:\\base"";" /DisableStartupDialogs /Out "C:\\log file.txt"'
    );
    assert.strictEqual(serializeOnecParamFileArgs(['ENTERPRISE', '/F', '', '/DisableStartupDialogs']), 'ENTERPRISE /F "" /DisableStartupDialogs');
    assert.strictEqual(
      serializeOnecParamFileArgs(['DESIGNER', '-Extension', 'EVOLC', '-Pwd', 'пароль хранилища']),
      'DESIGNER -Extension "EVOLC" -Pwd "пароль хранилища"'
    );
  });

  test('структурированные /P и /N однозначно квотируются при слешах, пробелах, кавычках и значениях-ключах', () => {
    const args: OnecParamArg[] = [
      'DESIGNER',
      '/F', '/Path/To/File',
      fusedOnecParamArg('/N', '/Natalia'),
      fusedOnecParamArg('/P', 'P/a\\s "w o rd"'),
      fusedOnecParamArg('/P', '/Private'),
      fusedOnecParamArg('/P', '/NoCompile'),
    ];
    assert.strictEqual(
      serializeOnecParamFileArgs(args),
      'DESIGNER /F /Path/To/File /N"/Natalia" /P"P/a\\s ""w o rd""" /P"/Private" /P"/NoCompile"'
    );
    assert.deepStrictEqual(onecParamArgsToStrings(args), [
      'DESIGNER', '/F', '/Path/To/File', '/N/Natalia', '/PP/a\\s "w o rd"', '/P/Private', '/P/NoCompile',
    ]);
  });
});

suite('OnecParamFile — временный файл и права', function () {
  this.timeout(10_000);

  test('создаёт файл в отдельном каталоге с BOM, правами 0600/0700 и удаляет по dispose', () => {
    const args: OnecParamArg[] = ['DESIGNER', fusedOnecParamArg('/P', SECRET)];
    const paramFile = createOnecParamFile(args);
    const dirPath = path.dirname(paramFile.filePath);
    assert.strictEqual(paramFile.arg, `/@${paramFile.filePath}`);
    assert.strictEqual(path.basename(dirPath).startsWith('onecdev-onec-params-'), true);
    const bytes = fs.readFileSync(paramFile.filePath);
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'файл обязан начинаться с UTF-8 BOM');
    const content = bytes.toString('utf-8');
    assert.strictEqual(content, `\uFEFF${serializeOnecParamFileArgs(args)}\n`);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(paramFile.filePath).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(dirPath).mode & 0o777, 0o700);
    }
    paramFile.dispose();
    assert.strictEqual(fs.existsSync(dirPath), false);
    paramFile.dispose();
  });

  test('удаляет временный каталог, если сериализация аргумента завершилась ошибкой', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-param-cleanup-'));
    const prefix = path.relative(os.tmpdir(), path.join(root, 'params-'));
    const invalidArg = {
      key: '/P',
      get value(): string { throw new Error('Параметр недоступен'); },
    };
    try {
      assert.throws(() => createOnecParamFile(['DESIGNER', invalidArg], prefix), /Параметр недоступен/);
      assert.deepStrictEqual(fs.readdirSync(root), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('withOnecParamFile удаляет файл и при исключении', async () => {
    let createdPath = '';
    await assert.rejects(
      withOnecParamFile(['DESIGNER', fusedOnecParamArg('/P', SECRET)], (paramFile) => {
        createdPath = paramFile.filePath;
        throw new Error('сбой операции');
      }),
      /сбой операции/
    );
    assert.ok(createdPath);
    assert.strictEqual(fs.existsSync(path.dirname(createdPath)), false);
  });
});

suite('OnecParamFile — запуск реального процесса через /@', function () {
  this.timeout(15_000);
  let dir: string;
  let hookPath: string;

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-param-run-'));
    hookPath = writeCaptureHook(dir);
  });

  teardown(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const args: OnecParamArg[] = [
    'DESIGNER',
    '/F', 'C:\\База с пробелом',
    fusedOnecParamArg('/N', 'Админ'),
    fusedOnecParamArg('/P', SECRET),
    '/ConfigurationRepositoryP', 'пароль хранилища',
  ];

  test('argv процесса содержит только /@<путь>; платформа получает полный вектор из файла', async () => {
    const captureFile = path.join(dir, 'capture.json');
    const result = await runProcessWithOnecParamFile({
      command: process.execPath,
      args,
      env: hookEnv(hookPath, captureFile),
    }, 'onecdev-params-proc-');

    assert.strictEqual(result.exitCode, 0);
    const captured = readCapture(captureFile);
    assert.strictEqual(captured.argv.length, 1, JSON.stringify(captured.argv));
    if (process.platform !== 'win32') {
      assert.ok(captured.argv[0]?.startsWith('/@'), JSON.stringify(captured.argv));
    }
    assert.ok(captured.paramArg.startsWith('/@'), JSON.stringify(captured));
    assert.ok(!captured.argv[0]?.includes(SECRET), 'пароль не должен быть в argv процесса');
    assert.ok(!captured.argv.join(' ').includes(SECRET));
    assert.strictEqual(captured.content.charCodeAt(0), 0xfeff);
    assert.ok(captured.content.includes('/P"Секрет 1""23"'), captured.content);
    assert.ok(captured.content.includes('/F "C:\\База с пробелом"'), captured.content);
    assert.ok(captured.content.includes('/ConfigurationRepositoryP "пароль хранилища"'), captured.content);
    assert.strictEqual(fs.existsSync(path.dirname(captured.paramArg.slice(2))), false);
  });

  test('файл удаляется после ненулевого кода завершения', async () => {
    const captureFile = path.join(dir, 'capture-fail.json');
    const result = await runProcessWithOnecParamFile({
      command: process.execPath,
      args,
      env: hookEnv(hookPath, captureFile, { HOOK_EXIT: '5' }),
    });
    assert.strictEqual(result.exitCode, 5);
    const captured = readCapture(captureFile);
    assert.strictEqual(fs.existsSync(path.dirname(captured.paramArg.slice(2))), false);
  });

  test('файл удаляется после отмены запущенного процесса', async () => {
    const captureFile = path.join(dir, 'capture-cancel.json');
    let cancelListener: (() => void) | undefined;
    const cancellationToken = {
      isCancellationRequested: false,
      onCancellationRequested(listener: () => void) {
        cancelListener = listener;
        return { dispose: () => { cancelListener = undefined; } };
      },
    };
    const resultPromise = runProcessWithOnecParamFile({
      command: process.execPath,
      args,
      env: hookEnv(hookPath, captureFile, { HOOK_MODE: 'stay' }),
      cancellationToken,
      killGraceMs: 200,
    });
    await waitForFile(captureFile);
    cancellationToken.isCancellationRequested = true;
    cancelListener?.();
    const result = await resultPromise;
    assert.strictEqual(result.canceled, true);
    const captured = readCapture(captureFile);
    assert.strictEqual(fs.existsSync(path.dirname(captured.paramArg.slice(2))), false);
  });

  test('файл удаляется при ошибке запуска процесса', async () => {
    const prefix = `onecdev-params-error-${String(Date.now())}-`;
    const missing = path.join(dir, 'нет-такого-исполняемого-файла');
    await assert.rejects(
      runProcessWithOnecParamFile({ command: missing, args }, prefix),
      /ENOENT|не найден/i
    );
    const leftovers = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(prefix));
    assert.deepStrictEqual(leftovers, []);
  });

  test('spawnWithOnecParamFile держит файл до выхода интерактивного процесса и удаляет после', async () => {
    const captureFile = path.join(dir, 'capture-interactive.json');
    const spawned = spawnWithOnecParamFile(process.execPath, args, {
      env: hookEnv(hookPath, captureFile, { HOOK_MODE: 'stay' }),
      stdio: 'ignore',
    });
    try {
      await waitForFile(captureFile);
      const captured = readCapture(captureFile);
      assert.strictEqual(captured.argv.length, 1);
      assert.ok(!captured.argv[0]?.includes(SECRET));
      const paramDir = path.dirname(captured.paramArg.slice(2));
      assert.strictEqual(fs.existsSync(paramDir), true, 'файл обязан существовать, пока процесс работает');
      const exited = waitForExit(spawned.child);
      spawned.child.kill('SIGTERM');
      await exited;
      assert.strictEqual(fs.existsSync(paramDir), false, 'файл удаляется после выхода процесса');
    } finally {
      if (spawned.child.exitCode === null && !spawned.child.killed) {
        spawned.child.kill('SIGKILL');
      }
    }
  });

  test('spawnWithOnecParamFile удаляет файл при синхронной и асинхронной ошибке spawn', async () => {
    const syncPrefix = `onecdev-params-spawn-sync-${String(Date.now())}-`;
    assert.throws(
      () => spawnWithOnecParamFile('', args, { stdio: 'ignore' }, syncPrefix),
      /ERR_INVALID_ARG_VALUE|must be a non-empty string/i
    );
    assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(syncPrefix)), []);

    const asyncPrefix = `onecdev-params-spawn-async-${String(Date.now())}-`;
    const missing = path.join(dir, 'нет-исполняемого-файла');
    const spawned = spawnWithOnecParamFile(missing, args, { stdio: 'ignore' }, asyncPrefix);
    await new Promise<void>((resolve) => { spawned.child.once('error', () => resolve()); });
    assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(asyncPrefix)), []);
  });
});

suite('ProcessSecrets — передача пароля через окружение', () => {
  test('extractCliPassword убирает пару -Password <пароль> и сохраняет остальные аргументы', () => {
    const extracted = extractCliPassword(['dump-cf', '-InfoBasePath', '/base', '-Password', SECRET, '-UserName', 'Admin']);
    assert.deepStrictEqual(extracted.args, ['dump-cf', '-InfoBasePath', '/base', '-UserName', 'Admin']);
    assert.strictEqual(extracted.password, SECRET);
  });

  test('extractCliPassword без пароля и с висящим -Password не теряет аргументы', () => {
    const withoutPassword = extractCliPassword(['dump-cf', '-UserName', 'Admin']);
    assert.deepStrictEqual(withoutPassword.args, ['dump-cf', '-UserName', 'Admin']);
    assert.strictEqual(withoutPassword.password, undefined);
    const trailing = extractCliPassword(['dump-cf', '-Password']);
    assert.deepStrictEqual(trailing.args, ['dump-cf', '-Password']);
    assert.strictEqual(trailing.password, undefined);
  });

  test('buildCliSecretEnv возвращает окружение с паролем только при наличии пароля', () => {
    const baseEnv = { PATH: '/bin' };
    assert.strictEqual(buildCliSecretEnv(undefined, baseEnv), undefined);
    const env = buildCliSecretEnv(SECRET, baseEnv);
    assert.ok(env);
    assert.strictEqual(env[DB_PASSWORD_ENV], SECRET);
    assert.strictEqual(env.PATH, '/bin');
    assert.deepStrictEqual(baseEnv, { PATH: '/bin' });
    const inherited = buildCliSecretEnv(SECRET);
    assert.ok(inherited);
    assert.strictEqual(inherited[DB_PASSWORD_ENV], SECRET);
  });

  test('readCliDbPasswordFromEnv читает пароль, удаляет переменную и остаётся идемпотентным', () => {
    const env: NodeJS.ProcessEnv = { [DB_PASSWORD_ENV]: SECRET, PATH: '/bin' };
    assert.strictEqual(readCliDbPasswordFromEnv(env), SECRET);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(env, DB_PASSWORD_ENV), false, 'переменная не наследуется 1cv8');
    assert.strictEqual(readCliDbPasswordFromEnv(env), SECRET, 'повторное чтение в том же процессе не теряет пароль');
    assert.strictEqual(readCliDbPasswordFromEnv({ PATH: '/bin' }), '', 'без переменной пароля нет');

    const saved = process.env[DB_PASSWORD_ENV];
    resetCliDbPasswordFromEnvCache();
    Reflect.deleteProperty(process.env, DB_PASSWORD_ENV);
    try {
      assert.strictEqual(readCliDbPasswordFromEnv(), '');
      process.env[DB_PASSWORD_ENV] = SECRET;
      assert.strictEqual(readCliDbPasswordFromEnv(), SECRET);
      assert.strictEqual(readCliDbPasswordFromEnv(), SECRET);
    } finally {
      resetCliDbPasswordFromEnvCache();
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, DB_PASSWORD_ENV);
      } else {
        process.env[DB_PASSWORD_ENV] = saved;
      }
    }
  });
});

suite('OnecParamFile — подметание устаревших временных каталогов', () => {
  let root: string;
  const DAY = 24 * 60 * 60 * 1000;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-param-sweep-'));
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeDir(name: string, ageMs: number): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'params.txt'), 'DESIGNER', 'utf-8');
    const time = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, time, time);
    return dir;
  }

  test('удаляет только старые onecdev-onec-params-* и не трогает свежие и чужие записи', async () => {
    const now = new Date();
    const old = makeDir('onecdev-onec-params-old', 2 * DAY);
    const fresh = makeDir('onecdev-onec-params-fresh', 60 * 1000);
    const future = makeDir('onecdev-onec-params-future', -60 * 1000);
    const foreign = makeDir('other-temp-dir', 2 * DAY);
    const file = path.join(root, 'onecdev-onec-params-file');
    fs.writeFileSync(file, '', 'utf-8');

    const removed = await pruneStaleOnecParamDirs(now, DAY, root);

    assert.deepStrictEqual(removed, [old]);
    for (const kept of [fresh, future, foreign, file]) {
      assert.ok(fs.existsSync(kept), `не должно удаляться: ${kept}`);
    }
  });

  test('отсутствующий корень временных файлов — не ошибка', async () => {
    const missing = path.join(root, 'нет-такого-каталога');
    assert.deepStrictEqual(await pruneStaleOnecParamDirs(new Date(), DAY, missing), []);
  });

  test('по умолчанию подметает os.tmpdir()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-onec-params-default-'));
    const time = new Date(Date.now() - 2 * DAY);
    fs.utimesSync(dir, time, time);
    try {
      const removed = await pruneStaleOnecParamDirs(new Date(), DAY);
      assert.ok(removed.includes(dir), `ожидался удалённый каталог ${dir}: ${removed.join(', ')}`);
      assert.strictEqual(fs.existsSync(dir), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
