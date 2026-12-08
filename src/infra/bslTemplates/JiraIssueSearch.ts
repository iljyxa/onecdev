export type JiraSource = {
  id: string;
  name: string;
  baseUrl: string;
  jql: string;
  ttlMinutes: number;
  timeoutSeconds: number;
  autoRefresh: boolean;
} & ({ kind: 'cloud'; email: string } | { kind: 'dataCenter' });

export interface JiraIssue {
  key: string;
  summary: string;
}

const ISSUE_LIMIT = 100;
const PAGE_SIZE = 50;
const PAGE_LIMIT = 10;

export function jiraBaseUrl(value: string): URL {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Укажите базовый HTTP(S)-адрес Jira без логина, параметров и фрагмента');
  }
  if (url.protocol === 'http:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Для сетевого адреса Jira требуется HTTPS');
  }
  return url;
}

function readPage(value: unknown): {
  issues: unknown[];
  nextPageToken?: string;
  isLast: boolean;
  total?: number;
} {
  if (!value || typeof value !== 'object' || !('issues' in value) || !Array.isArray(value.issues)) {
    throw new Error('Jira вернула список задач в неизвестном формате');
  }
  return {
    issues: value.issues,
    nextPageToken: 'nextPageToken' in value && typeof value.nextPageToken === 'string' ? value.nextPageToken : undefined,
    isLast: 'isLast' in value && value.isLast === true,
    total: 'total' in value && typeof value.total === 'number' ? value.total : undefined,
  };
}

function readIssue(value: unknown): JiraIssue | undefined {
  if (!value || typeof value !== 'object' || !('key' in value) || typeof value.key !== 'string' || !value.key.trim()) {
    return undefined;
  }
  const fields = 'fields' in value ? value.fields : undefined;
  const summary = fields && typeof fields === 'object' && 'summary' in fields && typeof fields.summary === 'string'
    ? fields.summary : '';
  return { key: value.key.trim(), summary: summary.replace(/\p{Cc}+/gu, ' ').trim() };
}

export async function searchJiraIssues(source: JiraSource, token: string, signal: AbortSignal): Promise<readonly JiraIssue[]> {
  const url = jiraBaseUrl(source.baseUrl);
  const cloud = source.kind === 'cloud';
  url.pathname = url.pathname.replace(/\/+$/, '') + (cloud ? '/rest/api/3/search/jql' : '/rest/api/2/search');
  const authorization = source.kind === 'cloud'
    ? 'Basic ' + Buffer.from(`${source.email}:${token}`, 'utf8').toString('base64')
    : `Bearer ${token}`;
  const result = new Map<string, JiraIssue>();
  let startAt = 0;
  let nextPageToken: string | undefined;
  for (let index = 0; index < PAGE_LIMIT && result.size < ISSUE_LIMIT; index++) {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { authorization, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        jql: source.jql, maxResults: PAGE_SIZE, fields: ['summary'],
        ...(cloud ? { nextPageToken } : { startAt }),
      }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Jira вернула HTTP ${String(response.status)}`);
    }
    const page = readPage(await response.json());
    for (const rawIssue of page.issues) {
      const issue = readIssue(rawIssue);
      if (issue && !result.has(issue.key)) {
        result.set(issue.key, issue);
      }
    }
    startAt += page.issues.length;
    if (cloud) {
      if (page.isLast || !page.nextPageToken || page.nextPageToken === nextPageToken) {
        break;
      }
      nextPageToken = page.nextPageToken;
    } else if (page.issues.length === 0 || startAt >= (page.total ?? Number.POSITIVE_INFINITY)) {
      break;
    }
  }
  return Array.from(result.values()).slice(0, ISSUE_LIMIT);
}
