import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { computeFileHash } from '../../infra/cache/HashCache';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import { registerExtensionCommands, type ExtensionCommandsDeps } from '../../ui/commands/ext/ExtensionCommands';
import { registerAddMetadataCommand } from '../../ui/commands/metadata/AddMetadataCommand';
import { registerRemoveMetadataCommand } from '../../ui/commands/metadata/RemoveMetadataCommand';
import { registerInitializeProjectCommand } from '../../ui/commands/project/InitializeProjectCommand';
import type { CommandServices } from '../../ui/commands/_shared';
import { MetadataNode } from '../../ui/tree/TreeNode';
import {
  createProjectScenarioStand,
  type ProjectScenarioStand,
} from './support/scenario/ProjectScenarioStand';
import { installProjectScenarioWindowStubs } from './support/scenario/ProjectScenarioWindow';
import { runScenario } from './support/scenario/ScenarioRunner';

/**
 * Сценарная цепочка «создание и удаление метаданных с последующей загрузкой»
 * (issue #109, уровень 2): команды добавления/удаления меняют XML и кэш,
 * `updateChangedConfigurations` загружает изменения в базу, сбой загрузки не
 * сбрасывает изменения, повторная загрузка фиксирует удаление.
 */

const CATALOG = 'СценарныйСправочник';
const CATALOG_XML_REL = `Catalogs/${CATALOG}.xml`;
const CATALOG_MODULE_REL = `Catalogs/${CATALOG}/Ext/ObjectModule.bsl`;
const CONFIG_REL = 'Configuration.xml';

function addRootCatalogNode(configRoot: string): MetadataNode {
  return new MetadataNode(
    {
      label: 'Справочники',
      nodeKind: 'group-type',
      addMetadataTarget: {
        kind: 'root',
        configRoot,
        configKind: 'cf',
        targetKind: 'Catalog',
      },
    },
    vscode.TreeItemCollapsibleState.None
  );
}

function addAttributeNode(ownerObjectXmlPath: string): MetadataNode {
  return new MetadataNode(
    {
      label: CATALOG,
      nodeKind: 'group-type',
      addMetadataTarget: {
        kind: 'child',
        ownerObjectXmlPath,
        childTag: 'Attribute',
      },
    },
    vscode.TreeItemCollapsibleState.None
  );
}

function removeCatalogNode(xmlPath: string): MetadataNode {
  return new MetadataNode(
    {
      label: CATALOG,
      nodeKind: 'Catalog',
      xmlPath,
      canRemoveMetadata: true,
    },
    vscode.TreeItemCollapsibleState.None
  );
}

