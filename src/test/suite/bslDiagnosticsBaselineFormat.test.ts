import * as assert from 'assert';
import { blake3Hex } from '../../infra/bsl/BslBlake3';
import {
  applyBaselineChanges,
  baselineGeneration,
  compareBaselineEntries,
  diagnosticFingerprint,
  isProtectedDiagnosticCode,
  parseBaselineFile,
  parseBaselineManifest,
  parsePartitionObject,
  serializeBaselineFile,
  serializeBaselineManifest,
  serializePartitionObject,
  sortBaselineEntries,
  validateBaselineEntry,
  type BaselineEntry,
  type BaselineManifest,
  type BaselinePartitionObject,
} from '../../infra/bsl/BslDiagnosticsBaselineFormat';
import { normalizeSourceRelativePath } from '../../infra/bsl/BslBaselinePaths';
import {
  applyDiagnosticsBaselineConfig,
  buildDiagnosticsBaselineSection,
  buildSnapshotBaselineConfig,
  parseDiagnosticsBaselineConfig,
  parseTomlStringValue,
} from '../../infra/environment/BslAnalyzerToml';
import {
  resolveDiagnosticsBaselineSupport,
  type DiagnosticsBaselineSupport,
} from '../../infra/environment/BslAnalyzerVersion';

const BLAKE3_VECTORS: readonly [number, string][] = [
  [0, 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262'],
  [3, 'e1be4d7a8ab5560aa4199eea339849ba8e293d55ca0a81006726d184519e647f'],
  [64, '4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98'],
  [1024, '42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7'],
  [1025, 'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444'],
  [3072, 'b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2'],
  [5120, '9cadc15fed8b5d854562b26a9536d9707cadeda9b143978f319ab34230535833'],
];

function vectorInput(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index++) {
    bytes[index] = index % 251;
  }
  return bytes;
}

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
  const fingerprint = overrides.fingerprint
    ?? diagnosticFingerprint(
      overrides.path ?? base.path,
      overrides.code ?? base.code,
      overrides.snippet ?? base.snippet,
      overrides.occurrence ?? base.occurrence
    );
  return { ...base, ...overrides, fingerprint };
}

function makeManifest(): BaselineManifest {
  const blake3 = blake3Hex(Buffer.from('object', 'utf8'));
  const scope = 'a'.repeat(64);
  const partition = { partition_id: 'main', file: `objects/main/${blake3}.json`, blake3 };
  return {
    schema_version: 1,
    generation: baselineGeneration(scope, [partition]),
    project_scope_fingerprint: scope,
    partitions: [partition],
  };
}

function makeObject(): BaselinePartitionObject {
  return {
    schema_version: 2,
    partition: { kind: 'main', path: 'src' },
    diagnostics: [makeEntry()],
  };
}

suite('BslBlake3 и отпечаток baseline', () => {
  for (const [length, expected] of BLAKE3_VECTORS) {
    test(`BLAKE3 официальный вектор длины ${String(length)}`, () => {
      assert.strictEqual(blake3Hex(vectorInput(length)), expected);
    });
  }

  test('отпечаток совпадает с записью реального bsl-analyzer 0.4.10', () => {
    assert.strictEqual(
      diagnosticFingerprint('src/Main.bsl', 'SelfAssign', 'А = А;', 0),
      'c9a1c63867dd88d7d1ddeff1f272d564ff62a1e72ccb3609e3d69e24e79ab3c9'
    );
  });

  test('generation каталога совпадает с реальным manifest.json bsl-analyzer 0.4.10', () => {
    assert.strictEqual(
      baselineGeneration(
        '981a8dd49fe727f3c7440dcc0b6448680f0c0c60ea002aa55d6f5a16558e8183',
        [{
          partition_id: 'main',
          file: 'objects/main/f3f97a1b56a15a0119854eaf9b137e5550e398e4707767103b035de1ddd102d2.json',
          blake3: 'f3f97a1b56a15a0119854eaf9b137e5550e398e4707767103b035de1ddd102d2',
        }]
      ),
      'dfcb17b4a8a08bfbb07d80ca1640c624a9f50d68221f371f084750db74e930ee'
    );
  });

  test('защищённые правила распознаются', () => {
    assert.strictEqual(isProtectedDiagnosticCode('UnknownSuppressionCode'), true);
    assert.strictEqual(isProtectedDiagnosticCode('SuppressionWithoutCode'), true);
    assert.strictEqual(isProtectedDiagnosticCode('SelfAssign'), false);
  });
});

