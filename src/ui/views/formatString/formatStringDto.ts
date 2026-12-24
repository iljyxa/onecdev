import {
  buildFormatString,
  parseFormatString,
  toFormatStringFields,
  type FormatStringFields,
} from '../../../domain/formatString/FormatStringParameters';
import { previewFormattedValue } from '../../../domain/formatString/FormatStringPreview';
import type {
  FormatStringFormDto,
  FormatStringLocaleId,
  FormatStringPanelRequest,
  FormatStringPanelSession,
  FormatStringStateDto,
  FormatStringValueKind,
} from './formatStringTypes';

const DEFAULT_TRIAL_VALUES: Record<FormatStringValueKind, string> = {
  number: '1234.5678',
  date: '2026-12-24 15:04:05',
  boolean: 'Истина',
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readKind(value: unknown): FormatStringValueKind {
  if (value === 'date' || value === 'boolean') {
    return value;
  }
  return 'number';
}

function readLocale(value: unknown): FormatStringLocaleId {
  return value === 'en' ? 'en' : 'ru';
}

function inferKind(fields: FormatStringFields): FormatStringValueKind {
  if (fields.dateFormat !== undefined || fields.dateLocalFormat !== undefined) {
    return 'date';
  }
  if (fields.trueText !== undefined || fields.falseText !== undefined) {
    return 'boolean';
  }
  return 'number';
}

function formFromFields(fields: FormatStringFields): FormatStringFormDto {
  const kind = inferKind(fields);
  return {
    kind,
    trialValue: DEFAULT_TRIAL_VALUES[kind],
    locale: 'ru',
    number: {
      integerDigits: fields.integerDigits ?? null,
      fractionDigits: fields.fractionDigits ?? null,
      decimalSeparator: fields.decimalSeparator ?? null,
      groupSeparator: fields.groupSeparator ?? null,
      groupSize: fields.groupSize ?? null,
      zeroText: fields.zeroText ?? null,
      leadingZeros: fields.leadingZeros ?? null,
      scale: fields.scale ?? null,
      negativeFormat: fields.negativeFormat ?? null,
    },
    date: {
      format: fields.dateFormat ?? null,
      localFormat: fields.dateLocalFormat ?? null,
    },
    boolean: {
      trueText: fields.trueText ?? null,
      falseText: fields.falseText ?? null,
    },
  };
}

function fieldsFromForm(form: FormatStringFormDto): FormatStringFields {
  return {
    integerDigits: form.number.integerDigits ?? undefined,
    fractionDigits: form.number.fractionDigits ?? undefined,
    decimalSeparator: form.number.decimalSeparator ?? undefined,
    groupSeparator: form.number.groupSeparator ?? undefined,
    groupSize: form.number.groupSize ?? undefined,
    zeroText: form.number.zeroText ?? undefined,
    leadingZeros: form.number.leadingZeros ?? undefined,
    scale: form.number.scale ?? undefined,
    negativeFormat: form.number.negativeFormat ?? undefined,
    dateFormat: form.date.format ?? undefined,
    dateLocalFormat: form.date.localFormat ?? undefined,
    trueText: form.boolean.trueText ?? undefined,
    falseText: form.boolean.falseText ?? undefined,
  };
}

/** Приводит произвольный payload webview к безопасной форме DTO. */
export function normalizeFormatStringForm(input: unknown): FormatStringFormDto {
  const root = asRecord(input);
  const number = asRecord(root.number);
  const date = asRecord(root.date);
  const boolean = asRecord(root.boolean);
  return {
    kind: readKind(root.kind),
    trialValue: stringOrNull(root.trialValue) ?? '',
    locale: readLocale(root.locale),
    number: {
      integerDigits: stringOrNull(number.integerDigits),
      fractionDigits: stringOrNull(number.fractionDigits),
      decimalSeparator: stringOrNull(number.decimalSeparator),
      groupSeparator: stringOrNull(number.groupSeparator),
      groupSize: stringOrNull(number.groupSize),
      zeroText: stringOrNull(number.zeroText),
      leadingZeros: stringOrNull(number.leadingZeros),
      scale: stringOrNull(number.scale),
      negativeFormat: stringOrNull(number.negativeFormat),
    },
    date: {
      format: stringOrNull(date.format),
      localFormat: stringOrNull(date.localFormat),
    },
    boolean: {
      trueText: stringOrNull(boolean.trueText),
      falseText: stringOrNull(boolean.falseText),
    },
  };
}

const NUMBER_FIELD_KEYS = [
  'integerDigits', 'fractionDigits', 'decimalSeparator', 'groupSeparator',
  'groupSize', 'zeroText', 'leadingZeros', 'scale', 'negativeFormat',
] as const;
const DATE_FIELD_KEYS = ['format', 'localFormat'] as const;
const BOOLEAN_FIELD_KEYS = ['trueText', 'falseText'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNullableStringFields(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => record[key] === null || typeof record[key] === 'string');
}

/** Проверяет, что payload webview содержит полную и корректную форму DTO. */
export function isValidFormatStringForm(input: unknown): input is FormatStringFormDto {
  if (!isPlainRecord(input)) {
    return false;
  }
  if (input.kind !== 'number' && input.kind !== 'date' && input.kind !== 'boolean') {
    return false;
  }
  if (input.locale !== 'ru' && input.locale !== 'en') {
    return false;
  }
  if (typeof input.trialValue !== 'string') {
    return false;
  }
  if (!isPlainRecord(input.number) || !isPlainRecord(input.date) || !isPlainRecord(input.boolean)) {
    return false;
  }
  return hasNullableStringFields(input.number, NUMBER_FIELD_KEYS)
    && hasNullableStringFields(input.date, DATE_FIELD_KEYS)
    && hasNullableStringFields(input.boolean, BOOLEAN_FIELD_KEYS);
}

/** Строит состояние панели: итоговую строку, предпросмотр и предупреждения. */
export function buildFormatStringState(
  session: FormatStringPanelSession,
  form: FormatStringFormDto
): FormatStringStateDto {
  const formatString = buildFormatString(fieldsFromForm(form), session.unsupportedRaw);
  const parsed = parseFormatString(formatString);
  const preview = previewFormattedValue(parsed, {
    kind: form.kind,
    valueText: form.trialValue,
    locale: form.locale,
  });
  const warnings: string[] = [];
  if (session.unsupportedRaw.length > 0) {
    warnings.push('Неподдерживаемые параметры будут сохранены без изменений.');
  }
  if (preview.warning) {
    warnings.push(preview.warning);
  }
  return {
    mode: session.mode,
    title: session.title,
    targetLabel: session.targetLabel,
    form,
    resultString: formatString,
    preview: preview.output,
    previewError: preview.error ?? null,
    unsupported: session.unsupportedRaw,
    warnings,
  };
}

/** Итоговая строка, которая будет записана в BSL-литерал при подтверждении. */
export function buildFinalFormatString(session: FormatStringPanelSession, form: FormatStringFormDto): string {
  return buildFormatString(fieldsFromForm(form), session.unsupportedRaw);
}

/** Разбирает исходную строку из редактора и строит начальное состояние панели. */
export function createInitialFormatStringPanel(
  request: FormatStringPanelRequest
): { readonly session: FormatStringPanelSession; readonly state: FormatStringStateDto } {
  const parsed = parseFormatString(request.initialFormatString);
  const fields = toFormatStringFields(parsed);
  const unsupportedRaw = parsed.entries.filter((entry) => !entry.supported).map((entry) => entry.raw);
  const session: FormatStringPanelSession = {
    mode: request.mode,
    title: request.title,
    targetLabel: request.targetLabel,
    unsupportedRaw,
  };
  const form = formFromFields(fields);
  return { session, state: buildFormatStringState(session, form) };
}
