<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import type { MessageBus } from '@ui-shared/api/messageBus';
import {
  buildMxlEditorGridLayout,
  computeMxlVisibleCells,
  createMxlEditorClient,
  mxlCellDisplay,
  mxlCellEditValue,
  mxlCellStyleProperties,
  parseMxlPropertyInput,
  type MxlEditorStatusMessage,
  type MxlGridCell,
} from '@ui-shared/mxlEditor';
import type {
  MxlCellRef,
  MxlEditOperation,
  MxlEditorAreaDto,
  MxlEditorStateDto,
  MxlEditorUiMessage,
  MxlPropertyControlDto,
  MxlSheetRowDefinition,
} from '@ui-shared/types/mxlEditor';

interface EditingCell {
  readonly row: number;
  readonly col: number;
  readonly value: string;
}

interface AreaForm {
  name: string;
  type: 'Rows' | 'Columns' | 'Rectangle';
  beginRow: number;
  endRow: number;
  beginColumn: number;
  endColumn: number;
}

const props = defineProps<{
  initialState: MxlEditorStateDto | null;
  messageBus: MessageBus;
}>();

if (!props.initialState) {
  throw new Error('Начальное состояние редактора MXL не передано');
}

const state = ref<MxlEditorStateDto>(props.initialState);
const sessionId = ref<number>(props.initialState.sessionId);
const status = ref<MxlEditorStatusMessage | null>(null);
const editing = ref<EditingCell | null>(null);
const editorInput = ref<HTMLInputElement | null>(null);

const scrollTop = ref(0);
const scrollLeft = ref(0);
const viewportWidth = ref(800);
const viewportHeight = ref(500);
const viewportRef = ref<HTMLDivElement | null>(null);

const mergeRowSpan = ref(1);
const mergeColSpan = ref(1);
const rowHeightInput = ref('');
const columnWidthInput = ref('');
const areaForm = ref<AreaForm>(emptyAreaForm());
const selectedAreaIndex = ref<number | null>(null);
let resizeObserver: ResizeObserver | null = null;

const readonly = computed(() => state.value.readonly);
const rows = computed<readonly MxlSheetRowDefinition[]>(() => state.value.definition.sheet?.rows ?? []);
const gridLayout = computed(() => buildMxlEditorGridLayout(state.value.definition));
const totalWidth = computed(() => gridLayout.value.totalWidth);
const totalHeight = computed(() => gridLayout.value.totalHeight);
const visibleCells = computed<MxlGridCell[]>(() =>
  computeMxlVisibleCells(
    gridLayout.value,
    scrollTop.value,
    scrollLeft.value,
    viewportWidth.value,
    viewportHeight.value
  ));
const editingValue = computed<string>({
  get: () => editing.value?.value ?? '',
  set: (value: string) => {
    const current = editing.value;
    if (current !== null) {
      editing.value = { ...current, value };
    }
  },
});

const selectedRowHeight = computed(() => state.value.selectedRowHeight);
const selectedColumnWidth = computed(() => state.value.selectedColumnWidth);

function emptyAreaForm(): AreaForm {
  return { name: '', type: 'Rows', beginRow: 0, endRow: -1, beginColumn: 0, endColumn: -1 };
}

function cellPositionStyle(item: MxlGridCell): Record<string, string> {
  return {
    left: `${String(item.left)}px`,
    top: `${String(item.top)}px`,
    width: `${String(item.width)}px`,
    height: `${String(item.height)}px`,
  };
}

function isSelected(item: MxlGridCell): boolean {
  const selection = state.value.selection;
  return selection !== null && selection.row === item.rowIndex && selection.col === item.col;
}

function isEditing(item: MxlGridCell): boolean {
  const current = editing.value;
  return current !== null && current.row === item.rowIndex && current.col === item.col;
}

