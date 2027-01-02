<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type {
  SkdAppearanceItemDto,
  SkdCalculatedFieldDto,
  SkdDataSetDto,
  SkdEditorStateDto,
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
} from '@ui-shared/types/skdEditor';

type EditExtra = { readonly dataSet?: string; readonly variant?: string; readonly index?: number };

const props = defineProps<{
  initialState: SkdEditorStateDto | null;
  messageBus: MessageBus;
}>();

const state = ref<SkdEditorStateDto | null>(props.initialState);
const selectedNode = ref('datasets');
const selectedDataSet = ref(props.initialState?.model.dataSets[0]?.name ?? '');
const selectedVariant = ref(props.initialState?.model.variants[0]?.name ?? '');
const openNodes = ref<Record<string, boolean>>({
  datasets: true,
  calculated: true,
  resources: true,
  parameters: true,
  variants: true,
  templates: true,
});
const queryDrafts = ref<Record<string, string>>({});
const structureDraft = ref('details');

const model = computed<SkdSchemaModelDto | null>(() => state.value?.model ?? null);
const dataSet = computed<SkdDataSetDto | null>(() => {
  const current = model.value;
  if (!current) {
    return null;
  }
  return current.dataSets.find((item) => item.name === selectedDataSet.value) ?? current.dataSets[0] ?? null;
});
const variant = computed<SkdVariantDto | null>(() => {
  const current = model.value;
  if (!current) {
    return null;
  }
  return current.variants.find((item) => item.name === selectedVariant.value) ?? current.variants[0] ?? null;
});
const currentQuery = computed(() => {
  const currentDataSet = dataSet.value;
  return currentDataSet ? (queryDrafts.value[currentDataSet.name] ?? currentDataSet.query) : '';
});
const canEdit = computed(() => Boolean(state.value && !state.value.readonly));
const canSave = computed(() => Boolean(state.value?.canSave));
const saveBlockedReason = computed(() => state.value?.saveBlockedReason ?? '');
const status = computed(() => state.value?.status ?? null);

const fieldForm = reactive({ dataPath: '', title: '', type: '', role: '', restrict: '' });
const fieldEditing = ref<string | null>(null);

const calculatedForm = reactive({ dataPath: '', expression: '', title: '', type: '', restrict: '' });
const calculatedEditing = ref<string | null>(null);

const totalForm = reactive({ dataPath: '', expression: '' });
const totalEditing = ref<string | null>(null);

const parameterForm = reactive({
  name: '',
  title: '',
  type: '',
  value: '',
  hidden: false,
  valueListAllowed: false,
  denyIncompleteValues: false,
  use: '',
});
const parameterEditing = ref<string | null>(null);

const variantForm = reactive({ name: '', title: '' });
const variantEditing = ref<string | null>(null);
const selectionDraft = ref('');
const filterForm = reactive({ field: '', operator: '=', value: '', use: true });
const filterEditing = ref<number | null>(null);
const dataParameterDraft = ref('');
const orderForm = reactive({ field: '', desc: false, auto: false });
const orderEditing = ref<number | null>(null);
const appearanceForm = reactive({ parameter: '', value: '', condition: '', fields: '' });
const appearanceEditing = ref<number | null>(null);
const outputForm = reactive({ name: '', value: '' });
const outputEditing = ref<number | null>(null);
const templateForm = reactive({ name: '', title: '' });
const templateEditing = ref<number | 'new' | null>(null);
const templateNameExists = computed(() => {
  if (templateEditing.value === null) {
    return false;
  }
  const candidate = templateForm.name.trim();
  return (model.value?.templates ?? []).some((item, index) =>
    item.name === candidate && (templateEditing.value === 'new' || index !== templateEditing.value));
});

function applyState(next: SkdEditorStateDto): void {
  state.value = next;
  const drafts: Record<string, string> = {};
  for (const item of next.model.dataSets) {
    drafts[item.name] = item.query;
  }
  queryDrafts.value = drafts;
  if (!next.model.dataSets.some((item) => item.name === selectedDataSet.value)) {
    selectedDataSet.value = next.model.dataSets[0]?.name ?? '';
  }
  if (!next.model.variants.some((item) => item.name === selectedVariant.value)) {
    selectedVariant.value = next.model.variants[0]?.name ?? '';
  }
  const currentVariant = next.model.variants.find((item) => item.name === selectedVariant.value) ?? next.model.variants[0];
  structureDraft.value = structureToText(currentVariant?.structure ?? []);
}

function structureToText(items: readonly SkdStructureItemDto[]): string {
  const parts: string[] = [];
  let current: SkdStructureItemDto | undefined = items[0];
  while (current) {
    parts.push(...current.groupFields);
    current = current.children[0];
  }
  return parts.length > 0 ? `${parts.join(' > ')} > details` : 'details';
}

function handleHostMessage(msg: HostToUiMessage): void {
  if (msg.type === 'state') {
    applyState(msg.state as SkdEditorStateDto);
  }
}

