<template>
  <div class="branch-editor">
    <div class="row">
      <label class="check">
        <input
          type="checkbox"
          :checked="branch.allowed === true"
          @change="setAllowed(($event.target as HTMLInputElement).checked)"
        >
        РАЗРЕШЕННЫЕ
      </label>
      <label class="check">
        <input
          type="checkbox"
          :checked="branch.distinct"
          @change="setDistinct(($event.target as HTMLInputElement).checked)"
        >
        РАЗЛИЧНЫЕ
      </label>
      <label>ПЕРВЫЕ
        <input
          :value="branch.top?.count ?? ''"
          placeholder="10 или &Кол"
          @change="setTop(($event.target as HTMLInputElement).value)"
        />
      </label>
    </div>
    <label v-if="branch.top" class="comments-label">Комментарии ПЕРВЫЕ
      <textarea
        rows="1"
        :value="commentsToText(branch.top.comments)"
        @change="setTopComments(($event.target as HTMLTextAreaElement).value)"
      />
    </label>
    <label class="comments-label">Комментарии ветви
      <textarea
        rows="1"
        :value="commentsToText(branch.comments)"
        @change="setBranchComments(($event.target as HTMLTextAreaElement).value)"
      />
    </label>

    <div class="section-title">Поля выбора</div>
    <div
      v-for="(item, index) in branch.select"
      :key="selectKeys.keys[index]"
      class="item-row"
    >
      <QueryExpressionInput
        :model-value="item.expression"
        :available-fields="availableFields"
        allow-star
        @update:modelValue="setItemExpression(index, $event)"
      />
      <label>Псевдоним
        <input
          :value="item.alias ?? ''"
          @input="setItemAlias(index, ($event.target as HTMLInputElement).value)"
        />
      </label>
      <label class="comments-label">Комментарии
        <textarea
          rows="1"
          :value="commentsToText(item.comments)"
          @change="setItemComments(index, ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
      <button type="button" class="secondary" @click="removeSelectItem(index)">Удалить</button>
      <div v-if="item.nestedFields !== undefined" class="row nested-fields-row">
        <label class="grow">Вложенные поля
          <textarea
            class="list-text"
            rows="2"
            :value="nestedFieldsTextAt(index)"
            placeholder="Поле1, Поле2 КАК П, *"
            @focus="focusNestedFields(index)"
            @blur="blurNestedFields(index)"
            @input="setItemNestedFieldsText(index, ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
        <button type="button" class="secondary" @click="removeItemNestedFields(index)">
          Убрать вложенные поля
        </button>
        <div v-if="nestedFieldsErrorAt(index)" class="field-error">
          {{ nestedFieldsErrorAt(index) }}
        </div>
      </div>
      <button
        v-else
        type="button"
        class="secondary"
        @click="addItemNestedFields(index)"
      >Вложенные поля</button>
    </div>
    <div class="row">
      <button type="button" class="secondary" @click="addSelectItem">Добавить поле</button>
      <button type="button" class="secondary" @click="addStarItem">Добавить *</button>
    </div>

    <div class="section-title">Источник (ИЗ)</div>
    <div v-if="branch.from === null" class="row">
      <button type="button" class="secondary" @click="addFrom('table')">Добавить источник</button>
      <button type="button" class="secondary" @click="addFrom('subquery')">Добавить подзапрос</button>
    </div>
    <div v-else>
      <QuerySourceEditor
        :source="branch.from.source"
        :tables="tables"
        :available-fields="availableFields"
        @update:source="setFromSource"
        @request-table-fields="requestTableFields"
      />
      <button type="button" class="secondary" @click="removeFrom">Убрать источник ИЗ</button>
      <div
        v-for="(join, index) in branch.from.joins"
        :key="joinKeys.keys[index]"
        class="join-editor"
      >
        <div class="row">
          <label>Соединение
            <select :value="join.kind" @change="setJoinKind(index, $event)">
              <option value="inner">ВНУТРЕННЕЕ</option>
              <option value="left">ЛЕВОЕ</option>
              <option value="right">ПРАВОЕ</option>
              <option value="full">ПОЛНОЕ</option>
              <option value="cross">ЧЕРЕЗ ЗАПЯТУЮ</option>
            </select>
          </label>
          <button type="button" class="secondary" @click="removeJoin(index)">Удалить соединение</button>
        </div>
        <QuerySourceEditor
          :source="join.source"
          :tables="tables"
          :available-fields="availableFields"
          @update:source="setJoinSource(index, $event)"
          @request-table-fields="requestTableFields"
        />
        <div v-if="join.kind !== 'cross'" class="row">
          <label class="grow">Условие ПО
            <QueryExpressionInput
              :model-value="join.condition"
              :available-fields="availableFields"
              @update:modelValue="setJoinCondition(index, $event)"
            />
          </label>
        </div>
        <label class="comments-label">Комментарии соединения
          <textarea
            rows="1"
            :value="commentsToText(join.comments)"
            @change="setJoinComments(index, ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
      </div>
      <button type="button" class="secondary" @click="addJoin('table')">Добавить соединение</button>
      <button type="button" class="secondary" @click="addJoin('subquery')">Добавить соединение-подзапрос</button>
    </div>

    <div class="section">
      <div class="row">
        <label class="grow">ГДЕ
          <QueryExpressionInput
            v-if="branch.where"
            :model-value="branch.where"
            :available-fields="availableFields"
            @update:modelValue="setWhere($event)"
          />
        </label>
        <button v-if="branch.where" type="button" class="secondary" @click="removeWhere">
          Убрать ГДЕ
        </button>
        <button v-else type="button" class="secondary" @click="addWhere">Добавить ГДЕ</button>
      </div>
    </div>

    <div class="section">
      <div class="section-title">СГРУППИРОВАТЬ ПО</div>
      <div
        v-for="(expression, index) in branch.groupBy"
        :key="groupKeys.keys[index]"
        class="item-row"
      >
        <QueryExpressionInput
          :model-value="expression"
          :available-fields="availableFields"
          @update:modelValue="setGroupExpression(index, $event)"
        />
        <button type="button" class="secondary" @click="removeGroup(index)">Удалить</button>
      </div>
      <button type="button" class="secondary" @click="addGroup">Добавить группировку</button>
    </div>

    <div class="section">
      <div class="row">
        <label class="grow">ИМЕЮЩИЕ
          <QueryExpressionInput
            v-if="branch.having"
            :model-value="branch.having"
            :available-fields="availableFields"
            @update:modelValue="setHaving($event)"
          />
        </label>
        <button v-if="branch.having" type="button" class="secondary" @click="removeHaving">
          Убрать ИМЕЮЩИЕ
        </button>
        <button v-else type="button" class="secondary" @click="addHaving">
          Добавить ИМЕЮЩИЕ
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onUnmounted, ref, toRaw, watch } from 'vue';
import type { QueryMetadataTableDto } from '@ui-shared/types/queryBuilder';
import {
  clearQueryBuilderExpressionError,
  setQueryBuilderExpressionError,
  type QueryBuilderFieldOption,
} from '../../../../src/domain/query/QueryBuilderUiState';
import {
  appendQueryBuilderRowKey,
  createQueryBuilderRowKeys,
  removeQueryBuilderRowKey,
  resetQueryBuilderRowKeys,
} from '../../../../src/domain/query/QueryBuilderRowKeys';
import {
  formatQueryNestedFieldsText,
  parseQueryNestedFieldsText,
} from '../../../../src/domain/query/QueryExpressionListText';
import { createDefaultSubquerySource } from '../../../../src/domain/query/QuerySourceConversion';
import type {
  QueryCommaJoin,
  QueryExplicitJoin,
  QueryExpression,
  QueryFromClause,
  QueryJoin,
  QueryJoinKind,
  QuerySelectBranch,
  QuerySelectItem,
  QuerySource,
} from '../../../../src/domain/query/QueryModel';
import { commentsToText, withComments } from '../comments';
import { nextQueryExpressionInputId, QUERY_BUILDER_UI_KEY } from '../context';
import QueryExpressionInput from './QueryExpressionInput.vue';
import QuerySourceEditor from './QuerySourceEditor.vue';

