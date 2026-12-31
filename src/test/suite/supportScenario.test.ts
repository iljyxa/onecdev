import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SupportMode } from '../../infra/support/SupportInfoService';
import { registerExtensionCommands, type ExtensionCommandsDeps } from '../../ui/commands/ext/ExtensionCommands';
import { registerAddMetadataCommand } from '../../ui/commands/metadata/AddMetadataCommand';
import { registerRemoveMetadataCommand } from '../../ui/commands/metadata/RemoveMetadataCommand';
import { registerInitializeProjectCommand } from '../../ui/commands/project/InitializeProjectCommand';
import type { CommandServices } from '../../ui/commands/_shared';
import { CHANGES_FORBIDDEN_REASON, supportLockedReasonOf } from '../../ui/support/supportLockReason';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { CHANGES_FORBIDDEN_BIN_PATH } from './support/realConfigFixtures';
import {
  createProjectScenarioStand,
  DEFAULT_PROJECT_CONFIG_FIXTURE,
  type ProjectScenarioStand,
} from './support/scenario/ProjectScenarioStand';
import { installProjectScenarioWindowStubs } from './support/scenario/ProjectScenarioWindow';
import { runScenario } from './support/scenario/ScenarioRunner';

/**
 * Сценарная цепочка «поддержка» (issue #109, уровень 2): импорт конфигурации
 * на поддержке, запрет правки заблокированных объектов, разрешённая правка
 * снятого с поддержки объекта, замена `ParentConfigurations.bin` watcher-ом
 * на файл с запретом изменений и восстановление обычного режима.
 */

const LOCKED_REL = 'Catalogs/АвансовыйОтчетПрисоединенныеФайлы.xml';
const REMOVED_REL = 'Catalogs/Контрагенты.xml';
const EDITABLE_REL = 'Documents/ПриходТовара.xml';
const CONFIG_REL = 'Configuration.xml';
const NORMAL_BIN = path.join(DEFAULT_PROJECT_CONFIG_FIXTURE, 'Ext', 'ParentConfigurations.bin');

function addAttributeNode(ownerXmlPath: string): MetadataNode {
  return new MetadataNode(
    {
      label: 'Справочник',
      nodeKind: 'group-type',
      addMetadataTarget: {
        kind: 'child',
        ownerObjectXmlPath: ownerXmlPath,
        childTag: 'Attribute',
      },
    },
    vscode.TreeItemCollapsibleState.None
  );
}

function removeCatalogNode(xmlPath: string, label: string): MetadataNode {
  return new MetadataNode(
    {
      label,
      nodeKind: 'Catalog',
      xmlPath,
      canRemoveMetadata: true,
    },
    vscode.TreeItemCollapsibleState.None
  );
}

