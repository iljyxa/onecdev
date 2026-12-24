import type { FormatParameterEntry, ParsedFormatString } from './FormatStringParameters';

const MAX_PREVIEW_DIGITS = 1000;

export type FormatStringLocaleId = 'ru' | 'en';
export type FormatStringValueKind = 'number' | 'date' | 'boolean';

export interface FormatStringPreviewInput {
  readonly kind: FormatStringValueKind;
  readonly valueText: string;
  readonly locale: FormatStringLocaleId;
}

export interface FormatStringPreviewResult {
  readonly output: string;
  readonly error?: string;
  readonly warning?: string;
}

export interface FormatLocaleDefinition {
  readonly decimalSeparator: string;
  readonly groupSeparator: string;
  readonly dateFormat: string;
  readonly timeFormat: string;
  readonly dateTimeFormat: string;
  readonly trueText: string;
  readonly falseText: string;
  readonly monthNominative: readonly string[];
  readonly monthGenitive: readonly string[];
  readonly monthShort: readonly string[];
  readonly monthShortGenitive: readonly string[];
  readonly weekdayFull: readonly string[];
  readonly weekdayShort: readonly string[];
}

const RU_MONTHS_NOMINATIVE = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
];
const RU_MONTHS_GENITIVE = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];
const RU_MONTHS_SHORT = [
  'янв.', 'февр.', 'март', 'апр.', 'май', 'июнь',
  'июль', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.',
];
const RU_MONTHS_SHORT_GENITIVE = [
  'янв.', 'февр.', 'марта', 'апр.', 'мая', 'июня',
  'июля', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.',
];
const RU_WEEKDAY_FULL = [
  'воскресенье', 'понедельник', 'вторник', 'среда',
  'четверг', 'пятница', 'суббота',
];
const RU_WEEKDAY_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

const EN_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const EN_MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const EN_WEEKDAY_FULL = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday',
];
const EN_WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const LOCALES: Record<FormatStringLocaleId, FormatLocaleDefinition> = {
  ru: {
    decimalSeparator: ',',
    groupSeparator: '\u00A0',
    dateFormat: 'dd.MM.yyyy',
    timeFormat: 'HH:mm:ss',
    dateTimeFormat: 'dd.MM.yyyy HH:mm:ss',
    trueText: 'Да',
    falseText: 'Нет',
    monthNominative: RU_MONTHS_NOMINATIVE,
    monthGenitive: RU_MONTHS_GENITIVE,
    monthShort: RU_MONTHS_SHORT,
    monthShortGenitive: RU_MONTHS_SHORT_GENITIVE,
    weekdayFull: RU_WEEKDAY_FULL,
    weekdayShort: RU_WEEKDAY_SHORT,
  },
  en: {
    decimalSeparator: '.',
    groupSeparator: ',',
    dateFormat: 'MM/dd/yyyy',
    timeFormat: 'HH:mm:ss',
    dateTimeFormat: 'MM/dd/yyyy HH:mm:ss',
    trueText: 'Yes',
    falseText: 'No',
    monthNominative: EN_MONTHS,
    monthGenitive: EN_MONTHS,
    monthShort: EN_MONTHS_SHORT,
    monthShortGenitive: EN_MONTHS_SHORT,
    weekdayFull: EN_WEEKDAY_FULL,
    weekdayShort: EN_WEEKDAY_SHORT,
  },
};

export function getFormatLocale(locale: FormatStringLocaleId): FormatLocaleDefinition {
  return LOCALES[locale];
}

function findEntry(parsed: ParsedFormatString, key: string): FormatParameterEntry | undefined {
  return parsed.entries.find((entry) => entry.supported && entry.key === key);
}

function parameterText(parsed: ParsedFormatString, key: string): string | undefined {
  return findEntry(parsed, key)?.value;
}

function parseLeadingInt(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const match = /^[+-]?\d+/.exec(raw.trim());
  return match ? Number.parseInt(match[0], 10) : undefined;
}

function parameterInt(parsed: ParsedFormatString, key: string): number | undefined {
  return parseLeadingInt(parameterText(parsed, key));
}

interface DecimalParts {
  readonly negative: boolean;
  readonly integer: string;
  readonly fraction: string;
}

function stripLeadingZeros(value: string): string {
  return value.replace(/^0+(?=\d)/, '');
}