function sendAction(type: 'undo' | 'redo' | 'save' | 'revert'): void {
  const current = state.value;
  if (!current) {
    return;
  }
  if (type === 'undo') {
    props.messageBus.send({ type: 'undo', sessionId: current.sessionId });
  } else if (type === 'redo') {
    props.messageBus.send({ type: 'redo', sessionId: current.sessionId });
  } else if (type === 'save') {
    props.messageBus.send({ type: 'save', sessionId: current.sessionId });
  } else {
    props.messageBus.send({ type: 'revert', sessionId: current.sessionId });
  }
}

function sendEdit(operation: string, value: string, extra: EditExtra = {}): void {
  const current = state.value;
  if (!current || current.readonly) {
    return;
  }
  props.messageBus.send({
    type: 'applyEdit',
    sessionId: current.sessionId,
    operation,
    value,
    ...(extra.dataSet === undefined ? {} : { dataSet: extra.dataSet }),
    ...(extra.variant === undefined ? {} : { variant: extra.variant }),
    ...(extra.index === undefined ? {} : { index: extra.index }),
  });
}

function toggleNode(id: string): void {
  openNodes.value = { ...openNodes.value, [id]: !openNodes.value[id] };
}

function selectSection(id: string): void {
  selectedNode.value = id;
}

function selectDataSet(name: string): void {
  selectedDataSet.value = name;
  selectedNode.value = 'datasets';
}

function selectVariant(name: string): void {
  selectedVariant.value = name;
  selectedNode.value = 'variants';
}

function applyQuery(): void {
  const currentDataSet = dataSet.value;
  if (!currentDataSet) {
    return;
  }
  sendEdit('set-query', currentQuery.value, { dataSet: currentDataSet.name });
}

function fieldDsl(): string {
  const restrict = fieldForm.restrict.split(',').map((item) => item.trim()).filter(Boolean).map((item) => `#${item}`).join(' ');
  return `${fieldForm.dataPath}${fieldForm.title ? ` [${fieldForm.title}]` : ''}${fieldForm.type ? `: ${fieldForm.type}` : ''}${fieldForm.role ? ` @${fieldForm.role}` : ''}${restrict ? ` ${restrict}` : ''}`;
}

function startAddField(): void {
  fieldEditing.value = '';
  Object.assign(fieldForm, { dataPath: '', title: '', type: '', role: '', restrict: '' });
}

function startEditField(field: SkdFieldDto): void {
  fieldEditing.value = field.dataPath;
  Object.assign(fieldForm, {
    dataPath: field.dataPath,
    title: field.title,
    type: field.type,
    role: field.role,
    restrict: field.restrict.join(', '),
  });
}

function submitField(): void {
  const currentDataSet = dataSet.value;
  if (!currentDataSet || fieldForm.dataPath.trim().length === 0) {
    return;
  }
  const operation = fieldEditing.value === null ? 'add-field' : 'update-field';
  sendEdit(operation, fieldDsl(), { dataSet: currentDataSet.name });
  fieldEditing.value = null;
}

function calculatedDsl(): string {
  const restrict = calculatedForm.restrict.split(',').map((item) => item.trim()).filter(Boolean).map((item) => `#${item}`).join(' ');
  return `${calculatedForm.dataPath}${calculatedForm.type ? `: ${calculatedForm.type}` : ''}${calculatedForm.title ? ` [${calculatedForm.title}]` : ''} = ${calculatedForm.expression}${restrict ? ` ${restrict}` : ''}`;
}

function startAddCalculated(): void {
  calculatedEditing.value = '';
  Object.assign(calculatedForm, { dataPath: '', expression: '', title: '', type: '', restrict: '' });
}

function startEditCalculated(field: SkdCalculatedFieldDto): void {
  calculatedEditing.value = field.dataPath;
  Object.assign(calculatedForm, {
    dataPath: field.dataPath,
    expression: field.expression,
    title: field.title,
    type: field.type,
    restrict: field.restrict.join(', '),
  });
}

function submitCalculated(): void {
  if (calculatedForm.dataPath.trim().length === 0) {
    return;
  }
  sendEdit(calculatedEditing.value === null ? 'add-calculated-field' : 'update-calculated-field', calculatedDsl());
  calculatedEditing.value = null;
}

function startAddTotal(): void {
  totalEditing.value = '';
  Object.assign(totalForm, { dataPath: '', expression: '' });
}

function startEditTotal(field: SkdTotalFieldDto): void {
  totalEditing.value = field.dataPath;
  Object.assign(totalForm, { dataPath: field.dataPath, expression: field.expression });
}

function submitTotal(): void {
  if (totalForm.dataPath.trim().length === 0) {
    return;
  }
  const value = `${totalForm.dataPath}: ${totalForm.expression}`;
  sendEdit(totalEditing.value === null ? 'add-total' : 'update-total', value);
  totalEditing.value = null;
}

