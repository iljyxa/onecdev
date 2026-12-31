import * as vscode from 'vscode';
import type { NodeKind } from '../TreeNode';
import { getIconName } from './iconMap';

const iconUriCache = new Map<string, { light: vscode.Uri; dark: vscode.Uri }>();

/**
 * Возвращает пару URI иконок для светлой и тёмной темы
 * с учётом признака заимствованного объекта.
 */
export function getIconUris(
  nodeKind: NodeKind,
  ownershipTag: 'OWN' | 'BORROWED' | undefined,
  extensionUri: vscode.Uri
): { light: vscode.Uri; dark: vscode.Uri } {
  const base = getIconName(nodeKind);
  const name = ownershipTag === 'BORROWED' ? `${base}-borrowed` : base;
  const cacheKey = `${extensionUri.toString()}\0${name}`;
  const cached = iconUriCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const uris = {
    light: vscode.Uri.joinPath(extensionUri, 'src', 'icons', 'light', `${name}.svg`),
    dark: vscode.Uri.joinPath(extensionUri, 'src', 'icons', 'dark', `${name}.svg`),
  };
  iconUriCache.set(cacheKey, uris);
  return uris;
}

