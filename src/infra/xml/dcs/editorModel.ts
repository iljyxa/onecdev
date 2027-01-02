import type {
  SkdAppearanceItemDto,
  SkdCalculatedFieldDto,
  SkdDataSetDto,
  SkdDataSourceDto,
  SkdDataParameterDto,
  SkdFieldDto,
  SkdFilterItemDto,
  SkdOrderItemDto,
  SkdOutputParameterDto,
  SkdParameterDto,
  SkdSchemaModelDto,
  SkdSelectionItemDto,
  SkdStructureItemDto,
  SkdTemplateDto,
  SkdTotalFieldDto,
  SkdVariantDto,
} from '../../../domain/skd/SkdEditorProtocol';
import {
  directChildBlock,
  directChildBlocks,
  directChildText,
  findDirectChild,
  readElementValue,
  readMlText,
  readRestrictions,
  readRole,
  readText,
  readValueType,
  rootChildBlocks,
  xsiTypeOf,
} from './dcsShared';
import { readAppearanceEntries } from './variantItemEdits';

const FILTER_COMPARISON_TO_DSL: Readonly<Record<string, string>> = {
  Equal: '=',
  NotEqual: '<>',
  Greater: '>',
  GreaterOrEqual: '>=',
  Less: '<',
  LessOrEqual: '<=',
  Filled: 'filled',
  NotFilled: 'notFilled',
};

function parseFieldBlock(block: string): SkdFieldDto {
  return {
    dataPath: directChildText(block, 'dataPath'),
    field: directChildText(block, 'field'),
    title: readMlText(block, 'title'),
    type: readValueType(block),
    role: readRole(block),
    restrict: readRestrictions(block),
  };
}

function parseDataSetBlock(block: string): SkdDataSetDto {
  const rawType = xsiTypeOf(block);
  const kind: SkdDataSetDto['kind'] = rawType.endsWith('DataSetQuery')
    ? 'Query'
    : rawType.endsWith('DataSetObject')
      ? 'Object'
      : rawType.endsWith('DataSetUnion')
        ? 'Union'
        : 'Unknown';
  return {
    name: directChildText(block, 'name'),
    kind,
    source: directChildText(block, 'dataSource'),
    query: directChildText(block, 'query'),
    fields: directChildBlocks(block, 'field').map(parseFieldBlock).filter((field) => field.dataPath.length > 0 || field.field.length > 0),
  };
}

function parseDataSourceBlock(block: string): SkdDataSourceDto {
  return {
    name: directChildText(block, 'name'),
    type: directChildText(block, 'dataSourceType'),
  };
}

function parseCalculatedFieldBlock(block: string): SkdCalculatedFieldDto {
  return {
    dataPath: directChildText(block, 'dataPath'),
    expression: directChildText(block, 'expression'),
    title: readMlText(block, 'title'),
    type: readValueType(block),
    restrict: readRestrictions(block),
  };
}

function parseTotalFieldBlock(block: string): SkdTotalFieldDto {
  return {
    dataPath: directChildText(block, 'dataPath'),
    expression: directChildText(block, 'expression'),
  };
}

function parseParameterBlock(block: string): SkdParameterDto {
  return {
    name: directChildText(block, 'name'),
    title: readMlText(block, 'title'),
    type: readValueType(block),
    value: readElementValue(directChildBlock(block, 'value')),
    hidden: directChildText(block, 'availableAsField') === 'false',
    valueListAllowed: directChildText(block, 'valueListAllowed') === 'true',
    use: directChildText(block, 'use'),
    denyIncompleteValues: directChildText(block, 'denyIncompleteValues') === 'true',
  };
}

function parseTemplateBlock(block: string): SkdTemplateDto {
  return {
    name: directChildText(block, 'name'),
    title: readMlText(block, 'title') || readMlText(block, 'presentation'),
  };
}

function sectionBlocks(settingsBlock: string, section: string, itemTag: string): string[] {
  const sectionRange = findDirectChild(settingsBlock, `dcsset:${section}`);
  return sectionRange ? directChildBlocks(sectionRange.block, itemTag) : [];
}

function parseSelectionItem(item: string): SkdSelectionItemDto {
  const type = xsiTypeOf(item);
  if (type.endsWith('SelectedItemAuto')) {
    return { kind: 'auto', field: '' };
  }
  const field = directChildText(item, 'dcsset:field');
  if (type.endsWith('SelectedItemField') || field.length > 0) {
    return { kind: 'field', field };
  }
  return { kind: 'other', field: '' };
}

function readFilterItem(item: string): SkdFilterItemDto {
  if (!xsiTypeOf(item).endsWith('FilterItemComparison')) {
    return { kind: 'other', field: '', operator: '', value: '', use: true };
  }
  const field = directChildText(item, 'dcsset:left');
  const comparisonType = directChildText(item, 'dcsset:comparisonType');
  return {
    kind: 'comparison',
    field,
    operator: FILTER_COMPARISON_TO_DSL[comparisonType] ?? '',
    value: readElementValue(directChildBlock(item, 'dcsset:right')),
    use: directChildText(item, 'dcsset:use') !== 'false',
  };
}

function filterItemToDsl(item: SkdFilterItemDto): string {
  if (item.kind !== 'comparison') {
    return '';
  }
  const operator = item.operator || '=';
  const base = item.value.length > 0 ? `${item.field} ${operator} ${item.value}` : `${item.field} ${operator}`;
  return item.use ? base : `${base} @off`;
}

