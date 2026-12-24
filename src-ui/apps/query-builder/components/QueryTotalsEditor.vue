<template>
  <div class="totals-editor">
    <label class="comments-label">Комментарии ИТОГИ
      <textarea
        rows="2"
        :value="commentsText"
        placeholder="// комментарий"
        @change="setComments(($event.target as HTMLTextAreaElement).value)"
      />
    </label>

    <div class="section-title">Агрегаты</div>
    <div v-for="(item, index) in totals.aggregates" :key="`aggregate-${index}`" class="item-row">
      <select :value="item.aggregate" @change="setAggregate(index, $event)">
        <option v-for="aggregate in aggregateOptions" :key="aggregate" :value="aggregate">
          {{ aggregate }}
        </option>
      </select>
      <QueryExpressionInput
        :model-value="item.expression"
        :available-fields="availableFields"
        allow-star
        @update:modelValue="setAggregateExpression(index, $event)"
      />
      <button type="button" class="secondary" @click="removeAggregate(index)">Удалить</button>
      <label class="comments-label">Комментарии
        <textarea
          rows="1"
          :value="itemComments(item)"
          @change="setAggregateComments(index, ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
    </div>
    <button type="button" class="secondary" @click="addAggregate">Добавить агрегат</button>

    <div class="section-title">Группировки ПО</div>
    <div v-for="(group, index) in totals.groupBy" :key="`group-${index}`" class="item-row">
      <template v-if="group.kind === 'overall'">
        <span>ОБЩИЕ</span>
      </template>
      <template v-else>
        <QueryExpressionInput
          :model-value="group.expression"
          :available-fields="availableFields"
          @update:modelValue="setGroupExpression(index, $event)"
        />
        <select :value="group.hierarchy" @change="setGroupHierarchy(index, $event)">
          <option value="none">Без иерархии</option>
          <option value="hierarchy">ИЕРАРХИЯ</option>
          <option value="onlyHierarchy">ТОЛЬКО ИЕРАРХИЯ</option>
        </select>
      </template>
      <label class="comments-label">Комментарии
        <textarea
          rows="1"
          :value="groupComments(group)"
          @change="setGroupComments(index, ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
      <button type="button" class="secondary" @click="removeGroup(index)">Удалить</button>
    </div>
    <div class="row">
      <button type="button" class="secondary" @click="addFieldGroup">Добавить поле</button>
      <button type="button" class="secondary" @click="addOverallGroup">Добавить ОБЩИЕ</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { QueryBuilderFieldOption } from '../../../../src/domain/query/QueryBuilderUiState';
import {
  QUERY_AGGREGATE_FUNCTIONS,
  type QueryExpression,
  type QueryTotalItem,
  type QueryTotals,
  type QueryTotalsGroup,
} from '../../../../src/domain/query/QueryModel';
import { commentsToText, withComments } from '../comments';
import QueryExpressionInput from './QueryExpressionInput.vue';

const props = defineProps<{
  totals: QueryTotals;
  availableFields: readonly QueryBuilderFieldOption[];
}>();

const emit = defineEmits<{
  (event: 'update:totals', value: QueryTotals): void;
}>();

const totals = computed(() => props.totals);
const commentsText = computed(() => commentsToText(totals.value.comments));
const aggregateOptions = QUERY_AGGREGATE_FUNCTIONS;

function updateTotals(update: (current: QueryTotals) => QueryTotals): void {
  emit('update:totals', update(totals.value));
}

function itemComments(item: QueryTotalItem): string {
  return commentsToText(item.comments);
}

function groupComments(group: QueryTotalsGroup): string {
  return commentsToText(group.comments);
}

function setComments(value: string): void {
  updateTotals((current) => withComments(current, value));
}

function setAggregate(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  const aggregate = aggregateOptions.find((item) => item === value);
  if (aggregate === undefined) {
    return;
  }
  setAggregateUpdate(index, (item) => ({ ...item, aggregate }));
}

function setAggregateExpression(index: number, expression: QueryExpression): void {
  setAggregateUpdate(index, (item) => ({ ...item, expression }));
}

function setAggregateComments(index: number, text: string): void {
  setAggregateUpdate(index, (item) => withComments(item, text));
}

function setAggregateUpdate(
  index: number,
  update: (item: QueryTotalItem) => QueryTotalItem
): void {
  updateTotals((current) => ({
    ...current,
    aggregates: current.aggregates.map((item, position) =>
      position === index ? update(item) : item
    ),
  }));
}

function addAggregate(): void {
  updateTotals((current) => ({
    ...current,
    aggregates: [
      ...current.aggregates,
      { aggregate: 'СУММА', expression: { kind: 'name', parts: ['Поле'] } },
    ],
  }));
}

function removeAggregate(index: number): void {
  updateTotals((current) => ({
    ...current,
    aggregates: current.aggregates.filter((_, position) => position !== index),
  }));
}

function setGroupExpression(index: number, expression: QueryExpression): void {
  setGroupUpdate(index, (group) =>
    group.kind === 'field' ? { ...group, expression } : group
  );
}

function setGroupHierarchy(index: number, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  const hierarchy = value === 'hierarchy' || value === 'onlyHierarchy' ? value : 'none';
  setGroupUpdate(index, (group) => (group.kind === 'field' ? { ...group, hierarchy } : group));
}

function setGroupComments(index: number, text: string): void {
  setGroupUpdate(index, (group) => withComments(group, text));
}

function setGroupUpdate(
  index: number,
  update: (group: QueryTotalsGroup) => QueryTotalsGroup
): void {
  updateTotals((current) => ({
    ...current,
    groupBy: current.groupBy.map((group, position) =>
      position === index ? update(group) : group
    ),
  }));
}

function addFieldGroup(): void {
  updateTotals((current) => ({
    ...current,
    groupBy: [
      ...current.groupBy,
      {
        kind: 'field',
        expression: { kind: 'name', parts: ['Поле'] },
        hierarchy: 'none',
      },
    ],
  }));
}

function addOverallGroup(): void {
  updateTotals((current) => ({
    ...current,
    groupBy: [...current.groupBy, { kind: 'overall' }],
  }));
}

function removeGroup(index: number): void {
  updateTotals((current) => ({
    ...current,
    groupBy: current.groupBy.filter((_, position) => position !== index),
  }));
}
</script>
