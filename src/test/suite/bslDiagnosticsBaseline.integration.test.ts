import * as assert from 'assert';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BslDiagnosticsBaselineService } from '../../infra/bsl/BslDiagnosticsBaselineService';
import {
  parseBaselineFile,
  parseBaselineManifest,
  parsePartitionObject,
} from '../../infra/bsl/BslDiagnosticsBaselineFormat';
import { BslAnalyzerConfigService } from '../../infra/environment/BslAnalyzerConfigService';
import { refreshBaselineDiagnostics } from '../../lsp/BslBaselineRefresh';
import {
  BSL_BASELINE_COMMAND_IDS,
  registerBslBaselineCommands,
  type BslBaselineCommandServices,
} from '../../ui/commands/bsl/BslBaselineCommands';

const SOURCE = [
  'Процедура Тест()',
  '    А = А;',
  '    Б = Б;',
  '    // bsl-analyzer:off NoSuchRule',
  'КонецПроцедуры',
  '',
].join('\n');

const CLEAN_SOURCE = [
  'Процедура Тест()',
  '    А = А;',
  'КонецПроцедуры',
  '',
].join('\n');

const PROTECTED_SOURCE = [
  'Процедура Тест()',
  '    А = А;',
  '    // bsl-analyzer:off',
  '    // bsl-analyzer:off NoSuchRule',
  'КонецПроцедуры',
  '',
].join('\n');

const EMOJI_SOURCE = [
  'Процедура Тест()',
  '    С = "😀"; А = А;',
  'КонецПроцедуры',
  '',
].join('\n');

/**
 * Официальный бинарник для интеграционной проверки: настройка/переменная окружения
 * ONECDEV_BSL_ANALYZER_BIN или PATH. Без него тесты пропускаются, а не падают.
 */
