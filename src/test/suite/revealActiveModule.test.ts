import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveModuleNavigatorTarget } from '../../infra/fs/ModuleNavigatorTarget';
import { registerRevealActiveModuleCommand, revealActiveModule } from '../../ui/commands/search/RevealActiveModuleCommand';
import type { MetadataNode } from '../../ui/tree/TreeNode';
import { UniversalPanelViewProvider } from '../../ui/views/universal/UniversalPanelViewProvider';
import { createUniversalPanelFixture } from './support/universalPanelHarness';

const extensionRoot = path.resolve(__dirname, '../../../');
const fixtureRoot = path.join(extensionRoot, 'src/test/fixtures/cfe-interceptors');
const exampleRoot = path.join(extensionRoot, 'example/2.20/src/cf');

suite('Показ узла активного модуля', () => {
  test('выбирает объект и форму в соответствующей выгрузке с одинаковыми именами', async () => {
    const cf = exampleRoot;
    const cfe = path.join(fixtureRoot, 'cfe');
    const selections: (MetadataNode | undefined)[] = [];
    const fixture = createUniversalPanelFixture(undefined, (node) => { selections.push(node); }, [
      { kind: 'cf', rootPath: cf }, { kind: 'cfe', rootPath: cfe },
    ]);
    try {
      fixture.send({ type: 'ready' });
      const objectModule = 'Catalogs/Контрагенты/Ext/ObjectModule.bsl';
      const formModule = 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
      for (const [root, module, kind] of [
        [cf, objectModule, 'Catalog'],
        [cfe, objectModule, 'Catalog'],
        [cfe, formModule, 'Form'],
        [cf, formModule, 'Form'],
      ]) {
        const uri = vscode.Uri.file(path.join(root, module));
        const editor = await vscode.window.showTextDocument(uri);
        const cursor = new vscode.Position(0, 3);
        editor.selection = new vscode.Selection(cursor, cursor);
        assert.strictEqual(revealActiveModule(editor, fixture.treeProvider, fixture.provider), 'revealed');
        assert.strictEqual(selections.at(-1)?.nodeKind, kind);
        assert.strictEqual(selections.at(-1)?.xmlPath, path.join(root, 'Catalogs/Контрагенты.xml'));
        const message = fixture.postedMessages.at(-1) as { state: {
          selectedNodeId: string; revealNodeId: string; openNodeIds: string[];
        } };
        assert.ok(message.state.selectedNodeId);
        assert.strictEqual(message.state.revealNodeId, message.state.selectedNodeId);
        assert.ok(message.state.openNodeIds.includes(message.state.selectedNodeId.split('_').slice(0, -1).join('_')));
        assert.strictEqual(vscode.window.activeTextEditor, editor);
        assert.ok(editor.selection.active.isEqual(cursor));
      }
    } finally {
      fixture.dispose();
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('команда открывает скрытый навигатор, настройка и команда сохраняют активный редактор', async function () {
    this.timeout(15_000);
    const selections: (MetadataNode | undefined)[] = [];
    const fixture = createUniversalPanelFixture(undefined, (node) => { selections.push(node); });
    const subscriptions: vscode.Disposable[] = [];
    const config = vscode.workspace.getConfiguration('onecdev');
    const setting = 'navigator.autoReveal';
    const initial = config.inspect<boolean>(setting)?.globalValue;
    const global = vscode.ConfigurationTarget.Global;
    const openModule = (module: string) => vscode.window.showTextDocument(vscode.Uri.file(path.join(exampleRoot, module)));
    try {
      await config.update(setting, false, global);
      registerRevealActiveModuleCommand({ subscriptions }, fixture.treeProvider, fixture.provider);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('onecdev.revealActiveModule');
      const common = await openModule('CommonModules/ОбновлениеЦен/Ext/Module.bsl');
      assert.strictEqual(selections.length, 0);
      fixture.setVisible(false);
      await vscode.commands.executeCommand('workbench.action.closeSidebar');
      let onViewResolved: (view: vscode.WebviewView) => void = () => undefined;
      const viewResolved = new Promise<vscode.WebviewView>((resolve) => { onViewResolved = resolve; });
      subscriptions.push(vscode.window.registerWebviewViewProvider(UniversalPanelViewProvider.viewType, {
        resolveWebviewView: (view) => {
          fixture.provider.resolveWebviewView(view);
          onViewResolved(view);
        },
      }));
      await vscode.commands.executeCommand('onecdev.revealActiveModule');
      assert.strictEqual(selections.at(-1)?.textLabel, 'ОбновлениеЦен');
      assert.ok((await viewResolved).visible);
      assert.strictEqual(vscode.window.activeTextEditor, common);
      await vscode.commands.executeCommand('onecdev.revealActiveModule');
      assert.strictEqual(vscode.window.activeTextEditor, common);

      fixture.treeProvider.setSearchQuery('Контрагенты');
      await vscode.commands.executeCommand('onecdev.revealActiveModule');
      assert.strictEqual(fixture.treeProvider.getSearchQuery(), 'Контрагенты');
      fixture.treeProvider.setSearchQuery('');
      await openModule('Configuration.xml');
      await vscode.commands.executeCommand('onecdev.revealActiveModule');
      assert.strictEqual(selections.at(-1)?.textLabel, 'ОбновлениеЦен');

      const form = await openModule('Catalogs/РолиКонтактныхЛиц/Forms/ФормаЭлемента/Ext/Form/Module.bsl');
      assert.strictEqual(selections.at(-1)?.textLabel, 'ОбновлениеЦен');
      await config.update(setting, true, global);
      assert.strictEqual(selections.at(-1)?.textLabel, 'ФормаЭлемента');
      assert.strictEqual(vscode.window.activeTextEditor, form);

      const command = await openModule('Catalogs/Контрагенты/Commands/Покупатели/Ext/CommandModule.bsl');
      assert.strictEqual(selections.at(-1)?.nodeKind, 'Command');
      assert.strictEqual(vscode.window.activeTextEditor, command);

      const session = await openModule('Ext/SessionModule.bsl');
      assert.strictEqual(selections.at(-1)?.nodeKind, 'configuration');
      assert.strictEqual(vscode.window.activeTextEditor, session);

      const document = await openModule('Documents/АвансовыйОтчет/Ext/ObjectModule.bsl');
      assert.strictEqual(selections.at(-1)?.textLabel, 'АвансовыйОтчет');
      assert.strictEqual(vscode.window.activeTextEditor, document);
    } finally {
      for (const subscription of subscriptions) {subscription.dispose();}
      fixture.dispose();
      await config.update(setting, initial, global);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('откладывает прокрутку до готовности и показа скрытого навигатора', () => {
    const fixture = createUniversalPanelFixture();
    try {
      fixture.setVisible(false);
      assert.strictEqual(fixture.provider.revealNode((node) => node.textLabel === 'НесуществующийМодуль', exampleRoot), 'missing');
      assert.strictEqual(fixture.provider.revealNode((node) => node.textLabel === 'ОбновлениеЦен', exampleRoot), 'revealed');
      assert.strictEqual(fixture.postedMessages.length, 0);
      fixture.setVisible(true);
      assert.strictEqual(fixture.postedMessages.length, 0);
      fixture.send({ type: 'ready' });
      const firstState = fixture.postedMessages.at(-1) as { state: { revealNodeId?: string } };
      assert.ok(firstState.state.revealNodeId);

      fixture.setVisible(false);
      assert.strictEqual(fixture.provider.revealNode((node) => node.textLabel === 'РаботаСКонтрагентами', exampleRoot), 'revealed');
      assert.strictEqual(fixture.postedMessages.length, 1);
      fixture.setVisible(true);
      const nextState = fixture.postedMessages.at(-1) as { state: { revealNodeId?: string } };
      assert.ok(nextState.state.revealNodeId);
      assert.notStrictEqual(nextState.state.revealNodeId, firstState.state.revealNodeId);
    } finally {
      fixture.dispose();
    }
  });

  test('учитывает вложенный корень и распознаёт только модули объектов выгрузки', () => {
    const cfe = path.join(fixtureRoot, 'cfe');
    const entries = [{ kind: 'cf', rootPath: fixtureRoot }, { kind: 'cfe', rootPath: cfe }] as const;
    const session = resolveModuleNavigatorTarget(entries, path.join(cfe, 'Ext/SessionModule.bsl'));
    assert.strictEqual(session?.rootPath, cfe);
    assert.strictEqual(session.kind, 'extension');
    assert.strictEqual(resolveModuleNavigatorTarget(entries, path.join(cfe, 'Scripts/Tool.bsl')), undefined);
    assert.strictEqual(resolveModuleNavigatorTarget(entries, path.join(cfe, 'Catalogs/Удалённый/Ext/ObjectModule.bsl')), undefined);
  });

  test('учитывает регистр пути модуля и имени формы по правилам платформы', () => {
    const entries = [{ kind: 'cf', rootPath: exampleRoot }] as const;
    const mixedCase = 'catalogs/Контрагенты/forms/формаэлемента/ext/form/module.bsl';
    assert.strictEqual(resolveModuleNavigatorTarget(entries, path.join(exampleRoot, mixedCase), 'linux'), undefined);
    const module = path.join(path.dirname(exampleRoot), 'CF', mixedCase);
    for (const platform of ['win32', 'darwin'] as const) {
      const result = resolveModuleNavigatorTarget(entries, module, platform);
      assert.ok(result);
      assert.strictEqual(result.kind, 'Form');
      assert.ok(result.matchesNode(path.join(exampleRoot, 'Catalogs/Контрагенты.xml'), 'ФормаЭлемента'));
      assert.ok(!result.matchesNode(path.join(exampleRoot, 'Catalogs/Контрагенты.xml'), 'ДругаяФорма'));
    }
  });

  test('полный снимок при выделении отменяет оставшиеся порции дочерних узлов', async function () {
    this.timeout(10_000);
    const fixture = createUniversalPanelFixture();
    try {
      const group = fixture.treeProvider.findNode((node) => node.nodeKind === 'Catalog' && !node.xmlPath, exampleRoot);
      assert.ok(group);
      const objects = fixture.treeProvider.getChildren(group);
      group.replaceChildren([...objects, ...objects, ...objects], vscode.TreeItemCollapsibleState.Collapsed);
      const root = fixture.rootNodes.find((node) => node.kind === 'configuration');
      assert.ok(root);
      const groupDto = (await fixture.loadChildren(root.id)).find((node) => node.kind === 'Catalog');
      assert.ok(groupDto);
      fixture.send({ type: 'ready' });
      fixture.sendRequest('loadChildren', { nodeId: groupDto.id });
      const chunk = fixture.postedMessages.at(-1) as { type: string; done?: boolean };
      assert.strictEqual(chunk.type, 'childrenLoaded');
      assert.strictEqual(chunk.done, false);
      assert.strictEqual(fixture.provider.revealNode((node) => node.textLabel === 'ОбновлениеЦен', exampleRoot), 'revealed');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.strictEqual((fixture.postedMessages.at(-1) as { type: string }).type, 'state');
    } finally {
      fixture.dispose();
    }
  });

  test('учитывает поиск и сообщает об отсутствии узла для чужого файла', async () => {
    const selections: (MetadataNode | undefined)[] = [];
    const fixture = createUniversalPanelFixture(undefined, (node) => { selections.push(node); });
    try {
      const editor = await vscode.window.showTextDocument(vscode.Uri.file(
        path.join(exampleRoot, 'CommonModules/ОбновлениеЦен/Ext/Module.bsl'),
      ));
      fixture.treeProvider.setSearchQuery('Контрагенты');
      assert.strictEqual(revealActiveModule(editor, fixture.treeProvider, fixture.provider), 'filtered');
      assert.strictEqual(fixture.treeProvider.getSearchQuery(), 'Контрагенты');
      fixture.treeProvider.setSearchQuery('ОбновлениеЦен');
      assert.strictEqual(revealActiveModule(editor, fixture.treeProvider, fixture.provider), 'revealed');
      assert.strictEqual(selections.at(-1)?.textLabel, 'ОбновлениеЦен');
      fixture.treeProvider.setSearchQuery('');
      await fixture.toggleWorkingSetFilter();
      assert.strictEqual(revealActiveModule(editor, fixture.treeProvider, fixture.provider), 'filtered');

      const foreign = await vscode.window.showTextDocument(vscode.Uri.file(
        path.join(fixtureRoot, 'cf/Catalogs/Контрагенты/Ext/ObjectModule.bsl'),
      ));
      assert.strictEqual(revealActiveModule(foreign, fixture.treeProvider, fixture.provider), 'missing');
      assert.strictEqual(revealActiveModule(undefined, fixture.treeProvider, fixture.provider), 'missing');
    } finally {
      fixture.dispose();
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });
});
