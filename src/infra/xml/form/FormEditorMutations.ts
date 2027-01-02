/**
 * Чистые XML-мутации визуального редактора формы. Файловый ввод-вывод,
 * undo/redo и проверка внешних изменений — в `FormEditorSession`.
 */
import { buildLocalizedTag } from '../XmlUtils';
import { resolveFormatRuleset } from '../format/formatRegistry';
import { emitType, ownEntry } from './builders/formBuilderShared';
import {
  buildActionXml,
  buildAttributeXml,
  buildCommandXml,
  buildElementXml,
  buildEventXml,
  buildParameterXml,
} from './FormBuilders';
import { createIdAllocator, escapeXml, validateName } from './FormShared';
import { defaultHandlerName } from './FormModuleEditor';
import {
  elementPropertySpecs,
  formPropertySpecs,
} from './FormPropertySchema';
import {
  allowedEventsForKind,
  elementKindForTag,
  elementTagForKind,
  isContainerKind,
} from './FormElementTags';
import { FORM_EVENT_NAMES, readFormVersion } from './FormEditorModel';

import {
  directChildren,
  findDirectChild,
  findElementRange,
  findRootChild,
  insertElementXml,
  moveElementXml,
  removeDirectChildTag,
  renameElementXml,
  rootFormRange,
  setDirectChildXml,
  type DirectChildRange,
} from './FormEditorXml';
import type {
  AddElementPayload,
  AttributePayload,
  CommandPayload,
  ElementEventPayload,
  FormEditorEvent,
  ParameterPayload,
  UpdateElementPropertyPayload,
} from './FormEditorTypes';

function scalarTag(indent: string, tag: string, value: string | boolean | number): string {
  const text = String(value);
  if (text.length === 0) {
    return `${indent}<${tag}/>`;
  }
  return `${indent}<${tag}>${escapeXml(text)}</${tag}>`;
}

function removeRangeWithLine(xml: string, start: number, end: number): string {
  let removeStart = start;
  const lineStart = xml.lastIndexOf('\n', start - 1) + 1;
  if (/^[ \t]*$/.test(xml.slice(lineStart, start))) {
    removeStart = lineStart;
  }
  let removeEnd = end;
  if (xml.slice(removeEnd, removeEnd + 2) === '\r\n') {
    removeEnd += 2;
  } else if (xml.slice(removeEnd, removeEnd + 1) === '\n') {
    removeEnd += 1;
  }
  return `${xml.slice(0, removeStart)}${xml.slice(removeEnd)}`;
}

function normalizeFormPropertyValue(xml: string, key: string, value: string | boolean | number): string | boolean | number {
  if (key !== 'WindowOpeningMode') {
    return value;
  }
  const version = readFormVersion(xml);
  const aliases = resolveFormatRuleset(version).managedFormPropertyValueAliases.WindowOpeningMode;
  const raw = String(value);
  return ownEntry(aliases, raw) ?? raw;
}

export function setFormPropertyXml(xml: string, key: string, value: string | boolean | number | null): string {
  const root = rootFormRange(xml);
  if (key === 'Title') {
    if (value === null) {
      return removeDirectChildTag(xml, root, 'Title');
    }
    return setDirectChildXml(xml, root, 'Title', (indent) => buildLocalizedTag(indent, 'Title', String(value)));
  }
  const known = formPropertySpecs().some((spec) => spec.key === key);
  if (!known) {
    throw new Error(`Неизвестное свойство формы: ${key}`);
  }
  if (value === null) {
    return removeDirectChildTag(xml, root, key);
  }
  const normalized = normalizeFormPropertyValue(xml, key, value);
  return setDirectChildXml(xml, root, key, (indent) => scalarTag(indent, key, normalized));
}

function requireElement(xml: string, name: string): DirectChildRange {
  const range = findElementRange(xml, name);
  if (!range) {
    throw new Error(`Элемент не найден: ${name}`);
  }
  return range;
}

export function updateElementPropertyXml(xml: string, payload: UpdateElementPropertyPayload): string {
  const range = requireElement(xml, payload.element);
  const kind = elementKindForTag(range.tag);
  const spec = elementPropertySpecs(kind).find((item) => item.key === payload.key);
  if (!spec) {
    throw new Error(`Свойство "${payload.key}" недоступно для элемента "${payload.element}".`);
  }
  if (payload.key === 'Title') {
    if (payload.value === null) {
      return removeDirectChildTag(xml, range, 'Title');
    }
    return setDirectChildXml(xml, range, 'Title', (indent) => buildLocalizedTag(indent, 'Title', String(payload.value)));
  }
  if (payload.value === null) {
    return removeDirectChildTag(xml, range, payload.key);
  }
  const value = spec.kind === 'boolean' ? payload.value === true || payload.value === 'true' : payload.value;
  return setDirectChildXml(xml, range, payload.key, (indent) => scalarTag(indent, payload.key, value));
}

