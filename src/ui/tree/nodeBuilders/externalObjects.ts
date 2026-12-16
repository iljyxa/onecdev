import * as vscode from 'vscode';
import type { ProjectExternalObject } from '../../../infra/xml/external/externalProject';
import { MetadataNode } from '../TreeNode';

function externalNode(label: string, children: MetadataNode[], parents: WeakMap<MetadataNode, MetadataNode>, xmlPath?: string) {
  const node = new MetadataNode({
    label, nodeKind: 'group-type', xmlPath, hidePropertiesCommand: true,
    childrenLoader: children.length ? () => children : undefined,
  }, children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
  for (const child of children) {parents.set(child, node);}
  if (xmlPath) {
    node.command = { command: 'onecdev.openXmlFile', title: 'Открыть исходник', arguments: [node] };
  }
  return node;
}

export function externalRoots(objects: ProjectExternalObject[], parents: WeakMap<MetadataNode, MetadataNode>): MetadataNode[] {
  const roots: MetadataNode[] = [];
  for (const kind of ['epf', 'erf'] as const) {
    const children = objects.filter(o => o.kind === kind).map(o => {
      const files = o.files.map(({ label, file }) => {
        const node = externalNode(label, [], parents, file);
        node.model.externalKind = 'source';
        return node;
      });
      const node = externalNode(o.name, files, parents, o.xml);
      node.model.externalKind = 'object';
      return node;
    });
    if (children.length) {
      roots.push(externalNode(kind === 'epf' ? 'Внешние обработки' : 'Внешние отчёты', children, parents));
    }
  }
  return roots;
}
