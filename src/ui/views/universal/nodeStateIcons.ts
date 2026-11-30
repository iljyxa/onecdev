import * as vscode from 'vscode';
import type { RepositoryLockInfo } from '../../../infra/repository/RepositoryLockState';
import { supportIndicatorOf } from '../../support/supportLockReason';
import { formatRepositoryLockTitle } from '../../tree/repositoryLockTitle';
import type { MetadataNode } from '../../tree/TreeNode';
import type { IconDto, TreeNodeStateIconDto } from './_types';

export interface NodeIconContext {
  readonly extensionUri: vscode.Uri;
  readonly webview?: Pick<vscode.Webview, 'asWebviewUri'>;
}

/** Пара SVG `src/icons/{light,dark}/<имя>.svg`: замок с человеком — объект захвачен другим. */
export const REPOSITORY_FOREIGN_LOCK_ICON = 'repo-locked-foreign';

export function buildStateIcons(node: MetadataNode, context: NodeIconContext): TreeNodeStateIconDto[] {
  const contextValue = node.contextValue ?? '';
  const result: TreeNodeStateIconDto[] = [];
  const supportIndicator = supportIndicatorOf(contextValue);
  if (supportIndicator) {
    result.push(themeStateIcon(supportIndicator.icon, supportIndicator.title, context));
  }

  // Замок отвечает на вопрос «могу ли я править здесь»: открыт только при своём захвате.
  // Запрет правки (`-repoEditRestricted`) отдельной иконкой не дублируется — его и
  // обозначает закрытый замок; суффикс нужен только меню (заимствование, перехватчик).
  const lock = node.repositoryLock;
  if (lock) {
    result.push(repositoryLockStateIcon(lock, context));
  } else if (contextValue.includes('-repoConnected') && (node.nodeKind === 'configuration' || node.nodeKind === 'extension')) {
    result.push({ title: 'Подключено к хранилищу', icon: codicon('database') });
  }

  return result;
}

function repositoryLockStateIcon(lock: RepositoryLockInfo, context: NodeIconContext): TreeNodeStateIconDto {
  const title = formatRepositoryLockTitle(lock);
  switch (lock.state) {
    case 'own':
      return { title, icon: codicon('unlock') };
    case 'foreign':
      // В codicon нет замка с человеком: «захвачено другим» — своя пара SVG по темам.
      return themeStateIcon(REPOSITORY_FOREIGN_LOCK_ICON, title, context);
    case 'free':
    case 'own-elsewhere':
      return { title, icon: codicon('lock') };
  }
}

function themeStateIcon(name: string, title: string, context: NodeIconContext): TreeNodeStateIconDto {
  const lightUri = context.webview?.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'src', 'icons', 'light', `${name}.svg`)
  ).toString();
  const darkUri = context.webview?.asWebviewUri(
    vscode.Uri.joinPath(context.extensionUri, 'src', 'icons', 'dark', `${name}.svg`)
  ).toString();
  if (!lightUri || !darkUri) {
    return { title, icon: { kind: 'none' } };
  }
  return { title, icon: { kind: 'asset', lightUri, darkUri } };
}

function codicon(name: string): IconDto {
  return { kind: 'codicon', name };
}
