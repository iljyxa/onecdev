import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerExtensionCommands, type ExtensionCommandsDeps } from '../../ui/commands/ext/ExtensionCommands';
import { registerInitializeProjectCommand } from '../../ui/commands/project/InitializeProjectCommand';
import type { CommandServices } from '../../ui/commands/_shared';
import { createProjectScenarioStand, type ProjectScenarioStand } from './support/scenario/ProjectScenarioStand';
import { installProjectScenarioWindowStubs } from './support/scenario/ProjectScenarioWindow';
import { runScenario } from './support/scenario/ScenarioRunner';

/**
 * Сценарная цепочка «импорт и обновление базы» (issue #109, уровень 2).
 * Проект создаётся на пустом временном каталоге, импорт и загрузка идут через
 * настоящие команды `importConfigurations`/`updateChangedConfigurations`, а
 * внешний процесс заменён управляемым стендом `ProjectScenarioStand`.
 */

const FORM_REL = 'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form/Module.bsl';

suite('Сценарии импорта и обновления базы (issue #109, уровень 2)', () => {
  let context: vscode.ExtensionContext;
  let currentStand: ProjectScenarioStand | undefined;
  const servicesBox: { current?: CommandServices } = {};
  const servicesProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(servicesBox.current ?? {}, prop) as unknown,
  }) as CommandServices;
  const extensionDepsProxy: ExtensionCommandsDeps = new Proxy({} as ExtensionCommandsDeps, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(currentStand?.extensionDeps ?? {}, prop) as unknown,
  });
  let restoreWindow: (() => void) | undefined;

  suiteSetup(() => {
    context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    registerInitializeProjectCommand(context, servicesProxy);
    registerExtensionCommands(context, servicesProxy, extensionDepsProxy);
    restoreWindow = installProjectScenarioWindowStubs(() => currentStand);
  });

  suiteTeardown(() => {
    (context.subscriptions as vscode.Disposable[]).forEach((item) => { item.dispose(); });
    restoreWindow?.();
  });

  function activateStand(stand: ProjectScenarioStand): ProjectScenarioStand {
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: () => undefined, inputBox: () => undefined };
    return stand;
  }

  function deactivateStand(stand: ProjectScenarioStand): void {
    stand.dispose();
    if (currentStand === stand) {
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  }

  test('полная цепочка: инициализация → импорт → правка → сбой и повтор обновления → повторный импорт', async () => {
    const report = await runScenario({
      title: 'Импорт и обновление базы: ручной прогон пользователя',
      createState: () => activateStand(createProjectScenarioStand()),
      dispose: deactivateStand,
      steps: [
        {
          name: '1. Инициализация проекта',
          async run() {
            await vscode.commands.executeCommand('onecdev.initializeProject');
          },
          verify({ state }) {
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, '.vscode')));
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, 'src', 'cf')));
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, 'src', 'cfe')));
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, 'env.json')));
            assert.strictEqual(state.guard.isBusy, false);
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
          },
        },
        {
          name: '1. Импорт конфигурации из базы',
          async run() {
            const outcome = await vscode.commands.executeCommand<{ status?: string; completed?: string[] }>('onecdev.importConfigurations');
            assert.strictEqual(outcome.status, 'done');
            assert.deepStrictEqual(outcome.completed, ['Основная конфигурация']);
          },
          verify({ state, observe }) {
            assert.ok(state.configFileExists('Configuration.xml'));
            assert.strictEqual(state.importCalls.length, 1);
            assert.strictEqual(
              state.importCalls[0].rootPath.toLowerCase(),
              state.configRoot.toLowerCase()
            );
            assert.strictEqual(state.importCalls[0].silent, false);
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.ok(state.tree.reloadCount() >= 2, 'инициализация и импорт перечитывают дерево');
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, '.onecdev', 'cache')));
            assert.strictEqual(state.supportService.hasConfigData(path.join(state.configRoot, 'Configuration.xml')), true);
            assert.strictEqual(state.guard.isBusy, false);
            observe('entries', state.tree.entries().map((entry) => entry.kind));
          },
        },
        {
          name: '2. Правка модуля формы — изменение обнаружено',
          run({ state, observe }) {
            const marker = '// правка для загрузки в базу';
            state.editConfigFile(FORM_REL, `${state.readConfigFile(FORM_REL)}\n${marker}\n`);
            const changed = state.getChangedConfigurations();
            assert.strictEqual(changed.length, 1);
            assert.strictEqual(changed[0].kind, 'cf');
            assert.strictEqual(changed[0].name, 'ТорговыйУчет');
            assert.ok(changed[0].changedFilesCount >= 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('changed', changed);
          },
        },
        {
          name: '3. Обновление базы: процесс вернул ошибку — изменения не потеряны',
          async run({ state, observe }) {
            state.updateFaults.failNext = true;
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
            assert.strictEqual(outcome.status, 'failed');
            assert.strictEqual(state.updateCalls.length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            assert.ok(
              state.errors.some((message) => message.includes('Ошибка обновления конфигурации')),
              'пользователь видит ошибку внешнего процесса'
            );
            assert.strictEqual(state.getChangedConfigurations().length, 1, 'неудачная загрузка не сбрасывает изменения');
            assert.strictEqual(state.database.snapshot, undefined, 'база не получила новую версию');
            observe('errors', state.errors);
          },
        },
        {
          name: '4. Повторное обновление базы: успех, изменения загружены',
          async run({ state, observe }) {
            const outcome = await vscode.commands.executeCommand<{ status?: string; completed?: string[] }>('onecdev.updateChangedConfigurations');
            assert.strictEqual(outcome.status, 'done');
            assert.deepStrictEqual(outcome.completed, ['ТорговыйУчет']);
            assert.strictEqual(state.updateCalls.length, 2);
            const applied = state.updateCalls[1];
            assert.ok(applied.changedFiles.includes(FORM_REL), `в базу ушли изменённые файлы: ${JSON.stringify(applied.changedFiles)}`);
            assert.ok(applied.snapshotFiles.includes(FORM_REL));
            assert.ok(state.database.snapshot?.files[FORM_REL], 'снимок базы содержит загруженный модуль');
            assert.strictEqual(state.database.files.includes(FORM_REL), true);
            assert.deepStrictEqual(state.getChangedConfigurations(), [], 'после успешной загрузки изменений нет');
            assert.ok(state.tree.markCleanCalls.some((roots) => roots.includes(state.configRoot)));
            assert.strictEqual(state.guard.isBusy, false);
            observe('applied', applied.changedFiles);
          },
        },
        {
          name: '5. Ещё одна правка и повторный импорт из базы перезаписывает исходники',
          async run({ state }) {
            const marker = '// правка перед повторным импортом';
            state.editConfigFile(FORM_REL, `${state.readConfigFile(FORM_REL)}\n${marker}\n`);
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            const outcome = await vscode.commands.executeCommand<{ status?: string; completed?: string[] }>('onecdev.importConfigurations');
            assert.strictEqual(outcome.status, 'done');
            assert.deepStrictEqual(outcome.completed, ['ТорговыйУчет']);
            assert.strictEqual(state.importCalls.length, 2);
          },
          verify({ state }) {
            assert.ok(!state.readConfigFile(FORM_REL).includes('правка перед повторным импортом'));
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.strictEqual(state.guard.isBusy, false);
            assert.ok(state.tree.reloadCount() >= 3);
          },
        },
        {
          name: '6. Обновление без изменений не запускает внешний процесс',
          async run({ state, observe }) {
            const before = state.updateCalls.length;
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
            assert.strictEqual(outcome.status, 'no-changes');
            assert.strictEqual(state.updateCalls.length, before);
            assert.strictEqual(state.guard.isBusy, false);
            observe('status', outcome.status);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.steps.length, 7);
  });

  test('сбой: неполный импорт заменил файлы, но не обновил кэш — проект остаётся изменённым, повторный импорт выравнивает состояние', async () => {
    const stand = activateStand(createProjectScenarioStand());
    try {
      await vscode.commands.executeCommand('onecdev.initializeProject');
      const reason = 'Файлы проекта заменены, обновление кэшей не завершено: CLI недоступен.';
      stand.importFaults.failNext = { reason, incomplete: true };
      const failed = await vscode.commands.executeCommand<{ status?: string; error?: string }>('onecdev.importConfigurations');
      assert.strictEqual(failed.status, 'failed');
      assert.strictEqual(failed.error, reason);
      assert.ok(stand.configFileExists('Configuration.xml'), 'файлы проекта заменены неполной выгрузкой');
      assert.strictEqual(stand.getChangedConfigurations().length, 1, 'неполная выгрузка не маскируется как чистое состояние');
      assert.strictEqual(stand.tree.markCleanCalls.length, 0, 'команда не отмечает неполный импорт чистым');
      assert.ok(stand.errors.some((message) => message.includes('не завершено')));
      assert.strictEqual(stand.guard.isBusy, false);

      const retried = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations');
      assert.strictEqual(retried.status, 'done');
      assert.deepStrictEqual(stand.getChangedConfigurations(), []);
      assert.ok(stand.tree.markCleanCalls.some((roots) => roots.includes(stand.configRoot)));
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      deactivateStand(stand);
    }
  });

  test('сбой: ошибка выгрузки не меняет файлы проекта и не сбрасывает локальные изменения', async () => {
    const stand = activateStand(createProjectScenarioStand());
    try {
      stand.seedImported();
      const marker = '// локальная правка перед сбойным импортом';
      stand.editConfigFile(FORM_REL, `${stand.readConfigFile(FORM_REL)}\n${marker}\n`);
      assert.strictEqual(stand.getChangedConfigurations().length, 1);

      stand.importFaults.failNext = { reason: 'Ошибка импорта основной конфигурации: код 1' };
      const failed = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations');
      assert.strictEqual(failed.status, 'failed');
      assert.ok(stand.readConfigFile(FORM_REL).includes(marker), 'локальная правка не потеряна');
      assert.strictEqual(stand.getChangedConfigurations().length, 1);
      assert.ok(stand.errors.some((message) => message.includes('Ошибка импорта основной конфигурации')));
      assert.strictEqual(stand.guard.isBusy, false);

      const retried = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations');
      assert.strictEqual(retried.status, 'done');
      assert.ok(!stand.readConfigFile(FORM_REL).includes(marker), 'успешный импорт заменяет исходники выгрузкой');
      assert.deepStrictEqual(stand.getChangedConfigurations(), []);
    } finally {
      deactivateStand(stand);
    }
  });

  test('сбой: исключение внешнего процесса при обновлении сохраняет изменения и освобождает guard', async () => {
    const stand = activateStand(createProjectScenarioStand());
    try {
      stand.seedImported();
      stand.editConfigFile(FORM_REL, `${stand.readConfigFile(FORM_REL)}\n// правка перед исключением\n`);
      stand.updateFaults.throwNext = 'Конфигуратор упал с кодом 1';
      const failed = await vscode.commands.executeCommand<{ status?: string; error?: string }>('onecdev.updateChangedConfigurations');
      assert.strictEqual(failed.status, 'failed');
      assert.ok(failed.error?.includes('Конфигуратор упал с кодом 1'));
      assert.ok(stand.errors.some((message) => message.includes('Конфигуратор упал с кодом 1')));
      assert.strictEqual(stand.getChangedConfigurations().length, 1, 'изменения остались в проекте');
      assert.strictEqual(stand.guard.isBusy, false);
      assert.strictEqual(stand.database.snapshot, undefined);

      const retried = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
      assert.strictEqual(retried.status, 'done');
      assert.deepStrictEqual(stand.getChangedConfigurations(), []);
      assert.ok(stand.database.files.includes(FORM_REL));
    } finally {
      deactivateStand(stand);
    }
  });
});