suite('Сценарии метаданных и загрузки в базу (issue #109, уровень 2)', () => {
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
    registerAddMetadataCommand(context, servicesProxy);
    registerRemoveMetadataCommand(context, servicesProxy);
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

  test('полная цепочка: создание справочника и реквизита → загрузка → удаление → сбой и повтор загрузки', async () => {
    const report = await runScenario({
      title: 'Метаданные: создание, удаление и загрузка в базу',
      createState: () => activateStand(createProjectScenarioStand()),
      dispose: deactivateStand,
      steps: [
        {
          name: '1. Инициализация проекта и импорт конфигурации',
          async run() {
            await vscode.commands.executeCommand('onecdev.initializeProject');
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations');
            assert.strictEqual(outcome.status, 'done');
          },
          verify({ state }) {
            assert.ok(state.configFileExists(CONFIG_REL));
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.strictEqual(state.guard.isBusy, false);
          },
        },
        {
          name: '2. Создание справочника через команду добавления метаданных',
          async run({ state, observe }) {
            const refreshBefore = state.tree.refreshCount();
            const actionsBefore = state.tree.actionsRefreshCount();
            state.dialogs.inputBox = () => CATALOG;
            await vscode.commands.executeCommand('onecdev.addMetadata', addRootCatalogNode(state.configRoot));
            assert.ok(state.infoMessages.some((message) => message === `Метаданные "${CATALOG}" добавлены.`));
            assert.ok(state.configFileExists(CATALOG_XML_REL));
            assert.ok(state.configFileExists(CATALOG_MODULE_REL));
            assert.ok(state.readConfigFile(CONFIG_REL).includes(`<Catalog>${CATALOG}</Catalog>`));
            assert.ok(state.tree.refreshCount() > refreshBefore, 'дерево обновлено после добавления');
            assert.ok(state.tree.actionsRefreshCount() > actionsBefore);
            assert.ok(state.tree.markChangedCalls.some((files) => files.includes(path.join(state.configRoot, CATALOG_XML_REL))));
            assert.ok(state.tree.suppressCalls.some((files) => files.includes(path.join(state.configRoot, CATALOG_XML_REL))));
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, '.onecdev', 'meta')), 'кэш метаданных обновлён');
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('changedCount', state.getChangedConfigurations()[0].changedFilesCount);
          },
        },
        {
          name: '3. Добавление реквизита в созданный справочник',
          async run({ state, observe }) {
            const ownerXml = path.join(state.configRoot, CATALOG_XML_REL);
            state.dialogs.inputBox = () => 'КодСценария';
            await vscode.commands.executeCommand('onecdev.addMetadata', addAttributeNode(ownerXml));
            assert.ok(state.infoMessages.some((message) => message === 'Метаданные "КодСценария" добавлены.'));
            const xml = fs.readFileSync(ownerXml, 'utf-8');
            assert.ok(xml.includes('<Name>КодСценария</Name>'));
            assert.ok(xml.includes('<Attribute uuid='));
            assert.ok(state.tree.markChangedCalls.some((files) => files.includes(ownerXml)));
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('inputBoxTitles', state.inputBoxRequests.map((options) => options.title));
          },
        },
        {
          name: '4. Загрузка созданных метаданных в базу',
          async run({ state, observe }) {
            const outcome = await vscode.commands.executeCommand<{ status?: string; completed?: string[] }>(
              'onecdev.updateChangedConfigurations'
            );
            assert.strictEqual(outcome.status, 'done');
            assert.deepStrictEqual(outcome.completed, ['ТорговыйУчет']);
            assert.strictEqual(state.updateCalls.length, 1);
            const applied = state.updateCalls[0];
            for (const rel of [CATALOG_XML_REL, CATALOG_MODULE_REL, CONFIG_REL]) {
              assert.ok(applied.changedFiles.includes(rel), `в базу ушёл файл ${rel}: ${JSON.stringify(applied.changedFiles)}`);
            }
            const snapshot = state.database.snapshot;
            assert.ok(snapshot);
            assert.strictEqual(
              snapshot.files[CATALOG_XML_REL],
              computeFileHash(path.join(state.configRoot, CATALOG_XML_REL)),
              'снимок базы совпадает с XML справочника'
            );
            assert.strictEqual(
              snapshot.files[CATALOG_MODULE_REL],
              computeFileHash(path.join(state.configRoot, CATALOG_MODULE_REL))
            );
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.ok(state.tree.markCleanCalls.some((roots) => roots.includes(state.configRoot)));
            assert.strictEqual(state.errors.length, 0);
            assert.strictEqual(state.guard.isBusy, false);
            observe('appliedFiles', applied.changedFiles);
          },
        },
        {
          name: '5. Удаление созданного справочника через команду с подтверждением',
          async run({ state, observe }) {
            const xmlPath = path.join(state.configRoot, CATALOG_XML_REL);
            const refreshBefore = state.tree.refreshCount();
            const propertiesBefore = state.tree.propertiesRemovedCalls();
            const subsystemBefore = state.tree.subsystemRemovedCalls();
            state.dialogs.quickPick = (items) => items.find((item) => item.label === 'Удалить');
            await vscode.commands.executeCommand('onecdev.removeMetadata', removeCatalogNode(xmlPath));
            assert.ok(state.infoMessages.some((message) => message === `Метаданные "${CATALOG}" удалены.`));
            assert.ok(state.quickPickRequests.at(-1)?.some((item) => item.label === 'Удалить'), 'подтверждение запрошено');
            assert.strictEqual(state.configFileExists(CATALOG_XML_REL), false);
            assert.strictEqual(fs.existsSync(path.join(state.configRoot, 'Catalogs', CATALOG)), false);
            assert.ok(!state.readConfigFile(CONFIG_REL).includes(`<Catalog>${CATALOG}</Catalog>`));
            assert.ok(state.tree.refreshCount() > refreshBefore, 'дерево обновлено после удаления');
            assert.strictEqual(state.tree.propertiesRemovedCalls(), propertiesBefore + 1);
            assert.strictEqual(state.tree.subsystemRemovedCalls(), subsystemBefore + 1);
            assert.ok(state.tree.markChangedCalls.some((files) => files.includes(path.join(state.configRoot, CONFIG_REL))));
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('quickPickLabels', state.quickPickRequests.at(-1)?.map((item) => item.label));
          },
        },
        {
          name: '6. Сбой загрузки удаления: в базе остаётся прежняя версия, изменения в проекте сохранены',
          async run({ state, observe }) {
            const cleanBefore = state.tree.markCleanCalls.filter((roots) => roots.length > 0).length;
            state.updateFaults.failNext = true;
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
            assert.strictEqual(outcome.status, 'failed');
            assert.strictEqual(state.updateCalls.length, 2);
            const attempted = state.updateCalls[1];
            assert.ok(attempted.changedFiles.includes(CATALOG_XML_REL), 'попытка удаления содержит удалённый XML');
            assert.ok(attempted.changedFiles.includes(CATALOG_MODULE_REL), 'попытка удаления содержит удалённый модуль');
            assert.ok(state.database.snapshot?.files[CATALOG_XML_REL], 'в базе осталась загруженная ранее версия');
            assert.strictEqual(state.getChangedConfigurations().length, 1, 'проект остаётся изменённым');
            assert.strictEqual(
              state.tree.markCleanCalls.filter((roots) => roots.length > 0).length,
              cleanBefore,
              'неудачная загрузка не отмечает проект чистым'
            );
            assert.ok(state.errors.some((message) => message.includes('Ошибка обновления конфигурации')));
            assert.strictEqual(state.guard.isBusy, false);
            observe('deletedFiles', attempted.changedFiles);
          },
        },
        {
          name: '7. Повторная загрузка удаления в базу',
          async run({ state, observe }) {
            const outcome = await vscode.commands.executeCommand<{ status?: string; completed?: string[] }>(
              'onecdev.updateChangedConfigurations'
            );
            assert.strictEqual(outcome.status, 'done');
            assert.deepStrictEqual(outcome.completed, ['ТорговыйУчет']);
            assert.strictEqual(state.updateCalls.length, 3);
            assert.strictEqual(state.database.snapshot?.files[CATALOG_XML_REL], undefined, 'удалённый XML ушёл из базы');
            assert.strictEqual(state.database.snapshot?.files[CATALOG_MODULE_REL], undefined, 'удалённый модуль ушёл из базы');
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.strictEqual(state.guard.isBusy, false);
            observe('databaseFiles', state.database.files.filter((file) => file.includes(CATALOG)));
          },
        },
        {
          name: '8. Повторная загрузка без изменений ничего не отправляет в базу',
          async run({ state }) {
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
            assert.strictEqual(outcome.status, 'no-changes');
            assert.strictEqual(state.updateCalls.length, 3);
            assert.strictEqual(state.guard.isBusy, false);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.steps.length, 8);
  });

  test('сбой ФС (EPERM на удалении каталога объекта): справочник снят с учёта, предупреждение в журнале, загрузка проходит', async () => {
    let failDirectory: string | undefined;
    const stand = activateStand(createProjectScenarioStand({
      removeTree: (targetPath: string) => {
        if (failDirectory && path.resolve(targetPath) === path.resolve(failDirectory)) {
          const error = new Error(`EPERM: simulated failure on ${targetPath}`) as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        removePathWithRetries(targetPath);
      },
    }));
    try {
      stand.seedImported();
      stand.dialogs.inputBox = () => CATALOG;
      await vscode.commands.executeCommand('onecdev.addMetadata', addRootCatalogNode(stand.configRoot));
      assert.ok(stand.configFileExists(CATALOG_XML_REL));
      assert.ok(stand.configFileExists(CATALOG_MODULE_REL));

      const moduleDir = path.join(stand.configRoot, 'Catalogs', CATALOG);
      failDirectory = moduleDir;
      const xmlPath = path.join(stand.configRoot, CATALOG_XML_REL);
      stand.dialogs.quickPick = (items) => items.find((item) => item.label === 'Удалить');
      await vscode.commands.executeCommand('onecdev.removeMetadata', removeCatalogNode(xmlPath));

      assert.strictEqual(stand.configFileExists(CATALOG_XML_REL), false, 'XML объекта удалён');
      assert.ok(!stand.readConfigFile(CONFIG_REL).includes(`<Catalog>${CATALOG}</Catalog>`), 'объект снят с учёта');
      assert.ok(fs.existsSync(moduleDir), 'каталог объекта остался из-за EPERM');
      assert.ok(
        stand.log.some((line) => line.includes('[remove-metadata][warn]') && line.includes('EPERM')),
        'подробность сбоя удаления записана в журнал'
      );
      assert.ok(stand.infoMessages.some((message) => message === `Метаданные "${CATALOG}" удалены.`));
      assert.strictEqual(stand.getChangedConfigurations().length, 1);
      assert.strictEqual(stand.guard.isBusy, false);

      const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.updateChangedConfigurations');
      assert.strictEqual(outcome.status, 'done');
      assert.strictEqual(stand.database.snapshot?.files[CATALOG_XML_REL], undefined);
      assert.deepStrictEqual(stand.getChangedConfigurations(), []);
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      failDirectory = undefined;
      deactivateStand(stand);
    }
  });
});
