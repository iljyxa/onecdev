import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { blake3Hex } from '../../infra/bsl/BslBlake3';
import {
  baselineGeneration,
  diagnosticFingerprint,
  parseBaselineFile,
  parseBaselineManifest,
  parsePartitionObject,
  serializeBaselineFile,
  serializeBaselineManifest,
  serializePartitionObject,
  type BaselineEntry,
  type BaselineManifest,
} from '../../infra/bsl/BslDiagnosticsBaselineFormat';
import type {
  BslBaselineBinaryInfo,
  BslBaselineCliResult,
  BslBaselineCliRunner,
} from '../../infra/bsl/BslBaselineCli';
import {
  normalizeLspRangeToCodePoints,
  utf16ColumnToCodePoint,
} from '../../infra/bsl/BslBaselineRanges';
import {
  BaselineConfigurationRequiredError,
  BslDiagnosticsBaselineService,
  type PreparedBaselineChange,
} from '../../infra/bsl/BslDiagnosticsBaselineService';
import { parseDiagnosticsBaselineConfig } from '../../infra/environment/BslAnalyzerToml';

const MAIN_CONTENT = 'Процедура Тест()\n    А = А;\n    Б = Б;\nКонецПроцедуры\n';
const OTHER_CONTENT = 'Процедура Другая()\n    В = В;\nКонецПроцедуры\n';

function makeEntry(overrides: Partial<BaselineEntry> = {}): BaselineEntry {
  const base = {
    path: 'src/Main.bsl',
    code: 'SelfAssign',
    snippet: 'А = А;',
    occurrence: 0,
    message: 'Присваивание переменной самой себе',
    severity: 'Major',
    range: { start_line: 1, start_column: 4, end_line: 1, end_column: 9 },
  };
  const values = { ...base, ...overrides };
  return {
    ...values,
    fingerprint: overrides.fingerprint ?? diagnosticFingerprint(values.path, values.code, values.snippet, values.occurrence),
  };
}

function writeFileBaseline(
  root: string,
  relativePath: string,
  entries: readonly BaselineEntry[],
  scope = { source_root: 'src', extensions: [] }
): string {
  const absPath = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(
    absPath,
    serializeBaselineFile({ schema_version: 1, scope, diagnostics: entries }),
    'utf8'
  );
  return absPath;
}

function writeDirectoryBaseline(root: string, relativePath: string, entries: readonly BaselineEntry[]): {
  dirAbs: string;
  manifest: BaselineManifest;
} {
  const dirAbs = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(dirAbs, { recursive: true });
  const object = { schema_version: 2 as const, partition: { kind: 'main', path: 'src' }, diagnostics: entries };
  const objectText = serializePartitionObject(object);
  const hash = blake3Hex(Buffer.from(objectText, 'utf8'));
  const file = `objects/main/${hash}.json`;
  const objectAbs = path.join(dirAbs, ...file.split('/'));
  fs.mkdirSync(path.dirname(objectAbs), { recursive: true });
  fs.writeFileSync(objectAbs, objectText, 'utf8');
  const scopeFingerprint = 'b'.repeat(64);
  const partition = { partition_id: 'main', file, blake3: hash };
  const manifest: BaselineManifest = {
    schema_version: 1,
    generation: baselineGeneration(scopeFingerprint, [partition]),
    project_scope_fingerprint: scopeFingerprint,
    partitions: [partition],
  };
  fs.writeFileSync(path.join(dirAbs, 'manifest.json'), serializeBaselineManifest(manifest), 'utf8');
  return { dirAbs, manifest };
}

function cliOkJson(payload: Record<string, unknown>): BslBaselineCliResult {
  return { code: 0, stdout: JSON.stringify(payload), stderr: '' };
}

function checkResult(diagnostics: unknown[], code = diagnostics.length > 0 ? 1 : 0): BslBaselineCliResult {
  return {
    code,
    stdout: JSON.stringify({
      operation: 'checked',
      success: diagnostics.length === 0,
      added: diagnostics.length,
      removed: 0,
      unchanged: 0,
      diagnostics,
    }),
    stderr: '',
  };
}

