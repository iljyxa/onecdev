<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type {
  FormEditorAttributeDto,
  FormEditorCommandDto,
  FormEditorElementDto,
  FormEditorPropertyFieldDto,
  FormEditorStateDto,
} from '@ui-shared/types/formEditor';
import FormElementTree from './FormElementTree.vue';
import FormPreviewNode from './FormPreviewNode.vue';

type SelectionKind = 'form' | 'element' | 'attribute' | 'command' | 'parameter';
interface Selection {
  kind: SelectionKind;
  name: string;
}

const props = defineProps<{
  initialState: FormEditorStateDto | null;
  messageBus: MessageBus;
}>();

const state = ref<FormEditorStateDto | null>(props.initialState);
const selection = ref<Selection>({ kind: 'form', name: '' });
const errorMessage = ref('');
const renameValue = ref('');

const addElementKind = ref('input');
const addElementName = ref('');
const addElementTitle = ref('');
const addElementPath = ref('');
const addElementCommand = ref('');
const addElementParent = ref('');

const addAttributeName = ref('');
const addAttributeType = ref('string');
const addAttributeTitle = ref('');
const addAttributeSavedData = ref(false);

const addCommandName = ref('');
const addCommandTitle = ref('');
const addCommandAction = ref('');
const addCommandShortcut = ref('');

const addParameterName = ref('');
const addParameterType = ref('string');
const addParameterKey = ref(false);

const bindEventName = ref('');
const bindEventElement = ref('');
const bindEventHandler = ref('');

const moveParent = ref('');
const moveIndex = ref<number | null>(null);

const ELEMENT_KINDS = [
  'input', 'check', 'radio', 'label', 'labelField', 'picture', 'picField',
  'calendar', 'table', 'group', 'pages', 'page', 'button', 'cmdBar', 'popup',
];

const CONTAINER_KINDS = new Set(['group', 'columnGroup', 'pages', 'page', 'table', 'cmdBar', 'popup', 'buttonGroup']);

function flattenElements(nodes: readonly FormEditorElementDto[]): FormEditorElementDto[] {
  const result: FormEditorElementDto[] = [];
  for (const node of nodes) {
    result.push(node);
    result.push(...flattenElements(node.children));
  }
  return result;
}

const allElements = computed(() => flattenElements(state.value?.elements ?? []));
const containerNames = computed(() =>
  allElements.value
    .filter((node) => CONTAINER_KINDS.has(node.kind) || node.kind === 'unknown')
    .map((node) => node.name));

function findElement(name: string): FormEditorElementDto | undefined {
  return allElements.value.find((node) => node.name === name);
}

const selectedElement = computed(() =>
  selection.value.kind === 'element' ? findElement(selection.value.name) : undefined);
const selectedAttribute = computed(() =>
  selection.value.kind === 'attribute'
    ? state.value?.attributes.find((item) => item.name === selection.value.name)
    : undefined);
const selectedCommand = computed(() =>
  selection.value.kind === 'command'
    ? state.value?.commands.find((item) => item.name === selection.value.name)
    : undefined);
const selectedParameter = computed(() =>
  selection.value.kind === 'parameter'
    ? state.value?.parameters.find((item) => item.name === selection.value.name)
    : undefined);

const selectedProperties = computed<readonly FormEditorPropertyFieldDto[]>(() => {
  if (!state.value) {
    return [];
  }
  switch (selection.value.kind) {
    case 'form':
      return state.value.properties;
    case 'element':
      return selectedElement.value?.properties ?? [];
    case 'attribute':
      return selectedAttribute.value?.properties ?? [];
    case 'command':
      return selectedCommand.value?.properties ?? [];
    case 'parameter':
      return selectedParameter.value?.properties ?? [];
  }
});