suite('Формат baseline — записи и файл schema 1', () => {
  test('валидная запись нормализуется', () => {
    const raw = makeEntry();
    assert.deepStrictEqual(validateBaselineEntry(raw), raw);
  });

  const invalidEntries: [string, unknown][] = [
    ['не объект', 'string'],
    ['null', null],
    ['массив', []],
    ['неизвестное поле', { ...makeEntry(), extra: 1 }],
    ['нет поля', (() => { const rest = { ...makeEntry() } as Record<string, unknown>; Reflect.deleteProperty(rest, 'message'); return rest; })()],
    ['fingerprint не строка', { ...makeEntry(), fingerprint: 1 }],
    ['fingerprint не hex', { ...makeEntry(), fingerprint: 'z'.repeat(64) }],
    ['fingerprint не совпадает', { ...makeEntry(), fingerprint: 'a'.repeat(64) }],
    ['path не строка', { ...makeEntry(), path: 1 }],
    ['path пустой', { ...makeEntry(), path: '' }],
    ['path абсолютный', { ...makeEntry(), path: '/src/Main.bsl' }],
    ['path с обратным слэшем', { ...makeEntry(), path: 'src\\Main.bsl' }],
    ['path с пустым компонентом', { ...makeEntry(), path: 'src//Main.bsl' }],
    ['path с точкой', { ...makeEntry(), path: './Main.bsl' }],
    ['path с ..', { ...makeEntry(), path: 'src/../Main.bsl' }],
    ['code не строка', { ...makeEntry(), code: 1 }],
    ['code пустой', { ...makeEntry(), code: '' }],
    ['code защищённый', { ...makeEntry(), code: 'UnknownSuppressionCode' }],
    ['snippet не строка', { ...makeEntry(), snippet: 1 }],
    ['occurrence не число', { ...makeEntry(), occurrence: '0' }],
    ['occurrence дробный', { ...makeEntry(), occurrence: 1.5 }],
    ['occurrence отрицательный', { ...makeEntry(), occurrence: -1 }],
    ['occurrence больше u32', { ...makeEntry(), occurrence: 0x1_0000_0000 }],
    ['message не строка', { ...makeEntry(), message: 1 }],
    ['severity не строка', { ...makeEntry(), severity: 1 }],
    ['severity пустой', { ...makeEntry(), severity: '' }],
    ['range не объект', { ...makeEntry(), range: '1:4-1:9' }],
    ['range с лишним полем', { ...makeEntry(), range: { ...makeEntry().range, extra: 1 } }],
    ['range без поля', { ...makeEntry(), range: { start_line: 1, start_column: 4, end_line: 1 } }],
    ['range с некорректным полем', { ...makeEntry(), range: { ...makeEntry().range, start_line: -1 } }],
  ];
  for (const [name, value] of invalidEntries) {
    test(`validateBaselineEntry отклоняет: ${name}`, () => {
      assert.throws(() => validateBaselineEntry(value), /baseline|Запись|range|scope/i);
    });
  }

  test('parseBaselineFile читает scope с null и расширениями, serialize каноничен', () => {
    const legacyExtension = {
      name: 'Ext',
      path: 'src/cfe/Ext',
      legacyScope: true,
      dependency_scopes: [{ name: 'Dep', legacyScope: true }],
      depends_on: ['Dep'],
    };
    const document = {
      schema_version: 1 as const,
      scope: { source_root: null, extensions: [legacyExtension] },
      diagnostics: [makeEntry()],
    };
    const text = serializeBaselineFile(document);
    assert.ok(text.endsWith('\n'));
    assert.deepStrictEqual(parseBaselineFile(text), document);

    const scoped = {
      schema_version: 1 as const,
      scope: {
        source_root: 'src/cf',
        extensions: [{
          name: 'Ext',
          path: 'src/cfe/Ext',
          scope: 'InfoBase',
          dependency_scopes: [{ name: 'Dep', scope: 'DataSeparation' }],
          depends_on: ['Dep'],
        }],
      },
      diagnostics: [makeEntry()],
    };
    assert.deepStrictEqual(parseBaselineFile(serializeBaselineFile(scoped)), scoped);

    const markerless = {
      schema_version: 1 as const,
      scope: {
        source_root: '',
        extensions: [{
          name: 'Ext',
          path: 'src/cfe/Ext',
          scope: null,
          legacyScope: null,
          dependency_scopes: [{ name: 'Dep', scope: null, legacyScope: null }],
          depends_on: [],
        }],
      },
      diagnostics: [],
    };
    assert.deepStrictEqual(parseBaselineFile(serializeBaselineFile(markerless)), markerless);

    const minimal = {
      schema_version: 1 as const,
      scope: { source_root: 'src', extensions: [{ name: 'Ext', path: 'src/cfe/Ext', depends_on: [] }] },
      diagnostics: [],
    };
    assert.deepStrictEqual(parseBaselineFile(serializeBaselineFile(minimal)), minimal);

    const legacyWithNullScope = {
      schema_version: 1 as const,
      scope: {
        source_root: null,
        extensions: [{ name: 'Ext', path: 'src/cfe/Ext', scope: null, legacyScope: true, depends_on: [] }],
      },
      diagnostics: [],
    };
    assert.deepStrictEqual(
      parseBaselineFile(serializeBaselineFile(legacyWithNullScope)),
      legacyWithNullScope
    );
  });

  test('parseBaselineFile читает и сохраняет scope.externals, пустой список опускается', () => {
    const document = {
      schema_version: 1 as const,
      scope: {
        source_root: 'src',
        extensions: [],
        externals: [
          { name: 'Processor', path: 'src/epf/Processor', depends_on: ['Ext'] },
          { name: 'Report', path: 'src/erf/Report', configuration_root: 'src', depends_on: [] },
          { name: 'NoDeps', path: 'src/epf/NoDeps' },
          { name: 'NullFields', path: 'src/epf/Null', configuration_root: null, depends_on: null },
        ],
      },
      diagnostics: [],
    };
    const text = serializeBaselineFile(document);
    assert.ok(text.includes('"externals"'));
    assert.deepStrictEqual(parseBaselineFile(text), document);

    const emptyScope = {
      schema_version: 1 as const,
      scope: { source_root: 'src', extensions: [], externals: [] },
      diagnostics: [],
    };
    assert.strictEqual(serializeBaselineFile(emptyScope).includes('"externals"'), false);
    assert.deepStrictEqual(
      parseBaselineFile(JSON.stringify({
        schema_version: 1,
        scope: { source_root: 'src', extensions: [], externals: [] },
        diagnostics: [],
      })),
      { schema_version: 1, scope: { source_root: 'src', extensions: [] }, diagnostics: [] }
    );
  });

  const scopeFile = (scope: unknown): string =>
    JSON.stringify({ schema_version: 1, scope, diagnostics: [] });
  const invalidFiles: [string, string][] = [
    ['некорректный JSON', '{'],
    ['не объект', '[]'],
    ['схема 2', JSON.stringify({ schema_version: 2, scope: { source_root: 'src', extensions: [] }, diagnostics: [] })],
    ['неизвестное поле', JSON.stringify({ schema_version: 1, scope: { source_root: 'src', extensions: [] }, diagnostics: [], extra: 1 })],
    ['scope не объект', JSON.stringify({ schema_version: 1, scope: [], diagnostics: [] })],
    ['source_root неверный', scopeFile({ source_root: 1, extensions: [] })],
    ['source_root абсолютный', scopeFile({ source_root: '/src', extensions: [] })],
    ['source_root с обратным слэшем', scopeFile({ source_root: 'src\\cf', extensions: [] })],
    ['source_root с ..', scopeFile({ source_root: 'src/../cf', extensions: [] })],
    ['source_root с пустым компонентом', scopeFile({ source_root: 'src//cf', extensions: [] })],
    ['source_root с точкой', scopeFile({ source_root: './src', extensions: [] })],
    ['extensions не массив', scopeFile({ source_root: 'src', extensions: {} })],
    ['расширение не объект', scopeFile({ source_root: 'src', extensions: [null] })],
    ['расширение с лишним полем', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', depends_on: [], extra: 1 }] })],
    ['расширение без name', scopeFile({ source_root: 'src', extensions: [{ path: 'src/e', depends_on: [] }] })],
    ['расширение без path', scopeFile({ source_root: 'src', extensions: [{ name: 'E', depends_on: [] }] })],
    ['расширение без depends_on', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e' }] })],
    ['расширение с пустым path', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: '', depends_on: [] }] })],
    ['расширение с абсолютным path', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: '/src/e', depends_on: [] }] })],
    ['расширение с .. в path', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: '../e', depends_on: [] }] })],
    ['расширение с неверной областью', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', scope: 'Other', depends_on: [] }] })],
    ['расширение с legacyScope не boolean', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', legacyScope: 'true', depends_on: [] }] })],
    ['расширение с legacyScope=false', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', legacyScope: false, depends_on: [] }] })],
    ['расширение с противоречивым legacyScope', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', scope: 'InfoBase', legacyScope: true, depends_on: [] }] })],
    ['dependency_scopes не массив', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: {}, depends_on: [] }] })],
    ['зависимость не объект', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [null], depends_on: [] }] })],
    ['зависимость с лишним полем', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [{ name: 'D', extra: 1 }], depends_on: [] }] })],
    ['зависимость без name', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [{ scope: 'InfoBase' }], depends_on: [] }] })],
    ['зависимость с неверной областью', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [{ name: 'D', scope: 1 }], depends_on: [] }] })],
    ['зависимость с legacyScope=false', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [{ name: 'D', legacyScope: false }], depends_on: [] }] })],
    ['зависимость с противоречивым legacyScope', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', dependency_scopes: [{ name: 'D', scope: 'InfoBase', legacyScope: true }], depends_on: [] }] })],
    ['externals не массив', scopeFile({ source_root: 'src', extensions: [], externals: {} })],
    ['внешний объект не объект', scopeFile({ source_root: 'src', extensions: [], externals: [null] })],
    ['внешний объект с лишним полем', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: 'src/e', extra: 1 }] })],
    ['внешний объект без name', scopeFile({ source_root: 'src', extensions: [], externals: [{ path: 'src/e' }] })],
    ['внешний объект без path', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E' }] })],
    ['внешний объект с name не строкой', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 1, path: 'src/e' }] })],
    ['внешний объект с пустым path', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: '' }] })],
    ['внешний объект с .. в path', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: '../e' }] })],
    ['внешний объект с абсолютным configuration_root', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: 'src/e', configuration_root: '/src' }] })],
    ['внешний объект с depends_on не массив', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: 'src/e', depends_on: 'D' }] })],
    ['внешний объект с depends_on не строка', scopeFile({ source_root: 'src', extensions: [], externals: [{ name: 'E', path: 'src/e', depends_on: [1] }] })],
    ['depends_on не массив', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', depends_on: 'D' }] })],
    ['depends_on не строка', scopeFile({ source_root: 'src', extensions: [{ name: 'E', path: 'src/e', depends_on: [1] }] })],
    ['diagnostics не массив', JSON.stringify({ schema_version: 1, scope: { source_root: 'src', extensions: [] }, diagnostics: {} })],
    ['повтор отпечатка', JSON.stringify({ schema_version: 1, scope: { source_root: 'src', extensions: [] }, diagnostics: [makeEntry(), makeEntry()] })],
  ];
  for (const [name, text] of invalidFiles) {
    test(`parseBaselineFile отклоняет: ${name}`, () => {
      assert.throws(() => parseBaselineFile(text), /baseline|scope|diagnostics|Схема|JSON/i);
    });
  }
});

