<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { HostToUiMessage } from '@ui-shared/protocol/hostMessages';
import type {
  FormatStringBooleanFieldsDto,
  FormatStringDateFieldsDto,
  FormatStringFormDto,
  FormatStringLocaleId,
  FormatStringNumberFieldsDto,
  FormatStringStateDto,
  FormatStringValueKind,
} from '@ui-shared/types/formatString';

const props = defineProps<{
  initialState: FormatStringStateDto | null;
  messageBus: MessageBus;
}>();

const DEFAULT_TRIAL_VALUES: Record<FormatStringValueKind, string> = {
  number: '1234.5678',
  date: '2026-12-24 15:04:05',
  boolean: 'Истина',
};

function defaultForm(): FormatStringFormDto {
  return {
    kind: 'number',
    trialValue: DEFAULT_TRIAL_VALUES.number,
    locale: 'ru',
    number: {
      integerDigits: null,
      fractionDigits: null,
      decimalSeparator: null,
      groupSeparator: null,
      groupSize: null,
      zeroText: null,
      leadingZeros: null,
      scale: null,
      negativeFormat: null,
    },
    date: { format: null, localFormat: null },
    boolean: { trueText: null, falseText: null },
  };
}

const form = ref<FormatStringFormDto>(props.initialState?.form ?? defaultForm());
const title = ref(props.initialState?.title ?? 'Конструктор форматной строки');
const targetLabel = ref(props.initialState?.targetLabel ?? '');
const resultString = ref(props.initialState?.resultString ?? '');
const preview = ref(props.initialState?.preview ?? '');
const previewError = ref(props.initialState?.previewError ?? '');
const unsupported = ref<readonly string[]>(props.initialState?.unsupported ?? []);
const warnings = ref<readonly string[]>(props.initialState?.warnings ?? []);
const busy = ref(false);

function sendPreview(): void {
  props.messageBus.send({ type: 'preview', form: form.value });
}

function updateCommon(patch: Partial<Pick<FormatStringFormDto, 'kind' | 'trialValue' | 'locale'>>): void {
  form.value = { ...form.value, ...patch };
  sendPreview();
}

function updateKind(kind: FormatStringValueKind): void {
  form.value = { ...form.value, kind, trialValue: DEFAULT_TRIAL_VALUES[kind] };
  sendPreview();
}

function updateNumber<K extends keyof FormatStringNumberFieldsDto>(
  key: K,
  value: FormatStringNumberFieldsDto[K]
): void {
  form.value = { ...form.value, number: { ...form.value.number, [key]: value } };
  sendPreview();
}

function updateDate<K extends keyof FormatStringDateFieldsDto>(
  key: K,
  value: FormatStringDateFieldsDto[K]
): void {
  form.value = { ...form.value, date: { ...form.value.date, [key]: value } };
  sendPreview();
}

function updateBoolean<K extends keyof FormatStringBooleanFieldsDto>(
  key: K,
  value: FormatStringBooleanFieldsDto[K]
): void {
  form.value = { ...form.value, boolean: { ...form.value.boolean, [key]: value } };
  sendPreview();
}

function nullableInputValue(event: Event): string | null {
  const value = (event.target as HTMLInputElement | HTMLSelectElement).value;
  return value === '' ? null : value;
}

function apply(): void {
  busy.value = true;
  props.messageBus.send({ type: 'apply', form: form.value });
}

function cancel(): void {
  props.messageBus.send({ type: 'cancel' });
}

function handleHostMessage(msg: HostToUiMessage): void {
  if (msg.type !== 'state') {
    return;
  }
  const state = msg.state as FormatStringStateDto;
  title.value = state.title;
  targetLabel.value = state.targetLabel;
  resultString.value = state.resultString;
  preview.value = state.preview;
  previewError.value = state.previewError ?? '';
  unsupported.value = state.unsupported;
  warnings.value = state.warnings;
}

onMounted(() => {
  props.messageBus.on('state', handleHostMessage);
});

onUnmounted(() => {
  props.messageBus.off('state', handleHostMessage);
});
</script>

