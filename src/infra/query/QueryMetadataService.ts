/**
 * Таблицы и поля метаданных конфигурации/расширения для конструктора запросов.
 * Источник — Configuration.xml и XML объектов через общие парсеры infra/xml;
 * русские префиксы и каталог видов берутся из единых реестров
 * RepositoryObjectNames и QueryTableCatalog.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ConfigInfo } from '../../domain/Configuration';
import type { MetaChild, MetaObject, MetaObjectProperties } from '../../domain/MetaObject';
import { META_TYPES, type MetaKind } from '../../domain/MetaTypes';
import type {
  QueryMetadataFieldDto,
  QueryMetadataTableDto,
} from '../../domain/query/QueryBuilderProtocol';
import {
  buildVirtualTableFields,
  findQueryVirtualTableDef,
  formatQueryFieldType,
  getQueryBaseRegisterName,
  getQueryTableKindDef,
  getQueryVirtualTableDefs,
  type QueryObjectFieldGroups,
  type QueryTableKindDef,
  type QueryVirtualTableDef,
  type QueryVirtualTableParameter,
} from '../../domain/query/QueryTableCatalog';
import { getStandardAttributePresentation, getStandardAttributeQueryName } from '../../domain/StandardAttribute';
import { MetaPathResolver } from '../fs/MetaPathResolver';
import { resolveRealPathInsideRoot } from '../fs/ObjectLocation';
import { parseConfigXml, parseObjectXml } from '../xml';
import { ONE_C_TYPE_NAMES } from '../repository/RepositoryObjectNames';

export type QueryMetadataField = QueryMetadataFieldDto;

export interface QueryMetadataTable extends QueryMetadataTableDto {
  readonly kind: MetaKind;
}

export interface QueryTableSchema {
  readonly table: QueryMetadataTable;
  readonly fields: readonly QueryMetadataField[];
  readonly virtualTable?: QueryVirtualTableDef;
}

export interface QueryTablesResult {
  readonly tables: readonly QueryMetadataTable[];
  readonly error?: string;
  /** Часть объектов из Configuration.xml не прочитана: «нет в списке» не означает «нет в конфигурации». */
  readonly incomplete?: boolean;
  /**
   * Отпечаток снимка каталога (Configuration.xml и XML всех объектов): сравнение
   * до и после чтения полей гарантирует, что подтверждение использует одну версию схемы.
   */
  readonly snapshot?: string;
}

export type QueryTableFieldGroups = QueryObjectFieldGroups;

interface QueryTablePrefix {
  readonly kind: MetaKind;
  readonly prefix: string;
  readonly def: QueryTableKindDef;
}

const TABLE_PREFIXES: readonly QueryTablePrefix[] = (Object.entries(ONE_C_TYPE_NAMES) as [MetaKind, string][])
  .flatMap(([kind, prefix]) => {
    const def = getQueryTableKindDef(kind);
    return def === undefined ? [] : [{ kind, prefix, def }];
  });

const TABLE_PREFIX_BY_LOWER: ReadonlyMap<string, QueryTablePrefix> = new Map(
  TABLE_PREFIXES.flatMap((item) => {
    /* c8 ignore next -- все виды каталога имеют englishKind; fallback защищает будущие виды META_TYPES */
    const english = META_TYPES[item.kind].englishKind ?? item.kind;
    const entries: [string, QueryTablePrefix][] = [
      [item.prefix.toLowerCase(), item],
      [english.toLowerCase(), item],
    ];
    return entries;
  })
);

const OBJECT_FIELD_TAGS = new Set(['Attribute', 'AddressingAttribute', 'Dimension', 'Resource']);

interface CachedConfig {
  readonly fingerprint: string;
  readonly info: ConfigInfo;
}

interface CachedTables {
  readonly fingerprint: string;
  /** `undefined` — файл отсутствовал на момент построения кэша; появление даёт инвалидацию. */
  readonly objectFingerprints: ReadonlyMap<string, string | undefined>;
  readonly snapshot: string;
  readonly tables: readonly QueryMetadataTable[];
  readonly incomplete: boolean;
}

interface CachedObject {
  readonly fingerprint: string;
  readonly info: MetaObject | null;
}

interface CachedFieldGroups {
  readonly fingerprint: string;
  readonly groups: QueryTableFieldGroups;
}

interface CachedFields {
  readonly fingerprint: string;
  readonly fields: readonly QueryMetadataField[];
}