const selectionTitle = computed(() => {
  if (selection.value.kind === 'form') {
    return `Форма: ${state.value?.formName ?? ''}`;
  }
  const labels: Record<SelectionKind, string> = {
    form: 'Форма',
    element: 'Элемент',
    attribute: 'Реквизит',
    command: 'Команда',
    parameter: 'Параметр',
  };
  return `${labels[selection.value.kind]}: ${selection.value.name}`;
});

const canRenameOrDelete = computed(() => selection.value.kind !== 'form');
const selectedAllowedEvents = computed(() => selectedElement.value?.allowedEvents ?? []);

function select(kind: SelectionKind, name = ''): void {
  selection.value = { kind, name };
  renameValue.value = '';
  errorMessage.value = '';
}

function send(command: string, payload?: unknown): void {
  errorMessage.value = '';
  props.messageBus.send({ type: 'formEditorCommand', command, payload });
}

function applyOperation(operation: Record<string, unknown>): void {
  send('apply', operation);
}

function onPropertyInput(field: FormEditorPropertyFieldDto, event: Event): void {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  if (field.kind === 'boolean') {
    applyProperty(field.key, (target as HTMLInputElement).checked);
    return;
  }
  if (field.kind === 'number') {
    applyProperty(field.key, target.value === '' ? null : Number(target.value));
    return;
  }
  applyProperty(field.key, target.value);
}

function applyProperty(key: string, value: string | boolean | number | null): void {
  const sel = selection.value;
  if (sel.kind === 'form') {
    if (key === 'Title') {
      applyOperation({ type: 'setFormProperty', patch: { title: value === null ? '' : String(value) } });
      return;
    }
    applyOperation({
      type: 'setFormProperty',
      patch: { properties: { [key]: value === null ? '' : value } },
    });
    return;
  }
  if (sel.kind === 'element') {
    applyOperation({ type: 'updateElementProperty', payload: { element: sel.name, key, value } });
    return;
  }
  if (sel.kind === 'attribute') {
    const payload: Record<string, unknown> = { originalName: sel.name, name: sel.name };
    if (key === 'Title') { payload.title = value === null ? '' : String(value); }
    if (key === 'Type') { payload.type = value === null ? '' : String(value); }
    if (key === 'MainAttribute') { payload.main = value === true; }
    if (key === 'SavedData') { payload.savedData = value === true; }
    if (key === 'FillChecking') { payload.fillChecking = value === null ? '' : String(value); }
    applyOperation({ type: 'updateAttribute', payload });
    return;
  }
  if (sel.kind === 'command') {
    const payload: Record<string, unknown> = { originalName: sel.name, name: sel.name };
    if (key === 'Title') { payload.title = value === null ? '' : String(value); }
    if (key === 'Action') { payload.action = value === null ? '' : String(value); }
    if (key === 'Shortcut') { payload.shortcut = value === null ? '' : String(value); }
    if (key === 'CallType') { payload.callType = value === null ? '' : String(value); }
    if (key === 'Representation') { payload.representation = value === null ? '' : String(value); }
    applyOperation({ type: 'updateCommand', payload });
    return;
  }
  if (sel.kind === 'parameter') {
    const payload: Record<string, unknown> = { originalName: sel.name, name: sel.name };
    if (key === 'Type') { payload.type = value === null ? '' : String(value); }
    if (key === 'KeyParameter') { payload.key = value === true; }
    applyOperation({ type: 'updateParameter', payload });
  }
}

function addElement(): void {
  const name = addElementName.value.trim();
  if (!name) {
    return;
  }
  const payload: Record<string, unknown> = { kind: addElementKind.value, name };
  if (addElementParent.value) { payload.parent = addElementParent.value; }
  if (addElementTitle.value.trim()) { payload.title = addElementTitle.value.trim(); }
  if (addElementPath.value.trim()) { payload.path = addElementPath.value.trim(); }
  if (addElementCommand.value.trim()) { payload.command = addElementCommand.value.trim(); }
  applyOperation({ type: 'addElement', payload });
  addElementName.value = '';
  addElementTitle.value = '';
  addElementPath.value = '';
  addElementCommand.value = '';
  select('element', name);
}

