import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from '../fs/AtomicFileWriter';
import { realPathOfExistingPrefix } from '../fs/WorkspaceWritePath';
import { buildSnapshotBaselineConfig, parseDiagnosticsBaselineConfig } from '../environment/BslAnalyzerToml';
import {
  BSL_ANALYZER_DIAGNOSTICS_BASELINE_MIN_VERSION,
  probeBslAnalyzerVersion,
  resolveDiagnosticsBaselineSupport,
} from '../environment/BslAnalyzerVersion';
import type { Logger } from '../support/Logger';
import { blake3Hex } from './BslBlake3';
import {
  cliErrorMessage,
  defaultRunCli,
  isPlainRecord,
  parseCliResult,
  type BslBaselineBinaryInfo,
  type BslBaselineCliRunner,
} from './BslBaselineCli';
import {
  conflictError,
  normalizeConfigRelativePath,
  normalizeSourceRelativePath,
  normalizeText,
  replaceObjectFileName,
  resolveManagedBaselinePath,
  sha256Hex,
} from './BslBaselinePaths';
import {
  normalizeLspRangeToCodePoints,
  selectByFingerprints,
  selectSingleEntry,
} from './BslBaselineRanges';
import { BSL_BASELINE_SNAPSHOT_PREFIX } from './BslBaselineSnapshots';
import {
  applyBaselineChanges,
  baselineGeneration,
  type BaselineEntry,
  type BaselineFileDocument,
  type BaselineManifest,
  type BaselineManifestPartition,
  type BaselinePartitionObject,
  type BaselineRange,
  type BaselineScope,
  isProtectedDiagnosticCode,
  parseBaselineFile,
  parseBaselineManifest,
  parsePartitionObject,
  serializeBaselineFile,
  serializeBaselineManifest,
  serializePartitionObject,
  sortBaselineEntries,
  validateBaselineEntry,
} from './BslDiagnosticsBaselineFormat';

export type {
  BslBaselineBinaryInfo,
  BslBaselineCliResult,
  BslBaselineCliRunner,
} from './BslBaselineCli';

/** Настройка отсутствует или не задана: команда может предложить явный сценарий настройки. */
export class BaselineConfigurationRequiredError extends Error {
  constructor(
    message: string,
    readonly reason: 'missing-config' | 'absent-baseline'
  ) {
    super(message);
    this.name = 'BaselineConfigurationRequiredError';
  }
}

export interface BslDiagnosticsBaselineDeps {
  readonly describeBinary: () => BslBaselineBinaryInfo;
  readonly runCli?: BslBaselineCliRunner;
  readonly probeVersion?: (execPath: string) => Promise<string | undefined>;
}

export interface ResolvedBaselineConfig {
  readonly kind: 'file' | 'directory';
  readonly relativePath: string;
  readonly absPath: string;
  readonly configContent: string;
}

export type BaselineDiagnosticSelection =
  | { readonly kind: 'all' }
  | { readonly kind: 'single'; readonly code: string; readonly range: BaselineRange };

export type BaselineRestoreSelection =
  | { readonly kind: 'all' }
  | { readonly kind: 'fingerprints'; readonly fingerprints: readonly string[] };

export interface BaselineSourceSnapshot {
  readonly absPath: string;
  readonly relativePath: string;
  readonly sha256: string;
}

export type BaselineStorageSnapshot =
  | { readonly kind: 'file'; readonly exists: false }
  | { readonly kind: 'file'; readonly exists: true; readonly sha256: string }
  | { readonly kind: 'directory'; readonly exists: false }
  | { readonly kind: 'directory'; readonly exists: true; readonly manifestSha256: string };

export type BaselineSeed =
  | { readonly kind: 'file'; readonly scope: BaselineScope }
  | {
    readonly kind: 'directory';
    readonly projectScopeFingerprint: string;
    readonly partitionId: string;
    readonly partitionObject: BaselinePartitionObject;
    readonly objectFileTemplate: string;
  };

