/**
 * DTO панели «Конструктор форматной строки».
 * Хост-зеркало — `src/ui/views/formatString/formatStringTypes.ts` (разные tsconfig-проекты).
 */

export type FormatStringLocaleId = 'ru' | 'en';
export type FormatStringValueKind = 'number' | 'date' | 'boolean';
export type FormatStringTargetMode = 'literal' | 'callArgument' | 'selection' | 'create';

export interface FormatStringNumberFieldsDto {
  readonly integerDigits: string | null;
  readonly fractionDigits: string | null;
  readonly decimalSeparator: string | null;
  readonly groupSeparator: string | null;
  readonly groupSize: string | null;
  readonly zeroText: string | null;
  readonly leadingZeros: string | null;
  readonly scale: string | null;
  readonly negativeFormat: string | null;
}

export interface FormatStringDateFieldsDto {
  readonly format: string | null;
  readonly localFormat: string | null;
}

export interface FormatStringBooleanFieldsDto {
  readonly trueText: string | null;
  readonly falseText: string | null;
}

export interface FormatStringFormDto {
  readonly kind: FormatStringValueKind;
  readonly trialValue: string;
  readonly locale: FormatStringLocaleId;
  readonly number: FormatStringNumberFieldsDto;
  readonly date: FormatStringDateFieldsDto;
  readonly boolean: FormatStringBooleanFieldsDto;
}

export interface FormatStringStateDto {
  readonly mode: FormatStringTargetMode;
  readonly title: string;
  readonly targetLabel: string;
  readonly form: FormatStringFormDto;
  readonly resultString: string;
  readonly preview: string;
  readonly previewError: string | null;
  readonly unsupported: readonly string[];
  readonly warnings: readonly string[];
}

export type FormatStringUiMessage =
  | { readonly type: 'preview'; readonly form: FormatStringFormDto }
  | { readonly type: 'apply'; readonly form: FormatStringFormDto }
  | { readonly type: 'cancel' };