function addAttribute(): void {
  const name = addAttributeName.value.trim();
  if (!name) { return; }
  const payload: Record<string, unknown> = {
    name,
    type: addAttributeType.value.trim() || undefined,
    savedData: addAttributeSavedData.value,
  };
  if (addAttributeTitle.value.trim()) { payload.title = addAttributeTitle.value.trim(); }
  applyOperation({ type: 'addAttribute', payload });
  addAttributeName.value = '';
  addAttributeTitle.value = '';
  select('attribute', name);
}

function addCommand(): void {
  const name = addCommandName.value.trim();
  if (!name) { return; }
  const payload: Record<string, unknown> = { name };
  if (addCommandTitle.value.trim()) { payload.title = addCommandTitle.value.trim(); }
  if (addCommandAction.value.trim()) { payload.action = addCommandAction.value.trim(); }
  if (addCommandShortcut.value.trim()) { payload.shortcut = addCommandShortcut.value.trim(); }
  applyOperation({ type: 'addCommand', payload });
  addCommandName.value = '';
  addCommandTitle.value = '';
  addCommandAction.value = '';
  addCommandShortcut.value = '';
  select('command', name);
}

function addParameter(): void {
  const name = addParameterName.value.trim();
  if (!name) { return; }
  applyOperation({
    type: 'addParameter',
    payload: { name, type: addParameterType.value.trim() || 'string', key: addParameterKey.value },
  });
  addParameterName.value = '';
  select('parameter', name);
}

function renameSelected(): void {
  const newName = renameValue.value.trim();
  if (!newName || selection.value.kind === 'form') {
    return;
  }
  if (selection.value.kind === 'element') {
    applyOperation({ type: 'renameElement', element: selection.value.name, newName });
  } else if (selection.value.kind === 'attribute') {
    applyOperation({ type: 'updateAttribute', payload: { originalName: selection.value.name, name: newName } });
  } else if (selection.value.kind === 'command') {
    applyOperation({ type: 'updateCommand', payload: { originalName: selection.value.name, name: newName } });
  } else if (selection.value.kind === 'parameter') {
    applyOperation({ type: 'updateParameter', payload: { originalName: selection.value.name, name: newName } });
  }
  renameValue.value = '';
  selection.value = { kind: selection.value.kind, name: newName };
}

function removeSelected(): void {
  const sel = selection.value;
  if (sel.kind === 'element') {
    applyOperation({ type: 'removeElement', element: sel.name });
  } else if (sel.kind === 'attribute') {
    applyOperation({ type: 'removeAttribute', name: sel.name });
  } else if (sel.kind === 'command') {
    applyOperation({ type: 'removeCommand', name: sel.name });
  } else if (sel.kind === 'parameter') {
    applyOperation({ type: 'removeParameter', name: sel.name });
  }
  select('form');
}

function moveSelected(): void {
  if (selection.value.kind !== 'element') {
    return;
  }
  const payload: Record<string, unknown> = {
    element: selection.value.name,
    parent: moveParent.value || null,
  };
  if (moveIndex.value !== null && !Number.isNaN(moveIndex.value)) {
    payload.index = moveIndex.value;
  }
  applyOperation({ type: 'moveElement', ...payload });
}

function bindElementEvent(): void {
  const element = selection.value.kind === 'element' ? selection.value.name : bindEventElement.value.trim();
  if (!element || !bindEventName.value) {
    return;
  }
  const payload: Record<string, unknown> = { element, event: bindEventName.value };
  if (bindEventHandler.value.trim()) { payload.handler = bindEventHandler.value.trim(); }
  applyOperation({ type: 'bindEvent', payload });
  bindEventName.value = '';
  bindEventHandler.value = '';
}

