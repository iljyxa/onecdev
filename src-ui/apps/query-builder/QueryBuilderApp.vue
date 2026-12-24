<template>
  <div v-if="state" class="query-builder">
    <header class="header">
      <h2>{{ state.mode === 'create' ? 'Новый запрос 1С' : 'Редактирование запроса 1С' }}</h2>
      <div class="options">
        <label class="check"><input type="checkbox" :checked="model.distinct" @change="setDistinct(($event.target as HTMLInputElement).checked)"> РАЗЛИЧНЫЕ</label>
        <label class="check"><input type="checkbox" :checked="model.autoOrder" @change="setAutoOrder(($event.target as HTMLInputElement).checked)"> АВТОУПОРЯДОЧИВАНИЕ</label>
        <label class="check"><input type="checkbox" :checked="model.trailingSemicolon" @change="setTrailingSemicolon(($event.target as HTMLInputElement).checked)"> Завершающая ;</label>
      </div>
    </header>

    <datalist id="query-tables">
      <option v-for="table in state.tables" :key="table.name" :value="table.name" />
    </datalist>
    <datalist id="query-fields">
      <option v-for="field in availableFields" :key="field.value" :value="field.value">{{ field.label }}</option>
    </datalist>

    <section>
      <h3>Источник (ИЗ)</h3>
      <div class="row">
        <label class="grow">Таблица
          <input list="query-tables" :value="model.from?.table ?? ''" placeholder="Справочник.Номенклатура" @change="setFromTable(($event.target as HTMLInputElement).value)" />
        </label>
        <label>Псевдоним
          <input :value="model.from?.alias ?? ''" @input="setFromAlias(($event.target as HTMLInputElement).value)" />
        </label>
      </div>
    </section>

    <section>
      <h3>Соединения</h3>
      <div v-for="(join, index) in model.joins" :key="index" class="join">
        <div class="row">
          <label>Тип
            <select :value="join.kind" @change="setJoinKind(index, ($event.target as HTMLSelectElement).value as QueryJoinKind)">
              <option value="inner">ВНУТРЕННЕЕ</option>
              <option value="left">ЛЕВОЕ</option>
              <option value="right">ПРАВОЕ</option>
              <option value="full">ПОЛНОЕ</option>
            </select>
          </label>
          <label class="grow">Таблица
            <input list="query-tables" :value="join.source.table" @change="setJoinTable(index, ($event.target as HTMLInputElement).value)" />
          </label>
          <label>Псевдоним
            <input :value="join.source.alias ?? ''" @input="setJoinAlias(index, ($event.target as HTMLInputElement).value)" />
          </label>
          <button type="button" class="secondary" title="Удалить соединение" @click="removeJoin(index)">×</button>
        </div>
        <label class="grow">Условие (ПО)
          <input list="query-fields" :value="join.condition" placeholder="Т.Ссылка = В.Ссылка" @input="setJoinCondition(index, ($event.target as HTMLInputElement).value)" />
        </label>
      </div>
      <button type="button" class="secondary" @click="addJoin">Добавить соединение</button>
    </section>

    <section>
      <h3>Поля и агрегаты</h3>
      <div class="row">
        <label class="grow">Добавить поле из метаданных
          <select v-model="selectedField" @change="addFieldFromPicker">
            <option value="">— выберите —</option>
            <option v-for="field in availableFields" :key="field.value" :value="field.value">{{ field.label }}</option>
          </select>
        </label>
        <button type="button" class="secondary" @click="addSelectItem">Своё выражение</button>
      </div>
      <div v-for="(item, index) in model.select" :key="index" class="row select-item">
        <label class="grow">Поле / выражение
          <input list="query-fields" :value="item.expression" @input="setSelectExpression(index, ($event.target as HTMLInputElement).value)" />
        </label>
        <label>Агрегат
          <select :value="item.aggregate ?? ''" @change="setSelectAggregate(index, ($event.target as HTMLSelectElement).value)">
            <option value="">—</option>
            <option v-for="fn in aggregateFunctions" :key="fn" :value="fn">{{ fn }}</option>
          </select>
        </label>
        <label>Псевдоним
          <input :value="item.alias ?? ''" @input="setSelectAlias(index, ($event.target as HTMLInputElement).value)" />
        </label>
        <button type="button" class="secondary" title="Удалить поле" @click="removeSelectItem(index)">×</button>
      </div>
    </section>

    <section>
      <h3>Условие (ГДЕ)</h3>
      <textarea :value="model.where" rows="2" placeholder="Т.Наименование = &Наименование" @input="setWhere(($event.target as HTMLTextAreaElement).value)" />
    </section>

    <section>
      <h3>Группировка</h3>
      <div v-for="(expression, index) in model.groupBy" :key="index" class="row">
        <input class="grow" list="query-fields" :value="expression" @input="setGroupBy(index, ($event.target as HTMLInputElement).value)" />
        <button type="button" class="secondary" @click="removeGroupBy(index)">×</button>
      </div>
      <button type="button" class="secondary" @click="addGroupBy">Добавить поле группировки</button>
      <label>ИМЕЮЩИЕ
        <input list="query-fields" :value="model.having" placeholder="СУММА(Т.Количество) > 0" @input="setHaving(($event.target as HTMLInputElement).value)" />
      </label>
    </section>

    <section>
      <h3>Сортировка</h3>
      <div v-for="(item, index) in model.orderBy" :key="index" class="row">
        <input class="grow" list="query-fields" :value="item.expression" @input="setOrderExpression(index, ($event.target as HTMLInputElement).value)" />
        <select :value="item.direction ?? ''" @change="setOrderDirection(index, ($event.target as HTMLSelectElement).value)">
          <option value="">По умолчанию</option>
          <option value="asc">ВОЗР</option>
          <option value="desc">УБЫВ</option>
        </select>
        <button type="button" class="secondary" @click="removeOrder(index)">×</button>
      </div>
      <button type="button" class="secondary" @click="addOrder">Добавить сортировку</button>
    </section>

    <section>
      <h3>Предпросмотр запроса</h3>
      <pre class="preview">{{ state.previewQuery }}</pre>
      <div v-if="state.validationErrors.length > 0" class="errors">
        <div v-for="error in state.validationErrors" :key="error" class="error">{{ error }}</div>
      </div>
      <div v-if="statusMessage" class="status" :class="statusKind">{{ statusMessage }}</div>
    </section>

    <footer class="buttons">
      <vscode-button @click="confirm">Вставить в документ</vscode-button>
      <vscode-button appearance="secondary" @click="cancel">Отмена</vscode-button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostStatusKind, HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type {
  QueryAggregateFunction,
  QueryBuilderStateDto,
  QueryJoinDto,
  QueryJoinKind,
  QueryModelDto,
  QueryOrderItemDto,
  QuerySelectItemDto,
  QuerySortDirection,
  QuerySourceDto,
} from '@ui-shared/types/queryBuilder';