const props = defineProps<{
  branch: QuerySelectBranch;
  tables: readonly QueryMetadataTableDto[];
  availableFields: readonly QueryBuilderFieldOption[];
}>();

const emit = defineEmits<{
  (event: 'update:branch', value: QuerySelectBranch): void;
  (event: 'requestTableFields', table: string): void;
}>();

const ui = inject(QUERY_BUILDER_UI_KEY, null);
const branch = computed(() => props.branch);
const selectKeys = ref(createQueryBuilderRowKeys(branch.value.select.length, 'select'));
const joinKeys = ref(
  createQueryBuilderRowKeys(branch.value.from?.joins.length ?? 0, 'join')
);
const groupKeys = ref(createQueryBuilderRowKeys(branch.value.groupBy.length, 'group'));
const nestedErrorBase = nextQueryExpressionInputId();
const nestedDrafts = ref<Record<string, string>>({});
const nestedErrors = ref<Record<string, string>>({});
let lastLocalBranch: QuerySelectBranch | null = null;

function nestedFieldsErrorId(key: string): string {
  return `${nestedErrorBase}:${key}`;
}

function setNestedFieldsError(key: string, message: string): void {
  const next = { ...nestedErrors.value };
  if (message === '') {
    delete next[key];
  } else {
    next[key] = message;
  }
  nestedErrors.value = next;
  if (ui === null) {
    return;
  }
  if (message === '') {
    clearQueryBuilderExpressionError(ui, nestedFieldsErrorId(key));
  } else {
    setQueryBuilderExpressionError(ui, nestedFieldsErrorId(key), message);
  }
}