function findAnalyzerBinary(): string | undefined {
  const configured = vscode.workspace.getConfiguration('onecdev.bslAnalyzer').get<string>('path')?.trim();
  const candidates = [
    configured,
    process.env.ONECDEV_BSL_ANALYZER_BIN,
    process.env.BSL_ANALYZER_BIN,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const names = process.platform === 'win32'
    ? ['bsl-analyzer.exe', 'bsl-analyzer']
    : ['bsl-analyzer'];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (directory.length === 0) {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

class RawLspClient {
  private buffer = Buffer.alloc(0);
  private readonly messages: Record<string, unknown>[] = [];
  private readonly waiters: {
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly expectedFsPath: string;
  private nextRequestId = 100_000;

  constructor(
    binary: string,
    private readonly workdir: string,
    modulePath: string
  ) {
    this.expectedFsPath = path.resolve(modulePath);
    this.process = spawn(binary, ['lsp'], { cwd: workdir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.process.stderr.resume();
    this.process.stdin.on('error', () => undefined);
    this.process.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.processBuffer();
    });
  }

  private processBuffer(): void {
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        return;
      }
      const match = /Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('ascii'));
      assert.ok(match, 'LSP-ответ без Content-Length');
      const length = Number(match[1]);
      if (this.buffer.length < headerEnd + 4 + length) {
        return;
      }
      const message = JSON.parse(
        this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8')
      ) as Record<string, unknown>;
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      this.messages.push(message);
      if (typeof message.method === 'string' && message.id !== undefined) {
        this.send({
          jsonrpc: '2.0',
          id: message.id,
          result: message.method === 'workspace/configuration'
            ? ((message.params as { items?: unknown[] } | undefined)?.items ?? []).map(() => null)
            : null,
        });
      }
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    }
  }

  send(message: Record<string, unknown>): void {
    if (this.process.stdin.destroyed || this.process.exitCode !== null) {
      return;
    }
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.process.stdin.write(`Content-Length: ${String(body.length)}\r\n\r\n`);
    this.process.stdin.write(body);
  }

  /**
   * Лёгкий запрос documentSymbol: production-путь refreshBaselineDiagnostics
   * использует его как пробуждение event loop сервера для перечитывания baseline.
   */
  async sendDocumentSymbol(documentUri: string): Promise<void> {
    const id = this.nextRequestId++;
    this.send({
      jsonrpc: '2.0',
      id,
      method: 'textDocument/documentSymbol',
      params: { textDocument: { uri: documentUri } },
    });
    await this.waitFor((message) => message.id === id && message.method === undefined, 10_000);
  }

  messageCount(): number {
    return this.messages.length;
  }

  waitFor(
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs = 30_000,
    fromIndex = 0
  ): Promise<Record<string, unknown>> {
    const existing = this.messages.slice(fromIndex).find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) {
            this.waiters.splice(index, 1);
            reject(new Error('Таймаут ожидания LSP-сообщения bsl-analyzer'));
          }
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private isModuleUri(uri: unknown): boolean {
    if (typeof uri !== 'string') {
      return false;
    }
    const fsPath = path.resolve(vscode.Uri.parse(uri).fsPath);
    return process.platform === 'win32'
      ? fsPath.toLowerCase() === this.expectedFsPath.toLowerCase()
      : fsPath === this.expectedFsPath;
  }

  async waitForDiagnostics(
    predicate: (diagnostics: Record<string, unknown>[]) => boolean,
    timeoutMs = 30_000,
    fromIndex = 0
  ): Promise<Record<string, unknown>[]> {
    const message = await this.waitFor((item) => {
      if (item.method !== 'textDocument/publishDiagnostics') {
        return false;
      }
      const params = item.params as { uri?: unknown; diagnostics?: Record<string, unknown>[] } | undefined;
      return this.isModuleUri(params?.uri) && predicate(params?.diagnostics ?? []);
    }, timeoutMs, fromIndex);
    const params = message.params as { diagnostics: Record<string, unknown>[] };
    return params.diagnostics;
  }

  async open(modulePath: string): Promise<void> {
    const rootUri = vscode.Uri.file(this.workdir).toString();
    this.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        processId: process.pid,
        rootUri,
        capabilities: {
          workspace: {
            didChangeWatchedFiles: { dynamicRegistration: true },
            configuration: true,
          },
        },
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.workdir) }],
      },
    });
    await this.waitFor((message) => message.id === 1 && message.method === undefined);
    this.send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    const uri = vscode.Uri.file(modulePath).toString();
    this.send({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri,
          languageId: 'bsl',
          version: 1,
          text: fs.readFileSync(modulePath, 'utf8'),
        },
      },
    });
  }

  async close(): Promise<void> {
    try {
      this.send({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: null });
      await this.waitFor((message) => message.id === 2 && message.method === undefined, 5_000);
      this.send({ jsonrpc: '2.0', method: 'exit', params: null });
    } catch {
      // тест мог упасть до инициализации — процесс всё равно завершим
    } finally {
      if (this.process.exitCode === null) {
        this.process.kill();
      }
    }
  }
}