const AGGREGATE_FUNCTIONS: readonly QueryAggregateFunction[] = ['СУММА', 'КОЛИЧЕСТВО', 'МИН', 'МАКС', 'СРЕДНЕЕ'];

const props = defineProps<{
  initialState: QueryBuilderStateDto | null;
  messageBus: MessageBus;
}>();

if (!props.initialState) {
  throw new Error('Начальное состояние конструктора запросов не передано');
}

const state = ref<QueryBuilderStateDto>(props.initialState);
const model = ref<QueryModelDto>(cloneModel(props.initialState.model));
const selectedField = ref('');
const statusMessage = ref('');
const statusKind = ref<HostStatusKind>('idle');
const aggregateFunctions = AGGREGATE_FUNCTIONS;

interface FieldOption {
  readonly value: string;
  readonly label: string;
}

const availableFields = computed<readonly FieldOption[]>(() => {
  const options: FieldOption[] = [];
  const sources: QuerySourceDto[] = [];
  if (model.value.from !== null) {
    sources.push(model.value.from);
  }
  for (const join of model.value.joins) {
    sources.push(join.source);
  }
  for (const source of sources) {
    if (source.table.trim() === '') {
      continue;
    }
    const alias = source.alias && source.alias.trim() !== '' ? source.alias : source.table;
    const fields = state.value.fields[source.table] ?? [];
    for (const field of fields) {
      options.push({
        value: `${alias}.${field.name}`,
        label: field.synonym ? `${alias}.${field.name} — ${field.synonym}` : `${alias}.${field.name}`,
      });
    }
  }
  return options;
});

function cloneModel(source: QueryModelDto): QueryModelDto {
  return JSON.parse(JSON.stringify(source)) as QueryModelDto;
}

function applyModel(next: QueryModelDto): void {
  model.value = next;
  props.messageBus.send({ type: 'update', model: cloneModel(next) });
}

function requestFields(table: string): void {
  const name = table.trim();
  if (name === '') {
    return;
  }
  props.messageBus.send({ type: 'requestTableFields', table: name });
}

function setDistinct(value: boolean): void {
  applyModel({ ...model.value, distinct: value });
}

function setAutoOrder(value: boolean): void {
  applyModel({ ...model.value, autoOrder: value });
}

function setTrailingSemicolon(value: boolean): void {
  applyModel({ ...model.value, trailingSemicolon: value });
}

function setFromTable(value: string): void {
  const alias = model.value.from?.alias;
  const from: QuerySourceDto = alias && alias !== '' ? { table: value, alias } : { table: value };
  applyModel({ ...model.value, from });
  requestFields(value);
}

function setFromAlias(value: string): void {
  const table = model.value.from?.table ?? '';
  const from: QuerySourceDto = value === '' ? { table } : { table, alias: value };
  applyModel({ ...model.value, from });
}

function addJoin(): void {
  applyModel({
    ...model.value,
    joins: [...model.value.joins, { kind: 'left', source: { table: '' }, condition: '' }],
  });
}

function updateJoin(index: number, update: (join: QueryJoinDto) => QueryJoinDto): void {
  applyModel({ ...model.value, joins: model.value.joins.map((join, position) => (position === index ? update(join) : join)) });
}

