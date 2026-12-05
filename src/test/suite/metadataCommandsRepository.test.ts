import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import type { CommandServices } from '../../ui/commands/_shared';
import { addMetadata } from '../../ui/commands/metadata/AddMetadataCommand';
import { removeMetadata } from '../../ui/commands/metadata/RemoveMetadataCommand';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { createLockWorkspace, lockFixturePath, must } from './support/repositoryLockFixtures';

const binding = { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' };

suite('issue #250: команды навигатора и захват корня', () => {
  for (const configKind of ['cf', 'cfe'] as const) {
    test(`${configKind}: проверка до диалога и повторно перед записью`, async () => {
      const ws = await createLockWorkspace(binding);
      const originals = {
        showErrorMessage: vscode.window.showErrorMessage,
        showInputBox: vscode.window.showInputBox,
        showQuickPick: vscode.window.showQuickPick,
      };
      try {
        const configRoot = configKind === 'cf' ? ws.configRoot : path.join(ws.workspaceRoot, 'src', 'cfe', 'EVOLC');
        const name = configKind === 'cf' ? 'Контрагенты' : 'ев_РабочийПроцесс';
        if (configKind === 'cfe') {
          const fixture = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');
          fs.mkdirSync(path.dirname(configRoot), { recursive: true });
          fs.cpSync(fixture, configRoot, { recursive: true });
          const cfRoot = getRootLockName(ws.target);
          ws.service.lockState.applyLock(ws.target, { anchor: cfRoot, members: [cfRoot] });
        }
        const target = must(ws.service.resolveTargetByConfigRoot(configRoot), configRoot);
        assert.strictEqual(target.configKind, configKind);
        await ws.service.saveBinding(target, binding);
        const root = getRootLockName(target);
        const object = `Справочник.${name}`;
        ws.service.lockState.applyLock(target, { anchor: object, members: [object] });

        const group = new MetadataNode({
          label: 'Справочники', nodeKind: 'group-type',
          addMetadataTarget: { kind: 'root', configRoot, configKind, targetKind: 'Catalog' },
        }, vscode.TreeItemCollapsibleState.None);
        const xmlPath = path.join(configRoot, 'Catalogs', `${name}.xml`);
        const catalog = new MetadataNode({ label: name, nodeKind: 'Catalog', xmlPath, canRemoveMetadata: true },
          vscode.TreeItemCollapsibleState.None);
        const manifest = path.join(configRoot, 'Configuration.xml');
        const before = fs.readFileSync(manifest);
        const services = { repositoryService: ws.service } as CommandServices;
        const errors: string[] = [];
        let dialogs = 0;
        const releaseRoot = (): void => {
          ws.service.lockState.applyUnlock(target, { anchor: root, members: [root], recursive: false, isRoot: true });
        };
        vscode.window.showErrorMessage = (message: string) => {
          errors.push(message);
          return Promise.resolve(undefined);
        };
        vscode.window.showInputBox = () => {
          dialogs++;
          releaseRoot();
          return Promise.resolve('НовыйСправочник');
        };
        vscode.window.showQuickPick = (() => {
          dialogs++;
          releaseRoot();
          return Promise.resolve({ label: 'Удалить' });
        }) as unknown as typeof vscode.window.showQuickPick;

        await addMetadata(group, services);
        await removeMetadata(catalog, services);
        assert.strictEqual(dialogs, 0);
        assert.strictEqual(errors.length, 2);

        ws.service.lockState.applyLock(target, { anchor: root, members: [root] });
        await addMetadata(group, services);
        ws.service.lockState.applyLock(target, { anchor: root, members: [root] });
        await removeMetadata(catalog, services);
        assert.strictEqual(dialogs, 2);
        assert.strictEqual(errors.length, 4);
        for (const error of errors) {
          assert.match(error, /корень.+не захвачен/i);
        }

        ws.service.lockState.applyUnlock(target, { anchor: object, members: [object], recursive: false, isRoot: false });
        ws.service.lockState.applyLock(target, { anchor: root, members: [root] });
        await removeMetadata(catalog, services);
        assert.strictEqual(dialogs, 2);
        assert.strictEqual(errors[4], 'Удаление запрещено: объект не захвачен в хранилище.');
        assert.deepStrictEqual(fs.readFileSync(manifest), before);
        assert.ok(fs.existsSync(xmlPath));
      } finally {
        Object.assign(vscode.window, originals);
        ws.dispose();
      }
    });
  }

  test('для удаления реквизита нужен захват владельца при свободном корне', async () => {
    const ws = await createLockWorkspace(binding);
    const { showErrorMessage, showQuickPick } = vscode.window;
    try {
      const ownerObjectXmlPath = path.join(ws.configRoot, 'Catalogs', 'Контрагенты.xml');
      const attribute = new MetadataNode({
        label: 'ИНН', nodeKind: 'Attribute', xmlPath: ownerObjectXmlPath, canRemoveMetadata: true,
        metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath },
      }, vscode.TreeItemCollapsibleState.None);
      const services = { repositoryService: ws.service } as CommandServices;
      const errors: string[] = [];
      let confirmations = 0;
      vscode.window.showErrorMessage = (message: string) => {
        errors.push(message);
        return Promise.resolve(undefined);
      };
      vscode.window.showQuickPick = () => {
        confirmations++;
        return Promise.resolve(undefined);
      };

      await removeMetadata(attribute, services);
      assert.deepStrictEqual(errors, ['Удаление запрещено: объект не захвачен в хранилище.']);
      assert.strictEqual(confirmations, 0);

      const owner = 'Справочник.Контрагенты';
      ws.service.lockState.applyLock(ws.target, { anchor: owner, members: [owner] });
      await removeMetadata(attribute, services);
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(confirmations, 1);
    } finally {
      Object.assign(vscode.window, { showErrorMessage, showQuickPick });
      ws.dispose();
    }
  });
});
