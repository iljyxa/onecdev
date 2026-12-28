import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'child_process';
import {
  exeSuffix,
  prepareDebugBase,
  processGroupAlive,
  resolvePlatformLayout,
  sessionTreeAlive,
  sourceSnapshot,
  stopProcessGroup,
  waitUntil,
  windows,
  type PlatformLayout,
} from './support/oneCStand';

// Opt-in: внешний адаптер и каталог установленной платформы. База каждый раз
// создаётся из фиксированной выгрузки во временном каталоге.
const adapter = process.env.ONEC_DEBUG_ADAPTER;
const platform = process.env.ONEC_DEBUG_PLATFORM;

interface DapMessage {
  type: string;
  request_seq?: number;
  command?: string;
  event?: string;
  success?: boolean;
  message?: string;
  body?: unknown;
}

class DapClient {
  private seq = 0;
  private buffer = Buffer.alloc(0);
  private readonly received: DapMessage[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private failure?: Error;

  constructor(executable: string, private readonly isolatedBase?: string) {
    this.child = spawn(executable, [], {
      cwd: path.dirname(executable),
      detached: !windows,
      windowsHide: true,
    });
    if (process.env.ONEC_DEBUG_TRACE === '1') {
      this.child.stderr.pipe(process.stderr);
    } else {
      this.child.stderr.resume();
    }
    this.child.on('error', error => { this.failure = error; });
    this.child.on('exit', (code, signal) => {
      this.failure = new Error(`Адаптер завершился: ${String(code ?? signal)}`);
    });
    this.child.stdout.on('data', (data: Buffer) => {
      try {
        this.read(data);
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
      }
    });
  }

  private read(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const separator = this.buffer.indexOf('\r\n\r\n');
      if (separator < 0) { return; }
      const header = this.buffer.subarray(0, separator).toString('ascii');
      const length = Number(/^Content-Length:\s*(\d+)$/im.exec(header)?.[1]);
      assert.ok(Number.isInteger(length) && length > 0, `Повреждён заголовок DAP: ${header}`);
      const payload = separator + 4;
      if (this.buffer.length < payload + length) { return; }
      const message = JSON.parse(this.buffer.subarray(payload, payload + length).toString('utf8')) as DapMessage;
      this.received.push(message);
      if (process.env.ONEC_DEBUG_TRACE === '1' && message.event === 'output') {
        process.stderr.write(`${JSON.stringify(message.body)}\n`);
      }
      this.buffer = this.buffer.subarray(payload + length);
    }
  }

