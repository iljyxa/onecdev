import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import { MetadataNode } from '../../ui/tree/TreeNode';
import type { NodeKind } from '../../ui/tree/TreeNodeModel';
import { buildNativeFormMenuContext, nativeFormMenuCommandId, NATIVE_FORM_MENU_COMMANDS } from '../../ui/views/universal/nativeFormMenu';
import { buildNodeMenu, type NodeMenuItemDto } from '../../ui/views/universal/nodeContextMenu';
import { isWebviewCommandAllowed } from '../../ui/views/webview/webviewCommandGuard';
import { createUniversalPanelFixture, flattenMenu, type UniversalPanelFixture } from './support/universalPanelHarness';
import { skipWithoutCorpus } from './support/corpus';

/**
 * Issue #187: контекстное меню узла — группы и подменю вместо плоского списка. Раскладку
 * задаёт `NODE_MENU_LAYOUT` (host), webview только рисует дерево `{group, children}`.
 */

const EXTENSION_ROOT = path.resolve(__dirname, '../../../');
const CF_ROOT = path.join(EXTENSION_ROOT, 'example', '2.20', 'src', 'cf');
const CATALOG_XML = path.join(CF_ROOT, 'Catalogs', 'Валюты.xml');
const ENTRIES: readonly ConfigEntry[] = [
  { kind: 'cf', rootPath: CF_ROOT },
  { kind: 'cfe', rootPath: path.join(EXTENSION_ROOT, 'example', '2.20', 'src', 'cfe', 'EVOLC') },
];

function makeNode(nodeKind: NodeKind, contextValue: string, xmlPath: string | null = CATALOG_XML): MetadataNode {
  const node = new MetadataNode({ label: 'Узел', nodeKind, ...(xmlPath ? { xmlPath } : {}) }, vscode.TreeItemCollapsibleState.None);
  node.contextValue = contextValue;
  return node;
}

function menuOf(node: MetadataNode, entries: readonly ConfigEntry[] = ENTRIES): NodeMenuItemDto[] {
  return buildNodeMenu(node, { getEntries: () => entries });
}

/** Верхний уровень: команда листа или `▸ <подменю>`. */
function topLevel(menu: readonly NodeMenuItemDto[]): string[] {
  return menu.map((item) => (item.children ? `▸ ${item.label}` : item.command));
}

function submenu(menu: readonly NodeMenuItemDto[], label: string): NodeMenuItemDto[] {
  return [...(menu.find((item) => item.children && item.label === label)?.children ?? [])];
}

/** Команды подменю с разделителями «|» там, где меняется группа. */
function withSeparators(items: readonly NodeMenuItemDto[]): string[] {
  const result: string[] = [];
  items.forEach((item, index) => {
    if (index > 0 && items[index - 1].group !== item.group) {result.push('|');}
    result.push(item.command.replace(/^onecdev\./, ''));
  });
  return result;
}

function assertWellFormed(menu: readonly NodeMenuItemDto[]): void {
  const leaves = flattenMenu(menu);
  const commands = leaves.map((item) => item.command);
  assert.deepStrictEqual(commands.filter((command, index) => commands.indexOf(command) !== index), [], 'дубли команд в меню');
  for (const item of menu) {
    assert.ok(item.group, `у пункта ${item.id} нет группы`);
    if (item.children) {
      assert.strictEqual(item.command, '', `подменю ${item.id} не должно исполнять команду`);
      assert.ok(item.id.startsWith('submenu:'), item.id);
      assert.ok(item.children.length > 0, `пустое подменю ${item.id}`);
      assert.ok(item.children.every((child) => !child.children), `вложенное подменю в ${item.id}`);
    }
  }
  for (const leaf of leaves) {
    assert.ok(leaf.command.startsWith('onecdev.') && leaf.id === leaf.command, `лист ${leaf.id} → ${leaf.command}`);
    assert.ok(leaf.label.trim() && leaf.icon, `у ${leaf.command} нет подписи или иконки`);
  }
}

