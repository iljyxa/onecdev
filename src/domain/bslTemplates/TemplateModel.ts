export type TemplateMode = 'insert' | 'surround';
export interface TemplateField { label: string; default?: string; kind?: 'tab' | 'input' }
export interface ActiveTemplateEntry {
  id: string;
  name: string;
  description?: string;
  prefix?: string | readonly string[];
  body: string | readonly string[];
  mode: TemplateMode;
  fields?: Readonly<Record<string, TemplateField>>;
  jiraSource?: string;
  showInPicker?: boolean;
  enabled?: true;
}
export type TemplateEntry = ActiveTemplateEntry | { id: string; enabled: false };
export interface TemplateDiagnostic {
  code: string;
  message: string;
  templateId?: string;
  offset?: number;
  length?: number;
}
export type Checked<T> =
  | { ok: true; value: T }
  | { ok: false; diagnostics: readonly TemplateDiagnostic[] };

export interface TemplateIssue { key: string; summary: string }
export interface TemplateLayoutContext {
  eol: '\n' | '\r\n';
  baseIndent: string;
  tabSize: number;
  insertSpaces: boolean;
}
export interface RenderContext {
  author?: string;
  now: Date;
  fileBaseName?: string;
  selection?: string;
  issue?: TemplateIssue;
  inputs: Readonly<Record<string, string>>;
  layout: TemplateLayoutContext;
}
export type RenderSegment =
  | { kind: 'text'; value: string }
  | { kind: 'tabStop'; index: number; initialValue?: string };
export interface RenderedTemplate { segments: readonly RenderSegment[]; previewText: string }
