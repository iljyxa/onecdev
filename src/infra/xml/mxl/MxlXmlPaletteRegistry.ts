/**
 * Реестр палитр MXL (шрифты, линии, форматы): сохраняет прежние элементы
 * палитр и дописывает только новые/изменённые форматы.
 */
import { escapeXmlAttribute, escapeXmlText } from '../XmlUtils';
import type {
  MxlBorderWidth,
  MxlDefinition,
  MxlFontDefinition,
  MxlStyleDefinition,
} from '../../../domain/mxl/MxlModel';
import { deepEqual } from './MxlModelComparison';
import type { Patch } from './MxlXmlBlocks';
import type { MxlFormatPaletteEntry, MxlParsedSource, XmlBlock } from './MxlXmlParser';

interface FormatSlot {
  readonly kind: 'width' | 'height' | 'cell';
  readonly block?: XmlBlock;
  readonly styleName?: string;
  readonly fillType: string;
  width?: number;
  height?: number;
  style?: MxlStyleDefinition;
  readonly raw: string;
}

export class PaletteRegistry {
  private readonly eol: string;
  private readonly desiredStyles: Readonly<Record<string, MxlStyleDefinition>>;
  private readonly desiredStyleMap: ReadonlyMap<string, MxlStyleDefinition>;
  private readonly lineThicknesses: MxlBorderWidth[] = [];
  private readonly newLineRaws: string[] = [];
  private readonly fontNames: string[] = [];
  private readonly fontIndexes = new Map<string, number>();
  private readonly newFontRaws: string[] = [];
  private readonly formats: FormatSlot[] = [];
  private readonly newFormatRaws: string[] = [];
  private readonly patches: Patch[] = [];

  constructor(source: MxlParsedSource | undefined, desired: MxlDefinition) {
    this.eol = source?.lineEnding ?? '\n';
    this.desiredStyles = desired.styles ?? {};
    this.desiredStyleMap = new Map(Object.entries(this.desiredStyles));
    if (source === undefined) {
      this.initializeFreshFonts(desired);
      return;
    }
    this.initializeExistingPalettes(source, desired);
  }

  palettePatches(): readonly Patch[] {
    return this.patches;
  }

  newPaletteBlocks(): string[] {
    return [...this.newLineRaws, ...this.newFontRaws, ...this.newFormatRaws];
  }

  widthFormatIndex(width: number): number {
    const existing = this.formats.findIndex((format) => format.kind === 'width' && format.width === width);
    if (existing >= 0) {
      return existing + 1;
    }
    const index = this.formats.length + 1;
    const raw = formatWidthRaw(width, this.eol);
    this.formats.push({ kind: 'width', fillType: '', width, raw });
    this.newFormatRaws.push(raw);
    return index;
  }

  heightFormatIndex(height: number): number {
    const existing = this.formats.findIndex((format) => format.kind === 'height' && format.height === height);
    if (existing >= 0) {
      return existing + 1;
    }
    const index = this.formats.length + 1;
    const raw = formatHeightRaw(height, this.eol);
    this.formats.push({ kind: 'height', fillType: '', height, raw });
    this.newFormatRaws.push(raw);
    return index;
  }

  formatIndexForCell(styleName: string, fillType: string): number {
    const styleNameValue = styleName.length > 0 ? styleName : 'default';
    const style = this.desiredStyles[styleNameValue] ?? {};
    const existing = this.formats.findIndex((format) =>
      format.kind === 'cell' &&
      format.styleName === styleNameValue &&
      (format.fillType === fillType || format.fillType === ''));
    if (existing >= 0) {
      return existing + 1;
    }
    const index = this.formats.length + 1;
    const raw = this.cellFormatRaw(style, fillType);
    this.formats.push({ kind: 'cell', fillType, styleName: styleNameValue, style, raw });
    this.newFormatRaws.push(raw);
    return index;
  }

  private initializeFreshFonts(desired: MxlDefinition): void {
    const desiredFonts = desired.fonts ?? {};
    const entries = Object.entries(desiredFonts);
    const hasDefault = entries.some(([name]) => name === 'default');
    const ordered: [string, MxlFontDefinition][] = hasDefault
      ? entries
      : [['default', { face: 'Arial', size: 10 }], ...entries];
    for (const [name, definition] of ordered) {
      this.registerFont(name, generateFontRaw(definition));
    }
  }

  private initializeExistingPalettes(source: MxlParsedSource, desired: MxlDefinition): void {
    for (const line of source.lines) {
      this.lineThicknesses.push(line.thickness);
    }
    const desiredFonts = desired.fonts ?? {};
    const desiredFontMap = new Map(Object.entries(desiredFonts));
    for (const font of source.fonts) {
      this.fontNames.push(font.name);
      this.fontIndexes.set(font.name, font.index);
      const desiredFont = desiredFontMap.get(font.name);
      if (desiredFont !== undefined && !deepEqual(desiredFont, font.definition)) {
        const raw = generateFontRaw(desiredFont);
        this.patches.push({ start: font.block.start, end: font.block.end, text: raw });
      }
    }
    for (const [name, definition] of Object.entries(desiredFonts)) {
      if (!this.fontIndexes.has(name)) {
        this.registerFont(name, generateFontRaw(definition));
      }
    }
    for (const format of source.formats) {
      if (format.kind !== 'cell') {
        this.formats.push({
          kind: format.kind,
          ...(format.width !== undefined ? { width: format.width } : {}),
          ...(format.height !== undefined ? { height: format.height } : {}),
          block: format.block,
          fillType: '',
          raw: format.raw,
        });
        continue;
      }
      this.registerExistingCellFormat(format);
    }
  }