suite('Контекстное меню узла — группы и подменю (issue #187)', () => {
  test('корень конфигурации, подключён к хранилищу: основное сверху, остальное в подменю', () => {
    const menu = menuOf(makeNode('configuration', 'configuration-hasXml-repoConnected-repoUnlocked'));
    assertWellFormed(menu);
    assert.deepStrictEqual(topLevel(menu), [
      'onecdev.showProperties',
      'onecdev.openXmlFile',
      '▸ База',
      '▸ Файлы',
      '▸ Хранилище',
      '▸ Проверка',
    ]);
    assert.deepStrictEqual(menu.map((item) => item.group), ['open', 'open', 'more', 'more', 'more', 'more']);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'База')), ['importConfigurationFromDb', 'updateConfigurationInDb']);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Файлы')), ['dumpConfigurationToCf', 'loadConfigurationFromCf']);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Хранилище')), [
      'repository.lock', 'repository.commit', 'repository.update', 'repository.updateToVersion', 'repository.fullUpdate',
      'repository.refreshLocks', 'repository.history',
      '|', 'repository.setLabel', 'repository.report', 'repository.dump',
      '|', 'repository.addUser', 'repository.copyUsers',
      '|', 'repository.disconnect',
    ]);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Проверка')), [
      'configuration.info', 'configuration.validate',
      'platformCheck.syntax', 'platformCheck.configuration',
    ]);
  });

  test('корень конфигурации: «Команд конфигурации/расширения» в меню нет — их заменяют подменю', () => {
    const commands = flattenMenu(menuOf(makeNode('configuration', 'configuration-hasXml-repoDisconnected'))).map((item) => item.command);
    assert.ok(!commands.includes('onecdev.showConfigActions'), commands.join(', '));
  });

  test('корень не подключён к хранилищу: в «Хранилище» только подключение и создание', () => {
    const menu = menuOf(makeNode('configuration', 'configuration-hasXml-repoDisconnected'));
    assertWellFormed(menu);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Хранилище')), ['repository.connect', 'repository.create']);
  });

  test('«Создать хранилище» — только у конфигурации без подключения', () => {
    const connected = flattenMenu(menuOf(makeNode('extension', 'extension-hasXml-repoConnected-repoLocked')));
    assert.ok(!connected.some((item) => item.command === 'onecdev.repository.create'));
    const unknown = submenu(menuOf(makeNode('configuration', 'configuration-hasXml')), 'Хранилище');
    assert.deepStrictEqual(withSeparators(unknown), ['repository.create']);
  });

  test('корень расширения: полное обновление — в «База», анализ — в «Проверка»', () => {
    const menu = menuOf(makeNode('extension', 'extension-hasXml-repoConnected-repoLocked'));
    assertWellFormed(menu);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'База')), [
      'importConfigurationFromDb', 'updateConfigurationInDb', 'compileAndUpdateExtensionInDb',
    ]);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Проверка')), [
      'configuration.info', 'configuration.validate',
      'platformCheck.syntax', 'platformCheck.configuration',
      'cfe.analyzeExtension',
    ]);
    assert.deepStrictEqual(topLevel(menu), [
      'onecdev.showProperties', 'onecdev.openXmlFile', '▸ База', '▸ Файлы', '▸ Хранилище', '▸ Проверка',
    ]);
    assert.deepStrictEqual(submenu(menu, 'Хранилище').slice(0, 2).map((item) => item.label), ['Освободить', 'Поместить']);
  });

  test('узел «Расширения»: подключение сверху, пакетные выгрузка/загрузка — в «Файлы»', () => {
    const menu = menuOf(makeNode('extensions-root', 'extensions-root-repoConnected', null));
    assertWellFormed(menu);
    assert.deepStrictEqual(topLevel(menu), ['onecdev.connectExtension', '▸ Файлы']);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Файлы')), ['dumpAllExtensionsToCfe', 'loadAllExtensionsFromCfe']);
  });

  test('справочник: модули и XML сверху, правка отдельной группой, хранилище и проверка — в подменю', () => {
    const menu = menuOf(makeNode('Catalog', 'Catalog-hasXml-repoConnected-repoUnlocked'));
    assertWellFormed(menu);
    assert.deepStrictEqual(topLevel(menu), [
      'onecdev.openObjectModule',
      'onecdev.openManagerModule',
      'onecdev.openXmlFile',
      'onecdev.form.add',
      'onecdev.help.add',
      'onecdev.borrowToExtension',
      'onecdev.repository.lock',
      'onecdev.repository.commit',
      '▸ Другие операции хранилища',
      '▸ Проверка',
      'onecdev.showProperties',
    ]);
    assert.deepStrictEqual(menu.slice(-5).map((item) => item.label), [
      'Захватить в хранилище', 'Поместить в хранилище', 'Другие операции хранилища', 'Проверка', 'Свойства',
    ]);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Другие операции хранилища')), [
      'repository.update', 'repository.updateToVersion', 'repository.objectHistory',
    ]);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Проверка')), ['metadata.info', 'metadata.validate']);
    assert.deepStrictEqual(menu.slice(0, 3).map((item) => item.label), ['Модуль объекта', 'Модуль менеджера', 'Открыть XML']);
    assert.notStrictEqual(menu.at(-1)?.group, menu.at(-2)?.group);
  });

  test('без расширений в реестре «Добавить в расширение» нет; без хранилища нет и подменю «Хранилище»', () => {
    const menu = menuOf(makeNode('Catalog', 'Catalog-hasXml'), [{ kind: 'cf', rootPath: CF_ROOT }]);
    assertWellFormed(menu);
    assert.ok(!topLevel(menu).includes('onecdev.borrowToExtension'));
    assert.ok(!menu.some((item) => item.id === 'submenu:repository'));
  });

  test('объект расширения: перехватчик в группе правки, заимствования нет', () => {
    const menu = menuOf(makeNode('Catalog', 'Catalog-hasXml-fromCfe-repoConnected-repoEditAllowed-repoLocked'));
    assertWellFormed(menu);
    const edit = menu.filter((item) => item.group === 'edit').map((item) => item.command);
    assert.ok(edit.includes('onecdev.cfe.addMethodInterceptor'), edit.join(', '));
    assert.ok(!edit.includes('onecdev.borrowToExtension'), edit.join(', '));
    const repositoryIndex = menu.findIndex((item) => item.id === 'submenu:repository');
    assert.deepStrictEqual(menu.slice(repositoryIndex - 2, repositoryIndex).map((item) => item.label), [
      'Поместить в хранилище', 'Освободить в хранилище',
    ]);
    assert.ok(!flattenMenu(menu).some((item) => item.command === 'onecdev.repository.lock'));

  });

  const checks: readonly [NodeKind, string[]][] = [
    ['Role', ['metadata.info', 'metadata.validate', 'role.info', 'role.validate']],
    ['Subsystem', ['metadata.info', 'metadata.validate', 'subsystem.info', 'subsystem.validate', 'interface.validate']],
    ['CommonTemplate', ['metadata.info', 'metadata.validate', 'mxl.info', 'mxl.validate', 'skd.info', 'skd.validate']],
    ['CommonForm', ['metadata.info', 'metadata.validate', 'form.info', 'form.validate']],
  ];
  for (const [kind, expected] of checks) {
    test(`${kind}: профильные проверки — в «Проверка»`, () => {
      const menu = menuOf(makeNode(kind, `${kind}-hasXml`));
      assertWellFormed(menu);
      assert.deepStrictEqual(withSeparators(submenu(menu, 'Проверка')), expected);
      assert.strictEqual(menu.at(-1)?.command, 'onecdev.showProperties');
    });
  }

  test('обработка: БСП-регистрация и команды — в группе правки', () => {
    const edit = menuOf(makeNode('DataProcessor', 'DataProcessor-hasXml')).filter((item) => item.group === 'edit').map((item) => item.command);
    assert.deepStrictEqual(edit, [
      'onecdev.form.add', 'onecdev.help.add', 'onecdev.epf.bspInit', 'onecdev.epf.bspAddCommand', 'onecdev.borrowToExtension',
    ]);
  });

  test('группа «Справочники»: «Добавить» сверху, Свойств и проверок нет', () => {
    const node = new MetadataNode({
      label: 'Справочники',
      nodeKind: 'Catalog',
      addMetadataTarget: { kind: 'root', configRoot: CF_ROOT, configKind: 'cf', targetKind: 'Catalog' },
    }, vscode.TreeItemCollapsibleState.None);
    const menu = menuOf(node);
    assertWellFormed(menu);
    assert.deepStrictEqual(topLevel(menu), ['onecdev.addMetadata']);
  });

  test('собственная команда узла открытия — в группе «open» рядом с модулями', () => {
    const node = makeNode('CommonModule', 'CommonModule-hasXml');
    node.command = { command: 'onecdev.openCommonModuleCode', title: 'Открыть модуль' };
    const open = menuOf(node).filter((item) => item.group === 'open').map((item) => item.command);
    assert.deepStrictEqual(open, ['onecdev.openCommonModuleCode', 'onecdev.openXmlFile']);
  });

  test('текстовый макет: «Открыть XML» остаётся перед «Открыть макет»', () => {
    const node = makeNode('CommonTemplate', 'CommonTemplate-hasXml');
    node.command = { command: 'onecdev.openTemplateContent', title: 'Открыть макет' };
    assert.deepStrictEqual(topLevel(menuOf(node)).slice(0, 3), [
      'onecdev.openXmlFile',
      'onecdev.openTemplateContent',
      'onecdev.mxl.openEditor',
    ]);
  });

  test('форма: перехватчик в расширении, заимствование в основной конфигурации — по объекту-владельцу', () => {
    const owner = { rootMetaKind: 'Catalog' as NodeKind, ownerObjectXmlPath: CATALOG_XML };
    const formXml = path.join(CF_ROOT, 'Catalogs', 'Валюты', 'Forms', 'ФормаЭлемента.xml');
    const form = (contextValue: string): MetadataNode => {
      const node = new MetadataNode({ label: 'ФормаЭлемента', nodeKind: 'Form', xmlPath: formXml, metaContext: owner }, vscode.TreeItemCollapsibleState.None);
      node.contextValue = contextValue;
      return node;
    };
    const editOf = (node: MetadataNode): string[] => menuOf(node).filter((item) => item.group === 'edit').map((item) => item.command);
    assert.deepStrictEqual(editOf(form('Form-hasXml-fromCfe')), ['onecdev.help.add', 'onecdev.cfe.addMethodInterceptor']);
    assert.deepStrictEqual(editOf(form('Form-hasXml')), ['onecdev.help.add', 'onecdev.borrowToExtension']);
  });

  test('узел без contextValue: меню строится по модели узла, без хранилища', () => {
    const node = makeNode('Catalog', 'Catalog-hasXml');
    node.contextValue = undefined;
    assert.deepStrictEqual(topLevel(menuOf(node)), [
      'onecdev.openObjectModule', 'onecdev.openManagerModule', 'onecdev.openXmlFile',
      'onecdev.form.add', 'onecdev.help.add', 'onecdev.borrowToExtension', '▸ Проверка', 'onecdev.showProperties',
    ]);
  });

  test('корень без contextValue сохраняет расположение «Свойств» в резервном меню', () => {
    const node = makeNode('configuration', 'configuration-hasXml');
    node.contextValue = undefined;
    const menu = menuOf(node, [{ kind: 'cf', rootPath: CF_ROOT }]);
    assert.deepStrictEqual(topLevel(menu), ['onecdev.openXmlFile', '▸ Проверка']);
    assert.deepStrictEqual(withSeparators(submenu(menu, 'Проверка')), ['metadata.info', 'metadata.validate', 'showProperties']);
  });

  test('пункт-подменю не исполняется из webview: его id не проходит guard команд', () => {
    const menu = menuOf(makeNode('configuration', 'configuration-hasXml-repoConnected-repoUnlocked'));
    const allCommands = flattenMenu(menu).map((item) => item.command);
    for (const item of menu.filter((entry) => entry.children)) {
      assert.strictEqual(isWebviewCommandAllowed(item.id, allCommands), false, item.id);
    }
  });
});

