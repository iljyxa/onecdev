import { blake3Hex } from './BslBlake3';

/** Защищённые правила анализатора: сообщают о сломанной директиве подавления и не подавляются. */
export const PROTECTED_DIAGNOSTIC_CODES: readonly string[] = [
  'UnknownSuppressionCode',
  'SuppressionWithoutCode',
];

export const BSL_ANALYZER_DIAGNOSTIC_SOURCE = 'bsl-analyzer';

export function isProtectedDiagnosticCode(code: string): boolean {
  return PROTECTED_DIAGNOSTIC_CODES.includes(code);
}

export interface BaselineRange {
  readonly start_line: number;
  readonly start_column: number;
  readonly end_line: number;
  readonly end_column: number;
}

export interface BaselineEntry {
  readonly fingerprint: string;
  readonly path: string;
  readonly code: string;
  readonly snippet: string;
  readonly occurrence: number;
  readonly message: string;
  readonly severity: string;
  readonly range: BaselineRange;
}

export interface BaselineScope {
  readonly source_root: string | null;
  readonly extensions: readonly unknown[];
  readonly externals?: readonly unknown[];
}

export interface BaselineFileDocument {
  readonly schema_version: 1;
  readonly scope: BaselineScope;
  readonly diagnostics: readonly BaselineEntry[];
}

export interface BaselineManifestPartition {
  readonly partition_id: string;
  readonly file: string;
  readonly blake3: string;
}

export interface BaselineManifest {
  readonly schema_version: 1;
  readonly generation: string;
  readonly project_scope_fingerprint: string;
  readonly partitions: readonly BaselineManifestPartition[];
}

export interface BaselinePartitionObject {
  readonly schema_version: 2;
  readonly partition: Readonly<Record<string, unknown>>;
  readonly diagnostics: readonly BaselineEntry[];
}

export interface BaselineChangeResult {
  readonly diagnostics: readonly BaselineEntry[];
  readonly added: number;
  readonly removed: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(`${label}: ожидается JSON-объект`);
  }
  return value;
}

function expectKeys(record: Record<string, unknown>, expected: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!expected.includes(key)) {
      fail(`${label}: неизвестное поле «${key}»`);
    }
  }
  for (const key of expected) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      fail(`${label}: отсутствует поле «${key}»`);
    }
  }
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    fail(`${label}: ожидается строка`);
  }
  return value;
}

function expectNonEmptyString(value: unknown, label: string): string {
  const text = expectString(value, label);
  if (text.length === 0) {
    fail(`${label}: строка не должна быть пустой`);
  }
  return text;
}

function expectUint(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail(`${label}: ожидается неотрицательное целое число`);
  }
  return value;
}

function expectHex64(value: unknown, label: string): string {
  const text = expectString(value, label);
  if (!/^[0-9a-f]{64}$/.test(text)) {
    fail(`${label}: ожидается 64 шестнадцатеричных символа в нижнем регистре`);
  }
  return text;
}

function expectOptionalKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string
): void {
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) {
      fail(`${label}: неизвестное поле «${key}»`);
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      fail(`${label}: отсутствует поле «${key}»`);
    }
  }
}

function isValidRelativePath(text: string, allowEmpty: boolean): boolean {
  if (allowEmpty && text.length === 0) {
    return true;
  }
  if (text.length === 0 || text.startsWith('/') || text.includes('\\')) {
    return false;
  }
  return text.split('/').every(
    (component) => component.length > 0 && component !== '.' && component !== '..'
  );
}

function expectRelativePath(value: unknown, label: string, allowEmpty = false): string {
  const text = expectString(value, label);
  if (!isValidRelativePath(text, allowEmpty)) {
    fail(`${label}: ожидается относительный путь с разделителями «/»`);
  }
  return text;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail(`${label}: некорректный JSON (${String(error)})`);
  }
  return expectRecord(parsed, label);
}

function parseRange(value: unknown, label: string): BaselineRange {
  const range = expectRecord(value, label);
  expectKeys(range, ['start_line', 'start_column', 'end_line', 'end_column'], label);
  return {
    start_line: expectUint(range.start_line, `${label}.start_line`),
    start_column: expectUint(range.start_column, `${label}.start_column`),
    end_line: expectUint(range.end_line, `${label}.end_line`),
    end_column: expectUint(range.end_column, `${label}.end_column`),
  };
}

/**
 * Повторяет серверный отпечаток базовой линии v1: BLAKE3 по пути, коду и
 * нормализованному фрагменту с нулевыми разделителями и occurrence (u32 LE).
 * В расширении используется только для проверки целостности чужих записей;
 * новые отпечатки берутся из JSON-вывода CLI анализатора.
 */
