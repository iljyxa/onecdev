/**
 * Чтение модели управляемой формы для визуального редактора: дерево элементов,
 * реквизиты, команды, параметры, события, свойства (через общую схему
 * `PropertySchema`) и структурированный макет предпросмотра.
 */
import * as path from 'path';
import { KNOWN_FORM_EVENTS } from './builders/formBuilderShared';
import {
  buildFormPropertyFields,
  attributePropertySpecs,
  commandPropertySpecs,
  elementPropertySpecs,
  formPropertySpecs,
  parameterPropertySpecs,
  type FormFieldSpec,
} from './FormPropertySchema';
import { attr, extractLocalizedContent } from './FormShared';
import {
  allowedEventsForKind,
  elementKindForTag,
  isFormElementTag,
  previewKindFor,
} from './FormElementTags';
import { formatType } from './FormInfoService';
import {
  directChildren,
  findDirectChild,
  findRootChild,
  findRootChildItems,
  rootFormRange,
  type DirectChildRange,
} from './FormEditorXml';
import type {
  FormEditorAttributeNode,
  FormEditorCommandAction,
  FormEditorCommandNode,
  FormEditorElementNode,
  FormEditorEvent,
  FormEditorParameterNode,
  FormEditorPropertyField,
  FormEditorSnapshot,
  FormPreviewNode,
} from './FormEditorTypes';

export function formModulePath(formPath: string): string {
  return path.join(path.dirname(formPath), 'Form', 'Module.bsl');
}

export function formNameFromPath(formPath: string): string {
  const parts = formPath.replace(/\\/g, '/').split('/');
  for (let i = parts.length - 1; i >= 0; i--) {
    if ((parts[i] === 'Forms' || parts[i] === 'CommonForms') && i + 1 < parts.length) {
      return parts[i + 1];
    }
  }
  const base = path.basename(formPath, '.xml');
  if (base !== 'Form') {
    return base;
  }
  const parent = path.basename(path.dirname(path.dirname(formPath)));
  return parent === '.' ? base : parent;
}

export function readFormVersion(xml: string): string {
  return /<Form\b[^>]*\bversion="([^"]+)"/.exec(xml)?.[1] ?? '2.21';
}

export function extractModuleHandlers(moduleText: string): string[] {
  const names: string[] = [];
  const re = /(?:^|\n)\s*(?:Процедура|Procedure|Функция|Function)\s+([A-Za-zА-ЯЁа-яё_][A-Za-z0-9А-ЯЁа-яё_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(moduleText)) !== null) {
    if (!names.includes(match[1])) {
      names.push(match[1]);
    }
  }
  return names;
}

export function hasModuleHandler(moduleText: string, handler: string): boolean {
  return new RegExp(
    `(?:^|\\n)\\s*(?:Процедура|Procedure|Функция|Function)\\s+${handler.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`,
    'i',
  ).test(moduleText);
}

function directChildText(xml: string, parent: DirectChildRange, tag: string): string | undefined {
  const child = findDirectChild(xml, parent, tag);
  if (!child) {
    return undefined;
  }
  if (child.selfClosing) {
    return '';
  }
  const inner = xml.slice(child.openEnd, child.closeStart);
  if (tag === 'Title' || tag === 'ToolTip' || tag === 'InputHint') {
    return extractLocalizedContent(inner) ?? inner.trim();
  }
  return inner.trim();
}

function parseEvents(xml: string, parent: DirectChildRange): FormEditorEvent[] {
  const eventsContainer = findDirectChild(xml, parent, 'Events');
  if (!eventsContainer || eventsContainer.selfClosing) {
    return [];
  }
  const result: FormEditorEvent[] = [];
  for (const event of directChildren(xml, eventsContainer)) {
    if (event.tag !== 'Event') {
      continue;
    }
    const name = attr(event.attrs, 'name');
    if (!name) {
      continue;
    }
    const handler = event.selfClosing ? '' : xml.slice(event.openEnd, event.closeStart).trim();
    const callType = attr(event.attrs, 'callType');
    result.push({ name, handler, ...(callType ? { callType } : {}) });
  }
  return result;
}