function clearNestedDraft(key: string): void {
  const next = { ...nestedDrafts.value };
  delete next[key];
  nestedDrafts.value = next;
}

function clearAllNestedFieldsErrors(): void {
  for (const key of Object.keys(nestedErrors.value)) {
    setNestedFieldsError(key, '');
  }
  nestedDrafts.value = {};
}

function nestedFieldsTextAt(index: number): string {
  const key = selectKeys.value.keys[index];
  if (key === undefined) {
    return '';
  }
  const draft = nestedDrafts.value[key];
  if (draft !== undefined) {
    return draft;
  }
  const item = branch.value.select[index];
  return formatQueryNestedFieldsText(item?.nestedFields ?? []);
}

function nestedFieldsErrorAt(index: number): string {
  const key = selectKeys.value.keys[index];
  return key === undefined ? '' : nestedErrors.value[key] ?? '';
}

function focusNestedFields(index: number): void {
  const key = selectKeys.value.keys[index];
  if (key === undefined) {
    return;
  }
  nestedDrafts.value = {
    ...nestedDrafts.value,
    [key]: nestedFieldsTextAt(index),
  };
}

function blurNestedFields(index: number): void {
  const key = selectKeys.value.keys[index];
  if (key === undefined || nestedErrors.value[key] !== undefined) {
    return;
  }
  const draft = nestedDrafts.value[key];
  if (draft !== undefined) {
    const parsed = parseQueryNestedFieldsText(draft);
    if (!parsed.ok) {
      return;
    }
    if (parsed.fields.length === 0) {
      removeNestedFieldsAt(index);
    }
  }
  clearNestedDraft(key);
}

function commitNestedFields(key: string, text: string): void {
  const index = selectKeys.value.keys.indexOf(key);
  if (index < 0) {
    return;
  }
  const parsed = parseQueryNestedFieldsText(text);
  if (!parsed.ok) {
    setNestedFieldsError(key, parsed.reason);
    return;
  }
  setNestedFieldsError(key, '');
  if (parsed.fields.length === 0) {
    // Пустой ввод во время редактирования сохраняет textarea и черновик:
    // иначе v-if скроет поле и пользователь потеряет фокус. Удаление
    // nestedFields выполняется на blur или кнопкой «Убрать вложенные поля».
    return;
  }
  updateSelectItem(index, (current) => ({ ...current, nestedFields: parsed.fields }));
}

function setItemNestedFieldsText(index: number, value: string): void {
  const key = selectKeys.value.keys[index];
  if (key === undefined) {
    return;
  }
  nestedDrafts.value = { ...nestedDrafts.value, [key]: value };
  commitNestedFields(key, value);
}

function addItemNestedFields(index: number): void {
  updateSelectItem(index, (current) => ({
    ...current,
    nestedFields: [{ name: 'Поле' }],
  }));
}

function removeNestedFieldsAt(index: number): void {
  updateSelectItem(index, (current) => {
    if (current.nestedFields === undefined) {
      return current;
    }
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'nestedFields');
    return rest;
  });
}