suite('Сценарии поддержки (issue #109, уровень 2)', () => {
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

  test('полная цепочка: импорт на поддержке → запреты → правка снятого объекта → запрет изменений → восстановление', async () => {
    const report = await runScenario({
      title: 'Поддержка: режимы и запреты правки',
      createState: () => activateStand(createProjectScenarioStand()),
      dispose: deactivateStand,
      steps: [
        {
          name: '1. Инициализация и импорт конфигурации на поддержке',
          async run() {
            await vscode.commands.executeCommand('onecdev.initializeProject');
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations');
            assert.strictEqual(outcome.status, 'done');
          },
          verify({ state, observe }) {
            const mode = (rel: string): SupportMode =>
              state.supportService.getSupportMode(path.join(state.configRoot, rel));
            assert.strictEqual(state.supportService.hasConfigData(path.join(state.configRoot, CONFIG_REL)), true);
            assert.strictEqual(mode(CONFIG_REL), SupportMode.Editable);
            assert.strictEqual(mode(EDITABLE_REL), SupportMode.Editable);
            assert.strictEqual(mode(LOCKED_REL), SupportMode.Locked);
            assert.strictEqual(mode(REMOVED_REL), SupportMode.Removed);
            assert.strictEqual(state.supportService.hasChangesForbidden(path.join(state.configRoot, CONFIG_REL)), false);
            assert.deepStrictEqual(state.getChangedConfigurations(), []);
            assert.strictEqual(state.guard.isBusy, false);
            observe('modes', { config: 'editable', editable: 'editable', locked: 'locked', removed: 'removed' });
          },
        },
        {
          name: '2. Добавление реквизита в заблокированный объект запрещено до ввода имени',
          async run({ state }) {
            const xmlPath = path.join(state.configRoot, LOCKED_REL);
            const before = fs.readFileSync(xmlPath);
            const dialogsBefore = state.dialogRequests.length;
            const refreshBefore = state.tree.refreshCount();
            const changedBefore = state.tree.markChangedCalls.length;
            state.dialogs.inputBox = () => 'ЗапрещённыйРеквизит';
            await vscode.commands.executeCommand('onecdev.addMetadata', addAttributeNode(xmlPath));
            assert.deepStrictEqual(
              state.errors,
              ['Добавление запрещено: объект находится на поддержке с запретом редактирования.']
            );
            assert.strictEqual(state.dialogRequests.length, dialogsBefore, 'имя не запрашивается у заблокированного объекта');
            assert.ok(before.equals(fs.readFileSync(xmlPath)), 'XML объекта не изменён');
            assert.strictEqual(state.tree.refreshCount(), refreshBefore);
            assert.strictEqual(state.tree.markChangedCalls.length, changedBefore);
            assert.strictEqual(state.guard.isBusy, false);
          },
        },
        {
          name: '3. Удаление заблокированного объекта запрещено до подтверждения',
          async run({ state }) {
            const xmlPath = path.join(state.configRoot, LOCKED_REL);
            const before = fs.readFileSync(xmlPath);
            const dialogsBefore = state.dialogRequests.length;
            state.dialogs.quickPick = () => ({ label: 'Удалить' });
            await vscode.commands.executeCommand('onecdev.removeMetadata', removeCatalogNode(xmlPath, 'АвансовыйОтчет'));
            assert.deepStrictEqual(
              state.errors,
              [
                'Добавление запрещено: объект находится на поддержке с запретом редактирования.',
                `Удаление запрещено: ${supportLockedReasonOf(false)}.`,
              ]
            );
            assert.strictEqual(state.dialogRequests.length, dialogsBefore, 'подтверждение не запрашивается');
            assert.ok(before.equals(fs.readFileSync(xmlPath)), 'XML объекта не изменён');
            assert.strictEqual(state.guard.isBusy, false);
          },
        },
        {
          name: '4. Добавление реквизита в снятый с поддержки объект разрешено',
          async run({ state, observe }) {
            const xmlPath = path.join(state.configRoot, REMOVED_REL);
            const dialogsBefore = state.dialogRequests.length;
            const refreshBefore = state.tree.refreshCount();
            state.dialogs.inputBox = () => 'СценарныйРеквизит';
            await vscode.commands.executeCommand('onecdev.addMetadata', addAttributeNode(xmlPath));
            assert.strictEqual(state.errors.length, 2, 'новых ошибок нет');
            assert.ok(state.infoMessages.some((message) => message.includes('"СценарныйРеквизит"')));
            assert.strictEqual(state.dialogRequests.length, dialogsBefore + 1);
            assert.ok(state.inputBoxRequests.at(-1)?.title?.includes('Добавить'));
            const xml = fs.readFileSync(xmlPath, 'utf-8');
            assert.ok(xml.includes('<Name>СценарныйРеквизит</Name>'));
            assert.ok(state.tree.refreshCount() > refreshBefore, 'дерево обновлено после добавления');
            assert.ok(state.tree.markChangedCalls.some((files) => files.includes(xmlPath)));
            assert.ok(state.tree.suppressCalls.some((files) => files.includes(xmlPath)));
            assert.strictEqual(state.supportService.getSupportMode(xmlPath), SupportMode.Removed);
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('changedCount', state.getChangedConfigurations()[0].changedFilesCount);
          },
        },
        {
          name: '5. Файл поддержки заменён на «изменения запрещены» — watcher перезагружает режимы',
          async run({ state, observe }) {
            fs.copyFileSync(CHANGES_FORBIDDEN_BIN_PATH, state.supportBinPath);
            const refreshBefore = state.tree.supportRefreshCount();
            state.notifySupportBinChanged();
            const configXml = path.join(state.configRoot, CONFIG_REL);
            await state.waitForSupport(() => state.supportService.hasChangesForbidden(configXml));
            assert.ok(state.tree.supportRefreshCount() > refreshBefore, 'дерево перерисовано после перезагрузки поддержки');
            assert.ok(state.log.some((line) => line.includes('[support]')));
            for (const rel of [CONFIG_REL, EDITABLE_REL, LOCKED_REL, REMOVED_REL]) {
              assert.strictEqual(
                state.supportService.getSupportMode(path.join(state.configRoot, rel)),
                SupportMode.Locked,
                `после запрета изменений ${rel} только для чтения`
              );
            }
            assert.strictEqual(state.getChangedConfigurations().length, 1, 'локальная правка не потеряна');
            assert.strictEqual(state.guard.isBusy, false);
            observe('supportRefreshCount', state.tree.supportRefreshCount());
          },
        },
        {
          name: '6. При запрете изменений команды блокируют и добавление, и удаление',
          async run({ state }) {
            const removedXmlPath = path.join(state.configRoot, REMOVED_REL);
            const editableXmlPath = path.join(state.configRoot, EDITABLE_REL);
            const removedBefore = fs.readFileSync(removedXmlPath);
            const editableBefore = fs.readFileSync(editableXmlPath);
            const dialogsBefore = state.dialogRequests.length;
            state.dialogs.inputBox = () => 'ЕщёРеквизит';
            state.dialogs.quickPick = () => ({ label: 'Удалить' });

            await vscode.commands.executeCommand('onecdev.addMetadata', addAttributeNode(removedXmlPath));
            await vscode.commands.executeCommand('onecdev.removeMetadata', removeCatalogNode(editableXmlPath, 'ПриходТовара'));

            assert.deepStrictEqual(state.errors.slice(-2), [
              `Добавление запрещено: ${CHANGES_FORBIDDEN_REASON}.`,
              `Удаление запрещено: ${CHANGES_FORBIDDEN_REASON}.`,
            ]);
            assert.strictEqual(state.dialogRequests.length, dialogsBefore, 'диалоги не открываются при запрете изменений');
            assert.ok(removedBefore.equals(fs.readFileSync(removedXmlPath)));
            assert.ok(editableBefore.equals(fs.readFileSync(editableXmlPath)));
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
          },
        },
        {
          name: '7. Возврат обычного файла поддержки восстанавливает режимы и разрешает правку',
          async run({ state, observe }) {
            fs.copyFileSync(NORMAL_BIN, state.supportBinPath);
            const refreshBefore = state.tree.supportRefreshCount();
            state.notifySupportBinChanged();
            const configXml = path.join(state.configRoot, CONFIG_REL);
            await state.waitForSupport(() => !state.supportService.hasChangesForbidden(configXml));
            assert.ok(state.tree.supportRefreshCount() > refreshBefore);
            assert.strictEqual(
              state.supportService.getSupportMode(path.join(state.configRoot, REMOVED_REL)),
              SupportMode.Removed
            );
            assert.strictEqual(
              state.supportService.getSupportMode(path.join(state.configRoot, LOCKED_REL)),
              SupportMode.Locked
            );

            const xmlPath = path.join(state.configRoot, REMOVED_REL);
            state.dialogs.inputBox = () => 'ВторойРеквизит';
            const errorsBefore = state.errors.length;
            await vscode.commands.executeCommand('onecdev.addMetadata', addAttributeNode(xmlPath));
            assert.strictEqual(state.errors.length, errorsBefore, 'новая правка разрешена');
            assert.ok(fs.readFileSync(xmlPath, 'utf-8').includes('<Name>ВторойРеквизит</Name>'));
            assert.strictEqual(state.getChangedConfigurations().length, 1);
            assert.strictEqual(state.guard.isBusy, false);
            observe('errorsTotal', state.errors.length);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.steps.length, 7);
  });

  test('сбой: нечитаемый ParentConfigurations.bin не теряет прежние режимы поддержки и восстанавливается после исправления', async () => {
    const stand = activateStand(createProjectScenarioStand());
    try {
      stand.seedImported();
      const removedXml = path.join(stand.configRoot, REMOVED_REL);
      assert.strictEqual(stand.supportService.getSupportMode(removedXml), SupportMode.Removed);
      const refreshBefore = stand.tree.supportRefreshCount();
      const logBefore = stand.log.length;

      fs.rmSync(stand.supportBinPath);
      fs.mkdirSync(stand.supportBinPath);
      stand.notifySupportBinChanged();
      await stand.waitForSupport(() => stand.log.length > logBefore);
      assert.strictEqual(stand.tree.supportRefreshCount(), refreshBefore, 'при ошибке чтения дерево не перерисовывается');
      assert.strictEqual(
        stand.supportService.getSupportMode(removedXml),
        SupportMode.Removed,
        'прежние данные поддержки сохранены'
      );
      assert.ok(stand.log.some((line) => line.includes('[support]')));

      fs.rmdirSync(stand.supportBinPath);
      fs.copyFileSync(NORMAL_BIN, stand.supportBinPath);
      stand.notifySupportBinChanged();
      await stand.waitForSupport(() => stand.tree.supportRefreshCount() > refreshBefore);
      assert.strictEqual(stand.supportService.getSupportMode(removedXml), SupportMode.Removed);
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      deactivateStand(stand);
    }
  });
});
