/**
 * Типы данных, передаваемые между хостом и Vue-webview универсальной панели.
 * Зеркалируют DTO из src-ui/shared/types/ — дублирование оправдано,
 * так как src/ui/ и src-ui/ живут в разных tsconfig-проектах.
 */

import type { SupportModeDto } from '../../support/supportLockReason';
import type { NodeMenuItemDto } from './nodeContextMenu';

/** Признак принадлежности объекта к основной конфигурации или расширению */
export type OwnershipKind = 'own' | 'borrowed' | 'unknown';

/** DTO иконки */
export interface IconDto {
  readonly kind: 'codicon' | 'metadata' | 'asset' | 'none';
  readonly name?: string;
  readonly lightUri?: string;
  readonly darkUri?: string;
  readonly ariaLabel?: string;
}

export interface TreeNodeStateIconDto {
  readonly title: string;
  readonly icon: IconDto;
}

/** DTO узла дерева метаданных для Vue-webview */
export interface TreeNodeDto {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly icon?: IconDto;
  readonly kind?: string;
  readonly ownership?: OwnershipKind;
  /** Режим поддержки: none / editable / locked / removed (снят с поддержки) */
  readonly supportMode?: SupportModeDto;
  readonly hasChildren: boolean;
  readonly loaded: boolean;
  readonly children?: TreeNodeDto[];
  readonly actions: NodeMenuItemDto[];
  readonly nativeMenuContext?: Readonly<Record<string, string | boolean>>;
  readonly inlineActions?: NodeMenuItemDto[];
  readonly stateIcons?: TreeNodeStateIconDto[];
  readonly gitStatus?: 'added' | 'modified' | 'deleted';
}
