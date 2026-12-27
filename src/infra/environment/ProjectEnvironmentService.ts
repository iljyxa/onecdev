import * as fs from 'fs';
import * as path from 'path';
import {
  type InstalledOnecPlatform,
  scanInstalledOnecPlatforms,
  resolveV8PathHintFromVersion,
} from '../process';
import {
  type InfoBaseRegistryScanResult,
  InfoBaseRegistryService,
  type RegisteredInfoBase,
} from './InfoBaseRegistryService';
import type { ProjectSecretStorage } from './ProjectSecretStorage';
import { parseJsonObjectText, writeJsonPreservingStyle } from '../fs/JsonTextFile';
import { isPathInsideRoot, pathKey, physicalPath } from '../fs/PathKey';

export interface ProjectLaunchSettings {
  readonly ibConnection: string;
  readonly dbUser: string;
  /**
   * Признак того, что пароль подключения к базе сохранён в `ProjectSecretStorage`.
   * Сам пароль в снапшот (уходящий в webview) не попадает — вместо него флаг.
   */
  readonly dbPasswordSet: boolean;
  readonly platformPath: string;
  readonly v8Version: string;
}

export interface ProjectEnvironmentSnapshot {
  readonly envPath: string;
  readonly settings: ProjectLaunchSettings;
  readonly platforms: InstalledOnecPlatform[];
  readonly bases: RegisteredInfoBase[];
  readonly sources: string[];
  readonly warnings: string[];
}

export interface SaveProjectEnvironmentInput {
  readonly platformPath: string;
  readonly baseId: string;
  readonly dbUser: string;
  readonly dbPassword: string;
}

export interface UpdateProjectEnvironmentInput {
  readonly ibConnection?: string;
  readonly dbUser?: string;
  readonly platformPath?: string;
  readonly v8Version?: string;
}

const DB_PASSWORD_STORAGE_ERROR = 'Не удалось сохранить пароль информационной базы в защищённом хранилище.';

const DEFAULT_ENV = {
  $schema: 'https://raw.githubusercontent.com/vanessa-opensource/vanessa-runner/develop/vanessa-runner-schema.json',
  default: {
    '--ibconnection': '',
    '--db-user': '',
    '--db-pwd': '',
    '--path': '',
    '--root': '.',
    '--workspace': '.',
    '--v8version': '',
    '--locale': 'ru',
    '--language': 'ru',
    '--additional': '/DisplayAllFunctions /Lru  /iTaxi /TESTMANAGER',
    '--ordinaryapp': '-1',
  },
} as const;

/**
 * Готовит снимок окружения запуска и сохраняет выбранную базу/платформу в `env.json`.
 */
/**
 * Внешние системные сканеры (реестр баз 1С и установленные платформы). Вынесены
 * в конструктор, чтобы модульные тесты подставляли детерминированные фейки:
 * реального системного списка баз/платформ в тест-хосте нет, а сам скан — дорог.
 * Продакшен-значения по умолчанию сохраняют прежнее поведение.
 */
export interface ProjectEnvironmentScanners {
  readonly scanInfoBases?: () => InfoBaseRegistryScanResult;
  readonly scanPlatforms?: () => InstalledOnecPlatform[];
}