suite('Формат baseline — каталог schema 2', () => {
  test('manifest и объект читаются и сериализуются roundtrip', () => {
    const manifest = makeManifest();
    const manifestText = serializeBaselineManifest(manifest);
    assert.ok(manifestText.endsWith('\n'));
    assert.strictEqual(manifestText.includes('\n  "schema_version": 1,'), true);
    assert.deepStrictEqual(parseBaselineManifest(manifestText), manifest);

    const object = makeObject();
    const objectText = serializePartitionObject(object);
    assert.strictEqual(objectText.endsWith('\n'), true);
    assert.ok(objectText.startsWith('{"schema_version":2,"partition":{"kind":"main","path":"src"},"diagnostics":['));
    assert.deepStrictEqual(parsePartitionObject(objectText), object);
  });

  const invalidManifests: [string, string][] = [
    ['JSON', '{'],
    ['не объект', '[]'],
    ['схема 2', JSON.stringify({ ...makeManifest(), schema_version: 2 })],
    ['неизвестное поле', JSON.stringify({ ...makeManifest(), extra: 1 })],
    ['generation не hex', JSON.stringify({ ...makeManifest(), generation: 'x'.repeat(64) })],
    ['scope fingerprint не hex', JSON.stringify({ ...makeManifest(), project_scope_fingerprint: 'x'.repeat(64) })],
    ['partitions не массив', JSON.stringify({ ...makeManifest(), partitions: {} })],
    ['partitions пустой id', JSON.stringify({ ...makeManifest(), partitions: [{ ...makeManifest().partitions[0], partition_id: '' }] })],
    ['partitions неверный файл', JSON.stringify({ ...makeManifest(), partitions: [{ ...makeManifest().partitions[0], file: '../x.json' }] })],
    ['partitions неверный blake3', JSON.stringify({ ...makeManifest(), partitions: [{ ...makeManifest().partitions[0], blake3: 'x'.repeat(64) }] })],
    ['partitions дубликат id', JSON.stringify((() => {
      const manifest = makeManifest();
      return { ...manifest, partitions: [manifest.partitions[0], manifest.partitions[0]] };
    })())],
    ['generation не совпадает', JSON.stringify((() => {
      const manifest = makeManifest();
      return { ...manifest, generation: 'a'.repeat(64) };
    })())],
    ['partitions не объект', JSON.stringify({ ...makeManifest(), partitions: ['x'] })],
  ];
  for (const [name, text] of invalidManifests) {
    test(`parseBaselineManifest отклоняет: ${name}`, () => {
      assert.throws(() => parseBaselineManifest(text), /manifest|manifest\.json|Схема|JSON|generation|partitions|scope/i);
    });
  }

  const invalidObjects: [string, string][] = [
    ['JSON', '{'],
    ['не объект', '[]'],
    ['схема 1', JSON.stringify({ ...makeObject(), schema_version: 1 })],
    ['схема 3', JSON.stringify({ ...makeObject(), schema_version: 3 })],
    ['неизвестное поле', JSON.stringify({ ...makeObject(), extra: 1 })],
    ['partition не объект', JSON.stringify({ ...makeObject(), partition: [] })],
    ['diagnostics не массив', JSON.stringify({ ...makeObject(), diagnostics: {} })],
  ];
  for (const [name, text] of invalidObjects) {
    test(`parsePartitionObject отклоняет: ${name}`, () => {
      assert.throws(() => parsePartitionObject(text), /baseline|Схема|JSON|partition|diagnostics/i);
    });
  }
});

