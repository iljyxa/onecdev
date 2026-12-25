<template>
  <div class="source-editor">
    <div class="row">
      <label>Вид источника
        <select :value="source.kind" @change="setSourceKind(($event.target as HTMLSelectElement).value)">
          <option value="table">Таблица</option>
          <option value="subquery">Подзапрос</option>
        </select>
      </label>
    </div>
    <template v-if="source.kind === 'table'">
      <div class="row">
        <label class="grow">Таблица
          <input
            list="query-tables"
            :value="source.table"
            placeholder="Справочник.Номенклатура"
            @change="setTable(($event.target as HTMLInputElement).value)"
          />
        </label>
        <label>Псевдоним
          <input
            :value="source.alias ?? ''"
            @input="setAlias(($event.target as HTMLInputElement).value)"
          />
        </label>
      </div>
      <div class="parameters">
        <div class="section-title">Параметры таблицы</div>
        <div
          v-for="(parameter, index) in source.parameters ?? []"
          :key="parameterKeys.keys[index]"
          class="item-row"
        >
          <QueryExpressionInput
            v-if="parameter !== null"
            :model-value="parameter"
            :available-fields="availableFields"
            @update:modelValue="setParameter(index, $event)"
          />
          <span v-else>Параметр не задан</span>
          <button
            v-if="parameter === null"
            type="button"
            class="secondary"
            @click="setParameter(index, { kind: 'parameter', name: 'Параметр' })"
          >
            Задать
          </button>
          <button
            v-else
            type="button"
            class="secondary"
            @click="clearParameter(index)"
          >
            Очистить параметр
          </button>
          <button type="button" class="secondary" @click="removeParameter(index)">
            Удалить параметр
          </button>
        </div>
        <button type="button" class="secondary" @click="addParameter">Добавить параметр</button>
        <button
          v-if="source.parameters !== undefined"
          type="button"
          class="secondary"
          @click="removeParameters"
        >
          Убрать скобки параметров
        </button>
      </div>
    </template>
    <template v-else-if="source.kind === 'subquery'">
      <div class="row">
        <label class="grow">Псевдоним подзапроса
          <input
            :value="source.alias"
            @input="setSubqueryAlias(($event.target as HTMLInputElement).value)"
          />
        </label>
        <button type="button" class="secondary" @click="expanded = !expanded">
          {{ expanded ? 'Свернуть подзапрос' : 'Редактировать подзапрос' }}
        </button>
      </div>
      <!-- v-show сохраняет смонтированный редактор: черновик и ошибка выражения
           не теряются при сворачивании подзапроса. -->
      <div v-show="expanded" class="sub-editor">
        <QuerySelectStatementEditor
          :statement="subqueryStatementFor(source.query)"
          :tables="tables"
          :available-fields="nestedAvailableFields"
          :allow-into="false"
          :show-comments="false"
          @update:statement="updateSubqueryStatement"
          @request-table-fields="requestTableFields"
        />
      </div>
    </template>
    <label class="comments-label">Комментарии
      <textarea
        rows="2"
        :value="commentsText"
        placeholder="// комментарий"
        @change="setComments(($event.target as HTMLTextAreaElement).value)"
      />
    </label>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, toRaw, watch } from 'vue';
import type { QueryMetadataTableDto } from '@ui-shared/types/queryBuilder';
import {
  availableQueryBuilderFieldsForQuery,
  clearQueryTableSourceParameter,
  setQueryTableSourceParameter,
  type QueryBuilderAvailableFields,
  type QueryBuilderFieldOption,
} from '../../../../src/domain/query/QueryBuilderUiState';
import {
  appendQueryBuilderRowKey,
  createQueryBuilderRowKeys,
  removeQueryBuilderRowKey,
  resetQueryBuilderRowKeys,
} from '../../../../src/domain/query/QueryBuilderRowKeys';
import type {
  QueryExpression,
  QuerySelectQuery,
  QuerySelectStatement,
  QuerySource,
  QuerySubquerySource,
  QueryTableSource,
} from '../../../../src/domain/query/QueryModel';
import {
  convertSubquerySourceToTable,
  convertTableSourceToSubquery,
} from '../../../../src/domain/query/QuerySourceConversion';
import { commentsToText, withComments } from '../comments';
import { QUERY_BUILDER_UI_KEY } from '../context';
import QueryExpressionInput from './QueryExpressionInput.vue';
import QuerySelectStatementEditor from './QuerySelectStatementEditor.vue';

const props = defineProps<{
  source: QuerySource;
  tables: readonly QueryMetadataTableDto[];
  availableFields: readonly QueryBuilderFieldOption[];
}>();

const emit = defineEmits<{
  (event: 'update:source', value: QuerySource): void;
  (event: 'requestTableFields', table: string): void;
}>();