function bindFormEvent(): void {
  if (!bindEventName.value) {
    return;
  }
  const payload: Record<string, unknown> = { event: bindEventName.value };
  if (bindEventHandler.value.trim()) { payload.handler = bindEventHandler.value.trim(); }
  applyOperation({ type: 'bindEvent', payload });
  bindEventName.value = '';
  bindEventHandler.value = '';
}

function unbindElementEvent(eventName: string): void {
  if (selection.value.kind !== 'element') {
    return;
  }
  applyOperation({ type: 'unbindEvent', payload: { element: selection.value.name, event: eventName } });
}

function unbindFormEvent(eventName: string): void {
  applyOperation({ type: 'unbindEvent', payload: { event: eventName } });
}

function handleHostMessage(message: HostToUiMessage): void {
  if (message.type !== 'formEditorState') {
    return;
  }
  state.value = message.state;
  const sel = selection.value;
  if (sel.kind === 'element' && !findElement(sel.name)) {
    select('form');
  } else if (sel.kind === 'attribute' && !state.value.attributes.some((item) => item.name === sel.name)) {
    select('form');
  } else if (sel.kind === 'command' && !state.value.commands.some((item) => item.name === sel.name)) {
    select('form');
  } else if (sel.kind === 'parameter' && !state.value.parameters.some((item) => item.name === sel.name)) {
    select('form');
  }
}

watch(() => state.value?.locked, (locked) => {
  if (locked) {
    errorMessage.value = '';
  }
});

onMounted(() => {
  props.messageBus.on('formEditorState', handleHostMessage);
});

onUnmounted(() => {
  props.messageBus.off('formEditorState', handleHostMessage);
});

// Сохраняем экспорт типов для шаблона/линтера (используются в computed-ветках).
const attributeType = (item: FormEditorAttributeDto): string => item.typeText;
const commandActions = (item: FormEditorCommandDto): string => item.actions.map((action) => action.handler).join(', ');
</script>