export class ProjectEnvironmentService {
  private registryCache: InfoBaseRegistryScanResult | undefined;
  private platformsCache: InstalledOnecPlatform[] | undefined;
  private readonly scanInfoBases: () => InfoBaseRegistryScanResult;
  private readonly scanPlatforms: () => InstalledOnecPlatform[];
  /**
   * Очередь операций с `env.json` и паролем: MCP-вызовы не сериализуются
   * обработчиками, поэтому параллельные смена подключения, установка пароля и
   * legacy-миграция должны выполняться по одной, иначе секрет одной базы может
   * остаться у другой.
   */
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly workspaceRoot: string,
    private readonly secrets: ProjectSecretStorage,
    scanners: ProjectEnvironmentScanners = {}
  ) {
    this.scanInfoBases = scanners.scanInfoBases ?? (() => new InfoBaseRegistryService().scan());
    this.scanPlatforms = scanners.scanPlatforms ?? scanInstalledOnecPlatforms;
  }

  getInitialSnapshot(): Promise<ProjectEnvironmentSnapshot> {
    return this.runExclusive(async () => {
      const settings = await this.readSettings();
      return {
        envPath: this.getEnvPath(),
        settings,
        platforms: ensureCurrentPlatformInList(this.platformsCache ?? [], settings.platformPath),
        bases: this.registryCache?.bases ?? [],
        sources: this.registryCache?.sources ?? [],
        warnings: this.registryCache?.warnings ?? [],
      };
    });
  }

  getSnapshot(forceRefresh = false): Promise<ProjectEnvironmentSnapshot> {
    return this.runExclusive(async () => {
      const registry = this.getRegistry(forceRefresh);
      const settings = await this.readSettings();
      const platforms = ensureCurrentPlatformInList(this.getPlatforms(forceRefresh), settings.platformPath);
      return {
        envPath: this.getEnvPath(),
        settings,
        platforms,
        bases: registry.bases,
        sources: registry.sources,
        warnings: registry.warnings,
      };
    });
  }

  getLaunchSettings(): Promise<ProjectLaunchSettings> {
    return this.runExclusive(() => this.readSettings());
  }

  /**
   * Сохраняет пароль базы в SecretStorage и возвращает признак наличия.
   * Исходная ошибка хранилища может содержать значение секрета, поэтому
   * наружу уходит только безопасный текст. Явная смена или очистка пароля
   * также затирает legacy-поле `--db-pwd`, чтобы последующая миграция не
   * вернула старое открытое значение.
   */
  setDbPassword(value: string): Promise<boolean> {
    return this.runExclusive(() => this.setDbPasswordUnlocked(value));
  }

  /**
   * Частично обновляет несекретные настройки подключения в `env.json` без
   * переформатирования файла (BOM/EOL/отступ). Пароль в файл не пишется:
   * legacy-значение `--db-pwd` уходит в SecretStorage, а в файле остаётся пустая
   * строка. Смена адреса базы или пользователя сбрасывает сохранённый пароль,
   * чтобы он не ушёл другому подключению. Возвращает снимок без секрета — только
   * флаг `dbPasswordSet`.
   */
  updateLaunchSettings(input: UpdateProjectEnvironmentInput): Promise<ProjectLaunchSettings> {
    return this.runExclusive(() => this.updateLaunchSettingsUnlocked(input));
  }

  save(input: SaveProjectEnvironmentInput): Promise<ProjectEnvironmentSnapshot> {
    return this.runExclusive(() => this.saveUnlocked(input));
  }

  private async setDbPasswordUnlocked(value: string): Promise<boolean> {
    const existingEnv = this.readEnvIfExists();
    if (!value.trim()) {
      // Сначала чистим legacy-поле, потом удаляем секрет: при сбое удаления
      // старый пароль остаётся в SecretStorage и очистку можно повторить.
      if (existingEnv) {
        this.clearLegacyPasswordInEnv(existingEnv);
      }
      return this.storeDbPasswordSecret(value);
    }

    const stored = await this.storeDbPasswordSecret(value);
    // Перечитываем файл после await, чтобы не перезаписать параллельное
    // изменение профиля: чистим только устаревшее legacy-поле.
    const freshEnv = this.readEnvIfExists();
    if (freshEnv) {
      this.clearLegacyPasswordInEnv(freshEnv);
    }
    return stored;
  }

  private async updateLaunchSettingsUnlocked(
    input: UpdateProjectEnvironmentInput
  ): Promise<ProjectLaunchSettings> {
    if (input.platformPath !== undefined) {
      this.assertInstalledPlatformPath(input.platformPath);
    }
    if (input.v8Version !== undefined) {
      this.assertInstalledPlatformVersion(input.v8Version);
    }
    this.assertRootDoesNotShadowExampleEnv(input);
    await this.migrateLegacyDbPassword();

    const currentDefaults = getDefaultSection(this.readEnv().value);
    const nextConnection = input.ibConnection === undefined ? undefined : input.ibConnection.trim();
    const nextUser = input.dbUser === undefined ? undefined : input.dbUser.trim();
    const connectionChanged = (nextConnection !== undefined
      && nextConnection !== asString(currentDefaults['--ibconnection']).trim())
      || (nextUser !== undefined && nextUser !== asString(currentDefaults['--db-user']).trim());
    if (connectionChanged) {
      await this.storeDbPasswordSecret('');
    }

    const envFile = this.readEnv();
    const env = envFile.value;
    const defaults = getDefaultSection(env);
    if (nextConnection !== undefined) {
      defaults['--ibconnection'] = nextConnection;
    }
    if (nextUser !== undefined) {
      defaults['--db-user'] = nextUser;
    }
    if (input.platformPath !== undefined) {
      defaults['--path'] = input.platformPath.trim();
    }
    if (input.v8Version !== undefined) {
      defaults['--v8version'] = input.v8Version.trim();
    }
    defaults['--db-pwd'] = '';
    env.default = defaults;
    this.writeEnv(envFile, env);
    return this.readSettings();
  }

  private async saveUnlocked(input: SaveProjectEnvironmentInput): Promise<ProjectEnvironmentSnapshot> {
    let registry = this.getRegistry(false);
    let selectedBase = registry.bases.find((base) => base.id === input.baseId);
    if (!selectedBase) {
      registry = this.getRegistry(true);
      selectedBase = registry.bases.find((base) => base.id === input.baseId);
    }
    if (!selectedBase) {
      throw new Error('Выбранная информационная база не найдена в системном списке 1С.');
    }

    const envFile = this.readEnv();
    const defaults = getDefaultSection(envFile.value);
    const platforms = this.getPlatforms(false);
    const selectedPlatform = platforms.find(
      (platform) => platform.executablePath === input.platformPath
    );
    const connectionChanged = selectedBase.connection.trim() !== asString(defaults['--ibconnection']).trim()
      || input.dbUser.trim() !== asString(defaults['--db-user']).trim();

    // Секрет меняем до записи env.json: при ошибке хранилища подключение не
    // переключится на базу с чужим паролем. При смене базы/пользователя пустой
    // пароль означает сброс, а не «оставить прежний».
    if (input.dbPassword.trim()) {
      await this.storeDbPasswordSecret(input.dbPassword);
    } else if (connectionChanged) {
      await this.storeDbPasswordSecret('');
    }

    const freshFile = this.readEnv();
    const fresh = freshFile.value;
    const freshDefaults = getDefaultSection(fresh);
    freshDefaults['--path'] = input.platformPath;
    freshDefaults['--v8version'] = selectedPlatform?.version ?? '';
    freshDefaults['--ibconnection'] = selectedBase.connection;
    freshDefaults['--db-user'] = input.dbUser;
    // Пароль никогда не пишется в env.json: значение уходит в SecretStorage,
    // а в файле остаётся пустая строка (совместимость со схемой vanessa-runner).
    freshDefaults['--db-pwd'] = '';
    fresh.default = freshDefaults;
    this.writeEnv(freshFile, fresh);

    return {
      envPath: this.getEnvPath(),
      settings: await this.readSettings(),
      platforms: ensureCurrentPlatformInList(platforms, input.platformPath),
      bases: registry.bases,
      sources: registry.sources,
      warnings: registry.warnings,
    };
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private getRegistry(forceRefresh: boolean): InfoBaseRegistryScanResult {
    if (!forceRefresh && this.registryCache) {
      return this.registryCache;
    }

    this.registryCache = this.scanInfoBases();
    return this.registryCache;
  }

  private getPlatforms(forceRefresh: boolean): InstalledOnecPlatform[] {
    if (!forceRefresh && this.platformsCache) {
      return this.platformsCache;
    }

    this.platformsCache = this.scanPlatforms();
    return this.platformsCache;
  }

  private getEnvPath(): string {
    return path.join(this.workspaceRoot, 'env.json');
  }

  private async readSettings(): Promise<ProjectLaunchSettings> {
    await this.migrateLegacyDbPassword();
    const defaults = getDefaultSection(this.readEnv().value);
    let dbPasswordSet: boolean;
    try {
      dbPasswordSet = await this.secrets.hasDbPassword();
    } catch {
      // Исходная ошибка хранилища может содержать значение секрета — наружу только безопасный текст.
      throw new Error(DB_PASSWORD_STORAGE_ERROR);
    }
    return {
      ibConnection: asString(defaults['--ibconnection']),
      dbUser: asString(defaults['--db-user']),
      dbPasswordSet,
      platformPath: asString(defaults['--path']),
      v8Version: asString(defaults['--v8version']),
    };
  }

  /**
   * Переносит legacy-пароль из открытого `env.json` в SecretStorage и затирает
   * его в файле. Срабатывает при первом обращении к снапшоту для конфигураций,
   * ещё не пересохранённых через новый `save`.
   */
  private async migrateLegacyDbPassword(): Promise<void> {
    const envFile = this.readEnv();
    const defaults = getDefaultSection(envFile.value);
    const legacy = asString(defaults['--db-pwd']).trim();
    if (!legacy) {
      return;
    }

    let hasStored: boolean;
    try {
      hasStored = await this.secrets.hasDbPassword();
    } catch {
      throw new Error(DB_PASSWORD_STORAGE_ERROR);
    }
    if (!hasStored) {
      await this.storeDbPasswordSecret(legacy);
    }

    // Перечитываем файл после await: если пользователь или MCP параллельно
    // обновил профиль, не затираем его снимком до ожидания.
    const fresh = this.readEnv();
    const freshDefaults = getDefaultSection(fresh.value);
    if (asString(freshDefaults['--db-pwd']).trim() !== legacy) {
      return;
    }
    freshDefaults['--db-pwd'] = '';
    fresh.value.default = freshDefaults;
    this.writeEnv(fresh, fresh.value);
  }

  private async storeDbPasswordSecret(value: string): Promise<boolean> {
    try {
      await this.secrets.setDbPassword(value);
      return await this.secrets.hasDbPassword();
    } catch {
      throw new Error(DB_PASSWORD_STORAGE_ERROR);
    }
  }

  private readEnvIfExists(): EnvFile | undefined {
    return fs.existsSync(this.getEnvPath()) ? this.readEnv() : undefined;
  }

  private clearLegacyPasswordInEnv(envFile: EnvFile): void {
    const env = envFile.value;
    const defaults = getDefaultSection(env);
    const legacy = defaults['--db-pwd'];
    if (legacy === undefined || legacy === '') {
      return;
    }
    defaults['--db-pwd'] = '';
    env.default = defaults;
    this.writeEnv(envFile, env);
  }

  /** Путь платформы из MCP допустим только среди реально установленных платформ 1С. */
  private assertInstalledPlatformPath(platformPath: string): void {
    const normalized = platformPath.trim();
    if (!normalized) {
      return;
    }
    const platforms = this.getPlatforms(true);
    const normalizedKey = pathKey(normalized);
    if (platforms.some((platform) => pathKey(platform.executablePath) === normalizedKey)) {
      return;
    }
    if (platforms.length === 0) {
      throw new Error('Установленные платформы 1С не найдены: путь платформы через MCP задать нельзя.');
    }
    throw new Error(
      `Путь платформы не входит в список установленных платформ 1С. Допустимые: ${platforms.map((platform) => platform.executablePath).join(', ')}.`
    );
  }

  /**
   * Запуск использует `example/env.json` как резерв, пока корневого `env.json` нет.
   * Создание корневого файла без строки подключения перекрыло бы резервный профиль
   * и отключило рабочую настройку, поэтому требуем явный `ibConnection`.
   */
  private assertRootDoesNotShadowExampleEnv(input: UpdateProjectEnvironmentInput): void {
    if (fs.existsSync(this.getEnvPath())) {
      return;
    }
    const exampleEnv = path.join(this.workspaceRoot, 'example', 'env.json');
    if (!fs.existsSync(exampleEnv)) {
      return;
    }
    if (input.ibConnection === undefined || input.ibConnection.trim().length === 0) {
      throw new Error(
        'Корневой env.json отсутствует, но проект использует резервный example/env.json: '
        + 'укажите ibConnection, чтобы не перекрыть рабочее подключение.'
      );
    }
  }

  /**
   * Версия из MCP допустима только среди установленных платформ 1С: из `--v8version`
   * конвертация и запуск вычисляют путь к исполняемому файлу, поэтому произвольная
   * строка (например, `../../tmp/evil`) увела бы его за пределы каталога платформ.
   */
  private assertInstalledPlatformVersion(version: string): void {
    const normalized = version.trim();
    if (!normalized) {
      return;
    }
    const platforms = this.getPlatforms(true);
    if (platforms.some((platform) => platform.version.trim() === normalized)) {
      return;
    }
    if (platforms.length === 0) {
      throw new Error('Установленные платформы 1С не найдены: версию платформы через MCP задать нельзя.');
    }
    const versions = Array.from(new Set(
      platforms.map((platform) => platform.version.trim()).filter((value) => value.length > 0)
    ));
    throw new Error(
      `Версия платформы не входит в список установленных платформ 1С. Допустимые версии: ${versions.join(', ') || 'нет'}.`
    );
  }

  /**
   * Физический путь env.json проверяется на принадлежность проекту при каждом чтении:
   * симлинк/junction, перенаправленный в другой проект или наружу (в том числе после
   * проверки MCP и во время ожидания SecretStorage), отклоняется до доступа к файлу.
   * Дальше чтение и запись идут по уже разрешённому физическому пути, поэтому подмена
   * ссылки между проверкой и записью не уведёт запись в чужой файл.
   */
  private resolveEnvFilePath(): string {
    const envPath = this.getEnvPath();
    const physicalRoot = physicalPath(this.workspaceRoot);
    const physicalEnv = physicalPath(envPath);
    if (!isPathInsideRoot(physicalRoot, physicalEnv)) {
      throw new Error(`Файл env.json проекта указывает за пределы проекта (${physicalEnv}): операция отклонена.`);
    }
    return physicalEnv;
  }

  /** `text` — исходный текст файла (эталон формата для перезаписи); undefined — файла нет или он не объект. */
  private readEnv(): EnvFile {
    const displayPath = this.getEnvPath();
    const filePath = this.resolveEnvFilePath();
    if (!fs.existsSync(filePath)) {
      return { filePath, text: undefined, value: structuredClone(DEFAULT_ENV) };
    }

    const text = fs.readFileSync(filePath, 'utf-8');
    // trim() снимает и BOM (U+FEFF — пробельный символ для trim), без него JSON.parse упал бы.
    const raw = text.trim();
    if (!raw) {
      return { filePath, text, value: structuredClone(DEFAULT_ENV) };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Сообщение JSON.parse может содержать фрагмент файла с legacy-паролем — наружу только безопасный текст.
      throw new Error(`env.json повреждён (${displayPath}): некорректный JSON.`);
    }
    if (isRecord(parsed)) {
      return { filePath, text, value: parsed };
    }
    // Испорченный файл (не объект) не несёт полезного стиля: однострочный `[]` иначе
    // задал бы однострочную запись настроек.
    return { filePath, text: undefined, value: structuredClone(DEFAULT_ENV) };
  }

  /**
   * env.json общий с vanessa-runner и редактором профиля Platform Tools (табуляция, CRLF,
   * BOM): перезапись в одном стиле давала бы на каждое сохранение настроек diff всего
   * файла (#138). Эталон стиля — текст, прочитанный ДО изменения.
   */
  private writeEnv(original: EnvFile, env: Record<string, unknown>): void {
    writeJsonPreservingStyle(original.filePath, original.text, env);
  }
}

