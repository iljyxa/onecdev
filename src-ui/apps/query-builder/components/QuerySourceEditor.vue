<template>
  <div class="source-editor">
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
        <div v-for="(parameter, index) in source.parameters ?? []" :key="index" class="item-row">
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
          <button type="button" class="secondary" @click="removeParameter(index)">
            Удалить параметр
          </button>
        </div>
        <button type="button" class="secondary" @click="addParameter">Добавить параметр</button>
      </div>
    </template>
    <template v-else>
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
      <div v-if="expanded && subqueryStatement" class="sub-editor">
        <QuerySelectStatementEditor
          :statement="subqueryStatement"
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
import { computed, ref } from 'vue';
import type { QueryMetadataTableDto } from '@ui-shared/types/queryBuilder';
import type {
  QueryBuilderAvailableFields,
  QueryBuilderFieldOption,
} from '../../../../src/domain/query/QueryBuilderUiState';
import type {
  QueryExpression,
  QuerySelectStatement,
  QuerySource,
  QuerySubquerySource,
  QueryTableSource,
} from '../../../../src/domain/query/QueryModel';
import { commentsToText, withComments } from '../comments';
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

const source = computed(() => props.source);
const expanded = ref(false);
const commentsText = computed(() => commentsToText(source.value.comments));
const subqueryStatement = computed<QuerySelectStatement | undefined>(() =>
  source.value.kind === 'subquery'
    ? { kind: 'select', query: source.value.query, terminated: false }
    : undefined
);
const nestedAvailableFields = computed<QueryBuilderAvailableFields>(() => ({
  head: props.availableFields,
  unions: [],
  statement: props.availableFields,
}));

function updateTable(update: (current: QueryTableSource) => QueryTableSource): void {
  if (source.value.kind !== 'table') {
    return;
  }
  emit('update:source', update(source.value));
}

function updateSubquery(update: (current: QuerySubquerySource) => QuerySubquerySource): void {
  if (source.value.kind !== 'subquery') {
    return;
  }
  emit('update:source', update(source.value));
}

function setTable(value: string): void {
  if (source.value.kind !== 'table') {
    return;
  }
  emit('update:source', { ...source.value, table: value });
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
  updateTable((current) => ({
    ...current,
    parameters: (current.parameters ?? []).map((item, position) =>
      position === index ? expression : item
    ),
  }));
}

function addParameter(): void {
  updateTable((current) => ({
    ...current,
    parameters: [
      ...(current.parameters ?? []),
      { kind: 'parameter', name: 'Параметр' },
    ],
  }));
}

function removeParameter(index: number): void {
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

function setComments(value: string): void {
  emit('update:source', withComments(source.value, value));
}

function updateSubqueryStatement(next: QuerySelectStatement): void {
  updateSubquery((current) => ({ ...current, query: next.query }));
}

function requestTableFields(table: string): void {
  emit('requestTableFields', table);
}
</script>
