import * as assert from 'assert';
import { createServer } from 'http';
import { setTimeout as delay } from 'timers/promises';
import { jiraBaseUrl, searchJiraIssues, type JiraSource } from '../../infra/bslTemplates/JiraIssueSearch';
import { JiraIssueService, type JiraIssueState } from '../../infra/bslTemplates/JiraIssueService';

const source: JiraSource = {
  id: 'team', name: 'Команда', kind: 'cloud', email: 'dev@example.com',
  baseUrl: 'http://127.0.0.1', jql: 'project = TEAM', ttlMinutes: 5,
  timeoutSeconds: 2, autoRefresh: false,
};

suite('Шаблоны BSL — Jira', () => {
  test('отклоняет сетевой HTTP до запроса с токеном', async () => {
    const signal = new AbortController().signal;
    await assert.rejects(searchJiraIssues({ ...source, baseUrl: 'http://jira.example.com' }, 'secret', signal),
      /требуется HTTPS/);
    assert.strictEqual(jiraBaseUrl('http://[::1]:8080/jira').hostname, '[::1]');
  });

  test('запрашивает страницы Cloud и объединяет повторяющиеся задачи', async () => {
    const requests: { url: string | undefined; auth: string | undefined; data: string }[] = [];
    const server = createServer((request, response) => {
      let data = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { data += chunk; });
      request.on('end', () => {
        requests.push({ url: request.url, auth: request.headers.authorization, data });
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(requests.length === 1
          ? { issues: [{ key: 'TEAM-1', fields: { summary: 'Первая' } }], nextPageToken: 'next' }
          : { issues: [null, { key: '' }, { key: 'TEAM-1', fields: { summary: 'Повтор' } }, { key: 'TEAM-2' }], isLast: true }));
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const issues = await searchJiraIssues({ ...source, baseUrl: `http://127.0.0.1:${String(address.port)}/jira` }, 'token', new AbortController().signal);
      assert.deepStrictEqual(issues, [{ key: 'TEAM-1', summary: 'Первая' }, { key: 'TEAM-2', summary: '' }]);
      assert.strictEqual(requests[0].url, '/jira/rest/api/3/search/jql');
      assert.strictEqual(requests[0].auth, 'Basic ' + Buffer.from('dev@example.com:token').toString('base64'));
      assert.strictEqual((JSON.parse(requests[1].data) as { nextPageToken: string }).nextPageToken, 'next');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('Data Center использует Bearer и не пересылает токен при перенаправлении', async () => {
    const requests: (string | undefined)[] = [];
    let responseKind: 'ok' | 'redirect' | 'invalid' | 'no-total' = 'ok';
    const server = createServer((request, response) => {
      requests.push(request.headers.authorization);
      assert.strictEqual(request.url, '/rest/api/2/search');
      if (responseKind === 'redirect') {
        response.writeHead(302, { location: 'http://127.0.0.1:9/private' });
        response.end();
      } else if (responseKind === 'invalid') {
        response.end('{}');
      } else if (responseKind === 'no-total') {
        response.end(JSON.stringify({ issues: requests.length === 4 ? [{ key: 'DC-1' }] : [] }));
      } else {
        response.end(JSON.stringify({ total: 1, issues: [{ key: 'DC-1', fields: { summary: 'Смена\nстроки' } }] }));
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const dataCenter: JiraSource = { ...source, kind: 'dataCenter', baseUrl: `http://127.0.0.1:${String(address.port)}` };
      const signal = new AbortController().signal;
      assert.deepStrictEqual(await searchJiraIssues(dataCenter, 'secret', signal), [{ key: 'DC-1', summary: 'Смена строки' }]);
      responseKind = 'redirect';
      await assert.rejects(searchJiraIssues(dataCenter, 'secret', signal), /HTTP 302/);
      responseKind = 'invalid';
      await assert.rejects(searchJiraIssues(dataCenter, 'secret', signal), /неизвестном формате/);
      responseKind = 'no-total';
      assert.deepStrictEqual(await searchJiraIssues(dataCenter, 'secret', signal), [{ key: 'DC-1', summary: '' }]);
      assert.deepStrictEqual(requests, Array<string>(5).fill('Bearer secret'));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('отмена одного ожидающего оставляет общий запрос доступным для второго', async () => {
    let finish!: (value: readonly { key: string; summary: string }[]) => void;
    const search = new Promise<readonly { key: string; summary: string }[]>(resolve => { finish = resolve; });
    const service = new JiraIssueService(() => Promise.resolve('secret'), undefined, () => search);
    service.setSources([source]);
    try {
      const first = new AbortController();
      const cancelled = service.list(source.id, { force: false, signal: first.signal });
      const waiting = service.list(source.id, { force: false, signal: new AbortController().signal });
      await Promise.resolve();
      first.abort();
      await assert.rejects(cancelled, /отменён|abort/i);
      finish([{ key: 'TEAM-1', summary: 'Первая' }]);
      assert.strictEqual((await waiting).status, 'fresh');
    } finally {
      service.dispose();
    }
  });

  test('объединяет параллельные запросы и показывает причину устаревания', async () => {
    let calls = 0;
    const service = new JiraIssueService(() => Promise.resolve('token'), undefined, () => {
      if (++calls > 1) {
        return Promise.reject(new Error('Временная ошибка'));
      }
      return Promise.resolve([{ key: 'TEAM-1', summary: 'Описание' }]);
    });
    try {
      service.setSources([source]);
      const options = { force: false, signal: new AbortController().signal };
      await Promise.all([service.list(source.id, options), service.list(source.id, options)]);
      assert.strictEqual(calls, 1);
      await service.rememberIssue(source.id, 'TEAM-1');
      const stale = await service.list(source.id, { ...options, force: true });
      assert.strictEqual(stale.status, 'stale');
      assert.strictEqual(stale.reason, 'Временная ошибка');
      assert.strictEqual(stale.lastKey, 'TEAM-1');
      service.setSources([{ ...source, jql: 'project = OTHER' }]);
      await assert.rejects(service.list(source.id, options), /Временная ошибка/);
    } finally {
      service.dispose();
    }
  });

  test('сохраняет бессрочный кэш между сеансами и перечитывает список после смены токена', async () => {
    const stored = new Map<string, unknown>();
    const state: JiraIssueState = {
      get: <T>(key: string, fallback: T): T => (stored.get(key) as T | undefined) ?? fallback,
      update(key, value) {
        stored.set(key, value);
        return Promise.resolve();
      }
    };
    const permanent = { ...source, ttlMinutes: -1 };
    const fullSource = { ...permanent };
    let token = 'first';
    const options = { force: false, signal: new AbortController().signal };
    const first = new JiraIssueService(() => Promise.resolve(token), state, () => Promise.resolve([{ key: 'TEAM-1', summary: '' }]));
    const second = new JiraIssueService(() => Promise.resolve(token), state, () => Promise.resolve([{ key: 'TEAM-2', summary: '' }]));
    try {
      first.setSources([permanent]);
      first.setSources([fullSource]);
      await first.list(source.id, options);
      await first.rememberIssue(source.id, 'TEAM-1');
      second.setSources([permanent]);
      const restored = await second.list(source.id, options);
      assert.strictEqual(restored.issues[0].key, 'TEAM-1');
      assert.strictEqual(restored.lastKey, 'TEAM-1');
      assert.strictEqual((await second.list(source.id, options)).issues[0].key, 'TEAM-1');
      token = 'second';
      second.credentialsChanged(source.id);
      assert.strictEqual((await second.list(source.id, options)).issues[0].key, 'TEAM-2');
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  test('проверяет состояние источника, пока читается токен', async () => {
    const service = new JiraIssueService(() => Promise.resolve(undefined));
    const options = { force: false, signal: new AbortController().signal };
    try {
      await assert.rejects(service.list(source.id, options), /Настройте источник/);
      service.setSources([source]);
      await assert.rejects(service.list(source.id, options), /Укажите токен/);
      const old = service.list(source.id, options);
      service.credentialsChanged(source.id);
      await assert.rejects(old, /Настройки Jira изменились/);
    } finally {
      service.dispose();
    }
    await assert.rejects(service.list(source.id, options), /остановлен/);
    assert.throws(() => jiraBaseUrl('https://user:password@jira.example.com'), /без логина/);
  });

  test('обновляет разрешённый источник в фоне и приостанавливает опрос после часа простоя', async () => {
    let time = 0;
    const calls: string[] = [];
    let firstRequest!: () => void;
    const first = new Promise<void>(resolve => { firstRequest = resolve; });
    const service = new JiraIssueService(() => Promise.resolve('token'), undefined, current => {
      calls.push(current.id);
      firstRequest();
      return Promise.resolve([]);
    }, { now: () => time, intervalMs: 5 });
    try {
      service.setSources([
        { ...source, autoRefresh: true },
        { ...source, id: 'without-cache', autoRefresh: true, ttlMinutes: 0 },
      ]);
      await first;
      assert.deepStrictEqual(calls, ['team']);
      time = 61 * 60_000;
      await delay(25);
      assert.deepStrictEqual(calls, ['team']);
    } finally {
      service.dispose();
    }
  });

  test('отмена настройки источника прерывает запрос без возврата к кэшу старого подключения', async () => {
    let active!: () => void;
    const started = new Promise<void>(resolve => { active = resolve; });
    let attempts = 0;
    const service = new JiraIssueService(() => Promise.resolve('token'), undefined, (_source, _token, signal) => {
      if (++attempts === 1) {
        return Promise.resolve([{ key: 'OLD-1', summary: '' }]);
      }
      return new Promise(resolve => {
        signal.addEventListener('abort', () => resolve([]), { once: true });
        active();
      });
    });
    service.setSources([source]);
    const signal = new AbortController().signal;
    try {
      await service.list(source.id, { force: false, signal });
      assert.strictEqual((await service.list(source.id, { force: false, signal })).issues[0].key, 'OLD-1');
      const request = service.list(source.id, { force: true, signal });
      await started;
      service.dispose();
      await assert.rejects(request, /abort/i);
    } finally {
      service.dispose();
    }
  });

  test('старый запрос не вытесняет список после смены источника, новый запрос ограничен таймаутом', async () => {
    let receiveRequest!: (signal: AbortSignal) => void;
    const requestStarted = new Promise<AbortSignal>(resolve => { receiveRequest = resolve; });
    const service = new JiraIssueService(() => Promise.resolve('token'), undefined, (_source, _token, signal) =>
      new Promise(resolve => {
        receiveRequest(signal);
        signal.addEventListener('abort', () => resolve([]), { once: true });
      })
    );
    try {
      service.setSources([source]);
      const options = { force: false, signal: new AbortController().signal };
      const previous = service.list(source.id, options);
      const previousSignal = await requestStarted;
      service.setSources([{ ...source, timeoutSeconds: 0.01, jql: 'project = OTHER' }]);
      assert.ok(previousSignal.aborted);
      await assert.rejects(previous, /abort/i);
      await assert.rejects(service.list(source.id, options), /таймаут запроса Jira/);
    } finally {
      service.dispose();
    }
  });

  test('новый токен прерывает общий запрос со старым токеном', async () => {
    let token = 'old';
    let started!: (signal: AbortSignal) => void;
    const requestStarted = new Promise<AbortSignal>(resolve => { started = resolve; });
    const service = new JiraIssueService(() => Promise.resolve(token), undefined, (_source, usedToken, signal) =>
      usedToken === 'old'
        ? new Promise(resolve => {
          signal.addEventListener('abort', () => resolve([]), { once: true });
          started(signal);
        })
        : Promise.resolve([{ key: 'NEW-1', summary: '' }])
    );
    service.setSources([source]);
    try {
      const options = { force: false, signal: new AbortController().signal };
      const old = service.list(source.id, options);
      const oldCancelled = assert.rejects(old, /abort/i);
      const oldSignal = await requestStarted;
      token = 'new';
      const current = await service.list(source.id, options);
      assert.deepStrictEqual(current.issues, [{ key: 'NEW-1', summary: '' }]);
      assert.ok(oldSignal.aborted);
      await oldCancelled;
    } finally {
      service.dispose();
    }
  });

  test('неформатированный отказ внешнего клиента сохраняет пригодный кэш с общей диагностикой', async () => {
    const remoteAbort = AbortSignal.abort('Ошибка транспорта без объекта Error');
    let calls = 0;
    const service = new JiraIssueService(() => Promise.resolve('token'), undefined, () => Promise.resolve().then(() => {
      if (++calls > 1) {
        remoteAbort.throwIfAborted();
      }
      return [{ key: 'TEAM-1', summary: '' }];
    }));
    try {
      service.setSources([source]);
      const signal = new AbortController().signal;
      await service.list(source.id, { force: false, signal });
      const result = await service.list(source.id, { force: true, signal });
      assert.strictEqual(result.status, 'stale');
      assert.strictEqual(result.reason, 'Ошибка Jira');
    } finally {
      service.dispose();
    }
  });
});
