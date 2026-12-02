<script setup lang="ts">
import { ref, watch } from 'vue';
import PropertyLabel from './PropertyLabel.vue';
import type { PropertyControl } from '@ui-shared/types/property';

const props = defineProps<{
  control: PropertyControl;
  readonly: boolean;
}>();

const emit = defineEmits<{
  change: [value: string];
  invalidName: [];
  commit: [];
}>();

const localValue = ref(String(props.control.value ?? ''));
const lastSubmittedValue = ref(localValue.value);

watch(() => props.control.value, (newVal) => {
  const savedValue = String(newVal ?? '');
  // После Enter пользователь может продолжить ввод до подтверждения записи.
  // Новый черновик остаётся в поле, а следующее сохранение сравнивается с XML.
  if (localValue.value === lastSubmittedValue.value) {
    localValue.value = savedValue;
  }
  lastSubmittedValue.value = savedValue;
});

const namePattern = /^[\p{L}][\p{L}\p{Nd}_]*$/u;

function isMultiline(): boolean {
  return props.control.id === 'Explanation' ||
    props.control.id === 'ExtendedExplanation' ||
    localValue.value.includes('\n');
}

function submit(): void {
  if (props.readonly || props.control.readonly) {
    return;
  }
  if (props.control.id === 'Name' && !namePattern.test(localValue.value)) {
    localValue.value = lastSubmittedValue.value;
    emit('invalidName');
    return;
  }
  if (localValue.value === lastSubmittedValue.value) {
    return;
  }
  lastSubmittedValue.value = localValue.value;
  emit('change', localValue.value);
}

function onKeydown(event: KeyboardEvent): void {
  if (isMultiline() || event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
    return;
  }
  event.preventDefault();
  submit();
  emit('commit');
}
</script>

<template>
  <div class="control-row">
    <PropertyLabel :control="control" :input-id="'prop-' + control.id" />
    <textarea
      v-if="isMultiline()"
      :id="'prop-' + control.id"
      class="prop-textarea"
      :value="localValue"
      :disabled="readonly || control.readonly"
      @input="(e: Event) => { localValue = (e.target as HTMLTextAreaElement).value; }"
      @blur="submit"
    ></textarea>
    <input
      v-else
      :id="'prop-' + control.id"
      class="prop-field"
      type="text"
      :value="localValue"
      :disabled="readonly || control.readonly"
      @input="(e: Event) => { localValue = (e.target as HTMLInputElement).value; }"
      @blur="submit"
      @keydown="onKeydown"
    />
  </div>
</template>

<style scoped>
.control-row {
  display: grid;
  gap: 6px;
  min-width: 0;
}
</style>