interface ResolvedObjectFiles {
  readonly xmlPath: string;
  readonly readXmlPath: string;
  readonly objectFingerprint: string;
  readonly objectInfo: MetaObject | null;
}

interface ResolvedObject {
  readonly configRoot: string;
  readonly config: CachedConfig;
  readonly entry: QueryTablePrefix;
  readonly actualName: string;
  readonly xmlPath: string;
  readonly objectFingerprint: string;
  readonly objectInfo: MetaObject;
}

interface ParsedTableName {
  readonly prefix: string;
  readonly objectName: string;
  readonly third?: string;
}

export class QueryMetadataService {
  private readonly pathResolver = new MetaPathResolver();
  private readonly configCache = new Map<string, CachedConfig>();
  private readonly tablesCache = new Map<string, CachedTables>();
  private readonly objectCache = new Map<string, CachedObject>();
  private readonly fieldGroupsCache = new Map<string, CachedFieldGroups>();
  private readonly fieldsCache = new Map<string, CachedFields>();

  /** Безопасно загружает таблицы; при отсутствующем/битом Configuration.xml возвращает ошибку и пустой список. */
  readTables(configRoot: string): QueryTablesResult {
    const config = this.loadConfig(configRoot);
    if (config === undefined) {
      return {
        tables: [],
        error: 'Не удалось прочитать Configuration.xml конфигурации 1С — список таблиц недоступен.',
      };
    }
    const cached = this.tablesCache.get(configRoot);
    if (
      cached?.fingerprint === config.fingerprint &&
      this.objectFingerprintsMatch(configRoot, cached.objectFingerprints)
    ) {
      return {
        tables: cached.tables,
        snapshot: cached.snapshot,
        ...(cached.incomplete ? { incomplete: true } : {}),
      };
    }
    const objectFingerprints = new Map<string, string | undefined>();
    const tables: QueryMetadataTable[] = [];
    let incomplete = false;
    for (const entry of TABLE_PREFIXES) {
      const names = config.info.childObjects.get(entry.kind) ?? [];
      for (const name of names) {
        const candidates = this.pathResolver.resolveXmlCandidates(configRoot, entry.kind, name);
        const files = this.resolveObjectFiles(configRoot, entry, name);
        if (files === undefined) {
          // Отсутствующий XML тоже должен попасть в отпечатки: иначе после
          // восстановления файла без правки Configuration.xml кэш останется
          // «валидным» и не вернёт объект в список таблиц.
          incomplete = true;
          for (const candidate of candidates) {
            objectFingerprints.set(candidate, undefined);
          }
          continue;
        }
        // Отпечатки обоих путей-кандидатов входят в ключ кэша: появление
        // приоритетного глубокого XML или изменение любого из файлов должно
        // инвалидировать список, даже если сейчас выбран другой кандидат.
        for (const candidate of candidates) {
          objectFingerprints.set(
            candidate,
            candidate === files.xmlPath
              ? files.objectFingerprint
              : safeFileFingerprint(configRoot, candidate)
          );
        }
        const objectInfo = files.objectInfo;
        if (objectInfo === null) {
          incomplete = true;
          continue;
        }
        const tableName = `${entry.prefix}.${name}`;
        tables.push({ name: tableName, kind: entry.kind, objectName: name });
        if (entry.def.supportsTabularSections) {
          for (const child of objectInfo.children) {
            if (child.tag !== 'TabularSection') {
              continue;
            }
            tables.push({
              name: `${tableName}.${child.name}`,
              kind: entry.kind,
              objectName: name,
              tabularSection: child.name,
            });
          }
        }
        const virtualTables = getQueryVirtualTableDefs(
          entry.kind,
          objectInfo.properties?.baseCalculationRegisters
        );
        for (const virtualTable of virtualTables) {
          if (!isVirtualTableAvailable(virtualTable, objectInfo)) {
            continue;
          }
          tables.push({
            name: `${tableName}.${virtualTable.name}`,
            kind: entry.kind,
            objectName: name,
            virtualTable: virtualTable.name,
            parameters: virtualTable.parameters,
          });
        }
      }
    }
    const snapshot = `${config.fingerprint}\0${[...objectFingerprints.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([file, fingerprint]) => `${file}\0${fingerprint ?? ''}`)
      .join('\0')}`;
    this.tablesCache.set(configRoot, {
      fingerprint: config.fingerprint,
      objectFingerprints,
      snapshot,
      tables,
      incomplete,
    });
    return { tables, snapshot, ...(incomplete ? { incomplete: true } : {}) };
  }

