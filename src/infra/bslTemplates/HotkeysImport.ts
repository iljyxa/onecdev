import { createHash } from 'crypto';
import type { ActiveTemplateEntry } from '../../domain/bslTemplates/TemplateModel';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { jiraBaseUrl, type JiraSource } from './JiraIssueSearch';

export interface HotkeysImportReport {
  templates: ActiveTemplateEntry[];
  sources: JiraSource[];
  shortcuts: { key: string; command: string; args: { id: string } }[];
  skipped: string[];
}

function readRecords(text: string | undefined, filename: string): unknown[] {
  if (text === undefined) {
    return [];
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${filename}: некорректный JSON`);
  }
  if (!Array.isArray(value)) {throw new Error(`${filename}: ожидался массив записей`);}
  return value;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function idFor(name: string): string {
  return 'hotkeys-' + createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 20);
}

function numberOption(value: unknown, fallback: number, minimum: number): number {
  const numeric = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isInteger(numeric) && numeric >= minimum ? numeric : fallback;
}

function escapeLegacyBody(value: string): string {
  const tags = /(\{\s*(?:@|[a-z_])(?:[^{}"'\\]|\\.|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\})/gi;
  return value.split(tags).map((part, index) => index % 2 ? part : part.replace(/\\/g, '\\\\').replace(/\$/g, '\\$')).join('');
}

function importSource(entry: Record<string, unknown>, id: string, name: string): JiraSource {
  const filter = new URL(typeof entry.url === 'string' ? entry.url : '');
  const jql = filter.searchParams.get('jql')?.trim();
  if (!jql || filter.username || filter.password) {
    throw new Error('В ссылке Jira отсутствует JQL или указан пароль');
  }
  const issuesPath = /^(.*?)\/issues(?:\/|$)/.exec(filter.pathname);
  const baseUrl = jiraBaseUrl(filter.origin + (issuesPath?.[1] ?? '')).href;
  return {
    id, name, kind: 'dataCenter', baseUrl, jql,
    ttlMinutes: numberOption(entry.ttl_minutes, 5, -1),
    timeoutSeconds: numberOption(entry.timeout_seconds, 2, 1),
    autoRefresh: entry.auto_refresh === true,
  };
}

export function prepareHotkeysImport(input: { comments?: string; jiraSources?: string }): HotkeysImportReport {
  const report: HotkeysImportReport = { templates: [], sources: [], shortcuts: [], skipped: [] };
  const names = new Set<string>();
  for (const [index, raw] of readRecords(input.comments, 'comments.json').entries()) {
    const entry = record(raw);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const original = typeof entry.template === 'string' ? entry.template : '';
    const label = name || `Шаблон №${String(index + 1)}`;
    const id = idFor(name);
    if (!name || !original.trim() || names.has(id)) {
      report.skipped.push(`${label}: отсутствует имя или тело либо имя повторяется`);
      continue;
    }
    names.add(id);
    if (/\{@llm\b/i.test(original)) {
      report.skipped.push(`${label}: директива {@llm} не поддерживается`);
      continue;
    }
    const template: ActiveTemplateEntry = {
      id, name, body: escapeLegacyBody(original),
      mode: /\{\s*text\s*(?:[|}])/.test(original) ? 'surround' : 'insert',
      prefix: name.replace(/[^\p{L}\p{N}_]+/gu, ''),
      showInPicker: entry.hidden !== true,
      jiraSource: typeof entry.source === 'string' && entry.source.trim()
        ? entry.source.trim()
        : /\{\s*issue_(?:key|summary)\s*\}/.test(original) ? 'jira' : undefined,
    };
    if (!template.prefix) {
      delete template.prefix;
    }
    const checked = compileTemplate(template);
    if (!checked.ok) {
      report.skipped.push(`${label}: ${checked.diagnostics.map(({ message }) => message).join('; ')}`);
      continue;
    }
    report.templates.push(template);
    if (typeof entry.hotkey === 'string' && entry.hotkey.trim()) {
      report.shortcuts.push({ key: entry.hotkey.trim(), command: 'onecdev.bslTemplates.run', args: { id } });
    }
  }

  names.clear();
  for (const [index, raw] of readRecords(input.jiraSources, 'jira_sources.json').entries()) {
    const entry = record(raw);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const id = idFor(name);
    if (!name || names.has(id)) {
      report.skipped.push(`${name || `Источник №${String(index + 1)}`}: отсутствует или повторяется имя источника`);
      continue;
    }
    names.add(id);
    try {
      report.sources.push(importSource(entry, id, name));
    } catch {
      report.skipped.push(`${name}: некорректная ссылка Jira с фильтром JQL`);
    }
  }
  return report;
}