suite('Нативное контекстное меню форм (#244)', () => {
  const availableMenu = menuOf(makeNode('CommonForm', 'CommonForm-hasXml-repoConnected-repoUnlocked'));

  test('манифест соответствует командам, подписям и порядку меню формы', () => {
    interface ManifestEntry {
      command?: string;
      submenu?: string;
      when: string;
      group: string;
    }
    const { contributes } = JSON.parse(fs.readFileSync(path.join(EXTENSION_ROOT, 'package.json'), 'utf8')) as {
      contributes: {
        commands: { command: string; title: string }[];
        menus: Record<string, ManifestEntry[]>;
        submenus: { id: string; label: string }[];
      };
    };
    const aliases = NATIVE_FORM_MENU_COMMANDS.map(nativeFormMenuCommandId);
    assert.deepStrictEqual(contributes.commands.filter((entry) => entry.command.startsWith('onecdev.formMenu.'))
      .map((entry) => entry.command), aliases);
    for (const command of aliases) {
      assert.ok(contributes.menus.commandPalette.some((entry) => entry.command === command && entry.when === 'false'));
    }
    const compareItems = (items: readonly NodeMenuItemDto[], menuId: string): void => {
      const expectedIds = items.map((item) => item.children
        ? item.id.replace('submenu:', 'onecdev.formMenu.')
        : nativeFormMenuCommandId(item.command));
      const orderedEntries = contributes.menus[menuId]
        .filter((entry) => expectedIds.includes(entry.command ?? entry.submenu ?? ''))
        .sort((a, b) => a.group.localeCompare(b.group));
      assert.deepStrictEqual(orderedEntries.map((entry) => entry.command ?? entry.submenu), expectedIds);
      for (const [index, item] of items.entries()) {
        const id = expectedIds[index];
        const entry = orderedEntries[index];
        assert.match(entry.when, /^webviewId == 'onecdevUniversal' && onecdevFormMenuNodeId && /);
        if (item.children) {
          assert.strictEqual(contributes.submenus.find((submenu) => submenu.id === id)?.label, item.label);
          compareItems(item.children, id);
        } else {
          assert.ok(entry.when.endsWith(` && ${id}`));
          assert.strictEqual(contributes.commands.find((command) => command.command === id)?.title, item.label);
        }
      }
    };
    compareItems(availableMenu, 'webview/context');
  });

  test('флаги нативного меню отражают доступность действий и скрывают пустое подменю', () => {
    const connected = buildNativeFormMenuContext(makeNode('CommonForm', 'CommonForm-hasXml'), 'form-id', 'form-key', availableMenu);
    assert.ok(connected);
    assert.strictEqual(connected.onecdevFormMenuNodeId, 'form-id');
    assert.strictEqual(connected.onecdevFormMenuNodeKey, 'form-key');
    assert.strictEqual(connected.onecdevFormMenuRepository, true);
    assert.strictEqual(connected.onecdevFormMenuCheck, true);
    assert.strictEqual(connected['onecdev.formMenu.repository.objectHistory'], true);
    assert.strictEqual(connected['onecdev.formMenu.repository.unlock'], undefined);

    const disconnected = menuOf(makeNode('Form', 'Form-hasXml-repoDisconnected'));
    const context = buildNativeFormMenuContext(makeNode('Form', 'Form-hasXml'), 'form-id', 'form-key', disconnected);
    assert.ok(context);
    assert.strictEqual(context.onecdevFormMenuRepository, undefined);
    assert.strictEqual(context['onecdev.formMenu.repository.objectHistory'], undefined);
  });

  test('пустое и неподдерживаемое меню остаются в Vue', () => {
    assert.strictEqual(buildNativeFormMenuContext(makeNode('Catalog', 'Catalog-hasXml'), 'id', 'key', availableMenu), undefined);
    assert.strictEqual(buildNativeFormMenuContext(makeNode('Form', 'Form-hasXml'), 'id', 'key', []), undefined);
    assert.strictEqual(buildNativeFormMenuContext(makeNode('CommonForm', 'CommonForm', null), 'id', 'key', availableMenu), undefined);
    assert.strictEqual(buildNativeFormMenuContext(makeNode('Form', 'Form-hasXml'), 'id', 'key',
      [{ id: 'onecdev.other', command: 'onecdev.other', label: 'Действие' }]), undefined);
  });
});

