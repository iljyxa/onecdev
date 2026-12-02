<script setup lang="ts">
import { onBeforeUnmount, ref, useId } from 'vue';
import type { PropertyControl } from '@ui-shared/types/property';

defineProps<{
  control: PropertyControl;
  inputId?: string;
}>();

const tooltipId = useId();
const trigger = ref<HTMLButtonElement>();
const tooltip = ref<HTMLElement>();

function show(): void {
  if (!trigger.value || !tooltip.value || tooltip.value.matches(':popover-open')) return;

  tooltip.value.showPopover();
  position();
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', position);
}

function position(): void {
  if (!trigger.value || !tooltip.value?.matches(':popover-open')) return;

  const anchor = trigger.value.getBoundingClientRect();
  const panel = tooltip.value;
  const { clientWidth, clientHeight } = document.documentElement;
  const { width, height } = panel.getBoundingClientRect();
  const margin = 4;
  const left = Math.max(margin, Math.min(anchor.left, clientWidth - width - margin));
  const top = anchor.bottom + height + margin <= clientHeight ? anchor.bottom : anchor.top - height;
  panel.style.left = `${left}px`;
  panel.style.top = `${Math.max(margin, top)}px`;
}

function hide(): void {
  tooltip.value?.hidePopover();
  removeListeners();
}

function removeListeners(): void {
  window.removeEventListener('scroll', onScroll, true);
  window.removeEventListener('resize', position);
}

function onScroll(event: Event): void {
  if (event.target === tooltip.value) return;
  const button = trigger.value;
  if (!button || document.activeElement !== button) {
    hide();
    return;
  }

  // Tab может прокрутить список к кнопке уже после открытия подсказки.
  const scroller = event.target;
  if (scroller instanceof HTMLElement && scroller.contains(button)) {
    const anchor = button.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
    if (anchor.bottom <= viewport.top || anchor.top >= viewport.bottom) {
      hide();
      return;
    }
  }
  position();
}

function onToggle(): void {
  if (!tooltip.value?.matches(':popover-open')) removeListeners();
}

function hideUnlessFocused(): void {
  if (document.activeElement !== trigger.value) hide();
}

function hideUnlessHovered(event: FocusEvent): void {
  if (!(event.currentTarget as HTMLElement).matches(':hover')) hide();
}

onBeforeUnmount(removeListeners);
</script>

<template>
  <div class="property-label">
    <slot>
      <label class="control-label" :for="inputId">{{ control.label }}</label>
    </slot>
    <span class="hint" @mouseenter="show" @mouseleave="hideUnlessFocused" @focusout="hideUnlessHovered">
      <button
        ref="trigger"
        class="hint-trigger"
        type="button"
        :aria-label="'Подсказка к свойству «' + control.label + '»'"
        :aria-describedby="tooltipId"
        @focus="show"
        @click="show"
      >
        <span class="codicon codicon-info" aria-hidden="true"></span>
      </button>
      <span :id="tooltipId" ref="tooltip" class="hint-popup" popover="auto" role="tooltip" @toggle="onToggle">
        <code>{{ control.id }}</code>
        <span v-if="control.hint" class="hint-text">{{ control.hint }}</span>
      </span>
    </span>
  </div>
</template>

<style scoped>
.property-label {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.control-label {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 13px;
  font-weight: 600;
  color: var(--vscode-foreground);
}

.hint {
  flex: none;
  display: inline-flex;
}

.hint-trigger {
  display: inline-flex;
  align-items: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--vscode-descriptionForeground);
  cursor: help;
}

.hint-trigger:hover,
.hint-trigger:focus-visible {
  color: var(--vscode-foreground);
}

.hint-trigger:focus-visible {
  outline: 1px solid var(--vscode-focusBorder);
}

.hint-popup {
  position: fixed;
  inset: auto;
  box-sizing: border-box;
  width: max-content;
  max-width: min(280px, calc(100vw - 8px));
  max-height: calc(100vh - 8px);
  margin: 0;
  padding: 6px 8px;
  overflow: auto;
  overflow-wrap: anywhere;
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-panel-border));
  border-radius: 3px;
  background: var(--vscode-editorHoverWidget-background, var(--vscode-sideBar-background));
  color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
  box-shadow: 0 2px 6px var(--vscode-widget-shadow);
  font-size: 12px;
  line-height: 1.4;
}

.hint-text {
  display: block;
  margin-top: 4px;
}
</style>