function setEventInParent(xml: string, parent: DirectChildRange, event: FormEditorEvent): string {
  const events = findDirectChild(xml, parent, 'Events');
  if (!events) {
    return setDirectChildXml(xml, parent, 'Events', (indent) => {
      const childIndent = `${indent}\t`;
      return `${indent}<Events>\n${buildEventXml(childIndent, event)}\n${indent}</Events>`;
    });
  }
  if (events.selfClosing) {
    const eventsIndent = parentIndentFor(xml, events);
    const expanded = `<Events>\n${buildEventXml(`${eventsIndent}\t`, event)}\n${eventsIndent}</Events>`;
    return `${xml.slice(0, events.start)}${expanded}${xml.slice(events.end)}`;
  }
  const existing = findDirectChild(xml, events, 'Event', event.name);
  if (existing) {
    const indent = parentIndentFor(xml, existing);
    return `${xml.slice(0, existing.start)}${buildEventXml(indent, event).trimStart()}${xml.slice(existing.end)}`;
  }
  const indent = parentIndentFor(xml, events);
  const before = xml.slice(0, events.closeStart).replace(/\s*$/, '');
  return `${before}\n${buildEventXml(`${indent}\t`, event)}\n${indent}${xml.slice(events.closeStart)}`;
}

function parentIndentFor(xml: string, range: { readonly start: number }): string {
  const lineStart = xml.lastIndexOf('\n', range.start - 1) + 1;
  const prefix = xml.slice(lineStart, range.start);
  let width = 0;
  while (width < prefix.length && (prefix[width] === ' ' || prefix[width] === '\t')) {
    width += 1;
  }
  return prefix.slice(0, width);
}

export function bindEventXml(xml: string, payload: ElementEventPayload): { readonly xml: string; readonly handler: string } {
  if (!payload.event) {
    throw new Error('Не указано событие.');
  }
  const parent = payload.element ? requireElement(xml, payload.element) : rootFormRange(xml);
  if (payload.element) {
    const allowed = allowedEventsForKind(elementKindForTag(parent.tag));
    if (!allowed.includes(payload.event)) {
      throw new Error(`Событие "${payload.event}" недоступно для элемента "${payload.element}".`);
    }
  } else if (!FORM_EVENT_NAMES.includes(payload.event)) {
    throw new Error(`Неизвестное событие формы: ${payload.event}`);
  }
  const trimmedHandler = payload.handler?.trim();
  const handler = trimmedHandler === undefined || trimmedHandler === ''
    ? defaultHandlerName(payload.element, payload.event)
    : trimmedHandler;
  validateName(handler, 'Имя обработчика');
  const next = setEventInParent(xml, parent, {
    name: payload.event,
    handler,
    ...(payload.callType ? { callType: payload.callType } : {}),
  });
  return { xml: next, handler };
}

export function unbindEventXml(xml: string, payload: ElementEventPayload): string {
  const parent = payload.element ? requireElement(xml, payload.element) : rootFormRange(xml);
  const events = findDirectChild(xml, parent, 'Events');
  if (!events || events.selfClosing) {
    return xml;
  }
  const existing = findDirectChild(xml, events, 'Event', payload.event);
  if (!existing) {
    return xml;
  }
  const withoutEvent = removeRangeWithLine(xml, existing.start, existing.end);
  const remainingEvents = findDirectChild(withoutEvent, parent, 'Events');
  if (remainingEvents && !remainingEvents.selfClosing) {
    const rest = directChildren(withoutEvent, remainingEvents).filter((child) => child.tag === 'Event');
    if (rest.length === 0) {
      return removeDirectChildTag(withoutEvent, parent, 'Events');
    }
  }
  return withoutEvent;
}