function parameterDsl(): string {
  return `${parameterForm.name}${parameterForm.type ? `: ${parameterForm.type}` : ''}${parameterForm.title ? ` [${parameterForm.title}]` : ''}${parameterForm.value ? ` = ${parameterForm.value}` : ''}${parameterForm.hidden ? ' @hidden' : ''}${parameterForm.valueListAllowed ? ' @list' : ''}${parameterForm.denyIncompleteValues ? ' @denyIncomplete' : ''}${parameterForm.use ? ` @use(${parameterForm.use})` : ''}`;
}

function startAddParameter(): void {
  parameterEditing.value = '';
  Object.assign(parameterForm, {
    name: '',
    title: '',
    type: '',
    value: '',
    hidden: false,
    valueListAllowed: false,
    denyIncompleteValues: false,
    use: '',
  });
}

function startEditParameter(parameter: SkdParameterDto): void {
  parameterEditing.value = parameter.name;
  Object.assign(parameterForm, {
    name: parameter.name,
    title: parameter.title,
    type: parameter.type,
    value: parameter.value,
    hidden: parameter.hidden,
    valueListAllowed: parameter.valueListAllowed,
    denyIncompleteValues: parameter.denyIncompleteValues,
    use: parameter.use,
  });
}

function submitParameter(): void {
  if (parameterForm.name.trim().length === 0) {
    return;
  }
  sendEdit(parameterEditing.value === null ? 'add-parameter' : 'update-parameter', parameterDsl());
  parameterEditing.value = null;
}

function variantDsl(): string {
  return `${variantForm.name}${variantForm.title && variantForm.title !== variantForm.name ? ` [${variantForm.title}]` : ''}`;
}

function startAddVariant(): void {
  variantEditing.value = '';
  Object.assign(variantForm, { name: '', title: '' });
}

function startEditVariant(item: SkdVariantDto): void {
  variantEditing.value = item.name;
  Object.assign(variantForm, { name: item.name, title: item.title });
}

function submitVariant(): void {
  if (variantForm.name.trim().length === 0) {
    return;
  }
  if (variantEditing.value === null) {
    sendEdit('add-variant', variantDsl());
  } else {
    sendEdit('modify-variant', variantDsl(), { variant: variantEditing.value });
  }
  variantEditing.value = null;
}

function selectionLabel(item: SkdSelectionItemDto): string {
  if (item.kind === 'auto') {
    return 'Auto';
  }
  if (item.kind === 'field') {
    return item.field;
  }
  return 'Служебный элемент выборки';
}

function addSelection(): void {
  const currentVariant = variant.value;
  const value = selectionDraft.value.trim();
  if (!currentVariant || value.length === 0) {
    return;
  }
  sendEdit('add-selection', value, { variant: currentVariant.name });
  selectionDraft.value = '';
}

function removeSelection(item: SkdSelectionItemDto, index: number): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  sendEdit('remove-selection', item.kind === 'auto' ? 'Auto' : (item.field || '_'), { variant: currentVariant.name, index });
}

function filterLabel(item: SkdFilterItemDto): string {
  if (item.kind !== 'comparison') {
    return 'Сложный/групповой отбор';
  }
  const base = item.value.length > 0 ? `${item.field} ${item.operator || '='} ${item.value}` : `${item.field} ${item.operator || '='}`;
  return item.use ? base : `${base} @off`;
}

function startAddFilter(): void {
  filterEditing.value = null;
  Object.assign(filterForm, { field: '', operator: '=', value: '', use: true });
}

function startEditFilter(item: SkdFilterItemDto, index: number): void {
  if (item.kind !== 'comparison') {
    return;
  }
  filterEditing.value = index;
  Object.assign(filterForm, {
    field: item.field,
    operator: item.operator || '=',
    value: item.value,
    use: item.use,
  });
}

function submitFilter(): void {
  const currentVariant = variant.value;
  if (!currentVariant || filterForm.field.trim().length === 0) {
    return;
  }
  const base = filterForm.value.length > 0
    ? `${filterForm.field} ${filterForm.operator} ${filterForm.value}`
    : `${filterForm.field} ${filterForm.operator}`;
  const value = filterForm.use ? base : `${base} @off`;
  if (filterEditing.value === null) {
    sendEdit('add-filter', value, { variant: currentVariant.name });
  } else {
    sendEdit('update-filter', value, { variant: currentVariant.name, index: filterEditing.value });
    filterEditing.value = null;
  }
}

function removeFilter(item: SkdFilterItemDto, index: number): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  sendEdit('remove-filter', item.field || '_', { variant: currentVariant.name, index });
}

function addDataParameter(): void {
  const currentVariant = variant.value;
  const value = dataParameterDraft.value.trim();
  if (!currentVariant || value.length === 0) {
    return;
  }
  sendEdit('add-dataParameter', value, { variant: currentVariant.name });
  dataParameterDraft.value = '';
}

function orderLabel(item: SkdOrderItemDto): string {
  if (item.kind === 'auto') {
    return 'Auto';
  }
  if (item.kind === 'field') {
    return `${item.field}${item.direction === 'Desc' ? ' desc' : ''}`;
  }
  return 'Служебный элемент сортировки';
}

