import type { SkdEditOperation, SkdEditOptions } from '../DataCompositionSchemaService';
import { escapeXmlText } from '../XmlUtils';
import {
  buildMlText,
  buildUseRestriction,
  childIndentOf,
  directChildMlText,
  directChildText,
  emitValueType,
  findDirectChild,
  findDirectChildren,
  findRootChildren,
  insertIntoSchemaRoot,
  readElementValue,
  readRestrictions,
  readRole,
  readValueType,
  removeDirectChild,
  removeWithLeadingBreak,
  setElementText,
  spliceText,
  upsertDirectChildByOrder,
  updateDirectChildValue,
} from './dcsShared';
import { buildTemplateXml } from './schemaBuilders';
import { parseCalculated, parseField, parseParameter, parseVariant } from './schemaParse';
import {
  appendSectionItem,
  buildConditionalAppearanceItemXml,
  buildFilterItemXml,
  buildOrderItemXml,
  editSectionItemAt,
  editVariantSettings,
  findSectionItemIndex,
  parseConditionalAppearance,
  parseFilter,
  removeSectionItemAt,
  replaceVariantHeader,
  sectionItemCount,
  type VariantSettingsScope,
} from './settingsVariant';
import {
  appearanceParameters,
  updateAppearanceItemXml,
  updateFilterItemXml,
  updateOrderItemXml,
} from './variantItemEdits';

export type EditorOperation = Extract<SkdEditOperation,
  | 'update-field' | 'update-calculated-field' | 'update-total' | 'update-parameter'
  | 'modify-variant' | 'remove-variant' | 'modify-order' | 'remove-order'
  | 'remove-dataParameter' | 'update-filter' | 'remove-selection' | 'remove-outputParameter'
  | 'modify-conditionalAppearance' | 'remove-conditionalAppearance'
  | 'add-template' | 'modify-template' | 'remove-template'>;

const NEW_OPERATIONS: ReadonlySet<string> = new Set<EditorOperation>([
  'update-field', 'update-calculated-field', 'update-total', 'update-parameter',
  'modify-variant', 'remove-variant', 'modify-order', 'remove-order',
  'remove-dataParameter', 'update-filter', 'remove-selection', 'remove-outputParameter',
  'modify-conditionalAppearance', 'remove-conditionalAppearance',
  'add-template', 'modify-template', 'remove-template',
]);

const FIELD_CHILD_ORDER = ['dataPath', 'field', 'title', 'useRestriction', 'role', 'valueType'] as const;
const CALCULATED_CHILD_ORDER = ['dataPath', 'expression', 'title', 'useRestriction', 'valueType'] as const;
const TOTAL_CHILD_ORDER = ['dataPath', 'expression'] as const;
const PARAMETER_CHILD_ORDER = [
  'name',
  'title',
  'valueType',
  'availableAsField',
  'valueListAllowed',
  'use',
  'denyIncompleteValues',
  'value',
  'useRestriction',
] as const;
const TEMPLATE_CHILD_ORDER = ['name', 'title', 'presentation'] as const;