function removeItemNestedFields(index: number): void {
  const key = selectKeys.value.keys[index];
  if (key !== undefined) {
    setNestedFieldsError(key, '');
    clearNestedDraft(key);
  }
  removeNestedFieldsAt(index);
}

function updateBranch(update: (current: QuerySelectBranch) => QuerySelectBranch): void {
  const next = update(branch.value);
  lastLocalBranch = next;
  emit('update:branch', next);
}

watch(
  () => props.branch,
  (value) => {
    // props.branch приходит через глубокий reactive, а lastLocalBranch хранит
    // исходный объект: сравниваем нормализованные ссылки, иначе собственное
    // обновление пересоздаёт ключи строк и монтирует редакторы заново.
    if (toRaw(value) === toRaw(lastLocalBranch)) {
      return;
    }
    clearAllNestedFieldsErrors();
    selectKeys.value = resetQueryBuilderRowKeys(selectKeys.value, value.select.length);
    joinKeys.value = resetQueryBuilderRowKeys(joinKeys.value, value.from?.joins.length ?? 0);
    groupKeys.value = resetQueryBuilderRowKeys(groupKeys.value, value.groupBy.length);
  },
  { flush: 'sync' }
);

function defaultCondition(): QueryExpression {
  return { kind: 'literal', literalKind: 'number', raw: '1' };
}

function setDistinct(value: boolean): void {
  updateBranch((current) => ({ ...current, distinct: value }));
}

function setAllowed(value: boolean): void {
  updateBranch((current) => {
    if (value) {
      return current.allowed === true ? current : { ...current, allowed: true };
    }
    if (current.allowed === undefined) {
      return current;
    }
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'allowed');
    return rest;
  });
}

function setTop(value: string): void {
  const count = value.trim();
  updateBranch((current) => {
    if (count === '') {
      if (current.top === undefined) {
        return current;
      }
      const rest = { ...current };
      Reflect.deleteProperty(rest, 'top');
      return rest;
    }
    const top = current.top === undefined ? { count } : { ...current.top, count };
    return { ...current, top };
  });
}

function setTopComments(value: string): void {
  updateBranch((current) =>
    current.top === undefined ? current : { ...current, top: withComments(current.top, value) }
  );
}

function setBranchComments(value: string): void {
  updateBranch((current) => withComments(current, value));
}

function updateSelectItem(
  index: number,
  update: (item: QuerySelectItem) => QuerySelectItem
): void {
  updateBranch((current) => ({
    ...current,
    select: current.select.map((item, position) =>
      position === index ? update(item) : item
    ),
  }));
}

function setItemExpression(index: number, expression: QueryExpression): void {
  updateSelectItem(index, (item) => ({ ...item, expression }));
}

function setItemAlias(index: number, value: string): void {
  updateSelectItem(index, (item) => {
    if (value === '') {
      const rest = { ...item };
      Reflect.deleteProperty(rest, 'alias');
      return rest;
    }
    return { ...item, alias: value };
  });
}

function setItemComments(index: number, value: string): void {
  updateSelectItem(index, (item) => withComments(item, value));
}

function addSelectItem(): void {
  selectKeys.value = appendQueryBuilderRowKey(selectKeys.value);
  updateBranch((current) => ({
    ...current,
    select: [...current.select, { expression: { kind: 'name', parts: ['Поле'] } }],
  }));
}

function addStarItem(): void {
  selectKeys.value = appendQueryBuilderRowKey(selectKeys.value);
  updateBranch((current) => ({
    ...current,
    select: [...current.select, { expression: { kind: 'name', parts: ['*'] } }],
  }));
}

function removeSelectItem(index: number): void {
  const key = selectKeys.value.keys[index];
  if (key !== undefined) {
    // Ошибкой вложенных полей владеет редактор ветви, а не строка: при
    // размонтировании строки её нужно снять, иначе подтверждение останется
    // заблокированным. Ошибки остальных строк не трогаем.
    setNestedFieldsError(key, '');
    clearNestedDraft(key);
  }
  selectKeys.value = removeQueryBuilderRowKey(selectKeys.value, index);
  updateBranch((current) => ({
    ...current,
    select: current.select.filter((_, position) => position !== index),
  }));
}

function updateFrom(update: (current: QueryFromClause) => QueryFromClause): void {
  updateBranch((current) =>
    current.from === null ? current : { ...current, from: update(current.from) }
  );
}