  /** Список таблиц запросов (объекты, табличные части и виртуальные таблицы) выбранной конфигурации. */
  listTables(configRoot: string): QueryMetadataTable[] {
    return [...this.readTables(configRoot).tables];
  }

  /** Поля таблицы запроса по её имени (объект, табличная часть или виртуальная таблица). */
  getTableFields(configRoot: string, tableName: string): QueryMetadataField[] {
    const schema = this.getTableSchema(configRoot, tableName);
    return schema === undefined ? [] : [...schema.fields];
  }

  getVirtualTableParameters(
    configRoot: string,
    tableName: string,
    virtualTable: string
  ): readonly QueryVirtualTableParameter[] {
    const parsed = splitTableName(tableName);
    if (parsed === undefined || parsed.third !== undefined) {
      return [];
    }
    const resolved = this.resolveObject(configRoot, parsed.prefix, parsed.objectName);
    if (resolved === undefined) {
      return [];
    }
    const def = findQueryVirtualTableDef(
      resolved.entry.kind,
      virtualTable,
      resolved.objectInfo.properties?.baseCalculationRegisters
    );
    if (def === undefined || !isVirtualTableAvailable(def, resolved.objectInfo)) {
      return [];
    }
    return def.parameters;
  }

  getTableSchema(configRoot: string, tableName: string): QueryTableSchema | undefined {
    const parsed = splitTableName(tableName);
    if (parsed === undefined) {
      return undefined;
    }
    const resolved = this.resolveObject(configRoot, parsed.prefix, parsed.objectName);
    if (resolved === undefined) {
      return undefined;
    }
    const { entry, actualName, objectInfo } = resolved;
    const baseName = `${entry.prefix}.${actualName}`;
    if (parsed.third !== undefined) {
      const third = parsed.third;
      const virtualDef = findQueryVirtualTableDef(
        entry.kind,
        third,
        objectInfo.properties?.baseCalculationRegisters
      );
      if (virtualDef !== undefined) {
        if (!isVirtualTableAvailable(virtualDef, objectInfo)) {
          return undefined;
        }
        const table: QueryMetadataTable = {
          name: `${baseName}.${virtualDef.name}`,
          kind: entry.kind,
          objectName: actualName,
          virtualTable: virtualDef.name,
          parameters: virtualDef.parameters,
        };
        const fieldGroups = this.loadFieldGroups(resolved);
        let baseGroups: QueryTableFieldGroups | undefined;
        let scheduleResources: readonly QueryMetadataField[] | undefined;
        const dependencyFingerprints: string[] = [];
        if (virtualDef.name === 'ДанныеГрафика') {
          const schedule = this.resolveScheduleRegister(resolved);
          if (schedule === undefined) {
            dependencyFingerprints.push('schedule:missing');
          } else {
            scheduleResources = this.loadFieldGroups(schedule).resources;
            dependencyFingerprints.push(`${schedule.xmlPath}|${schedule.objectFingerprint}`);
          }
        } else if (entry.kind === 'CalculationRegister') {
          const baseName = getQueryBaseRegisterName(virtualDef.name);
          if (baseName !== undefined) {
            const baseRegister = this.resolveObject(
              resolved.configRoot,
              'CalculationRegister',
              baseName
            );
            if (baseRegister === undefined) {
              // Базовый регистр отсутствует в выгрузке: поля регистра-хозяина
              // остаются в таблице, производных полей базового регистра нет;
              // отпечаток зависимости меняется, когда XML базового регистра появится.
              dependencyFingerprints.push('base:missing');
            } else {
              baseGroups = this.loadFieldGroups(baseRegister);
              dependencyFingerprints.push(
                `${baseRegister.xmlPath}|${baseRegister.objectFingerprint}`
              );
            }
          }
        }
        const fields = this.cachedFields(
          resolved,
          table.name,
          () =>
            buildVirtualTableFields(virtualDef, fieldGroups, {
              periodic: isPeriodicRegister(objectInfo.properties),
              ...(scheduleResources === undefined ? {} : { scheduleResources }),
              ...(baseGroups === undefined ? {} : { baseGroups }),
            }),
          dependencyFingerprints.join(';')
        );
        return { table, fields, virtualTable: virtualDef };
      }
      if (!entry.def.supportsTabularSections) {
        return undefined;
      }
      const section = objectInfo.children.find(
        (child) => child.tag === 'TabularSection' && child.name.toLowerCase() === third.toLowerCase()
      );
      if (section === undefined) {
        return undefined;
      }
      const table: QueryMetadataTable = {
        name: `${baseName}.${section.name}`,
        kind: entry.kind,
        objectName: actualName,
        tabularSection: section.name,
      };
      const columns = section.columns as readonly MetaChild[];
      const fields = this.cachedFields(resolved, table.name, () => [
        { name: 'Ссылка', synonym: 'Ссылка', type: 'Ссылка' },
        { name: 'НомерСтроки', synonym: 'НомерСтроки', type: 'Число' },
        ...columns.map(fieldFromChild),
      ]);
      return { table, fields };
    }
    const table: QueryMetadataTable = {
      name: baseName,
      kind: entry.kind,
      objectName: actualName,
    };
    const fields = this.cachedFields(resolved, table.name, () =>
      buildObjectTableFields(entry.def, entry.kind, objectInfo)
    );
    return { table, fields };
  }

