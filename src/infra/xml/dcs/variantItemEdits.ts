import { escapeXmlText, findDirectElementEntries } from '../XmlUtils';
import {
  directChildText,
  expandSelfClosingBlock,
  findDirectChild,
  findDirectChildren,
  innerOf,
  insertDirectChildByOrder,
  isSelfClosingBlock,
  readElementValue,
  removeDirectChild,
  removeWithLeadingBreak,
  setElementText,
  setXsiType,
  spliceText,
  updateDirectChildValue,
  xsiTypeOf,
} from './dcsShared';
import {
  buildFilterItemXml,
  buildOrderItemXml,
  buildSettingsValueXml,
  parseConditionalAppearance,
  parseFilter,
  stableUserSettingId,
} from './settingsVariant';

const FILTER_ITEM_ORDER = [
  'dcsset:use',
  'dcsset:left',
  'dcsset:comparisonType',
  'dcsset:right',
  'dcsset:viewMode',
  'dcsset:userSettingID',
] as const;

const ORDER_ITEM_ORDER = [
  'dcsset:field',
  'dcsset:orderType',
  'dcsset:viewMode',
  'dcsset:userSettingID',
] as const;

const APPEARANCE_SECTION_ORDER = [
  'dcsset:selection',
  'dcsset:filter',
  'dcsset:appearance',
] as const;

const APPEARANCE_ENTRY_ORDER = [
  'dcscor:parameter',
  'dcscor:value',
  'dcsset:userSettingID',
] as const;

export interface AppearanceValueEntry {
  readonly parameter: string;
  readonly value: string;
}

function childIndentFor(block: string, indent: string): string {
  return /\r?\n([ \t]+)</.exec(block)?.[1] ?? `${indent}\t`;
}

function ensureExpanded(block: string, indent: string): { readonly block: string; readonly childIndent: string } {
  if (isSelfClosingBlock(block)) {
    return { block: expandSelfClosingBlock(block, indent), childIndent: `${indent}\t` };
  }
  return { block, childIndent: childIndentFor(block, indent) };
}

function typedValueXml(tag: 'dcsset:right' | 'dcscor:value', value: string): string {
  return buildSettingsValueXml(tag, value, '', 'xs:string').trimStart();
}

/**
 * Хирургическая правка элемента отбора: меняются только поле, оператор, значение,
 * use и (при @user) недостающий userSettingID. Остальные узлы элемента — viewMode,
 * существующий userSettingID, unknown — сохраняются как есть.
 */
export function updateFilterItemXml(item: string, value: string, indent: string, seed: string): string {
  const parsed = parseFilter(value);
  const type = xsiTypeOf(item);
  if (type && !type.endsWith('FilterItemComparison')) {
    return buildFilterItemXml(value, indent, seed).trimStart();
  }
  const expanded = ensureExpanded(item, indent);
  let next = expanded.block;
  const childIndent = expanded.childIndent;

  const left = findDirectChild(next, 'dcsset:left');
  if (!left) {
    next = insertDirectChildByOrder(
      next,
      'dcsset:left',
      `<dcsset:left xsi:type="dcscor:Field">${escapeXmlText(parsed.field)}</dcsset:left>`,
      childIndent,
      FILTER_ITEM_ORDER
    );
  } else if (readElementValue(left.block) !== parsed.field) {
    next = spliceText(next, left.start, left.end, setElementText(left.block, parsed.field));
  }

  const comparison = findDirectChild(next, 'dcsset:comparisonType');
  if (!comparison) {
    next = insertDirectChildByOrder(
      next,
      'dcsset:comparisonType',
      `<dcsset:comparisonType>${parsed.comparison}</dcsset:comparisonType>`,
      childIndent,
      FILTER_ITEM_ORDER
    );
  } else if (readElementValue(comparison.block) !== parsed.comparison) {
    next = spliceText(next, comparison.start, comparison.end, setElementText(comparison.block, parsed.comparison));
  }

  if (parsed.value.length > 0) {
    next = updateDirectChildValue(
      next,
      'dcsset:right',
      parsed.value,
      childIndent,
      FILTER_ITEM_ORDER,
      (newValue) => typedValueXml('dcsset:right', newValue)
    );
  } else {
    next = removeDirectChild(next, 'dcsset:right');
  }

  if (!parsed.use) {
    const useTag = findDirectChild(next, 'dcsset:use');
    if (useTag) {
      if (readElementValue(useTag.block) !== 'false') {
        next = spliceText(next, useTag.start, useTag.end, setElementText(useTag.block, 'false'));
      }
    } else {
      next = insertDirectChildByOrder(next, 'dcsset:use', '<dcsset:use>false</dcsset:use>', childIndent, FILTER_ITEM_ORDER);
    }
  } else {
    next = removeDirectChild(next, 'dcsset:use');
  }

  if (parsed.user && !findDirectChild(next, 'dcsset:userSettingID')) {
    next = insertDirectChildByOrder(
      next,
      'dcsset:userSettingID',
      `<dcsset:userSettingID>${stableUserSettingId(`${seed}/${parsed.field}`)}</dcsset:userSettingID>`,
      childIndent,
      FILTER_ITEM_ORDER
    );
  }

  return next;
}