export function addElementXml(xml: string, payload: AddElementPayload): string {
  const tag = elementTagForKind(payload.kind);
  if (!tag) {
    throw new Error(`Неизвестный вид элемента формы: ${payload.kind}`);
  }
  validateName(payload.name, 'Имя элемента формы');
  if (findElementRange(xml, payload.name)) {
    throw new Error(`Элемент с именем "${payload.name}" уже существует.`);
  }
  if (payload.parent) {
    const parent = requireElement(xml, payload.parent);
    if (!isContainerKind(elementKindForTag(parent.tag))) {
      throw new Error(`Элемент "${payload.parent}" не является контейнером.`);
    }
  }
  const id = createIdAllocator(xml);
  const raw: Record<string, unknown> = { name: payload.name };
  raw[payload.kind] = payload.name;
  if (payload.title !== undefined && payload.title !== '') {
    raw.title = payload.title;
  }
  if (payload.path !== undefined && payload.path !== '') {
    raw.path = payload.path;
  }
  if (payload.command !== undefined && payload.command !== '') {
    raw.command = payload.command;
  }
  const block = buildElementXml(raw, '', id);
  if (payload.after) {
    return insertElementXml(xml, payload.parent ?? null, block, { after: payload.after });
  }
  return insertElementXml(xml, payload.parent ?? null, block);
}

export function renameFormElementXml(xml: string, element: string, newName: string): string {
  validateName(newName, 'Имя элемента формы');
  if (newName === element) {
    return xml;
  }
  if (findElementRange(xml, newName)) {
    throw new Error(`Элемент с именем "${newName}" уже существует.`);
  }
  return renameElementXml(xml, element, newName);
}

export function moveFormElementXml(
  xml: string,
  element: string,
  parent: string | null | undefined,
  index?: number,
): string {
  if (parent) {
    const parentRange = requireElement(xml, parent);
    if (!isContainerKind(elementKindForTag(parentRange.tag))) {
      throw new Error(`Элемент "${parent}" не является контейнером.`);
    }
  }
  return moveElementXml(xml, element, parent, index);
}

function buildTypeXml(indent: string, typeStr: string): string {
  const lines: string[] = [];
  emitType(lines, typeStr, indent);
  return lines.join('\n');
}

function insertIntoRootContainer(xml: string, containerTag: string, content: string): string {
  const container = findRootChild(xml, containerTag);
  if (!container) {
    const root = rootFormRange(xml);
    const rootIndent = parentIndentFor(xml, root);
    const containerIndent = `${rootIndent}\t`;
    const before = xml.slice(0, root.closeStart).replace(/\s*$/, '');
    const block = `\n${containerIndent}<${containerTag}>\n${content}\n${containerIndent}</${containerTag}>\n${rootIndent}`;
    return `${before}${block}${xml.slice(root.closeStart)}`;
  }
  if (container.selfClosing) {
    const indent = parentIndentFor(xml, container);
    const expanded = `<${containerTag}>\n${content}\n${indent}</${containerTag}>`;
    return `${xml.slice(0, container.start)}${expanded}${xml.slice(container.end)}`;
  }
  const inner = xml.slice(container.openEnd, container.closeStart);
  const trimmed = inner.replace(/\s*$/, '');
  const closingIndent = parentIndentFor(xml, container);
  return `${xml.slice(0, container.openEnd)}${trimmed}\n${content}\n${closingIndent}${xml.slice(container.closeStart)}`;
}

function containerChildIndent(xml: string, containerTag: string): string {
  const container = findRootChild(xml, containerTag);
  if (container) {
    return `${parentIndentFor(xml, container)}\t`;
  }
  return `${parentIndentFor(xml, rootFormRange(xml))}\t\t`;
}

function findRootContainerChild(
  xml: string,
  containerTag: string,
  childTag: string,
  name: string,
): DirectChildRange | null {
  const container = findRootChild(xml, containerTag);
  if (!container || container.selfClosing) {
    return null;
  }
  return findDirectChild(xml, container, childTag, name);
}

function removeRootContainerChild(xml: string, containerTag: string, childTag: string, name: string): string {
  const child = findRootContainerChild(xml, containerTag, childTag, name);
  if (!child) {
    throw new Error(`Элемент не найден: ${name}`);
  }
  return removeRangeWithLine(xml, child.start, child.end);
}

function renameOpenTag(openTag: string, oldName: string, newName: string): string {
  return openTag.replace(new RegExp(`(\\bname=")${oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(")`), `$1${newName}$2`);
}

