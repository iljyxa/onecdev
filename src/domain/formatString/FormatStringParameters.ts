/**
 * Разбор и сборка форматной строки функции Формат() 1С.
 *
 * Форматная строка — список параметров `Имя=Значение`, разделённых `;`.
 * Значение может быть заключено в одинарные или двойные кавычки; удвоенная
 * кавычка внутри значения означает саму кавычку.
 */

export type FormatParameterKey =
  | 'ЧЦ'
  | 'ЧДЦ'
  | 'ЧРД'
  | 'ЧРГ'
  | 'ЧГ'
  | 'ЧН'
  | 'ЧВН'
  | 'ЧС'
  | 'ЧО'
  | 'ДФ'
  | 'ДЛФ'
  | 'БИ'
  | 'БЛ';

/** Параметры, которые конструктор редактирует и применяет в предпросмотре. */
export const SUPPORTED_FORMAT_PARAMETER_KEYS: readonly FormatParameterKey[] = [
  'ЧЦ',
  'ЧДЦ',
  'ЧРД',
  'ЧРГ',
  'ЧГ',
  'ЧН',
  'ЧВН',
  'ЧС',
  'ЧО',
  'ДФ',
  'ДЛФ',
  'БИ',
  'БЛ',
];

export interface FormatParameterEntry {
  /** Имя параметра в верхнем регистре; пустое для нераспознанного фрагмента. */
  readonly key: string;
  /** Декодированное значение без внешних кавычек. */
  readonly value: string;
  /** Исходный фрагмент строки — нужен для сохранения неподдерживаемых параметров. */
  readonly raw: string;
  readonly supported: boolean;
}

export interface ParsedFormatString {
  readonly entries: readonly FormatParameterEntry[];
}

export interface FormatStringFields {
  readonly integerDigits?: string;
  readonly fractionDigits?: string;
  readonly decimalSeparator?: string;
  readonly groupSeparator?: string;
  readonly groupSize?: string;
  readonly zeroText?: string;
  readonly leadingZeros?: string;
  readonly scale?: string;
  readonly negativeFormat?: string;
  readonly dateFormat?: string;
  readonly dateLocalFormat?: string;
  readonly trueText?: string;
  readonly falseText?: string;
}

const FIELD_TO_KEY: readonly (readonly [keyof FormatStringFields, FormatParameterKey])[] = [
  ['integerDigits', 'ЧЦ'],
  ['fractionDigits', 'ЧДЦ'],
  ['decimalSeparator', 'ЧРД'],
  ['groupSeparator', 'ЧРГ'],
  ['groupSize', 'ЧГ'],
  ['zeroText', 'ЧН'],
  ['leadingZeros', 'ЧВН'],
  ['scale', 'ЧС'],
  ['negativeFormat', 'ЧО'],
  ['dateFormat', 'ДФ'],
  ['dateLocalFormat', 'ДЛФ'],
  ['trueText', 'БИ'],
  ['falseText', 'БЛ'],
];

function splitFormatSegments(raw: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        if (raw[i + 1] === quote) {
          i += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';') {
      segments.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(raw.slice(start));
  return segments;
}

function parseValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  const first = trimmed[0];
  if (first !== '"' && first !== "'") {
    return trimmed;
  }
  let value = '';
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === first) {
      if (trimmed[i + 1] === first) {
        value += first;
        i += 1;
        continue;
      }
      if (trimmed.slice(i + 1).trim() === '') {
        return value;
      }
      return trimmed;
    }
    value += ch;
  }
  return trimmed;
}

/** Разбирает форматную строку, сохраняя неподдерживаемые и повторные параметры как raw. */
export function parseFormatString(raw: string): ParsedFormatString {
  const seen = new Set<string>();
  const entries: FormatParameterEntry[] = [];
  for (const segment of splitFormatSegments(raw)) {
    const trimmed = segment.trim();
    if (trimmed === '') {
      continue;
    }
    const equalsIndex = trimmed.indexOf('=');
    const keyRaw = equalsIndex > 0 ? trimmed.slice(0, equalsIndex).trim() : '';
    const key = keyRaw.toUpperCase();
    const known = (SUPPORTED_FORMAT_PARAMETER_KEYS as readonly string[]).includes(key);
    const supported = known && !seen.has(key);
    if (supported) {
      seen.add(key);
    }
    entries.push({
      key,
      value: equalsIndex > 0 ? parseValue(trimmed.slice(equalsIndex + 1)) : '',
      raw: trimmed,
      supported,
    });
  }
  return { entries };
}

/** Переносит поддерживаемые параметры в редактируемые поля; повторы остаются в raw. */
export function toFormatStringFields(parsed: ParsedFormatString): FormatStringFields {
  const values = new Map<string, string>();
  for (const entry of parsed.entries) {
    if (!entry.supported) {
      continue;
    }
    values.set(entry.key, entry.value);
  }
  const fields: Record<string, string> = {};
  for (const [field, key] of FIELD_TO_KEY) {
    const value = values.get(key);
    if (value !== undefined) {
      fields[field] = value;
    }
  }
  return fields;
}

/** Собирает форматную строку из полей конструктора и сохранённых raw-фрагментов. */
export function buildFormatString(
  fields: FormatStringFields,
  unsupportedRaw: readonly string[]
): string {
  const parts: string[] = [];
  for (const [field, key] of FIELD_TO_KEY) {
    const value = fields[field];
    if (value !== undefined) {
      parts.push(`${key}=${formatParameterValue(value)}`);
    }
  }
  parts.push(...unsupportedRaw);
  return parts.join('; ');
}

/** Кодирует значение параметра: кавычки нужны для `;`, пробелов, кавычек и пустой строки. */
export function formatParameterValue(value: string): string {
  const needsQuotes = value === '' || /[;'"\s]/.test(value);
  if (!needsQuotes) {
    return value;
  }
  const quote = value.includes('"') && !value.includes("'") ? "'" : '"';
  return `${quote}${value.split(quote).join(quote + quote)}${quote}`;
}
