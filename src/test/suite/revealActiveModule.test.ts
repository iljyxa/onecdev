import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveModuleNavigatorTarget } from '../../infra/fs/ModuleNavigatorTarget';
import { registerRevealActiveModuleCommand, revealActiveModule } from '../../ui/commands/search/RevealActiveModuleCommand';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { UniversalPanelViewProvider } from '../../ui/views/universal/UniversalPanelViewProvider';
import { createUniversalPanelFixture } from './support/universalPanelHarness';

const extensionRoot = path.resolve(__dirname, '../../../');
const fixtureRoot = path.join(extensionRoot, 'src/test/fixtures/cfe-interceptors');
const exampleRoot = path.join(extensionRoot, 'example/2.20/src/cf');

interface NodeDtoLike {
  readonly label: string;
  readonly kind?: string;
  readonly icon?: { readonly kind: string; readonly lightUri?: string; readonly darkUri?: string };
  readonly actions?: readonly { readonly command: string }[];
  readonly stateIcons?: readonly unknown[];
  readonly children?: readonly NodeDtoLike[];
}

function findDto(nodes: readonly NodeDtoLike[], label: string, kind?: string): NodeDtoLike | undefined {
  for (const node of nodes) {
    if (node.label === label && (kind === undefined || node.kind === kind)) {
      return node;
    }
    const found = node.children ? findDto(node.children, label, kind) : undefined;
    if (found) {
      return found;
    }
  }
  return undefined;
}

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
        assert.ok(message.state.openNodeIds.includes(message.state.selectedNodeId.split('/').slice(0, -1).join('/')));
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

  test('находит узел по каноническому XML-пути: CF, CFE, форма, команда и фильтр корня', () => {
    const fixture = createUniversalPanelFixture();
    try {
      const tree = fixture.treeProvider;
      const entries = tree.getEntries();
      const cfRoot = entries.find((entry) => entry.kind === 'cf')?.rootPath;
      const cfeRoot = entries.find((entry) => entry.kind === 'cfe')?.rootPath;
      assert.ok(cfRoot && cfeRoot);
      const catalogXml = path.join(cfRoot, 'Catalogs/Контрагенты.xml');

      assert.strictEqual(tree.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Catalog' }, cfRoot)?.textLabel, 'Контрагенты');
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Form', label: 'ФормаЭлемента', ownerNodeKind: 'Catalog' }, cfRoot)?.nodeKind,
        'Form',
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Command', label: 'Покупатели', ownerNodeKind: 'Catalog' }, cfRoot)?.nodeKind,
        'Command',
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: path.join(cfeRoot, 'Configuration.xml'), nodeKind: 'extension' }, cfeRoot)?.nodeKind,
        'extension',
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: path.join(cfRoot, 'Configuration.xml'), nodeKind: 'configuration' }, cfRoot)?.nodeKind,
        'configuration',
      );
      assert.strictEqual(tree.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Catalog' }, path.join(cfRoot, 'missing')), undefined);
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Form', label: 'НетТакой', ownerNodeKind: 'Catalog' }, cfRoot),
        undefined,
      );
    } finally {
      fixture.dispose();
    }
  });

  test('не обходит посторонние объекты и переиспользует DTO при повторном показе', () => {
    const fixture = createUniversalPanelFixture();
    try {
      const allNodes: MetadataNode[] = [];
      const collect = (nodes: readonly MetadataNode[]): void => {
        for (const node of nodes) {
          allNodes.push(node);
          const children = node.childrenLoader?.();
          if (children) {collect(children);}
        }
      };
      collect(fixture.treeProvider.getAutomationRoots());
      const loadedNodes: MetadataNode[] = [];
      for (const node of allNodes) {
        const loader = node.model.childrenLoader;
        if (!loader) {continue;}
        node.model.childrenLoader = () => {
          loadedNodes.push(node);
          return loader();
        };
      }
      let treeItemBuilds = 0;
      const originalGetTreeItem = fixture.treeProvider.getTreeItem.bind(fixture.treeProvider);
      fixture.treeProvider.getTreeItem = (node) => {
        treeItemBuilds += 1;
        return originalGetTreeItem(node);
      };
      const nestedObjectLoads = (): MetadataNode[] => loadedNodes.filter(
        (node) => node.xmlPath !== undefined && node.nodeKind !== 'configuration' && node.nodeKind !== 'extension',
      );
      const catalogXml = path.join(exampleRoot, 'Catalogs/Контрагенты.xml');

      fixture.send({ type: 'ready' });
      loadedNodes.length = 0;
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      assert.deepStrictEqual(nestedObjectLoads(), []);

      const buildsAfterFirstReveal = treeItemBuilds;
      loadedNodes.length = 0;
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      assert.strictEqual(treeItemBuilds, buildsAfterFirstReveal, 'повторный показ не должен пересобирать DTO уже открытых узлов');
      assert.deepStrictEqual(nestedObjectLoads(), []);

      loadedNodes.length = 0;
      assert.strictEqual(
        fixture.provider.revealNodeByLookup(
          { xmlPath: catalogXml, nodeKind: 'Form', label: 'ФормаЭлемента', ownerNodeKind: 'Catalog' },
          exampleRoot,
        ),
        'revealed',
      );
      const ownerLoads = nestedObjectLoads();
      assert.ok(ownerLoads.length >= 1, 'для поиска формы нужен владелец, но не посторонние объекты');
      assert.ok(ownerLoads.every((node) => node.nodeKind === 'Catalog' && node.xmlPath === catalogXml));
    } finally {
      fixture.dispose();
    }
  });

  test('сбрасывает кэш DTO при обновлении декораций и пересоздании webview', () => {
    const fixture = createUniversalPanelFixture();
    try {
      fixture.send({ type: 'ready' });
      let treeItemBuilds = 0;
      const originalGetTreeItem = fixture.treeProvider.getTreeItem.bind(fixture.treeProvider);
      fixture.treeProvider.getTreeItem = (node) => {
        treeItemBuilds += 1;
        return originalGetTreeItem(node);
      };
      const catalogXml = path.join(exampleRoot, 'Catalogs/Контрагенты.xml');
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      const latestRootNodes = (): readonly NodeDtoLike[] => (
        fixture.postedMessages.at(-1) as { state: { rootNodes: readonly NodeDtoLike[] } }
      ).state.rootNodes;
      const afterReveal = treeItemBuilds;
      assert.ok(findDto(latestRootNodes(), 'Контрагенты', 'Catalog'));

      const targetNode = fixture.treeProvider.findNodeByXmlPath({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot);
      assert.ok(targetNode);
      let previousBuilds = afterReveal;
      targetNode.contextValue = 'Catalog-hasXml-repoConnected';
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      assert.ok(treeItemBuilds > previousBuilds, 'изменение contextValue должно инвалидировать DTO');
      const mutatedContextDto = findDto(latestRootNodes(), 'Контрагенты', 'Catalog');
      assert.ok(mutatedContextDto?.actions?.some((action) => action.command === 'onecdev.repository.commit'));
      previousBuilds = treeItemBuilds;

      targetNode.repositoryLock = { state: 'own', user: 'Тест' };
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      assert.ok(treeItemBuilds > previousBuilds, 'изменение захвата должно инвалидировать DTO');
      assert.ok((findDto(latestRootNodes(), 'Контрагенты', 'Catalog')?.stateIcons?.length ?? 0) > 0);
      previousBuilds = treeItemBuilds;

      targetNode.repositoryRemovalRestricted = true;
      assert.strictEqual(fixture.provider.revealNodeByLookup({ xmlPath: catalogXml, nodeKind: 'Catalog' }, exampleRoot), 'revealed');
      assert.ok(treeItemBuilds > previousBuilds, 'изменение ограничения удаления должно инвалидировать DTO');
      previousBuilds = treeItemBuilds;

      fixture.treeProvider.refreshDecorations();
      assert.ok(treeItemBuilds > previousBuilds, 'refreshDecorations должен пересобрать DTO с новыми декорациями');
      previousBuilds = treeItemBuilds;

      targetNode.contextValue = 'Catalog-hasXml-support3';
      fixture.provider.refresh();
      assert.ok(treeItemBuilds > previousBuilds, 'явный refresh должен пересобрать DTO');
      const refreshedDto = findDto(latestRootNodes(), 'Контрагенты', 'Catalog');
      assert.ok(!refreshedDto?.actions?.some((action) => action.command === 'onecdev.repository.commit'));

      const messageEmitter = new vscode.EventEmitter<unknown>();
      const visibilityEmitter = new vscode.EventEmitter<void>();
      const disposeEmitter = new vscode.EventEmitter<void>();
      try {
        const webview = {
          options: {},
          html: '',
          cspSource: 'vscode-webview://recreated',
          onDidReceiveMessage: messageEmitter.event,
          postMessage: () => Promise.resolve(true),
          asWebviewUri: (uri: vscode.Uri) =>
            vscode.Uri.parse(`vscode-webview://recreated/${encodeURIComponent(uri.toString())}`),
        };
        fixture.provider.resolveWebviewView({
          webview,
          visible: true,
          onDidChangeVisibility: visibilityEmitter.event,
          onDidDispose: disposeEmitter.event,
        } as unknown as vscode.WebviewView);

        const match = /<script[^>]*id="onecdev-initial-state"[^>]*>([\s\S]*?)<\/script>/.exec(webview.html);
        assert.ok(match);
        const initial = JSON.parse(match[1]) as { state: { rootNodes: readonly NodeDtoLike[] } };
        const rootIcon = initial.state.rootNodes[0]?.icon;
        assert.ok(
          rootIcon?.lightUri?.startsWith('vscode-webview://recreated/'),
          `иконка должна использовать URI нового webview: ${String(rootIcon?.lightUri)}`,
        );
        assert.ok(rootIcon?.darkUri?.startsWith('vscode-webview://recreated/'));
      } finally {
        messageEmitter.dispose();
        visibilityEmitter.dispose();
        disposeEmitter.dispose();
      }
    } finally {
      fixture.dispose();
    }
  });

  test('находит узлы по XML-пути при несовпадении метки и во вложенных подсистемах', () => {
    const tree = new MetadataTreeProvider([], vscode.Uri.file(extensionRoot), extensionRoot);
    try {
      const create = (
        label: string,
        nodeKind: MetadataNode['nodeKind'],
        options: { xmlPath?: string; children?: MetadataNode[]; ownerXmlPath?: string } = {},
      ): MetadataNode => {
        const children = options.children;
        return new MetadataNode({
          label,
          nodeKind,
          xmlPath: options.xmlPath,
          metaContext: options.ownerXmlPath
            ? { rootMetaKind: 'Catalog', ownerObjectXmlPath: options.ownerXmlPath }
            : undefined,
          childrenLoader: children ? () => children : undefined,
        }, children ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      };

      const form = create('ФормаA', 'Form', { xmlPath: '/cf/Catalogs/A.xml', ownerXmlPath: '/cf/Catalogs/A.xml' });
      const directForm = create('ПрямаяФорма', 'Form', { xmlPath: '/cf/Catalogs/A.xml', ownerXmlPath: '/cf/Catalogs/A.xml' });
      const formsGroup = create('Формы', 'group-type', { children: [form] });
      const catalogA = create('ДругоеИмя', 'Catalog', {
        xmlPath: '/cf/Catalogs/A.xml',
        children: [directForm, formsGroup],
      });
      const catalogB = create('B', 'Catalog', { xmlPath: '/cf/Catalogs/B.xml' });
      const catalogC = create('A', 'Catalog', { xmlPath: '/cf/Catalogs/C.xml' });
      const catalogsGroup = create('Справочники', 'group-type', { children: [catalogA, catalogB, catalogC] });
      const nestedSubsystem = create('Вложенная', 'Subsystem', {
        xmlPath: '/cf/Subsystems/Верхняя/Subsystems/Вложенная.xml',
      });
      const topSubsystem = create('Верхняя', 'Subsystem', {
        xmlPath: '/cf/Subsystems/Верхняя/Верхняя.xml',
        children: [nestedSubsystem],
      });
      const subsystemsGroup = create('Подсистемы', 'group-type', { children: [topSubsystem] });
      const commonGroup = create('Общие', 'group-common', { children: [subsystemsGroup] });
      const emptyGroup = create('Пустая группа', 'group-type');
      const root = create('Конфигурация', 'configuration', {
        xmlPath: '/cf/Configuration.xml',
        children: [emptyGroup, commonGroup, catalogsGroup],
      });
      const extensionCatalog = create('Расш', 'Catalog', { xmlPath: '/cfe/Catalogs/Расш.xml' });
      const extensionGroup = create('Справочники', 'group-type', { children: [extensionCatalog] });
      const extensionRoot = create('Расширение', 'extension', {
        xmlPath: '/cfe/Configuration.xml',
        children: [extensionGroup],
      });
      const emptyRoot = create('Пустое расширение', 'extension');
      (tree as unknown as { roots: MetadataNode[] }).roots = [root, extensionRoot, emptyRoot];

      assert.strictEqual(tree.findNodeByXmlPath({ xmlPath: '/cf/Catalogs/A.xml', nodeKind: 'Catalog' }), catalogA);
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: '/cf/Catalogs/B.xml', nodeKind: 'Catalog', label: 'НеB' }),
        undefined,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: '/cf/Catalogs/A.xml', nodeKind: 'Form', label: 'ПрямаяФорма', ownerNodeKind: 'Catalog' }),
        directForm,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: '/cf/Catalogs/A.xml', nodeKind: 'Form', label: 'ФормаA', ownerNodeKind: 'Catalog' }),
        form,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: '/cf/Catalogs/A.xml', nodeKind: 'Form', label: 'Нет', ownerNodeKind: 'Catalog' }),
        undefined,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({
          xmlPath: '/cf/Subsystems/Верхняя/Subsystems/Вложенная.xml',
          nodeKind: 'Subsystem',
        }),
        nestedSubsystem,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({
          xmlPath: '/cf/Subsystems/Верхняя/Верхняя.xml',
          nodeKind: 'Form',
          label: 'Нет',
          ownerNodeKind: 'Subsystem',
        }),
        undefined,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({ xmlPath: '/cf/Configuration.xml', nodeKind: 'extension' }),
        undefined,
      );
      assert.strictEqual(
        tree.findNodeByXmlPath({
          xmlPath: '/cfe/Catalogs/Расш.xml',
          nodeKind: 'Form',
          label: 'Нет',
          ownerNodeKind: 'Catalog',
        }),
        undefined,
      );
    } finally {
      tree.dispose();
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
