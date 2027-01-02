<script setup lang="ts">
import type { FormEditorElementDto } from '@ui-shared/types/formEditor';

defineProps<{
  nodes: readonly FormEditorElementDto[];
  selectedName: string | null;
}>();

const emit = defineEmits<{
  (event: 'select', name: string): void;
}>();
</script>

<template>
  <ul class="element-tree">
    <li v-for="node in nodes" :key="node.name">
      <button
        type="button"
        class="element-node"
        :class="{ selected: node.name === selectedName }"
        @click="emit('select', node.name)"
      >
        <span class="element-kind">{{ node.kind }}</span>
        <span class="element-name">{{ node.name }}</span>
        <span v-if="node.title" class="element-title">— {{ node.title }}</span>
      </button>
      <FormElementTree
        v-if="node.children.length > 0"
        :nodes="node.children"
        :selected-name="selectedName"
        @select="emit('select', $event)"
      />
    </li>
  </ul>
</template>