export interface PreparedBaselineChange {
  readonly operation: 'accept' | 'restore';
  readonly config: ResolvedBaselineConfig;
  readonly source: BaselineSourceSnapshot;
  readonly snapshot: BaselineStorageSnapshot;
  readonly seed?: BaselineSeed;
  readonly entriesToAdd: readonly BaselineEntry[];
  readonly fingerprintsToRemove: readonly string[];
  readonly removedEntries: readonly BaselineEntry[];
  readonly protectedSkipped: number;
}

export interface BaselineMutationResult {
  readonly added: number;
  readonly removed: number;
}

interface FileStorageMissing {
  readonly kind: 'file';
  readonly exists: false;
  readonly snapshot: BaselineStorageSnapshot;
}

interface FileStorageExisting {
  readonly kind: 'file';
  readonly exists: true;
  readonly document: BaselineFileDocument;
  readonly sha256: string;
  readonly snapshot: BaselineStorageSnapshot;
}

interface DirectoryStorageMissing {
  readonly kind: 'directory';
  readonly exists: false;
  readonly snapshot: BaselineStorageSnapshot;
}

interface DirectoryStorageExisting {
  readonly kind: 'directory';
  readonly exists: true;
  readonly manifest: BaselineManifest;
  readonly partition: BaselineManifestPartition;
  readonly object: BaselinePartitionObject;
  readonly manifestSha256: string;
  readonly snapshot: BaselineStorageSnapshot;
}

type StorageState = FileStorageMissing | FileStorageExisting | DirectoryStorageMissing | DirectoryStorageExisting;
type ExistingStorageState = FileStorageExisting | DirectoryStorageExisting;

let snapshotCounter = 0;

export class BslDiagnosticsBaselineService {
  private readonly runCli: BslBaselineCliRunner;
  private readonly probeVersion: (execPath: string) => Promise<string | undefined>;

  constructor(
    private readonly workspaceRoot: string,
    private readonly logger: Logger,
    private readonly deps: BslDiagnosticsBaselineDeps
  ) {
    this.runCli = deps.runCli ?? defaultRunCli;
    this.probeVersion = deps.probeVersion ?? probeBslAnalyzerVersion;
  }

  async assertAnalyzerCompatible(): Promise<void> {
    const binary = this.deps.describeBinary();
    if (!fs.existsSync(binary.execPath)) {
      throw new Error(`bsl-analyzer не найден: ${binary.execPath}`);
    }
    const versionText = binary.custom
      ? await this.probeVersion(binary.execPath)
      : binary.installedVersion;
    const support = resolveDiagnosticsBaselineSupport(versionText);
    if (support === 'unknown') {
      throw new Error(
        `Не удалось определить версию bsl-analyzer (${binary.execPath}). `
        + `Требуется версия ${BSL_ANALYZER_DIAGNOSTICS_BASELINE_MIN_VERSION} или новее.`
      );
    }
    if (support === 'unsupported') {
      const versionLine = String(versionText).split(/\r?\n/)[0].trim();
      throw new Error(
        `Версия bsl-analyzer «${versionLine}» не поддерживает [diagnostics.baseline]. `
        + `Требуется версия ${BSL_ANALYZER_DIAGNOSTICS_BASELINE_MIN_VERSION} или новее.`
      );
    }
  }

  async getAcceptedForFile(filePath: string): Promise<BaselineEntry[]> {
    await Promise.resolve();
    const config = this.resolveConfig();
    const relativePath = this.sourceRelativePath(filePath);
    const storage = this.readStorage(config);
    if (!storage.exists) {
      return [];
    }
    const diagnostics = storage.kind === 'file'
      ? storage.document.diagnostics
      : storage.object.diagnostics;
    return sortBaselineEntries(diagnostics.filter((entry) => entry.path === relativePath));
  }