  getTableFieldGroups(configRoot: string, tableName: string): QueryTableFieldGroups | undefined {
    const parsed = splitTableName(tableName);
    if (parsed === undefined) {
      return undefined;
    }
    const resolved = this.resolveObject(configRoot, parsed.prefix, parsed.objectName);
    if (resolved === undefined) {
      return undefined;
    }
    if (parsed.third !== undefined && !this.hasChildTable(resolved, parsed.third)) {
      return undefined;
    }
    return this.loadFieldGroups(resolved);
  }

  private hasChildTable(resolved: ResolvedObject, third: string): boolean {
    const virtualDef = findQueryVirtualTableDef(
      resolved.entry.kind,
      third,
      resolved.objectInfo.properties?.baseCalculationRegisters
    );
    if (virtualDef !== undefined) {
      return isVirtualTableAvailable(virtualDef, resolved.objectInfo);
    }
    if (!resolved.entry.def.supportsTabularSections) {
      return false;
    }
    return resolved.objectInfo.children.some(
      (child) => child.tag === 'TabularSection' && child.name.toLowerCase() === third.toLowerCase()
    );
  }

  private resolveObject(configRoot: string, prefixPart: string, objectName: string): ResolvedObject | undefined {
    const entry = TABLE_PREFIX_BY_LOWER.get(prefixPart.toLowerCase());
    if (entry === undefined) {
      return undefined;
    }
    const config = this.loadConfig(configRoot);
    if (config === undefined) {
      return undefined;
    }
    const names = config.info.childObjects.get(entry.kind) ?? [];
    const lower = objectName.toLowerCase();
    const actualName = names.find((name) => name.toLowerCase() === lower);
    if (actualName === undefined) {
      return undefined;
    }
    return this.resolveObjectFromConfig(configRoot, config, entry, actualName);
  }

  private resolveObjectFromConfig(
    configRoot: string,
    config: CachedConfig,
    entry: QueryTablePrefix,
    actualName: string
  ): ResolvedObject | undefined {
    const files = this.resolveObjectFiles(configRoot, entry, actualName);
    if (files === undefined) {
      return undefined;
    }
    const objectInfo = files.objectInfo;
    if (objectInfo === null) {
      return undefined;
    }
    return {
      configRoot,
      config,
      entry,
      actualName,
      xmlPath: files.xmlPath,
      objectFingerprint: files.objectFingerprint,
      objectInfo,
    };
  }

  private resolveObjectFiles(
    configRoot: string,
    entry: QueryTablePrefix,
    actualName: string
  ): ResolvedObjectFiles | undefined {
    const xmlPath = this.pathResolver.resolveXml(configRoot, entry.kind, actualName);
    if (xmlPath === null) {
      return undefined;
    }
    const readXmlPath = resolveRealPathInsideRoot(configRoot, xmlPath);
    /* c8 ignore next 3 -- гонка с удалением файла между resolveXml (existsSync) и realpathSync; ветка защитная и детерминированно не воспроизводится */
    if (readXmlPath === undefined) {
      return undefined;
    }
    const objectFingerprint = fileFingerprint(readXmlPath);
    /* c8 ignore next 3 -- гонка с удалением файла между realpathSync и statSync; ветка защитная и детерминированно не воспроизводится */
    if (objectFingerprint === undefined) {
      return undefined;
    }
    return {
      xmlPath,
      readXmlPath,
      objectFingerprint,
      objectInfo: this.loadObject(readXmlPath, objectFingerprint),
    };
  }

