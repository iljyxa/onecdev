<template>
  <div class="statement-editor">
    <label v-if="showComments" class="comments-label">Комментарии инструкции
      <textarea
        rows="2"
        :value="commentsToText(statement.comments)"
        placeholder="// комментарий"
        @change="setStatementComments(($event.target as HTMLTextAreaElement).value)"
      />
    </label>
    <div v-if="allowInto" class="row">
      <label class="grow">ПОМЕСТИТЬ
        <input
          :value="statement.into ?? ''"
          placeholder="Имя временной таблицы"
          @input="setInto(($event.target as HTMLInputElement).value)"
        />
      </label>
    </div>
    <template v-if="showIndexBy">
      <div class="row">
        <label class="grow">ИНДЕКСИРОВАТЬ ПО
          <input
            :value="indexByText"
            placeholder="Т.Поле1, Т.Поле2"
            @focus="indexByFocused = true"
            @blur="indexByFocused = false"
            @input="setIndexByText(($event.target as HTMLInputElement).value)"
          />
        </label>
      </div>
      <div v-if="indexByError" class="field-error">{{ indexByError }}</div>
    </template>
    <div class="row">
      <label class="check">
        <input
          type="checkbox"
          :checked="statement.query.autoOrder"
          @change="setAutoOrder(($event.target as HTMLInputElement).checked)"
        >
        АВТОУПОРЯДОЧИВАНИЕ
      </label>
    </div>

    <QuerySelectBranchEditor
      :branch="statement.query.head"
      :tables="tables"
      :available-fields="availableFields.head"
      @update:branch="setHead"
      @request-table-fields="requestTableFields"
    />

    <div class="section">
      <div class="section-title">ОБЪЕДИНЕНИЯ</div>
      <div
        v-for="(union, index) in statement.query.unions"
        :key="unionKeys.keys[index]"
        class="union-editor"
      >
        <div class="row">
          <label class="check">
            <input
              type="checkbox"
              :checked="union.all"
              @change="setUnionAll(index, ($event.target as HTMLInputElement).checked)"
            >
            ОБЪЕДИНИТЬ ВСЕ
          </label>
          <button type="button" class="secondary" @click="removeUnion(index)">
            Удалить объединение
          </button>
        </div>
        <label class="comments-label">Комментарии объединения
          <textarea
            rows="1"
            :value="commentsToText(union.comments)"
            @change="setUnionComments(index, ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
        <QuerySelectBranchEditor
          :branch="union.branch"
          :tables="tables"
          :available-fields="availableFields.unions[index] ?? availableFields.statement"
          @update:branch="setUnionBranch(index, $event)"
          @request-table-fields="requestTableFields"
        />
      </div>
      <button type="button" class="secondary" @click="addUnion">Добавить ОБЪЕДИНИТЬ</button>
    </div>

    <div class="section">
      <div class="section-title">УПОРЯДОЧИТЬ ПО</div>
      <div
        v-for="(item, index) in statement.query.orderBy"
        :key="orderKeys.keys[index]"
        class="item-row"
      >
        <QueryExpressionInput
          :model-value="item.expression"
          :available-fields="availableFields.statement"
          @update:modelValue="setOrderExpression(index, $event)"
        />
        <select :value="item.direction ?? ''" @change="setOrderDirection(index, $event)">
          <option value="">Направление</option>
          <option value="asc">ВОЗР</option>
          <option value="desc">УБЫВ</option>
        </select>
        <label class="comments-label">Комментарии
          <textarea
            rows="1"
            :value="commentsToText(item.comments)"
            @change="setOrderComments(index, ($event.target as HTMLTextAreaElement).value)"
          />
        </label>
        <button type="button" class="secondary" @click="removeOrder(index)">Удалить</button>
      </div>
      <button type="button" class="secondary" @click="addOrder">Добавить сортировку</button>
    </div>

    <div class="section">
      <div class="section-title">ИТОГИ</div>
      <template v-if="statement.query.totals">
        <QueryTotalsEditor
          :totals="statement.query.totals"
          :available-fields="availableFields.statement"
          @update:totals="setTotals"
        />
        <button type="button" class="secondary" @click="removeTotals">Убрать ИТОГИ</button>
      </template>
      <button v-else type="button" class="secondary" @click="addTotals">Добавить ИТОГИ</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onUnmounted, ref, toRaw, watch } from 'vue';