function propertyValues(
  xml: string,
  range: DirectChildRange,
  specs: readonly FormFieldSpec[],
): Record<string, string | boolean | number | undefined> {
  const values: Record<string, string | boolean | number | undefined> = {};
  for (const spec of specs) {
    const raw = directChildText(xml, range, spec.key);
    if (raw === undefined) {
      values[spec.key] = undefined;
    } else if (spec.kind === 'boolean') {
      values[spec.key] = raw === 'true';
    } else if (spec.kind === 'number') {
      values[spec.key] = raw === '' ? undefined : (Number.isNaN(Number(raw)) ? raw : Number(raw));
    } else {
      values[spec.key] = raw;
    }
  }
  return values;
}

function parseElementNode(xml: string, range: DirectChildRange, parent: string | null): FormEditorElementNode {
  const tag = range.tag;
  const kind = elementKindForTag(tag);
  const name = attr(range.attrs, 'name') ?? '';
  const id = attr(range.attrs, 'id') ?? '';
  const specs = elementPropertySpecs(kind);
  const values = propertyValues(xml, range, specs);
  const titleRaw = directChildText(xml, range, 'Title');
  const dataPath = directChildText(xml, range, 'DataPath');
  const commandName = directChildText(xml, range, 'CommandName');
  const properties: FormEditorPropertyField[] = buildFormPropertyFields(specs, values);
  const childItems = findDirectChild(xml, range, 'ChildItems');
  const children = childItems && !childItems.selfClosing
    ? directChildren(xml, childItems)
      .filter((child) => isFormElementTag(child.tag))
      .map((child) => parseElementNode(xml, child, name))
    : [];
  return {
    tag,
    kind,
    name,
    id,
    ...(titleRaw ? { title: titleRaw } : {}),
    ...(dataPath ? { dataPath } : {}),
    ...(commandName ? { commandName } : {}),
    parent,
    events: parseEvents(xml, range),
    allowedEvents: allowedEventsForKind(kind),
    properties,
    children,
    previewKind: previewKindFor(kind),
  };
}

function readElements(xml: string): FormEditorElementNode[] {
  const rootCi = findRootChildItems(xml);
  if (!rootCi || rootCi.selfClosing) {
    return [];
  }
  return directChildren(xml, rootCi)
    .filter((child) => isFormElementTag(child.tag))
    .map((child) => parseElementNode(xml, child, null));
}

function parseAttributes(xml: string): FormEditorAttributeNode[] {
  const container = findRootChild(xml, 'Attributes');
  if (!container || container.selfClosing) {
    return [];
  }
  const result: FormEditorAttributeNode[] = [];
  for (const child of directChildren(xml, container)) {
    if (child.tag !== 'Attribute') {
      continue;
    }
    const name = attr(child.attrs, 'name') ?? '';
    const id = attr(child.attrs, 'id') ?? '';
    const title = directChildText(xml, child, 'Title');
    const typeRange = findDirectChild(xml, child, 'Type');
    const typeBlock = typeRange ? xml.slice(typeRange.start, typeRange.end) : null;
    const types = typeBlock ? [...typeBlock.matchAll(/<v8:Type>([^<]+)<\/v8:Type>/g)].map((item) => item[1]) : [];
    const typeText = formatType(typeBlock);
    const main = directChildText(xml, child, 'MainAttribute') === 'true';
    const savedData = directChildText(xml, child, 'SavedData') === 'true';
    const fillChecking = directChildText(xml, child, 'FillChecking');
    const values = {
      Name: name,
      Title: title ?? '',
      Type: typeText,
      MainAttribute: main,
      SavedData: savedData,
      FillChecking: fillChecking,
    };
    result.push({
      name,
      id,
      ...(title ? { title } : {}),
      types,
      typeText,
      main,
      savedData,
      properties: buildFormPropertyFields(attributePropertySpecs(), values),
    });
  }
  return result;
}