  async prepareAccept(
    filePath: string,
    selection: BaselineDiagnosticSelection
  ): Promise<PreparedBaselineChange> {
    if (selection.kind === 'single' && isProtectedDiagnosticCode(selection.code)) {
      throw new Error(
        `Замечание ${selection.code} защищено: правила UnknownSuppressionCode и SuppressionWithoutCode нельзя принять.`
      );
    }
    const config = this.resolveConfig();
    const source = this.captureSourceFile(filePath);
    let normalizedSelection: BaselineDiagnosticSelection = selection;
    if (selection.kind === 'single') {
      normalizedSelection = {
        kind: 'single',
        code: selection.code,
        range: normalizeLspRangeToCodePoints(
          selection.range,
          fs.readFileSync(source.absPath, 'utf8')
        ),
      };
    }
    const storage = this.readStorage(config);
    let seed: BaselineSeed;
    let allowed: BaselineEntry[];
    let protectedSkipped: number;
    if (storage.exists) {
      seed = this.seedForExisting(storage);
      const diagnostics = storage.kind === 'file'
        ? storage.document.diagnostics
        : storage.object.diagnostics;
      const baselineFingerprints = new Set(diagnostics.map((entry) => entry.fingerprint));
      const collected = await this.collectAddedEntries(source.relativePath, baselineFingerprints);
      allowed = collected.entries;
      protectedSkipped = collected.protectedSkipped;
    } else {
      const created = await this.createSnapshot(config, source.relativePath);
      seed = created.seed;
      allowed = created.entries;
      protectedSkipped = created.protectedSkipped;
    }
    const selected = normalizedSelection.kind === 'all'
      ? sortBaselineEntries(allowed)
      : selectSingleEntry(allowed, normalizedSelection);
    return {
      operation: 'accept',
      config,
      source,
      snapshot: storage.snapshot,
      seed,
      entriesToAdd: selected,
      fingerprintsToRemove: [],
      removedEntries: [],
      protectedSkipped,
    };
  }

  async prepareRestore(
    filePath: string,
    selection: BaselineRestoreSelection
  ): Promise<PreparedBaselineChange> {
    await Promise.resolve();
    const config = this.resolveConfig();
    const source = this.captureSourceFile(filePath);
    const storage = this.readStorage(config);
    if (!storage.exists) {
      return {
        operation: 'restore',
        config,
        source,
        snapshot: storage.snapshot,
        entriesToAdd: [],
        fingerprintsToRemove: [],
        removedEntries: [],
        protectedSkipped: 0,
      };
    }
    const diagnostics = storage.kind === 'file'
      ? storage.document.diagnostics
      : storage.object.diagnostics;
    const fileEntries = diagnostics.filter((entry) => entry.path === source.relativePath);
    const selected = selection.kind === 'all'
      ? fileEntries
      : selectByFingerprints(fileEntries, selection.fingerprints);
    const removedEntries = sortBaselineEntries(selected);
    return {
      operation: 'restore',
      config,
      source,
      snapshot: storage.snapshot,
      entriesToAdd: [],
      fingerprintsToRemove: removedEntries.map((entry) => entry.fingerprint),
      removedEntries,
      protectedSkipped: 0,
    };
  }

  async commitPrepared(prepared: PreparedBaselineChange): Promise<BaselineMutationResult> {
    await Promise.resolve();
    if (prepared.entriesToAdd.length === 0 && prepared.fingerprintsToRemove.length === 0) {
      return { added: 0, removed: 0 };
    }
    this.assertSourceUnchanged(prepared.source);
    const config = this.resolveConfig();
    if (config.kind !== prepared.config.kind
        || config.relativePath !== prepared.config.relativePath
        || config.absPath !== prepared.config.absPath
        || config.configContent !== prepared.config.configContent) {
      throw new Error('Настройка [diagnostics.baseline] изменилась во время операции. Повторите действие.');
    }
    const parent = path.dirname(config.absPath);
    fs.mkdirSync(parent, { recursive: true });
    const lockPath = path.join(parent, `.${path.basename(config.absPath)}.onecdev-baseline-lock`);
    try {
      fs.mkdirSync(lockPath);
    } catch (error) {
      throw new Error(`Не удалось получить блокировку baseline «${lockPath}»: ${String(error)}`, { cause: error });
    }
    try {
      return config.kind === 'file'
        ? this.commitFileBaseline(prepared, config)
        : this.commitDirectoryBaseline(prepared, config, lockPath);
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
    }
  }

