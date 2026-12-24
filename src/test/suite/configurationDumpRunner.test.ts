import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentOperationService, ConfigurationDumpHandle } from '../../infra/agent';
import { dumpConfigurationToTemp, type ConfigurationDumpTarget } from '../../ui/commands/ext/ConfigurationDumpRunner';
import {
  buildExportToTempCliArgs,
  configurationProcessPort,
  runDecompileExtension,
  runDecompileMainConfiguration,
} from '../../ui/commands/ext/ExtensionCommandRunner';
import { cliPath } from './support/cfeBatchFixtures';
import { createTestProjectSecretStorage } from './support/projectSecrets';

/**
 * `buildExportToTempCliArgs` — чистая сборка аргументов для уже существующего
 * внутреннего CLI `export-configuration` (`cli/commands/export-configuration.ts`) —
 * тот же `-ProjectRoot/-Target/-ConfigDir/-Mode/-Objects/-Extension` конвейер, что
 * раньше использовал удалённый `ExtensionCommandRunner.runBatchPartialDump`, только
 * с новыми значениями `-Mode` `UpdateInfo`/`Full` вместо единственного прежнего
 * `Partial`.
 */
suite('ConfigurationDumpRunner — buildExportToTempCliArgs', () => {
  const cfTarget = { kind: 'cf' as const, name: 'ТорговыйУчет', rootPath: '/proj/src/cf' };
  const cfeTarget = { kind: 'cfe' as const, name: 'EVOLC', rootPath: '/proj/src/cfe/EVOLC', extensionName: 'EVOLC' };
  const connectionArgs = ['-S', 'server/ref', '-N', 'user'];

  test('mode "partial" (cf): -Mode Partial + -Objects из fullNames через запятую, без -Extension', () => {
    const args = buildExportToTempCliArgs(
      cfTarget,
      { mode: 'partial', fullNames: ['Справочник.Товары', 'Документ.Заказ'] },
      '/tmp/dump-1',
      '/proj',
      connectionArgs
    );
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cf',
      '-ConfigDir', '/tmp/dump-1',
      '-Mode', 'Partial',
      '-Objects', 'Справочник.Товары,Документ.Заказ',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('mode "partial" (cfe): дополнительно вставляется -Extension перед аргументами подключения', () => {
    const args = buildExportToTempCliArgs(
      cfeTarget,
      { mode: 'partial', fullNames: ['Справочник.Товары'] },
      '/tmp/dump-2',
      '/proj',
      connectionArgs
    );
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cfe',
      '-ConfigDir', '/tmp/dump-2',
      '-Mode', 'Partial',
      '-Objects', 'Справочник.Товары',
      '-Extension', 'EVOLC',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('mode "update-info" (cf): -Mode UpdateInfo, без -Objects', () => {
    const args = buildExportToTempCliArgs(cfTarget, { mode: 'update-info' }, '/tmp/dump-3', '/proj', connectionArgs);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cf',
      '-ConfigDir', '/tmp/dump-3',
      '-Mode', 'UpdateInfo',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('mode "update-info" (cfe): -Extension присутствует, -Objects отсутствует', () => {
    const args = buildExportToTempCliArgs(cfeTarget, { mode: 'update-info' }, '/tmp/dump-4', '/proj', connectionArgs);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cfe',
      '-ConfigDir', '/tmp/dump-4',
      '-Mode', 'UpdateInfo',
      '-Extension', 'EVOLC',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('mode "full" (cf): -Mode Full, без -Objects', () => {
    const args = buildExportToTempCliArgs(cfTarget, { mode: 'full' }, '/tmp/dump-5', '/proj', connectionArgs);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cf',
      '-ConfigDir', '/tmp/dump-5',
      '-Mode', 'Full',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('mode "full" (cfe): -Extension присутствует', () => {
    const args = buildExportToTempCliArgs(cfeTarget, { mode: 'full' }, '/tmp/dump-6', '/proj', connectionArgs);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cfe',
      '-ConfigDir', '/tmp/dump-6',
      '-Mode', 'Full',
      '-Extension', 'EVOLC',
      '-S', 'server/ref',
      '-N', 'user',
    ]);
  });

  test('partial с пустым fullNames — -Objects всё равно передаётся пустой строкой (вызывающая сторона отвечает за непустоту списка)', () => {
    const args = buildExportToTempCliArgs(cfTarget, { mode: 'partial', fullNames: [] }, '/tmp/dump-7', '/proj', []);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cf',
      '-ConfigDir', '/tmp/dump-7',
      '-Mode', 'Partial',
      '-Objects', '',
    ]);
  });

  test('пустой connectionArgs не добавляет лишних элементов', () => {
    const args = buildExportToTempCliArgs(cfTarget, { mode: 'full' }, '/tmp/dump-8', '/proj', []);
    assert.deepStrictEqual(args, [
      'export-configuration',
      '-ProjectRoot', '/proj',
      '-Target', 'cf',
      '-ConfigDir', '/tmp/dump-8',
      '-Mode', 'Full',
    ]);
  });
});

suite('Полная выгрузка из базы — общий CLI импорта и обновления из хранилища (#192)', () => {
  let root: string;
  let workspace: vscode.WorkspaceFolder;
  let output: vscode.OutputChannel;
  let lines: string[];

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-full-export-'));
    workspace = { uri: vscode.Uri.file(root), name: 'Тест', index: 0 };
    lines = [];
    output = { appendLine: (line: string) => { lines.push(line); } } as vscode.OutputChannel;
    const cliDir = path.join(root, 'dist', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.copyFileSync(cliPath(), path.join(cliDir, 'onec-tools.js'));
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const kind of ['cf', 'cfe'] as const) {
    test(`импорт ${kind}: экспортирует весь объект во временный каталог`, async () => {
      const extension = 'EVOLC';
      const configRoot = kind === 'cf' ? path.join(root, 'src', 'cf') : path.join(root, 'src', 'cfe', extension);
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(root, 'env.json'), JSON.stringify({
        default: { '--ibconnection': '/Ffake', '--path': path.join(root, 'missing', '1cv8') },
      }));
      const secrets = createTestProjectSecretStorage(root);
      const ok = kind === 'cf'
        ? await runDecompileMainConfiguration('ТорговыйУчет', configRoot, workspace, output, secrets)
        : await runDecompileExtension(extension, configRoot, workspace, output, secrets);

      assert.strictEqual(ok, false);
      const start = lines.find((line) => line.includes(' export-configuration '));
      assert.ok(start, lines.join('\n'));
      assert.ok(start.includes(`-Target ${kind} -ConfigDir `), start);
      assert.match(start, kind === 'cf' ? /-Mode Full (?!-Extension)/ : /-Mode Full -Extension EVOLC /);
      assert.ok(!start.includes('-Objects'), start);
    });
  }
});

suite('ConfigurationDumpRunner — dumpConfigurationToTemp (порт процессов подменён)', () => {
  let root: string;
  let workspace: vscode.WorkspaceFolder;
  let output: vscode.OutputChannel;
  let secrets: ReturnType<typeof createTestProjectSecretStorage>;
  let mode: 'agent' | 'batch';
  let originalGetConfiguration: typeof vscode.workspace.getConfiguration;
  let savedPort: typeof configurationProcessPort;
  let createdTemps: string[];
  let removedTemps: { dir: string; channel: vscode.OutputChannel }[];

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-config-dump-'));
    workspace = { uri: vscode.Uri.file(root), name: 'Проект', index: 0 };
    output = {
      appendLine: () => undefined,
      show: () => undefined,
    } as unknown as vscode.OutputChannel;
    secrets = createTestProjectSecretStorage(root);
    mode = 'batch';
    createdTemps = [];
    removedTemps = [];
    savedPort = { ...configurationProcessPort };
    originalGetConfiguration = vscode.workspace.getConfiguration;
    vscode.workspace.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
      const config = originalGetConfiguration(section, scope);
      if (section === 'onecdev.configuration') {
        return { ...config, get: () => mode } as vscode.WorkspaceConfiguration;
      }
      return config;
    }) as typeof vscode.workspace.getConfiguration;
  });

  teardown(() => {
    Object.assign(configurationProcessPort, savedPort);
    vscode.workspace.getConfiguration = originalGetConfiguration;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeTarget(kind: 'cf' | 'cfe' = 'cf'): ConfigurationDumpTarget {
    return kind === 'cf'
      ? { kind, name: 'ТорговыйУчет', rootPath: path.join(root, 'src', 'cf') }
      : { kind, name: 'EVOLC', rootPath: path.join(root, 'src', 'cfe', 'EVOLC'), extensionName: 'EVOLC' };
  }

  const fullRequest = { mode: 'full' } as const;
  const progress = (): void => undefined;

  function useCliPort(overrides: Partial<typeof configurationProcessPort> = {}): void {
    Object.assign(configurationProcessPort, {
      resolveSettingsPath: () => path.join(root, 'env.json'),
      resolveConnectionFromSettings: () => Promise.resolve({ infoBasePath: '/Ffake', userName: 'Admin' }),
      buildConnectionCliArgs: () => ['-S', 'server/ref'],
      createWorkspaceTempDir: (_workspaceRoot: string, prefix: string) => {
        const dir = fs.mkdtempSync(path.join(root, prefix));
        createdTemps.push(dir);
        return dir;
      },
      removeTempDir: (dir: string, channel: vscode.OutputChannel) => {
        removedTemps.push({ dir, channel });
        fs.rmSync(dir, { recursive: true, force: true });
      },
    }, overrides);
  }

  test('агент-режим: успешная выгрузка возвращает handle и пробрасывает target/request/hooks', async () => {
    mode = 'agent';
    const expected: ConfigurationDumpHandle = {
      dir: path.join(root, 'agent-dump'),
      relativeFiles: ['Configuration.xml'],
      dispose: () => undefined,
    };
    let seenTarget: unknown;
    let seenRequest: unknown;
    let seenProgress: unknown;
    let seenSilent: boolean | undefined;
    let seenShowSuccess: boolean | undefined;
    configurationProcessPort.runAgentConfigurationOperation = async (options, operation) => {
      seenProgress = options.hooks?.onProgress;
      seenSilent = options.hooks?.silent;
      seenShowSuccess = options.showSuccessMessage;
      const service = {
        dumpToDirectory: (dumpTarget: unknown, dumpRequest: unknown, hooks: unknown) => {
          seenTarget = dumpTarget;
          seenRequest = dumpRequest;
          assert.ok(hooks);
          return Promise.resolve(expected);
        },
      } as unknown as AgentOperationService;
      await operation(service, {
        onMessage: () => undefined,
        onQuestion: () => Promise.resolve(undefined),
      });
      return true;
    };

    const request = { mode: 'partial', fullNames: ['Справочник.Товары'] } as const;
    const result = await dumpConfigurationToTemp(makeTarget('cfe'), request, workspace, output, secrets, progress);

    assert.deepStrictEqual(result, { ok: true, handle: expected });
    assert.deepStrictEqual(seenTarget, {
      kind: 'cfe',
      name: 'EVOLC',
      rootPath: path.join(root, 'src', 'cfe', 'EVOLC'),
      extensionName: 'EVOLC',
    });
    assert.deepStrictEqual(seenRequest, request);
    assert.strictEqual(seenProgress, progress);
    assert.strictEqual(seenSilent, true);
    assert.strictEqual(seenShowSuccess, false);
  });

  test('агент-режим: отказ с onFailureReason возвращает причину агента', async () => {
    mode = 'agent';
    configurationProcessPort.runAgentConfigurationOperation = (options) => {
      options.hooks?.onFailureReason?.('Агент не запустился');
      return Promise.resolve(false);
    };

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'Агент не запустился' });
  });

  test('агент-режим: отказ без onFailureReason возвращает нейтральную причину', async () => {
    mode = 'agent';
    configurationProcessPort.runAgentConfigurationOperation = () => Promise.resolve(false);

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, {
      ok: false,
      reason: 'выгрузка через агент конфигуратора не выполнена, подробности — в журнале',
    });
  });

  test('агент-режим: успех без handle трактуется как отказ с нейтральной причиной', async () => {
    mode = 'agent';
    configurationProcessPort.runAgentConfigurationOperation = () => Promise.resolve(true);

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, {
      ok: false,
      reason: 'выгрузка через агент конфигуратора не выполнена, подробности — в журнале',
    });
  });

  test('CLI-режим: успешная выгрузка отдаёт реальные файлы, dispose удаляет tempRoot', async () => {
    useCliPort({
      runInternalCliCommand: (options) => {
        const index = options.cliArgs.indexOf('-ConfigDir');
        const configDir = index >= 0 ? options.cliArgs[index + 1] : undefined;
        assert.ok(configDir, options.cliArgs.join(' '));
        fs.mkdirSync(path.join(configDir, 'Nested'), { recursive: true });
        fs.writeFileSync(path.join(configDir, 'Configuration.xml'), '<Configuration/>', 'utf-8');
        fs.writeFileSync(path.join(configDir, 'Nested', 'Module.bsl'), '// module', 'utf-8');
        assert.strictEqual(options.onProgress, progress);
        assert.strictEqual(options.silent, true);
        assert.strictEqual(options.showSuccessMessage, false);
        assert.strictEqual(options.showErrorMessage, false);
        return Promise.resolve(true);
      },
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets, progress);

    if (!result.ok) {
      assert.fail(result.reason);
    }
    assert.strictEqual(createdTemps.length, 1);
    const tempRoot = createdTemps[0];
    assert.ok(tempRoot);
    assert.strictEqual(result.handle.dir, path.join(tempRoot, 'cf'));
    assert.deepStrictEqual(
      [...result.handle.relativeFiles].sort(),
      ['Configuration.xml', path.join('Nested', 'Module.bsl')].sort()
    );
    assert.strictEqual(fs.existsSync(tempRoot), true);
    assert.strictEqual(removedTemps.length, 0);
    result.handle.dispose();
    assert.strictEqual(removedTemps.length, 1);
    assert.strictEqual(removedTemps[0]?.dir, tempRoot);
    assert.strictEqual(removedTemps[0]?.channel, output);
    assert.strictEqual(fs.existsSync(tempRoot), false);
  });

  test('CLI-режим: отказ с onFailureReason возвращает причину и убирает tempRoot', async () => {
    useCliPort({
      runInternalCliCommand: (options) => {
        options.onFailureReason?.('Конфигуратор вернул ошибку');
        return Promise.resolve(false);
      },
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'Конфигуратор вернул ошибку' });
    assert.strictEqual(createdTemps.length, 1);
    assert.strictEqual(removedTemps.length, 1);
    assert.strictEqual(removedTemps[0]?.dir, createdTemps[0]);
    assert.strictEqual(fs.existsSync(createdTemps[0] ?? ''), false);
  });

  test('CLI-режим: прерывание через onInterruption возвращает причину и убирает tempRoot', async () => {
    useCliPort({
      runInternalCliCommand: (options) => {
        options.onInterruption?.('Конфигуратор остановлен');
        return Promise.resolve(false);
      },
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'Конфигуратор остановлен' });
    assert.strictEqual(createdTemps.length, 1);
    assert.strictEqual(removedTemps.length, 1);
    assert.strictEqual(removedTemps[0]?.dir, createdTemps[0]);
  });

  test('CLI-режим: отказ без причины возвращает нейтральное сообщение', async () => {
    useCliPort({
      runInternalCliCommand: () => Promise.resolve(false),
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'выгрузка прервана' });
    assert.strictEqual(createdTemps.length, 1);
    assert.strictEqual(removedTemps.length, 1);
  });

  test('CLI-режим: исключение после создания tempRoot очищает его и возвращает текст ошибки', async () => {
    useCliPort({
      runInternalCliCommand: () => Promise.reject(new Error('Сбой CLI')),
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'Сбой CLI' });
    assert.strictEqual(createdTemps.length, 1);
    assert.strictEqual(removedTemps.length, 1);
    assert.strictEqual(removedTemps[0]?.dir, createdTemps[0]);
    assert.strictEqual(fs.existsSync(createdTemps[0] ?? ''), false);
  });

  test('CLI-режим: исключение до создания tempRoot не вызывает очистку и приводит не-Error к строке', async () => {
    useCliPort({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- проверяем ветку String(error) для не-Error.
      resolveConnectionFromSettings: () => Promise.reject('нет соединения'),
    });

    const result = await dumpConfigurationToTemp(makeTarget(), fullRequest, workspace, output, secrets);

    assert.deepStrictEqual(result, { ok: false, reason: 'нет соединения' });
    assert.deepStrictEqual(createdTemps, []);
    assert.deepStrictEqual(removedTemps, []);
  });
});