suite('Контекстное меню узла — визуальный редактор формы (issue #433)', () => {
  test('Form и CommonForm: команда редактора в группе <open>, у других узлов её нет', () => {
    for (const kind of ['Form', 'CommonForm'] as const) {
      const open = menuOf(makeNode(kind, `${kind}-hasXml`)).filter((item) => item.group === 'open');
      assert.ok(open.some((item) => item.command === 'onecdev.form.editor'), kind);
    }
    const catalog = flattenMenu(menuOf(makeNode('Catalog', 'Catalog-hasXml'))).map((item) => item.command);
    assert.ok(!catalog.includes('onecdev.form.editor'));
    const leaf = flattenMenu(menuOf(makeNode('CommonForm', 'CommonForm-hasXml'))).find((item) => item.command === 'onecdev.form.editor');
    assert.ok(leaf);
    assert.match(leaf.id, /^onecdev\.form\.editor$/);
  });
});

suite('Контекстное меню узла на реальном дереве (issue #187)', function () {
  this.timeout(60_000);
  let fixture: UniversalPanelFixture;
  let disposeFixture: (() => void) | undefined;

  suiteSetup(function () {
    skipWithoutCorpus(this);
    fixture = createUniversalPanelFixture();
    disposeFixture = () => fixture.dispose();
  });

  suiteTeardown(() => disposeFixture?.());

  test('корень конфигурации приходит в webview с подменю, листья подменю — прежние команды', () => {
    const configRoot = fixture.rootNodes.find((node) => node.kind === 'configuration');
    assert.ok(configRoot);
    const submenus = configRoot.actions.filter((action) => action.children);
    assert.deepStrictEqual(submenus.map((action) => action.label), ['База', 'Файлы', 'Хранилище', 'Проверка']);
    const fileItems = submenus.find((action) => action.label === 'Файлы')?.children?.map((action) => action.command);
    assert.deepStrictEqual(fileItems, ['onecdev.dumpConfigurationToCf', 'onecdev.loadConfigurationFromCf']);
  });

  test('выбор листа подменю шлёт ту же команду, что и прежний пункт верхнего уровня', async () => {
    const configRoot = fixture.rootNodes.find((node) => node.kind === 'configuration');
    assert.ok(configRoot);
    const leaf = configRoot.actions.find((action) => action.label === 'Проверка')?.children?.[0];
    assert.ok(leaf);
    assert.strictEqual(leaf.id, 'onecdev.configuration.info');

    const executed: unknown[][] = [];
    const original = vscode.commands.executeCommand;
    const registered = await vscode.commands.getCommands(true);
    const probe = registered.includes(leaf.id)
      ? undefined
      : vscode.commands.registerCommand(leaf.id, () => undefined);
    // Перехватываем вызов на границе с VS Code: сама команда (диалоги, CLI) тесту не нужна.
    (vscode.commands as { executeCommand: typeof original }).executeCommand = (async (command: string, ...args: unknown[]) => {
      if (command === leaf.id) {
        executed.push([command, ...args]);
        return undefined;
      }
      return original(command, ...args);
    }) as typeof original;
    try {
      fixture.send({ type: 'command', command: 'executeNodeAction', payload: { nodeId: configRoot.id, actionId: leaf.id } });
      const deadline = Date.now() + 10_000;
      while (executed.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      (vscode.commands as { executeCommand: typeof original }).executeCommand = original;
      probe?.dispose();
    }
    assert.strictEqual(executed.length, 1);
    assert.strictEqual(executed[0][0], 'onecdev.configuration.info');
    assert.ok(executed[0][1] instanceof MetadataNode);
  });

  test('нативная команда идёт к форме из контекста и проверяет актуальность строки и доступность действия', async () => {
    const nativeFixture = createUniversalPanelFixture();
    try {
      const configRoot = nativeFixture.rootNodes.find((node) => node.kind === 'configuration');
      assert.ok(configRoot);
      assert.strictEqual(configRoot.nativeMenuContext, undefined);
      const groups = await nativeFixture.loadChildren(configRoot.id);
      const common = groups.find((node) => node.kind === 'group-common');
      assert.ok(common);
      const commonGroups = await nativeFixture.loadChildren(common.id);
      const forms = commonGroups.find((node) => node.label === 'Общие формы');
      assert.ok(forms);
      assert.strictEqual(forms.nativeMenuContext, undefined);
      const form = (await nativeFixture.loadChildren(forms.id)).find((node) => node.kind === 'CommonForm');
      assert.ok(form?.nativeMenuContext);
      const target = form.nativeMenuContext;
      nativeFixture.send({ type: 'command', command: 'selectNode', payload: { nodeId: configRoot.id } });

      const actionId = 'onecdev.openFormModule';
      const original = vscode.commands.executeCommand;
      const registered = await vscode.commands.getCommands(true);
      const probe = registered.includes(actionId) ? undefined : vscode.commands.registerCommand(actionId, () => undefined);
      const executed: unknown[] = [];
      (vscode.commands as { executeCommand: typeof original }).executeCommand = (async (command: string, ...args: unknown[]) => {
        if (command === actionId || command === 'onecdev.repository.objectHistory') {
          executed.push(args[0]);
          return undefined;
        }
        return original(command, ...args);
      }) as typeof original;
      try {
        await nativeFixture.executeNativeFormMenuAction(actionId, undefined);
        await nativeFixture.executeNativeFormMenuAction(actionId, { onecdevFormMenuNodeId: form.id });
        await nativeFixture.executeNativeFormMenuAction(actionId, { ...target, onecdevFormMenuNodeKey: configRoot.key });
        await nativeFixture.executeNativeFormMenuAction(actionId, {
          onecdevFormMenuNodeId: configRoot.id, onecdevFormMenuNodeKey: configRoot.key,
        });
        await nativeFixture.executeNativeFormMenuAction('onecdev.repository.objectHistory', target);
        assert.strictEqual(executed.length, 0);
        await nativeFixture.executeNativeFormMenuAction(actionId, target);
        assert.strictEqual(executed.length, 1);
        const [node] = executed;
        assert.ok(node instanceof MetadataNode);
        assert.strictEqual(node.nodeKind, 'CommonForm');
        assert.strictEqual(node.textLabel, form.label);
      } finally {
        (vscode.commands as { executeCommand: typeof original }).executeCommand = original;
        probe?.dispose();
      }
    } finally {
      nativeFixture.dispose();
    }
  });

});