suite('BslDiagnosticsBaselineService — конфигурация и совместимость', () => {
  let root: string;
  const services: BslDiagnosticsBaselineService[] = [];
  const logs: string[] = [];

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-bsl-service-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), MAIN_CONTENT, 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'Other.bsl'), OTHER_CONTENT, 'utf8');
    logs.length = 0;
  });

  teardown(() => {
    services.length = 0;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function service(
    binary: BslBaselineBinaryInfo | (() => BslBaselineBinaryInfo),
    options: { runCli?: BslBaselineCliRunner; probeVersion?: (execPath: string) => Promise<string | undefined> } = {}
  ): BslDiagnosticsBaselineService {
    const describeBinary = typeof binary === 'function' ? binary : () => binary;
    const created = new BslDiagnosticsBaselineService(
      root,
      { appendLine: (line) => { logs.push(line); } },
      { describeBinary, ...options }
    );
    services.push(created);
    return created;
  }

  function dummyBinary(installedVersion: string | undefined = '0.4.10'): BslBaselineBinaryInfo {
    const execPath = path.join(root, 'bsl-analyzer-dummy');
    fs.writeFileSync(execPath, '', 'utf8');
    return { execPath, custom: false, installedVersion };
  }

  test('assertAnalyzerCompatible: отсутствующий бинарник', async () => {
    const svc = service({ execPath: path.join(root, 'missing'), custom: false, installedVersion: '0.4.10' });
    await assert.rejects(svc.assertAnalyzerCompatible(), /не найден/);
  });

  test('assertAnalyzerCompatible: неизвестная, старая и поддерживаемая версия', async () => {
    await assert.rejects(
      service({ ...dummyBinary(), installedVersion: undefined }).assertAnalyzerCompatible(),
      /Не удалось определить версию/
    );
    await assert.rejects(service(dummyBinary('0.4.6')).assertAnalyzerCompatible(), /не поддерживает/);
    await service(dummyBinary('0.4.10')).assertAnalyzerCompatible();
  });

  test('assertAnalyzerCompatible: пользовательский путь пробуется через --version', async () => {
    const binary = { ...dummyBinary(undefined), custom: true };
    let probed: string | undefined;
    const svc = service(binary, {
      probeVersion: (execPath) => {
        probed = execPath;
        return Promise.resolve('bsl-analyzer 0.4.10\nbsl-analyzer-launcher 0.2.85');
      },
    });
    await svc.assertAnalyzerCompatible();
    assert.strictEqual(probed, binary.execPath);
    await assert.rejects(
      service(binary, { probeVersion: () => Promise.resolve(undefined) }).assertAnalyzerCompatible(),
      /Не удалось определить версию/
    );
  });

  test('конструктор без инъекций использует штатные runCli и пробу версии', async () => {
    const svc = service(dummyBinary('0.4.10'));
    await svc.assertAnalyzerCompatible();
    writeFileBaseline(root, 'baseline.json', []);
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    const defaultService = new BslDiagnosticsBaselineService(
      root,
      { appendLine: () => undefined },
      { describeBinary: () => ({ execPath: process.execPath, custom: false, installedVersion: '0.4.10' }) }
    );
    await assert.rejects(
      defaultService.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /diagnostics baseline check|завершилась с ошибкой/i
    );
  });

  test('resolveConfig: нет файла, нет секции, неподдерживаемая настройка', async () => {
    const svc = service(dummyBinary());
    await assert.rejects(
      svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')),
      (error: unknown) => error instanceof BaselineConfigurationRequiredError
        && error.reason === 'missing-config'
        && error.message.includes('bsl-analyzer.toml не найден')
    );

    fs.writeFileSync(path.join(root, 'bsl-analyzer.toml'), '[source]\nroot = "src"\n', 'utf8');
    await assert.rejects(
      svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')),
      (error: unknown) => error instanceof BaselineConfigurationRequiredError
        && error.reason === 'absent-baseline'
        && error.message.includes('не настроена секция')
    );

    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ninclude = ["main"]\n',
      'utf8'
    );
    await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /не поддерживается/);
  });

  const badPaths: [string, string][] = [
    ['обратный слэш', "'src\\base.json'"],
    ['абсолютный', '"/base.json"'],
    ['диск', '"C:/base.json"'],
    ['пустой компонент', '"src//base.json"'],
    ['точка', '"./base.json"'],
    ['..', '"../base.json"'],
  ];
  for (const [name, tomlValue] of badPaths) {
    test(`resolveConfig отклоняет путь baseline: ${name}`, async () => {
      fs.writeFileSync(
        path.join(root, 'bsl-analyzer.toml'),
        `[diagnostics.baseline]\npath = ${tomlValue}\n`,
        'utf8'
      );
      await assert.rejects(
        service(dummyBinary()).getAcceptedForFile(path.join(root, 'src', 'Main.bsl')),
        /Недопустимый путь baseline/
      );
    });
  }

  test('resolveConfig читает BOM/CRLF и возвращает записи только текущего файла', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '\uFEFF[source]\r\nroot = "src"\r\n[diagnostics.baseline]\r\npath = "base/baseline.json"\r\n',
      'utf8'
    );
    const mainEntry = makeEntry();
    const otherEntry = makeEntry({ path: 'src/Other.bsl', code: 'SelfAssign', snippet: 'В = В;', range: { start_line: 1, start_column: 4, end_line: 1, end_column: 9 } });
    writeFileBaseline(root, 'base/baseline.json', [otherEntry, mainEntry]);
    const entries = await service(dummyBinary()).getAcceptedForFile(path.join(root, 'src', 'Main.bsl'));
    assert.deepStrictEqual(entries, [mainEntry]);

    await assert.rejects(
      service(dummyBinary()).getAcceptedForFile(path.join(root, '..', 'outside.bsl')),
      /вне проекта/
    );
  });

  test('getAcceptedForFile: отсутствующий baseline и каталог с ошибками', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    assert.deepStrictEqual(await service(dummyBinary()).getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), []);

    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const svc = service(dummyBinary());
    assert.deepStrictEqual(await svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), []);

    const dirAbs = path.join(root, 'baselines');
    fs.mkdirSync(dirAbs);
    await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /не содержит manifest\.json/);

    const entry = makeEntry();
    const { dirAbs: writtenDir, manifest } = writeDirectoryBaseline(root, 'baselines', [entry]);
    const secondPartition = { ...manifest.partitions[0], partition_id: 'other' };
    const multiple: BaselineManifest = {
      ...manifest,
      generation: baselineGeneration(manifest.project_scope_fingerprint, [...manifest.partitions, secondPartition]),
      partitions: [...manifest.partitions, secondPartition],
    };
    fs.writeFileSync(path.join(writtenDir, 'manifest.json'), serializeBaselineManifest(multiple), 'utf8');
    await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /несколькими партициями/);

    fs.writeFileSync(path.join(writtenDir, 'manifest.json'), serializeBaselineManifest(manifest), 'utf8');
    const objectAbs = path.join(writtenDir, ...manifest.partitions[0].file.split('/'));
    fs.writeFileSync(objectAbs, '{"broken":true}', 'utf8');
    await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /Повреждённый baseline/);

    fs.rmSync(objectAbs, { force: true });
    await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /Не найден объект партиции/);
  });

  test('getAcceptedForFile: существующий каталог возвращает записи файла', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const mainEntry = makeEntry();
    const otherEntry = makeEntry({ path: 'src/Other.bsl', code: 'SelfAssign', snippet: 'В = В;', occurrence: 0 });
    writeDirectoryBaseline(root, 'baselines', [otherEntry, mainEntry]);
    assert.deepStrictEqual(
      await service(dummyBinary()).getAcceptedForFile(path.join(root, 'src', 'Main.bsl')),
      [mainEntry]
    );
  });
});