function startAddOrder(): void {
  orderEditing.value = null;
  Object.assign(orderForm, { field: '', desc: false, auto: false });
}

function startEditOrder(item: SkdOrderItemDto, index: number): void {
  if (item.kind === 'other') {
    return;
  }
  orderEditing.value = index;
  Object.assign(orderForm, {
    field: item.field,
    desc: item.direction === 'Desc',
    auto: item.kind === 'auto',
  });
}

function submitOrder(): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  const value = orderForm.auto ? 'Auto' : `${orderForm.field}${orderForm.desc ? ' desc' : ''}`;
  if (!orderForm.auto && orderForm.field.trim().length === 0) {
    return;
  }
  if (orderEditing.value === null) {
    sendEdit('add-order', value, { variant: currentVariant.name });
  } else {
    sendEdit('modify-order', value, { variant: currentVariant.name, index: orderEditing.value });
    orderEditing.value = null;
  }
}

function removeOrder(item: SkdOrderItemDto, index: number): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  const value = item.kind === 'auto' ? 'Auto' : (item.field || '_');
  sendEdit('remove-order', value, { variant: currentVariant.name, index });
}

function appearanceLabel(item: SkdAppearanceItemDto): string {
  const values = item.values.length > 0
    ? item.values.map((entry) => `${entry.parameter} = ${entry.value}`).join('; ')
    : `${item.parameter} = ${item.value}`;
  const conditions = item.conditions.length > 0
    ? item.conditions.map((condition) => condition.kind === 'comparison' ? filterLabel(condition) : 'группировка').join(' AND ')
    : item.condition;
  return `${values}${conditions ? ` when ${conditions}` : ''}${item.fields.length > 0 ? ` for ${item.fields.join(', ')}` : ''}`;
}

function appearanceDsl(): string {
  const fields = appearanceForm.fields.trim();
  return `${appearanceForm.parameter} = ${appearanceForm.value}${appearanceForm.condition.trim() ? ` when ${appearanceForm.condition.trim()}` : ''}${fields ? ` for ${fields}` : ''}`;
}

function startAddAppearance(): void {
  appearanceEditing.value = null;
  Object.assign(appearanceForm, { parameter: '', value: '', condition: '', fields: '' });
}

function startEditAppearance(item: SkdAppearanceItemDto, index: number): void {
  appearanceEditing.value = index;
  Object.assign(appearanceForm, {
    parameter: item.parameter,
    value: item.value,
    condition: item.condition,
    fields: item.fields.join(', '),
  });
}

function submitAppearance(): void {
  const currentVariant = variant.value;
  if (!currentVariant || appearanceForm.parameter.trim().length === 0) {
    return;
  }
  if (appearanceEditing.value === null) {
    sendEdit('add-conditionalAppearance', appearanceDsl(), { variant: currentVariant.name });
  } else {
    sendEdit('modify-conditionalAppearance', appearanceDsl(), { variant: currentVariant.name, index: appearanceEditing.value });
    appearanceEditing.value = null;
  }
}

function removeAppearance(item: SkdAppearanceItemDto, index: number): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  sendEdit('remove-conditionalAppearance', item.parameter || '_', { variant: currentVariant.name, index });
}

function startEditOutput(item: SkdOutputParameterDto, index: number): void {
  outputEditing.value = index;
  Object.assign(outputForm, { name: item.name, value: item.value });
}

function startAddOutput(): void {
  outputEditing.value = null;
  Object.assign(outputForm, { name: '', value: '' });
}

function submitOutput(): void {
  const currentVariant = variant.value;
  if (!currentVariant || outputForm.name.trim().length === 0) {
    return;
  }
  sendEdit('set-outputParameter', `${outputForm.name} = ${outputForm.value}`, { variant: currentVariant.name });
  outputEditing.value = null;
}

function removeOutput(item: SkdOutputParameterDto, index: number): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  sendEdit('remove-outputParameter', item.name || '_', { variant: currentVariant.name, index });
}

function applyStructure(): void {
  const currentVariant = variant.value;
  if (!currentVariant) {
    return;
  }
  sendEdit('set-structure', structureDraft.value, { variant: currentVariant.name });
}

function templateDsl(): string {
  return `${templateForm.name}${templateForm.title && templateForm.title !== templateForm.name ? ` [${templateForm.title}]` : ''}`;
}

function startEditTemplate(item: SkdTemplateDto, index: number): void {
  templateEditing.value = index;
  Object.assign(templateForm, { name: item.name, title: item.title });
}

function startAddTemplate(): void {
  templateEditing.value = 'new';
  Object.assign(templateForm, { name: '', title: '' });
}

function submitTemplate(): void {
  if (templateForm.name.trim().length === 0 || templateEditing.value === null || templateNameExists.value) {
    return;
  }
  if (templateEditing.value === 'new') {
    sendEdit('add-template', templateDsl());
  } else {
    sendEdit('modify-template', templateDsl(), { index: templateEditing.value });
  }
  templateEditing.value = null;
}