suite('Формат baseline — сортировка и изменения', () => {
  const first = makeEntry({ path: 'src/A.bsl', code: 'A', snippet: 'a', occurrence: 0 });
  const secondPath = makeEntry({ path: 'src/B.bsl', code: 'A', snippet: 'a', occurrence: 0 });
  const secondCode = makeEntry({ path: 'src/A.bsl', code: 'B', snippet: 'a', occurrence: 0 });
  const secondSnippet = makeEntry({ path: 'src/A.bsl', code: 'A', snippet: 'b', occurrence: 0 });
  const secondOccurrence = makeEntry({ path: 'src/A.bsl', code: 'A', snippet: 'a', occurrence: 1 });

  test('сравнение учитывает путь, код, фрагмент и occurrence', () => {
    assert.ok(compareBaselineEntries(first, secondPath) < 0);
    assert.ok(compareBaselineEntries(secondPath, first) > 0);
    assert.ok(compareBaselineEntries(first, secondCode) < 0);
    assert.ok(compareBaselineEntries(first, secondSnippet) < 0);
    assert.ok(compareBaselineEntries(first, secondOccurrence) < 0);
    assert.strictEqual(compareBaselineEntries(first, makeEntry({ path: 'src/A.bsl', code: 'A', snippet: 'a', occurrence: 0 })), 0);
  });

  test('sortBaselineEntries сортирует и не меняет исходный массив', () => {
    const source = [secondOccurrence, secondSnippet, secondCode, secondPath, first];
    const copy = [...source];
    const sorted = sortBaselineEntries(source);
    assert.deepStrictEqual(source, copy);
    assert.deepStrictEqual(sorted.map((entry) => entry.path + '/' + entry.code + '/' + entry.snippet + '/' + String(entry.occurrence)), [
      'src/A.bsl/A/a/0',
      'src/A.bsl/A/a/1',
      'src/A.bsl/A/b/0',
      'src/A.bsl/B/a/0',
      'src/B.bsl/A/a/0',
    ]);
  });

  test('applyBaselineChanges добавляет, удаляет и сохраняет чужие записи', () => {
    const kept = makeEntry({ path: 'src/Other.bsl', code: 'Other' });
    const added = makeEntry({ path: 'src/Main.bsl', code: 'SelfAssign' });
    const result = applyBaselineChanges([first, kept], [added], [first.fingerprint]);
    assert.strictEqual(result.added, 1);
    assert.strictEqual(result.removed, 1);
    assert.deepStrictEqual(result.diagnostics.map((entry) => entry.path), ['src/Main.bsl', 'src/Other.bsl']);
    const noChange = applyBaselineChanges([kept], [], ['нет-такого']);
    assert.deepStrictEqual(noChange, { diagnostics: [kept], added: 0, removed: 0 });
  });

  test('applyBaselineChanges отклоняет дубль и защищённую запись', () => {
    const entry = makeEntry();
    assert.throws(() => applyBaselineChanges([entry], [entry], []), /уже присутствует/);
    const protectedEntry = makeEntry({ code: 'SuppressionWithoutCode' });
    assert.throws(() => applyBaselineChanges([], [protectedEntry], []), /защищённое/i);
  });
});