export function addAttributeXml(xml: string, payload: AttributePayload): string {
  validateName(payload.name, 'Имя реквизита формы');
  if (findRootContainerChild(xml, 'Attributes', 'Attribute', payload.name)) {
    throw new Error(`Реквизит "${payload.name}" уже существует.`);
  }
  const attrXml = buildAttributeXml({
    name: payload.name,
    ...(payload.title !== undefined && payload.title !== '' ? { title: payload.title } : {}),
    ...(payload.type !== undefined ? { type: payload.type } : {}),
    ...(payload.main === true ? { main: true } : {}),
    ...(payload.savedData === true ? { savedData: true } : {}),
  }, containerChildIndent(xml, 'Attributes'), createIdAllocator(xml).nextAttribute());
  let withFill = attrXml;
  if (payload.fillChecking) {
    const indent = containerChildIndent(xml, 'Attributes');
    withFill = attrXml.replace(/<\/Attribute>$/, `${indent}\t<FillChecking>${escapeXml(payload.fillChecking)}</FillChecking>\n${indent}</Attribute>`);
  }
  return insertIntoRootContainer(xml, 'Attributes', withFill);
}

export function updateAttributeXml(xml: string, payload: AttributePayload): string {
  const originalName = payload.originalName ?? payload.name;
  const range = findRootContainerChild(xml, 'Attributes', 'Attribute', originalName);
  if (!range) {
    throw new Error(`Реквизит не найден: ${originalName}`);
  }
  let next = xml;
  if (payload.name !== originalName) {
    validateName(payload.name, 'Имя реквизита формы');
    if (findRootContainerChild(xml, 'Attributes', 'Attribute', payload.name)) {
      throw new Error(`Реквизит "${payload.name}" уже существует.`);
    }
    const newOpenTag = renameOpenTag(range.openTag, originalName, payload.name);
    next = `${next.slice(0, range.start)}${newOpenTag}${next.slice(range.openEnd)}`;
  }
  const current = (): DirectChildRange =>
    findRootContainerChild(next, 'Attributes', 'Attribute', payload.name) as unknown as DirectChildRange;
  if (payload.title !== undefined) {
    const title = payload.title;
    next = title === ''
      ? removeDirectChildTag(next, current(), 'Title')
      : setDirectChildXml(next, current(), 'Title', (indent) => buildLocalizedTag(indent, 'Title', title));
  }
  if (payload.type !== undefined) {
    const type = payload.type;
    next = setDirectChildXml(next, current(), 'Type', (indent) => buildTypeXml(indent, type));
  }
  if (payload.main !== undefined) {
    const range = current();
    next = payload.main
      ? setDirectChildXml(next, range, 'MainAttribute', (indent) => scalarTag(indent, 'MainAttribute', true))
      : removeDirectChildTag(next, range, 'MainAttribute');
  }
  if (payload.savedData !== undefined) {
    const range = current();
    next = payload.savedData
      ? setDirectChildXml(next, range, 'SavedData', (indent) => scalarTag(indent, 'SavedData', true))
      : removeDirectChildTag(next, range, 'SavedData');
  }
  if (payload.fillChecking !== undefined) {
    const fillChecking = payload.fillChecking;
    next = fillChecking === ''
      ? removeDirectChildTag(next, current(), 'FillChecking')
      : setDirectChildXml(next, current(), 'FillChecking', (indent) => scalarTag(indent, 'FillChecking', fillChecking));
  }
  return next;
}

export function removeAttributeXml(xml: string, name: string): string {
  return removeRootContainerChild(xml, 'Attributes', 'Attribute', name);
}

export function addCommandXml(xml: string, payload: CommandPayload): string {
  validateName(payload.name, 'Имя команды формы');
  if (findRootContainerChild(xml, 'Commands', 'Command', payload.name)) {
    throw new Error(`Команда "${payload.name}" уже существует.`);
  }
  const commandXml = buildCommandXml({
    name: payload.name,
    ...(payload.title !== undefined && payload.title !== '' ? { title: payload.title } : {}),
    ...(payload.action !== undefined && payload.action !== '' ? { action: payload.action } : {}),
    ...(payload.shortcut !== undefined && payload.shortcut !== '' ? { shortcut: payload.shortcut } : {}),
    ...(payload.callType !== undefined && payload.callType !== '' ? { callType: payload.callType } : {}),
    ...(payload.representation !== undefined && payload.representation !== '' ? { representation: payload.representation } : {}),
  }, containerChildIndent(xml, 'Commands'), createIdAllocator(xml).nextCommand());
  return insertIntoRootContainer(xml, 'Commands', commandXml);
}

