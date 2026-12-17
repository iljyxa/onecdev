import * as vscode from 'vscode';
import type { MetadataCacheNode, MetadataCacheSnapshot } from '../../infra/cache/MetadataCache';
import type { MetadataNode } from './TreeNode';

/** TreeItem создаётся только в Extension Host. Пока идёт сборка, старое дерево и его связи остаются доступны. */
export async function prepareTreeNodes(
  snapshots: ReadonlyMap<string, MetadataCacheSnapshot>, create: (source: MetadataCacheNode) => MetadataNode
): Promise<{ roots: Map<string, MetadataNode>; parents: WeakMap<MetadataNode, MetadataNode> }> {
  const roots = new Map<string, MetadataNode>();
  const parents = new WeakMap<MetadataNode, MetadataNode>();
  const pending: [MetadataCacheNode, MetadataNode][] = [];
  let built = 0;
  for (const [key, { root }] of snapshots) {
    const node = create(root);
    roots.set(key, node);
    pending.push([root, node]);
  }
  for (const [source, node] of pending) {
    const children: MetadataNode[] = [];
    for (const child of source.children) {
      const item = create(child);
      parents.set(item, node);
      children.push(item);
      if (child.children.length > 0) {
        pending.push([child, item]);
      }
      if (++built % 256 === 0) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    node.replaceChildren(children, vscode.TreeItemCollapsibleState.Collapsed);
  }
  return { roots, parents };
}