  private registerExistingCellFormat(format: MxlFormatPaletteEntry): void {
    const styleName = format.styleName;
    const desiredStyle = this.desiredStyleMap.get(styleName);
    let style = format.style;
    let raw = format.raw;
    if (desiredStyle !== undefined && !deepEqual(desiredStyle, style)) {
      style = desiredStyle;
      raw = this.cellFormatRaw(style, format.fillType);
      this.patches.push({ start: format.block.start, end: format.block.end, text: raw });
    }
    this.formats.push({
      kind: 'cell',
      block: format.block,
      styleName,
      fillType: format.fillType,
      style,
      raw,
    });
  }

  private registerFont(name: string, raw: string): void {
    const index = this.fontNames.length;
    this.fontNames.push(name);
    this.fontIndexes.set(name, index);
    this.newFontRaws.push(raw);
  }

  private fontIndex(name: string | undefined): number {
    if (name !== undefined) {
      const index = this.fontIndexes.get(name);
      if (index !== undefined) {
        return index;
      }
    }
    if (this.fontNames.length === 0) {
      this.registerFont('default', generateFontRaw({ face: 'Arial', size: 10 }));
    }
    return 0;
  }

  private lineIndex(thickness: MxlBorderWidth): number {
    const existing = this.lineThicknesses.indexOf(thickness);
    if (existing >= 0) {
      return existing;
    }
    const index = this.lineThicknesses.length;
    this.lineThicknesses.push(thickness);
    this.newLineRaws.push(generateLineRaw(thickness));
    return index;
  }

  private cellFormatRaw(style: MxlStyleDefinition, fillType: string): string {
    const parts = ['<format>', `\t<font>${String(this.fontIndex(style.font))}</font>`];
    if (style.border !== undefined && style.border !== 'none') {
      const sides = style.border.split(',').map((item) => item.trim());
      const line = style.borderWidth === 'thick' ? this.lineIndex('thick') : this.lineIndex('thin');
      for (const side of ['left', 'top', 'right', 'bottom'] as const) {
        if (sides.includes('all') || sides.includes(side)) {
          parts.push(`\t<${side}Border>${String(line)}</${side}Border>`);
        }
      }
    }
    if (style.align !== undefined) {
      parts.push(`\t<horizontalAlignment>${alignmentLabel(style.align)}</horizontalAlignment>`);
    }
    if (style.valign !== undefined) {
      parts.push(`\t<verticalAlignment>${valignLabel(style.valign)}</verticalAlignment>`);
    }
    if (style.wrap === true) {
      parts.push('\t<textPlacement>Wrap</textPlacement>');
    }
    if (style.color !== undefined) {
      parts.push(`\t<textColor>${escapeXmlText(style.color)}</textColor>`);
    }
    if (style.backColor !== undefined) {
      parts.push(`\t<backColor>${escapeXmlText(style.backColor)}</backColor>`);
    }
    if (fillType.length > 0) {
      parts.push(`\t<fillType>${fillType}</fillType>`);
    }
    if (style.format !== undefined) {
      parts.push(`\t<format><v8:item><v8:lang>ru</v8:lang><v8:content>${escapeXmlText(style.format)}</v8:content></v8:item></format>`);
    }
    parts.push('</format>');
    return parts.join(this.eol);
  }
}

function alignmentLabel(align: string): string {
  return align === 'center' ? 'Center' : align === 'right' ? 'Right' : 'Left';
}

function valignLabel(valign: string): string {
  return valign === 'center' ? 'Center' : valign === 'bottom' ? 'Bottom' : 'Top';
}

function generateFontRaw(font: MxlFontDefinition): string {
  return `<font faceName="${escapeXmlAttribute(font.face ?? 'Arial')}" height="${String(font.size ?? 10)}" bold="${String(font.bold === true)}" italic="${String(font.italic === true)}" underline="${String(font.underline === true)}" strikeout="${String(font.strikeout === true)}" kind="Absolute" scale="100"/>`;
}

function generateLineRaw(thickness: MxlBorderWidth): string {
  const width = thickness === 'thick' ? '2' : '1';
  return `<line width="${width}" gap="false"><v8ui:style xsi:type="v8ui:SpreadsheetDocumentCellLineType">Solid</v8ui:style></line>`;
}

function formatWidthRaw(width: number, eol: string): string {
  return `<format>${eol}\t<width>${String(width)}</width>${eol}</format>`;
}

function formatHeightRaw(height: number, eol: string): string {
  return `<format>${eol}\t<height>${String(height)}</height>${eol}</format>`;
}