function isZeroDigits(integer: string, fraction: string): boolean {
  return integer === '0' && /^0*$/.test(fraction);
}

function parseNumberInput(raw: string, locale: FormatStringLocaleId): DecimalParts | undefined {
  let text = raw.trim().replace(/\s/g, '');
  if (text === '') {
    return undefined;
  }
  let negative = false;
  const first = text[0];
  if (first === '+' || first === '-') {
    negative = first === '-';
    text = text.slice(1);
  }
  if (locale === 'en') {
    if (text.includes('.')) {
      text = text.replace(/,/g, '');
    } else if (text.includes(',')) {
      if (/^\d{1,3}(,\d{3})+$/.test(text)) {
        text = text.replace(/,/g, '');
      } else if (text.indexOf(',') === text.lastIndexOf(',')) {
        text = text.replace(',', '.');
      } else {
        return undefined;
      }
    }
  } else if (text.includes(',')) {
    text = text.replace(/\./g, '').replace(/,/g, '.');
  }
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    return undefined;
  }
  const dot = text.indexOf('.');
  const integerRaw = dot === -1 ? text : text.slice(0, dot);
  const fraction = dot === -1 ? '' : text.slice(dot + 1);
  const integer = stripLeadingZeros(integerRaw === '' ? '0' : integerRaw);
  return { negative, integer, fraction };
}

function shiftDecimal(
  integer: string,
  fraction: string,
  scale: number
): { readonly integer: string; readonly fraction: string } {
  if (scale === 0) {
    return { integer, fraction };
  }
  const digits = integer + fraction;
  if (scale > 0) {
    const point = integer.length - scale;
    if (point > 0) {
      return {
        integer: stripLeadingZeros(digits.slice(0, point)),
        fraction: digits.slice(point),
      };
    }
    return {
      integer: '0',
      fraction: `${'0'.repeat(-point)}${digits}`,
    };
  }
  const shift = -scale;
  if (shift >= fraction.length) {
    return {
      integer: stripLeadingZeros(`${integer}${fraction.padEnd(shift, '0')}`),
      fraction: '',
    };
  }
  return {
    integer: stripLeadingZeros(`${integer}${fraction.slice(0, shift)}`),
    fraction: fraction.slice(shift),
  };
}

function incrementDigits(value: string): string {
  const digits = value.split('');
  let carry = 1;
  for (let i = digits.length - 1; i >= 0 && carry === 1; i -= 1) {
    const digit = Number(digits[i]) + 1;
    if (digit === 10) {
      digits[i] = '0';
    } else {
      digits[i] = String(digit);
      carry = 0;
    }
  }
  return carry === 1 ? `1${digits.join('')}` : digits.join('');
}

function roundFraction(
  integer: string,
  fraction: string,
  digits: number
): { readonly integer: string; readonly fraction: string } {
  if (digits >= fraction.length) {
    return { integer, fraction: fraction.padEnd(digits, '0') };
  }
  const kept = fraction.slice(0, digits);
  if (fraction[digits] < '5') {
    return { integer, fraction: kept };
  }
  if (digits === 0) {
    return { integer: incrementDigits(integer), fraction: '' };
  }
  const incremented = incrementDigits(kept);
  if (incremented.length > digits) {
    return { integer: incrementDigits(integer), fraction: '0'.repeat(digits) };
  }
  return { integer, fraction: incremented };
}

function groupInteger(integer: string, separator: string, groupSize: number | undefined): string {
  if (integer.length <= 1) {
    return integer;
  }
  if (groupSize !== undefined) {
    if (groupSize <= 0 || integer.length <= groupSize) {
      return integer;
    }
    return `${integer.slice(0, integer.length - groupSize)}${separator}${integer.slice(integer.length - groupSize)}`;
  }
  return integer.replace(/\B(?=(\d{3})+(?!\d))/g, () => separator);
}