suite('BslDiagnosticsBaselineService — принятие и восстановление', () => {
  let root: string;
  const logs: string[] = [];

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-bsl-service-flow-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), MAIN_CONTENT, 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'Other.bsl'), OTHER_CONTENT, 'utf8');
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    logs.length = 0;
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeService(runCli: BslBaselineCliRunner, installedVersion: string | undefined = '0.4.10'): BslDiagnosticsBaselineService {
    const execPath = path.join(root, 'bsl-analyzer-dummy');
    fs.writeFileSync(execPath, '', 'utf8');
    return new BslDiagnosticsBaselineService(
      root,
      { appendLine: (line) => { logs.push(line); } },
      {
        describeBinary: () => ({ execPath, custom: false, installedVersion }),
        runCli,
      }
    );
  }

  function makeCheckRunner(diagnostics: unknown[]): BslBaselineCliRunner {
    return (_execPath, args) => {
      if (args.includes('check')) {
        return Promise.resolve(checkResult(diagnostics));
      }
      return Promise.reject(new Error(`Неожиданные аргументы CLI: ${args.join(' ')}`));
    };
  }

  function makeSnapshotRunner(
    entries: BaselineEntry[],
    extra: { createResult?: BslBaselineCliResult; protectedDiagnostics?: unknown[] } = {}
  ): BslBaselineCliRunner {
    return (_execPath, args) => {
      if (args.includes('create')) {
        if (extra.createResult) {
          return Promise.resolve(extra.createResult);
        }
        const configName = args[args.indexOf('-c') + 1];
        const parsed = parseDiagnosticsBaselineConfig(fs.readFileSync(path.join(root, configName), 'utf8'));
        assert.ok(parsed.status === 'file' || parsed.status === 'directory');
        if (parsed.status === 'file') {
          writeFileBaseline(root, parsed.path, entries);
        } else {
          writeDirectoryBaseline(root, parsed.path, entries);
        }
        return Promise.resolve(cliOkJson({ operation: 'created', success: true }));
      }
      if (args.includes('check')) {
        if (args.includes('-c')) {
          return Promise.resolve(checkResult(extra.protectedDiagnostics ?? []));
        }
        return Promise.resolve(checkResult(entries));
      }
      return Promise.reject(new Error(`Неожиданные аргументы CLI: ${args.join(' ')}`));
    };
  }

  test('принятие одного замечания: BSL не изменяется, чужие записи и защищённые правила учтены', async () => {
    const mainEntry = makeEntry();
    const otherEntry = makeEntry({ path: 'src/Other.bsl', code: 'SelfAssign', snippet: 'В = В;', range: { start_line: 1, start_column: 4, end_line: 1, end_column: 9 } });
    writeFileBaseline(root, 'baseline.json', [otherEntry]);
    const sourceBefore = fs.readFileSync(path.join(root, 'src', 'Main.bsl'));
    const protectedRaw = { ...mainEntry, code: 'UnknownSuppressionCode', message: 'protected' };
    const checkDiagnostics: unknown[] = [null, [], 'мусор', { ...mainEntry, path: 'src/Other.bsl' }, protectedRaw, mainEntry];
    const svc = makeService(makeCheckRunner(checkDiagnostics));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
      kind: 'single',
      code: 'SelfAssign',
      range: mainEntry.range,
    });
    assert.strictEqual(prepared.protectedSkipped, 1);
    assert.deepStrictEqual(prepared.entriesToAdd, [mainEntry]);
    const result = await svc.commitPrepared(prepared);
    assert.deepStrictEqual(result, { added: 1, removed: 0 });
    const baselineAbs = path.join(root, 'baseline.json');
    const document = parseBaselineFile(fs.readFileSync(baselineAbs, 'utf8'));
    assert.deepStrictEqual(document.diagnostics.map((entry) => entry.path), ['src/Main.bsl', 'src/Other.bsl']);
    assert.deepStrictEqual(fs.readFileSync(path.join(root, 'src', 'Main.bsl')), sourceBefore);
    assert.ok(logs.some((line) => line.includes('Обновлён baseline baseline.json')));
  });

  test('выборочное принятие отклоняет защищённое, ненайденное и неоднозначное замечание', async () => {
    const entry = makeEntry();
    writeFileBaseline(root, 'baseline.json', []);
    const svc = makeService(makeCheckRunner([entry]));
    await assert.rejects(
      svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
        kind: 'single',
        code: 'SuppressionWithoutCode',
        range: entry.range,
      }),
      /защищено/
    );
    await assert.rejects(
      svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
        kind: 'single',
        code: entry.code,
        range: { ...entry.range, start_line: 99 },
      }),
      /не найдено/
    );
    const sameRange = makeEntry({ snippet: 'Б = Б;' });
    const ambiguous = makeService(makeCheckRunner([entry, sameRange]));
    await assert.rejects(
      ambiguous.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
        kind: 'single',
        code: entry.code,
        range: entry.range,
      }),
      /неоднозначно/
    );
  });

  test('массовое принятие при отсутствующем path-baseline создаёт файл по временному снимку', async () => {
    const entries = [
      makeEntry(),
      makeEntry({ path: 'src/Other.bsl', snippet: 'В = В;', range: { start_line: 1, start_column: 4, end_line: 1, end_column: 9 } }),
    ];
    const svc = makeService(makeSnapshotRunner(entries));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.strictEqual(prepared.snapshot.exists, false);
    assert.deepStrictEqual(prepared.entriesToAdd.map((entry) => entry.path), ['src/Main.bsl']);
    assert.strictEqual(fs.existsSync(path.join(root, 'baseline.json')), false);
    const result = await svc.commitPrepared(prepared);
    assert.deepStrictEqual(result, { added: 1, removed: 0 });
    const document = parseBaselineFile(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'));
    assert.deepStrictEqual(document.diagnostics.map((entry) => entry.path), ['src/Main.bsl']);
    assert.ok(logs.some((line) => line.includes('Создан baseline baseline.json')));
    assert.deepStrictEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.onecdev-bsl-snapshot-')),
      []
    );
  });

  test('отсутствующий baseline: parse/operation/success/код ошибки CLI', async () => {
    const entry = makeEntry();
    const svc = makeService(() => Promise.resolve({ code: 1, stdout: '', stderr: 'warning\nError: "bad things"\n' }));
    await assert.rejects(
      svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /bad things/
    );

    const plainError = makeService(() => Promise.resolve({ code: 2, stdout: '', stderr: 'plain error\n' }));
    await assert.rejects(
      plainError.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /plain error/
    );

    const noStderr = makeService(() => Promise.resolve({ code: 3, stdout: '', stderr: '' }));
    await assert.rejects(
      noStderr.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /код выхода 3|код 3/
    );

    const invalidJson = makeService(() => Promise.resolve({ code: 0, stdout: 'not json', stderr: '' }));
    await assert.rejects(
      invalidJson.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /некорректный|завершилась с ошибкой/i
    );

    const arrayJson = makeService(() => Promise.resolve({ code: 0, stdout: '[]', stderr: '' }));
    await assert.rejects(
      arrayJson.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /неожиданный JSON/
    );

    for (const stdout of ['null', '123']) {
      const nonObject = makeService(() => Promise.resolve({ code: 0, stdout, stderr: '' }));
      await assert.rejects(
        nonObject.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
        /неожиданный JSON/
      );
    }

    const wrongOperation = makeService(() => Promise.resolve(cliOkJson({ operation: 'other', success: true })));
    await assert.rejects(
      wrongOperation.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /неожиданный ответ create/
    );

    const failedCreate = makeService(makeSnapshotRunner([entry], { createResult: cliOkJson({ operation: 'created', success: false }) }));
    await assert.rejects(
      failedCreate.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /неожиданный ответ create/
    );
  });

  test('check: resolved отсеивается по fingerprint baseline, mixed new+resolved и замена с тем же code+range', async () => {
    const resolved = makeEntry();
    writeFileBaseline(root, 'baseline.json', [resolved]);
    const protectedRaw = { ...resolved, code: 'UnknownSuppressionCode', fingerprint: 'c'.repeat(64) };
    const replacement = makeEntry({ snippet: 'Б = Б;' });
    const mixed = makeService(makeCheckRunner([resolved, protectedRaw, replacement]));
    const prepared = await mixed.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
      kind: 'single',
      code: 'SelfAssign',
      range: resolved.range,
    });
    assert.deepStrictEqual(prepared.entriesToAdd, [replacement]);
    assert.strictEqual(prepared.protectedSkipped, 1);
    assert.deepStrictEqual(await mixed.commitPrepared(prepared), { added: 1, removed: 0 });
    const document = parseBaselineFile(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'));
    assert.deepStrictEqual(
      document.diagnostics.map((entry) => entry.fingerprint),
      [resolved.fingerprint, replacement.fingerprint]
    );

    const onlyResolved = makeService(makeCheckRunner([resolved]));
    const empty = await onlyResolved.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.deepStrictEqual(empty.entriesToAdd, []);
    assert.strictEqual(empty.protectedSkipped, 0);
    await assert.rejects(
      onlyResolved.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
        kind: 'single',
        code: 'SelfAssign',
        range: resolved.range,
      }),
      /не найдено/
    );
  });

  test('отсутствующий baseline: защищённые считаются по полному набору находок', async () => {
    const protectedRaw = {
      path: 'src/Main.bsl',
      code: 'SuppressionWithoutCode',
      message: 'Нет кода подавления',
    };
    const onlyProtected = makeService(makeSnapshotRunner([], { protectedDiagnostics: [protectedRaw] }));
    const prepared = await onlyProtected.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.deepStrictEqual(prepared.entriesToAdd, []);
    assert.strictEqual(prepared.protectedSkipped, 1);
    assert.deepStrictEqual(await onlyProtected.commitPrepared(prepared), { added: 0, removed: 0 });

    const entry = makeEntry();
    const withNew = makeService(makeSnapshotRunner([entry], { protectedDiagnostics: [protectedRaw] }));
    const preparedWithNew = await withNew.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.deepStrictEqual(preparedWithNew.entriesToAdd, [entry]);
    assert.strictEqual(preparedWithNew.protectedSkipped, 1);
  });

  test('check: пустой diagnostics, неожиданная операция и разные формы ошибок', async () => {
    writeFileBaseline(root, 'baseline.json', []);
    const empty = makeService(() => Promise.resolve(cliOkJson({ operation: 'checked', success: true })));
    const preparedEmpty = await empty.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.deepStrictEqual(preparedEmpty.entriesToAdd, []);
    assert.strictEqual(preparedEmpty.protectedSkipped, 0);
    assert.deepStrictEqual(await empty.commitPrepared(preparedEmpty), { added: 0, removed: 0 });

    const wrongOperation = makeService(() => Promise.resolve(cliOkJson({ operation: 'created', success: true })));
    await assert.rejects(
      wrongOperation.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /неожиданный ответ check/
    );

    const invalidJson = makeService(() => Promise.resolve({ code: 1, stdout: 'oops', stderr: 'stderr' }));
    await assert.rejects(
      invalidJson.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' }),
      /завершилась с ошибкой/
    );
  });

  test('отсутствующий baseline: конфликт, если файл появился до записи', async () => {
    const entry = makeEntry();
    const svc = makeService(makeSnapshotRunner([entry]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(path.join(root, 'baseline.json'), 'other', 'utf8');
    await assert.rejects(svc.commitPrepared(prepared), /изменён другим процессом/);
    assert.strictEqual(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'), 'other');
  });

  test('path-baseline: конфликт при изменении или удалении файла между подготовкой и записью', async () => {
    const entry = makeEntry();
    writeFileBaseline(root, 'baseline.json', []);
    const svc = makeService(makeCheckRunner([entry]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    writeFileBaseline(root, 'baseline.json', [makeEntry({ snippet: 'Ч = Ч;' })]);
    await assert.rejects(svc.commitPrepared(prepared), /изменён другим процессом/);

    const prepared2 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.rmSync(path.join(root, 'baseline.json'), { force: true });
    await assert.rejects(svc.commitPrepared(prepared2), /изменён другим процессом/);
  });

  test('конфликт снимка BSL-файла и конфигурации', async () => {
    const entry = makeEntry();
    writeFileBaseline(root, 'baseline.json', []);
    const svc = makeService(makeCheckRunner([entry]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), `${MAIN_CONTENT}\n`, 'utf8');
    await assert.rejects(svc.commitPrepared(prepared), /изменился во время операции/);

    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), MAIN_CONTENT, 'utf8');
    const prepared2 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.rmSync(path.join(root, 'src', 'Main.bsl'));
    await assert.rejects(svc.commitPrepared(prepared2), /стал недоступен/);

    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), MAIN_CONTENT, 'utf8');
    const prepared3 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    await assert.rejects(svc.commitPrepared(prepared3), /Настройка \[diagnostics\.baseline\] изменилась/);

    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), MAIN_CONTENT, 'utf8');
    const prepared4 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\npath = "other.json"\n',
      'utf8'
    );
    await assert.rejects(svc.commitPrepared(prepared4), /Настройка \[diagnostics\.baseline\] изменилась/);

    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    const prepared5 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json" # примечание\n',
      'utf8'
    );
    await assert.rejects(svc.commitPrepared(prepared5), /Настройка \[diagnostics\.baseline\] изменилась/);
  });

  test('колонки LSP UTF-16 нормализуются в code points при одиночном принятии', async () => {
    const line = '    С = "😀"; А = А;';
    const sourceWithEmoji = `Процедура Тест()\n${line}\nКонецПроцедуры\n`;
    fs.writeFileSync(path.join(root, 'src', 'Main.bsl'), sourceWithEmoji, 'utf8');
    writeFileBaseline(root, 'baseline.json', []);
    const entry = makeEntry({
      snippet: line,
      range: { start_line: 1, start_column: 13, end_line: 1, end_column: 18 },
    });
    const svc = makeService(makeCheckRunner([entry]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
      kind: 'single',
      code: 'SelfAssign',
      range: { start_line: 1, start_column: 14, end_line: 1, end_column: 19 },
    });
    assert.deepStrictEqual(prepared.entriesToAdd, [entry]);

    assert.strictEqual(utf16ColumnToCodePoint(line, 0), 0);
    assert.strictEqual(utf16ColumnToCodePoint(line, 14), 13);
    assert.strictEqual(utf16ColumnToCodePoint(line, 10), 9);
    assert.strictEqual(utf16ColumnToCodePoint(line, 100), Array.from(line).length);
    assert.strictEqual(utf16ColumnToCodePoint('\uD800x', 2), 2);
    assert.strictEqual(utf16ColumnToCodePoint('\uDC00x', 2), 2);
    assert.strictEqual(utf16ColumnToCodePoint('\uD800\uE000', 2), 2);
    const normalized = normalizeLspRangeToCodePoints(
      { start_line: 1, start_column: 14, end_line: 99, end_column: 7 },
      `x\r\n${line}\r\n`
    );
    assert.deepStrictEqual(normalized, {
      start_line: 1,
      start_column: 13,
      end_line: 99,
      end_column: 7,
    });
  });

  test('ошибки подготовки: отсутствующий BSL-файл', async () => {
    const svc = makeService(makeCheckRunner([]));
    await assert.rejects(
      svc.prepareAccept(path.join(root, 'src', 'Missing.bsl'), { kind: 'all' }),
      /BSL-файл не найден/
    );
  });

  test('каталог baseline: принятие, конфликт снимка и восстановление', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const otherEntry = makeEntry({ path: 'src/Other.bsl', snippet: 'В = В;' });
    const { manifest } = writeDirectoryBaseline(root, 'baselines', [otherEntry]);
    const entry = makeEntry();
    const svc = makeService(makeCheckRunner([entry]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.strictEqual(prepared.snapshot.exists, true);
    const result = await svc.commitPrepared(prepared);
    assert.deepStrictEqual(result, { added: 1, removed: 0 });
    const newManifest = parseBaselineManifest(fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8'));
    assert.notStrictEqual(newManifest.generation, manifest.generation);
    const objectText = fs.readFileSync(path.join(root, 'baselines', ...newManifest.partitions[0].file.split('/')), 'utf8');
    const object = parsePartitionObject(objectText);
    assert.deepStrictEqual(object.diagnostics.map((item) => item.path), ['src/Main.bsl', 'src/Other.bsl']);

    const accepted = await svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl'));
    assert.strictEqual(accepted.length, 1);
    const restorePrepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), {
      kind: 'fingerprints',
      fingerprints: [accepted[0].fingerprint],
    });
    const restored = await svc.commitPrepared(restorePrepared);
    assert.deepStrictEqual(restored, { added: 0, removed: 1 });
    const restoredManifest = parseBaselineManifest(
      fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8')
    );
    const restoredObjectPath = path.join(
      root,
      'baselines',
      ...restoredManifest.partitions[0].file.split('/')
    );
    const restoredObject = parsePartitionObject(fs.readFileSync(restoredObjectPath, 'utf8'));
    assert.deepStrictEqual(restoredObject.diagnostics.map((item) => item.path), ['src/Other.bsl']);

    const restoreAll = await svc.prepareRestore(path.join(root, 'src', 'Other.bsl'), { kind: 'all' });
    assert.deepStrictEqual((await svc.commitPrepared(restoreAll)), { added: 0, removed: 1 });

    const noBaselineAgain = await svc.prepareRestore(path.join(root, 'src', 'Other.bsl'), {
      kind: 'fingerprints',
      fingerprints: ['нет-такого'],
    });
    assert.deepStrictEqual(noBaselineAgain.removedEntries, []);
    const baselineBefore = fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8');
    assert.deepStrictEqual(await svc.commitPrepared(noBaselineAgain), { added: 0, removed: 0 });
    assert.strictEqual(fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8'), baselineBefore);
  });

  test('каталог baseline: восстановление всех и конфликты', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const first = makeEntry();
    const second = makeEntry({ snippet: 'Б = Б;', occurrence: 1 });
    writeDirectoryBaseline(root, 'baselines', [first, second]);
    const svc = makeService(makeCheckRunner([]));

    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    writeDirectoryBaseline(root, 'baselines', [makeEntry({ snippet: 'Ч = Ч;' })]);
    await assert.rejects(svc.commitPrepared(prepared), /изменён другим процессом/);

    const prepared2 = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.rmSync(path.join(root, 'baselines'), { recursive: true, force: true });
    await assert.rejects(svc.commitPrepared(prepared2), /изменён другим процессом/);

    writeDirectoryBaseline(root, 'baselines', [first, second]);
    const prepared3 = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\npath = "baseline.json"\n',
      'utf8'
    );
    await assert.rejects(svc.commitPrepared(prepared3), /Настройка \[diagnostics\.baseline\] изменилась/);
  });

  test('отсутствующий каталог baseline: создание из снимка и конфликт появления', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const entries = [
      makeEntry(),
      makeEntry({ path: 'src/Other.bsl', snippet: 'В = В;' }),
    ];
    const svc = makeService(makeSnapshotRunner(entries));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.strictEqual(prepared.snapshot.kind, 'directory');
    assert.strictEqual(prepared.snapshot.exists, false);
    const result = await svc.commitPrepared(prepared);
    assert.deepStrictEqual(result, { added: 1, removed: 0 });
    const manifest = parseBaselineManifest(fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8'));
    const objectPath = path.join(root, 'baselines', ...manifest.partitions[0].file.split('/'));
    const object = parsePartitionObject(fs.readFileSync(objectPath, 'utf8'));
    assert.deepStrictEqual(object.diagnostics.map((entry) => entry.path), ['src/Main.bsl']);
    assert.ok(logs.some((line) => line.includes('Создан каталог baseline baselines')));

    fs.rmSync(path.join(root, 'baselines'), { recursive: true, force: true });
    const prepared2 = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.mkdirSync(path.join(root, 'baselines'));
    await assert.rejects(svc.commitPrepared(prepared2), /изменён другим процессом/);
  });

  test('baseline через ссылку за пределы workspace отклоняется', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-bsl-baseline-outside-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
      fs.writeFileSync(path.join(root, 'bsl-analyzer.toml'), '[diagnostics.baseline]\npath = "linked/baseline.json"\n');
      const svc = makeService(makeCheckRunner([]));
      await assert.rejects(svc.getAcceptedForFile(path.join(root, 'src', 'Main.bsl')), /вне управляемого каталога/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('смена цели ссылки внутри проекта отменяет подготовленную запись', async () => {
    const first = writeFileBaseline(root, 'first/baseline.json', [makeEntry()]);
    const second = writeFileBaseline(root, 'second/baseline.json', [makeEntry()]);
    fs.writeFileSync(path.join(root, 'bsl-analyzer.toml'), '[diagnostics.baseline]\npath = "linked/baseline.json"\n');
    const alias = path.join(root, 'linked');
    fs.symlinkSync(path.dirname(first), alias, 'junction');
    const svc = makeService(makeCheckRunner([]));
    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    fs.unlinkSync(alias);
    fs.symlinkSync(path.dirname(second), alias, 'junction');
    await assert.rejects(svc.commitPrepared(prepared), /изменилась во время операции/);
    assert.strictEqual(parseBaselineFile(fs.readFileSync(second, 'utf8')).diagnostics.length, 1);
  });

  test('занятая блокировка сохраняет существующий baseline', async () => {
    const baseline = writeFileBaseline(root, 'baseline.json', [makeEntry()]);
    const original = fs.readFileSync(baseline, 'utf8');
    const svc = makeService(makeCheckRunner([]));
    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    const lock = path.join(root, '.baseline.json.onecdev-baseline-lock');
    fs.mkdirSync(lock);
    await assert.rejects(svc.commitPrepared(prepared), /блокировк/);
    assert.strictEqual(fs.readFileSync(baseline, 'utf8'), original);
    assert.ok(fs.existsSync(lock));
  });

  test('каталог baseline публикуется только после подготовки манифеста', async () => {
    fs.writeFileSync(path.join(root, 'bsl-analyzer.toml'), '[diagnostics.baseline]\ndirectory = "baselines"\n');
    const svc = makeService(makeSnapshotRunner([makeEntry()]));
    const prepared = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    const fsModule = require('fs') as Record<string, unknown>;
    const renameSync = fs.renameSync;
    fsModule.renameSync = (oldPath: fs.PathLike, newPath: fs.PathLike): void => {
      if (path.basename(String(newPath)) === 'manifest.json') {
        throw new Error('Не удалось записать манифест');
      }
      renameSync(oldPath, newPath);
    };
    try {
      await assert.rejects(svc.commitPrepared(prepared), /Не удалось записать манифест/);
      assert.strictEqual(fs.existsSync(path.join(root, 'baselines')), false);
      assert.strictEqual(fs.existsSync(path.join(root, '.baselines.onecdev-baseline-lock')), false);
    } finally {
      fsModule.renameSync = renameSync;
    }
    assert.deepStrictEqual(await svc.commitPrepared(prepared), { added: 1, removed: 0 });
  });

  test('каталог baseline: ошибка удаления старого объекта не срывает публикацию', async () => {
    fs.writeFileSync(
      path.join(root, 'bsl-analyzer.toml'),
      '[diagnostics.baseline]\ndirectory = "baselines"\n',
      'utf8'
    );
    const first = makeEntry();
    const second = makeEntry({ snippet: 'Б = Б;', occurrence: 1 });
    const { manifest, dirAbs } = writeDirectoryBaseline(root, 'baselines', [first, second]);
    // Сервис работает с каноническим путём (realpathSync.native): на Windows краткое имя tmp
    // (ILJAFE~1) иначе не совпадает с подменяемым путём в моке rmSync.
    const oldObjectAbs = path.join(fs.realpathSync.native(dirAbs), ...manifest.partitions[0].file.split('/'));
    const svc = makeService(makeCheckRunner([]));
    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), {
      kind: 'fingerprints',
      fingerprints: [first.fingerprint],
    });
    const fsModule = require('fs') as Record<string, unknown>;
    const originalRmSync = fs.rmSync;
    fsModule.rmSync = (targetPath: fs.PathLike, options?: fs.RmOptions): void => {
      if (path.resolve(String(targetPath)) === path.resolve(oldObjectAbs)) {
        throw new Error('EPERM: имитация отказа удаления старого объекта');
      }
      originalRmSync(targetPath, options);
    };
    try {
      assert.deepStrictEqual(await svc.commitPrepared(prepared), { added: 0, removed: 1 });
    } finally {
      fsModule.rmSync = originalRmSync;
    }
    const newManifest = parseBaselineManifest(fs.readFileSync(path.join(root, 'baselines', 'manifest.json'), 'utf8'));
    assert.notStrictEqual(newManifest.partitions[0].file, manifest.partitions[0].file);
    assert.strictEqual(fs.existsSync(oldObjectAbs), true);
    assert.ok(logs.some((line) => line.includes('[bsl-baseline][warn] не удалось удалить старый объект')));
  });

  test('восстановление при отсутствующем baseline — безопасный no-op', async () => {
    const svc = makeService(makeCheckRunner([]));
    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), { kind: 'all' });
    assert.deepStrictEqual(prepared.removedEntries, []);
    assert.strictEqual(prepared.snapshot.exists, false);
    assert.deepStrictEqual(await svc.commitPrepared(prepared), { added: 0, removed: 0 });
  });

  test('восстановление одного замечания файла сохраняет остальные', async () => {
    const first = makeEntry();
    const second = makeEntry({ snippet: 'Б = Б;', occurrence: 1 });
    const other = makeEntry({ path: 'src/Other.bsl', snippet: 'В = В;' });
    writeFileBaseline(root, 'baseline.json', [first, second, other]);
    const svc = makeService(makeCheckRunner([]));
    const prepared = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), {
      kind: 'fingerprints',
      fingerprints: [first.fingerprint],
    });
    assert.deepStrictEqual(prepared.removedEntries, [first]);
    assert.deepStrictEqual(await svc.commitPrepared(prepared), { added: 0, removed: 1 });
    const document = parseBaselineFile(fs.readFileSync(path.join(root, 'baseline.json'), 'utf8'));
    assert.deepStrictEqual(document.diagnostics.map((entry) => entry.fingerprint), [second.fingerprint, other.fingerprint]);

    const repeated = await svc.prepareRestore(path.join(root, 'src', 'Main.bsl'), {
      kind: 'fingerprints',
      fingerprints: [first.fingerprint],
    });
    assert.deepStrictEqual(await svc.commitPrepared(repeated), { added: 0, removed: 0 });
  });

  test('снимок PreparedBaselineChange можно передать в commit без изменений состояния', async () => {
    const entry = makeEntry();
    writeFileBaseline(root, 'baseline.json', []);
    const svc = makeService(makeCheckRunner([entry]));
    const prepared: PreparedBaselineChange = await svc.prepareAccept(path.join(root, 'src', 'Main.bsl'), {
      kind: 'single',
      code: entry.code,
      range: entry.range,
    });
    const result = await svc.commitPrepared(prepared);
    assert.deepStrictEqual(result, { added: 1, removed: 0 });
  });
});