suite('BslAnalyzerToml — [diagnostics.baseline] и строковые значения', () => {
  test('parseTomlStringValue разбирает basic и literal строки', () => {
    assert.strictEqual(parseTomlStringValue('"baseline.json"'), 'baseline.json');
    assert.strictEqual(parseTomlStringValue('"a\\"b"'), 'a"b');
    assert.strictEqual(parseTomlStringValue('\'baseline.json\''), 'baseline.json');
    assert.strictEqual(parseTomlStringValue('"x" # комментарий'), undefined);
    assert.strictEqual(parseTomlStringValue('"x" лишнее'), undefined);
    assert.strictEqual(parseTomlStringValue('"""x"""'), undefined);
    assert.strictEqual(parseTomlStringValue('\'\'\'x\'\'\''), undefined);
    assert.strictEqual(parseTomlStringValue('123'), undefined);
    assert.strictEqual(parseTomlStringValue('"'), undefined);
    assert.strictEqual(parseTomlStringValue('\''), undefined);
  });

  test('parseDiagnosticsBaselineConfig: path, directory, комментарии и пробелы', () => {
    assert.deepStrictEqual(
      parseDiagnosticsBaselineConfig('[source]\nroot = "src"\n'),
      { status: 'absent' }
    );
    assert.deepStrictEqual(
      parseDiagnosticsBaselineConfig('[diagnostics.baseline]\npath = "baseline.json" # git\n'),
      { status: 'file', path: 'baseline.json' }
    );
    assert.deepStrictEqual(
      parseDiagnosticsBaselineConfig('[diagnostics.baseline]\ndirectory = \'baselines\'\n'),
      { status: 'directory', path: 'baselines' }
    );
    assert.deepStrictEqual(
      parseDiagnosticsBaselineConfig('root = 1\n[diagnostics.baseline]\npath = "sub/base.json"'),
      { status: 'file', path: 'sub/base.json' }
    );
  });

  const unsupportedConfigs: [string, string, RegExp][] = [
    ['пустая секция', '[diagnostics.baseline]\n', /не задан path или directory/],
    ['path и directory', '[diagnostics.baseline]\npath = "a"\ndirectory = "b"\n', /взаимоисключающие/],
    ['include', '[diagnostics.baseline]\npath = "a"\ninclude = ["main"]\n', /не поддерживается/],
    ['groups', '[diagnostics.baseline]\npath = "a"\ngroups = []\n', /не поддерживается/],
    ['groups table', '[diagnostics.baseline]\npath = "a"\n[[diagnostics.baseline.groups]]\nname = "x"\n', /несколько секций|раздельный/],
    ['только groups table', '[[diagnostics.baseline.groups]]\nname = "x"\n', /раздельный/],
    ['массив diagnostics.baseline', '[[diagnostics.baseline]]\npath = "a"\n', /раздельный/],
    ['path не строка', '[diagnostics.baseline]\npath = 1\n', /должен быть строкой/],
    ['пустой path', '[diagnostics.baseline]\npath = "  "\n', /не должен быть пустым/],
    ['root dotted', 'diagnostics.baseline.path = "a"\n', /вне секции/],
    ['diagnostics inline', '[diagnostics]\nbaseline = { path = "a" }\n', /внутри \[diagnostics\]/],
    ['diagnostics inline nested', '[diagnostics]\nbaseline.path = "a"\n', /внутри \[diagnostics\]/],
    ['root diagnostics inline', 'diagnostics = { baseline = { path = "a" } }\n', /в корне документа/],
    ['root diagnostics dotted', 'diagnostics.x = 1\n', /в корне документа/],
    ['duplicate path', '[diagnostics.baseline]\npath = "a"\npath = "b"\n', /несколько раз/],
    ['duplicate directory', '[diagnostics.baseline]\ndirectory = "a"\ndirectory = "b"\n', /несколько раз/],
  ];
  for (const [name, content, pattern] of unsupportedConfigs) {
    test(`parseDiagnosticsBaselineConfig отклоняет: ${name}`, () => {
      const parsed = parseDiagnosticsBaselineConfig(content);
      assert.strictEqual(parsed.status, 'unsupported');
      assert.match((parsed as { detail: string }).detail, pattern);
    });
  }

  test('parseDiagnosticsBaselineConfig игнорирует не-заголовок и [diagnostics] без baseline', () => {
    const content = ['[', '[diagnostics]', 'parameters = true', '[diagnostics.baseline]', 'path = "b.json"', ''].join('\n');
    assert.deepStrictEqual(parseDiagnosticsBaselineConfig(content), { status: 'file', path: 'b.json' });
  });

  test('applyDiagnosticsBaselineConfig добавляет секцию в существующий, пустой и комментарный текст', () => {
    assert.strictEqual(
      buildDiagnosticsBaselineSection({ kind: 'path', path: 'base".json' }),
      '[diagnostics.baseline]\npath = "base\\".json"\n'
    );
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('[source]\nroot = "src"\n', { kind: 'path', path: 'baseline.json' }),
      {
        status: 'added',
        content: '[source]\nroot = "src"\n\n[diagnostics.baseline]\npath = "baseline.json"\n',
        section: '[diagnostics.baseline]\npath = "baseline.json"\n',
      }
    );
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('# комментарий\n', { kind: 'directory', path: 'baselines' }),
      {
        status: 'added',
        content: '# комментарий\n\n[diagnostics.baseline]\ndirectory = "baselines"\n',
        section: '[diagnostics.baseline]\ndirectory = "baselines"\n',
      }
    );
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('', { kind: 'path', path: 'baseline.json' }),
      {
        status: 'added',
        content: '[diagnostics.baseline]\npath = "baseline.json"\n',
        section: '[diagnostics.baseline]\npath = "baseline.json"\n',
      }
    );
  });

  test('applyDiagnosticsBaselineConfig не меняет настроенную и неподдерживаемую формы', () => {
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('[diagnostics.baseline]\npath = "real.json"\n', {
        kind: 'directory',
        path: 'baselines',
      }),
      { status: 'unchanged', kind: 'path', path: 'real.json' }
    );
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('[diagnostics.baseline]\ndirectory = "real"\n', {
        kind: 'path',
        path: 'baseline.json',
      }),
      { status: 'unchanged', kind: 'directory', path: 'real' }
    );
    assert.deepStrictEqual(
      applyDiagnosticsBaselineConfig('[diagnostics.baseline]\npath = "a"\ninclude = ["main"]\n', {
        kind: 'path',
        path: 'baseline.json',
      }),
      { status: 'unsupported', detail: 'ключ «include» в [diagnostics.baseline] не поддерживается' }
    );
    assert.strictEqual(
      applyDiagnosticsBaselineConfig('diagnostics.baseline = { path = "a" }\n', {
        kind: 'path',
        path: 'baseline.json',
      }).status,
      'unsupported'
    );
  });

  test('buildSnapshotBaselineConfig заменяет/удаляет секцию и добавляет при отсутствии', () => {
    const withExisting = '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "real.json"\n[server]\nport = 0\n';
    assert.strictEqual(
      buildSnapshotBaselineConfig(withExisting, { kind: 'path', path: '.onecdev/snap.json' }),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = ".onecdev/snap.json"\n[server]\nport = 0\n'
    );
    assert.strictEqual(
      buildSnapshotBaselineConfig(withExisting, { kind: 'directory', path: '.onecdev/snap-dir' }),
      '[source]\nroot = "src"\n[diagnostics.baseline]\ndirectory = ".onecdev/snap-dir"\n[server]\nport = 0\n'
    );
    assert.strictEqual(
      buildSnapshotBaselineConfig('[source]\nroot = "src"\n', { kind: 'path', path: 'snap.json' }),
      '[source]\nroot = "src"\n\n[diagnostics.baseline]\npath = "snap.json"\n'
    );
    const withNested = '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "a"\n[[diagnostics.baseline.groups]]\nname = "x"\n[server]\nport = 0\n';
    assert.strictEqual(
      buildSnapshotBaselineConfig(withNested, { kind: 'path', path: 'snap.json' }),
      '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "snap.json"\n[server]\nport = 0\n'
    );
  });
});