function formatNumber(parsed: ParsedFormatString, input: FormatStringPreviewInput): FormatStringPreviewResult {
  const locale = LOCALES[input.locale];
  const parsedInput = parseNumberInput(input.valueText, input.locale);
  if (!parsedInput) {
    return { output: '', error: 'Введите число для предпросмотра.' };
  }
  const scale = parameterInt(parsed, 'ЧС') ?? 0;
  const fractionDigitsEntry = findEntry(parsed, 'ЧДЦ');
  const integerDigitsEntry = findEntry(parsed, 'ЧЦ');
  const fractionDigitsValue = parseLeadingInt(fractionDigitsEntry?.value);
  const budget = parseLeadingInt(integerDigitsEntry?.value);
  if (Math.max(
    Math.abs(scale), fractionDigitsValue ?? 0, budget ?? 0,
    parsedInput.integer.length + parsedInput.fraction.length,
  ) > MAX_PREVIEW_DIGITS) {
    return { output: '', error: `Предел числового предпросмотра — ${String(MAX_PREVIEW_DIGITS)} цифр или разрядов.` };
  }
  const originalZero = isZeroDigits(parsedInput.integer, parsedInput.fraction);
  const shifted = shiftDecimal(parsedInput.integer, parsedInput.fraction, scale);
  const originalInteger = shifted.integer;
  let integer = originalInteger;
  let fraction = shifted.fraction;

  let fractionDigits: number | undefined;
  if (fractionDigitsEntry) {
    fractionDigits = Math.max(0, fractionDigitsValue ?? 0);
  } else if (integerDigitsEntry) {
    fractionDigits = 0;
  }

  let integerChanged = false;
  if (fractionDigits !== undefined) {
    const rounded = roundFraction(originalInteger, fraction, fractionDigits);
    integer = rounded.integer;
    fraction = rounded.fraction;
    integerChanged = integer !== originalInteger;
  } else {
    fraction = fraction.replace(/0+$/, '');
  }
  const roundedZero = isZeroDigits(integer, fraction);

  const zeroEntry = findEntry(parsed, 'ЧН');
  if (originalZero) {
    if (!zeroEntry) {
      return { output: '' };
    }
    if (zeroEntry.value !== '') {
      return { output: zeroEntry.value };
    }
  } else if (roundedZero && fraction === '') {
    return { output: '' };
  }

  if (budget !== undefined && budget > 0) {
    const maxIntegerDigits = Math.max(0, budget - fraction.length);
    const originalDigits = originalInteger === '0' ? 0 : originalInteger.length;
    if (originalDigits > maxIntegerDigits) {
      integer = '9'.repeat(maxIntegerDigits);
      fraction = '9'.repeat(fraction.length);
    } else if (integerChanged && integer.length > maxIntegerDigits) {
      integer = '0'.repeat(maxIntegerDigits);
    } else if (integer.length < maxIntegerDigits && findEntry(parsed, 'ЧВН') !== undefined) {
      integer = integer.padStart(maxIntegerDigits, '0');
    }
  }

  const groupSeparatorEntry = findEntry(parsed, 'ЧРГ');
  const groupSeparator = groupSeparatorEntry !== undefined && groupSeparatorEntry.value !== ''
    ? groupSeparatorEntry.value
    : locale.groupSeparator;
  const groupSizeEntry = findEntry(parsed, 'ЧГ');
  let groupSize: number | undefined;
  if (groupSizeEntry) {
    const parsedGroupSize = parseLeadingInt(groupSizeEntry.value);
    groupSize = parsedGroupSize !== undefined && parsedGroupSize > 0 ? parsedGroupSize : 0;
  }
  integer = groupInteger(integer, groupSeparator, groupSize);

  const decimalSeparatorEntry = findEntry(parsed, 'ЧРД');
  const decimalSeparator = decimalSeparatorEntry !== undefined && decimalSeparatorEntry.value !== ''
    ? decimalSeparatorEntry.value
    : locale.decimalSeparator;
  const decimals = fraction === '' ? '' : `${decimalSeparator}${fraction}`;

  let result = `${integer}${decimals}`;
  const negative = parsedInput.negative && !originalZero && !roundedZero;
  if (negative) {
    const negativeFormat = parameterInt(parsed, 'ЧО');
    if (negativeFormat === 0) {
      result = `(${result})`;
    } else if (negativeFormat === 2) {
      result = `- ${result}`;
    } else if (negativeFormat === 3) {
      result = `${result}-`;
    } else if (negativeFormat === 4) {
      result = `${result} -`;
    } else {
      result = `-${result}`;
    }
  }
  return { output: result };
}