interface EnvFile {
  /** Разрешённый физический путь внутри проекта (без повторного следования симлинку при записи). */
  readonly filePath: string;
  readonly text: string | undefined;
  readonly value: Record<string, unknown>;
}

function ensureCurrentPlatformInList(
  platforms: InstalledOnecPlatform[],
  platformPath: string
): InstalledOnecPlatform[] {
  if (!platformPath || platforms.some((platform) => platform.executablePath === platformPath)) {
    return platforms;
  }

  return [
    {
      executablePath: platformPath,
      version: '',
      label: `Из env.json: ${platformPath}`,
    },
    ...platforms,
  ];
}

// Конвертация внешних файлов не требует пароля и не должна мигрировать настройки базы.
export function readProjectPlatformHint(root: string): string {
  const file = path.join(root, 'env.json');
  if (!fs.existsSync(file)) {return '';}
  const defaults = getDefaultSection(parseJsonObjectText(fs.readFileSync(file, 'utf8'), 'env.json', file));
  return asString(defaults['--path']).trim() || resolveV8PathHintFromVersion(asString(defaults['--v8version']));
}

function getDefaultSection(env: Record<string, unknown>): Record<string, unknown> {
  const defaults = env.default;
  if (isRecord(defaults)) {
    return defaults;
  }
  const created: Record<string, unknown> = {};
  env.default = created;
  return created;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type { InfoBaseRegistryScanResult, RegisteredInfoBase } from './InfoBaseRegistryService';