export function diagnosticFingerprint(path: string, code: string, snippet: string, occurrence: number): string {
  const chunks: Buffer[] = [
    Buffer.from(path, 'utf8'), Buffer.from([0]),
    Buffer.from(code, 'utf8'), Buffer.from([0]),
    Buffer.from(snippet, 'utf8'), Buffer.from([0]),
  ];
  const occurrenceBytes = Buffer.alloc(4);
  occurrenceBytes.writeUInt32LE(occurrence, 0);
  chunks.push(occurrenceBytes);
  return blake3Hex(Buffer.concat(chunks));
}

export function validateBaselineEntry(value: unknown, label = 'Запись baseline'): BaselineEntry {
  const raw = expectRecord(value, label);
  expectKeys(raw, ['fingerprint', 'path', 'code', 'snippet', 'occurrence', 'message', 'severity', 'range'], label);
  const fingerprint = expectHex64(raw.fingerprint, `${label}.fingerprint`);
  const path = expectRelativePath(raw.path, `${label}.path`);
  const code = expectNonEmptyString(raw.code, `${label}.code`);
  if (isProtectedDiagnosticCode(code)) {
    fail(`${label}: защищённое правило ${code} не может храниться в baseline`);
  }
  const snippet = expectString(raw.snippet, `${label}.snippet`);
  const occurrence = expectUint(raw.occurrence, `${label}.occurrence`);
  const message = expectString(raw.message, `${label}.message`);
  const severity = expectNonEmptyString(raw.severity, `${label}.severity`);
  const range = parseRange(raw.range, `${label}.range`);
  const expected = diagnosticFingerprint(path, code, snippet, occurrence);
  if (fingerprint !== expected) {
    fail(`${label}: отпечаток не совпадает с содержимым записи`);
  }
  return { fingerprint, path, code, snippet, occurrence, message, severity, range };
}

function validateEntries(value: unknown, label: string): BaselineEntry[] {
  if (!Array.isArray(value)) {
    fail(`${label}: ожидается массив diagnostics`);
  }
  const entries: BaselineEntry[] = [];
  const fingerprints = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const entry = validateBaselineEntry(value[index], `${label}.diagnostics[${String(index)}]`);
    if (fingerprints.has(entry.fingerprint)) {
      fail(`${label}: повторяющийся отпечаток ${entry.fingerprint}`);
    }
    fingerprints.add(entry.fingerprint);
    entries.push(entry);
  }
  return entries;
}

function parseExtensionScope(value: unknown, label: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (value !== 'InfoBase' && value !== 'DataSeparation') {
    fail(`${label}: ожидается InfoBase или DataSeparation`);
  }
}

function validateLegacyScopeMarker(
  record: Record<string, unknown>,
  label: string
): void {
  const marker = record.legacyScope;
  if (marker === undefined || marker === null) {
    return;
  }
  if (typeof marker !== 'boolean') {
    fail(`${label}.legacyScope: ожидается логическое значение`);
  }
  if (!marker) {
    fail(`${label}.legacyScope: значение false недопустимо`);
  }
  if (record.scope !== undefined && record.scope !== null) {
    fail(`${label}: legacyScope=true несовместим с явной областью scope`);
  }
}

function parseDependencyScope(value: unknown, label: string): void {
  const dependency = expectRecord(value, label);
  expectOptionalKeys(dependency, ['name'], ['scope', 'legacyScope'], label);
  expectString(dependency.name, `${label}.name`);
  parseExtensionScope(dependency.scope, `${label}.scope`);
  validateLegacyScopeMarker(dependency, label);
}

function parseExtension(value: unknown, label: string): void {
  const extension = expectRecord(value, label);
  expectOptionalKeys(
    extension,
    ['name', 'path', 'depends_on'],
    ['scope', 'legacyScope', 'dependency_scopes'],
    label
  );
  expectString(extension.name, `${label}.name`);
  expectRelativePath(extension.path, `${label}.path`);
  parseExtensionScope(extension.scope, `${label}.scope`);
  validateLegacyScopeMarker(extension, label);
  if (extension.dependency_scopes !== undefined) {
    if (!Array.isArray(extension.dependency_scopes)) {
      fail(`${label}.dependency_scopes: ожидается массив`);
    }
    for (let index = 0; index < extension.dependency_scopes.length; index++) {
      parseDependencyScope(extension.dependency_scopes[index], `${label}.dependency_scopes[${String(index)}]`);
    }
  }
  if (!Array.isArray(extension.depends_on)) {
    fail(`${label}.depends_on: ожидается массив`);
  }
  for (let index = 0; index < extension.depends_on.length; index++) {
    expectString(extension.depends_on[index], `${label}.depends_on[${String(index)}]`);
  }
}