export function updateCommandXml(xml: string, payload: CommandPayload): string {
  const originalName = payload.originalName ?? payload.name;
  const range = findRootContainerChild(xml, 'Commands', 'Command', originalName);
  if (!range) {
    throw new Error(`Команда не найдена: ${originalName}`);
  }
  let next = xml;
  if (payload.name !== originalName) {
    validateName(payload.name, 'Имя команды формы');
    if (findRootContainerChild(xml, 'Commands', 'Command', payload.name)) {
      throw new Error(`Команда "${payload.name}" уже существует.`);
    }
    const newOpenTag = renameOpenTag(range.openTag, originalName, payload.name);
    next = `${next.slice(0, range.start)}${newOpenTag}${next.slice(range.openEnd)}`;
  }
  const current = (): DirectChildRange =>
    findRootContainerChild(next, 'Commands', 'Command', payload.name) as unknown as DirectChildRange;
  if (payload.title !== undefined) {
    const title = payload.title;
    next = title === ''
      ? removeDirectChildTag(next, current(), 'Title')
      : setDirectChildXml(next, current(), 'Title', (indent) => buildLocalizedTag(indent, 'Title', title));
  }
  if (payload.shortcut !== undefined) {
    const shortcut = payload.shortcut;
    next = shortcut === ''
      ? removeDirectChildTag(next, current(), 'Shortcut')
      : setDirectChildXml(next, current(), 'Shortcut', (indent) => scalarTag(indent, 'Shortcut', shortcut));
  }
  if (payload.representation !== undefined) {
    const representation = payload.representation;
    next = representation === ''
      ? removeDirectChildTag(next, current(), 'Representation')
      : setDirectChildXml(next, current(), 'Representation', (indent) => scalarTag(indent, 'Representation', representation));
  }
  if (payload.action === '') {
    next = removeDirectChildTag(next, current(), 'Action');
  } else if (payload.action !== undefined || payload.callType !== undefined) {
    const range = current();
    const existingAction = findDirectChild(next, range, 'Action');
    const existingText = existingAction && !existingAction.selfClosing
      ? next.slice(existingAction.openEnd, existingAction.closeStart).trim()
      : '';
    const actionText = payload.action ?? (existingText || `${payload.name}Обработка`);
    const callType = payload.callType ?? readAttr(existingAction?.attrs, 'callType');
    next = setDirectChildXml(next, range, 'Action', (indent) => buildActionXml(indent, actionText, callType));
  }
  return next;
}

function readAttr(attrs: string | undefined, name: string): string | undefined {
  if (!attrs) {
    return undefined;
  }
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return match?.[1];
}

export function removeCommandXml(xml: string, name: string): string {
  return removeRootContainerChild(xml, 'Commands', 'Command', name);
}

export function addParameterXml(xml: string, payload: ParameterPayload): string {
  validateName(payload.name, 'Имя параметра формы');
  if (findRootContainerChild(xml, 'Parameters', 'Parameter', payload.name)) {
    throw new Error(`Параметр "${payload.name}" уже существует.`);
  }
  const content = buildParameterXml(containerChildIndent(xml, 'Parameters'), {
    name: payload.name,
    type: payload.type ?? '',
    ...(payload.key === true ? { key: true } : {}),
  });
  return insertIntoRootContainer(xml, 'Parameters', content);
}

export function updateParameterXml(xml: string, payload: ParameterPayload): string {
  const originalName = payload.originalName ?? payload.name;
  const range = findRootContainerChild(xml, 'Parameters', 'Parameter', originalName);
  if (!range) {
    throw new Error(`Параметр не найден: ${originalName}`);
  }
  let next = xml;
  if (payload.name !== originalName) {
    validateName(payload.name, 'Имя параметра формы');
    if (findRootContainerChild(xml, 'Parameters', 'Parameter', payload.name)) {
      throw new Error(`Параметр "${payload.name}" уже существует.`);
    }
    const newOpenTag = renameOpenTag(range.openTag, originalName, payload.name);
    next = `${next.slice(0, range.start)}${newOpenTag}${next.slice(range.openEnd)}`;
  }
  const current = (): DirectChildRange =>
    findRootContainerChild(next, 'Parameters', 'Parameter', payload.name) as unknown as DirectChildRange;
  if (payload.type !== undefined) {
    const type = payload.type;
    next = setDirectChildXml(next, current(), 'Type', (indent) => buildTypeXml(indent, type));
  }
  if (payload.key !== undefined) {
    const range = current();
    next = payload.key
      ? setDirectChildXml(next, range, 'KeyParameter', (indent) => scalarTag(indent, 'KeyParameter', true))
      : removeDirectChildTag(next, range, 'KeyParameter');
  }
  return next;
}

export function removeParameterXml(xml: string, name: string): string {
  return removeRootContainerChild(xml, 'Parameters', 'Parameter', name);
}