suite('Версия анализатора и относительные пути baseline', () => {
  const cases: [string | undefined, DiagnosticsBaselineSupport][] = [
    ['0.4.6', 'unsupported'],
    ['0.4.7', 'supported'],
    ['bsl-analyzer 0.4.10\nbsl-analyzer-launcher 0.2.85', 'supported'],
    [undefined, 'unknown'],
    ['garbage', 'unknown'],
  ];
  for (const [text, expected] of cases) {
    test(`resolveDiagnosticsBaselineSupport(${JSON.stringify(text)}) = ${expected}`, () => {
      assert.strictEqual(resolveDiagnosticsBaselineSupport(text), expected);
    });
  }

  test('normalizeSourceRelativePath переводит разделители и отклоняет выход за проект', () => {
    assert.strictEqual(normalizeSourceRelativePath('src/Main.bsl'), 'src/Main.bsl');
    assert.strictEqual(normalizeSourceRelativePath('src\\Main.bsl', '\\'), 'src/Main.bsl');
    for (const bad of ['', '..', '../x', '../src/Main.bsl']) {
      assert.throws(() => normalizeSourceRelativePath(bad), /вне проекта/);
    }
    assert.throws(() => normalizeSourceRelativePath('/src/Main.bsl'), /вне проекта/);
    assert.throws(() => normalizeSourceRelativePath('C:/src/Main.bsl'), /вне проекта/);
  });
});
