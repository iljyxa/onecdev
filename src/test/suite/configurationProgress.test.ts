import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { importConfiguration } from '../../cli/commands/importConfiguration';
import { importGitChanges } from '../../cli/commands/importGitChanges';
import { refreshHashCache } from '../../cli/commands/refreshHashCache';
import { updateConfiguration } from '../../cli/commands/updateConfiguration';
import {
  configurationProcessPort, disposeCachedAgentOperationServices,
  runCompileExtension, runDecompileExtension, runDecompileMainConfiguration,
  runUpdateExtension, runUpdateMainConfiguration,
} from '../../ui/commands/ext/ExtensionCommandRunner';
import { PassThrough } from 'stream';
import * as assert from 'assert';
import * as vscode from 'vscode';
import type { OperationProgress } from '../../domain/OperationProgress';
import { consumeCliProgress, reportCliProgress } from '../../infra/process/CliProgress';
import { withDelayedCancellation } from '../../ui/commands/cancellableProgress';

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

suite('ConfigurationProgress #282 — Конфигуратор', () => {
  let project: string;
  let workspace: vscode.WorkspaceFolder;
  let output: vscode.OutputChannel;
  let events: OperationProgress[];
  let lines: string[];
  let designer: string;
  let originalWarning: typeof vscode.window.showWarningMessage;
  const hooks = { onProgress: (event: OperationProgress) => events.push(event) };

  setup(function () {
    if (process.platform === 'win32') { this.skip(); }
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-configuration-progress-'));
    workspace = { uri: vscode.Uri.file(project), name: 'Проект', index: 0 };
    events = [];
    lines = [];
    output = { appendLine: (line: string) => { lines.push(line); } } as vscode.OutputChannel;
    designer = path.join(project, '1cv8');
    // В CI нет платформы 1С. Остальная цепочка проходит через настоящие CLI, файловую систему и worker.
    fs.writeFileSync(designer, [
      '#!/bin/sh',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "/DumpConfigToFiles" ]; then cp "$(dirname "$0")/Configuration.xml" "$arg/"; fi',
      '  if [ "$arg" = "-partial" ] && [ -f "$(dirname "$0")/refuse" ]; then exit 1; fi',
      '  if [ "$arg" = "/UpdateDBCfg" ] && [ -f "$(dirname "$0")/apply-error" ]; then exit 1; fi',
      '  prev="$arg"',
      'done',
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(project, 'env.json'), JSON.stringify({
      default: { '--ibconnection': '/Ffake', '--path': designer },
    }));
    originalWarning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = () => Promise.resolve('Выполнить полную загрузку');
  });

  teardown(async () => {
    if (process.platform === 'win32') { return; }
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

  for (const kind of ['cf', 'cfe'] as const) {
    test(`импорт ${kind} и частичная загрузка с переходом к полной`, async function () {
      this.timeout(30000);
      const root = prepare(kind);
      const decompile = kind === 'cf' ? runDecompileMainConfiguration : runDecompileExtension;
      const update = kind === 'cf' ? runUpdateMainConfiguration : runUpdateExtension;
      assert.ok(await decompile('EVOLC', root, workspace, output, hooks), lines.join('\n'));
      assert.deepStrictEqual([...new Set(events.map(e => e.step))], [2, 3, 4], lines.join('\n'));
      assert.ok(events.some(e => e.files?.done === 1), lines.join('\n'));
      assert.ok(events.some(e => e.phase.includes('метаданных')));
      assert.ok(lines.every(line => !line.includes('@onecdev-progress')));
      for (const refused of [false, true]) {
        events.length = 0;
        fs.appendFileSync(path.join(root, 'Configuration.xml'), '\n');
        if (refused) { fs.writeFileSync(path.join(project, 'refuse'), ''); }
        assert.ok(await update('EVOLC', root, workspace, output, false, hooks), lines.join('\n'));
        assert.deepStrictEqual([...new Set(events.map(e => e.step))], [1, 2, 3, 4]);
        assert.strictEqual(events.some(e => e.phase === 'полная загрузка'), refused);
      }
      if (kind === 'cfe') {
        assert.ok(await runCompileExtension('EVOLC', root, workspace, output, false, hooks));
      }
      fs.writeFileSync(path.join(project, 'apply-error'), '');
      assert.strictEqual(await update('EVOLC', root, workspace, output, false, hooks), false);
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
        const ok = await decompile('EVOLC', root, workspace, output, {
          onProgress: kind === 'cf' ? undefined : hooks.onProgress,
          onImportIncomplete: reason => reasons.push(reason),
        });
        assert.ok(!fs.existsSync(path.join(root, 'Old.xml')), lines.join('\n'));
        assert.strictEqual(ok, false, lines.join('\n'));
        assert.strictEqual(reasons.length, 1);
        assert.match(reasons[0], /файлы проекта заменены.*кэш/i);
        if (kind === 'cf') { assert.match(reasons[0], /отмен/i); }
      } finally {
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
    fs.writeFileSync(designer, '#!/bin/sh\nsleep 2\n');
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
          assert.strictEqual(await update('EVOLC', prepare(kind), workspace, output, false, kind === 'cf' ? hooks : undefined), false);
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
            showSuccessMessage: false, workspaceFolder: workspace, rootPath, outputChannel: output,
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
        assert.ok(await update('EVOLC', root, workspace, output, false, hooks));
        assert.strictEqual(events.at(-1)?.phase, 'поиск изменений');
      }
      assert.strictEqual(await runCompileExtension('EVOLC', path.join(project, 'missing'), workspace, output, false, hooks), false);
      assert.strictEqual(events.at(-1)?.phase, 'подготовка полной загрузки');
    } finally {
      vscode.workspace.getConfiguration = getConfiguration;
    }
  });
});