function defaultSource(kind: QuerySource['kind']): QuerySource {
  return kind === 'subquery' ? createDefaultSubquerySource() : { kind: 'table', table: '' };
}

function addFrom(kind: QuerySource['kind'] = 'table'): void {
  joinKeys.value = resetQueryBuilderRowKeys(joinKeys.value, 0);
  updateBranch((current) => ({
    ...current,
    from: { source: defaultSource(kind), joins: [] },
  }));
}

function removeFrom(): void {
  joinKeys.value = resetQueryBuilderRowKeys(joinKeys.value, 0);
  updateBranch((current) => ({ ...current, from: null }));
}

function setFromSource(source: QuerySource): void {
  updateFrom((current) => ({ ...current, source }));
}

function updateJoin(index: number, update: (join: QueryJoin) => QueryJoin): void {
  updateFrom((current) => ({
    ...current,
    joins: current.joins.map((join, position) =>
      position === index ? update(join) : join
    ),
  }));
}

function addJoin(kind: QuerySource['kind'] = 'table'): void {
  joinKeys.value = appendQueryBuilderRowKey(joinKeys.value);
  updateFrom((current) => ({
    ...current,
    joins: [
      ...current.joins,
      {
        kind: 'inner',
        source: defaultSource(kind),
        condition: defaultCondition(),
      },
    ],
  }));
}

function removeJoin(index: number): void {
  joinKeys.value = removeQueryBuilderRowKey(joinKeys.value, index);
  updateFrom((current) => ({
    ...current,
    joins: current.joins.filter((_, position) => position !== index),
  }));
}

function setJoinKind(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  updateJoin(index, (join) => {
    const comments = join.comments;
    if (value === 'cross') {
      const cross: QueryCommaJoin = {
        kind: 'cross',
        source: join.source,
        ...(comments === undefined ? {} : { comments }),
      };
      return cross;
    }
    const kind: Exclude<QueryJoinKind, 'cross'> =
      value === 'left' || value === 'right' || value === 'full' ? value : 'inner';
    const explicit: QueryExplicitJoin = {
      kind,
      source: join.source,
      condition: join.kind === 'cross' ? defaultCondition() : join.condition,
      ...(comments === undefined ? {} : { comments }),
    };
    return explicit;
  });
}

function setJoinSource(index: number, source: QuerySource): void {
  updateJoin(index, (join) => ({ ...join, source }));
}

function setJoinCondition(index: number, expression: QueryExpression): void {
  updateJoin(index, (join) =>
    join.kind === 'cross' ? join : { ...join, condition: expression }
  );
}

function setJoinComments(index: number, value: string): void {
  updateJoin(index, (join) => withComments(join, value));
}

function setWhere(expression: QueryExpression): void {
  updateBranch((current) => ({ ...current, where: expression }));
}

function addWhere(): void {
  updateBranch((current) => ({ ...current, where: defaultCondition() }));
}

function removeWhere(): void {
  updateBranch((current) => {
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'where');
    return rest;
  });
}

function setGroupExpression(index: number, expression: QueryExpression): void {
  updateBranch((current) => ({
    ...current,
    groupBy: current.groupBy.map((item, position) =>
      position === index ? expression : item
    ),
  }));
}

function addGroup(): void {
  groupKeys.value = appendQueryBuilderRowKey(groupKeys.value);
  updateBranch((current) => ({
    ...current,
    groupBy: [...current.groupBy, { kind: 'name', parts: ['Поле'] }],
  }));
}

function removeGroup(index: number): void {
  groupKeys.value = removeQueryBuilderRowKey(groupKeys.value, index);
  updateBranch((current) => ({
    ...current,
    groupBy: current.groupBy.filter((_, position) => position !== index),
  }));
}

function setHaving(expression: QueryExpression): void {
  updateBranch((current) => ({ ...current, having: expression }));
}

function addHaving(): void {
  updateBranch((current) => ({ ...current, having: defaultCondition() }));
}

function removeHaving(): void {
  updateBranch((current) => {
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'having');
    return rest;
  });
}

function requestTableFields(table: string): void {
  emit('requestTableFields', table);
}

onUnmounted(() => {
  clearAllNestedFieldsErrors();
});
</script>
