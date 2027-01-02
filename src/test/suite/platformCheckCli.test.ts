import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLI_COMMANDS } from '../../cli/commands';
import {
  checkConfigurationPlatform,
  executeCheckConfigurationPlatform,
  parseCheckConfigurationPlatformArgs,
} from '../../cli/commands/checkConfigurationPlatform';
import { runCli } from './support/cfeBatchFixtures';
import { installFakePlatformCheck, type FakePlatformCheck } from './support/fakePlatformCheck';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';

const FIXTURES = path.resolve(__dirname, '../../../src/test/fixtures/platform-check');

function writeConfig(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Configuration.xml'), '<Configuration/>', 'utf-8');
}

suite('CLI check-configuration — проверка платформой 1С', () => {
  let root: string;
  let fake: FakePlatformCheck;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-cli-'));
    fake = installFakePlatformCheck(root);
  });

  teardown(() => {
    fake.dispose();
    removePathWithRetries(root);
  });

  test('чистая основная конфигурация: Syntax → /CheckModules, exit 0', async function () {
    this.timeout(30_000);
    writeConfig(path.join(root, 'src', 'cf'));
    fake.setBehavior({ check: { out: '\uFEFFСинтаксических ошибок не обнаружено!\n' } });

    const result = await runCli([
      'check-configuration',
      '-ProjectRoot', root,
      '-V8Path', fake.executable,
      '-Mode', 'Syntax',
    ]);

    assert.strictEqual(result.exitCode, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /Проверка завершена: ошибок не обнаружено|Ошибок не обнаружено/);
    const calls = fake.calls();
    assert.deepStrictEqual(
      calls.map((args) => (args[0] === 'CREATEINFOBASE' ? 'create' : args.includes('/LoadConfigFromFiles') ? 'load' : 'check')),
      ['create', 'load', 'check']
    );
    const checkArgs = calls[2];
    assert.ok(checkArgs.includes('/CheckModules'));
    assert.ok(checkArgs.includes('-Server'));
    assert.ok(checkArgs.includes('-ThinClient'));
    assert.ok(checkArgs.includes('-ThickClientOrdinaryApplication'));
    assert.ok(checkArgs.includes('-ExternalConnection'));
    assert.ok(!checkArgs.includes('-ConfigLogIntegrity'));
  });

  test('ошибки /CheckConfig из реального журнала: exit 1 и диагностики в stdout', async function () {
    this.timeout(30_000);
    writeConfig(path.join(root, 'src', 'cf'));
    fake.setBehavior({
      check: {
        exitCode: 101,
        out: fs.readFileSync(path.join(FIXTURES, 'checkconfig-errors.txt'), 'utf-8'),
      },
    });

    const result = await runCli([
      'check-configuration',
      '-ProjectRoot', root,
      '-V8Path', fake.executable,
    ]);

    assert.strictEqual(result.exitCode, 1);
    assert.match(result.stdout, /Обнаружено ошибок: 4, предупреждений: 0/);
    assert.match(result.stdout, /error: .*GoogleПереводчик.*Module\.bsl:14:1: Ожидается имя формального параметра \(Сервер\)/);
    assert.ok(fake.calls()[2].includes('/CheckConfig'));
    assert.ok(fake.calls()[2].includes('-ConfigLogIntegrity'));
  });

  test('расширение: загрузка main и extension, проверка с -Extension', async function () {
    this.timeout(30_000);
    writeConfig(path.join(root, 'src', 'cf'));
    writeConfig(path.join(root, 'src', 'cfe', 'EVOLC'));
    fake.setBehavior({
      check: {
        exitCode: 101,
        out: fs.readFileSync(path.join(FIXTURES, 'checkconfig-extension-errors.txt'), 'utf-8'),
      },
    });

    const result = await runCli([
      'check-configuration',
      '-ProjectRoot', root,
      '-V8Path', fake.executable,
      '-Target', 'cfe',
      '-Extension', 'EVOLC',
      '-Mode', 'Configuration',
    ]);

    assert.strictEqual(result.exitCode, 1);
    assert.match(result.stdout, /расширения "EVOLC"/);
    assert.match(result.stdout, /ев_РабочийПроцесс/);
    const calls = fake.calls();
    assert.strictEqual(calls.length, 4);
    assert.strictEqual(calls[1].includes('-Extension'), false);
    assert.strictEqual(calls[2][calls[2].indexOf('-Extension') + 1], 'EVOLC');
    assert.strictEqual(calls[3][calls[3].indexOf('-Extension') + 1], 'EVOLC');
  });

  test('ошибки разбора аргументов, явный ConfigDir и недоступная платформа', async function () {
    this.timeout(30_000);
    writeConfig(path.join(root, 'src', 'cf'));

    const missingExtension = await runCli(['check-configuration', '-ProjectRoot', root, '-Target', 'cfe']);
    assert.strictEqual(missingExtension.exitCode, 1);
    assert.match(missingExtension.stderr, /Extension is required/);

    const extraExtension = await runCli([
      'check-configuration', '-ProjectRoot', root, '-Target', 'cf', '-Extension', 'EVOLC',
    ]);
    assert.strictEqual(extraExtension.exitCode, 1);
    assert.match(extraExtension.stderr, /Extension is not allowed/);

    const badTarget = await runCli(['check-configuration', '-ProjectRoot', root, '-Target', 'other']);
    assert.strictEqual(badTarget.exitCode, 1);
    assert.match(badTarget.stderr, /Target must be cf or cfe/);

    const badMode = await runCli(['check-configuration', '-ProjectRoot', root, '-Mode', 'other']);
    assert.strictEqual(badMode.exitCode, 1);
    assert.match(badMode.stderr, /Mode must be Syntax or Configuration/);

    const missingPlatform = await runCli([
      'check-configuration',
      '-ProjectRoot', root,
      '-V8Path', path.join(root, 'missing-1cv8.exe'),
      '-Mode', 'checkconfig',
    ]);
    assert.strictEqual(missingPlatform.exitCode, 1);
    assert.match(missingPlatform.stderr, /Не удалось запустить проверку платформой 1С/);

    const explicitDir = path.join(root, 'custom-cf');
    writeConfig(explicitDir);
    fake.setBehavior({ check: { out: 'Ошибок не обнаружено' } });
    const withConfigDir = await runCli([
      'check-configuration',
      '-ProjectRoot', root,
      '-V8Path', fake.executable,
      '-ConfigDir', explicitDir,
    ]);
    assert.strictEqual(withConfigDir.exitCode, 0, withConfigDir.stderr);
    assert.strictEqual(
      fake.calls()[1][fake.calls()[1].indexOf('/LoadConfigFromFiles') + 1],
      explicitDir
    );
  });

  test('регистрация в CLI_COMMANDS и прямой вызов хендлера: чистый/ошибочный режимы', async function () {
    this.timeout(30_000);
    assert.strictEqual(CLI_COMMANDS['check-configuration'], checkConfigurationPlatform);
    writeConfig(path.join(root, 'src', 'cf'));

    fake.setBehavior({ check: { out: 'Синтаксических ошибок не обнаружено!' } });
    const cleanCode = await checkConfigurationPlatform({
      ProjectRoot: root,
      V8Path: fake.executable,
      Mode: 'Syntax',
    });
    assert.strictEqual(cleanCode, 0);
    assert.strictEqual(fake.calls().length, 3);

    fake.setBehavior({
      check: {
        exitCode: 101,
        out: fs.readFileSync(path.join(FIXTURES, 'checkconfig-errors.txt'), 'utf-8'),
      },
    });
    const errorCode = await checkConfigurationPlatform({
      ProjectRoot: root,
      V8Path: fake.executable,
    });
    assert.strictEqual(errorCode, 1);
    assert.strictEqual(fake.calls().length, 6);
  });

  test('parseCheckConfigurationPlatformArgs: значения по умолчанию и нормализация', () => {
    const defaults = parseCheckConfigurationPlatformArgs({});
    assert.strictEqual(defaults.projectRoot, path.resolve(process.cwd()));
    assert.strictEqual(defaults.target, 'cf');
    assert.strictEqual(defaults.extensionName, '');
    assert.strictEqual(defaults.mode, 'configuration');
    assert.strictEqual(defaults.v8Path, '');
    assert.strictEqual(defaults.configDir, path.join(defaults.projectRoot, 'src', 'cf'));

    const syntax = parseCheckConfigurationPlatformArgs({
      ProjectRoot: path.join(root, 'p'),
      Target: 'CFE',
      Extension: 'EXT',
      Mode: 'checkmodules',
      ConfigDir: path.join(root, 'cfg'),
      V8Path: fake.executable,
    });
    assert.strictEqual(syntax.target, 'cfe');
    assert.strictEqual(syntax.mode, 'syntax');
    assert.strictEqual(syntax.configDir, path.join(root, 'cfg'));
    assert.strictEqual(syntax.v8Path, fake.executable);
    assert.throws(
      () => parseCheckConfigurationPlatformArgs({ Target: 'cfe' }),
      /Extension is required/
    );
    assert.throws(
      () => parseCheckConfigurationPlatformArgs({ Target: 'cfe', Extension: 'X', Mode: 'cfg' }),
      /Mode must be Syntax or Configuration/
    );
    assert.throws(
      () => parseCheckConfigurationPlatformArgs({ Target: 'cf', Extension: 'X' }),
      /Extension is not allowed/
    );
    assert.throws(
      () => parseCheckConfigurationPlatformArgs({ Target: 'other' }),
      /Target must be cf or cfe/
    );
    assert.throws(
      () => parseCheckConfigurationPlatformArgs({ Target: 'cf', Mode: 'other' }),
      /Mode must be Syntax or Configuration/
    );
  });

  test('executeCheckConfigurationPlatform: ветки форматирования диагностик и предупреждений', async () => {
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
    };
    const request = {
      projectRoot: root,
      configDir: path.join(root, 'src', 'cf'),
      target: 'cfe' as const,
      extensionName: 'EVOLC',
      mode: 'configuration' as const,
      v8Path: fake.executable,
    };
    let capturedRequest: unknown;
    const diagnosticsCode = await executeCheckConfigurationPlatform(
      request,
      (options) => {
        capturedRequest = options;
        return Promise.resolve({
          mode: 'configuration',
          target: 'cfe',
          extensionName: 'EVOLC',
          configRoot: request.configDir,
          clean: false,
          checkLog: '',
          diagnostics: [
            { objectPath: 'Справочник.X.МодульОбъекта', relativePath: 'Catalogs/X/Ext/ObjectModule.bsl', line: 5, column: 2, severity: 'error', message: 'Ошибка', checkScope: 'Сервер' },
            { objectPath: 'Справочник.Y.МодульОбъекта', line: 7, severity: 'warning', message: 'Без колонки' },
            { objectPath: 'Справочник.Z.МодульОбъекта', severity: 'warning', message: 'Без координат' },
          ],
        });
      },
      log
    );
    assert.strictEqual(diagnosticsCode, 1, 'наличие ошибки даёт exit 1');
    assert.deepStrictEqual(lines, [
      'error: Catalogs/X/Ext/ObjectModule.bsl:5:2: Ошибка (Сервер)',
      'warning: Справочник.Y.МодульОбъекта:7: Без колонки',
      'warning: Справочник.Z.МодульОбъекта: Без координат',
      'Обнаружено ошибок: 1, предупреждений: 2.',
    ]);
    assert.strictEqual((capturedRequest as { extensionName?: string }).extensionName, 'EVOLC');
    assert.strictEqual((capturedRequest as { log?: unknown }).log, log);

    lines.length = 0;
    const errorCode = await executeCheckConfigurationPlatform(
      { ...request, extensionName: '', target: 'cf' },
      () => Promise.resolve({
        mode: 'configuration',
        target: 'cf',
        configRoot: request.configDir,
        clean: false,
        checkLog: '',
        diagnostics: [{ objectPath: 'X', severity: 'warning', message: 'Только предупреждение' }],
      }),
      log
    );
    assert.strictEqual(errorCode, 0);
    assert.deepStrictEqual(lines, [
      'warning: X: Только предупреждение',
      'Обнаружено ошибок: 0, предупреждений: 1.',
    ]);
  });
});
