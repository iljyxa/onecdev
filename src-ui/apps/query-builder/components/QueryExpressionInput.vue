<template>
  <div
    ref="containerRef"
    class="expression-input"
    @keydown="onKeydown"
    @focusout="onFocusOut"
  >
    <textarea
      ref="inputRef"
      class="expression-text"
      rows="2"
      :value="text"
      :placeholder="placeholder"
      :disabled="disabled"
      @focus="onFocus"
      @input="onInput"
      @click="onCaretInteraction"
      @keyup="updateCaret"
    />
    <div v-if="focused && suggestions.length > 0" class="expression-suggestions" role="listbox">
      <button
        v-for="(field, index) in suggestions"
        :key="field.value"
        type="button"
        :class="['expression-suggestion', { active: index === activeIndex }]"
        role="option"
        :aria-selected="index === activeIndex"
        @mousedown.prevent
        @mouseenter="activeIndex = index"
        @click="applySuggestion(field)"
      >{{ field.label }}</button>
    </div>
    <div v-if="localError" class="field-error">{{ localError }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onUnmounted, ref, watch } from 'vue';
import type { QueryExpression } from '../../../../src/domain/query/QueryModel';
import {
  clearQueryBuilderExpressionError,
  setQueryBuilderExpressionError,
  type QueryBuilderFieldOption,
} from '../../../../src/domain/query/QueryBuilderUiState';
import { formatQueryExpression } from '../../../../src/domain/query/QueryExpressionFormatter';
import { parseQueryExpressionEditorText } from '../../../../src/domain/query/QueryExpressionEditor';
import {
  applyQueryExpressionSuggestion,
  findQueryExpressionAutocomplete,
} from '../../../../src/domain/query/QueryExpressionSuggestions';
import {
  nextQueryExpressionInputId,
  QUERY_BUILDER_UI_KEY,
} from '../context';

const props = withDefaults(defineProps<{
  modelValue: QueryExpression;
  availableFields?: readonly QueryBuilderFieldOption[];
  placeholder?: string;
  disabled?: boolean;
  allowStar?: boolean;
}>(), {
  availableFields: () => [],
  placeholder: '',
  disabled: false,
  allowStar: false,
});

const emit = defineEmits<{
  (event: 'update:modelValue', value: QueryExpression): void;
}>();

const ui = inject(QUERY_BUILDER_UI_KEY, null);
const instanceId = nextQueryExpressionInputId();
const containerRef = ref<HTMLDivElement | null>(null);
const inputRef = ref<HTMLTextAreaElement | null>(null);
const text = ref(formatQueryExpression(props.modelValue));
const localError = ref('');
const focused = ref(false);
const dismissed = ref(false);
const activeIndex = ref(0);
const caretPosition = ref(text.value.length);

function setError(message: string): void {
  localError.value = message;
  if (ui !== null) {
    setQueryBuilderExpressionError(ui, instanceId, message);
  }
}

const autocomplete = computed(() =>
  findQueryExpressionAutocomplete(text.value, caretPosition.value, props.availableFields)
);
const suggestions = computed(() =>
  focused.value && !dismissed.value ? autocomplete.value.suggestions : []
);

watch(
  () => props.modelValue,
  (value) => {
    if (!focused.value) {
      text.value = formatQueryExpression(value);
      caretPosition.value = text.value.length;
      setError('');
    }
  }
);

watch(
  () => autocomplete.value.fragment,
  () => {
    activeIndex.value = 0;
  }
);

watch(
  () => suggestions.value.length,
  (length) => {
    if (length === 0) {
      activeIndex.value = 0;
    } else if (activeIndex.value >= length) {
      activeIndex.value = length - 1;
    }
  }
);

function commit(): void {
  const parsed = parseQueryExpressionEditorText(text.value, {
    allowStar: props.allowStar,
  });
  if (!parsed.ok) {
    setError(parsed.reason);
    return;
  }
  setError('');
  emit('update:modelValue', parsed.expression);
}

function updateCaret(event: Event): void {
  caretPosition.value = (event.target as HTMLTextAreaElement).selectionStart;
}

function onCaretInteraction(event: Event): void {
  dismissed.value = false;
  updateCaret(event);
}

function onFocus(event: FocusEvent): void {
  focused.value = true;
  dismissed.value = false;
  activeIndex.value = 0;
  updateCaret(event);
}

function onInput(event: Event): void {
  const element = event.target as HTMLTextAreaElement;
  text.value = element.value;
  caretPosition.value = element.selectionStart;
  dismissed.value = false;
  activeIndex.value = 0;
  commit();
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  // Фокус внутри компонента (например, на кнопке подсказки) не закрывает список.
  if (next !== null && containerRef.value?.contains(next as Node) === true) {
    return;
  }
  focused.value = false;
  dismissed.value = false;
  commit();
}

function onKeydown(event: KeyboardEvent): void {
  // Во время IME-композиции Enter и стрелки принадлежат вводу, а не списку подсказок.
  if (event.isComposing) {
    return;
  }
  const list = suggestions.value;
  if (list.length === 0) {
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    dismissed.value = true;
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % list.length;
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + list.length) % list.length;
    return;
  }
  if (
    (event.key === 'Enter' || event.key === 'Tab') &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    const field = list[activeIndex.value] ?? list[0];
    if (field !== undefined) {
      event.preventDefault();
      applySuggestion(field);
    }
  }
}

function applySuggestion(field: QueryBuilderFieldOption): void {
  const applied = applyQueryExpressionSuggestion(
    text.value,
    autocomplete.value.fragment,
    field.value
  );
  text.value = applied.text;
  caretPosition.value = applied.caret;
  // Точное совпадение после подстановки снова попадает в подсказки: закрываем
  // список, чтобы следующий Tab перешёл к следующему полю, а не выбрал то же.
  dismissed.value = true;
  commit();
  void nextTick(() => {
    const element = inputRef.value;
    if (element !== null) {
      element.focus();
      element.setSelectionRange(applied.caret, applied.caret);
    }
  });
}

onUnmounted(() => {
  if (ui !== null) {
    clearQueryBuilderExpressionError(ui, instanceId);
  }
});
</script>