function collapseIfEmpty(block: string): string {
  if (findDirectElementEntries(innerOf(block)).length > 0 || innerOf(block).trim().length > 0) {
    return block;
  }
  return `${block.slice(0, block.indexOf('>')).trimEnd()}/>`;
}

/** Хирургическая правка сортировки: тип/поле/направление меняются на месте. */
export function updateOrderItemXml(item: string, value: string, indent: string): string {
  const trimmed = value.trim();
  const isAuto = trimmed === 'Auto';
  const desc = /\s+desc$/i.test(trimmed);
  const fieldName = trimmed.replace(/\s+desc$/i, '');
  const direction = desc ? 'Desc' : 'Asc';
  const type = xsiTypeOf(item);
  if (type && !/OrderItem(?:Auto|Field)$/.test(type)) {
    return buildOrderItemXml(value, indent).trimStart();
  }
  const currentAuto = type.endsWith('OrderItemAuto');
  if (isAuto && currentAuto) {
    return item;
  }
  const expanded = ensureExpanded(item, indent);
  let next = expanded.block;
  const childIndent = expanded.childIndent;

  if (isAuto) {
    next = setXsiType(next, 'dcsset:OrderItemAuto');
    next = removeDirectChild(next, 'dcsset:field');
    next = removeDirectChild(next, 'dcsset:orderType');
    return collapseIfEmpty(next);
  }

  if (currentAuto || !type.endsWith('OrderItemField')) {
    next = setXsiType(next, 'dcsset:OrderItemField');
  }
  const fieldTag = findDirectChild(next, 'dcsset:field');
  if (!fieldTag) {
    next = insertDirectChildByOrder(
      next,
      'dcsset:field',
      `<dcsset:field>${escapeXmlText(fieldName)}</dcsset:field>`,
      childIndent,
      ORDER_ITEM_ORDER
    );
  } else if (readElementValue(fieldTag.block) !== fieldName) {
    next = spliceText(next, fieldTag.start, fieldTag.end, setElementText(fieldTag.block, fieldName));
  }
  const orderTypeTag = findDirectChild(next, 'dcsset:orderType');
  if (!orderTypeTag) {
    next = insertDirectChildByOrder(
      next,
      'dcsset:orderType',
      `<dcsset:orderType>${direction}</dcsset:orderType>`,
      childIndent,
      ORDER_ITEM_ORDER
    );
  } else if (readElementValue(orderTypeTag.block) !== direction) {
    next = spliceText(next, orderTypeTag.start, orderTypeTag.end, setElementText(orderTypeTag.block, direction));
  }
  return next;
}

/** Все параметры оформления элемента conditionalAppearance (dcsset:appearance). */
export function readAppearanceEntries(item: string): AppearanceValueEntry[] {
  const appearance = findDirectChild(item, 'dcsset:appearance');
  if (!appearance) {
    return [];
  }
  return findDirectChildren(appearance.block, 'dcscor:item').map((entry) => ({
    parameter: directChildText(entry.block, 'dcscor:parameter'),
    value: readElementValue(findDirectChild(entry.block, 'dcscor:value')?.block),
  }));
}