const DATE_TOKENS = [
  'yyyy', 'yy', 'y', 'MMMM', 'MMM', 'MM', 'M', 'dddd', 'ddd', 'dd', 'd',
  'HH', 'H', 'hh', 'h', 'mm', 'm', 'ss', 's',
  'гггг', 'гг', 'г', 'ММММ', 'МММ', 'ММ', 'М', 'дддд', 'ддд', 'дд', 'д',
  'ЧЧ', 'Ч', 'чч', 'ч', 'мм', 'м', 'сс', 'с',
] as const;
type DateToken = typeof DATE_TOKENS[number];
type CanonicalDateToken =
  | 'yyyy' | 'yy' | 'MMMM' | 'MMM' | 'MM' | 'M'
  | 'dddd' | 'ddd' | 'dd' | 'd'
  | 'HH' | 'H' | 'hh' | 'h' | 'mm' | 'm' | 'ss' | 's';

const CYRILLIC_DATE_TOKENS: Record<string, CanonicalDateToken> = {
  гггг: 'yyyy', гг: 'yy', г: 'yy',
  ММММ: 'MMMM', МММ: 'MMM', ММ: 'MM', М: 'M',
  дддд: 'dddd', ддд: 'ddd', дд: 'dd', д: 'd',
  ЧЧ: 'HH', Ч: 'H', чч: 'hh', ч: 'h',
  мм: 'mm', м: 'm', сс: 'ss', с: 's',
};

function canonicalToken(token: DateToken): CanonicalDateToken {
  if (token === 'y') {
    return 'yy';
  }
  return CYRILLIC_DATE_TOKENS[token] ?? token as CanonicalDateToken;
}

function patternHasDayToken(pattern: string): boolean {
  for (let i = 0; i < pattern.length;) {
    if (pattern[i] === "'") {
      let index = i + 1;
      let closed = false;
      while (index < pattern.length) {
        if (pattern[index] === "'") {
          if (pattern[index + 1] === "'") {
            index += 2;
            continue;
          }
          closed = true;
          index += 1;
          break;
        }
        index += 1;
      }
      i = closed ? index : pattern.length;
      continue;
    }
    const token = DATE_TOKENS.find((candidate) => pattern.startsWith(candidate, i));
    if (token) {
      const canonical = canonicalToken(token);
      if (canonical === 'd' || canonical === 'dd' || canonical === 'ddd' || canonical === 'dddd') {
        return true;
      }
      i += token.length;
    } else {
      i += 1;
    }
  }
  return false;
}

function applyDateToken(
  token: DateToken,
  date: Date,
  locale: FormatLocaleDefinition,
  hasDay: boolean
): string {
  const day = date.getUTCDate();
  const month = date.getUTCMonth();
  const year = date.getUTCFullYear();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();
  const twelveHour = hours % 12 === 0 ? 12 : hours % 12;
  switch (canonicalToken(token)) {
    case 'd': return String(day);
    case 'dd': return String(day).padStart(2, '0');
    case 'ddd': return locale.weekdayShort[date.getUTCDay()];
    case 'dddd': return locale.weekdayFull[date.getUTCDay()];
    case 'M': return String(month + 1);
    case 'MM': return String(month + 1).padStart(2, '0');
    case 'MMM': return hasDay ? locale.monthShortGenitive[month] : locale.monthShort[month];
    case 'MMMM': return hasDay ? locale.monthGenitive[month] : locale.monthNominative[month];
    case 'yy': return String(year % 100).padStart(2, '0');
    case 'yyyy': return String(year).padStart(4, '0');
    case 'H': return String(hours);
    case 'HH': return String(hours).padStart(2, '0');
    case 'h': return String(twelveHour);
    case 'hh': return String(twelveHour).padStart(2, '0');
    case 'm': return String(minutes);
    case 'mm': return String(minutes).padStart(2, '0');
    case 's': return String(seconds);
    case 'ss': return String(seconds).padStart(2, '0');
  }
}

