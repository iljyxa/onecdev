<script setup lang="ts">
import type { FormPreviewNodeDto } from '@ui-shared/types/formEditor';

defineProps<{
  node: FormPreviewNodeDto;
}>();
</script>

<template>
  <div class="preview-node" :class="`preview-${node.kind}`">
    <div class="preview-node-head">
      <span class="preview-label">{{ node.label }}</span>
      <span v-if="node.dataPath" class="preview-binding">{{ node.dataPath }}</span>
      <span v-if="node.commandName" class="preview-binding">{{ node.commandName }}</span>
    </div>
    <div v-if="node.kind === 'field'" class="preview-input" />
    <div v-if="node.kind === 'table'" class="preview-table-placeholder">
      <span>Таблица</span>
    </div>
    <div v-if="node.children.length > 0" class="preview-children">
      <FormPreviewNode v-for="child in node.children" :key="child.name" :node="child" />
    </div>
  </div>
</template>