  private resolveConfig(): ResolvedBaselineConfig {
    const configPath = path.join(this.workspaceRoot, 'bsl-analyzer.toml');
    if (!fs.existsSync(configPath)) {
      throw new BaselineConfigurationRequiredError(
        'Файл bsl-analyzer.toml не найден. Настройте [diagnostics.baseline] path = "baseline.json" '
        + 'командой «BSL Analyzer: Настроить baseline» в корне проекта.',
        'missing-config'
      );
    }
    const configContent = normalizeText(fs.readFileSync(configPath, 'utf8'));
    const parsed = parseDiagnosticsBaselineConfig(configContent);
    if (parsed.status === 'absent') {
      throw new BaselineConfigurationRequiredError(
        'В bsl-analyzer.toml не настроена секция [diagnostics.baseline]. '
        + 'Добавьте её командой «BSL Analyzer: Настроить baseline».',
        'absent-baseline'
      );
    }
    if (parsed.status === 'unsupported') {
      throw new Error(
        `Настройка [diagnostics.baseline] не поддерживается: ${parsed.detail}. `
        + 'Расширение не изменяет конфигурацию bsl-analyzer.toml.'
      );
    }
    const relativePath = normalizeConfigRelativePath(parsed.path);
    return {
      kind: parsed.status,
      relativePath,
      absPath: realPathOfExistingPrefix(resolveManagedBaselinePath(this.workspaceRoot, relativePath)),
      configContent,
    };
  }

  private sourceRelativePath(filePath: string): string {
    const absolute = path.resolve(filePath);
    return normalizeSourceRelativePath(path.relative(this.workspaceRoot, absolute));
  }

  private captureSourceFile(filePath: string): BaselineSourceSnapshot {
    const absPath = path.resolve(filePath);
    const relativePath = normalizeSourceRelativePath(path.relative(this.workspaceRoot, absPath));
    if (!fs.existsSync(absPath)) {
      throw new Error(`BSL-файл не найден: ${absPath}`);
    }
    const bytes = fs.readFileSync(absPath);
    return { absPath, relativePath, sha256: sha256Hex(bytes) };
  }

  private assertSourceUnchanged(source: BaselineSourceSnapshot): void {
    let current: string;
    try {
      current = sha256Hex(fs.readFileSync(source.absPath));
    } catch {
      throw new Error(`Файл ${source.relativePath} стал недоступен во время операции. Повторите действие.`);
    }
    if (current !== source.sha256) {
      throw new Error(`Файл ${source.relativePath} изменился во время операции. Сохраните файл и повторите действие.`);
    }
  }

  private readStorage(config: ResolvedBaselineConfig): StorageState {
    return config.kind === 'file'
      ? this.readFileStorage(config)
      : this.readDirectoryStorage(config);
  }

  private readFileStorage(config: ResolvedBaselineConfig): FileStorageMissing | FileStorageExisting {
    if (!fs.existsSync(config.absPath)) {
      return { kind: 'file', exists: false, snapshot: { kind: 'file', exists: false } };
    }
    const raw = fs.readFileSync(config.absPath);
    const document = parseBaselineFile(raw.toString('utf8'));
    const sha256 = sha256Hex(raw);
    return {
      kind: 'file',
      exists: true,
      document,
      sha256,
      snapshot: { kind: 'file', exists: true, sha256 },
    };
  }