const ui = inject(QUERY_BUILDER_UI_KEY, null);
const source = computed(() => props.source);
const expanded = ref(false);
const commentsText = computed(() => commentsToText(source.value.comments));
const parameterKeys = ref(
  createQueryBuilderRowKeys(
    source.value.kind === 'table' ? source.value.parameters?.length ?? 0 : 0,
    'parameter'
  )
);
let lastLocalSource: QuerySource | null = null;
let observedKind: QuerySource['kind'] = source.value.kind;
let observedParameters =
  source.value.kind === 'table' ? source.value.parameters : undefined;

function emitSource(next: QuerySource): void {
  lastLocalSource = next;
  emit('update:source', next);
}

watch(
  () => props.source,
  (value) => {
    const nextParameters = value.kind === 'table' ? value.parameters : undefined;
    // props.source — reactive-прокси, lastLocalSource — сырой объект
    // собственного emit: нормализуем ссылки, чтобы не сбрасывать ключи.
    const isLocal = toRaw(value) === toRaw(lastLocalSource);
    const kindChanged = value.kind !== observedKind;
    const parametersChanged =
      toRaw(nextParameters) !== toRaw(observedParameters);
    observedKind = value.kind;
    observedParameters = nextParameters;
    // Смена имени таблицы не меняет список параметров и не должна
    // размонтировать редакторы с черновиками выражений.
    if (isLocal || (!kindChanged && !parametersChanged)) {
      return;
    }
    parameterKeys.value = resetQueryBuilderRowKeys(
      parameterKeys.value,
      nextParameters?.length ?? 0
    );
  },
  { flush: 'sync' }
);
const nestedAvailableFields = computed<QueryBuilderAvailableFields>(() => {
  if (source.value.kind !== 'subquery' || ui === null) {
    return { head: [], unions: [], statement: [] };
  }
  return availableQueryBuilderFieldsForQuery(ui, source.value.query);
});

function subqueryStatementFor(query: QuerySelectQuery): QuerySelectStatement {
  return { kind: 'select', query, terminated: false };
}

function updateTable(update: (current: QueryTableSource) => QueryTableSource): void {
  if (source.value.kind !== 'table') {
    return;
  }
  emitSource(update(source.value));
}

function updateSubquery(update: (current: QuerySubquerySource) => QuerySubquerySource): void {
  if (source.value.kind !== 'subquery') {
    return;
  }
  emitSource(update(source.value));
}

function setTable(value: string): void {
  if (source.value.kind !== 'table') {
    return;
  }
  emitSource({ ...source.value, table: value });
  const trimmed = value.trim();
  if (trimmed !== '') {
    emit('requestTableFields', trimmed);
  }
}

function setAlias(value: string): void {
  updateTable((current) => {
    if (value === '') {
      const rest = { ...current };
      Reflect.deleteProperty(rest, 'alias');
      return rest;
    }
    return { ...current, alias: value };
  });
}

function setSubqueryAlias(value: string): void {
  updateSubquery((current) => ({ ...current, alias: value }));
}

function setParameter(index: number, expression: QueryExpression): void {
  updateTable((current) => setQueryTableSourceParameter(current, index, expression));
}

function clearParameter(index: number): void {
  updateTable((current) => clearQueryTableSourceParameter(current, index));
}

function addParameter(): void {
  parameterKeys.value = appendQueryBuilderRowKey(parameterKeys.value);
  updateTable((current) => ({
    ...current,
    parameters: [
      ...(current.parameters ?? []),
      { kind: 'parameter', name: 'Параметр' },
    ],
  }));
}

function removeParameter(index: number): void {
  parameterKeys.value = removeQueryBuilderRowKey(parameterKeys.value, index);
  updateTable((current) =>
    current.parameters === undefined
      ? current
      : {
          ...current,
          // Пустой список параметров сохраняет синтаксис табличной функции «Функция()».
          parameters: current.parameters.filter((_, position) => position !== index),
        }
  );
}

function setSourceKind(value: string): void {
  const current = source.value;
  if ((value !== 'table' && value !== 'subquery') || current.kind === value) {
    return;
  }
  parameterKeys.value = resetQueryBuilderRowKeys(parameterKeys.value, 0);
  if (value === 'subquery') {
    emitSource(convertTableSourceToSubquery(current as QueryTableSource));
    return;
  }
  emitSource(convertSubquerySourceToTable(current as QuerySubquerySource));
}

function removeParameters(): void {
  parameterKeys.value = resetQueryBuilderRowKeys(parameterKeys.value, 0);
  updateTable((current) => {
    if (current.parameters === undefined) {
      return current;
    }
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'parameters');
    return rest;
  });
}

function setComments(value: string): void {
  emitSource(withComments(source.value, value));
}

function updateSubqueryStatement(next: QuerySelectStatement): void {
  updateSubquery((current) => ({ ...current, query: next.query }));
}

function requestTableFields(table: string): void {
  emit('requestTableFields', table);
}
</script>
