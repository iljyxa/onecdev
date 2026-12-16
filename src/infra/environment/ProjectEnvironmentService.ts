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

  constructor(
    private readonly workspaceRoot: string,
    private readonly secrets: ProjectSecretStorage,
    scanners: ProjectEnvironmentScanners = {}
  ) {
    this.scanInfoBases = scanners.scanInfoBases ?? (() => new InfoBaseRegistryService().scan());
    this.scanPlatforms = scanners.scanPlatforms ?? scanInstalledOnecPlatforms;
  }

  async getInitialSnapshot(): Promise<ProjectEnvironmentSnapshot> {
    const settings = await this.readSettings();
    return {
      envPath: this.getEnvPath(),
      settings,
      platforms: ensureCurrentPlatformInList(this.platformsCache ?? [], settings.platformPath),
      bases: this.registryCache?.bases ?? [],
      sources: this.registryCache?.sources ?? [],
      warnings: this.registryCache?.warnings ?? [],
    };
  }

  async getSnapshot(forceRefresh = false): Promise<ProjectEnvironmentSnapshot> {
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
  }

  async save(input: SaveProjectEnvironmentInput): Promise<ProjectEnvironmentSnapshot> {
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
    const env = envFile.value;
    const defaults = getDefaultSection(env);
    const platforms = this.getPlatforms(false);
    const selectedPlatform = platforms.find(
      (platform) => platform.executablePath === input.platformPath
    );

    defaults['--path'] = input.platformPath;
    defaults['--v8version'] = selectedPlatform?.version ?? '';
    defaults['--ibconnection'] = selectedBase.connection;
    defaults['--db-user'] = input.dbUser;
    // Пароль никогда не пишется в env.json: значение уходит в SecretStorage,
    // а в файле остаётся пустая строка (совместимость со схемой vanessa-runner).
    defaults['--db-pwd'] = '';
    env.default = defaults;
    this.writeEnv(envFile, env);

    // Пустой ввод пароля означает «не менять» — существующий секрет сохраняем,
    // поэтому setDbPassword вызываем только при непустом значении.
    if (input.dbPassword.trim()) {
      await this.secrets.setDbPassword(input.dbPassword);
    }

    return {
      envPath: this.getEnvPath(),
      settings: await this.readSettings(),
      platforms: ensureCurrentPlatformInList(platforms, input.platformPath),
      bases: registry.bases,
      sources: registry.sources,
      warnings: registry.warnings,
    };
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
    return {
      ibConnection: asString(defaults['--ibconnection']),
      dbUser: asString(defaults['--db-user']),
      dbPasswordSet: await this.secrets.hasDbPassword(),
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
    const env = envFile.value;
    const defaults = getDefaultSection(env);
    const legacy = asString(defaults['--db-pwd']).trim();
    if (!legacy) {
      return;
    }

    await this.secrets.setDbPassword(legacy);
    defaults['--db-pwd'] = '';
    env.default = defaults;
    this.writeEnv(envFile, env);
  }

  /** `text` — исходный текст файла (эталон формата для перезаписи); undefined — файла нет или он не объект. */
  private readEnv(): EnvFile {
    const envPath = this.getEnvPath();
    if (!fs.existsSync(envPath)) {
      return { text: undefined, value: structuredClone(DEFAULT_ENV) };
    }

    const text = fs.readFileSync(envPath, 'utf-8');
    // trim() снимает и BOM (U+FEFF — пробельный символ для trim), без него JSON.parse упал бы.
    const raw = text.trim();
    if (!raw) {
      return { text, value: structuredClone(DEFAULT_ENV) };
    }

    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed)) {
      return { text, value: parsed };
    }
    // Испорченный файл (не объект) не несёт полезного стиля: однострочный `[]` иначе
    // задал бы однострочную запись настроек.
    return { text: undefined, value: structuredClone(DEFAULT_ENV) };
  }

  /**
   * env.json общий с vanessa-runner и редактором профиля Platform Tools (табуляция, CRLF,
   * BOM): перезапись в одном стиле давала бы на каждое сохранение настроек diff всего
   * файла (#138). Эталон стиля — текст, прочитанный ДО изменения.
   */
  private writeEnv(original: EnvFile, env: Record<string, unknown>): void {
    writeJsonPreservingStyle(this.getEnvPath(), original.text, env);
  }
}

interface EnvFile {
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
