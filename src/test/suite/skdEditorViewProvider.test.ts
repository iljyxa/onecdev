import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SkdEditorStateDto, SkdEditorStatusDto } from '../../domain/skd/SkdEditorProtocol';
import { DataCompositionSchemaService } from '../../infra/xml/DataCompositionSchemaService';
import { SupportMode, type SupportInfoService } from '../../infra/support/SupportInfoService';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import { SkdEditorViewProvider } from '../../ui/views/skd/SkdEditorViewProvider';
import { registerTemplateToolsCommands } from '../../ui/commands/template/TemplateToolsCommands';
import type { CommandServices } from '../../ui/commands/_shared';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { buildNode } from '../../ui/tree/nodes/_base';
import { CHILD_TAG_CONFIG } from '../../ui/tree/nodes/_types';
import { buildNodeMenu, collectNodeActions } from '../../ui/views/universal/nodeContextMenu';
import { buildMetadataCacheSnapshot } from '../../infra/cache/MetadataCache';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { installFakeWebviewPanels, readInitialState, type FakeWebviewPanel } from './support/fakeWebviewPanel';
import { installWebviewScenario } from './support/scenario/WebviewScenario';
import { EXAMPLE_GENERATIONS, skipWithoutCorpus } from './support/corpus';

const BASE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcscom="http://v8.1c.ru/8.1/data-composition-system/common" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
\t<dataSource>
\t\t<name>Источник</name>
\t\t<dataSourceType>Local</dataSourceType>
\t</dataSource>
\t<dataSet xsi:type="DataSetQuery">
\t\t<name>Набор</name>
\t\t<field xsi:type="DataSetFieldField">
\t\t\t<dataPath>Поле1</dataPath>
\t\t\t<field>Поле1</field>
\t\t\t<title xsi:type="v8:LocalStringType">
\t\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Поле 1</v8:content></v8:item>
\t\t\t</title>
\t\t</field>
\t\t<dataSource>Источник</dataSource>
\t\t<query>ВЫБРАТЬ 1 КАК Поле1</query>
\t</dataSet>
\t<parameter>
\t\t<name>Парам</name>
\t\t<title xsi:type="v8:LocalStringType">
\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Парам</v8:content></v8:item>
\t\t</title>
\t\t<valueType><v8:Type>xs:string</v8:Type></valueType>
\t</parameter>
\t<template><name>Макет1</name></template>
\t<settingsVariant>
\t\t<dcsset:name>Основной</dcsset:name>
\t\t<dcsset:presentation xsi:type="xs:string">Основной</dcsset:presentation>
\t\t<dcsset:settings>
\t\t\t<dcsset:selection>
\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemAuto"/>
\t\t\t</dcsset:selection>
\t\t</dcsset:settings>
\t</settingsVariant>
</DataCompositionSchema>`;

const EXTENSION_URI = vscode.Uri.file(path.resolve(__dirname, '../../..'));

function makeFixture(content = BASE_XML): { readonly root: string; readonly templatePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-provider-'));
  const templatePath = path.join(root, 'Ext', 'Template.xml');
  fs.mkdirSync(path.dirname(templatePath), { recursive: true });
  fs.writeFileSync(templatePath, content, 'utf-8');
  return { root, templatePath };
}

function support(mode: SupportMode): Pick<SupportInfoService, 'getSupportMode'> {
  return { getSupportMode: () => mode };
}

function repository(restricted: boolean): Pick<RepositoryService, 'isEditRestricted'> {
  return { isEditRestricted: () => restricted };
}

function initialState(panel: FakeWebviewPanel): SkdEditorStateDto {
  const html = panel.htmlHistory[panel.htmlHistory.length - 1] ?? '';
  return readInitialState(html) as SkdEditorStateDto;
}

function lastState(panel: FakeWebviewPanel): SkdEditorStateDto {
  for (let index = panel.posted.length - 1; index >= 0; index -= 1) {
    const message = panel.posted[index] as { type?: unknown; state?: SkdEditorStateDto };
    if (message.type === 'state' && message.state) {
      return message.state;
    }
  }
  return initialState(panel);
}

function statusOf(state: SkdEditorStateDto): SkdEditorStatusDto {
  assert.ok(state.status);
  return state.status;
}

function createProvider(
  service: DataCompositionSchemaService,
  afterMutation: (files: readonly string[]) => void = () => undefined,
  mode: SupportMode = SupportMode.None,
  restricted = false
): SkdEditorViewProvider {
  return new SkdEditorViewProvider(service, support(mode), repository(restricted), EXTENSION_URI, afterMutation);
}

suite('SkdEditorViewProvider и интеграция (#431)', () => {
  let panels: ReturnType<typeof installFakeWebviewPanels>;
  const tempDirs: string[] = [];
  const originalWarning = vscode.window.showWarningMessage;
  const warnings: string[] = [];

  setup(() => {
    panels = installFakeWebviewPanels();
    warnings.length = 0;
    (vscode.window as unknown as { showWarningMessage: (message: string) => Thenable<undefined> }).showWarningMessage = (message: string) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    };
  });

  teardown(() => {
    panels.restore();
    (vscode.window as unknown as { showWarningMessage: typeof originalWarning }).showWarningMessage = originalWarning;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function fixture(content = BASE_XML): { root: string; templatePath: string } {
    const created = makeFixture(content);
    tempDirs.push(created.root);
    return created;
  }

  test('show открывает панель с начальным состоянием; ready отвечает состоянием', () => {
    const { templatePath } = fixture();
    const provider = createProvider(new DataCompositionSchemaService());
    provider.show('Схема отчёта', templatePath);
    assert.strictEqual(panels.panels.length, 1);
    const panel = panels.panels[0];
    assert.ok(panel.htmlHistory[0].includes('skd-editor.js'));
    const state = initialState(panel);
    assert.strictEqual(state.templatePath, templatePath);
    assert.strictEqual(state.title, 'Схема отчёта — СКД');
    assert.strictEqual(state.readonly, false);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.canSave, false);
    assert.strictEqual(state.saveBlockedReason, 'Нет изменений для сохранения.');
    assert.strictEqual(state.model.dataSets[0]?.name, 'Набор');
    panel.receiveRaw({ type: 'ready' });
    assert.strictEqual(lastState(panel).sessionId, state.sessionId);
    provider.dispose();
  });

  test('show: отсутствующий файл даёт предупреждение, повторный show переиспользует панель', () => {
    const provider = createProvider(new DataCompositionSchemaService());
    provider.show('Нет', path.join(os.tmpdir(), 'onecdev-skd-missing', 'Template.xml'));
    assert.strictEqual(panels.panels.length, 0);
    assert.strictEqual(warnings.length, 1);

    const first = fixture();
    const second = fixture();
    provider.show('Первый', first.templatePath);
    const panel = panels.panels[0];
    const firstSession = initialState(panel).sessionId;
    provider.show('Второй', second.templatePath);
    assert.strictEqual(panels.panels.length, 1);
    assert.strictEqual(panel.revealCount(), 1);
    assert.strictEqual(panel.htmlHistory.length, 2);
    const secondState = initialState(panel);
    assert.strictEqual(secondState.templatePath, second.templatePath);
    assert.notStrictEqual(secondState.sessionId, firstSession);
    // Запоздавшее сообщение старого сеанса игнорируется, ready — отвечает текущим состоянием.
    const postedBefore = panel.posted.length;
    panel.receiveRaw({ type: 'undo', sessionId: firstSession });
    assert.strictEqual(panel.posted.length, postedBefore);
    panel.receiveRaw({ type: 'ready', sessionId: firstSession });
    assert.strictEqual(lastState(panel).sessionId, secondState.sessionId);
    provider.dispose();
    provider.dispose();
  });

  test('правки, undo/redo, статусы, некорректные сообщения', () => {
    const { templatePath } = fixture();
    const provider = createProvider(new DataCompositionSchemaService());
    provider.show('Схема', templatePath);
    const panel = panels.panels[0];
    const sessionId = initialState(panel).sessionId;

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'update-field', value: 'Поле1 [Новое имя]', dataSet: 'Набор' });
    let state = lastState(panel);
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(state.canSave, true);
    assert.strictEqual(state.status?.kind, 'success');
    assert.match(state.model.dataSets[0].fields[0].title, /Новое имя/);

    panel.receiveRaw({ type: 'undo', sessionId });
    state = lastState(panel);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.canUndo, false);
    assert.strictEqual(state.canRedo, true);
    assert.strictEqual(state.status?.message, 'Правка отменена.');
    panel.receiveRaw({ type: 'undo', sessionId });
    assert.strictEqual(lastState(panel).canUndo, false);
    panel.receiveRaw({ type: 'redo', sessionId });
    state = lastState(panel);
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(state.status?.message, 'Правка повторена.');
    panel.receiveRaw({ type: 'redo', sessionId });
    assert.strictEqual(lastState(panel).canRedo, false);

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'update-field', value: 'НетПоля' });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'warning');
    assert.match(statusOf(state).message, /не найдено/);

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'remove-field', value: 'НетПоля', dataSet: 'Набор' });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'idle');
    assert.strictEqual(statusOf(state).message, 'Изменений нет.');

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'modify-field', value: 'Добавлено [Добавлено]', dataSet: 'Набор' });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'warning');
    assert.strictEqual(state.dirty, true);

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'add-drilldown', value: 'x' });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'error');
    assert.match(statusOf(state).message, /Не удалось применить правку/);

    panel.receiveRaw({ type: 'mystery' });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'error');
    assert.match(statusOf(state).message, /Некорректное сообщение/);

    // Ветка передачи необязательных dataSet/variant/index и stale sessionId.
    panel.receiveRaw({
      type: 'applyEdit',
      sessionId,
      operation: 'modify-filter',
      value: 'Поле1 = 1',
      variant: 'Основной',
      index: 0,
    });
    state = lastState(panel);
    assert.ok(state.model.variants[0].filter.length === 1);
    panel.receiveRaw({ type: 'applyEdit', sessionId: sessionId + 100, operation: 'update-field', value: 'Поле1 [Чужое]', dataSet: 'Набор' });
    assert.ok(!lastState(panel).model.dataSets[0].fields[0].title.includes('Чужое'));

    provider.dispose();
    panel.receiveRaw({ type: 'ready' });
  });

  test('сохранение: unchanged, успешное, блокировка невалидной схемы', () => {
    const { templatePath } = fixture();
    const calls: (readonly string[])[] = [];
    const service = new DataCompositionSchemaService();
    const provider = createProvider(service, (files) => calls.push(files));
    provider.show('Схема', templatePath);
    const panel = panels.panels[0];
    const sessionId = initialState(panel).sessionId;
    const original = fs.readFileSync(templatePath, 'utf-8');

    panel.receiveRaw({ type: 'save', sessionId });
    assert.strictEqual(lastState(panel).status?.kind, 'idle');
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), original);

    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'update-field', value: 'Поле1 [Сохранённое]', dataSet: 'Набор' });
    panel.receiveRaw({ type: 'save', sessionId });
    let state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'success');
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.canSave, false);
    assert.deepStrictEqual(calls, [[templatePath]]);
    assert.match(fs.readFileSync(templatePath, 'utf-8'), /Сохранённое/);

    // Дублирующий набор делает схему невалидной: сохранение запрещено до и после команды save.
    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'add-dataSet', value: 'Набор: ВЫБРАТЬ 2' });
    state = lastState(panel);
    assert.ok(state.errorCount > 0);
    assert.strictEqual(state.canSave, false);
    assert.strictEqual(state.saveBlockedReason, 'Схема содержит ошибки — исправьте их перед сохранением.');
    const beforeInvalidSave = fs.readFileSync(templatePath, 'utf-8');
    panel.receiveRaw({ type: 'save', sessionId });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'error');
    assert.match(statusOf(state).message, /ошибки/);
    assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), beforeInvalidSave);
    assert.deepStrictEqual(calls, [[templatePath]]);
    provider.dispose();
  });

  test('внешнее изменение файла: блокирует сохранение, revert перечитывает диск', () => {
    const { templatePath } = fixture();
    const provider = createProvider(new DataCompositionSchemaService());
    provider.show('Схема', templatePath);
    const panel = panels.panels[0];
    const sessionId = initialState(panel).sessionId;
    panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'update-field', value: 'Поле1 [Локально]', dataSet: 'Набор' });

    const externalXml = BASE_XML.replace('\t<template>', '\t<template><name>Внешний</name></template>\n\t<template>');
    fs.writeFileSync(templatePath, externalXml, 'utf-8');
    panel.receiveRaw({ type: 'ready' });
    let state = lastState(panel);
    assert.strictEqual(state.externalChanged, true);
    assert.strictEqual(state.canSave, false);
    assert.strictEqual(state.saveBlockedReason, 'Файл изменён на диске — перезагрузите его перед сохранением.');
    panel.receiveRaw({ type: 'save', sessionId });
    state = lastState(panel);
    assert.strictEqual(state.status?.kind, 'error');
    assert.match(statusOf(state).message, /изменён на диске/);
    assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), externalXml);

    panel.receiveRaw({ type: 'revert', sessionId });
    state = lastState(panel);
    assert.strictEqual(state.externalChanged, false);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.canUndo, false);
    assert.strictEqual(state.canRedo, false);
    assert.strictEqual(state.status?.kind, 'success');
    assert.strictEqual(state.model.templates.filter((item) => item.name === 'Внешний').length, 1);

    fs.rmSync(templatePath);
    panel.receiveRaw({ type: 'ready' });
    assert.strictEqual(lastState(panel).externalChanged, true);
    panel.receiveRaw({ type: 'revert', sessionId });
    assert.strictEqual(lastState(panel).status?.kind, 'error');
    assert.match(lastState(panel).status?.message ?? '', /не найден/);
    provider.dispose();
  });

  test('readonly по поддержке и хранилищу: правки и сохранение не пишут файл', () => {
    for (const [mode, restricted, expectedReason] of [
      [SupportMode.Locked, false, 'Файл заблокирован поддержкой.'],
      [SupportMode.None, true, 'Файл заблокирован хранилищем.'],
    ] as const) {
      const { templatePath } = fixture();
      const original = fs.readFileSync(templatePath, 'utf-8');
      const provider = createProvider(new DataCompositionSchemaService(), () => undefined, mode, restricted);
      provider.show('Схема', templatePath);
      const panel = panels.panels[panels.panels.length - 1];
      const sessionId = initialState(panel).sessionId;
      let state = lastState(panel);
      assert.strictEqual(state.readonly, true);
      assert.strictEqual(state.readonlyReason, expectedReason);
      assert.strictEqual(state.canSave, false);
      assert.strictEqual(state.saveBlockedReason, expectedReason);
      panel.receiveRaw({ type: 'applyEdit', sessionId, operation: 'update-field', value: 'Поле1 [Нельзя]', dataSet: 'Набор' });
      state = lastState(panel);
      assert.strictEqual(state.status?.kind, 'error');
      assert.match(statusOf(state).message, /Редактирование запрещено/);
      panel.receiveRaw({ type: 'save', sessionId });
      state = lastState(panel);
      assert.strictEqual(state.status?.kind, 'error');
      assert.match(statusOf(state).message, /Сохранение запрещено/);
      assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), original);
      assert.strictEqual(state.dirty, false);
      provider.dispose();
    }
  });

  test('команда onecdev.openSkdEditor: проверки узла и вызов провайдера', () => {
    const descriptorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-command-'));
    tempDirs.push(descriptorDir);
    const skdDescriptor = path.join(descriptorDir, 'Схема.xml');
    const textDescriptor = path.join(descriptorDir, 'Текст.xml');
    fs.writeFileSync(skdDescriptor, '<MetaDataObject><Template><Properties><TemplateType>DataCompositionSchema</TemplateType></Properties></Template></MetaDataObject>', 'utf-8');
    fs.writeFileSync(textDescriptor, '<MetaDataObject><Template><Properties><TemplateType>TextDocument</TemplateType></Properties></Template></MetaDataObject>', 'utf-8');

    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const commands = vscode.commands as unknown as { registerCommand: typeof vscode.commands.registerCommand };
    const originalRegister = commands.registerCommand;
    commands.registerCommand = ((id: string, handler: (...args: unknown[]) => unknown) => {
      registered.set(id, handler);
      return { dispose: () => undefined };
    }) as typeof vscode.commands.registerCommand;
    try {
      const shown: [string, string][] = [];
      const providerStub = { show: (label: string, xmlPath: string) => shown.push([label, xmlPath]) };
      const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
      registerTemplateToolsCommands(context, { skdEditorViewProvider: providerStub } as unknown as CommandServices);
      const handler = registered.get('onecdev.openSkdEditor');
      assert.ok(handler);
      handler(undefined);
      handler(new MetadataNode({ label: 'Справочник', nodeKind: 'Catalog', xmlPath: skdDescriptor }, vscode.TreeItemCollapsibleState.None));
      handler(new MetadataNode({ label: 'Текст', nodeKind: 'Template', xmlPath: textDescriptor }, vscode.TreeItemCollapsibleState.None));
      assert.ok(warnings.every((item) => item.length > 0));
      handler(new MetadataNode({ label: 'Схема', nodeKind: 'Template', xmlPath: skdDescriptor }, vscode.TreeItemCollapsibleState.None));
      assert.deepStrictEqual(shown, [['Схема', skdDescriptor]]);

      // Без зарегистрированного провайдера команда предупреждает, а не падает.
      registered.clear();
      const context2 = { subscriptions: [] } as unknown as vscode.ExtensionContext;
      registerTemplateToolsCommands(context2, {} as unknown as CommandServices);
      const handler2 = registered.get('onecdev.openSkdEditor');
      assert.ok(handler2);
      const warningsBefore = warnings.length;
      handler2(new MetadataNode({ label: 'Схема', nodeKind: 'Template', xmlPath: skdDescriptor }, vscode.TreeItemCollapsibleState.None));
      assert.strictEqual(warnings.length, warningsBefore + 1);
    } finally {
      commands.registerCommand = originalRegister;
    }
  });

  test('дерево, кэш и контекстное меню предлагают открыть редактор СКД', () => {
    assert.strictEqual(CHILD_TAG_CONFIG.Template.kind, 'Template');
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-cache-'));
    tempDirs.push(configRoot);
    fs.writeFileSync(
      path.join(configRoot, 'Configuration.xml'),
      '<MetaDataObject xmlns="http://v8.1c.ru/8.1/metadataObject" version="2.20"><Configuration><Properties><Name>Тест</Name></Properties><ChildObjects><CommonTemplate>ОбщаяСхема</CommonTemplate><Catalog>Товары</Catalog></ChildObjects></Configuration></MetaDataObject>',
      'utf-8'
    );
    const creator = new MetadataXmlCreator();
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'CommonTemplate', name: 'ОбщаяСхема', templateType: 'DataCompositionSchema' }).success, true);
    assert.strictEqual(creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Товары' }).success, true);
    assert.strictEqual(
      creator.addChildElement({ ownerObjectXmlPath: path.join(configRoot, 'Catalogs', 'Товары.xml'), childTag: 'Template', name: 'СхемаТоваров', templateType: 'DataCompositionSchema' }).success,
      true
    );
    const snapshot = buildMetadataCacheSnapshot('skd-editor-cache', { rootPath: configRoot, kind: 'cf' });
    interface CacheNode {
      readonly type: string;
      readonly name: string;
      readonly singleClickAction?: string;
      readonly children?: readonly unknown[];
    }
    const findNode = (nodes: readonly CacheNode[], predicate: (node: CacheNode) => boolean): CacheNode | undefined => {
      for (const node of nodes) {
        if (predicate(node)) {
          return node;
        }
        const nested = findNode((node.children ?? []) as readonly CacheNode[], predicate);
        if (nested) {
          return nested;
        }
      }
      return undefined;
    };
    const rootChildren = snapshot.root.children as readonly CacheNode[];
    const common = findNode(rootChildren, (node) => node.type === 'CommonTemplate' && node.name === 'ОбщаяСхема');
    const catalog = findNode(rootChildren, (node) => node.type === 'Catalog' && node.name === 'Товары');
    assert.strictEqual(common?.singleClickAction, 'openSkdEditor');
    const catalogChildren = (catalog?.children ?? []) as readonly CacheNode[];
    const leaf = findNode(catalogChildren, (node) => node.type === 'Template' && node.name === 'СхемаТоваров');
    assert.strictEqual(leaf?.singleClickAction, 'openSkdEditor');

    const treeNode = buildNode(undefined, {
      label: 'СхемаТоваров',
      kind: 'Template',
      collapsibleState: vscode.TreeItemCollapsibleState.None,
      singleClickCommand: 'openSkdEditor',
    });
    assert.ok(treeNode.command);
    assert.strictEqual(treeNode.command.command, 'onecdev.openSkdEditor');
    assert.strictEqual(treeNode.command.title, 'Открыть редактор СКД');

    const descriptorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-menu-'));
    tempDirs.push(descriptorDir);
    const skdDescriptor = path.join(descriptorDir, 'Схема.xml');
    const textDescriptor = path.join(descriptorDir, 'Текст.xml');
    fs.writeFileSync(skdDescriptor, '<TemplateType>DataCompositionSchema</TemplateType>', 'utf-8');
    fs.writeFileSync(textDescriptor, '<TemplateType>SpreadsheetDocument</TemplateType>', 'utf-8');
    const makeNode = (kind: 'Template' | 'CommonTemplate' | 'Catalog', xmlPath?: string): MetadataNode => {
      const node = new MetadataNode({ label: 'Схема', nodeKind: kind, xmlPath }, vscode.TreeItemCollapsibleState.None);
      node.contextValue = `${kind}-hasXml`;
      return node;
    };
    const menuContext = { getEntries: () => [] };
    const skdNode = makeNode('Template', skdDescriptor);
    const skdMenu = buildNodeMenu(skdNode, menuContext);
    assert.ok(skdMenu.some((item) => item.command === 'onecdev.openSkdEditor'));
    const skdWithOwnCommand = makeNode('Template', skdDescriptor);
    skdWithOwnCommand.command = { command: 'onecdev.openSkdEditor', title: 'Открыть редактор СКД' };
    assert.strictEqual(collectNodeActions(skdWithOwnCommand, menuContext).filter((item) => item.command === 'onecdev.openSkdEditor').length, 1);
    const skdWithOtherCommand = makeNode('CommonTemplate', skdDescriptor);
    skdWithOtherCommand.command = { command: 'onecdev.openXmlFile', title: 'Открыть XML' };
    assert.ok(collectNodeActions(skdWithOtherCommand, menuContext).some((item) => item.command === 'onecdev.openSkdEditor'));
    assert.ok(!collectNodeActions(makeNode('Template', textDescriptor), menuContext).some((item) => item.command === 'onecdev.openSkdEditor'));
    assert.ok(!collectNodeActions(makeNode('Template'), menuContext).some((item) => item.command === 'onecdev.openSkdEditor'));
    assert.ok(!collectNodeActions(makeNode('Catalog', skdDescriptor), menuContext).some((item) => item.command === 'onecdev.openSkdEditor'));
  });

  test('сценарий на реальных фикстурах 2.20 и 2.21: открыть, отредактировать и сохранить', function () {
    const fixtures = [
      path.join(EXAMPLE_GENERATIONS.cf20, 'Reports/ПраваДоступа/Templates/МакетПараметров/Ext/Template.xml'),
      path.join(EXAMPLE_GENERATIONS.cf21, 'Reports/ПраваДоступа/Templates/МакетПараметров/Ext/Template.xml'),
    ];
    skipWithoutCorpus(this, ...fixtures);
    for (const source of fixtures) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-scenario-'));
      tempDirs.push(root);
      const templatePath = path.join(root, 'Ext', 'Template.xml');
      fs.mkdirSync(path.dirname(templatePath), { recursive: true });
      const fixtureXml = fs.readFileSync(source, 'utf-8');
      const unknown = '\t<unknownPlatformNode><value>сохранить</value></unknownPlatformNode>\n';
      fs.writeFileSync(templatePath, fixtureXml.replace('</DataCompositionSchema>', `${unknown}</DataCompositionSchema>`), 'utf-8');

      const scenario = installWebviewScenario();
      try {
        const service = new DataCompositionSchemaService();
        const provider = createProvider(service);
        provider.show('ОсновнаяСхема', templatePath);
        const session = scenario.latestSession();
        session.sendReady();
        let state = lastState(session.panel);
        assert.ok(state.model.dataSets.length > 0);
        assert.ok(state.model.variants.length > 0);
        const dataSetName = state.model.dataSets[0].name;
        const variantName = state.model.variants[0].name;

        session.send({
          type: 'applyEdit',
          sessionId: state.sessionId,
          operation: 'update-field',
          value: 'Пользователь [Пользователь ФИО]: CatalogRef.Пользователи',
          dataSet: dataSetName,
        });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'add-field', value: 'НовыйПоказатель [Новый показатель]: decimal(15,2)', dataSet: dataSetName });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'add-total', value: 'НовыйПоказатель: Сумма' });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'update-parameter', value: 'ПодробныеСведенияОПравахДоступа [Подробные сведения о правах доступа]: xs:boolean = false @use(Always)' });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'set-query', value: 'ВЫБРАТЬ 1 КАК Пользователь', dataSet: dataSetName });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'add-variant', value: 'Новый [Новый вариант]' });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'add-conditionalAppearance', value: 'Цвет = web:Red when Пользователь filled for Пользователь', variant: 'Новый' });
        session.send({ type: 'applyEdit', sessionId: state.sessionId, operation: 'modify-conditionalAppearance', value: 'Цвет = web:Blue when Пользователь filled for Пользователь', variant: 'Новый', index: 0 });
        session.send({ type: 'save', sessionId: state.sessionId });
        state = lastState(session.panel);
        assert.strictEqual(state.status?.kind, 'success', state.status?.message);
        assert.strictEqual(state.errorCount, 0);
        assert.strictEqual(state.dirty, false);
        assert.strictEqual(state.externalChanged, false);
        assert.strictEqual(state.canSave, false);
        session.send({ type: 'save', sessionId: state.sessionId });
        assert.strictEqual(lastState(session.panel).status?.kind, 'idle');
        const saved = fs.readFileSync(templatePath, 'utf-8');
        assert.ok(saved.includes('<unknownPlatformNode><value>сохранить</value></unknownPlatformNode>'));
        assert.ok(saved.includes('<dcsset:name>Новый</dcsset:name>'));
        assert.strictEqual(service.validate({ templatePath, detailed: true }).errors, 0);
        assert.ok(variantName.length > 0);
        provider.dispose();
      } finally {
        scenario.restore();
      }
    }
  });
});
