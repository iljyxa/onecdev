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

    <div class="section-title">Выражения итогов</div>
    <div
      v-for="(item, index) in totals.aggregates"
      :key="aggregateKeys.keys[index]"
      class="item-row"
    >
      <QueryExpressionInput
        :model-value="item.expression"
        :available-fields="availableFields"
        allow-star
        @update:modelValue="setAggregateExpression(index, $event)"
      />
      <label>Псевдоним
        <input
          :value="item.alias ?? ''"
          @change="setAggregateAlias(index, ($event.target as HTMLInputElement).value)"
        />
      </label>
      <button type="button" class="secondary" @click="removeAggregate(index)">Удалить</button>
      <label class="comments-label">Комментарии
        <textarea
          rows="1"
          :value="itemComments(item)"
          @change="setAggregateComments(index, ($event.target as HTMLTextAreaElement).value)"
        />
      </label>
    </div>
    <button type="button" class="secondary" @click="addAggregate">Добавить выражение</button>

    <div class="section-title">Группировки ПО</div>
    <div
      v-for="(group, index) in totals.groupBy"
      :key="groupKeys.keys[index]"
      class="item-row"
    >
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
        <template v-if="group.periods">
          <div class="periods-editor">
            <div class="section-title">ПЕРИОДАМИ</div>
            <QueryExpressionInput
              :model-value="group.periods.periodicity"
              :available-fields="availableFields"
              @update:modelValue="setGroupPeriodicity(index, $event)"
            />
            <label class="comments-label">Комментарии ПЕРИОДАМИ
              <textarea
                rows="1"
                :value="commentsToText(group.periods.comments)"
                @change="setGroupPeriodsComments(index, ($event.target as HTMLTextAreaElement).value)"
              />
            </label>
            <div class="row">
              <template v-if="group.periods.start">
                <QueryExpressionInput
                  :model-value="group.periods.start"
                  :available-fields="availableFields"
                  @update:modelValue="setGroupPeriodsStart(index, $event)"
                />
                <button
                  type="button"
                  class="secondary"
                  @click="clearGroupPeriodsStart(index)"
                >Убрать начало</button>
              </template>
              <button
                v-else
                type="button"
                class="secondary"
                @click="setGroupPeriodsStart(index, { kind: 'parameter', name: 'Начало' })"
              >Добавить начало</button>
              <template v-if="group.periods.end">
                <QueryExpressionInput
                  :model-value="group.periods.end"
                  :available-fields="availableFields"
                  @update:modelValue="setGroupPeriodsEnd(index, $event)"
                />
                <button
                  type="button"
                  class="secondary"
                  @click="clearGroupPeriodsEnd(index)"
                >Убрать конец</button>
              </template>
              <button
                v-else
                type="button"
                class="secondary"
                @click="setGroupPeriodsEnd(index, { kind: 'parameter', name: 'Конец' })"
              >Добавить конец</button>
            </div>
          </div>
          <button
            type="button"
            class="secondary"
            @click="removeGroupPeriods(index)"
          >Убрать ПЕРИОДАМИ</button>
        </template>
        <button
          v-else
          type="button"
          class="secondary"
          @click="addGroupPeriods(index)"
        >Добавить ПЕРИОДАМИ</button>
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
import { computed, ref, toRaw, watch } from 'vue';
import type { QueryBuilderFieldOption } from '../../../../src/domain/query/QueryBuilderUiState';
import {
  appendQueryBuilderRowKey,
  createQueryBuilderRowKeys,
  removeQueryBuilderRowKey,
  resetQueryBuilderRowKeys,
} from '../../../../src/domain/query/QueryBuilderRowKeys';
import type {
  QueryExpression,
  QueryTotalItem,
  QueryTotals,
  QueryTotalsGroup,
  QueryTotalsPeriods,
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
const aggregateKeys = ref(
  createQueryBuilderRowKeys(totals.value.aggregates.length, 'aggregate')
);
const groupKeys = ref(createQueryBuilderRowKeys(totals.value.groupBy.length, 'total-group'));
let lastLocalTotals: QueryTotals | null = null;

function updateTotals(update: (current: QueryTotals) => QueryTotals): void {
  const next = update(totals.value);
  lastLocalTotals = next;
  emit('update:totals', next);
}

watch(
  () => props.totals,
  (value) => {
    // props.totals — reactive-прокси, lastLocalTotals — сырой объект
    // собственного emit: сравниваем нормализованные ссылки.
    if (toRaw(value) === toRaw(lastLocalTotals)) {
      return;
    }
    aggregateKeys.value = resetQueryBuilderRowKeys(
      aggregateKeys.value,
      value.aggregates.length
    );
    groupKeys.value = resetQueryBuilderRowKeys(groupKeys.value, value.groupBy.length);
  },
  { flush: 'sync' }
);

function itemComments(item: QueryTotalItem): string {
  return commentsToText(item.comments);
}

function groupComments(group: QueryTotalsGroup): string {
  return commentsToText(group.comments);
}

function setComments(value: string): void {
  updateTotals((current) => withComments(current, value));
}

function setAggregateExpression(index: number, expression: QueryExpression): void {
  setAggregateUpdate(index, (item) => ({ ...item, expression }));
}

function setAggregateAlias(index: number, value: string): void {
  const alias = value.trim();
  setAggregateUpdate(index, (item) => {
    if (alias === '') {
      const rest = { ...item };
      Reflect.deleteProperty(rest, 'alias');
      return rest;
    }
    return { ...item, alias };
  });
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
  aggregateKeys.value = appendQueryBuilderRowKey(aggregateKeys.value);
  updateTotals((current) => ({
    ...current,
    aggregates: [
      ...current.aggregates,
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
  }));
}

function removeAggregate(index: number): void {
  aggregateKeys.value = removeQueryBuilderRowKey(aggregateKeys.value, index);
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

function setGroupPeriodsUpdate(
  index: number,
  update: (periods: QueryTotalsPeriods) => QueryTotalsPeriods
): void {
  setGroupUpdate(index, (group) => {
    if (group.kind !== 'field' || group.periods === undefined) {
      return group;
    }
    return { ...group, periods: update(group.periods) };
  });
}

function addGroupPeriods(index: number): void {
  setGroupUpdate(index, (group) =>
    group.kind === 'field' && group.periods === undefined
      ? { ...group, periods: { periodicity: { kind: 'name', parts: ['Месяц'] } } }
      : group
  );
}

function removeGroupPeriods(index: number): void {
  setGroupUpdate(index, (group) => {
    if (group.kind !== 'field' || group.periods === undefined) {
      return group;
    }
    const rest = { ...group };
    Reflect.deleteProperty(rest, 'periods');
    return rest;
  });
}

function setGroupPeriodicity(index: number, expression: QueryExpression): void {
  setGroupPeriodsUpdate(index, (periods) => ({ ...periods, periodicity: expression }));
}

function setGroupPeriodsComments(index: number, text: string): void {
  setGroupPeriodsUpdate(index, (periods) => withComments(periods, text));
}

function setGroupPeriodsStart(index: number, expression: QueryExpression): void {
  setGroupPeriodsUpdate(index, (periods) => ({ ...periods, start: expression }));
}

function clearGroupPeriodsStart(index: number): void {
  setGroupPeriodsUpdate(index, (periods) => {
    const rest = { ...periods };
    Reflect.deleteProperty(rest, 'start');
    return rest;
  });
}

function setGroupPeriodsEnd(index: number, expression: QueryExpression): void {
  setGroupPeriodsUpdate(index, (periods) => ({ ...periods, end: expression }));
}

function clearGroupPeriodsEnd(index: number): void {
  setGroupPeriodsUpdate(index, (periods) => {
    const rest = { ...periods };
    Reflect.deleteProperty(rest, 'end');
    return rest;
  });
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
  groupKeys.value = appendQueryBuilderRowKey(groupKeys.value);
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
  groupKeys.value = appendQueryBuilderRowKey(groupKeys.value);
  updateTotals((current) => ({
    ...current,
    groupBy: [...current.groupBy, { kind: 'overall' }],
  }));
}

function removeGroup(index: number): void {
  groupKeys.value = removeQueryBuilderRowKey(groupKeys.value, index);
  updateTotals((current) => ({
    ...current,
    groupBy: current.groupBy.filter((_, position) => position !== index),
  }));
}
</script>
