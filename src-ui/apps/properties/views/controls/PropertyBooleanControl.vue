<script setup lang="ts">
import PropertyLabel from './PropertyLabel.vue';
import type { PropertyControl } from '@ui-shared/types/property';

const props = defineProps<{
  control: PropertyControl;
  readonly: boolean;
}>();

const emit = defineEmits<{
  change: [value: boolean];
}>();

function toggle(): void {
  if (props.readonly || props.control.readonly) return;
  emit('change', !props.control.value);
}
</script>

<template>
  <PropertyLabel :control="control">
    <vscode-checkbox
      :id="'prop-' + control.id"
      :checked="!!control.value"
      :disabled="readonly || control.readonly"
      @change="toggle"
    >
      {{ control.label }}
    </vscode-checkbox>
  </PropertyLabel>
</template>