const client = createMxlEditorClient({
  transport: {
    on: (type, handler) => props.messageBus.on(type, handler as Parameters<MessageBus['on']>[1]),
    off: (type, handler) => props.messageBus.off(type, handler as Parameters<MessageBus['off']>[1]),
    send: (message) => props.messageBus.send(message),
  },
  getSessionId: () => sessionId.value,
  onState: (next) => applyState(next),
  onStatus: (next) => applyStatus(next),
});

function send(message: MxlEditorUiMessage): void {
  client.send(message);
}

function sendEdit(operation: MxlEditOperation): void {
  if (readonly.value || state.value.externalChange) {
    return;
  }
  send({ type: 'edit', operation });
}

function selectItem(item: MxlGridCell): void {
  if (isEditing(item)) {
    return;
  }
  send({ type: 'selectCell', row: item.rowIndex, col: item.col });
}

function startEdit(item: MxlGridCell): void {
  if (readonly.value || state.value.externalChange) {
    return;
  }
  send({ type: 'selectCell', row: item.rowIndex, col: item.col });
  editing.value = { row: item.rowIndex, col: item.col, value: mxlCellEditValue(item.cell) };
}

function commitEdit(): void {
  const current = editing.value;
  if (current === null) {
    return;
  }
  editing.value = null;
  sendEdit({ kind: 'setCellText', row: current.row, col: current.col, value: current.value });
}

function cancelEdit(): void {
  editing.value = null;
}

function onScroll(event: Event): void {
  const target = event.currentTarget as HTMLDivElement | null;
  if (!target) {
    return;
  }
  scrollTop.value = target.scrollTop;
  scrollLeft.value = target.scrollLeft;
}

function measureViewport(): void {
  const element = viewportRef.value;
  if (!element) {
    return;
  }
  viewportWidth.value = element.clientWidth || viewportWidth.value;
  viewportHeight.value = element.clientHeight || viewportHeight.value;
}

function mergeSelection(): void {
  const selection = state.value.selection;
  if (!selection) {
    return;
  }
  sendEdit({
    kind: 'merge',
    row: selection.row,
    col: selection.col,
    rowSpan: mergeRowSpan.value,
    colSpan: mergeColSpan.value,
  });
}

function unmergeSelection(): void {
  const selection = state.value.selection;
  if (!selection) {
    return;
  }
  sendEdit({ kind: 'unmerge', row: selection.row, col: selection.col });
}

function addRowAfterSelection(): void {
  const afterRow = state.value.selection?.row ?? rows.value.length - 1;
  sendEdit({ kind: 'addRow', afterRow });
}

function removeSelectedRow(): void {
  const selection = state.value.selection;
  if (!selection) {
    return;
  }
  sendEdit({ kind: 'removeRow', row: selection.row });
}

function applyRowHeight(): void {
  const selection = state.value.selection;
  const value = Number(rowHeightInput.value);
  if (!selection || !Number.isFinite(value) || value <= 0) {
    return;
  }
  sendEdit({ kind: 'setRowHeight', row: selection.row, height: value });
}

function applyColumnWidth(): void {
  const selection = state.value.selection;
  const value = Number(columnWidthInput.value);
  if (!selection || !Number.isFinite(value) || value <= 0) {
    return;
  }
  sendEdit({ kind: 'setColumnWidth', col: selection.col, width: value });
}

function onPropertyChange(control: MxlPropertyControlDto, rawValue: unknown): void {
  const selection = state.value.selection;
  if (!selection || readonly.value) {
    return;
  }
  const value = parseMxlPropertyInput(control, rawValue);
  if (value === undefined) {
    return;
  }
  sendEdit({
    kind: 'setCellProperty',
    row: selection.row,
    col: selection.col,
    property: control.id,
    value,
  });
}

function selectArea(area: MxlEditorAreaDto): void {
  selectedAreaIndex.value = area.index;
  areaForm.value = {
    name: area.name,
    type: area.type === 'Columns' || area.type === 'Rectangle' ? area.type : 'Rows',
    beginRow: area.beginRow,
    endRow: area.endRow,
    beginColumn: area.beginColumn,
    endColumn: area.endColumn,
  };
}