function valueTypeTag(type: string, childIndent: string): string {
  return `<valueType>\n${emitValueType(type, `${childIndent}\t`)}\n${childIndent}</valueType>`;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function updateFieldBlock(block: string, parsed: ReturnType<typeof parseField>): string {
  const childIndent = childIndentOf(block);
  let next = block;
  if (directChildMlText(next, 'title') !== parsed.title) {
    next = parsed.title
      ? upsertDirectChildByOrder(next, 'title', buildMlText('title', parsed.title, childIndent).trimStart(), childIndent, FIELD_CHILD_ORDER)
      : removeDirectChild(next, 'title');
  }
  if (readValueType(next) !== parsed.type) {
    next = parsed.type
      ? upsertDirectChildByOrder(next, 'valueType', valueTypeTag(parsed.type, childIndent), childIndent, FIELD_CHILD_ORDER)
      : removeDirectChild(next, 'valueType');
  }
  if (readRole(next) !== parsed.role) {
    next = parsed.role
      ? upsertDirectChildByOrder(next, 'role', `<role><dcscom:${escapeXmlText(parsed.role)}>true</dcscom:${escapeXmlText(parsed.role)}></role>`, childIndent, FIELD_CHILD_ORDER)
      : removeDirectChild(next, 'role');
  }
  if (!sameList(readRestrictions(next), parsed.restrict)) {
    next = parsed.restrict.length > 0
      ? upsertDirectChildByOrder(next, 'useRestriction', buildUseRestriction(parsed.restrict, childIndent).trimStart(), childIndent, FIELD_CHILD_ORDER)
      : removeDirectChild(next, 'useRestriction');
  }
  return next;
}

function updateCalculatedBlock(block: string, parsed: ReturnType<typeof parseCalculated>): string {
  const childIndent = childIndentOf(block);
  let next = block;
  if (directChildText(next, 'expression') !== parsed.expression) {
    next = upsertDirectChildByOrder(next, 'expression', `<expression>${escapeXmlText(parsed.expression)}</expression>`, childIndent, CALCULATED_CHILD_ORDER);
  }
  if (directChildMlText(next, 'title') !== parsed.title) {
    next = parsed.title
      ? upsertDirectChildByOrder(next, 'title', buildMlText('title', parsed.title, childIndent).trimStart(), childIndent, CALCULATED_CHILD_ORDER)
      : removeDirectChild(next, 'title');
  }
  if (readValueType(next) !== parsed.type) {
    next = parsed.type
      ? upsertDirectChildByOrder(next, 'valueType', valueTypeTag(parsed.type, childIndent), childIndent, CALCULATED_CHILD_ORDER)
      : removeDirectChild(next, 'valueType');
  }
  if (!sameList(readRestrictions(next), parsed.restrict)) {
    next = parsed.restrict.length > 0
      ? upsertDirectChildByOrder(next, 'useRestriction', buildUseRestriction(parsed.restrict, childIndent).trimStart(), childIndent, CALCULATED_CHILD_ORDER)
      : removeDirectChild(next, 'useRestriction');
  }
  return next;
}

function updateTotalBlock(block: string, expression: string): string {
  if (directChildText(block, 'expression') === expression) {
    return block;
  }
  const childIndent = childIndentOf(block);
  return upsertDirectChildByOrder(block, 'expression', `<expression>${escapeXmlText(expression)}</expression>`, childIndent, TOTAL_CHILD_ORDER);
}

function updateParameterBlock(block: string, parsed: ReturnType<typeof parseParameter>): string {
  const childIndent = childIndentOf(block);
  let next = block;
  if (directChildMlText(next, 'title') !== parsed.title) {
    next = parsed.title
      ? upsertDirectChildByOrder(next, 'title', buildMlText('title', parsed.title, childIndent).trimStart(), childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'title');
  }
  if (readValueType(next) !== parsed.type) {
    next = parsed.type
      ? upsertDirectChildByOrder(next, 'valueType', valueTypeTag(parsed.type, childIndent), childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'valueType');
  }
  const hidden = parsed.hidden === true;
  if (hidden !== (directChildText(next, 'availableAsField') === 'false')) {
    next = hidden
      ? upsertDirectChildByOrder(next, 'availableAsField', '<availableAsField>false</availableAsField>', childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'availableAsField');
  }
  const valueListAllowed = parsed.valueListAllowed === true;
  if (valueListAllowed !== (directChildText(next, 'valueListAllowed') === 'true')) {
    next = valueListAllowed
      ? upsertDirectChildByOrder(next, 'valueListAllowed', '<valueListAllowed>true</valueListAllowed>', childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'valueListAllowed');
  }
  const denyIncomplete = parsed.denyIncompleteValues === true;
  if (denyIncomplete !== (directChildText(next, 'denyIncompleteValues') === 'true')) {
    next = denyIncomplete
      ? upsertDirectChildByOrder(next, 'denyIncompleteValues', '<denyIncompleteValues>true</denyIncompleteValues>', childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'denyIncompleteValues');
  }
  const use = parsed.use ?? '';
  if (directChildText(next, 'use') !== use) {
    next = use.length > 0
      ? upsertDirectChildByOrder(next, 'use', `<use>${escapeXmlText(use)}</use>`, childIndent, PARAMETER_CHILD_ORDER)
      : removeDirectChild(next, 'use');
  }
  const oldValue = readElementValue(findDirectChild(next, 'value')?.block);
  const newValue = parsed.value === undefined ? undefined : String(parsed.value);
  if (newValue === '') {
    next = removeDirectChild(next, 'value');
  } else if (newValue !== undefined && newValue !== oldValue) {
    next = updateDirectChildValue(next, 'value', newValue, childIndent, PARAMETER_CHILD_ORDER, (value) => `<value>${escapeXmlText(value)}</value>`);
  }
  return next;
}

function updateFilter(xml: string, value: string, options: SkdEditOptions, warnings: string[]): string {
  return editVariantSettings(xml, options.variant, warnings, (scope) => {
    const indent = `${scope.indent}\t`;
    const seed = `${scope.variantName}/filter`;
    const parsed = parseFilter(value);
    const index = options.index ?? findSectionItemIndex(scope, 'filter', (item) => directChildText(item, 'dcsset:left') === parsed.field);
    if (index < 0) {
      return appendSectionItem(scope, 'filter', buildFilterItemXml(value, indent, seed));
    }
    return editSectionItemAt(scope, 'filter', index, (item) => updateFilterItemXml(item, value, indent, seed));
  });
}

function updateOrder(xml: string, value: string, options: SkdEditOptions, warnings: string[]): string {
  return editVariantSettings(xml, options.variant, warnings, (scope) => {
    const indent = `${scope.indent}\t`;
    const trimmed = value.trim();
    const isAuto = trimmed === 'Auto';
    const field = trimmed.replace(/\s+desc$/i, '');
    const index = options.index ?? findSectionItemIndex(scope, 'order', (item) => isAuto
      ? item.includes('OrderItemAuto')
      : directChildText(item, 'dcsset:field') === field);
    if (index < 0 || index >= sectionItemCount(scope, 'order')) {
      return appendSectionItem(scope, 'order', buildOrderItemXml(value, indent));
    }
    return editSectionItemAt(scope, 'order', index, (item) => updateOrderItemXml(item, value, indent));
  });
}

function removeVariantByIndex(xml: string, operation: EditorOperation, value: string, options: SkdEditOptions, warnings: string[]): string {
  return editVariantSettings(xml, options.variant, warnings, (scope) => {
    if (operation === 'remove-order') { return removeOrder(scope, value, options); }
    if (operation === 'remove-dataParameter') { return removeDataParameter(scope, value, options); }
    if (operation === 'remove-selection') { return removeSelection(scope, value, options); }
    if (operation === 'remove-conditionalAppearance') { return removeConditionalAppearance(scope, value, options); }
    return removeOutputParameter(scope, value, options);
  });
}

function removeOrder(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const trimmed = value.trim();
  const isAuto = trimmed === 'Auto';
  const field = trimmed.replace(/\s+desc$/i, '');
  const index = options.index ?? findSectionItemIndex(scope, 'order', (item) => isAuto
    ? item.includes('OrderItemAuto')
    : directChildText(item, 'dcsset:field') === field);
  return index < 0 ? scope.inner : removeSectionItemAt(scope, 'order', index);
}

function removeDataParameter(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const name = value.trim();
  const index = options.index ?? findSectionItemIndex(scope, 'dataParameters', (item) => directChildText(item, 'dcscor:parameter') === name);
  return index < 0 ? scope.inner : removeSectionItemAt(scope, 'dataParameters', index);
}

function removeSelection(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const target = value.trim();
  const index = options.index ?? findSectionItemIndex(scope, 'selection', (item) => target === 'Auto'
    ? item.includes('SelectedItemAuto')
    : directChildText(item, 'dcsset:field') === target);
  return index < 0 ? scope.inner : removeSectionItemAt(scope, 'selection', index);
}

function removeConditionalAppearance(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const parameter = value.trim();
  const index = options.index ?? findSectionItemIndex(scope, 'conditionalAppearance', (item) => appearanceParameters(item).includes(parameter));
  return index < 0 ? scope.inner : removeSectionItemAt(scope, 'conditionalAppearance', index);
}

function removeOutputParameter(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const name = value.trim();
  const index = options.index ?? findSectionItemIndex(scope, 'outputParameters', (item) => directChildText(item, 'dcscor:parameter') === name);
  return index < 0 ? scope.inner : removeSectionItemAt(scope, 'outputParameters', index);
}

function modifyConditionalAppearance(scope: VariantSettingsScope, value: string, options: SkdEditOptions): string {
  const indent = `${scope.indent}\t`;
  const seed = `${scope.variantName}/conditionalAppearance/filter`;
  const parsed = parseConditionalAppearance(value);
  const index = options.index ?? findSectionItemIndex(scope, 'conditionalAppearance', (item) => appearanceParameters(item).includes(parsed.parameter));
  if (index < 0 || index >= sectionItemCount(scope, 'conditionalAppearance')) {
    return appendSectionItem(scope, 'conditionalAppearance', buildConditionalAppearanceItemXml(value, indent, seed));
  }
  return editSectionItemAt(scope, 'conditionalAppearance', index, (item) => updateAppearanceItemXml(item, value, indent, seed));
}

function updateRootBlock(
  xml: string,
  tag: string,
  predicate: (block: string) => boolean,
  editor: (block: string) => string
): string | null {
  const target = findRootChildren(xml, tag).find((item) => predicate(item.block));
  if (!target) {
    return null;
  }
  const next = editor(target.block);
  return next === target.block ? xml : spliceText(xml, target.start, target.end, next);
}

function parseTotalValue(value: string): { dataPath: string; expression: string } {
  const parts = value.split(':');
  const dataPath = parts[0].trim();
  const raw = (parts[1] ?? '').trim();
  return {
    dataPath,
    expression: raw.includes('(') ? raw : `${raw || 'Сумма'}(${dataPath})`,
  };
}

function updateTemplateBlock(block: string, name: string, title: string): string {
  const childIndent = childIndentOf(block);
  let next = block;
  const nameTag = findDirectChild(next, 'name');
  if (!nameTag) {
    next = upsertDirectChildByOrder(next, 'name', `<name>${escapeXmlText(name)}</name>`, childIndent, TEMPLATE_CHILD_ORDER);
  } else if (readElementValue(nameTag.block) !== name) {
    next = spliceText(next, nameTag.start, nameTag.end, setElementText(nameTag.block, name));
  }
  const titleTag = findDirectChild(next, 'title') ?? findDirectChild(next, 'presentation');
  const currentTitle = titleTag ? readElementValue(titleTag.block) : '';
  if (title === name) {
    if (titleTag && currentTitle !== '' && currentTitle !== name) {
      next = findDirectChild(next, 'title') ? removeDirectChild(next, 'title') : removeDirectChild(next, 'presentation');
    }
    return next;
  }
  if (currentTitle === title) {
    return next;
  }
  if (titleTag) {
    const current = findDirectChild(next, 'title') ?? findDirectChild(next, 'presentation');
    if (current) {
      next = spliceText(next, current.start, current.end, setElementText(current.block, title));
    }
    return next;
  }
  return upsertDirectChildByOrder(next, 'title', buildMlText('title', title, childIndent).trimStart(), childIndent, TEMPLATE_CHILD_ORDER);
}

/** Применяет операции визуального редактора; обычные DSL-операции возвращают `null`. */
export function applyEditorOperation(
  xml: string,
  operation: SkdEditOperation,
  value: string,
  options: SkdEditOptions,
  warnings: string[]
): string | null {
  if (!NEW_OPERATIONS.has(operation)) {
    return null;
  }
  const editorOperation = operation as EditorOperation;
  switch (editorOperation) {
    case 'update-field': {
      const parsed = parseField(value);
      if (!parsed.dataPath) {
        warnings.push('update-field ожидает имя поля.');
        return xml;
      }
      const located = findRootChildren(xml, 'dataSet').find((item) => options.dataSet === undefined || directChildText(item.block, 'name') === options.dataSet);
      if (!located) {
        warnings.push(`update-field: набор данных не найден: ${options.dataSet ?? 'первый набор'}.`);
        return xml;
      }
      const field = findDirectChildren(located.block, 'field')
        .find((entry) => directChildText(entry.block, 'dataPath') === parsed.dataPath);
      if (!field) {
        warnings.push(`update-field: поле не найдено: ${parsed.dataPath}.`);
        return xml;
      }
      const nextField = updateFieldBlock(field.block, parsed);
      const nextBlock = spliceText(located.block, field.start, field.end, nextField);
      return nextBlock === located.block ? xml : spliceText(xml, located.start, located.end, nextBlock);
    }
    case 'update-calculated-field': {
      const parsed = parseCalculated(value);
      if (!parsed.dataPath) {
        warnings.push('update-calculated-field ожидает имя поля.');
        return xml;
      }
      const updated = updateRootBlock(xml, 'calculatedField', (block) => directChildText(block, 'dataPath') === parsed.dataPath, (block) => updateCalculatedBlock(block, parsed));
      if (updated === null) {
        warnings.push(`update-calculated-field: вычисляемое поле не найдено: ${parsed.dataPath}.`);
        return xml;
      }
      return updated;
    }
    case 'update-total': {
      const parsed = parseTotalValue(value);
      if (!parsed.dataPath) {
        warnings.push('update-total ожидает имя ресурса.');
        return xml;
      }
      const updated = updateRootBlock(xml, 'totalField', (block) => directChildText(block, 'dataPath') === parsed.dataPath, (block) => updateTotalBlock(block, parsed.expression));
      if (updated === null) {
        warnings.push(`update-total: ресурс не найден: ${parsed.dataPath}.`);
        return xml;
      }
      return updated;
    }
    case 'update-parameter': {
      const parsed = parseParameter(value);
      if (!parsed.name) {
        warnings.push('update-parameter ожидает имя параметра.');
        return xml;
      }
      const updated = updateRootBlock(xml, 'parameter', (block) => directChildText(block, 'name') === parsed.name, (block) => updateParameterBlock(block, parsed));
      if (updated === null) {
        warnings.push(`update-parameter: параметр не найден: ${parsed.name}.`);
        return xml;
      }
      return updated;
    }
    case 'modify-variant': {
      const target = findRootChildren(xml, 'settingsVariant')
        .find((item) => options.variant === undefined || directChildText(item.block, 'dcsset:name') === options.variant);
      if (!target) {
        warnings.push(`Вариант настроек не найден: ${options.variant ?? 'первый вариант'}.`);
        return xml;
      }
      const parsed = parseVariant(value);
      const next = replaceVariantHeader(target.block, parsed.name, parsed.title);
      return next === target.block ? xml : spliceText(xml, target.start, target.end, next);
    }
    case 'remove-variant': {
      const name = value.trim();
      const target = findRootChildren(xml, 'settingsVariant').find((item) => directChildText(item.block, 'dcsset:name') === name);
      if (!target) {
        warnings.push(`Вариант настроек не найден: ${name}.`);
        return xml;
      }
      return removeWithLeadingBreak(xml, target.start, target.end);
    }
    case 'add-template': {
      const parsed = parseVariant(value);
      if (findRootChildren(xml, 'template').some((item) => directChildText(item.block, 'name') === parsed.name)) {
        warnings.push(`add-template: макет уже существует: ${parsed.name}.`);
        return xml;
      }
      return insertIntoSchemaRoot(xml, 'template', buildTemplateXml(value));
    }
    case 'modify-template': {
      const parsed = parseVariant(value);
      const templates = findRootChildren(xml, 'template');
      const target = options.index === undefined
        ? templates.find((item) => directChildText(item.block, 'name') === parsed.name)
        : templates[options.index];
      if (!target) {
        warnings.push(`Макет не найден: ${options.index === undefined ? parsed.name : `#${String(options.index)}`}.`);
        return xml;
      }
      const next = updateTemplateBlock(target.block, parsed.name, parsed.title);
      return next === target.block ? xml : spliceText(xml, target.start, target.end, next);
    }
    case 'remove-template': {
      const name = value.trim();
      const target = findRootChildren(xml, 'template').find((item) => directChildText(item.block, 'name') === name);
      if (!target) {
        warnings.push(`Макет не найден: ${name}.`);
        return xml;
      }
      return removeWithLeadingBreak(xml, target.start, target.end);
    }
    case 'modify-order':
      return updateOrder(xml, value, options, warnings);
    case 'update-filter':
      return updateFilter(xml, value, options, warnings);
    case 'modify-conditionalAppearance':
      return editVariantSettings(xml, options.variant, warnings, (scope) => modifyConditionalAppearance(scope, value, options));
    case 'remove-order':
    case 'remove-dataParameter':
    case 'remove-selection':
    case 'remove-outputParameter':
    case 'remove-conditionalAppearance':
      return removeVariantByIndex(xml, editorOperation, value, options, warnings);
  }
}