function parseExternal(value: unknown, label: string): void {
  const external = expectRecord(value, label);
  expectOptionalKeys(
    external,
    ['name', 'path'],
    ['configuration_root', 'depends_on'],
    label
  );
  expectString(external.name, `${label}.name`);
  expectRelativePath(external.path, `${label}.path`);
  if (external.configuration_root !== undefined && external.configuration_root !== null) {
    expectRelativePath(external.configuration_root, `${label}.configuration_root`, true);
  }
  if (external.depends_on !== undefined && external.depends_on !== null) {
    if (!Array.isArray(external.depends_on)) {
      fail(`${label}.depends_on: ожидается массив`);
    }
    for (let index = 0; index < external.depends_on.length; index++) {
      expectString(external.depends_on[index], `${label}.depends_on[${String(index)}]`);
    }
  }
}

function parseScope(value: unknown): BaselineScope {
  const scope = expectRecord(value, 'scope');
  expectOptionalKeys(scope, ['source_root', 'extensions'], ['externals'], 'scope');
  const sourceRoot = scope.source_root;
  if (sourceRoot !== null) {
    expectRelativePath(sourceRoot, 'scope.source_root', true);
  }
  if (!Array.isArray(scope.extensions)) {
    fail('scope.extensions: ожидается массив');
  }
  for (let index = 0; index < scope.extensions.length; index++) {
    parseExtension(scope.extensions[index], `scope.extensions[${String(index)}]`);
  }
  let externals: readonly unknown[] | undefined;
  if (scope.externals !== undefined) {
    if (!Array.isArray(scope.externals)) {
      fail('scope.externals: ожидается массив');
    }
    for (let index = 0; index < scope.externals.length; index++) {
      parseExternal(scope.externals[index], `scope.externals[${String(index)}]`);
    }
    if (scope.externals.length > 0) {
      externals = scope.externals;
    }
  }
  return externals === undefined
    ? { source_root: sourceRoot as string | null, extensions: scope.extensions }
    : { source_root: sourceRoot as string | null, extensions: scope.extensions, externals };
}

export function parseBaselineFile(text: string): BaselineFileDocument {
  const raw = parseJsonObject(text, 'Файл baseline');
  if (raw.schema_version !== 1) {
    fail(`Схема файла baseline ${String(raw.schema_version)} не поддерживается (поддерживается версия 1)`);
  }
  expectKeys(raw, ['schema_version', 'scope', 'diagnostics'], 'Файл baseline');
  return {
    schema_version: 1,
    scope: parseScope(raw.scope),
    diagnostics: validateEntries(raw.diagnostics, 'Файл baseline'),
  };
}

export function baselineGeneration(
  projectScopeFingerprint: string,
  partitions: readonly BaselineManifestPartition[]
): string {
  const chunks: Buffer[] = [
    Buffer.from('bsl-analyzer/diagnostics-baseline/generation/v1\0', 'utf8'),
    Buffer.from(projectScopeFingerprint, 'utf8'),
  ];
  for (const partition of partitions) {
    chunks.push(Buffer.from([0]), Buffer.from(partition.partition_id, 'utf8'));
    chunks.push(Buffer.from([0]), Buffer.from(partition.blake3, 'utf8'));
  }
  return blake3Hex(Buffer.concat(chunks));
}

function parseManifestPartition(value: unknown, label: string): BaselineManifestPartition {
  const raw = expectRecord(value, label);
  expectKeys(raw, ['partition_id', 'file', 'blake3'], label);
  return {
    partition_id: expectNonEmptyString(raw.partition_id, `${label}.partition_id`),
    file: expectRelativePath(raw.file, `${label}.file`),
    blake3: expectHex64(raw.blake3, `${label}.blake3`),
  };
}

