/**
 * Применение свойств к только что созданному MCP add-инструментом объекту.
 *
 * Создание и заполнение свойств — один вызов агента, но разные слои:
 * XML-генератор создаёт минимальный объект (его байт-golden не трогаем),
 * а `synonym`/`comment`/`properties`/`type` применяются существующим
 * `McpPropertyService` к узлу созданного элемента. Так переиспользуются
 * валидация, порядок свойств и сохранение BOM/EOL.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { ChildTag } from '../../domain/ChildTag';
import { getMetaFolder, type MetaKind } from '../../domain/MetaTypes';
import { MetadataNode } from '../tree/TreeNode';
import type {
  McpPropertyService,
  McpSetPropertiesAppliedItem,
  McpSetPropertiesFailedItem,
} from './McpPropertyService';

export interface CreationPropertiesInput {
  readonly properties: Record<string, unknown>;
  readonly type?: unknown;
}

export interface CreationPropertiesReport {
  readonly applied: readonly McpSetPropertiesAppliedItem[];
  readonly failed: readonly McpSetPropertiesFailedItem[];
}

export interface CreationPropertiesOutcome {
  readonly changedFiles: readonly string[];
  readonly report?: CreationPropertiesReport;
}

/**
 * Разбирает необязательные аргументы создания до мутации, чтобы невалидный
 * тип аргумента не оставлял полу-созданный объект. Явные `synonym`/`comment`
 * перекрывают одноимённые ключи из `properties`.
 */
export function readCreationPropertiesInput(args: Record<string, unknown>): CreationPropertiesInput {
  const rawProperties = args.properties;
  if (
    rawProperties !== undefined &&
    (typeof rawProperties !== 'object' || rawProperties === null || Array.isArray(rawProperties))
  ) {
    throw new Error('Параметр properties должен быть объектом вида { Свойство: значение }.');
  }
  if (args.synonym !== undefined && typeof args.synonym !== 'string') {
    throw new Error('Параметр synonym должен быть строкой.');
  }
  if (args.comment !== undefined && typeof args.comment !== 'string') {
    throw new Error('Параметр comment должен быть строкой.');
  }
  const properties: Record<string, unknown> = rawProperties === undefined
    ? {}
    : { ...(rawProperties as Record<string, unknown>) };
  if (typeof args.synonym === 'string') {
    properties.Synonym = args.synonym;
  }
  if (typeof args.comment === 'string') {
    properties.Comment = args.comment;
  }
  return args.type === undefined ? { properties } : { properties, type: args.type };
}

export function hasCreationProperties(input: CreationPropertiesInput): boolean {
  return Object.keys(input.properties).length > 0 || input.type !== undefined;
}

export function applyCreationProperties(
  service: McpPropertyService,
  node: MetadataNode,
  input: CreationPropertiesInput
): CreationPropertiesOutcome {
  if (!hasCreationProperties(input)) {
    return { changedFiles: [] };
  }
  const applied: McpSetPropertiesAppliedItem[] = [];
  const failed: McpSetPropertiesFailedItem[] = [];
  const changedFiles = new Set<string>();
  if (Object.keys(input.properties).length > 0) {
    const result = service.setProperties(node, input.properties);
    applied.push(...result.applied);
    failed.push(...result.failed);
    for (const file of result.changedFiles) {
      changedFiles.add(file);
    }
  }
  if (input.type !== undefined) {
    try {
      const result = service.setType(node, 'Type', input.type);
      if (result.success) {
        applied.push({ propertyKey: 'Type', changed: result.changed, message: result.message });
      } else {
        failed.push({ propertyKey: 'Type', message: result.message });
      }
      for (const file of result.changedFiles) {
        changedFiles.add(file);
      }
    } catch (error) {
      failed.push({ propertyKey: 'Type', message: String(error).replace(/^Error:\s*/, '') });
    }
  }
  return { changedFiles: [...changedFiles], report: { applied, failed } };
}

export function createRootMetadataNode(kind: MetaKind, configRoot: string, name: string): MetadataNode {
  // Все ROOT_ADD_KINDS имеют folder (проверено ROOT_ADD_KINDS-тестом), String убирает null без ветки.
  const folder = String(getMetaFolder(kind));
  return new MetadataNode({
    label: name,
    nodeKind: kind,
    xmlPath: path.join(configRoot, folder, `${name}.xml`),
  }, vscode.TreeItemCollapsibleState.None);
}

export function createChildMetadataNode(
  childTag: ChildTag | 'Column',
  ownerNode: MetadataNode,
  name: string
): MetadataNode {
  const ownerObjectXmlPath = String(ownerNode.metaContext?.ownerObjectXmlPath ?? ownerNode.xmlPath);
  const metaContext = {
    rootMetaKind: ownerNode.metaContext?.rootMetaKind ?? ownerNode.nodeKind,
    ownerObjectXmlPath,
    ...(childTag === 'Column' ? { tabularSectionName: ownerNode.textLabel } : {}),
    ...(childTag === 'Method' ? { urlTemplateName: ownerNode.textLabel } : {}),
  };
  return new MetadataNode({
    label: name,
    nodeKind: childTag === 'Column' ? 'Column' : childTag,
    xmlPath: ownerObjectXmlPath,
    metaContext,
  }, vscode.TreeItemCollapsibleState.None);
}
