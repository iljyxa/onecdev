<template>
  <div v-if="state" class="query-builder">
    <header class="header">
      <h2>{{ state.mode === 'create' ? 'Новый запрос 1С' : 'Редактирование запроса 1С' }}</h2>
      <div class="options">
        <label class="check">
          <input
            type="checkbox"
            :checked="lastTerminated"
            :disabled="document.statements.length === 0"
            @change="setTrailingSemicolon(($event.target as HTMLInputElement).checked)"
          >
          Завершающая ;
        </label>
      </div>
    </header>

    <datalist id="query-tables">
      <option v-for="table in state.tables" :key="table.name" :value="table.name" />
    </datalist>

    <section>
      <h3>Инструкции пакета</h3>
      <div class="statement-tabs">
        <button
          v-for="(statement, index) in document.statements"
          :key="index"
          type="button"
          :class="['statement-tab', { active: index === activeStatementIndex }]"
          @click="selectStatement(index)"
        >{{ statementLabel(statement, index) }}</button>
      </div>
      <div class="row">
        <button type="button" class="secondary" @click="addSelectStatement">Добавить ВЫБРАТЬ</button>
        <button type="button" class="secondary" @click="addDropStatement">Добавить УНИЧТОЖИТЬ</button>
        <button
          type="button"
          class="secondary"
          :disabled="activeStatementIndex <= 0"
          @click="moveStatement(-1)"
        >Влево</button>
        <button
          type="button"
          class="secondary"
          :disabled="activeStatementIndex >= document.statements.length - 1"
          @click="moveStatement(1)"
        >Вправо</button>
        <button
          type="button"
          class="secondary"
          :disabled="document.statements.length === 0"
          @click="removeStatement"
        >Удалить</button>
      </div>
    </section>

    <section v-if="activeStatement">
      <h3>Активная инструкция</h3>
      <template v-if="activeStatement.kind === 'drop'">
        <div class="row">
          <label class="grow">Уничтожаемая таблица
            <input
              list="query-tables"
              :value="activeStatement.table"
              placeholder="Вт"
              @input="setDropTable(($event.target as HTMLInputElement).value)"
            />
          </label>
        </div>
        <label class="comments-label">Комментарии инструкции
          <textarea
            rows="2"
            :value="dropComments"
            placeholder="// комментарий"
            @change="setDropComments(($event.target as HTMLTextAreaElement).value)"
          />
        </label>
      </template>
      <QuerySelectStatementEditor
        v-else
        :key="`${activeStatementIndex}:${statementSession}`"
        :statement="activeStatement"
        :tables="state.tables"
        :available-fields="availableFields"
        @update:statement="updateActiveSelect"
        @request-table-fields="onRequestTableFields"
      />
    </section>

    <section>
      <h3>Предпросмотр пакета запросов</h3>
      <pre class="preview">{{ state.previewQuery }}</pre>
      <div v-if="state.validationErrors.length > 0" class="errors">
        <div v-for="error in state.validationErrors" :key="error" class="error">{{ error }}</div>
      </div>
      <div v-if="hasExpressionErrors" class="errors">
        <div class="error">Подтверждение недоступно: исправьте ошибки в выражениях.</div>
        <div v-for="(message, index) in expressionErrors" :key="index" class="error">{{ message }}</div>
      </div>
      <div v-if="statusMessage" class="status" :class="statusKind">{{ statusMessage }}</div>
    </section>

    <footer class="buttons">
      <vscode-button :disabled="hasExpressionErrors" @click="confirm">Вставить в документ</vscode-button>
      <vscode-button appearance="secondary" @click="cancel">Отмена</vscode-button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, provide, reactive, ref, toRefs, watch } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type {
  QueryBuilderStateDto,
  QueryBuilderUiIncomingMessage,
  QueryBuilderUiMessage,
} from '@ui-shared/types/queryBuilder';
import type {
  QuerySelectStatement,
  QueryStatement,
} from '../../../src/domain/query/QueryModel';
import {
  activeQueryStatement,
  addQueryBuilderDropStatement,
  addQueryBuilderSelectStatement,
  applyQueryBuilderHostPreview,
  applyQueryBuilderHostState,
  applyQueryBuilderHostStatus,
  availableQueryBuilderFields,
  confirmQueryBuilderDocument,
  createQueryBuilderUiState,
  hasQueryBuilderExpressionErrors,
  moveQueryBuilderStatement,
  queryBuilderExpressionErrors,
  removeQueryBuilderStatement,
  requestInitialQueryBuilderFields,
  requestQueryBuilderTableFields,
  selectQueryBuilderStatement,
  setQueryBuilderTrailingSemicolon,
  updateQueryBuilderStatement,
  type QueryBuilderUiSink,
} from '../../../src/domain/query/QueryBuilderUiState';
import { commentsToText, withComments } from './comments';
import { QUERY_BUILDER_UI_KEY } from './context';
import QuerySelectStatementEditor from './components/QuerySelectStatementEditor.vue';

const props = defineProps<{
  initialState: QueryBuilderStateDto | null;
  messageBus: MessageBus;
}>();