function addArea(): void {
  const form = areaForm.value;
  sendEdit({
    kind: 'addArea',
    name: form.name,
    areaType: form.type,
    beginRow: form.beginRow,
    endRow: form.endRow,
    beginColumn: form.beginColumn,
    endColumn: form.endColumn,
  });
}

function updateArea(): void {
  if (selectedAreaIndex.value === null) {
    return;
  }
  const form = areaForm.value;
  sendEdit({
    kind: 'updateArea',
    index: selectedAreaIndex.value,
    name: form.name,
    areaType: form.type,
    beginRow: form.beginRow,
    endRow: form.endRow,
    beginColumn: form.beginColumn,
    endColumn: form.endColumn,
  });
}

function removeArea(): void {
  if (selectedAreaIndex.value === null) {
    return;
  }
  sendEdit({ kind: 'removeArea', index: selectedAreaIndex.value });
  selectedAreaIndex.value = null;
  areaForm.value = emptyAreaForm();
}

function selectionLabel(selection: MxlCellRef | null): string {
  return selection === null ? 'нет' : `${String(selection.row + 1)}:${String(selection.col)}`;
}

function applyState(next: MxlEditorStateDto): void {
  const previousSelection = state.value.selection;
  state.value = next;
  sessionId.value = next.sessionId;
  if (previousSelection?.row !== next.selection?.row || previousSelection?.col !== next.selection?.col) {
    editing.value = null;
  }
  if (selectedAreaIndex.value !== null && selectedAreaIndex.value >= next.areas.length) {
    selectedAreaIndex.value = null;
    areaForm.value = emptyAreaForm();
  }
}

function applyStatus(message: MxlEditorStatusMessage): void {
  status.value = {
    kind: message.kind,
    message: message.message,
    ...(message.issues !== undefined ? { issues: message.issues } : {}),
  };
}

watch(
  [selectedRowHeight, selectedColumnWidth],
  ([height, width]) => {
    rowHeightInput.value = height === null ? '' : String(height);
    columnWidthInput.value = width === null ? '' : String(width);
  },
  { immediate: true }
);

watch(
  editing,
  async (current) => {
    if (current === null) {
      return;
    }
    await nextTick();
    editorInput.value?.focus();
    editorInput.value?.select();
  }
);

watch(
  () => state.value.areas,
  (areas) => {
    if (selectedAreaIndex.value !== null && selectedAreaIndex.value < areas.length) {
      const area = areas[selectedAreaIndex.value];
      if (area && area.name !== areaForm.value.name) {
        areaForm.value.name = area.name;
      }
    }
  }
);

onMounted(() => {
  client.start();
  measureViewport();
  const element = viewportRef.value;
  if (element && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => measureViewport());
    resizeObserver.observe(element);
  }
});

