import type { MetadataNode } from '../../tree/TreeNode';
import type { NodeMenuItemDto } from './nodeContextMenu';

const COMMAND_PREFIX = 'onecdev.';
const FORM_MENU_PREFIX = 'onecdev.formMenu.';

export const NATIVE_FORM_MENU_COMMANDS: readonly string[] = [
  'onecdev.openFormModule',
  'onecdev.openXmlFile',
  'onecdev.addMetadata',
  'onecdev.help.add',
  'onecdev.borrowToExtension',
  'onecdev.cfe.addMethodInterceptor',
  'onecdev.removeMetadata',
  'onecdev.repository.lock',
  'onecdev.repository.commit',
  'onecdev.repository.unlock',
  'onecdev.showProperties',
  'onecdev.repository.update',
  'onecdev.repository.updateToVersion',
  'onecdev.repository.objectHistory',
  'onecdev.metadata.info',
  'onecdev.metadata.validate',
  'onecdev.form.info',
  'onecdev.form.validate',
  'onecdev.form.editor',
];

export function nativeFormMenuCommandId(command: string): string {
  return FORM_MENU_PREFIX + command.slice(COMMAND_PREFIX.length);
}

export function isNativeFormMenuNode(node: Pick<MetadataNode, 'nodeKind' | 'xmlPath'>): boolean {
  return Boolean(node.xmlPath) && (node.nodeKind === 'Form' || node.nodeKind === 'CommonForm');
}

/** Для статического меню VS Code передаём только доступность и адрес узла. */
export function buildNativeFormMenuContext(
  node: Pick<MetadataNode, 'nodeKind' | 'xmlPath'>,
  nodeId: string,
  nodeKey: string,
  menu: readonly NodeMenuItemDto[],
): Readonly<Record<string, string | boolean>> | undefined {
  if (!isNativeFormMenuNode(node) || menu.length === 0) {return undefined;}
  const context: Record<string, string | boolean> = {
    onecdevFormMenuNodeId: nodeId,
    onecdevFormMenuNodeKey: nodeKey,
    preventDefaultContextMenuItems: true,
  };
  for (const item of menu) {
    if (item.id === 'submenu:repository') {
      context.onecdevFormMenuRepository = true;
    } else if (item.id === 'submenu:check') {
      context.onecdevFormMenuCheck = true;
    }
    for (const action of item.children ?? [item]) {
      // Новое действие остаётся доступно через Vue, пока его нет в манифесте пилота.
      if (!NATIVE_FORM_MENU_COMMANDS.includes(action.command)) {return undefined;}
      context[nativeFormMenuCommandId(action.command)] = true;
    }
  }
  return context;
}