function buildAppearanceEntryXml(parameter: string, value: string, indent: string): string {
  return [
    `${indent}<dcscor:item xsi:type="dcsset:SettingsParameterValue">`,
    `${indent}\t<dcscor:parameter>${escapeXmlText(parameter)}</dcscor:parameter>`,
    buildSettingsValueXml('dcscor:value', value, `${indent}\t`, 'xs:string'),
    `${indent}</dcscor:item>`,
  ].join('\n');
}

function withoutFirstIndent(blockXml: string): string {
  return blockXml.replace(/^[ \t]+/, '');
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function selectionFields(item: string): string[] {
  const selection = findDirectChild(item, 'dcsset:selection');
  if (!selection) {
    return [];
  }
  return findDirectChildren(selection.block, 'dcsset:item')
    .map((entry) => directChildText(entry.block, 'dcsset:field'))
    .filter((field) => field.length > 0);
}

function buildSelectionBlock(fields: readonly string[], selectionIndent: string, existingBlock?: string): string {
  const unknownBlocks = existingBlock
    ? findDirectElementEntries(innerOf(existingBlock))
      .filter((entry) => entry.tag !== 'dcsset:item')
      .map((entry) => innerOf(existingBlock).slice(entry.start, entry.end))
    : [];
  if (fields.length === 0 && unknownBlocks.length === 0) {
    return '<dcsset:selection/>';
  }
  const itemIndent = `${selectionIndent}\t`;
  const fieldIndent = `${itemIndent}\t`;
  return [
    '<dcsset:selection>',
    ...fields.flatMap((field) => [
      `${itemIndent}<dcsset:item>`,
      `${fieldIndent}<dcsset:field>${escapeXmlText(field)}</dcsset:field>`,
      `${itemIndent}</dcsset:item>`,
    ]),
    ...unknownBlocks.map((block) => `${itemIndent}${block}`),
    `${selectionIndent}</dcsset:selection>`,
  ].join('\n');
}

function comparisonItem(block: string): boolean {
  return xsiTypeOf(block).endsWith('FilterItemComparison');
}

function updateAppearanceSection(
  item: string,
  parameter: string,
  value: string,
  childIndent: string
): string {
  const appearance = findDirectChild(item, 'dcsset:appearance');
  if (!appearance) {
    const entryIndent = `${childIndent}\t`;
    const sectionXml = [
      '<dcsset:appearance>',
      buildAppearanceEntryXml(parameter, value, entryIndent),
      `${childIndent}</dcsset:appearance>`,
    ].join('\n');
    return insertDirectChildByOrder(item, 'dcsset:appearance', sectionXml, childIndent, APPEARANCE_SECTION_ORDER);
  }
  const entries = findDirectChildren(appearance.block, 'dcscor:item');
  const target = entries.find((entry) => directChildText(entry.block, 'dcscor:parameter') === parameter)
    ?? (entries.length === 1 ? entries[0] : undefined);
  if (target) {
    let updated = target.block;
    const entryChildIndent = childIndentFor(target.block, `${childIndent}\t`);
    const parameterTag = findDirectChild(updated, 'dcscor:parameter');
    if (!parameterTag) {
      updated = insertDirectChildByOrder(
        updated,
        'dcscor:parameter',
        `<dcscor:parameter>${escapeXmlText(parameter)}</dcscor:parameter>`,
        entryChildIndent,
        APPEARANCE_ENTRY_ORDER
      );
    } else if (readElementValue(parameterTag.block) !== parameter) {
      updated = spliceText(updated, parameterTag.start, parameterTag.end, setElementText(parameterTag.block, parameter));
    }
    updated = updateDirectChildValue(
      updated,
      'dcscor:value',
      value,
      entryChildIndent,
      APPEARANCE_ENTRY_ORDER,
      (newValue) => typedValueXml('dcscor:value', newValue)
    );
    if (updated === target.block) {
      return item;
    }
    return spliceText(item, appearance.start + target.start, appearance.start + target.end, updated);
  }
  const entryIndent = `${childIndent}\t`;
  const expanded = isSelfClosingBlock(appearance.block) ? expandSelfClosingBlock(appearance.block, childIndent) : appearance.block;
  const entryXml = withoutFirstIndent(buildAppearanceEntryXml(parameter, value, entryIndent));
  const nextAppearance = insertDirectChildByOrder(expanded, 'dcscor:item', entryXml, entryIndent, []);
  return spliceText(item, appearance.start, appearance.end, nextAppearance);
}

function updateFilterSection(item: string, condition: string | undefined, childIndent: string, seed: string): string {
  const filter = findDirectChild(item, 'dcsset:filter');
  if (!filter) {
    if (condition === undefined) {
      return item;
    }
    const filterItemIndent = `${childIndent}\t`;
    const filterItem = withoutFirstIndent(buildFilterItemXml(condition, filterItemIndent, seed));
    const sectionXml = [
      '<dcsset:filter>',
      `${filterItemIndent}${filterItem}`,
      `${childIndent}</dcsset:filter>`,
    ].join('\n');
    return insertDirectChildByOrder(item, 'dcsset:filter', sectionXml, childIndent, APPEARANCE_SECTION_ORDER);
  }
  const items = findDirectChildren(filter.block, 'dcsset:item');
  const comparison = items.find((entry) => comparisonItem(entry.block));
  if (condition !== undefined) {
    const filterItemIndent = `${childIndent}\t`;
    if (comparison) {
      const updatedItem = updateFilterItemXml(comparison.block, condition, filterItemIndent, seed);
      if (updatedItem === comparison.block) {
        return item;
      }
      const updatedFilter = spliceText(filter.block, comparison.start, comparison.end, updatedItem);
      return spliceText(item, filter.start, filter.end, updatedFilter);
    }
    const filterItem = withoutFirstIndent(buildFilterItemXml(condition, filterItemIndent, seed));
    const expanded = isSelfClosingBlock(filter.block) ? expandSelfClosingBlock(filter.block, childIndent) : filter.block;
    const updatedFilter = insertDirectChildByOrder(expanded, 'dcsset:item', filterItem, filterItemIndent, []);
    return spliceText(item, filter.start, filter.end, updatedFilter);
  }
  if (!comparison) {
    return item;
  }
  const updatedFilter = collapseIfEmpty(removeWithLeadingBreak(filter.block, comparison.start, comparison.end));
  return spliceText(item, filter.start, filter.end, updatedFilter);
}

/**
 * Хирургическая правка правила условного оформления: обновляет один параметр
 * оформления, первое условие-сравнение и список полей выборки. Остальные параметры
 * оформления, условия/группы, userSettingID, viewMode и unknown-узлы сохраняются.
 */
export function updateAppearanceItemXml(item: string, value: string, indent: string, seed: string): string {
  const parsed = parseConditionalAppearance(value);
  const expanded = ensureExpanded(item, indent);
  let next = expanded.block;
  const childIndent = expanded.childIndent;

  const desiredFields = parsed.fields ?? [];
  if (!sameList(selectionFields(next), desiredFields)) {
    const selection = findDirectChild(next, 'dcsset:selection');
    const selectionXml = buildSelectionBlock(desiredFields, childIndent, selection?.block);
    if (selection) {
      next = spliceText(next, selection.start, selection.end, selectionXml);
    } else if (desiredFields.length > 0) {
      next = insertDirectChildByOrder(next, 'dcsset:selection', selectionXml, childIndent, APPEARANCE_SECTION_ORDER);
    }
  }

  next = updateFilterSection(next, parsed.condition, childIndent, seed);
  next = updateAppearanceSection(next, parsed.parameter, parsed.value, childIndent);
  return next;
}

/** Имена параметров оформления в правиле — для поиска правила при правке/удалении. */
export function appearanceParameters(item: string): string[] {
  return readAppearanceEntries(item).map((entry) => entry.parameter);
}