  private objectFingerprintsMatch(
    configRoot: string,
    expected: ReadonlyMap<string, string | undefined>
  ): boolean {
    for (const [xmlPath, fingerprint] of expected) {
      if (safeFileFingerprint(configRoot, xmlPath) !== fingerprint) {
        return false;
      }
    }
    return true;
  }

  private loadObject(xmlPath: string, fingerprint: string): MetaObject | null {
    const cached = this.objectCache.get(xmlPath);
    if (cached?.fingerprint === fingerprint) {
      return cached.info;
    }
    try {
      const info = parseObjectXml(xmlPath);
      this.objectCache.set(xmlPath, { fingerprint, info });
      return info;
    } catch {
      // Битый XML одного объекта не должен ломать список остальных таблиц.
      this.objectCache.set(xmlPath, { fingerprint, info: null });
      return null;
    }
  }

  private loadFieldGroups(resolved: ResolvedObject): QueryTableFieldGroups {
    const cached = this.fieldGroupsCache.get(resolved.xmlPath);
    if (cached?.fingerprint === resolved.objectFingerprint) {
      return cached.groups;
    }
    const groups = buildObjectFieldGroups(resolved.entry.kind, resolved.objectInfo);
    this.fieldGroupsCache.set(resolved.xmlPath, {
      fingerprint: resolved.objectFingerprint,
      groups,
    });
    return groups;
  }

  private resolveScheduleRegister(resolved: ResolvedObject): ResolvedObject | undefined {
    const reference = resolved.objectInfo.properties?.schedule;
    if (reference === undefined) {
      return undefined;
    }
    const name = reference.slice(reference.lastIndexOf('.') + 1).trim();
    return this.resolveObject(resolved.configRoot, 'InformationRegister', name);
  }

  private cachedFields(
    resolved: ResolvedObject,
    tableKey: string,
    build: () => readonly QueryMetadataField[],
    dependencyFingerprint?: string
  ): readonly QueryMetadataField[] {
    const key = `${resolved.configRoot.toLowerCase()}\0${tableKey.toLowerCase()}`;
    const fingerprint = `${resolved.config.fingerprint}|${resolved.xmlPath}|${resolved.objectFingerprint}|${dependencyFingerprint ?? ''}`;
    const cached = this.fieldsCache.get(key);
    if (cached?.fingerprint === fingerprint) {
      return cached.fields;
    }
    const fields = build();
    this.fieldsCache.set(key, { fingerprint, fields });
    return fields;
  }

  private loadConfig(configRoot: string): CachedConfig | undefined {
    const configPath = path.join(configRoot, 'Configuration.xml');
    try {
      const realConfigPath = resolveRealPathInsideRoot(configRoot, configPath);
      if (realConfigPath === undefined) {
        // Configuration.xml тоже может оказаться симлинком/джункшном наружу:
        // не читаем его и не отдаём каталог по внешнему файлу.
        this.configCache.delete(configPath);
        this.tablesCache.delete(configRoot);
        return undefined;
      }
      const stat = fs.statSync(realConfigPath);
      const fingerprint = `${stat.mtimeMs.toString()}:${stat.size.toString()}:${stat.ctimeMs.toString()}`;
      const cached = this.configCache.get(configPath);
      if (cached?.fingerprint === fingerprint) {
        return cached;
      }
      const info = parseConfigXml(realConfigPath);
      const loaded = { fingerprint, info };
      this.configCache.set(configPath, loaded);
      return loaded;
    } catch {
      this.configCache.delete(configPath);
      this.tablesCache.delete(configRoot);
      return undefined;
    }
  }
}

function splitTableName(tableName: string): ParsedTableName | undefined {
  const parts = tableName.split('.');
  if (parts.length < 2 || parts.length > 3) {
    return undefined;
  }
  if (parts.some((part) => part.trim() === '')) {
    return undefined;
  }
  return {
    prefix: parts[0],
    objectName: parts[1],
    ...(parts.length === 3 ? { third: parts[2] } : {}),
  };
}

