import type { Checked, TemplateDiagnostic, TemplateEntry } from '../../domain/bslTemplates/TemplateModel';

export interface CatalogFile { version: 1; templates: readonly TemplateEntry[] }
export interface CatalogParseResult { file: CatalogFile; diagnostics: readonly TemplateDiagnostic[] }

export function parseCatalog(content: string): Checked<CatalogParseResult> {
  let payload: unknown;
  try {
    payload = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, diagnostics: [{ code: 'catalog-json', message: 'Некорректный JSON каталога шаблонов' }] };
  }
  if (!isObject(payload) || payload.version !== 1 || !Array.isArray(payload.templates)) {
    return { ok: false, diagnostics: [{ code: 'catalog-version', message: 'Ожидался каталог версии 1 с массивом templates' }] };
  }
  const diagnostics: TemplateDiagnostic[] = [];
  const templates: TemplateEntry[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of payload.templates as unknown[]) {
    if (isObject(item) && typeof item.id === 'string') {
      if (seen.has(item.id)) {
        duplicates.add(item.id);
      }
      seen.add(item.id);
    }
  }
  for (const item of payload.templates as unknown[]) {
    const templateId = isObject(item) && typeof item.id === 'string' ? item.id : undefined;
    if (templateId && duplicates.has(templateId)) {
      diagnostics.push({ code: 'catalog-duplicate-id', message: 'Повторяющийся ID шаблона: ' + templateId, templateId });
    } else if (isEntry(item)) {
      templates.push(item);
    } else {
      diagnostics.push({ code: 'catalog-entry', message: 'Некорректная запись шаблона', templateId });
    }
  }
  return { ok: true, value: { file: { version: 1, templates }, diagnostics } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTextOrList(value: unknown): boolean {
  return typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'));
}

function isEntry(value: unknown): value is TemplateEntry {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id.trim()) {
    return false;
  }
  if (value.enabled === false) {
    return true;
  }
  const { enabled, name, mode, description, prefix, body, jiraSource, showInPicker, fields } = value;
  return (enabled === undefined || enabled === true)
    && typeof name === 'string' && Boolean(name.trim())
    && (mode === 'insert' || mode === 'surround')
    && isTextOrList(body)
    && (description === undefined || typeof description === 'string')
    && (prefix === undefined || isTextOrList(prefix))
    && (jiraSource === undefined || typeof jiraSource === 'string')
    && (showInPicker === undefined || typeof showInPicker === 'boolean')
    && (fields === undefined || (isObject(fields) && Object.values(fields).every(isField)));
}

function isField(value: unknown): boolean {
  return isObject(value)
    && typeof value.label === 'string'
    && (value.default === undefined || typeof value.default === 'string')
    && (value.kind === undefined || value.kind === 'tab' || value.kind === 'input');
}