if (!props.initialState) {
  throw new Error('Начальное состояние конструктора запросов не передано');
}

const ui = reactive(createQueryBuilderUiState(props.initialState));
provide(QUERY_BUILDER_UI_KEY, ui);
const { state, document, activeStatementIndex, statusMessage, statusKind } = toRefs(ui);
const sessionId = ref(props.initialState.sessionId);
// Все исходящие сообщения подписываются id текущего сеанса панели: запоздавшее
// сообщение после переоткрытия панели хост отбросит, не применив к преемнику.
const sink: QueryBuilderUiSink = {
  send(message: QueryBuilderUiMessage): void {
    props.messageBus.send({
      ...message,
      sessionId: sessionId.value,
    } as QueryBuilderUiIncomingMessage);
  },
};
// Внешняя замена документа пересоздаёт редактор активной инструкции вместе с ключами строк.
const statementSession = ref(0);

const availableFields = computed(() => availableQueryBuilderFields(ui));
const expressionErrors = computed(() => queryBuilderExpressionErrors(ui));
const hasExpressionErrors = computed(() => hasQueryBuilderExpressionErrors(ui));
// Host должен знать об ошибках выражений до перезагрузки webview: после
// пересоздания контекста локальный черновик с ошибкой уже не восстановить.
watch(
  expressionErrors,
  (errors) => {
    sink.send({ type: 'expressionErrors', errors });
  },
  { flush: 'sync' }
);
const activeStatement = computed<QueryStatement | undefined>(() => activeQueryStatement(ui));
const lastTerminated = computed(() => {
  const statements = document.value.statements;
  return statements.length > 0 ? statements[statements.length - 1].terminated : false;
});
const dropComments = computed(() =>
  activeStatement.value?.kind === 'drop' ? commentsToText(activeStatement.value.comments) : ''
);

function statementLabel(statement: QueryStatement, index: number): string {
  if (statement.kind === 'drop') {
    return `${String(index + 1)}. УНИЧТОЖИТЬ ${statement.table.trim() === '' ? '…' : statement.table}`;
  }
  const base = statement.into !== undefined && statement.into.trim() !== ''
    ? `ВЫБРАТЬ … ПОМЕСТИТЬ ${statement.into}`
    : 'ВЫБРАТЬ …';
  return `${String(index + 1)}. ${base}`;
}

function selectStatement(index: number): void {
  selectQueryBuilderStatement(ui, index);
}

function addSelectStatement(): void {
  addQueryBuilderSelectStatement(ui, sink, `Вт${String(document.value.statements.length + 1)}`);
}

function addDropStatement(): void {
  addQueryBuilderDropStatement(ui, sink, '');
}

function removeStatement(): void {
  removeQueryBuilderStatement(ui, sink, ui.activeStatementIndex);
}

function moveStatement(offset: -1 | 1): void {
  moveQueryBuilderStatement(ui, sink, ui.activeStatementIndex, offset);
}

function updateActive(update: (statement: QueryStatement) => QueryStatement): void {
  updateQueryBuilderStatement(ui, sink, ui.activeStatementIndex, update);
}

function updateActiveSelect(next: QuerySelectStatement): void {
  updateActive(() => next);
}

function setTrailingSemicolon(value: boolean): void {
  setQueryBuilderTrailingSemicolon(ui, sink, value);
}

function setDropTable(value: string): void {
  updateActive((statement) =>
    statement.kind === 'drop' ? { ...statement, table: value } : statement
  );
}

function setDropComments(value: string): void {
  updateActive((statement) =>
    statement.kind === 'drop' ? withComments(statement, value) : statement
  );
}

function onRequestTableFields(table: string): void {
  requestQueryBuilderTableFields(sink, table);
}

function confirm(): void {
  confirmQueryBuilderDocument(ui, sink);
}

function cancel(): void {
  sink.send({ type: 'cancel' });
}

function handleState(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderState') {
    sessionId.value = message.state.sessionId;
    if (message.replaceDocument) {
      statementSession.value += 1;
    }
    applyQueryBuilderHostState(ui, message);
  }
}

function handlePreview(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderPreview') {
    applyQueryBuilderHostPreview(ui, message);
  }
}

function handleStatus(message: HostToUiMessage): void {
  if (message.type === 'queryBuilderStatus') {
    applyQueryBuilderHostStatus(ui, message);
  }
}

onMounted(() => {
  props.messageBus.on('queryBuilderState', handleState);
  props.messageBus.on('queryBuilderPreview', handlePreview);
  props.messageBus.on('queryBuilderStatus', handleStatus);
  // ready идёт через sink: без sessionId хост отклонит сообщение и не
  // восстановит последнюю принятую версию документа после перезагрузки webview.
  sink.send({ type: 'ready' });
  requestInitialQueryBuilderFields(ui, sink);
});

onUnmounted(() => {
  props.messageBus.off('queryBuilderState', handleState);
  props.messageBus.off('queryBuilderPreview', handlePreview);
  props.messageBus.off('queryBuilderStatus', handleStatus);
});
</script>