<template>
  <div class="format-string">
    <h2>{{ title }}</h2>
    <p class="subtitle">{{ targetLabel }}</p>

    <div class="preview-controls">
      <div class="field">
        <label for="formatKind">Тип пробного значения</label>
        <select
          id="formatKind"
          :value="form.kind"
          @change="updateKind(($event.target as HTMLSelectElement).value as FormatStringValueKind)"
        >
          <option value="number">Число</option>
          <option value="date">Дата и время</option>
          <option value="boolean">Булево</option>
        </select>
      </div>
      <div class="field">
        <label for="formatTrialValue">Пробное значение</label>
        <input
          id="formatTrialValue"
          type="text"
          :value="form.trialValue"
          @input="updateCommon({ trialValue: ($event.target as HTMLInputElement).value })"
        />
      </div>
      <div class="field">
        <label for="formatLocale">Локаль</label>
        <select
          id="formatLocale"
          :value="form.locale"
          @change="updateCommon({ locale: ($event.target as HTMLSelectElement).value as FormatStringLocaleId })"
        >
          <option value="ru">Русская</option>
          <option value="en">Английская</option>
        </select>
      </div>
    </div>

    <div v-if="previewError" class="preview-error">{{ previewError }}</div>
    <div v-else class="preview-result" aria-label="Пример применения формата">{{ preview }}</div>

    <div>
      <p class="hint">Итоговая форматная строка:</p>
      <div class="result-string" aria-label="Итоговая форматная строка">{{ resultString }}</div>
    </div>

    <div v-if="unsupported.length > 0" class="warning">
      <div>Неподдерживаемые параметры (будут сохранены без изменений):</div>
      <ul>
        <li v-for="parameter in unsupported" :key="parameter">{{ parameter }}</li>
      </ul>
    </div>
    <div v-if="warnings.length > 0" class="warning">{{ warnings.join(' ') }}</div>

    <fieldset>
      <legend>Число</legend>
      <div class="grid">
        <div class="field">
          <label for="formatIntegerDigits">Цифр всего (ЧЦ)</label>
          <input
            id="formatIntegerDigits"
            type="text"
            :value="form.number.integerDigits ?? ''"
            @input="updateNumber('integerDigits', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatFractionDigits">Дробных цифр (ЧДЦ)</label>
          <input
            id="formatFractionDigits"
            type="text"
            :value="form.number.fractionDigits ?? ''"
            @input="updateNumber('fractionDigits', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatDecimalSeparator">Разделитель дробной части (ЧРД)</label>
          <input
            id="formatDecimalSeparator"
            type="text"
            :value="form.number.decimalSeparator ?? ''"
            @input="updateNumber('decimalSeparator', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatGroupSeparator">Разделитель групп (ЧРГ)</label>
          <input
            id="formatGroupSeparator"
            type="text"
            :value="form.number.groupSeparator ?? ''"
            @input="updateNumber('groupSeparator', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatGroupSize">Размер последней группы (ЧГ)</label>
          <input
            id="formatGroupSize"
            type="text"
            :value="form.number.groupSize ?? ''"
            @input="updateNumber('groupSize', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatZeroText">Текст нуля (ЧН)</label>
          <input
            id="formatZeroText"
            type="text"
            :value="form.number.zeroText ?? ''"
            @input="updateNumber('zeroText', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatScale">Сдвиг запятой (ЧС)</label>
          <input
            id="formatScale"
            type="text"
            :value="form.number.scale ?? ''"
            @input="updateNumber('scale', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatNegative">Отрицательные числа (ЧО)</label>
          <select
            id="formatNegative"
            :value="form.number.negativeFormat ?? ''"
            @change="updateNumber('negativeFormat', nullableInputValue($event))"
          >
            <option value="">По умолчанию</option>
            <option value="0">В скобках</option>
            <option value="1">Со знаком минус</option>
            <option value="2">Минус с пробелом перед числом</option>
            <option value="3">Минус после числа</option>
            <option value="4">Минус после числа с пробелом</option>
          </select>
        </div>
      </div>
      <label class="checkbox-row">
        <input
          type="checkbox"
          :checked="form.number.leadingZeros !== null"
          @change="updateNumber('leadingZeros', ($event.target as HTMLInputElement).checked ? '1' : null)"
        />
        Выводить ведущие нули (ЧВН)
      </label>
    </fieldset>

    <fieldset>
      <legend>Дата и время</legend>
      <div class="grid">
        <div class="field">
          <label for="formatDateFormat">Шаблон даты (ДФ)</label>
          <input
            id="formatDateFormat"
            type="text"
            :value="form.date.format ?? ''"
            placeholder="dd.MM.yyyy HH:mm:ss"
            @input="updateDate('format', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatDateLocal">Локальный формат (ДЛФ)</label>
          <select
            id="formatDateLocal"
            :value="form.date.localFormat ?? ''"
            @change="updateDate('localFormat', nullableInputValue($event))"
          >
            <option value="">По умолчанию</option>
            <option value="Д">Дата</option>
            <option value="В">Время</option>
            <option value="ДВ">Дата и время</option>
            <option value="ДЛ">Длинная дата</option>
          </select>
        </div>
      </div>
    </fieldset>

    <fieldset>
      <legend>Булево</legend>
      <div class="grid">
        <div class="field">
          <label for="formatTrueText">Текст истины (БИ)</label>
          <input
            id="formatTrueText"
            type="text"
            :value="form.boolean.trueText ?? ''"
            @input="updateBoolean('trueText', nullableInputValue($event))"
          />
        </div>
        <div class="field">
          <label for="formatFalseText">Текст лжи (БЛ)</label>
          <input
            id="formatFalseText"
            type="text"
            :value="form.boolean.falseText ?? ''"
            @input="updateBoolean('falseText', nullableInputValue($event))"
          />
        </div>
      </div>
    </fieldset>

    <div class="actions">
      <vscode-button :disabled="busy" @click="apply">Применить</vscode-button>
      <vscode-button appearance="secondary" :disabled="busy" @click="cancel">Отмена</vscode-button>
    </div>
  </div>
</template>