function parseCommands(xml: string): FormEditorCommandNode[] {
  const container = findRootChild(xml, 'Commands');
  if (!container || container.selfClosing) {
    return [];
  }
  const result: FormEditorCommandNode[] = [];
  for (const child of directChildren(xml, container)) {
    if (child.tag !== 'Command') {
      continue;
    }
    const name = attr(child.attrs, 'name') ?? '';
    const id = attr(child.attrs, 'id') ?? '';
    const title = directChildText(xml, child, 'Title');
    const actions: FormEditorCommandAction[] = directChildren(xml, child)
      .filter((item) => item.tag === 'Action')
      .map((item) => {
        const callType = attr(item.attrs, 'callType');
        return {
          handler: item.selfClosing ? '' : xml.slice(item.openEnd, item.closeStart).trim(),
          ...(callType ? { callType } : {}),
        };
      });
    const shortcut = directChildText(xml, child, 'Shortcut');
    const representation = directChildText(xml, child, 'Representation');
    const values = {
      Name: name,
      Title: title ?? '',
      Action: actions[0]?.handler ?? '',
      Shortcut: shortcut ?? '',
      CallType: actions[0]?.callType,
      Representation: representation ?? '',
    };
    result.push({
      name,
      id,
      ...(title ? { title } : {}),
      actions,
      properties: buildFormPropertyFields(commandPropertySpecs(), values),
    });
  }
  return result;
}

function parseParameters(xml: string): FormEditorParameterNode[] {
  const container = findRootChild(xml, 'Parameters');
  if (!container || container.selfClosing) {
    return [];
  }
  const result: FormEditorParameterNode[] = [];
  for (const child of directChildren(xml, container)) {
    if (child.tag !== 'Parameter') {
      continue;
    }
    const name = attr(child.attrs, 'name') ?? '';
    const id = attr(child.attrs, 'id') ?? '';
    const typeRange = findDirectChild(xml, child, 'Type');
    const typeText = formatType(typeRange ? xml.slice(typeRange.start, typeRange.end) : null);
    const key = directChildText(xml, child, 'KeyParameter') === 'true';
    const values = { Name: name, Type: typeText, KeyParameter: key };
    result.push({
      name,
      id,
      typeText,
      key,
      properties: buildFormPropertyFields(parameterPropertySpecs(), values),
    });
  }
  return result;
}

function parseFormProperties(xml: string, formRange: DirectChildRange): FormEditorPropertyField[] {
  const specs = formPropertySpecs();
  const values = propertyValues(xml, formRange, specs);
  return buildFormPropertyFields(specs, values);
}

function buildPreviewNodes(elements: readonly FormEditorElementNode[]): FormPreviewNode[] {
  return elements.map((element) => ({
    kind: element.previewKind,
    name: element.name,
    label: element.title ?? element.name,
    ...(element.dataPath ? { dataPath: element.dataPath } : {}),
    ...(element.commandName ? { commandName: element.commandName } : {}),
    children: buildPreviewNodes(element.children),
  }));
}

export function buildFormSnapshot(
  formPath: string,
  xml: string,
  moduleText: string,
): FormEditorSnapshot {
  const root = rootFormRange(xml);
  const formName = formNameFromPath(formPath);
  const rawTitle = directChildText(xml, root, 'Title');
  const title = rawTitle === undefined || rawTitle === '' ? formName : rawTitle;
  const elements = readElements(xml);
  const formEvents = parseEvents(xml, root);
  return {
    formPath,
    modulePath: formModulePath(formPath),
    formName,
    title,
    formatVersion: readFormVersion(xml),
    properties: parseFormProperties(xml, root),
    elements,
    attributes: parseAttributes(xml),
    commands: parseCommands(xml),
    parameters: parseParameters(xml),
    formEvents,
    moduleHandlers: extractModuleHandlers(moduleText),
    previewTitle: title,
    preview: buildPreviewNodes(elements),
    dirty: false,
    canUndo: false,
    canRedo: false,
  };
}

export const FORM_EVENT_NAMES: readonly string[] = KNOWN_FORM_EVENTS;