import type { QueryMetadataTableDto } from '@ui-shared/types/queryBuilder';
import {
  clearQueryBuilderExpressionError,
  setQueryBuilderExpressionError,
  type QueryBuilderAvailableFields,
} from '../../../../src/domain/query/QueryBuilderUiState';
import {
  appendQueryBuilderRowKey,
  createQueryBuilderRowKeys,
  removeQueryBuilderRowKey,
  resetQueryBuilderRowKeys,
} from '../../../../src/domain/query/QueryBuilderRowKeys';
import {
  formatQueryExpressionListText,
  parseQueryExpressionListText,
} from '../../../../src/domain/query/QueryExpressionListText';
import type {
  QueryExpression,
  QueryOrderItem,
  QuerySelectBranch,
  QuerySelectQuery,
  QuerySelectStatement,
  QueryTotals,
  QueryUnionBranch,
} from '../../../../src/domain/query/QueryModel';
import { commentsToText, withComments } from '../comments';
import { nextQueryExpressionInputId, QUERY_BUILDER_UI_KEY } from '../context';
import QueryExpressionInput from './QueryExpressionInput.vue';
import QuerySelectBranchEditor from './QuerySelectBranchEditor.vue';
import QueryTotalsEditor from './QueryTotalsEditor.vue';

const props = withDefaults(defineProps<{
  statement: QuerySelectStatement;
  tables: readonly QueryMetadataTableDto[];
  availableFields: QueryBuilderAvailableFields;
  allowInto?: boolean;
  showComments?: boolean;
}>(), {
  allowInto: true,
  showComments: true,
});

const emit = defineEmits<{
  (event: 'update:statement', value: QuerySelectStatement): void;
  (event: 'requestTableFields', table: string): void;
}>();

const ui = inject(QUERY_BUILDER_UI_KEY, null);
const statement = computed(() => props.statement);
const indexByText = ref(formatQueryExpressionListText(statement.value.indexBy ?? []));
const indexByError = ref('');
const indexByFocused = ref(false);
const indexByErrorId = nextQueryExpressionInputId();
const showIndexBy = computed(
  () =>
    props.allowInto &&
    ((statement.value.into !== undefined && statement.value.into.trim() !== '') ||
      (statement.value.indexBy !== undefined && statement.value.indexBy.length > 0) ||
      indexByError.value !== '')
);
const unionKeys = ref(
  createQueryBuilderRowKeys(statement.value.query.unions.length, 'union')
);
const orderKeys = ref(
  createQueryBuilderRowKeys(statement.value.query.orderBy.length, 'order')
);
let lastLocalQuery: QuerySelectQuery | null = null;

function emitStatement(next: QuerySelectStatement): void {
  lastLocalQuery = next.query;
  emit('update:statement', next);
}

function setIndexByError(message: string): void {
  indexByError.value = message;
  if (ui === null) {
    return;
  }
  if (message === '') {
    clearQueryBuilderExpressionError(ui, indexByErrorId);
  } else {
    setQueryBuilderExpressionError(ui, indexByErrorId, message);
  }
}

function setIndexByText(value: string): void {
  indexByText.value = value;
  const parsed = parseQueryExpressionListText(value);
  if (!parsed.ok) {
    setIndexByError(parsed.reason);
    return;
  }
  setIndexByError('');
  if (parsed.expressions.length === 0) {
    if (statement.value.indexBy === undefined) {
      return;
    }
    const rest = { ...statement.value };
    Reflect.deleteProperty(rest, 'indexBy');
    emitStatement(rest);
    return;
  }
  emitStatement({ ...statement.value, indexBy: parsed.expressions });
}

watch(
  () => props.statement.indexBy,
  (value) => {
    if (indexByFocused.value) {
      return;
    }
    indexByText.value = formatQueryExpressionListText(value ?? []);
    setIndexByError('');
  }
);

watch(
  () => props.statement.query,
  (query) => {
    // Сравнение через toRaw: props.statement.query — reactive-прокси, а
    // lastLocalQuery — исходный объект того же локального обновления.
    if (toRaw(query) === toRaw(lastLocalQuery)) {
      return;
    }
    unionKeys.value = resetQueryBuilderRowKeys(unionKeys.value, query.unions.length);
    orderKeys.value = resetQueryBuilderRowKeys(orderKeys.value, query.orderBy.length);
  },
  { flush: 'sync' }
);