watch(selectedVariant, () => {
  const currentVariant = variant.value;
  structureDraft.value = structureToText(currentVariant?.structure ?? []);
});

onMounted(() => {
  props.messageBus.on('state', handleHostMessage);
});

onUnmounted(() => {
  props.messageBus.off('state', handleHostMessage);
});
</script>

<template>
  <div class="skd-editor">
    <header class="toolbar">
      <div class="title-block">
        <h2>{{ state?.title ?? 'Редактор СКД' }}</h2>
        <span v-if="state?.readonly" class="badge readonly">Только чтение</span>
        <span v-if="state?.dirty" class="badge dirty">Изменено</span>
        <span v-if="state?.externalChanged" class="badge warning">Файл изменён на диске</span>
      </div>
      <div class="toolbar-actions">
        <button type="button" :disabled="!state?.canUndo" @click="sendAction('undo')">Отменить</button>
        <button type="button" :disabled="!state?.canRedo" @click="sendAction('redo')">Повторить</button>
        <button type="button" :disabled="!state?.externalChanged" @click="sendAction('revert')">Перезагрузить с диска</button>
        <button type="button" class="primary" :disabled="!canSave" :title="saveBlockedReason" @click="sendAction('save')">Сохранить</button>
      </div>
    </header>

    <div v-if="status" class="status" :class="status.kind">{{ status.message }}</div>
    <div v-if="!canSave && saveBlockedReason" class="blocked-reason">{{ saveBlockedReason }}</div>

    <div class="layout">
      <nav class="tree" aria-label="Разделы схемы">
        <div class="tree-group">
          <button type="button" class="tree-row" @click="selectSection('datasets')">Наборы данных ({{ model?.dataSets.length ?? 0 }})</button>
          <button
            v-for="item in model?.dataSets ?? []"
            :key="item.name"
            type="button"
            class="tree-row nested"
            :class="{ selected: selectedNode === 'datasets' && selectedDataSet === item.name }"
            @click="selectDataSet(item.name)"
          >{{ item.name }}</button>
        </div>
        <button type="button" class="tree-row" :class="{ selected: selectedNode === 'calculated' }" @click="selectSection('calculated')">Вычисляемые поля ({{ model?.calculatedFields.length ?? 0 }})</button>
        <button type="button" class="tree-row" :class="{ selected: selectedNode === 'resources' }" @click="selectSection('resources')">Ресурсы ({{ model?.totalFields.length ?? 0 }})</button>
        <button type="button" class="tree-row" :class="{ selected: selectedNode === 'parameters' }" @click="selectSection('parameters')">Параметры ({{ model?.parameters.length ?? 0 }})</button>
        <button type="button" class="tree-row" :class="{ selected: selectedNode === 'variants' }" @click="selectSection('variants')">Варианты настроек ({{ model?.variants.length ?? 0 }})</button>
        <button
          v-for="item in model?.variants ?? []"
          :key="item.name"
          type="button"
          class="tree-row nested"
          :class="{ selected: selectedNode === 'variants' && selectedVariant === item.name }"
          @click="selectVariant(item.name)"
        >{{ item.name }}</button>
        <button type="button" class="tree-row" :class="{ selected: selectedNode === 'templates' }" @click="selectSection('templates')">Макеты ({{ model?.templates.length ?? 0 }})</button>
        <button type="button" class="tree-row" @click="toggleNode('issues')">Ошибки ({{ state?.errorCount ?? 0 }})</button>
        <div v-if="openNodes.issues" class="issues-list">
          <div v-if="(state?.issues.length ?? 0) === 0" class="muted">Ошибок нет</div>
          <div v-for="(issue, index) in state?.issues ?? []" :key="index" class="issue" :class="issue.severity">{{ issue.message }}</div>
        </div>
      </nav>

      <main class="content">
        <section v-if="selectedNode === 'datasets' && dataSet" class="panel">
          <h3>Набор данных: {{ dataSet.name }}</h3>
          <p class="muted">Тип: {{ dataSet.kind }} · Источник: {{ dataSet.source || 'не задан' }}</p>
          <label class="field-label" for="skdQuery">Запрос</label>
          <textarea id="skdQuery" v-model="queryDrafts[dataSet.name]" rows="10" :readonly="!canEdit"></textarea>
          <div class="row-actions">
            <button type="button" :disabled="!canEdit" @click="applyQuery">Применить запрос</button>
          </div>

          <h4>Поля набора</h4>
          <table class="grid-table">
            <thead><tr><th>dataPath</th><th>Заголовок</th><th>Тип</th><th>Роль</th><th>Ограничения</th><th /></tr></thead>
            <tbody>
              <tr v-for="field in dataSet.fields" :key="field.dataPath">
                <td>{{ field.dataPath }}</td>
                <td>{{ field.title }}</td>
                <td>{{ field.type }}</td>
                <td>{{ field.role }}</td>
                <td>{{ field.restrict.join(', ') }}</td>
                <td class="cell-actions">
                  <button type="button" :disabled="!canEdit" @click="startEditField(field)">Изменить</button>
                  <button type="button" :disabled="!canEdit" @click="sendEdit('remove-field', field.dataPath, { dataSet: dataSet.name })">Удалить</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="canEdit" class="form-card">
            <h5>{{ fieldEditing === null ? 'Поле' : (fieldEditing ? 'Изменение поля' : 'Новое поле') }}</h5>
            <div class="form-grid">
              <label>Путь данных<input v-model="fieldForm.dataPath" type="text" /></label>
              <label>Заголовок<input v-model="fieldForm.title" type="text" /></label>
              <label>Тип<input v-model="fieldForm.type" type="text" /></label>
              <label>Роль<input v-model="fieldForm.role" type="text" /></label>
              <label>Ограничения<input v-model="fieldForm.restrict" type="text" placeholder="noFilter, noOrder" /></label>
            </div>
            <div class="row-actions">
              <button type="button" @click="startAddField">Новое поле</button>
              <button type="button" :disabled="fieldEditing === null" @click="submitField">Применить</button>
            </div>
          </div>
        </section>

        <section v-else-if="selectedNode === 'calculated'" class="panel">
          <h3>Вычисляемые поля</h3>
          <table class="grid-table">
            <thead><tr><th>dataPath</th><th>Выражение</th><th>Заголовок</th><th>Тип</th><th /></tr></thead>
            <tbody>
              <tr v-for="field in model?.calculatedFields ?? []" :key="field.dataPath">
                <td>{{ field.dataPath }}</td>
                <td>{{ field.expression }}</td>
                <td>{{ field.title }}</td>
                <td>{{ field.type }}</td>
                <td class="cell-actions">
                  <button type="button" :disabled="!canEdit" @click="startEditCalculated(field)">Изменить</button>
                  <button type="button" :disabled="!canEdit" @click="sendEdit('remove-calculated-field', field.dataPath)">Удалить</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="canEdit" class="form-card">
            <div class="form-grid">
              <label>Имя<input v-model="calculatedForm.dataPath" type="text" /></label>
              <label>Выражение<input v-model="calculatedForm.expression" type="text" /></label>
              <label>Заголовок<input v-model="calculatedForm.title" type="text" /></label>
              <label>Тип<input v-model="calculatedForm.type" type="text" /></label>
              <label>Ограничения<input v-model="calculatedForm.restrict" type="text" /></label>
            </div>
            <div class="row-actions">
              <button type="button" @click="startAddCalculated">Новое поле</button>
              <button type="button" :disabled="calculatedEditing === null" @click="submitCalculated">Применить</button>
            </div>
          </div>
        </section>

        <section v-else-if="selectedNode === 'resources'" class="panel">
          <h3>Ресурсы (итоги)</h3>
          <table class="grid-table">
            <thead><tr><th>Поле</th><th>Выражение</th><th /></tr></thead>
            <tbody>
              <tr v-for="field in model?.totalFields ?? []" :key="field.dataPath">
                <td>{{ field.dataPath }}</td>
                <td>{{ field.expression }}</td>
                <td class="cell-actions">
                  <button type="button" :disabled="!canEdit" @click="startEditTotal(field)">Изменить</button>
                  <button type="button" :disabled="!canEdit" @click="sendEdit('remove-total', field.dataPath)">Удалить</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="canEdit" class="form-card">
            <div class="form-grid">
              <label>Поле<input v-model="totalForm.dataPath" type="text" /></label>
              <label>Выражение<input v-model="totalForm.expression" type="text" /></label>
            </div>
            <div class="row-actions">
              <button type="button" @click="startAddTotal">Новый ресурс</button>
              <button type="button" :disabled="totalEditing === null" @click="submitTotal">Применить</button>
            </div>
          </div>
        </section>

        <section v-else-if="selectedNode === 'parameters'" class="panel">
          <h3>Параметры схемы</h3>
          <table class="grid-table">
            <thead><tr><th>Имя</th><th>Заголовок</th><th>Тип</th><th>Значение</th><th /></tr></thead>
            <tbody>
              <tr v-for="parameter in model?.parameters ?? []" :key="parameter.name">
                <td>{{ parameter.name }}</td>
                <td>{{ parameter.title }}</td>
                <td>{{ parameter.type }}</td>
                <td>{{ parameter.value }}</td>
                <td class="cell-actions">
                  <button type="button" :disabled="!canEdit" @click="startEditParameter(parameter)">Изменить</button>
                  <button type="button" :disabled="!canEdit" @click="sendEdit('remove-parameter', parameter.name)">Удалить</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="canEdit" class="form-card">
            <div class="form-grid">
              <label>Имя<input v-model="parameterForm.name" type="text" /></label>
              <label>Заголовок<input v-model="parameterForm.title" type="text" /></label>
              <label>Тип<input v-model="parameterForm.type" type="text" /></label>
              <label>Значение<input v-model="parameterForm.value" type="text" /></label>
              <label>Использование<input v-model="parameterForm.use" type="text" /></label>
              <label class="checkbox-row"><input v-model="parameterForm.hidden" type="checkbox" /> Скрытый</label>
              <label class="checkbox-row"><input v-model="parameterForm.valueListAllowed" type="checkbox" /> Список значений</label>
              <label class="checkbox-row"><input v-model="parameterForm.denyIncompleteValues" type="checkbox" /> Запретить незаполненные</label>
            </div>
            <div class="row-actions">
              <button type="button" @click="startAddParameter">Новый параметр</button>
              <button type="button" :disabled="parameterEditing === null" @click="submitParameter">Применить</button>
            </div>
          </div>
        </section>

        <section v-else-if="selectedNode === 'variants'" class="panel">
          <h3>Варианты настроек</h3>
          <table class="grid-table">
            <thead><tr><th>Имя</th><th>Заголовок</th><th /></tr></thead>
            <tbody>
              <tr v-for="item in model?.variants ?? []" :key="item.name">
                <td>{{ item.name }}</td>
                <td>{{ item.title }}</td>
                <td class="cell-actions">
                  <button type="button" @click="selectVariant(item.name)">Открыть</button>
                  <button type="button" :disabled="!canEdit" @click="startEditVariant(item)">Изменить</button>
                  <button type="button" :disabled="!canEdit" @click="sendEdit('remove-variant', item.name)">Удалить</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="canEdit" class="form-card">
            <div class="form-grid">
              <label>Имя<input v-model="variantForm.name" type="text" /></label>
              <label>Заголовок<input v-model="variantForm.title" type="text" /></label>
            </div>
            <div class="row-actions">
              <button type="button" @click="startAddVariant">Новый вариант</button>
              <button type="button" :disabled="variantEditing === null" @click="submitVariant">Применить</button>
            </div>
          </div>

          <template v-if="variant">
            <h4>Настройки варианта «{{ variant.name }}»</h4>
            <p v-if="!variant.hasPlatformSettings" class="blocked-reason">Вариант без dcsset:settings — сохранение заблокировано валидацией.</p>

            <h5>Выборка</h5>
            <div class="chips">
              <span v-for="(item, index) in variant.selection" :key="index" class="chip">
                {{ selectionLabel(item) }}
                <button type="button" :disabled="!canEdit" @click="removeSelection(item, index)">×</button>
              </span>
            </div>
            <div v-if="canEdit" class="inline-form">
              <input v-model="selectionDraft" type="text" placeholder="Поле или Auto" />
              <button type="button" @click="addSelection">Добавить выборку</button>
              <button type="button" @click="sendEdit('clear-selection', '_', { variant: variant.name })">Очистить</button>
            </div>

            <h5>Отбор</h5>
            <div v-for="(item, index) in variant.filter" :key="index" class="list-row">
              <span>{{ filterLabel(item) }}</span>
              <span class="row-actions">
                <button type="button" :disabled="!canEdit || item.kind !== 'comparison'" @click="startEditFilter(item, index)">Изменить</button>
                <button type="button" :disabled="!canEdit" @click="removeFilter(item, index)">Удалить</button>
              </span>
            </div>
            <div v-if="canEdit" class="form-card">
              <div class="form-grid">
                <label>Поле<input v-model="filterForm.field" type="text" /></label>
                <label>Оператор
                  <select v-model="filterForm.operator">
                    <option value="=">=</option><option value="<>">&lt;&gt;</option><option value=">">&gt;</option>
                    <option value=">=">&gt;=</option><option value="<">&lt;</option><option value="<=">&lt;=</option>
                    <option value="filled">filled</option><option value="notFilled">notFilled</option>
                  </select>
                </label>
                <label>Значение<input v-model="filterForm.value" type="text" /></label>
                <label class="checkbox-row"><input v-model="filterForm.use" type="checkbox" /> Использовать</label>
              </div>
              <div class="row-actions">
                <button type="button" @click="startAddFilter">Новый отбор</button>
                <button type="button" :disabled="filterForm.field.trim().length === 0" @click="submitFilter">Применить</button>
                <button type="button" @click="sendEdit('clear-filter', '_', { variant: variant.name })">Очистить</button>
              </div>
            </div>

            <h5>Параметры данных</h5>
            <div v-for="(item, index) in variant.dataParameters" :key="index" class="list-row">
              <span>{{ item.name }}{{ item.use ? '' : ' (выключен)' }}</span>
              <button type="button" :disabled="!canEdit" @click="sendEdit('remove-dataParameter', item.name || '_', { variant: variant.name, index })">Удалить</button>
            </div>
            <div v-if="canEdit" class="inline-form">
              <input v-model="dataParameterDraft" type="text" placeholder="Имя параметра" />
              <button type="button" @click="addDataParameter">Добавить параметр данных</button>
            </div>

            <h5>Сортировка</h5>
            <div v-for="(item, index) in variant.order" :key="index" class="list-row">
              <span>{{ orderLabel(item) }}</span>
              <span class="row-actions">
                <button type="button" :disabled="!canEdit || item.kind === 'other'" @click="startEditOrder(item, index)">Изменить</button>
                <button type="button" :disabled="!canEdit" @click="removeOrder(item, index)">Удалить</button>
              </span>
            </div>
            <div v-if="canEdit" class="form-card">
              <div class="form-grid">
                <label>Поле<input v-model="orderForm.field" type="text" :disabled="orderForm.auto" /></label>
                <label class="checkbox-row"><input v-model="orderForm.desc" type="checkbox" :disabled="orderForm.auto" /> По убыванию</label>
                <label class="checkbox-row"><input v-model="orderForm.auto" type="checkbox" /> Auto</label>
              </div>
              <div class="row-actions">
                <button type="button" @click="startAddOrder">Новая сортировка</button>
                <button type="button" @click="submitOrder">Применить</button>
                <button type="button" @click="sendEdit('clear-order', '_', { variant: variant.name })">Очистить</button>
              </div>
            </div>

            <h5>Условное оформление</h5>
            <div v-for="(item, index) in variant.conditionalAppearance" :key="index" class="list-row">
              <span>{{ appearanceLabel(item) }}</span>
              <span class="row-actions">
                <button type="button" :disabled="!canEdit" @click="startEditAppearance(item, index)">Изменить</button>
                <button type="button" :disabled="!canEdit" @click="removeAppearance(item, index)">Удалить</button>
              </span>
            </div>
            <div v-if="canEdit" class="form-card">
              <div class="form-grid">
                <label>Параметр<input v-model="appearanceForm.parameter" type="text" placeholder="Цвет" /></label>
                <label>Значение<input v-model="appearanceForm.value" type="text" placeholder="web:Red" /></label>
                <label>Условие<input v-model="appearanceForm.condition" type="text" placeholder="Количество > 0" /></label>
                <label>Поля<input v-model="appearanceForm.fields" type="text" placeholder="Номенклатура, Склад" /></label>
              </div>
              <div class="row-actions">
                <button type="button" @click="startAddAppearance">Новое оформление</button>
                <button type="button" :disabled="appearanceForm.parameter.trim().length === 0" @click="submitAppearance">Применить</button>
              </div>
            </div>

            <h5>Параметры вывода</h5>
            <div v-for="(item, index) in variant.outputParameters" :key="index" class="list-row">
              <span>{{ item.name }} = {{ item.value }}</span>
              <span class="row-actions">
                <button type="button" :disabled="!canEdit" @click="startEditOutput(item, index)">Изменить</button>
                <button type="button" :disabled="!canEdit" @click="removeOutput(item, index)">Удалить</button>
              </span>
            </div>
            <div v-if="canEdit" class="form-card">
              <div class="form-grid">
                <label>Имя<input v-model="outputForm.name" type="text" placeholder="Заголовок" /></label>
                <label>Значение<input v-model="outputForm.value" type="text" /></label>
              </div>
              <div class="row-actions">
                <button type="button" @click="startAddOutput">Новый параметр вывода</button>
                <button type="button" :disabled="outputForm.name.trim().length === 0" @click="submitOutput">Применить</button>
              </div>
            </div>

            <h5>Структура</h5>
            <div class="inline-form">
              <input v-model="structureDraft" type="text" :readonly="!canEdit" placeholder="Группа > Подгруппа > details" />
              <button type="button" :disabled="!canEdit" @click="applyStructure">Применить структуру</button>
            </div>
          </template>
        </section>

        <section v-else-if="selectedNode === 'templates'" class="panel">
          <h3>Макеты схемы</h3>
          <div v-for="(item, index) in model?.templates ?? []" :key="item.name" class="list-row">
            <span>{{ item.name }}{{ item.title && item.title !== item.name ? ` — ${item.title}` : '' }}</span>
            <span class="row-actions">
              <button type="button" :disabled="!canEdit" @click="startEditTemplate(item, index)">Изменить</button>
              <button type="button" :disabled="!canEdit" @click="sendEdit('remove-template', item.name)">Удалить</button>
            </span>
          </div>
          <div v-if="canEdit" class="form-card">
            <h5>{{ templateEditing === 'new' ? 'Новый макет' : (templateEditing === null ? 'Макет' : 'Изменение макета') }}</h5>
            <div class="form-grid">
              <label>Имя<input v-model="templateForm.name" type="text" /></label>
              <label>Заголовок<input v-model="templateForm.title" type="text" /></label>
            </div>
            <div v-if="templateNameExists" class="blocked-reason">Макет с именем «{{ templateForm.name.trim() }}» уже существует.</div>
            <div class="row-actions">
              <button type="button" @click="startAddTemplate">Новый макет</button>
              <button type="button" :disabled="templateForm.name.trim().length === 0 || templateEditing === null || templateNameExists" @click="submitTemplate">{{ templateEditing === 'new' ? 'Добавить' : 'Применить' }}</button>
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>
</template>