<template>
  <div class="form-editor">
    <div v-if="!state" class="error-banner">Редактор формы не загружен.</div>
    <template v-else>
      <header class="form-editor-toolbar">
        <span class="title">{{ state.title }}</span>
        <span class="badge">v{{ state.formatVersion }}</span>
        <span v-if="state.dirty" class="badge">изменена</span>
        <span v-if="state.locked" class="badge locked" :title="state.lockReason">только чтение</span>
        <vscode-button :disabled="state.locked || !state.canUndo" @click="send('undo')">Отменить</vscode-button>
        <vscode-button :disabled="state.locked || !state.canRedo" @click="send('redo')">Повторить</vscode-button>
        <vscode-button :disabled="state.locked || !state.dirty" @click="send('save')">Сохранить</vscode-button>
        <vscode-button :disabled="state.locked || !state.dirty" @click="send('discard')">Отменить правки</vscode-button>
        <vscode-button @click="send('reload')">Перечитать</vscode-button>
      </header>
      <div v-if="state.locked" class="error-banner">
        Редактирование запрещено: {{ state.lockReason }}
      </div>
      <div v-if="errorMessage" class="error-banner">{{ errorMessage }}</div>

      <div class="form-editor-layout">
        <section class="pane">
          <h3>Элементы</h3>
          <button type="button" class="list-row" :class="{ selected: selection.kind === 'form' }" @click="select('form')">
            Форма — {{ state.formName }}
          </button>
          <FormElementTree
            :nodes="state.elements"
            :selected-name="selection.kind === 'element' ? selection.name : null"
            @select="select('element', $event)"
          />
          <div class="add-form">
            <div class="field-row">
              <label>Вид</label>
              <select v-model="addElementKind" :disabled="state.locked">
                <option v-for="kind in ELEMENT_KINDS" :key="kind" :value="kind">{{ kind }}</option>
              </select>
            </div>
            <div class="field-row">
              <label>Имя</label>
              <input v-model="addElementName" placeholder="НовоеПоле" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Заголовок</label>
              <input v-model="addElementTitle" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Данные</label>
              <input v-model="addElementPath" placeholder="Объект.Наименование" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Команда</label>
              <input v-model="addElementCommand" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>В группу</label>
              <select v-model="addElementParent" :disabled="state.locked">
                <option value="">(корень)</option>
                <option v-for="name in containerNames" :key="name" :value="name">{{ name }}</option>
              </select>
            </div>
            <div class="actions-row">
              <vscode-button :disabled="state.locked || !addElementName.trim()" @click="addElement">Добавить элемент</vscode-button>
            </div>
          </div>
        </section>

        <section class="pane">
          <h3>Реквизиты формы</h3>
          <button
            v-for="item in state.attributes"
            :key="item.name"
            type="button"
            class="list-row"
            :class="{ selected: selection.kind === 'attribute' && selection.name === item.name }"
            @click="select('attribute', item.name)"
          >
            <span>{{ item.name }}</span>
            <span class="element-kind">{{ attributeType(item) }}</span>
          </button>
          <div class="add-form">
            <div class="field-row">
              <label>Имя</label>
              <input v-model="addAttributeName" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Тип</label>
              <input v-model="addAttributeType" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Заголовок</label>
              <input v-model="addAttributeTitle" :disabled="state.locked" />
            </div>
            <label>
              <input v-model="addAttributeSavedData" type="checkbox" :disabled="state.locked" />
              Сохраняемые данные
            </label>
            <div class="actions-row">
              <vscode-button :disabled="state.locked || !addAttributeName.trim()" @click="addAttribute">Добавить реквизит</vscode-button>
            </div>
          </div>

          <h3>Команды формы</h3>
          <button
            v-for="item in state.commands"
            :key="item.name"
            type="button"
            class="list-row"
            :class="{ selected: selection.kind === 'command' && selection.name === item.name }"
            @click="select('command', item.name)"
          >
            <span>{{ item.name }}</span>
            <span class="element-kind">{{ commandActions(item) }}</span>
          </button>
          <div class="add-form">
            <div class="field-row">
              <label>Имя</label>
              <input v-model="addCommandName" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Заголовок</label>
              <input v-model="addCommandTitle" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Обработчик</label>
              <input v-model="addCommandAction" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Клавиши</label>
              <input v-model="addCommandShortcut" :disabled="state.locked" />
            </div>
            <div class="actions-row">
              <vscode-button :disabled="state.locked || !addCommandName.trim()" @click="addCommand">Добавить команду</vscode-button>
            </div>
          </div>

          <h3>Параметры формы</h3>
          <button
            v-for="item in state.parameters"
            :key="item.name"
            type="button"
            class="list-row"
            :class="{ selected: selection.kind === 'parameter' && selection.name === item.name }"
            @click="select('parameter', item.name)"
          >
            <span>{{ item.name }}</span>
            <span class="element-kind">{{ item.typeText }}</span>
          </button>
          <div class="add-form">
            <div class="field-row">
              <label>Имя</label>
              <input v-model="addParameterName" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Тип</label>
              <input v-model="addParameterType" :disabled="state.locked" />
            </div>
            <label>
              <input v-model="addParameterKey" type="checkbox" :disabled="state.locked" />
              Ключевой параметр
            </label>
            <div class="actions-row">
              <vscode-button :disabled="state.locked || !addParameterName.trim()" @click="addParameter">Добавить параметр</vscode-button>
            </div>
          </div>

          <h3>События формы</h3>
          <div v-for="event in state.formEvents" :key="event.name" class="list-row">
            <span>{{ event.name }} → {{ event.handler }}</span>
            <vscode-button :disabled="state.locked" @click="unbindFormEvent(event.name)">×</vscode-button>
          </div>
          <div class="add-form">
            <div class="field-row">
              <label>Событие</label>
              <input v-model="bindEventName" placeholder="OnCreateAtServer" :disabled="state.locked" />
            </div>
            <div class="field-row">
              <label>Обработчик</label>
              <input v-model="bindEventHandler" placeholder="ПриСозданииНаСервере" :disabled="state.locked" />
            </div>
            <div class="actions-row">
              <vscode-button :disabled="state.locked || !bindEventName.trim()" @click="bindFormEvent">Привязать событие формы</vscode-button>
            </div>
          </div>
        </section>

        <section class="pane">
          <h3>{{ selectionTitle }}</h3>
          <div v-if="canRenameOrDelete" class="actions-row">
            <input v-model="renameValue" :placeholder="`Новое имя для ${selection.name}`" :disabled="state.locked" />
            <vscode-button :disabled="state.locked || !renameValue.trim()" @click="renameSelected">Переименовать</vscode-button>
            <vscode-button :disabled="state.locked" @click="removeSelected">Удалить</vscode-button>
          </div>
          <div v-for="field in selectedProperties" :key="field.key" class="field-row">
            <label>{{ field.label }}</label>
            <input
              v-if="field.kind === 'boolean'"
              type="checkbox"
              :checked="field.value === true"
              :disabled="state.locked || field.readonly"
              @change="onPropertyInput(field, $event)"
            />
            <select
              v-else-if="field.kind === 'enum'"
              :value="String(field.value ?? '')"
              :disabled="state.locked || field.readonly"
              @change="onPropertyInput(field, $event)"
            >
              <option v-for="option in field.enumOptions ?? []" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
            <input
              v-else
              :type="field.kind === 'number' ? 'number' : 'text'"
              :value="String(field.value ?? '')"
              :readonly="field.readonly"
              :disabled="state.locked || field.readonly"
              @change="onPropertyInput(field, $event)"
            />
          </div>

          <template v-if="selection.kind === 'element' && selectedElement">
            <h3>Перемещение и события элемента</h3>
            <div class="field-row">
              <label>В контейнер</label>
              <select v-model="moveParent" :disabled="state.locked">
                <option value="">(корень)</option>
                <option v-for="name in containerNames.filter((item) => item !== selectedElement?.name)" :key="name" :value="name">
                  {{ name }}
                </option>
              </select>
            </div>
            <div class="field-row">
              <label>Индекс</label>
              <input v-model.number="moveIndex" type="number" min="0" :disabled="state.locked" />
            </div>
            <div class="actions-row">
              <vscode-button :disabled="state.locked" @click="moveSelected">Переместить</vscode-button>
            </div>
            <div v-for="event in selectedElement.events" :key="event.name" class="list-row">
              <span>{{ event.name }} → {{ event.handler }}</span>
              <vscode-button :disabled="state.locked" @click="unbindElementEvent(event.name)">×</vscode-button>
            </div>
            <div class="add-form">
              <div class="field-row">
                <label>Событие</label>
                <select v-model="bindEventName" :disabled="state.locked">
                  <option value="">— выберите —</option>
                  <option v-for="name in selectedAllowedEvents" :key="name" :value="name">{{ name }}</option>
                </select>
              </div>
              <div class="field-row">
                <label>Обработчик</label>
                <input v-model="bindEventHandler" placeholder="будет создан в модуле формы" :disabled="state.locked" />
              </div>
              <div class="actions-row">
                <vscode-button :disabled="state.locked || !bindEventName" @click="bindElementEvent">
                  Привязать событие
                </vscode-button>
              </div>
            </div>
          </template>

          <h3>Предпросмотр</h3>
          <div class="preview-canvas">
            <div class="preview-node-head">{{ state.previewTitle }}</div>
            <FormPreviewNode v-for="node in state.preview" :key="node.name" :node="node" />
            <div v-if="state.preview.length === 0" class="preview-table-placeholder">Элементов формы нет</div>
          </div>
          <div v-if="state.moduleHandlers.length > 0" class="add-form">
            <h3>Обработчики модуля формы</h3>
            <div v-for="handler in state.moduleHandlers" :key="handler" class="list-row">{{ handler }}</div>
          </div>
        </section>
      </div>
    </template>
  </div>
</template>