export function parseBaselineManifest(text: string): BaselineManifest {
  const raw = parseJsonObject(text, 'manifest.json');
  if (raw.schema_version !== 1) {
    fail(`Схема manifest.json ${String(raw.schema_version)} не поддерживается (поддерживается версия 1)`);
  }
  expectKeys(raw, ['schema_version', 'generation', 'project_scope_fingerprint', 'partitions'], 'manifest.json');
  const generation = expectHex64(raw.generation, 'manifest.json.generation');
  const projectScopeFingerprint = expectHex64(
    raw.project_scope_fingerprint,
    'manifest.json.project_scope_fingerprint'
  );
  if (!Array.isArray(raw.partitions)) {
    fail('manifest.json.partitions: ожидается массив');
  }
  const partitions: BaselineManifestPartition[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < raw.partitions.length; index++) {
    const partition = parseManifestPartition(raw.partitions[index], `manifest.json.partitions[${String(index)}]`);
    if (ids.has(partition.partition_id)) {
      fail(`manifest.json: повторяющаяся партиция ${partition.partition_id}`);
    }
    ids.add(partition.partition_id);
    partitions.push(partition);
  }
  if (generation !== baselineGeneration(projectScopeFingerprint, partitions)) {
    fail('manifest.json: generation не соответствует отпечатку области и партициям');
  }
  return { schema_version: 1, generation, project_scope_fingerprint: projectScopeFingerprint, partitions };
}

export function parsePartitionObject(text: string): BaselinePartitionObject {
  const raw = parseJsonObject(text, 'Объект партиции baseline');
  if (raw.schema_version !== 2) {
    fail(`Схема объекта baseline ${String(raw.schema_version)} не поддерживается (поддерживается версия 2)`);
  }
  expectKeys(raw, ['schema_version', 'partition', 'diagnostics'], 'Объект партиции baseline');
  return {
    schema_version: 2,
    partition: expectRecord(raw.partition, 'Объект партиции baseline.partition'),
    diagnostics: validateEntries(raw.diagnostics, 'Объект партиции baseline'),
  };
}

function normalizeEntry(entry: BaselineEntry): BaselineEntry {
  return {
    fingerprint: entry.fingerprint,
    path: entry.path,
    code: entry.code,
    snippet: entry.snippet,
    occurrence: entry.occurrence,
    message: entry.message,
    severity: entry.severity,
    range: {
      start_line: entry.range.start_line,
      start_column: entry.range.start_column,
      end_line: entry.range.end_line,
      end_column: entry.range.end_column,
    },
  };
}

export function serializeBaselineFile(document: BaselineFileDocument): string {
  const scope: Record<string, unknown> = {
    source_root: document.scope.source_root,
    extensions: document.scope.extensions,
  };
  if (document.scope.externals !== undefined && document.scope.externals.length > 0) {
    scope.externals = document.scope.externals;
  }
  return `${JSON.stringify({
    schema_version: 1,
    scope,
    diagnostics: document.diagnostics.map(normalizeEntry),
  }, null, 2)}\n`;
}

export function serializeBaselineManifest(manifest: BaselineManifest): string {
  return `${JSON.stringify({
    schema_version: 1,
    generation: manifest.generation,
    project_scope_fingerprint: manifest.project_scope_fingerprint,
    partitions: manifest.partitions.map((partition) => ({
      partition_id: partition.partition_id,
      file: partition.file,
      blake3: partition.blake3,
    })),
  }, null, 2)}\n`;
}

export function serializePartitionObject(object: BaselinePartitionObject): string {
  return `${JSON.stringify({
    schema_version: 2,
    partition: object.partition,
    diagnostics: object.diagnostics.map(normalizeEntry),
  })}\n`;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function compareBaselineEntries(left: BaselineEntry, right: BaselineEntry): number {
  const pathOrder = compareStrings(left.path, right.path);
  if (pathOrder !== 0) {
    return pathOrder;
  }
  const codeOrder = compareStrings(left.code, right.code);
  if (codeOrder !== 0) {
    return codeOrder;
  }
  const snippetOrder = compareStrings(left.snippet, right.snippet);
  if (snippetOrder !== 0) {
    return snippetOrder;
  }
  return left.occurrence - right.occurrence;
}

export function sortBaselineEntries(entries: readonly BaselineEntry[]): BaselineEntry[] {
  return [...entries].sort(compareBaselineEntries);
}

export function applyBaselineChanges(
  base: readonly BaselineEntry[],
  additions: readonly BaselineEntry[],
  removalFingerprints: readonly string[]
): BaselineChangeResult {
  const removalSet = new Set(removalFingerprints);
  const kept = base.filter((entry) => !removalSet.has(entry.fingerprint));
  const removed = base.length - kept.length;
  const fingerprints = new Set(kept.map((entry) => entry.fingerprint));
  const result = [...kept];
  let added = 0;
  for (const item of additions) {
    const entry = validateBaselineEntry(item, 'Новое замечание baseline');
    if (fingerprints.has(entry.fingerprint)) {
      fail(`Замечание ${entry.code} уже присутствует в baseline`);
    }
    fingerprints.add(entry.fingerprint);
    result.push(entry);
    added++;
  }
  return { diagnostics: sortBaselineEntries(result), added, removed };
}