suite('Интеграция baseline bsl-analyzer', function () {
  this.timeout(180_000);
  const executable = findAnalyzerBinary() ?? '';
  const tempRoots: string[] = [];

  setup(function () {
    if (executable.length === 0) {
      this.skip();
    }
  });

  teardown(() => {
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  function createProject(config: string, source: string, clean = false): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-bsl-integration-'));
    tempRoots.push(root);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'Configuration.xml'), '<Configuration/>', 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), clean ? CLEAN_SOURCE : source, 'utf8');
    fs.writeFileSync(path.join(root, 'bsl-analyzer.toml'), config, 'utf8');
    return root;
  }

  function createService(root: string): BslDiagnosticsBaselineService {
    return new BslDiagnosticsBaselineService(
      root,
      { appendLine: () => undefined },
      {
        describeBinary: () => ({
          execPath: executable,
          custom: true,
          installedVersion: undefined,
        }),
      }
    );
  }

  function runCheck(root: string): { code: number; json: Record<string, unknown> } {
    const result = spawnSync(
      executable,
      ['diagnostics', 'baseline', 'check', '-s', '.', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 60_000 }
    );
    const text = result.stdout.trim();
    assert.ok(text.length > 0, `check не вернул JSON: ${result.stderr}`);
    return { code: result.status ?? 1, json: JSON.parse(text) as Record<string, unknown> };
  }

  function checkDiagnostics(root: string): Record<string, unknown>[] {
    const { json } = runCheck(root);
    return (json.diagnostics as Record<string, unknown>[] | undefined) ?? [];
  }

  /**
   * Запускает production-протокол обновления baseline и дожидается фактического
   * обновления диагностик. Native watcher может перепубликовать их раньше, поэтому
   * проверяется итоговое состояние после записи и протокольных запросов, а не
   * отсутствие публикаций до них.
   */
  async function refreshBaselineViaProtocol(
    lsp: RawLspClient,
    modulePath: string,
    fromIndex: number,
    predicate: (diagnostics: Record<string, unknown>[]) => boolean
  ): Promise<Record<string, unknown>[]> {
    const diagnostics = lsp.waitForDiagnostics(predicate, 30_000, fromIndex);
    await refreshBaselineDiagnostics(
      { sendDocumentSymbol: (uri) => lsp.sendDocumentSymbol(uri) },
      vscode.Uri.file(modulePath).toString()
    );
    return diagnostics;
  }

  function createEmptyBaseline(root: string): void {
    const created = spawnSync(
      executable,
      ['diagnostics', 'baseline', 'create', '-s', '.', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 60_000 }
    );
    assert.strictEqual(created.status, 0, created.stderr);
    const baselinePath = path.join(root, 'baseline.json');
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as Record<string, unknown>;
    baseline.diagnostics = [];
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
  }

  test('совместимость: официальный бинарник поддерживает baseline', async () => {
    const root = createProject('[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n', SOURCE);
    await createService(root).assertAnalyzerCompatible();
  });

  test('path-baseline: принятие одного, массовое, защищённые правила, CLI и неизменность BSL', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const original = fs.readFileSync(modulePath);
    const service = createService(root);
    await service.assertAnalyzerCompatible();
    createEmptyBaseline(root);

    const allAdded = checkDiagnostics(root);
    const selfAssign = allAdded.filter((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;');
    assert.strictEqual(selfAssign.length, 1);
    const selectedRange = selfAssign[0].range as { start_line: number; start_column: number; end_line: number; end_column: number };

    const one = await service.prepareAccept(modulePath, {
      kind: 'single',
      code: 'SelfAssign',
      range: selectedRange,
    });
    assert.strictEqual(one.protectedSkipped, 1, 'UnknownSuppressionCode должен быть пропущен как защищённый');
    assert.deepStrictEqual(await service.commitPrepared(one), { added: 1, removed: 0 });
    assert.deepStrictEqual(fs.readFileSync(modulePath), original);

    const afterOne = checkDiagnostics(root);
    assert.ok(afterOne.some((item) => item.code === 'SelfAssign' && item.snippet === 'Б = Б;'));
    assert.ok(afterOne.some((item) => item.code === 'UnknownSuppressionCode'));
    assert.ok(!afterOne.some((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'));

    const mass = await service.prepareAccept(modulePath, { kind: 'all' });
    assert.ok(mass.entriesToAdd.length > 0);
    await service.commitPrepared(mass);
    assert.deepStrictEqual(fs.readFileSync(modulePath), original);

    const afterMass = checkDiagnostics(root);
    assert.deepStrictEqual(afterMass.map((item) => item.code), ['UnknownSuppressionCode']);
    const baseline = parseBaselineFile(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'));
    assert.ok(baseline.diagnostics.every((entry) => entry.code !== 'UnknownSuppressionCode'));

    const accepted = await service.getAcceptedForFile(modulePath);
    assert.ok(accepted.length >= 2);
    const restoreAll = await service.prepareRestore(modulePath, { kind: 'all' });
    const restored = await service.commitPrepared(restoreAll);
    assert.strictEqual(restored.removed, accepted.length);
    assert.deepStrictEqual(fs.readFileSync(modulePath), original);
    const afterRestore = checkDiagnostics(root);
    assert.ok(afterRestore.some((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'));
    assert.ok(afterRestore.some((item) => item.code === 'UnknownSuppressionCode'));
  });

  test('CLI/CI: после массового принятия check без новых замечаний возвращает успех', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      CLEAN_SOURCE,
      true
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const service = createService(root);
    const prepared = await service.prepareAccept(modulePath, { kind: 'all' });
    await service.commitPrepared(prepared);
    const checked = runCheck(root);
    assert.strictEqual(checked.code, 0, JSON.stringify(checked.json));
    assert.strictEqual(checked.json.success, true);
    assert.strictEqual(checked.json.added, 0);
    assert.strictEqual(checked.json.removed, 0);
    assert.ok(Number(checked.json.unchanged) > 0);
  });

  test('сдвиг строк и отступов сохраняет принятие; duplicate occurrence нумеруется явно', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const service = createService(root);
    createEmptyBaseline(root);
    const before = checkDiagnostics(root);
    const entryA = before.find((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;');
    assert.ok(entryA);
    const prepared = await service.prepareAccept(modulePath, {
      kind: 'single',
      code: 'SelfAssign',
      range: entryA.range as { start_line: number; start_column: number; end_line: number; end_column: number },
    });
    await service.commitPrepared(prepared);

    const shifted = `\n${SOURCE.replace('    А = А;', '        А = А;')}`;
    fs.writeFileSync(modulePath, shifted, 'utf8');
    const shiftedAdded = checkDiagnostics(root);
    assert.ok(!shiftedAdded.some((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'));

    const duplicated = shifted.replace('        А = А;', '        А = А;\n        А = А;');
    fs.writeFileSync(modulePath, duplicated, 'utf8');
    const duplicateAdded = checkDiagnostics(root).filter(
      (item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'
    );
    assert.strictEqual(duplicateAdded.length, 1);
    assert.strictEqual(duplicateAdded[0].occurrence, 1);
    assert.notStrictEqual(duplicateAdded[0].fingerprint, entryA.fingerprint);

    // Вставка идентичного дубля (с другим отступом) ПЕРЕД принятым вхождением:
    // новое первое вхождение получает occurrence 0 и подавляется принятой записью,
    // а прежняя принятая строка становится occurrence 1 и снова видна.
    const insertedBefore = shifted.replace(
      '        А = А;',
      '    А = А;\n        А = А;'
    );
    fs.writeFileSync(modulePath, insertedBefore, 'utf8');
    const visibleAfterInsert = checkDiagnostics(root).filter(
      (item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'
    );
    assert.strictEqual(visibleAfterInsert.length, 1);
    assert.strictEqual(visibleAfterInsert[0].occurrence, 1);
    assert.strictEqual((visibleAfterInsert[0].range as { start_line: number }).start_line, 3);

    // Удаление принятого первого вхождения передаёт подавление следующему:
    // оставшаяся строка снова получает occurrence 0 и скрывается baseline.
    fs.writeFileSync(modulePath, shifted, 'utf8');
    assert.ok(!checkDiagnostics(root).some(
      (item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'
    ));
  });

  test('отсутствующий baseline: SuppressionWithoutCode и UnknownSuppressionCode считаются защищёнными', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      PROTECTED_SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const service = createService(root);
    const prepared = await service.prepareAccept(modulePath, { kind: 'all' });
    assert.strictEqual(prepared.protectedSkipped, 2);
    assert.ok(prepared.entriesToAdd.every((entry) => entry.code !== 'SuppressionWithoutCode'));
    assert.ok(prepared.entriesToAdd.every((entry) => entry.code !== 'UnknownSuppressionCode'));
    await service.commitPrepared(prepared);
    const baseline = parseBaselineFile(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'));
    assert.ok(baseline.diagnostics.every((entry) => entry.code !== 'SuppressionWithoutCode'));
    assert.ok(baseline.diagnostics.every((entry) => entry.code !== 'UnknownSuppressionCode'));
    const after = checkDiagnostics(root).map((item) => item.code).sort();
    assert.deepStrictEqual(after, ['SuppressionWithoutCode', 'UnknownSuppressionCode']);
  });

  test('не-BMP перед диагностикой: UTF-16-колонки LSP сопоставляются с code points baseline', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      EMOJI_SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    createEmptyBaseline(root);
    const service = createService(root);
    const line = '    С = "😀"; А = А;';
    const prepared = await service.prepareAccept(modulePath, {
      kind: 'single',
      code: 'SelfAssign',
      range: { start_line: 1, start_column: 14, end_line: 1, end_column: 19 },
    });
    assert.strictEqual(prepared.entriesToAdd.length, 1);
    assert.deepStrictEqual(prepared.entriesToAdd[0].range, {
      start_line: 1,
      start_column: Array.from(line).indexOf('А'),
      end_line: 1,
      end_column: Array.from(line).indexOf('А') + 5,
    });
    assert.deepStrictEqual(await service.commitPrepared(prepared), { added: 1, removed: 0 });
    assert.ok(!checkDiagnostics(root).some((item) => item.code === 'SelfAssign'));
  });

  test('каталог baseline: создание, CLI-совместимость и восстановление', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\ndirectory = "baselines"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const original = fs.readFileSync(modulePath);
    const service = createService(root);
    const prepared = await service.prepareAccept(modulePath, { kind: 'all' });
    await service.commitPrepared(prepared);
    assert.deepStrictEqual(fs.readFileSync(modulePath), original);

    const manifest = parseBaselineManifest(fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8'));
    const objectPath = path.join(root, 'baselines', ...manifest.partitions[0].file.split('/'));
    const object = parsePartitionObject(fs.readFileSync(objectPath, 'utf8'));
    assert.ok(object.diagnostics.every((entry) => entry.code !== 'UnknownSuppressionCode'));
    const checkedAfter = checkDiagnostics(root);
    assert.deepStrictEqual(checkedAfter.map((item) => item.code), ['UnknownSuppressionCode']);

    const restore = await service.prepareRestore(modulePath, { kind: 'all' });
    const restored = await service.commitPrepared(restore);
    assert.ok(restored.removed > 0);
    assert.deepStrictEqual(fs.readFileSync(modulePath), original);
    const checkedRestored = checkDiagnostics(root);
    assert.ok(checkedRestored.some((item) => item.code === 'SelfAssign' && item.snippet === 'А = А;'));
  });

  test('LSP: path-baseline обновляется протоколом после восстановления и принятия', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const original = fs.readFileSync(modulePath);
    const service = createService(root);
    // Штатный baseline уже принял обычные замечания; защищённое правило остаётся видимым.
    const created = spawnSync(
      executable,
      ['diagnostics', 'baseline', 'create', '-s', '.', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 60_000 }
    );
    assert.strictEqual(created.status, 0, created.stderr);

    const lsp = new RawLspClient(executable, root, modulePath);
    try {
      await lsp.open(modulePath);
      await lsp.waitForDiagnostics((diagnostics) =>
        diagnostics.length > 0 &&
        diagnostics.every((item) => item.code === 'UnknownSuppressionCode')
      );
      const restore = await service.prepareRestore(modulePath, { kind: 'all' });
      const beforeRestore = lsp.messageCount();
      await service.commitPrepared(restore);
      await refreshBaselineViaProtocol(
        lsp,
        modulePath,
        beforeRestore,
        (diagnostics) =>
          diagnostics.some((item) => item.code === 'SelfAssign' && (item.range as { start: { line: number } }).start.line === 1) &&
          diagnostics.some((item) => item.code === 'UnknownSuppressionCode')
      );
      assert.deepStrictEqual(fs.readFileSync(modulePath), original);

      const accept = await service.prepareAccept(modulePath, { kind: 'all' });
      const beforeAccept = lsp.messageCount();
      await service.commitPrepared(accept);
      await refreshBaselineViaProtocol(
        lsp,
        modulePath,
        beforeAccept,
        (diagnostics) =>
          diagnostics.length > 0 &&
          diagnostics.every((item) => item.code === 'UnknownSuppressionCode')
      );
      assert.deepStrictEqual(fs.readFileSync(modulePath), original);
    } finally {
      await lsp.close();
    }
  });

  test('LSP: directory-baseline обновляется протоколом при изменении manifest.json', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\ndirectory = "baselines"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const service = createService(root);
    const prepared = await service.prepareAccept(modulePath, { kind: 'all' });
    await service.commitPrepared(prepared);
    assert.deepStrictEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.onecdev-bsl-snapshot-')),
      []
    );

    const lsp = new RawLspClient(executable, root, modulePath);
    try {
      await lsp.open(modulePath);
      await lsp.waitForDiagnostics((diagnostics) =>
        diagnostics.length > 0 &&
        diagnostics.every((item) => item.code === 'UnknownSuppressionCode')
      );
      const manifestPath = path.join(root, 'baselines', 'manifest.json');
      const manifestBefore = fs.readFileSync(manifestPath, 'utf8');

      const restore = await service.prepareRestore(modulePath, { kind: 'all' });
      const beforeRestore = lsp.messageCount();
      await service.commitPrepared(restore);
      assert.notStrictEqual(fs.readFileSync(manifestPath, 'utf8'), manifestBefore);
      await refreshBaselineViaProtocol(
        lsp,
        modulePath,
        beforeRestore,
        (diagnostics) =>
          diagnostics.some((item) => item.code === 'SelfAssign') &&
          diagnostics.some((item) => item.code === 'UnknownSuppressionCode')
      );
    } finally {
      await lsp.close();
    }
  });

  test('LSP: впервые созданный baseline обновляется протоколом без перезапуска', async () => {
    const root = createProject(
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      SOURCE
    );
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const baselinePath = path.join(root, 'baseline.json');
    assert.strictEqual(fs.existsSync(baselinePath), false);

    const lsp = new RawLspClient(executable, root, modulePath);
    try {
      await lsp.open(modulePath);
      await lsp.waitForDiagnostics((diagnostics) =>
        diagnostics.some((item) => item.code === 'SelfAssign') &&
        diagnostics.some((item) => item.code === 'UnknownSuppressionCode')
      );

      const service = createService(root);
      const accept = await service.prepareAccept(modulePath, { kind: 'all' });
      assert.strictEqual(fs.existsSync(baselinePath), false);
      const beforeCommit = lsp.messageCount();
      await service.commitPrepared(accept);
      assert.strictEqual(fs.existsSync(baselinePath), true);
      await refreshBaselineViaProtocol(
        lsp,
        modulePath,
        beforeCommit,
        (diagnostics) =>
          diagnostics.length > 0 &&
          diagnostics.every((item) => item.code === 'UnknownSuppressionCode')
      );
    } finally {
      await lsp.close();
    }
  });

  test('настройка baseline через команду: принятие проходит без ручной правки конфига, LSP перечитывает настройки', async () => {
    const root = createProject('[source]\nroot = "src"\n', SOURCE);
    const modulePath = path.join(root, 'src', 'Main.bsl');
    const moduleUri = vscode.Uri.file(modulePath);
    const original = fs.readFileSync(modulePath);
    const configPath = path.join(root, 'bsl-analyzer.toml');
    const notifications: string[] = [];
    const errors: string[] = [];
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const configService = new BslAnalyzerConfigService(root, { appendLine: () => undefined });
    const service = createService(root);
    const windowRef = vscode.window as unknown as {
      showQuickPick: (...args: unknown[]) => Promise<unknown>;
      showWarningMessage: (...args: unknown[]) => Promise<unknown>;
      showInformationMessage: (...args: unknown[]) => Promise<unknown>;
      showErrorMessage: (...args: unknown[]) => Promise<unknown>;
    };
    const previous = {
      showQuickPick: windowRef.showQuickPick,
      showWarningMessage: windowRef.showWarningMessage,
      showInformationMessage: windowRef.showInformationMessage,
      showErrorMessage: windowRef.showErrorMessage,
    };
    const commandServices = {
      bslBaselineService: service,
      bslAnalyzerConfigService: configService,
      treeProvider: { getEntries: () => [] },
      outputChannel: { appendLine: () => undefined },
      lspManager: {
        mode: 'bsl-analyzer',
        isAnalyzerRunning: () => true,
        notifyBaselineChanged: () => Promise.resolve(),
        notifyConfigChanged: (uri: string, configPath: string) => {
          notifications.push(`${uri}|${configPath}`);
          return Promise.resolve();
        },
      },
    } as unknown as BslBaselineCommandServices;
    registerBslBaselineCommands(context, commandServices);
    windowRef.showQuickPick = (items: unknown) =>
      Promise.resolve(Array.isArray(items) ? items[0] : undefined);
    windowRef.showWarningMessage = (...args: unknown[]) => Promise.resolve(args[2]);
    windowRef.showInformationMessage = () => Promise.resolve(undefined);
    windowRef.showErrorMessage = (...args: unknown[]) => {
      errors.push(String(args[0]));
      return Promise.resolve(undefined);
    };
    const lsp = new RawLspClient(executable, root, modulePath);
    try {
      await lsp.open(modulePath);
      await lsp.waitForDiagnostics((diagnostics) =>
        diagnostics.some((item) => item.code === 'SelfAssign') &&
        diagnostics.some((item) => item.code === 'UnknownSuppressionCode')
      );
      await vscode.commands.executeCommand(BSL_BASELINE_COMMAND_IDS.configure, moduleUri);
      assert.deepStrictEqual(errors, []);
      assert.deepStrictEqual(notifications, [`${moduleUri.toString()}|${configPath}`]);
      const configured = fs.readFileSync(configPath, 'utf8');
      assert.ok(configured.startsWith('[source]\nroot = "src"\n'));
      assert.ok(configured.includes('[diagnostics.baseline]\npath = "baseline.json"\n'));

      // Production-путь LspManager.notifyConfigChanged: didSave конфига, затем пробуждение диагностик.
      lsp.send({
        jsonrpc: '2.0',
        method: 'textDocument/didSave',
        params: { textDocument: { uri: vscode.Uri.file(configPath).toString() } },
      });
      await refreshBaselineDiagnostics(
        { sendDocumentSymbol: (uri) => lsp.sendDocumentSymbol(uri) },
        moduleUri.toString()
      );
      const accept = await service.prepareAccept(modulePath, { kind: 'all' });
      assert.ok(accept.entriesToAdd.length > 0);
      const beforeCommit = lsp.messageCount();
      await service.commitPrepared(accept);
      await refreshBaselineViaProtocol(
        lsp,
        modulePath,
        beforeCommit,
        (diagnostics) =>
          diagnostics.length > 0 &&
          diagnostics.every((item) => item.code === 'UnknownSuppressionCode')
      );
      assert.deepStrictEqual(fs.readFileSync(modulePath), original);
    } finally {
      await lsp.close();
      for (const disposable of context.subscriptions) {
        disposable.dispose();
      }
      Object.assign(windowRef, previous);
    }
  });
});