function applyDateFormat(pattern: string, date: Date, locale: FormatLocaleDefinition): string {
  const hasDay = patternHasDayToken(pattern);
  let output = '';
  for (let i = 0; i < pattern.length;) {
    if (pattern[i] === "'") {
      let index = i + 1;
      let literal = '';
      let closed = false;
      while (index < pattern.length) {
        if (pattern[index] === "'") {
          if (pattern[index + 1] === "'") {
            literal += "'";
            index += 2;
            continue;
          }
          closed = true;
          index += 1;
          break;
        }
        literal += pattern[index];
        index += 1;
      }
      if (closed) {
        output += literal;
        i = index;
        continue;
      }
      output += pattern.slice(i);
      break;
    }
    const token = DATE_TOKENS.find((candidate) => pattern.startsWith(candidate, i));
    if (token) {
      output += applyDateToken(token, date, locale, hasDay);
      i += token.length;
    } else {
      output += pattern[i];
      i += 1;
    }
  }
  return output;
}

function numberOrZero(value: string | undefined): number {
  return value === undefined ? 0 : Number(value);
}

function parseDateTrialValue(valueText: string): Date | undefined {
  const trimmed = valueText.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  const local = /^(\d{2})\.(\d{2})\.(\d{4})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  const parts = iso
    ? {
        year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]),
        hour: numberOrZero(iso[4]), minute: numberOrZero(iso[5]), second: numberOrZero(iso[6]),
      }
    : local
      ? {
          year: Number(local[3]), month: Number(local[2]), day: Number(local[1]),
          hour: numberOrZero(local[4]), minute: numberOrZero(local[5]), second: numberOrZero(local[6]),
        }
      : undefined;
  if (!parts) {
    return undefined;
  }
  const date = new Date(Date.UTC(
    parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second
  ));
  if (date.getUTCFullYear() !== parts.year
    || date.getUTCMonth() !== parts.month - 1
    || date.getUTCDate() !== parts.day
    || date.getUTCHours() !== parts.hour
    || date.getUTCMinutes() !== parts.minute
    || date.getUTCSeconds() !== parts.second) {
    return undefined;
  }
  return date;
}

function formatDate(parsed: ParsedFormatString, input: FormatStringPreviewInput): FormatStringPreviewResult {
  const locale = LOCALES[input.locale];
  const date = parseDateTrialValue(input.valueText);
  if (!date) {
    return { output: '', error: 'Введите дату в формате ГГГГ-ММ-ДД [ЧЧ:ММ:СС] или ДД.ММ.ГГГГ.' };
  }
  const customFormat = parameterText(parsed, 'ДФ');
  if (customFormat !== undefined && customFormat !== '') {
    return { output: applyDateFormat(customFormat, date, locale) };
  }
  const localFormat = parameterText(parsed, 'ДЛФ')?.trim().toUpperCase();
  if (localFormat === undefined || localFormat === '') {
    return { output: applyDateFormat(locale.dateTimeFormat, date, locale) };
  }
  if (localFormat === 'Д' || localFormat === 'ДЛ') {
    return { output: applyDateFormat(locale.dateFormat, date, locale) };
  }
  if (localFormat === 'В') {
    return { output: applyDateFormat(locale.timeFormat, date, locale) };
  }
  if (localFormat === 'ДВ') {
    return { output: applyDateFormat(locale.dateTimeFormat, date, locale) };
  }
  return {
    output: applyDateFormat(locale.dateTimeFormat, date, locale),
    warning: `Неизвестный локальный формат ДЛФ «${localFormat}»: показан формат даты и времени.`,
  };
}

function formatBoolean(parsed: ParsedFormatString, input: FormatStringPreviewInput): FormatStringPreviewResult {
  const locale = LOCALES[input.locale];
  const normalized = input.valueText.trim().toLowerCase();
  if (['истина', 'true', 'да', '1'].includes(normalized)) {
    return { output: parameterText(parsed, 'БИ') ?? locale.trueText };
  }
  if (['ложь', 'false', 'нет', '0'].includes(normalized)) {
    return { output: parameterText(parsed, 'БЛ') ?? locale.falseText };
  }
  return { output: '', error: 'Введите Истина/Ложь (Да/Нет).' };
}

/** Детерминированно применяет форматную строку к пробному значению. */
export function previewFormattedValue(
  parsed: ParsedFormatString,
  input: FormatStringPreviewInput
): FormatStringPreviewResult {
  switch (input.kind) {
    case 'number':
      return formatNumber(parsed, input);
    case 'date':
      return formatDate(parsed, input);
    case 'boolean':
      return formatBoolean(parsed, input);
  }
}
