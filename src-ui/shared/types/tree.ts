import type { IconDto } from './icon';

/** Признак принадлежности объекта к основной конфигурации или расширению */
export type OwnershipKind = 'own' | 'borrowed' | 'unknown';

/** Режим поддержки объекта */
export type SupportMode = 'none' | 'editable' | 'locked' | 'removed';

/**
 * Действие, доступное для узла дерева. Раскладку меню задаёт host (`nodeContextMenu.ts`):
 * соседние пункты с разной `group` разделяются линией, пункт с `children` — подменю
 * (его `command` пустой, выбрать можно только лист).
 */
export interface TreeNodeActionDto {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconDto;
  readonly command: string;
  readonly enabled?: boolean;
  readonly group?: string;
  readonly children?: readonly TreeNodeActionDto[];
}

/** Служебная иконка состояния узла: поддержка, хранилище, ограничения */
export interface TreeNodeStateIconDto {
  readonly title: string;
  readonly icon: IconDto;
}

/**
 * DTO узла дерева метаданных.
 * Передаётся от host к webview для отрисовки.
 */
export interface TreeNodeDto {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly icon?: IconDto;
  readonly kind?: string;
  readonly ownership?: OwnershipKind;
  readonly supportMode?: SupportMode;
  readonly hasChildren: boolean;
  readonly loaded: boolean;
  readonly children?: TreeNodeDto[];
  readonly actions: TreeNodeActionDto[];
  readonly nativeMenuContext?: Readonly<Record<string, string | boolean>>;
  readonly inlineActions?: TreeNodeActionDto[];
  readonly stateIcons?: TreeNodeStateIconDto[];
  readonly gitStatus?: 'added' | 'modified' | 'deleted';
  readonly defaultCommand?: string;
}