function setJoinKind(index: number, kind: QueryJoinKind): void {
  updateJoin(index, (join) => ({ ...join, kind }));
}

function setJoinTable(index: number, table: string): void {
  updateJoin(index, (join) => ({ ...join, source: withAlias({ table }, join.source.alias) }));
  requestFields(table);
}

function setJoinAlias(index: number, alias: string): void {
  updateJoin(index, (join) => ({ ...join, source: withAlias({ table: join.source.table }, alias) }));
}

function setJoinCondition(index: number, condition: string): void {
  updateJoin(index, (join) => ({ ...join, condition }));
}

function removeJoin(index: number): void {
  applyModel({ ...model.value, joins: model.value.joins.filter((_, position) => position !== index) });
}

function withAlias(source: QuerySourceDto, alias: string | undefined): QuerySourceDto {
  return alias && alias !== '' ? { table: source.table, alias } : { table: source.table };
}

function addFieldFromPicker(): void {
  const value = selectedField.value;
  if (value === '') {
    return;
  }
  addSelectItemWithExpression(value);
  selectedField.value = '';
}

function addSelectItem(): void {
  addSelectItemWithExpression('');
}

function addSelectItemWithExpression(expression: string): void {
  applyModel({ ...model.value, select: [...model.value.select, { expression }] });
}

function updateSelect(index: number, update: (item: QuerySelectItemDto) => QuerySelectItemDto): void {
  applyModel({
    ...model.value,
    select: model.value.select.map((item, position) => (position === index ? update(item) : item)),
  });
}

function setSelectExpression(index: number, expression: string): void {
  updateSelect(index, (item) => ({ ...item, expression }));
}

function setSelectAlias(index: number, alias: string): void {
  updateSelect(index, (item) => {
    if (alias === '') {
      const { alias: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, alias };
  });
}

function setSelectAggregate(index: number, aggregate: string): void {
  updateSelect(index, (item) => {
    if (aggregate === '') {
      const { aggregate: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, aggregate: aggregate as QueryAggregateFunction };
  });
}

function removeSelectItem(index: number): void {
  applyModel({ ...model.value, select: model.value.select.filter((_, position) => position !== index) });
}

function setWhere(value: string): void {
  applyModel({ ...model.value, where: value });
}

function setHaving(value: string): void {
  applyModel({ ...model.value, having: value });
}

function addGroupBy(): void {
  applyModel({ ...model.value, groupBy: [...model.value.groupBy, ''] });
}

function setGroupBy(index: number, value: string): void {
  applyModel({ ...model.value, groupBy: model.value.groupBy.map((item, position) => (position === index ? value : item)) });
}

function removeGroupBy(index: number): void {
  applyModel({ ...model.value, groupBy: model.value.groupBy.filter((_, position) => position !== index) });
}

function addOrder(): void {
  applyModel({ ...model.value, orderBy: [...model.value.orderBy, { expression: '' }] });
}

function updateOrder(index: number, update: (item: QueryOrderItemDto) => QueryOrderItemDto): void {
  applyModel({
    ...model.value,
    orderBy: model.value.orderBy.map((item, position) => (position === index ? update(item) : item)),
  });
}

function setOrderExpression(index: number, expression: string): void {
  updateOrder(index, (item) => ({ ...item, expression }));
}

function setOrderDirection(index: number, direction: string): void {
  updateOrder(index, (item) => {
    if (direction === '') {
      const { direction: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, direction: direction as QuerySortDirection };
  });
}

function removeOrder(index: number): void {
  applyModel({ ...model.value, orderBy: model.value.orderBy.filter((_, position) => position !== index) });
}

function confirm(): void {
  props.messageBus.send({ type: 'confirm', model: cloneModel(model.value) });
}

function cancel(): void {
  props.messageBus.send({ type: 'cancel' });
}

function handleState(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderState') {
    state.value = message.state;
    if (message.replaceModel) {
      model.value = cloneModel(message.state.model);
    }
  }
}

function handlePreview(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderPreview') {
    state.value = {
      ...state.value,
      previewQuery: message.previewQuery,
      validationErrors: message.validationErrors,
    };
  }
}

function handleStatus(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderStatus') {
    statusKind.value = message.kind;
    statusMessage.value = message.message;
  }
}

function requestInitialFields(): void {
  const tables = new Set<string>();
  if (model.value.from !== null) {
    tables.add(model.value.from.table);
  }
  for (const join of model.value.joins) {
    tables.add(join.source.table);
  }
  for (const table of tables) {
    if (!(table in state.value.fields)) {
      requestFields(table);
    }
  }
}

onMounted(() => {
  props.messageBus.on('queryBuilderState', handleState);
  props.messageBus.on('queryBuilderPreview', handlePreview);
  props.messageBus.on('queryBuilderStatus', handleStatus);
  requestInitialFields();
});

onUnmounted(() => {
  props.messageBus.off('queryBuilderState', handleState);
  props.messageBus.off('queryBuilderPreview', handlePreview);
  props.messageBus.off('queryBuilderStatus', handleStatus);
});
</script>