function defaultBranch(): QuerySelectBranch {
  return {
    distinct: false,
    select: [{ expression: { kind: 'name', parts: ['Поле'] } }],
    from: null,
    groupBy: [],
  };
}

function updateQuery(update: (current: QuerySelectQuery) => QuerySelectQuery): void {
  emitStatement({ ...statement.value, query: update(statement.value.query) });
}

function setStatementComments(value: string): void {
  emitStatement(withComments(statement.value, value));
}

function setInto(value: string): void {
  if (value === '') {
    const rest = { ...statement.value };
    Reflect.deleteProperty(rest, 'into');
    emitStatement(rest);
    return;
  }
  emitStatement({ ...statement.value, into: value });
}

function setAutoOrder(value: boolean): void {
  updateQuery((current) => ({ ...current, autoOrder: value }));
}

function setHead(branch: QuerySelectBranch): void {
  updateQuery((current) => ({ ...current, head: branch }));
}

function updateUnion(
  index: number,
  update: (union: QueryUnionBranch) => QueryUnionBranch
): void {
  updateQuery((current) => ({
    ...current,
    unions: current.unions.map((union, position) =>
      position === index ? update(union) : union
    ),
  }));
}

function setUnionAll(index: number, value: boolean): void {
  updateUnion(index, (union) => ({ ...union, all: value }));
}

function setUnionBranch(index: number, branch: QuerySelectBranch): void {
  updateUnion(index, (union) => ({ ...union, branch }));
}

function setUnionComments(index: number, value: string): void {
  updateUnion(index, (union) => withComments(union, value));
}

function addUnion(): void {
  unionKeys.value = appendQueryBuilderRowKey(unionKeys.value);
  updateQuery((current) => ({
    ...current,
    unions: [...current.unions, { all: false, branch: defaultBranch() }],
  }));
}

function removeUnion(index: number): void {
  unionKeys.value = removeQueryBuilderRowKey(unionKeys.value, index);
  updateQuery((current) => ({
    ...current,
    unions: current.unions.filter((_, position) => position !== index),
  }));
}

function updateOrder(
  index: number,
  update: (item: QueryOrderItem) => QueryOrderItem
): void {
  updateQuery((current) => ({
    ...current,
    orderBy: current.orderBy.map((item, position) =>
      position === index ? update(item) : item
    ),
  }));
}

function setOrderExpression(index: number, expression: QueryExpression): void {
  updateOrder(index, (item) => ({ ...item, expression }));
}

function setOrderDirection(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  updateOrder(index, (item) => {
    if (value !== 'asc' && value !== 'desc') {
      const rest = { ...item };
      Reflect.deleteProperty(rest, 'direction');
      return rest;
    }
    return { ...item, direction: value };
  });
}

function setOrderComments(index: number, value: string): void {
  updateOrder(index, (item) => withComments(item, value));
}

function addOrder(): void {
  orderKeys.value = appendQueryBuilderRowKey(orderKeys.value);
  updateQuery((current) => ({
    ...current,
    orderBy: [
      ...current.orderBy,
      { expression: { kind: 'name', parts: ['Поле'] } },
    ],
  }));
}

function removeOrder(index: number): void {
  orderKeys.value = removeQueryBuilderRowKey(orderKeys.value, index);
  updateQuery((current) => ({
    ...current,
    orderBy: current.orderBy.filter((_, position) => position !== index),
  }));
}

function setTotals(totals: QueryTotals): void {
  updateQuery((current) => ({ ...current, totals }));
}

function addTotals(): void {
  updateQuery((current) => ({
    ...current,
    totals: {
      aggregates: [
        {
          expression: {
            kind: 'call',
            name: 'СУММА',
            distinct: false,
            star: false,
            arguments: [{ kind: 'name', parts: ['Поле'] }],
          },
        },
      ],
      groupBy: [{ kind: 'overall' }],
    },
  }));
}

function removeTotals(): void {
  updateQuery((current) => {
    const rest = { ...current };
    Reflect.deleteProperty(rest, 'totals');
    return rest;
  });
}

function requestTableFields(table: string): void {
  emit('requestTableFields', table);
}

onUnmounted(() => {
  if (ui !== null) {
    clearQueryBuilderExpressionError(ui, indexByErrorId);
  }
});
</script>
