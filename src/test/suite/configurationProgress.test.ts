import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { importConfiguration } from '../../cli/commands/importConfiguration';
import { importGitChanges } from '../../cli/commands/importGitChanges';
import { copyDirectorySnapshot } from '../../infra/agent/DirectorySnapshot';
import { buildHashSnapshot, buildScopeKey, diffHashSnapshots, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';
import { refreshHashCache } from '../../cli/commands/refreshHashCache';
import { updateConfiguration } from '../../cli/commands/updateConfiguration';
import {
  configurationProcessPort, disposeCachedAgentOperationServices,
  runApplyDatabaseConfiguration, runCompileExtension, runDecompileExtension, runDecompileMainConfiguration,
  runUpdateExtension, runUpdateMainConfiguration,
} from '../../ui/commands/ext/ExtensionCommandRunner';
import { PassThrough } from 'stream';
import * as assert from 'assert';
import * as vscode from 'vscode';
import type { OperationProgress } from '../../domain/OperationProgress';
import { consumeCliProgress, reportCliProgress } from '../../infra/process/CliProgress';
import { withDelayedCancellation } from '../../ui/commands/cancellableProgress';
import { createTestProjectSecretStorage } from './support/projectSecrets';
import { createFakeOnecExecutable } from './support/onecParamStub';
import { UiInteractionGuard } from './support/uiInteractionGuard';

suite('ConfigurationProgress #282', () => {
  test('CLI передаёт прогресс только по запросу и не поглощает строки журнала', () => {
    const event = { operation: 'Импорт', step: 4, steps: 5, phase: 'хеши', files: { done: 2 } };
    const stream = new PassThrough();
    reportCliProgress(event, [], stream);
    assert.strictEqual(stream.readableLength, 0);
    reportCliProgress(event, ['-OnecdevProgress'], stream);
    const line = (stream.read() as Buffer).toString().trim();
    const received: OperationProgress[] = [];
    assert.ok(consumeCliProgress(line, e => received.push(e)));
    assert.ok(!consumeCliProgress('Ошибка', e => received.push(e)));
    assert.ok(!consumeCliProgress(line.slice(0, -1), e => received.push(e)));
    assert.ok(!consumeCliProgress(line.split('{')[0] + '{}', e => received.push(e)));
    assert.deepStrictEqual(received, [event]);
  });

  test('отмена доступна только при долгом процессе и доходит до исполнителя', async () => {
    const window = vscode.window;
    const original = window.withProgress;
    const cancel = new vscode.CancellationTokenSource();
    let shown = 0;
    try {
      window.withProgress = (options, task) => {
        shown++;
        assert.ok(options.cancellable);
        const result = task({ report: () => undefined }, cancel.token);
        cancel.cancel();
        return result;
      };
      assert.strictEqual(await withDelayedCancellation('CLI', () => Promise.resolve(true)), true);
      assert.strictEqual(shown, 0);
      await withDelayedCancellation('CLI', token => new Promise<void>(resolve => token.onCancellationRequested(resolve)));
      assert.strictEqual(shown, 1);
    } finally {
      window.withProgress = original;
      cancel.dispose();
    }
  });
});

suite('ConfigurationProgress #282 — Конфигуратор', function () {
  // Тесты запускают реальные процессы CLI. Под нагрузкой c8 короткий таймаут
  // обрывает ожидание, пока finally ещё не восстановил переопределённые методы VS Code.
  this.timeout(30000);
  let project: string;
  let workspace: vscode.WorkspaceFolder;
  let secrets: ReturnType<typeof createTestProjectSecretStorage>;
  let output: vscode.OutputChannel;
  let events: OperationProgress[];
  let lines: string[];
  let designer: string;
  let originalWarning: typeof vscode.window.showWarningMessage;
  const hooks = { onProgress: (event: OperationProgress) => events.push(event) };

  setup(function () {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-configuration-progress-'));
    workspace = { uri: vscode.Uri.file(project), name: 'Проект', index: 0 };
    secrets = createTestProjectSecretStorage(project);
    events = [];
    lines = [];
    output = { appendLine: (line: string) => { lines.push(line); } } as vscode.OutputChannel;
    // В CI нет платформы 1С. Остальная цепочка проходит через настоящие CLI, файловую систему и worker.
    designer = createFakeOnecExecutable(project, [
      'let prev = "";',
      'for (const arg of args) {',
      '  if (prev === "-listFile") { fs.copyFileSync(arg, path.join(dir, "last-list.txt")); }',
      '  if (prev === "/DumpConfigToFiles") { fs.copyFileSync(path.join(dir, "Configuration.xml"), path.join(arg, "Configuration.xml")); }',
      '  if (arg === "-partial" && fs.existsSync(path.join(dir, "refuse"))) { process.exit(1); }',
      '  if (arg === "/UpdateDBCfg" && fs.existsSync(path.join(dir, "apply-error"))) { process.exit(1); }',
      '  prev = arg;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(project, 'env.json'), JSON.stringify({
      default: { '--ibconnection': '/Ffake', '--path': designer },
    }));
    originalWarning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = () => Promise.resolve('Выполнить полную загрузку');
  });

  teardown(async () => {
    vscode.window.showWarningMessage = originalWarning;
    await disposeCachedAgentOperationServices();
    fs.rmSync(project, { recursive: true, force: true });
  });

  function prepare(kind: 'cf' | 'cfe'): string {
    const dir = kind === 'cf' ? 'cf' : 'cfe/EVOLC';
    const root = path.join(project, 'src', dir);
    fs.mkdirSync(root, { recursive: true });
    const file = 'Configuration.xml';
    fs.copyFileSync(path.resolve(__dirname, '../../../example/2.21/src', dir, file), path.join(project, file));
    fs.copyFileSync(path.join(project, file), path.join(root, file));
    return root;
  }

  test('команды CLI пересобирают кэши при полной и частичной загрузке', async () => {
    const root = prepare('cf');
    const args = { ConfigDir: root, ProjectRoot: project, InfoBasePath: 'fake', V8Path: designer };
    fs.copyFileSync(path.join(root, 'Configuration.xml'), path.join(root, 'Перед.xml'));
    assert.strictEqual(await importGitChanges(args), 0);
    fs.renameSync(path.join(root, 'Перед.xml'), path.join(root, 'После.xml'));
    assert.strictEqual(await importGitChanges(args), 0);
    assert.strictEqual(await importConfiguration({ ...args, Mode: 'Full' }), 0);
    assert.strictEqual(await importConfiguration({ ...args, Mode: 'Partial', Files: 'Configuration.xml' }), 0);
    assert.strictEqual(await updateConfiguration(args), 0);
    assert.strictEqual(refreshHashCache(args), 0);
  });

  test('#266 пакетная загрузка проверяет XML-зависимость в подготовленной копии', async () => {
    const root = prepare('cf');
    const scope = buildScopeKey('cf', root);
    const owner = 'Catalogs/Первый.xml';
    const template = 'Catalogs/Первый/Templates/Макет.xml';
    const content = 'Catalogs/Первый/Templates/Макет/Ext/Template.txt';
    for (const file of [owner, template, content]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), 'old');
    }
    saveHashCache(project, buildHashSnapshot(scope, root));
    const args = { ConfigDir: root, ProjectRoot: project, InfoBasePath: 'fake', V8Path: designer, SelectedObjects: JSON.stringify(['Справочник.Первый.Макет.Макет']) };
    fs.writeFileSync(path.join(root, content), 'new');
    await assert.rejects(importGitChanges(args, (source, destination) => {
      fs.writeFileSync(path.join(root, owner), 'concurrent');
      copyDirectorySnapshot(source, destination);
    }), /После выбора объектов изменился.*Первый.xml/);
    assert.ok(!fs.existsSync(path.join(project, 'last-list.txt')));
    fs.writeFileSync(path.join(root, owner), 'old');
    assert.strictEqual(await importGitChanges(args, (source, destination) => {
      fs.writeFileSync(path.join(root, content), 'old');
      copyDirectorySnapshot(source, destination);
    }), 0);
    assert.ok(!fs.existsSync(path.join(project, 'last-list.txt')));
    fs.writeFileSync(path.join(root, content), 'new');
    const staged = buildHashSnapshot(scope, root);
    assert.strictEqual(await importGitChanges(args, (source, destination) => {
      copyDirectorySnapshot(source, destination);
      fs.writeFileSync(path.join(root, content), 'newer');
    }), 0);
    const cached = loadHashCache(project, scope);
    assert.strictEqual(cached.files[content], staged.files[content]);
    assert.deepStrictEqual(diffHashSnapshots(cached, buildHashSnapshot(scope, root)).modified, [content]);
  });

  test('#266 обычная загрузка сохраняет обработку пустого списка файлов и удаления', async () => {
    const root = prepare('cf');
    const args = { ConfigDir: root, ProjectRoot: project, InfoBasePath: 'fake', V8Path: designer };
    const scope = buildScopeKey('cf', root);
    saveHashCache(project, buildHashSnapshot(scope, root));
    fs.writeFileSync(path.join(root, 'Upper.XML'), '<old/>');
    // Расширение файла поддержано хеш-кэшем, но не распознано сборщиком списка загрузки.
    assert.strictEqual(await importGitChanges(args), 0);
    assert.ok(!fs.existsSync(path.join(project, 'last-list.txt')));
    saveHashCache(project, buildHashSnapshot(scope, root));
    fs.unlinkSync(path.join(root, 'Upper.XML'));
    assert.strictEqual(await importGitChanges({ ...args, DryRun: true }), 0);
  });

  for (const kind of ['cf', 'cfe'] as const) {
    test(`#266 пакетная загрузка ${kind} сохраняет незагруженные изменения`, async function () {
      this.timeout(30000);
      const root = prepare(kind);
      const args = { ConfigDir: root, ProjectRoot: project, InfoBasePath: 'fake', V8Path: designer, Target: kind, Extension: kind === 'cf' ? '' : 'EVOLC' };
      const scope = buildScopeKey(kind, root, args.Extension);
      const first = 'Catalogs/Первый.xml';
      const second = 'Catalogs/Второй.xml';
      const selection = ['Справочник.Первый'];
      fs.mkdirSync(path.join(root, 'Catalogs'));
      for (const file of [first, second]) { fs.writeFileSync(path.join(root, file), '<old/>'); }
      await assert.rejects(importGitChanges({ ...args, SelectedObjects: JSON.stringify(selection) }), /хеш-кэш/);
      await assert.rejects(importGitChanges({ ...args, SelectedObjects: '{}' }), /массив/);
      await assert.rejects(importGitChanges({ ...args, SelectedObjects: '[42]' }), /массив/);
      const baseline = buildHashSnapshot(scope, root);
      saveHashCache(project, { ...baseline, initializedLocally: true });
      await assert.rejects(importGitChanges({ ...args, SelectedObjects: JSON.stringify(selection) }), /хеш-кэш/);
      saveHashCache(project, baseline);
      for (const file of [first, second]) { fs.writeFileSync(path.join(root, file), '<new/>'); }
      assert.strictEqual(await importGitChanges({ ...args, SelectedObjects: '[]' }), 0);
      assert.ok(!fs.existsSync(path.join(project, 'last-list.txt')));
      const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
      assert.ok(await update('EVOLC', root, workspace, output, secrets, false, hooks, selection), lines.join('\n'));
      assert.strictEqual(fs.readFileSync(path.join(project, 'last-list.txt'), 'utf8').replace(/^\uFEFF/, ''), first);
      assert.deepStrictEqual(diffHashSnapshots(loadHashCache(project, scope), buildHashSnapshot(scope, root)).modified, [second]);
      const marker = path.join(project, 'apply-error');
      fs.writeFileSync(marker, '');
      assert.ok(await update('EVOLC', root, workspace, output, secrets, false, hooks, selection), 'Устаревший выбор не должен запускать UpdateDBCfg');
      fs.unlinkSync(marker);
      fs.writeFileSync(path.join(project, 'refuse'), '');
      assert.strictEqual(await update('EVOLC', root, workspace, output, secrets, false, hooks, ['Справочник.Второй']), false);
      assert.deepStrictEqual(diffHashSnapshots(loadHashCache(project, scope), buildHashSnapshot(scope, root)).modified, [second]);
      assert.ok(!lines.some(line => line.includes('sync-configuration-full')));
    });
  }

  for (const kind of ['cf', 'cfe'] as const) {
    test(`импорт ${kind} и частичная загрузка с переходом к полной`, async function () {
      this.timeout(30000);
      const root = prepare(kind);
      const decompile = kind === 'cf' ? runDecompileMainConfiguration : runDecompileExtension;
      const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
      assert.ok(await decompile('EVOLC', root, workspace, output, secrets, hooks), lines.join('\n'));
      assert.deepStrictEqual([...new Set(events.map(e => e.step))], [2, 3, 4], lines.join('\n'));
      assert.ok(events.some(e => e.files?.done === 1), lines.join('\n'));
      assert.ok(events.some(e => e.phase.includes('метаданных')));
      assert.ok(lines.every(line => !line.includes('@onecdev-progress')));
      for (const refused of [false, true]) {
        events.length = 0;
        fs.appendFileSync(path.join(root, 'Configuration.xml'), '\n');
        if (refused) { fs.writeFileSync(path.join(project, 'refuse'), ''); }
        assert.ok(await update('EVOLC', root, workspace, output, secrets, false, hooks), lines.join('\n'));
        assert.deepStrictEqual([...new Set(events.map(e => e.step))], [1, 2, 3, 4]);
        assert.strictEqual(events.some(e => e.phase === 'полная загрузка'), refused);
      }
      if (kind === 'cfe') {
        assert.ok(await runCompileExtension('EVOLC', root, workspace, output, secrets, false, hooks));
      }
      fs.writeFileSync(path.join(project, 'apply-error'), '');
      assert.strictEqual(await update('EVOLC', root, workspace, output, secrets, false, hooks), false);
      assert.strictEqual(events.at(-1)?.step, 4);
    });
  }

  for (const kind of ['cf', 'cfe'] as const) {
    test(`#282 частичный импорт ${kind}: после замены файлов кэш не обновлён`, async function () {
      this.timeout(15000);
      const root = prepare(kind);
      fs.writeFileSync(path.join(root, 'Old.xml'), '');
      const original = vscode.window.withProgress;
      const cancel = new vscode.CancellationTokenSource();
      const reasons: string[] = [];
      const failureReasons: string[] = [];
      const ui = new UiInteractionGuard();
      try {
        vscode.window.withProgress = (options, run) => {
          if (options.title?.includes('хеш-кэша')) { cancel.cancel(); }
          return run({ report: () => undefined }, cancel.token);
        };
        if (kind === 'cfe') {
          fs.mkdirSync(path.join(project, '.onecdev'), { recursive: true });
          fs.writeFileSync(path.join(project, '.onecdev', 'cache'), 'место каталога занято');
        }
        const decompile = kind === 'cf' ? runDecompileMainConfiguration : runDecompileExtension;
        const ok = await decompile('EVOLC', root, workspace, output, secrets, {
          silent: true,
          onProgress: kind === 'cf' ? undefined : hooks.onProgress,
          onFailureReason: reason => failureReasons.push(reason),
          onImportIncomplete: reason => reasons.push(reason),
        });
        ui.assertNoUi();
        assert.ok(!fs.existsSync(path.join(root, 'Old.xml')), lines.join('\n'));
        assert.strictEqual(ok, false, lines.join('\n'));
        assert.strictEqual(reasons.length, 1);
        assert.match(reasons[0], /файлы проекта заменены.*кэш/i);
        if (kind === 'cf') {
          assert.match(reasons[0], /отмен/i);
          assert.ok(failureReasons.some(reason => /отмен/i.test(reason)), failureReasons.join('\n'));
        }
      } finally {
        ui.dispose();
        vscode.window.withProgress = original;
        cancel.dispose();
      }
    });
  }

  test('отмена поиска изменений не предлагает полную загрузку и не применяет изменения', async function () {
    this.timeout(15000);
    const original = vscode.window.withProgress;
    const warning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = () => assert.fail('После отмены нельзя предлагать полную загрузку');
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(project, '1cv8.stub.js'), 'setTimeout(() => process.exit(0), 5000);\n', 'utf-8');
    } else {
      fs.writeFileSync(designer, '#!/bin/sh\nsleep 2\n');
    }
    try {
      for (const kind of ['cf', 'cfe'] as const) {
        const cancel = new vscode.CancellationTokenSource();
        vscode.window.withProgress = (_, run) => {
          const result = run({ report: () => undefined }, cancel.token);
          cancel.cancel();
          return result;
        };
        try {
          const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
          assert.strictEqual(await update('EVOLC', prepare(kind), workspace, output, secrets, false, kind === 'cf' ? hooks : undefined), false);
          assert.ok(lines.some(line => line.includes('отменена пользователем')), lines.join('\n'));
          assert.ok(lines.every(line => !line.includes('update-configuration')));
        } finally {
          cancel.dispose();
        }
      }
    } finally {
      vscode.window.withProgress = original;
      vscode.window.showWarningMessage = warning;
    }
  });

  test('MCP-профиль полной загрузки: без confirm — decision-required, с confirm — выполняется без модалки', async function () {
    this.timeout(30000);
    const originalWarning = vscode.window.showWarningMessage;
    const modalCalls: string[] = [];
    vscode.window.showWarningMessage = (...args: unknown[]) => {
      modalCalls.push(String(args[0]));
      return Promise.resolve(undefined);
    };
    try {
      for (const kind of ['cf', 'cfe'] as const) {
        const root = prepare(kind);
        const decompile = kind === 'cf' ? runDecompileMainConfiguration : runDecompileExtension;
        assert.ok(await decompile('EVOLC', root, workspace, output, secrets, { silent: true }), lines.join('\n'));
        fs.appendFileSync(path.join(root, 'Configuration.xml'), '\n');
        fs.writeFileSync(path.join(project, 'refuse'), '');
        const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
        const decisions: { kind: string; reason: string; message: string; options: readonly string[]; data?: Readonly<Record<string, unknown>> }[] = [];
        events.length = 0;
        lines.length = 0;
        const refused = await update('EVOLC', root, workspace, output, secrets, false, {
          onProgress: event => events.push(event),
          silent: true,
          confirmFullSyncFallback: false,
          onDecisionRequired: decision => decisions.push(decision),
        });
        assert.strictEqual(refused, false, lines.join('\n'));
        assert.strictEqual(decisions.length, 1);
        assert.strictEqual(decisions[0].kind, 'full-sync-fallback');
        assert.strictEqual(decisions[0].reason, 'partial-load-refused');
        assert.ok(decisions[0].message.includes('Выполнить полную загрузку?'), decisions[0].message);
        assert.deepStrictEqual(decisions[0].options, ['confirm', 'cancel']);
        assert.ok(typeof decisions[0].data?.failureReason === 'string' && decisions[0].data.failureReason.length > 0);
        assert.deepStrictEqual(modalCalls, [], 'в MCP модальное окно не показывается');
        assert.ok(!lines.some(line => line.includes('sync-configuration-full')), 'полная загрузка не запускается без confirm');
        assert.ok(!events.some(event => event.phase === 'переход к полной загрузке'));

        events.length = 0;
        lines.length = 0;
        const confirmed = await update('EVOLC', root, workspace, output, secrets, false, {
          onProgress: event => events.push(event),
          silent: true,
          confirmFullSyncFallback: true,
        });
        assert.strictEqual(confirmed, true, lines.join('\n'));
        assert.ok(lines.some(line => line.includes('sync-configuration-full')), 'с confirm выполняется полная загрузка');
        assert.ok(events.some(event => event.phase === 'переход к полной загрузке'));
        assert.deepStrictEqual(modalCalls, []);
      }
    } finally {
      vscode.window.showWarningMessage = originalWarning;
    }
  });

  test('раннер агента передаёт прогресс операции и закрывается при ошибке', async () => {
    const rootPath = prepare('cf');
    const getConfiguration = vscode.workspace.getConfiguration;
    // Удалённый агент не запускаем. Проверяем передачу событий от операции через его адаптер.
    vscode.workspace.getConfiguration = (section, scope) => {
      const config = getConfiguration(section, scope);
      if (section === 'onecdev.configuration') {
        return { ...config, get: () => 'agent' } as vscode.WorkspaceConfiguration;
      }
      if (section !== 'onecdev.agent') { return config; }
      return { ...config, get: (name: string, fallback: unknown) => name === 'autoStart' ? false : fallback } as vscode.WorkspaceConfiguration;
    };
    try {
      for (const external of [false, true]) {
        for (const fail of [false, true]) {
          const result = await configurationProcessPort.runAgentConfigurationOperation({
            progressTitle: 'Импорт', progressStartMessage: 'Начало', successMessage: 'Готово', errorTitle: 'Ошибка',
            showSuccessMessage: false, workspaceFolder: workspace, rootPath, outputChannel: output, secrets,
            hooks: external ? hooks : undefined,
          }, (_, operationHooks) => {
            operationHooks.onMessage('Выгрузка');
            operationHooks.onProgress?.({ operation: 'Импорт', step: 2, steps: 5, phase: 'Выгрузка' });
            return fail ? Promise.reject(new Error('Сбой агента')) : Promise.resolve();
          });
          assert.strictEqual(result, !fail, lines.join('\n'));
        }
      }
      assert.strictEqual(events.length, 2);
      for (const kind of ['cf', 'cfe'] as const) {
        const root = prepare(kind);
        refreshHashCache({ ProjectRoot: project, ConfigDir: root, Target: kind, Extension: kind === 'cf' ? '' : 'EVOLC' });
        const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
        events.length = 0;
        assert.ok(await update('EVOLC', root, workspace, output, secrets, false, hooks));
        assert.strictEqual(events.at(-1)?.phase, 'поиск изменений');
      }
      assert.strictEqual(await runCompileExtension('EVOLC', path.join(project, 'missing'), workspace, output, secrets, false, hooks), false);
      assert.strictEqual(events.at(-1)?.phase, 'подготовка полной загрузки');
    } finally {
      vscode.workspace.getConfiguration = getConfiguration;
    }
  });

  test('silent-хуки подавляют уведомления в командах обновления и компиляции', async () => {
    const originalInfo = vscode.window.showInformationMessage;
    const info: string[] = [];
    vscode.window.showInformationMessage = ((message: string) => {
      info.push(message);
      return Promise.resolve(undefined);
    });
    try {
      for (const kind of ['cf', 'cfe'] as const) {
        const root = prepare(kind);
        refreshHashCache({ ProjectRoot: project, ConfigDir: root, Target: kind, Extension: kind === 'cf' ? '' : 'EVOLC' });
        const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
        assert.ok(await update('EVOLC', root, workspace, output, secrets, true, { silent: true }), lines.join('\n'));
      }
      const extensionRoot = prepare('cfe');
      assert.ok(await runCompileExtension('EVOLC', extensionRoot, workspace, output, secrets, true, { silent: true }), lines.join('\n'));
      assert.deepStrictEqual(info, [], 'silent не показывает уведомления об успехе');
    } finally {
      vscode.window.showInformationMessage = originalInfo;
    }
  });

  test('применение к базе: options.silent и hooks.silent управляют уведомлением об успехе', async () => {
    const originalInfo = vscode.window.showInformationMessage;
    const info: string[] = [];
    vscode.window.showInformationMessage = ((message: string) => {
      info.push(message);
      return Promise.resolve(undefined);
    });
    const target = { kind: 'cf' as const, name: 'cf', rootPath: project };
    try {
      assert.strictEqual(await runApplyDatabaseConfiguration(target, workspace, output, secrets, true, {
        silent: true,
        hooks: { onFailureReason: () => undefined },
      }), true, lines.join('\n'));
      assert.deepStrictEqual(info, [], 'options.silent подавляет уведомление');

      assert.strictEqual(await runApplyDatabaseConfiguration(target, workspace, output, secrets, true, {
        hooks: { silent: true },
      }), true, lines.join('\n'));
      assert.deepStrictEqual(info, [], 'hooks.silent подавляет уведомление');

      assert.strictEqual(await runApplyDatabaseConfiguration(target, workspace, output, secrets, true, {
        silent: false,
        hooks: { silent: false },
      }), true, lines.join('\n'));
      assert.strictEqual(info.length, 1, 'без silent успешное применение показывает уведомление');
    } finally {
      vscode.window.showInformationMessage = originalInfo;
    }
  });
});
