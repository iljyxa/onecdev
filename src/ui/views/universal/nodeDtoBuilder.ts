import type {
  GitMetadataStatusService,
  MetadataGitDecorationStatus,
  MetadataGitDecorationTarget,
} from '../../../infra/git/GitMetadataStatusService';
import { supportModeDtoOf } from '../../support/supportLockReason';
import type { MetadataNode } from '../../tree/TreeNode';
import { getIconUris } from '../../tree/presentation/icon';
import type { IconDto, OwnershipKind, TreeNodeDto } from './_types';
import { buildInlineNodeActions, buildNodeMenu, type NodeMenuContext } from './nodeContextMenu';
import { buildNativeFormMenuContext } from './nativeFormMenu';
import { buildStateIcons, type NodeIconContext } from './nodeStateIcons';

interface NodeDtoContext extends NodeMenuContext, NodeIconContext {
  readonly gitMetadataStatusService: Pick<GitMetadataStatusService, 'getStatus'>;
}

interface NodeDtoState extends Pick<TreeNodeDto, 'id' | 'key' | 'hasChildren' | 'loaded' | 'children'> {
  readonly contextValue: string | undefined;
}

export function buildNodeDto(node: MetadataNode, state: NodeDtoState, context: NodeDtoContext): TreeNodeDto {
  const actions = buildNodeMenu(node, context);
  return {
    id: state.id,
    key: state.key,
    label: node.textLabel,
    description: nodeDescription(node),
    icon: buildIcon(node, context),
    kind: node.nodeKind,
    ownership: ownership(node),
    supportMode: supportModeDtoOf(state.contextValue ?? ''),
    hasChildren: state.hasChildren,
    loaded: state.loaded,
    children: state.children,
    actions,
    nativeMenuContext: buildNativeFormMenuContext(node, state.id, state.key, actions),
    inlineActions: buildInlineNodeActions(node),
    stateIcons: buildStateIcons(node, context),
    gitStatus: resolveGitStatus(node, context.gitMetadataStatusService),
  };
}

export function buildNodeKey(node: MetadataNode, parentKey: string): string {
  const ctx = node.metaContext;
  const segment = [
    node.nodeKind,
    node.textLabel,
    node.xmlPath ?? '',
    node.model.decorationPath ?? '',
    ctx?.ownerObjectXmlPath ?? '',
    ctx?.tabularSectionName ?? '',
    node.ownershipTag ?? '',
  ].map((p) => encodeURIComponent(p)).join('~');
  return parentKey ? `${parentKey}/${segment}` : segment;
}

function nodeDescription(node: MetadataNode): string | undefined {
  if (node.ownershipTag) {
    return undefined;
  }
  return typeof node.description === 'string' ? node.description : undefined;
}

function buildIcon(node: MetadataNode, context: NodeIconContext): IconDto {
  try {
    const iconUris = getIconUris(node.nodeKind, node.ownershipTag, context.extensionUri);
    const lightUri = context.webview?.asWebviewUri(iconUris.light).toString();
    const darkUri = context.webview?.asWebviewUri(iconUris.dark).toString();
    if (!lightUri || !darkUri) {
      return { kind: 'none' };
    }
    return { kind: 'asset', lightUri, darkUri };
  } catch {
    return { kind: 'none' };
  }
}

function ownership(node: MetadataNode): OwnershipKind {
  if (node.ownershipTag === 'OWN') {return 'own';}
  if (node.ownershipTag === 'BORROWED') {return 'borrowed';}
  return 'unknown';
}

function resolveGitStatus(
  node: MetadataNode,
  gitMetadataStatusService: NodeDtoContext['gitMetadataStatusService']
): MetadataGitDecorationStatus | undefined {
  const target = resolveGitTarget(node);
  return target ? gitMetadataStatusService.getStatus(target) : undefined;
}

function resolveGitTarget(node: MetadataNode): MetadataGitDecorationTarget | undefined {
  if (node.model.gitDecorationTarget) {
    return node.model.gitDecorationTarget;
  }

  const resourcePath = node.model.decorationPath ?? node.xmlPath;
  if (!resourcePath) {
    return undefined;
  }

  return {
    kind: 'paths',
    ownerXmlPath: resourcePath,
    childKind: node.nodeKind,
    paths: [resourcePath],
  };
}
