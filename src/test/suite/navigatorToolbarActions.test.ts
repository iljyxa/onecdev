import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createUniversalPanelFixture } from './support/universalPanelHarness';
import type { MetadataNode } from '../../ui/tree/TreeNode';
import { SELECTIVE_LOAD_TITLE } from '../../ui/commands/ext/SelectiveLoadCommand';
import { buildNavigatorToolbarMenus } from '../../ui/views/universal/navigatorToolbarActions';

suite('Быстрые действия навигатора', () => {
  const context = { busy: false, standalone: { configured: false, state: 'unconfigured' }, handoff: 'none' as const, catalogOpen: false };
  test('команды разделённых кнопок и шесть групп дополнительных действий', () => {
    const menus = buildNavigatorToolbarMenus(context);
    assert.deepStrictEqual(menus.update.map(item => item.id), ['onecdev.loadSelectedObjects']);
    assert.deepStrictEqual(menus.run.map(item => item.id), ['onecdev.debug.start']);
    assert.equal(menus.more.length, 6);
    const ids = menus.more.flatMap(group => group.children?.map(item => item.id) ?? []);
    assert.ok(ids.includes('onecdev.configuration.validate'));
    assert.ok(ids.includes('onecdev.platformCheck.syntax'));
    assert.ok(ids.includes('onecdev.platformCheck.configuration'));
    assert.ok(ids.includes('onecdev.bslBaseline.configure'));
    assert.ok(ids.includes('onecdev.externalObject.import'));
    assert.equal(ids.includes('onecdev.debug.handoffToAgent'), false);
    assert.equal(ids.includes('onecdev.standalone.start'), false);
  });
  test('#413 название загрузки изменённых объектов согласовано в меню, палитре и диалоге', () => {
    const expected = 'Загрузить изменённые объекты в базу';
    assert.strictEqual(SELECTIVE_LOAD_TITLE, expected);
    const menus = buildNavigatorToolbarMenus(context);
    assert.strictEqual(menus.update[0].id, 'onecdev.loadSelectedObjects');
    assert.strictEqual(menus.update[0].label, expected);
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf-8')) as {
      contributes: { commands: { command: string; title: string }[] };
    };
    assert.strictEqual(manifest.contributes.commands.find(item => item.command === 'onecdev.loadSelectedObjects')?.title, expected);
  });
  test('состояние сервера, отладки, каталога и замка учитывается при построении меню', () => {
    for (const state of ['running', 'busy', 'stopped', 'unresponsive', 'stale']) {
      for (const handoff of ['available', 'granted'] as const) {
        const menus = buildNavigatorToolbarMenus({ ...context, busy: true, standalone: { configured: true, state }, handoff, catalogOpen: true });
        const items = menus.more.flatMap(group => group.children ?? []);
        const item = (id: string) => items.find(entry => entry.id === `onecdev.${id}`);
        assert.equal(menus.update[0].enabled, false);
        assert.equal(menus.run[0].enabled, false);
        assert.equal(item('standalone.start')?.enabled, state !== 'running' && state !== 'busy');
        assert.equal(item('standalone.stop')?.enabled, ['running', 'unresponsive', 'stale'].includes(state));
        assert.equal(item('standalone.restart')?.enabled, state !== 'busy');
        assert.equal(item('standalone.openWebClient')?.enabled, state !== 'busy');
        assert.equal(Boolean(item('debug.handoffToAgent')), handoff === 'available');
        assert.equal(Boolean(item('debug.revokeHandoff')), handoff === 'granted');
        assert.equal(item('bslTemplates.previewCatalog')?.enabled, true);
        assert.equal(item('platformCheck.syntax')?.enabled, false);
        assert.equal(item('platformCheck.configuration')?.enabled, false);
      }
    }
  });
  test('webview запрашивает актуальные действия и выполняет корневую команду в выбранном проекте', async function () {
    this.timeout(15000);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const fixture = createUniversalPanelFixture(undefined, undefined, undefined, undefined, () => ({ busy: true, handoff: 'granted', catalogOpen: true }));
    const command = 'onecdev.configuration.validate';
    const nodes: MetadataNode[] = [];
    const registration = vscode.commands.registerCommand(command, (node: MetadataNode) => nodes.push(node));
    const originalPick = vscode.window.showQuickPick;
    let picked = 0;
    let cancel = false;
    const wait = async (condition: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!condition()) {
        assert.ok(Date.now() < deadline, 'Нет ответа навигатора');
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    };
    try {
      fixture.provider.refreshToolbar();
      assert.ok(fixture.postedMessages.some(message => Boolean((message as { state?: { toolbarMenus?: unknown } }).state?.toolbarMenus)));
      fixture.sendRequest('refreshToolbarMenus');
      await wait(() => fixture.postedMessages.some(message => Boolean((message as { payload?: { toolbarMenus?: unknown } }).payload?.toolbarMenus)));
      vscode.window.showQuickPick = ((items: readonly unknown[]) => {
        picked++;
        return Promise.resolve(cancel ? undefined : items[1]);
      }) as typeof vscode.window.showQuickPick;
      await vscode.window.showTextDocument(vscode.Uri.file(path.resolve(__dirname, '../../../package.json')));
      cancel = true;
      fixture.send({ type: 'command', command });
      await wait(() => picked === 1);
      assert.equal(nodes.length, 0);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      cancel = false;
      fixture.send({ type: 'command', command });
      await wait(() => nodes.length === 1);
      assert.equal(picked, 2);
      assert.equal(nodes[0].nodeKind, 'extension');
      assert.ok(nodes[0].xmlPath);
      // Активный файл из расширения определяет цель, даже когда выделения в дереве нет.
      await vscode.window.showTextDocument(vscode.Uri.file(nodes[0].xmlPath));
      fixture.send({ type: 'command', command });
      await wait(() => nodes.length === 2);
      assert.equal(nodes[1].nodeKind, 'extension');
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      const root = fixture.rootNodes.find(item => item.kind === 'configuration');
      assert.ok(root);
      const child = (await fixture.loadChildren(root.id))[0];
      assert.ok(child);
      fixture.send({ type: 'command', command: 'selectNode', payload: { nodeId: child.id } });
      fixture.send({ type: 'command', command });
      await wait(() => nodes.length === 3);
      assert.equal(picked, 2);
      assert.equal(nodes[2].nodeKind, 'configuration');
      fixture.send({ type: 'command', command: 'selectNode', payload: { nodeId: root.id } });
      fixture.send({ type: 'command', command });
      await wait(() => nodes.length === 4);
      assert.equal(nodes[3].nodeKind, 'configuration');
      const extensions = fixture.rootNodes.find(item => item.kind === 'extensions-root');
      assert.ok(extensions);
      const extension = (await fixture.loadChildren(extensions.id))[0];
      assert.ok(extension);
      fixture.send({ type: 'command', command: 'selectNode', payload: { nodeId: extension.id } });
      fixture.send({ type: 'command', command });
      await wait(() => nodes.length === 5);
      assert.equal(nodes[4].nodeKind, 'extension');
      const single = createUniversalPanelFixture(undefined, undefined, fixture.treeProvider.getEntries().filter(entry => entry.kind === 'cf'));
      try {
        single.send({ type: 'command', command });
        await wait(() => nodes.length === 6);
        assert.equal(nodes[5].nodeKind, 'configuration');
        assert.equal(picked, 2);
      } finally {
        single.dispose();
      }
    } finally {
      registration.dispose();
      fixture.dispose();
      vscode.window.showQuickPick = originalPick;
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });
});