  private async wait(predicate: (message: DapMessage) => boolean, label: string): Promise<DapMessage> {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const index = this.received.findIndex(predicate);
      if (index >= 0) { return this.received.splice(index, 1)[0]; }
      if (this.failure) { throw this.failure; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const events = this.received.map(message => message.event ?? message.command);
    throw new Error(`Нет DAP ${label}; получено: ${events.join(', ')}`);
  }

  event<T>(event: string): Promise<T> {
    return this.wait(message => message.type === 'event' && message.event === event, event)
      .then(message => message.body as T);
  }

  async request<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const seq = ++this.seq;
    const payload = Buffer.from(JSON.stringify({ seq, type: 'request', command, arguments: args }));
    this.child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${String(payload.length)}\r\n\r\n`), payload]));
    const response = await this.wait(message => message.type === 'response' && message.request_seq === seq, command);
    assert.ok(response.success, `${command}: ${response.message ?? 'ошибка'}`);
    return response.body as T;
  }

  async close(): Promise<boolean> {
    let clean = false;
    try {
      if (!this.failure) { await this.request('disconnect'); }
      this.child.stdin.end();
      clean = await waitUntil(() => !sessionTreeAlive(this.child, this.isolatedBase), 5000);
    } finally {
      // Группа/дерево выделены только для этой пробы и её изолированной ИБ.
      // При отказе протокола остановим также оставшиеся клиент и dbgs.
      if (!clean) { stopProcessGroup(this.child, this.isolatedBase); }
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }
    return clean;
  }
}

interface StackFrame {
  id: number;
  line: number;
  source?: { path?: string };
}
interface Variable {
  name: string;
  value: string;
  variablesReference: number;
}

function variableNamed(variables: Variable[], name: string): Variable | undefined {
  // v0.4.1 добавляет тип к имени DAP-переменной даже при отдельном поле type.
  return variables.find(variable => variable.name.toLowerCase() === name.toLowerCase()
    || variable.name.toLowerCase().startsWith(`${name.toLowerCase()} (`));
}

async function startSession(dap: DapClient, request: 'launch' | 'attach', args: Record<string, unknown>, setup: () => Promise<void>): Promise<void> {
  const capabilities = await dap.request<{ supportsConfigurationDoneRequest?: boolean }>('initialize', {
    adapterID: 'onecdev', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path',
  });
  const started = dap.request(request, { request, ...args });
  const initialized = dap.event('initialized');
  await Promise.race([initialized, started.then(() => initialized)]);
  await setup();
  if (capabilities.supportsConfigurationDoneRequest) { await dap.request('configurationDone'); }
  await started;
}

async function setBreakpoints(dap: DapClient, source: string, lines: number[]): Promise<void> {
  const result = await dap.request<{ breakpoints: { verified: boolean; line: number }[] }>('setBreakpoints', {
    source: { path: source }, breakpoints: lines.map(line => ({ line })),
  });
  assert.deepStrictEqual(result.breakpoints.map(breakpoint => [breakpoint.verified, breakpoint.line]),
    lines.map(line => [true, line]));
}

function sameSourcePath(actual: string | undefined, expected: string): boolean {
  if (!actual) { return false; }
  const normalize = (value: string): string => windows ? value.toLowerCase() : value;
  if (normalize(path.resolve(actual)) === normalize(path.resolve(expected))) { return true; }
  try {
    return normalize(fs.realpathSync.native(actual)) === normalize(fs.realpathSync.native(expected));
  } catch {
    // Путь мог быть ещё не создан — сравнение выше уже исключило совпадение.
    return false;
  }
}

async function stopAt(dap: DapClient, source: string, line: number): Promise<{ threadId: number; frame: StackFrame }> {
  const { threadId } = await dap.event<{ threadId: number }>('stopped');
  const { threads } = await dap.request<{ threads: { id: number }[] }>('threads');
  assert.ok(threads.some(thread => thread.id === threadId));
  const { stackFrames } = await dap.request<{ stackFrames: StackFrame[] }>('stackTrace', { threadId });
  const frame = stackFrames[0];
  assert.ok(frame);
  assert.ok(sameSourcePath(frame.source?.path, source),
    `Ожидался источник ${source}, получен ${frame.source?.path ?? 'без пути'}`);
  assert.strictEqual(frame.line, line);
  return { threadId, frame };
}

async function checkNestedValue(dap: DapClient, frame: StackFrame): Promise<void> {
  const { scopes } = await dap.request<{ scopes: { variablesReference: number }[] }>('scopes', { frameId: frame.id });
  async function variables(variablesReference: number): Promise<Variable[]> {
    return (await dap.request<{ variables: Variable[] }>('variables', { variablesReference })).variables;
  }
  const locals = (await Promise.all(scopes.map(scope => variables(scope.variablesReference)))).flat();
  const cyrillic = variableNamed(locals, 'Слово');
  assert.ok(cyrillic?.value.includes('Кириллица'));
  const result = variableNamed(locals, 'Result');
  assert.ok(result?.variablesReference, `Нет раскрываемой переменной Result: ${JSON.stringify(locals.map(variable => ({ name: variable.name, reference: variable.variablesReference })))}`);
  const nested = variableNamed(await variables(result.variablesReference), 'Nested');
  assert.ok(nested?.variablesReference);
  const value = variableNamed(await variables(nested.variablesReference), 'Value');
  assert.strictEqual(value?.value, '42');
}

suite('Реальный DAP OnecDebugAdapter', function () {
  this.timeout(180000);
  let stand: string | undefined;
  let layout: PlatformLayout;
  let base: string;
  let sources: string;
  let app: string;
  let common: string;
  let snapshot: Record<string, string>;

  suiteSetup(function () {
    if (!adapter || !platform) { this.skip(); return; }
    layout = resolvePlatformLayout(platform);
    const designer = path.join(layout.bin, `1cv8${exeSuffix}`);
    assert.ok(fs.existsSync(designer), `Нет исполняемого файла платформы: ${designer}`);
    // Канонический длинный путь: платформа на Windows возвращает его же, а не 8.3-имя.
    stand = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-debug-probe-')));
    ({ base, sources } = prepareDebugBase(layout.bin, stand));
    app = path.join(sources, 'Ext', 'ManagedApplicationModule.bsl');
    common = path.join(sources, 'CommonModules', 'Проверка', 'Ext', 'Module.bsl');
    snapshot = sourceSnapshot(sources);
  });

  suiteTeardown(() => {
    if (stand) { fs.rmSync(stand, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  async function withSession(probe: (dap: DapClient) => Promise<void>): Promise<void> {
    assert.ok(adapter && platform);
    const dap = new DapClient(adapter, base);
    let clean: boolean;
    try {
      await startSession(dap, 'launch', {
        connectionString: `/F${base}`, rootProject: sources,
        platformPath: layout.platformPath, platformVersion: layout.platformVersion,
        debugServerHost: '127.0.0.1', autoAttachTypes: ['ManagedClient', 'Server'],
        trace: process.env.ONEC_DEBUG_TRACE === '1',
      }, async () => {
        await setBreakpoints(dap, app, [2]);
        await setBreakpoints(dap, common, [5, 7]);
        await dap.request('setExceptionBreakpoints', { filters: ['all'], filterOptions: [{ filterId: 'all' }] });
      });
      await probe(dap);
    } finally {
      clean = await dap.close();
      assert.deepStrictEqual(sourceSnapshot(sources), snapshot, 'Адаптер изменил исходники');
    }
    assert.ok(clean, 'После disconnect остались процессы сессии');
  }

  test('запуск и повторный запуск, точки, стек, вложенные переменные, продолжение', async () => {
    for (let session = 0; session < 2; session++) {
      await withSession(async dap => {
        const first = await stopAt(dap, app, 2);
        await dap.request('continue', { threadId: first.threadId });
        const stopped = await stopAt(dap, common, 5);
        await checkNestedValue(dap, stopped.frame);
        await setBreakpoints(dap, common, []);
        await setBreakpoints(dap, common, [7]);
        await dap.request('continue', { threadId: stopped.threadId });
        await stopAt(dap, common, 7);
      });
    }
  });

  for (const command of ['stepIn', 'next', 'stepOut'] as const) {
    test(`шаг ${command}: остановка на нужной строке и подтверждение DAP`, async () => {
      await withSession(async dap => {
        let stopped = await stopAt(dap, app, 2);
        if (command !== 'stepIn') {
          await dap.request('continue', { threadId: stopped.threadId });
          stopped = await stopAt(dap, common, 5);
        }
        await setBreakpoints(dap, common, []);
        // При быстром шаге stopped может прийти до ответа. Пропущенный ответ
        // является ошибкой DAP, даже если операция на платформе состоялась.
        const response = dap.request(command, { threadId: stopped.threadId });
        const nextSource = command === 'stepOut' ? app : common;
        const nextLine = command === 'next' ? 6 : 2;
        await Promise.all([response, stopAt(dap, nextSource, nextLine)]);
      });
    });
  }

  if (process.env.ONEC_DEBUG_ATTACH_PROBE === '1') {
    test('подключение к уже запущенному клиенту без завершения чужих процессов', async () => {
      assert.ok(adapter && platform && stand);
      const notify = path.join(stand, 'dbgs-notify');
      const server = spawn(path.join(layout.bin, `dbgs${exeSuffix}`), ['--addr=127.0.0.1', '--portRange=45150:45159', `--ownerPID=${String(process.pid)}`, `--notify=${notify}`], {
        detached: !windows, windowsHide: true, stdio: 'ignore',
      });
      let client: ChildProcess | undefined;
      try {
        assert.ok(await waitUntil(() => fs.existsSync(notify) && fs.statSync(notify).size > 0), 'dbgs не сообщил порт');
        const port = Number(fs.readFileSync(notify, 'utf16le').split(':')[1]);
        assert.ok(port >= 45150 && port <= 45159);
        client = spawn(path.join(layout.bin, `1cv8c${exeSuffix}`), [`/F${base}`, '/TCOMP', '-SDC', '/DisableStartupMessages', '/DisplayPerformance', '/TechnicalSpecialistMode', '/DEBUG', '-http', '-attach', '/DEBUGGERURL', `http://127.0.0.1:${String(port)}`, '/O', 'Normal'], {
          detached: !windows, windowsHide: true, stdio: 'ignore',
        });
        const dap = new DapClient(adapter);
        try {
          await startSession(dap, 'attach', {
            connectionString: `/F${base}`, rootProject: sources, debugServerHost: '127.0.0.1', debugServerPort: port, autoAttachTypes: [],
            trace: process.env.ONEC_DEBUG_TRACE === '1',
          }, () => Promise.resolve());
          let targets: { Id: string; Seance: string; Type: string }[] = [];
          const deadline = Date.now() + 20000;
          while (!targets.length && Date.now() < deadline) {
            const { Items } = await dap.request<{ Items: typeof targets }>('DebugTargetsRequest');
            targets = Items.filter(item => item.Type === 'Тонкий клиент');
            if (!targets.length) { await new Promise(resolve => setTimeout(resolve, 200)); }
          }
          assert.strictEqual(targets.length, 1, 'Нужен единственный изолированный клиент');
          await dap.request('AttachDebugTargetRequest', { Id: targets[0].Id });
          const { threads } = await dap.request<{ threads: { id: number }[] }>('threads');
          assert.strictEqual(threads.length, 1);
        } finally {
          assert.ok(await dap.close(), 'Адаптер attach не завершился');
        }
        assert.ok(processGroupAlive(client), 'Подключение завершило чужой клиент');
        assert.ok(processGroupAlive(server), 'Подключение завершило чужой dbgs');
        assert.deepStrictEqual(sourceSnapshot(sources), snapshot);
      } finally {
        if (client) { stopProcessGroup(client); }
        stopProcessGroup(server);
      }
    });
  }
});
