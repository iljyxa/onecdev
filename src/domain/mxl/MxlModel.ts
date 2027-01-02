/**
 * Модель табличного документа MXL (Template.xml) — общая для MCP-DSL,
 * визуального редактора и инфраструктурного разбора/сборки XML.
 * Чистый домен: без `vscode`, `fs` и `path`.
 */

export const MXL_HORIZONTAL_ALIGNMENTS = ['left', 'center', 'right'] as const;
export const MXL_VERTICAL_ALIGNMENTS = ['top', 'center', 'bottom'] as const;
export const MXL_BORDER_WIDTHS = ['thin', 'thick'] as const;
export const MXL_AREA_TYPES = ['Rows', 'Columns', 'Rectangle'] as const;

export type MxlHorizontalAlignment = typeof MXL_HORIZONTAL_ALIGNMENTS[number];
export type MxlVerticalAlignment = typeof MXL_VERTICAL_ALIGNMENTS[number];
export type MxlBorderWidth = typeof MXL_BORDER_WIDTHS[number];
export type MxlAreaType = typeof MXL_AREA_TYPES[number];

export interface MxlDefinition {
  readonly columns: number;
  readonly page?: number | string;
  readonly defaultWidth?: number;
  readonly columnWidths?: Readonly<Record<string, string | number>>;
  readonly fonts?: Readonly<Record<string, MxlFontDefinition>>;
  readonly styles?: Readonly<Record<string, MxlStyleDefinition>>;
  readonly areas: readonly MxlAreaDefinition[];
  /** Полный лист макета; если присутствует — он источник строк для сборки XML. */
  readonly sheet?: MxlSheetDefinition;
}

/** Каноническая модель после нормализации: лист и палитры приведены к редактору. */
export interface MxlCanonicalDefinition extends MxlDefinition {
  readonly defaultWidth: number;
  readonly areas: readonly MxlCanonicalAreaDefinition[];
  readonly sheet: MxlSheetDefinition;
}

export interface MxlFontDefinition {
  readonly face?: string;
  readonly size?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strikeout?: boolean;
}

export interface MxlStyleDefinition {
  readonly font?: string;
  readonly align?: MxlHorizontalAlignment;
  readonly valign?: MxlVerticalAlignment;
  readonly border?: string;
  readonly borderWidth?: MxlBorderWidth;
  readonly wrap?: boolean;
  readonly format?: string;
  /** Цвет текста ячейки (строка формата `<textColor>`). */
  readonly color?: string;
  /** Цвет фона ячейки (строка формата `<backColor>`). */
  readonly backColor?: string;
}

export interface MxlAreaDefinition {
  readonly name: string;
  readonly type?: MxlAreaType;
  /** Координаты области как в XML: строки/колонки с нуля, `-1` — до конца. */
  readonly beginRow?: number;
  readonly endRow?: number;
  readonly beginColumn?: number;
  readonly endColumn?: number;
  /** Строки legacy-формы DSL (когда `sheet` не задан); в модели редактора пустой список. */
  readonly rows?: readonly MxlRowDefinition[];
}

export interface MxlCanonicalAreaDefinition extends MxlAreaDefinition {
  readonly type: MxlAreaType;
  readonly beginRow: number;
  readonly endRow: number;
  readonly beginColumn: number;
  readonly endColumn: number;
  readonly rows: readonly MxlRowDefinition[];
}

export interface MxlRowDefinition {
  readonly height?: number;
  readonly rowStyle?: string;
  readonly empty?: number;
  readonly cells?: readonly MxlCellInput[];
}

export type MxlCellInput = string | MxlCellDefinition;

export interface MxlCellDefinition {
  /** Номер колонки с 1; в канонической модели редактора всегда заполнен. */
  readonly col?: number;
  readonly span?: number;
  readonly rowspan?: number;
  readonly style?: string;
  readonly param?: string;
  readonly detail?: string;
  readonly text?: string;
  readonly template?: string;
}

export interface MxlSheetCellDefinition extends MxlCellDefinition {
  readonly col: number;
}

export interface MxlSheetRowDefinition {
  readonly index: number;
  readonly height?: number;
  readonly rowStyle?: string;
  readonly cells: readonly MxlSheetCellDefinition[];
}

export interface MxlSheetDefinition {
  readonly rows: readonly MxlSheetRowDefinition[];
}

export interface MxlCompileOptions {
  readonly outputPath: string;
  readonly definition: MxlDefinition;
}

export interface MxlCompileResult {
  readonly templatePath: string;
  readonly changedFiles: readonly string[];
  readonly rows: number;
  readonly columns: number;
  readonly areas: readonly string[];
}

export interface MxlInfoOptions {
  readonly templatePath: string;
  readonly withText?: boolean;
  readonly maxParams?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MxlInfoResult {
  readonly templatePath: string;
  readonly name: string;
  readonly rows: number;
  readonly columns: number;
  readonly areas: readonly MxlAreaInfo[];
  readonly outsideParams: readonly string[];
  readonly mergeCount: number;
  readonly drawingCount: number;
  readonly lines: readonly string[];
}

export interface MxlAreaInfo {
  readonly name: string;
  readonly type: string;
  readonly beginRow: number;
  readonly endRow: number;
  readonly beginCol: number;
  readonly endCol: number;
  readonly params: readonly string[];
  readonly details: readonly string[];
  readonly texts: readonly string[];
  readonly templates: readonly string[];
}

export interface MxlValidationOptions {
  readonly templatePath: string;
  readonly detailed?: boolean;
  readonly maxErrors?: number;
}

export interface MxlValidationIssue {
  readonly severity: 'error' | 'warning' | 'ok';
  readonly message: string;
}

export interface MxlValidationResult {
  readonly templatePath: string;
  readonly errors: number;
  readonly warnings: number;
  readonly checks: number;
  readonly issues: readonly MxlValidationIssue[];
  readonly lines: readonly string[];
}