onUnmounted(() => {
  client.stop();
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div class="mxl-editor">
    <div class="mxl-toolbar">
      <span class="title">{{ state.title }}<template v-if="state.dirty"> •</template></span>
      <button type="button" :disabled="!state.canUndo" @click="send({ type: 'undo' })">Отменить</button>
      <button type="button" :disabled="!state.canRedo" @click="send({ type: 'redo' })">Повторить</button>
      <button
        type="button"
        :disabled="readonly || state.externalChange"
        @click="send({ type: 'save' })"
      >Сохранить</button>
      <button type="button" @click="send({ type: 'reload' })">Перезагрузить</button>
      <button
        type="button"
        :disabled="readonly || state.externalChange || !state.selection"
        @click="addRowAfterSelection"
      >+ Строка</button>
      <button
        type="button"
        :disabled="readonly || state.externalChange || !state.selection"
        @click="removeSelectedRow"
      >− Строка</button>
      <label>
        Объединить:
        <input v-model.number="mergeRowSpan" type="number" min="1" class="span-input" />
        ×
        <input v-model.number="mergeColSpan" type="number" min="1" class="span-input" />
      </label>
      <button
        type="button"
        :disabled="readonly || state.externalChange || !state.selection"
        @click="mergeSelection"
      >Объединить</button>
      <button
        type="button"
        :disabled="readonly || state.externalChange || !state.selection"
        @click="unmergeSelection"
      >Разъединить</button>
    </div>

    <div v-if="readonly" class="mxl-banner warning">
      Редактор открыт только для чтения ({{ state.readonlyReason }}).
    </div>
    <div v-if="state.externalChange" class="mxl-banner error">
      Файл макета изменён вне редактора. Перезагрузите макет, чтобы продолжить редактирование.
    </div>
    <div v-if="status" class="mxl-banner" :class="status.kind">
      <span class="mxl-status">{{ status.message }}</span>
      <ul v-if="status.issues && status.issues.length > 0" class="mxl-issues">
        <li v-for="(issue, index) in status.issues" :key="index">[{{ issue.severity }}] {{ issue.message }}</li>
      </ul>
    </div>

    <div class="mxl-main">
      <div class="mxl-grid-wrap">
        <div
          ref="viewportRef"
          class="mxl-viewport"
          tabindex="0"
          @scroll="onScroll"
        >
          <div
            class="mxl-canvas"
            :style="{ width: `${totalWidth}px`, height: `${totalHeight}px` }"
          >
            <div
              v-for="item in visibleCells"
              :key="`${item.rowIndex}:${item.col}`"
              class="mxl-cell"
              :class="{ selected: isSelected(item) }"
              :style="{ ...cellPositionStyle(item), ...mxlCellStyleProperties(state.definition, item.cell) }"
              :title="`Строка ${item.rowIndex + 1}, колонка ${item.col}`"
              @click="selectItem(item)"
              @dblclick="startEdit(item)"
            >
              <input
                v-if="isEditing(item)"
                ref="editorInput"
                v-model="editingValue"
                class="mxl-cell-editor"
                @keydown.enter.prevent="commitEdit"
                @keydown.esc.prevent="cancelEdit"
                @blur="commitEdit"
              />
              <template v-else>{{ mxlCellDisplay(item.cell) }}</template>
            </div>
          </div>
        </div>
      </div>

      <aside class="mxl-side">
        <section v-if="state.selection" class="mxl-panel">
          <h3>Ячейка {{ state.selection.row + 1 }}:{{ state.selection.col }}</h3>
          <div class="mxl-control">
            <span>Высота строки</span>
            <span>
              <input v-model="rowHeightInput" type="number" min="1" :disabled="readonly || state.externalChange" />
              <button type="button" :disabled="readonly || state.externalChange" @click="applyRowHeight">OK</button>
            </span>
          </div>
          <div class="mxl-panel">
            <span>Текущая: {{ selectedRowHeight ?? 'по умолчанию' }}</span>
          </div>
          <div class="mxl-control">
            <span>Ширина колонки</span>
            <span>
              <input v-model="columnWidthInput" type="number" min="1" :disabled="readonly || state.externalChange" />
              <button type="button" :disabled="readonly || state.externalChange" @click="applyColumnWidth">OK</button>
            </span>
          </div>
          <div class="mxl-panel">
            <span>Текущая: {{ selectedColumnWidth ?? 'по умолчанию' }}</span>
          </div>
        </section>

        <section v-for="section in state.propertySections" :key="section.id" class="mxl-panel">
          <h3>{{ section.title }}</h3>
          <div v-for="control in section.controls" :key="control.id" class="mxl-control">
            <label :for="`mxl-prop-${control.id}`">{{ control.label }}</label>
            <template v-if="control.kind === 'boolean'">
              <input
                :id="`mxl-prop-${control.id}`"
                type="checkbox"
                :checked="control.value === true"
                :disabled="readonly || control.readonly === true || state.externalChange"
                @change="onPropertyChange(control, ($event.target as HTMLInputElement).checked)"
              />
            </template>
            <template v-else-if="control.kind === 'enum'">
              <select
                :id="`mxl-prop-${control.id}`"
                :value="control.value === null || control.value === undefined ? '' : String(control.value)"
                :disabled="readonly || control.readonly === true || state.externalChange"
                @change="onPropertyChange(control, ($event.target as HTMLSelectElement).value)"
              >
                <option value="">—</option>
                <option v-for="option in control.options ?? []" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </template>
            <template v-else-if="control.kind === 'number'">
              <input
                :id="`mxl-prop-${control.id}`"
                type="number"
                :value="control.value === null || control.value === undefined ? '' : String(control.value)"
                :disabled="readonly || control.readonly === true || state.externalChange"
                @change="onPropertyChange(control, ($event.target as HTMLInputElement).value)"
              />
            </template>
            <template v-else>
              <input
                :id="`mxl-prop-${control.id}`"
                type="text"
                :value="control.value === null || control.value === undefined ? '' : String(control.value)"
                :disabled="readonly || control.readonly === true || state.externalChange"
                @change="onPropertyChange(control, ($event.target as HTMLInputElement).value)"
              />
            </template>
          </div>
        </section>

        <section class="mxl-panel">
          <h3>Области ({{ state.areas.length }})</h3>
          <ul class="mxl-list">
            <li
              v-for="area in state.areas"
              :key="area.index"
              :class="{ active: selectedAreaIndex === area.index }"
              @click="selectArea(area)"
            >
              {{ area.name }} ({{ area.type }}) — {{ area.params.length }} парам.
            </li>
          </ul>
          <div class="mxl-area-form">
            <label>Имя<input v-model="areaForm.name" type="text" :disabled="readonly || state.externalChange" /></label>
            <label>
              Тип
              <select v-model="areaForm.type" :disabled="readonly || state.externalChange">
                <option value="Rows">Rows</option>
                <option value="Columns">Columns</option>
                <option value="Rectangle">Rectangle</option>
              </select>
            </label>
            <label>Нач. строка<input v-model.number="areaForm.beginRow" type="number" :disabled="readonly || state.externalChange" /></label>
            <label>Кон. строка<input v-model.number="areaForm.endRow" type="number" :disabled="readonly || state.externalChange" /></label>
            <label>Нач. колонка<input v-model.number="areaForm.beginColumn" type="number" :disabled="readonly || state.externalChange" /></label>
            <label>Кон. колонка<input v-model.number="areaForm.endColumn" type="number" :disabled="readonly || state.externalChange" /></label>
            <div class="mxl-area-actions">
              <button type="button" :disabled="readonly || state.externalChange" @click="addArea">Добавить</button>
              <button type="button" :disabled="readonly || state.externalChange || selectedAreaIndex === null" @click="updateArea">Изменить</button>
              <button type="button" :disabled="readonly || state.externalChange || selectedAreaIndex === null" @click="removeArea">Удалить</button>
            </div>
          </div>
        </section>

        <section class="mxl-panel">
          <h3>Параметры ({{ state.parameters.length }})</h3>
          <ul class="mxl-list">
            <li v-for="param in state.parameters" :key="param">{{ param }}</li>
          </ul>
          <template v-if="state.details.length > 0">
            <h3>Детальные записи</h3>
            <ul class="mxl-list">
              <li v-for="detail in state.details" :key="detail">{{ detail }}</li>
            </ul>
          </template>
        </section>

        <section class="mxl-panel">
          <h3>Лист</h3>
          <div>Строк: {{ state.rowCount }}, колонок: {{ state.columnCount }}</div>
          <div>Выделение: {{ selectionLabel(state.selection) }}</div>
        </section>
      </aside>
    </div>
  </div>
</template>