function parseOrderItem(item: string): SkdOrderItemDto {
  const type = xsiTypeOf(item);
  if (type.endsWith('OrderItemAuto')) {
    return { kind: 'auto', field: '', direction: 'Asc' };
  }
  const field = directChildText(item, 'dcsset:field');
  if (type.endsWith('OrderItemField') || field.length > 0) {
    return {
      kind: 'field',
      field,
      direction: directChildText(item, 'dcsset:orderType') === 'Desc' ? 'Desc' : 'Asc',
    };
  }
  return { kind: 'other', field: '', direction: 'Asc' };
}

function parseDataParameterItem(item: string): SkdDataParameterDto {
  return {
    name: directChildText(item, 'dcscor:parameter'),
    value: readElementValue(directChildBlock(item, 'dcscor:value')),
    use: directChildText(item, 'dcscor:use') !== 'false',
  };
}

function parseOutputParameterItem(item: string): SkdOutputParameterDto {
  return {
    name: directChildText(item, 'dcscor:parameter'),
    value: readElementValue(directChildBlock(item, 'dcscor:value')),
  };
}

function parseAppearanceItem(item: string): SkdAppearanceItemDto {
  const values = readAppearanceEntries(item);
  const selection = directChildBlock(item, 'dcsset:selection');
  const fields = selection
    ? directChildBlocks(selection, 'dcsset:item')
      .map((entry) => directChildText(entry, 'dcsset:field'))
      .filter((field) => field.length > 0)
    : [];
  const filterBlock = directChildBlock(item, 'dcsset:filter');
  const conditions = filterBlock
    ? directChildBlocks(filterBlock, 'dcsset:item').map(readFilterItem)
    : [];
  return {
    parameter: values[0]?.parameter ?? '',
    value: values[0]?.value ?? '',
    condition: conditions.length > 0 ? filterItemToDsl(conditions[0]) : '',
    fields,
    values,
    conditions,
  };
}

function parseStructureItem(block: string): SkdStructureItemDto {
  const groupItemsBlock = directChildBlock(block, 'dcsset:groupItems');
  const groupFields = groupItemsBlock
    ? directChildBlocks(groupItemsBlock, 'dcsset:item')
      .map((entry) => directChildText(entry, 'dcsset:field'))
      .filter((field) => field.length > 0)
    : [];
  const selectionBlock = directChildBlock(block, 'dcsset:selection');
  const selection = selectionBlock
    ? directChildBlocks(selectionBlock, 'dcsset:item')
      .map(parseSelectionItem)
      .map((item) => item.kind === 'auto' ? 'Auto' : item.field)
      .filter((field) => field.length > 0)
    : [];
  return {
    name: directChildText(block, 'dcsset:name'),
    groupFields,
    selection,
    children: directChildBlocks(block, 'dcsset:item').map(parseStructureItem),
  };
}

function parseVariantBlock(block: string): SkdVariantDto {
  const name = directChildText(block, 'dcsset:name');
  const presentation = directChildBlock(block, 'dcsset:presentation');
  const title = presentation
    ? (presentation.includes('<v8:content>') ? readMlText(presentation, 'dcsset:presentation') : readText(presentation, 'dcsset:presentation'))
    : '';
  const settings = findDirectChild(block, 'dcsset:settings');
  if (!settings) {
    return {
      name,
      title,
      hasPlatformSettings: false,
      selection: [],
      filter: [],
      dataParameters: [],
      order: [],
      conditionalAppearance: [],
      outputParameters: [],
      structure: [],
    };
  }
  const settingsBlock = settings.block;
  return {
    name,
    title,
    hasPlatformSettings: true,
    selection: sectionBlocks(settingsBlock, 'selection', 'dcsset:item').map(parseSelectionItem),
    filter: sectionBlocks(settingsBlock, 'filter', 'dcsset:item').map(readFilterItem),
    dataParameters: sectionBlocks(settingsBlock, 'dataParameters', 'dcscor:item').map(parseDataParameterItem),
    order: sectionBlocks(settingsBlock, 'order', 'dcsset:item').map(parseOrderItem),
    conditionalAppearance: sectionBlocks(settingsBlock, 'conditionalAppearance', 'dcsset:item').map(parseAppearanceItem),
    outputParameters: sectionBlocks(settingsBlock, 'outputParameters', 'dcscor:item').map(parseOutputParameterItem),
    structure: directChildBlocks(settingsBlock, 'dcsset:item').map(parseStructureItem),
  };
}

/** Разбирает Template.xml СКД в DTO для визуального редактора. */
export function parseSkdEditorModel(xml: string): SkdSchemaModelDto {
  return {
    dataSources: rootChildBlocks(xml, 'dataSource').map(parseDataSourceBlock),
    dataSets: rootChildBlocks(xml, 'dataSet').map(parseDataSetBlock),
    calculatedFields: rootChildBlocks(xml, 'calculatedField').map(parseCalculatedFieldBlock),
    totalFields: rootChildBlocks(xml, 'totalField').map(parseTotalFieldBlock),
    parameters: rootChildBlocks(xml, 'parameter').map(parseParameterBlock),
    templates: rootChildBlocks(xml, 'template').map(parseTemplateBlock),
    variants: rootChildBlocks(xml, 'settingsVariant').map(parseVariantBlock),
  };
}
