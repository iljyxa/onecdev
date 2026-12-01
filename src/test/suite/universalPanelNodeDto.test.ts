import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GitMetadataStatusService } from '../../infra/git/GitMetadataStatusService';
import { MetadataNode } from '../../ui/tree/TreeNode';
import { getIconUris } from '../../ui/tree/presentation/icon';
import { buildNodeDto, buildNodeKey } from '../../ui/views/universal/nodeDtoBuilder';

const extensionUri = vscode.Uri.file(path.resolve(__dirname, '../../../'));

function stateFor(node: MetadataNode) {
  return { id: 'n0', key: buildNodeKey(node, ''), hasChildren: false, loaded: false, contextValue: node.contextValue };
}

suite('DTO узла универсальной панели', () => {
  const context = {
    extensionUri,
    getEntries: () => [],
    gitMetadataStatusService: new GitMetadataStatusService(extensionUri.fsPath, null),
    webview: { asWebviewUri: (uri: vscode.Uri) => uri },
  };

  test('владение передаётся отдельно от описания, для заимствованного узла выбирается своя пара SVG', () => {
    const own = new MetadataNode({ label: 'Банки', nodeKind: 'Catalog', ownershipTag: 'OWN' }, vscode.TreeItemCollapsibleState.None);
    const borrowed = new MetadataNode({ label: 'Банки', nodeKind: 'Catalog', ownershipTag: 'BORROWED' }, vscode.TreeItemCollapsibleState.None);
    const plain = new MetadataNode({ label: 'Банки', nodeKind: 'Catalog' }, vscode.TreeItemCollapsibleState.None);
    plain.description = 'Синоним';

    const ownDto = buildNodeDto(own, stateFor(own), context);
    const borrowedDto = buildNodeDto(borrowed, stateFor(borrowed), context);
    const plainDto = buildNodeDto(plain, stateFor(plain), context);
    assert.strictEqual(ownDto.ownership, 'own');
    assert.strictEqual(borrowedDto.ownership, 'borrowed');
    assert.strictEqual(plainDto.ownership, 'unknown');
    assert.strictEqual(ownDto.description, undefined);
    assert.strictEqual(borrowedDto.description, undefined);
    assert.strictEqual(plainDto.description, 'Синоним');
    const borrowedIcons = getIconUris('Catalog', 'BORROWED', extensionUri);
    assert.deepStrictEqual(borrowedDto.icon, { kind: 'asset', lightUri: borrowedIcons.light.toString(), darkUri: borrowedIcons.dark.toString() });
    assert.notDeepStrictEqual(borrowedDto.icon, ownDto.icon);
  });

  test('ошибка преобразования URI основной иконки сохраняет DTO узла', () => {
    const node = new MetadataNode({ label: 'Банки', nodeKind: 'Catalog' }, vscode.TreeItemCollapsibleState.None);
    node.contextValue = undefined;
    const dto = buildNodeDto(node, stateFor(node), {
      ...context,
      webview: { asWebviewUri: () => { throw new Error('Webview недоступна'); } },
    });
    assert.strictEqual(dto.label, 'Банки');
    assert.deepStrictEqual(dto.icon, { kind: 'none' });
    assert.strictEqual(dto.supportMode, 'none');
    assert.deepStrictEqual(dto.inlineActions, []);
    assert.deepStrictEqual(dto.stateIcons, []);
  });

  test('ключ дочернего узла содержит полный контекст и кодирует разделители пути', () => {
    const node = new MetadataNode({
      nodeKind: 'Column', label: 'Номер/код', xmlPath: '/owner.xml', decorationPath: '/decoration.xml',
      ownershipTag: 'BORROWED',
      metaContext: { rootMetaKind: 'Catalog', ownerObjectXmlPath: '/owner.xml', tabularSectionName: 'Первая/вторая' },
    }, vscode.TreeItemCollapsibleState.None);
    const rootKey = buildNodeKey(node, '');
    const expected = ['Column', 'Номер/код', '/owner.xml', '/decoration.xml', '/owner.xml', 'Первая/вторая', 'BORROWED']
      .map(encodeURIComponent).join('~');
    assert.strictEqual(rootKey, expected);
    assert.strictEqual(buildNodeKey(node, 'parent'), `parent/${expected}`);
  });

  test('Git-цель вложенного элемента имеет приоритет над путём декорации и XML', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-node-dto-')));
    try {
      execFileSync('git', ['init', '-q', repo]);
      const changed = path.join(repo, 'Изменённый.xml');
      const absent = path.join(repo, 'Отсутствующий.xml');
      fs.writeFileSync(changed, '<Catalog/>');
      const dtoContext = { ...context, gitMetadataStatusService: new GitMetadataStatusService(repo) };
      const attribute = new MetadataNode({
        label: 'ИНН', nodeKind: 'Attribute', xmlPath: absent, decorationPath: absent,
        gitDecorationTarget: { kind: 'paths', ownerXmlPath: changed, childKind: 'Attribute', paths: [changed] },
      }, vscode.TreeItemCollapsibleState.None);
      const decorated = new MetadataNode({
        label: 'Банки', nodeKind: 'Catalog', xmlPath: changed, decorationPath: absent,
      }, vscode.TreeItemCollapsibleState.None);
      const catalog = new MetadataNode({ label: 'Банки', nodeKind: 'Catalog', xmlPath: changed }, vscode.TreeItemCollapsibleState.None);

      assert.strictEqual(buildNodeDto(attribute, stateFor(attribute), dtoContext).gitStatus, 'added');
      assert.strictEqual(buildNodeDto(decorated, stateFor(decorated), dtoContext).gitStatus, undefined);
      assert.strictEqual(buildNodeDto(catalog, stateFor(catalog), dtoContext).gitStatus, 'added');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
