<template>
  <div class="expression-input">
    <textarea
      ref="inputRef"
      class="expression-text"
      rows="2"
      :value="text"
      :placeholder="placeholder"
      :disabled="disabled"
      @focus="onFocus"
      @input="onInput"
      @blur="onBlur"
      @click="updateCaret"
      @keyup="updateCaret"
    />
    <div v-if="focused && suggestions.length > 0" class="expression-suggestions" role="listbox">
      <button
        v-for="field in suggestions"
        :key="field.value"
        type="button"
        class="expression-suggestion"
        role="option"
        @mousedown.prevent
        @click="applySuggestion(field)"
      >{{ field.label }}</button>
    </div>
    <div v-if="localError" class="field-error">{{ localError }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { QueryExpression } from '../../../../src/domain/query/QueryModel';
import type { QueryBuilderFieldOption } from '../../../../src/domain/query/QueryBuilderUiState';
import { formatQueryExpression } from '../../../../src/domain/query/QueryExpressionFormatter';
import { parseQueryExpressionEditorText } from '../../../../src/domain/query/QueryExpressionEditor';
import {
  applyQueryExpressionSuggestion,
  findQueryExpressionAutocomplete,
} from '../../../../src/domain/query/QueryExpressionSuggestions';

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

const inputRef = ref<HTMLTextAreaElement | null>(null);
const text = ref(formatQueryExpression(props.modelValue));
const localError = ref('');
const focused = ref(false);
const caretPosition = ref(text.value.length);

const autocomplete = computed(() =>
  findQueryExpressionAutocomplete(text.value, caretPosition.value, props.availableFields)
);
const suggestions = computed(() =>
  focused.value ? autocomplete.value.suggestions : []
);

watch(
  () => props.modelValue,
  (value) => {
    if (!focused.value) {
      text.value = formatQueryExpression(value);
      caretPosition.value = text.value.length;
      localError.value = '';
    }
  }
);

function commit(): void {
  const parsed = parseQueryExpressionEditorText(text.value, {
    allowStar: props.allowStar,
    previous: props.modelValue,
  });
  if (!parsed.ok) {
    localError.value = parsed.reason;
    return;
  }
  localError.value = '';
  emit('update:modelValue', parsed.expression);
}

function updateCaret(event: Event): void {
  caretPosition.value = (event.target as HTMLTextAreaElement).selectionStart;
}

function onFocus(event: FocusEvent): void {
  focused.value = true;
  updateCaret(event);
}

function onInput(event: Event): void {
  const element = event.target as HTMLTextAreaElement;
  text.value = element.value;
  caretPosition.value = element.selectionStart;
  commit();
}

function onBlur(): void {
  focused.value = false;
  commit();
}

function applySuggestion(field: QueryBuilderFieldOption): void {
  const applied = applyQueryExpressionSuggestion(
    text.value,
    autocomplete.value.fragment,
    field.value
  );
  text.value = applied.text;
  caretPosition.value = applied.caret;
  commit();
  void nextTick(() => {
    const element = inputRef.value;
    if (element !== null) {
      element.focus();
      element.setSelectionRange(applied.caret, applied.caret);
    }
  });
}
</script>