function fileFingerprint(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    // ctime меняется при перезаписи/смене метаданных, даже если mtime и размер
    // совпали (например, правка на ту же длину с восстановлением mtime).
    return `${stat.mtimeMs.toString()}:${stat.size.toString()}:${stat.ctimeMs.toString()}`;
  /* c8 ignore start -- гонка TOCTOU: путь уже прошёл existsSync в resolveXml, statSync падает только при внешнем удалении/сбое ФС */
  } catch {
    return undefined;
  }
  /* c8 ignore stop */
}

function safeFileFingerprint(configRoot: string, filePath: string): string | undefined {
  // Кандидат из Configuration.xml может оказаться симлинком наружу: такой
  // файл не читаем и не отдаём его stat-отпечаток, считаем отсутствующим.
  const realPath = resolveRealPathInsideRoot(configRoot, filePath);
  return realPath === undefined ? undefined : fileFingerprint(realPath);
}

function isPeriodicRegister(properties: MetaObjectProperties | undefined): boolean {
  const periodicity = properties?.periodicity;
  return periodicity !== undefined && periodicity !== 'Nonperiodical';
}

function isVirtualTableAvailable(def: QueryVirtualTableDef, objectInfo: MetaObject): boolean {
  if (
    def.requiresBalanceRegister === true &&
    objectInfo.properties?.registerType === 'Turnovers'
  ) {
    return false;
  }
  if (
    def.requiresActionPeriod === true &&
    objectInfo.properties?.actionPeriod !== true
  ) {
    return false;
  }
  return !def.requiresPeriodicity || isPeriodicRegister(objectInfo.properties);
}

function buildObjectTableFields(
  def: QueryTableKindDef,
  kind: MetaKind,
  objectInfo: MetaObject
): readonly QueryMetadataField[] {
  const fields: QueryMetadataField[] = [];
  const seen = new Set<string>();
  const add = (field: QueryMetadataField): void => {
    if (seen.has(field.name)) {
      return;
    }
    seen.add(field.name);
    fields.push(field);
  };
  for (const builtIn of def.builtInFields ?? []) {
    add({
      name: builtIn.name,
      ...(builtIn.synonym === undefined ? {} : { synonym: builtIn.synonym }),
      ...(builtIn.type === undefined ? {} : { type: builtIn.type }),
    });
  }
  for (const child of objectInfo.children) {
    if (child.tag === 'StandardAttribute') {
      if (!isStandardAttributeAvailable(kind, objectInfo.properties, child.name)) {
        continue;
      }
      add({
        name: getStandardAttributeQueryName(child.name),
        synonym: getStandardAttributePresentation(child.name),
      });
    } else if (OBJECT_FIELD_TAGS.has(child.tag)) {
      add(fieldFromChild(child));
    }
  }
  return fields;
}

function buildObjectFieldGroups(kind: MetaKind, objectInfo: MetaObject): QueryTableFieldGroups {
  const dimensions: QueryMetadataField[] = [];
  const resources: QueryMetadataField[] = [];
  const attributes: QueryMetadataField[] = [];
  const standard: QueryMetadataField[] = [];
  for (const child of objectInfo.children) {
    if (child.tag === 'Dimension') {
      dimensions.push(fieldFromChild(child));
    } else if (child.tag === 'Resource') {
      resources.push(fieldFromChild(child));
    } else if (child.tag === 'Attribute' || child.tag === 'AddressingAttribute') {
      attributes.push(fieldFromChild(child));
    } else if (
      child.tag === 'StandardAttribute' &&
      isStandardAttributeAvailable(kind, objectInfo.properties, child.name)
    ) {
      standard.push({
        name: getStandardAttributeQueryName(child.name),
        synonym: getStandardAttributePresentation(child.name),
      });
    }
  }
  return { dimensions, resources, attributes, standard };
}

function isStandardAttributeAvailable(
  kind: MetaKind,
  properties: MetaObjectProperties | undefined,
  name: string
): boolean {
  if (name === 'IsFolder' || name === 'Parent') {
    return properties?.hierarchical !== false;
  }
  if (name === 'Owner' && kind === 'Catalog') {
    return properties?.hasOwners !== false;
  }
  return true;
}

function fieldFromChild(child: MetaChild): QueryMetadataField {
  const type = formatQueryFieldType(child.types);
  return {
    name: child.name,
    ...(child.synonym === '' ? {} : { synonym: child.synonym }),
    ...(type === undefined ? {} : { type }),
  };
}