  private readDirectoryStorage(
    config: ResolvedBaselineConfig
  ): DirectoryStorageMissing | DirectoryStorageExisting {
    if (!fs.existsSync(config.absPath)) {
      return { kind: 'directory', exists: false, snapshot: { kind: 'directory', exists: false } };
    }
    const manifestPath = resolveManagedBaselinePath(config.absPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `Каталог baseline ${config.relativePath} существует, но не содержит manifest.json. `
        + 'Расширение не перезаписывает незнакомый каталог.'
      );
    }
    const manifestRaw = fs.readFileSync(manifestPath);
    const manifest = parseBaselineManifest(manifestRaw.toString('utf8'));
    if (manifest.partitions.length !== 1) {
      throw new Error(
        'Каталогный baseline с несколькими партициями не поддерживается. '
        + 'Используйте одиночную партицию или path-baseline.'
      );
    }
    const partition = manifest.partitions[0];
    const objectAbs = resolveManagedBaselinePath(config.absPath, partition.file);
    if (!fs.existsSync(objectAbs)) {
      throw new Error(`Не найден объект партиции baseline ${partition.file}.`);
    }
    const objectRaw = fs.readFileSync(objectAbs);
    if (blake3Hex(objectRaw) !== partition.blake3) {
      throw new Error(`Повреждённый baseline: объект ${partition.file} не совпадает с manifest.json.`);
    }
    const object = parsePartitionObject(objectRaw.toString('utf8'));
    const manifestSha256 = sha256Hex(manifestRaw);
    return {
      kind: 'directory',
      exists: true,
      manifest,
      partition,
      object,
      manifestSha256,
      snapshot: { kind: 'directory', exists: true, manifestSha256 },
    };
  }

  private seedForExisting(storage: ExistingStorageState): BaselineSeed {
    if (storage.kind === 'file') {
      return { kind: 'file', scope: storage.document.scope };
    }
    return this.directorySeed(storage.manifest, storage.partition, storage.object);
  }

  private directorySeed(
    manifest: BaselineManifest,
    partition: BaselineManifestPartition,
    object: BaselinePartitionObject
  ): BaselineSeed {
    return {
      kind: 'directory',
      projectScopeFingerprint: manifest.project_scope_fingerprint,
      partitionId: partition.partition_id,
      partitionObject: object,
      objectFileTemplate: partition.file,
    };
  }

  private async collectAddedEntries(
    relativePath: string,
    baselineFingerprints: ReadonlySet<string>,
    configName?: string
  ): Promise<{ entries: BaselineEntry[]; protectedSkipped: number }> {
    const binary = this.deps.describeBinary();
    const args = ['diagnostics', 'baseline', 'check', '-s', '.'];
    if (configName !== undefined) {
      args.push('-c', configName);
    }
    args.push('--format', 'json');
    const result = await this.runCli(binary.execPath, args, this.workspaceRoot);
    const data = parseCliResult(result, 'check');
    if (data.operation !== 'checked') {
      throw new Error(`bsl-analyzer вернул неожиданный ответ check: ${String(data.operation)}`);
    }
    const rawDiagnostics = Array.isArray(data.diagnostics) ? data.diagnostics : [];
    const entries: BaselineEntry[] = [];
    let protectedSkipped = 0;
    for (const raw of rawDiagnostics) {
      if (!isPlainRecord(raw)) {
        continue;
      }
      if (raw.path !== relativePath) {
        continue;
      }
      if (typeof raw.code === 'string' && isProtectedDiagnosticCode(raw.code)) {
        protectedSkipped++;
        continue;
      }
      const entry = validateBaselineEntry(raw, 'Ответ bsl-analyzer check');
      if (baselineFingerprints.has(entry.fingerprint)) {
        // CLI `check` возвращает в diagnostics и новые находки, и исчезнувшие записи
        // текущего baseline. Исчезнувшие отличаются по fingerprint и не предлагаются
        // к повторному принятию.
        continue;
      }
      entries.push(entry);
    }
    return { entries, protectedSkipped };
  }

  private async createSnapshot(
    config: ResolvedBaselineConfig,
    relativePath: string
  ): Promise<{ entries: BaselineEntry[]; seed: BaselineSeed; protectedSkipped: number }> {
    const suffix = `${String(process.pid)}-${String(Date.now())}-${String(++snapshotCounter)}`;
    const tempConfigName = `${BSL_BASELINE_SNAPSHOT_PREFIX}${suffix}.toml`;
    const tempBaseRel = `${BSL_BASELINE_SNAPSHOT_PREFIX}${suffix}${config.kind === 'file' ? '.json' : ''}`;
    const tempConfigAbs = path.join(this.workspaceRoot, tempConfigName);
    const tempBaseAbs = path.join(this.workspaceRoot, tempBaseRel);
    try {
      const snapshotConfig = buildSnapshotBaselineConfig(config.configContent, {
        kind: config.kind === 'file' ? 'path' : 'directory',
        path: tempBaseRel,
      });
      fs.writeFileSync(tempConfigAbs, snapshotConfig, 'utf8');
      const binary = this.deps.describeBinary();
      const result = await this.runCli(
        binary.execPath,
        ['diagnostics', 'baseline', 'create', '-s', '.', '-c', tempConfigName, '--format', 'json'],
        this.workspaceRoot
      );
      if (result.code !== 0) {
        throw new Error(`bsl-analyzer diagnostics baseline create: ${cliErrorMessage(result)}`);
      }
      const data = parseCliResult(result, 'create');
      if (data.operation !== 'created' || data.success !== true) {
        throw new Error(`bsl-analyzer вернул неожиданный ответ create: ${String(data.operation)}`);
      }
      let tempDiagnostics: readonly BaselineEntry[];
      let seed: BaselineSeed;
      if (config.kind === 'file') {
        const document = parseBaselineFile(fs.readFileSync(tempBaseAbs, 'utf8'));
        tempDiagnostics = document.diagnostics;
        seed = { kind: 'file', scope: document.scope };
      } else {
        const state = this.readDirectoryStorage({
          kind: 'directory',
          relativePath: tempBaseRel,
          absPath: tempBaseAbs,
          configContent: config.configContent,
        }) as DirectoryStorageExisting;
        tempDiagnostics = state.object.diagnostics;
        seed = this.directorySeed(state.manifest, state.partition, state.object);
      }
      // Снимок `create` не содержит и не отдаёт защищённые правила отдельным полем.
      // Повторный `check` по тому же временному baseline возвращает их как новые —
      // это единственный штатный способ посчитать пропущенные защищённые при
      // отсутствии baseline, поэтому здесь два прохода полного анализа.
      const snapshotFingerprints = new Set(tempDiagnostics.map((entry) => entry.fingerprint));
      const checked = await this.collectAddedEntries(relativePath, snapshotFingerprints, tempConfigName);
      return {
        entries: tempDiagnostics.filter((entry) => entry.path === relativePath),
        seed,
        protectedSkipped: checked.protectedSkipped,
      };
    } finally {
      fs.rmSync(tempConfigAbs, { force: true });
      fs.rmSync(tempBaseAbs, { recursive: true, force: true });
    }
  }

  private commitFileBaseline(
    prepared: PreparedBaselineChange,
    config: ResolvedBaselineConfig
  ): BaselineMutationResult {
    const snapshot = prepared.snapshot as Extract<BaselineStorageSnapshot, { kind: 'file' }>;
    if (!snapshot.exists) {
      if (fs.existsSync(config.absPath)) {
        throw conflictError(config.relativePath);
      }
      const seed = prepared.seed as Extract<BaselineSeed, { kind: 'file' }>;
      const result = applyBaselineChanges([], prepared.entriesToAdd, prepared.fingerprintsToRemove);
      this.writeFileDocument(config, {
        schema_version: 1,
        scope: seed.scope,
        diagnostics: result.diagnostics,
      });
      this.logger.appendLine(`[bsl-baseline] Создан baseline ${config.relativePath}: добавлено ${String(result.added)}, удалено ${String(result.removed)}`);
      return { added: result.added, removed: result.removed };
    }
    const current = this.readFileStorage(config);
    if (!current.exists || current.sha256 !== snapshot.sha256) {
      throw conflictError(config.relativePath);
    }
    const result = applyBaselineChanges(
      current.document.diagnostics,
      prepared.entriesToAdd,
      prepared.fingerprintsToRemove
    );
    this.writeFileDocument(config, {
      schema_version: 1,
      scope: current.document.scope,
      diagnostics: result.diagnostics,
    });
    this.logger.appendLine(
      `[bsl-baseline] Обновлён baseline ${config.relativePath}: добавлено ${String(result.added)}, удалено ${String(result.removed)}`
    );
    return { added: result.added, removed: result.removed };
  }

  private writeFileDocument(config: ResolvedBaselineConfig, document: BaselineFileDocument): void {
    fs.mkdirSync(path.dirname(config.absPath), { recursive: true });
    writeFileAtomic(config.absPath, serializeBaselineFile(document));
  }

  private commitDirectoryBaseline(
    prepared: PreparedBaselineChange,
    config: ResolvedBaselineConfig,
    lockPath: string
  ): BaselineMutationResult {
    const snapshot = prepared.snapshot as Extract<BaselineStorageSnapshot, { kind: 'directory' }>;
    if (!snapshot.exists) {
      if (fs.existsSync(config.absPath)) {
        throw conflictError(config.relativePath);
      }
      const seed = prepared.seed as Extract<BaselineSeed, { kind: 'directory' }>;
      const result = applyBaselineChanges([], prepared.entriesToAdd, prepared.fingerprintsToRemove);
      const nextObject: BaselinePartitionObject = {
        schema_version: 2,
        partition: seed.partitionObject.partition,
        diagnostics: result.diagnostics,
      };
      const objectText = serializePartitionObject(nextObject);
      const hash = blake3Hex(Buffer.from(objectText, 'utf8'));
      const newFile = replaceObjectFileName(seed.objectFileTemplate, hash);
      const partition: BaselineManifestPartition = {
        partition_id: seed.partitionId,
        file: newFile,
        blake3: hash,
      };
      const manifest: BaselineManifest = {
        schema_version: 1,
        generation: baselineGeneration(seed.projectScopeFingerprint, [partition]),
        project_scope_fingerprint: seed.projectScopeFingerprint,
        partitions: [partition],
      };
      const staging = path.join(lockPath, 'baseline');
      this.writeDirectoryBaseline(staging, manifest, objectText, newFile, undefined);
      fs.renameSync(staging, config.absPath);
      this.logger.appendLine(
        `[bsl-baseline] Создан каталог baseline ${config.relativePath}: добавлено ${String(result.added)}, удалено ${String(result.removed)}`
      );
      return { added: result.added, removed: result.removed };
    }
    const current = this.readDirectoryStorage(config);
    if (!current.exists || current.manifestSha256 !== snapshot.manifestSha256) {
      throw conflictError(config.relativePath);
    }
    const result = applyBaselineChanges(
      current.object.diagnostics,
      prepared.entriesToAdd,
      prepared.fingerprintsToRemove
    );
    const nextObject: BaselinePartitionObject = {
      schema_version: 2,
      partition: current.object.partition,
      diagnostics: result.diagnostics,
    };
    const objectText = serializePartitionObject(nextObject);
    const hash = blake3Hex(Buffer.from(objectText, 'utf8'));
    const newFile = replaceObjectFileName(current.partition.file, hash);
    const partition: BaselineManifestPartition = {
      partition_id: current.partition.partition_id,
      file: newFile,
      blake3: hash,
    };
    const manifest: BaselineManifest = {
      schema_version: 1,
      generation: baselineGeneration(current.manifest.project_scope_fingerprint, [partition]),
      project_scope_fingerprint: current.manifest.project_scope_fingerprint,
      partitions: [partition],
    };
    this.writeDirectoryBaseline(config.absPath, manifest, objectText, newFile, current.partition.file);
    this.logger.appendLine(
      `[bsl-baseline] Обновлён каталог baseline ${config.relativePath}: добавлено ${String(result.added)}, удалено ${String(result.removed)}`
    );
    return { added: result.added, removed: result.removed };
  }

  private writeDirectoryBaseline(
    baselineDir: string,
    manifest: BaselineManifest,
    objectText: string,
    newFile: string,
    oldFile: string | undefined
  ): void {
    const newAbs = resolveManagedBaselinePath(baselineDir, newFile);
    fs.mkdirSync(path.dirname(newAbs), { recursive: true });
    writeFileAtomic(newAbs, objectText);
    writeFileAtomic(resolveManagedBaselinePath(baselineDir, 'manifest.json'), serializeBaselineManifest(manifest));
    if (oldFile !== undefined) {
      const oldAbs = resolveManagedBaselinePath(baselineDir, oldFile);
      try {
        fs.rmSync(oldAbs, { force: true });
      } catch (error) {
        this.logger.appendLine(`[bsl-baseline][warn] не удалось удалить старый объект ${oldFile}: ${String(error)}`);
      }
    }
  }
}
