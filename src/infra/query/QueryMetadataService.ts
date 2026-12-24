/**
 * Таблицы и поля метаданных конфигурации/расширения для конструктора запросов.
 * Источник — Configuration.xml и XML объектов через общие парсеры infra/xml;
 * русские префиксы таблиц берутся из единого реестра имён RepositoryObjectNames.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ConfigInfo } from '../../domain/Configuration';
import type { MetaChild } from '../../domain/MetaObject';
import type { MetaKind } from '../../domain/MetaTypes';
import type {
  QueryMetadataFieldDto,
  QueryMetadataTableDto,
} from '../../domain/query/QueryBuilderProtocol';
import { getStandardAttributePresentation, getStandardAttributeQueryName } from '../../domain/StandardAttribute';
import { MetaPathResolver } from '../fs/MetaPathResolver';
import { parseConfigXml, parseObjectXml } from '../xml';
import { ONE_C_TYPE_NAMES } from '../repository/RepositoryObjectNames';

export type QueryMetadataField = QueryMetadataFieldDto;

export interface QueryMetadataTable extends QueryMetadataTableDto {
  readonly kind: MetaKind;
}

export interface QueryTablesResult {
  readonly tables: readonly QueryMetadataTable[];
  readonly error?: string;
}

const QUERY_TABLE_KINDS = [
  'Catalog',
  'Document',
  'DocumentJournal',
  'InformationRegister',
  'AccumulationRegister',
  'AccountingRegister',
  'CalculationRegister',
  'ChartOfCharacteristicTypes',
  'ChartOfAccounts',
  'ChartOfCalculationTypes',
  'ExchangePlan',
  'BusinessProcess',
  'Task',
] as const satisfies readonly MetaKind[];

type QueryTableKind = typeof QUERY_TABLE_KINDS[number];

const QUERY_TABLE_KIND_SET: ReadonlySet<string> = new Set(QUERY_TABLE_KINDS);

interface QueryTablePrefix {
  readonly kind: QueryTableKind;
  readonly prefix: string;
}

const TABLE_PREFIXES: readonly QueryTablePrefix[] = Object.entries(ONE_C_TYPE_NAMES)
  .filter(([kind]) => QUERY_TABLE_KIND_SET.has(kind))
  .map(([kind, prefix]) => ({ kind: kind as QueryTableKind, prefix }));

const KIND_BY_PREFIX_LOWER: ReadonlyMap<string, QueryTableKind> = new Map(
  TABLE_PREFIXES.map((item) => [item.prefix.toLowerCase(), item.kind])
);

const OBJECT_FIELD_TAGS = new Set(['Attribute', 'AddressingAttribute', 'Dimension', 'Resource']);

interface CachedConfig {
  readonly fingerprint: string;
  readonly info: ConfigInfo;
}

interface CachedTables {
  readonly fingerprint: string;
  readonly tables: readonly QueryMetadataTable[];
}

export class QueryMetadataService {
  private readonly pathResolver = new MetaPathResolver();
  private readonly configCache = new Map<string, CachedConfig>();
  private readonly tablesCache = new Map<string, CachedTables>();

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
    if (cached?.fingerprint === config.fingerprint) {
      return { tables: cached.tables };
    }
    const tables: QueryMetadataTable[] = [];
    for (const { kind, prefix } of TABLE_PREFIXES) {
      const names = config.info.childObjects.get(kind) ?? [];
      for (const name of names) {
        try {
          const xmlPath = this.pathResolver.resolveXml(configRoot, kind, name);
          if (xmlPath === null) {
            continue;
          }
          const objectInfo = parseObjectXml(xmlPath);
          if (objectInfo === null) {
            continue;
          }
          const tableName = `${prefix}.${name}`;
          tables.push({ name: tableName, kind, objectName: name });
          for (const child of objectInfo.children) {
            if (child.tag === 'TabularSection') {
              tables.push({
                name: `${tableName}.${child.name}`,
                kind,
                objectName: name,
                tabularSection: child.name,
              });
            }
          }
        } catch {
          // Битый XML одного объекта не должен ломать список остальных таблиц.
          continue;
        }
      }
    }
    this.tablesCache.set(configRoot, { fingerprint: config.fingerprint, tables });
    return { tables };
  }

  /** Список таблиц запросов (объекты и их табличные части) выбранной конфигурации. */
  listTables(configRoot: string): QueryMetadataTable[] {
    return [...this.readTables(configRoot).tables];
  }

  /** Поля таблицы запроса по её имени (`Справочник.Контрагенты`, `Документ.Заказ.ТабличнаяЧасть1`). */
  getTableFields(configRoot: string, tableName: string): QueryMetadataField[] {
    try {
      const parts = tableName.split('.');
      if (parts.length < 2 || parts.length > 3) {
        return [];
      }
      const kind = KIND_BY_PREFIX_LOWER.get(parts[0].toLowerCase());
      if (kind === undefined) {
        return [];
      }
      const objectName = parts[1];
      const tabularSection = parts.length === 3 ? parts[2] : undefined;
      const config = this.loadConfig(configRoot);
      if (config === undefined) {
        return [];
      }
      const names = config.info.childObjects.get(kind) ?? [];
      const actualName = names.find((name) => name.toLowerCase() === objectName.toLowerCase());
      if (actualName === undefined) {
        return [];
      }
      const xmlPath = this.pathResolver.resolveXml(configRoot, kind, actualName);
      if (xmlPath === null) {
        return [];
      }
      const objectInfo = parseObjectXml(xmlPath);
      if (objectInfo === null) {
        return [];
      }
      if (tabularSection !== undefined) {
        const section = objectInfo.children.find(
          (child) => child.tag === 'TabularSection' && child.name.toLowerCase() === tabularSection.toLowerCase()
        );
        if (section === undefined) {
          return [];
        }
        const columns = section.columns as readonly MetaChild[];
        return columns.map((column) => field(column));
      }

      const xmlText = fs.readFileSync(xmlPath, 'utf-8');
      const fields: QueryMetadataField[] = [];
      for (const child of objectInfo.children) {
        if (child.tag === 'StandardAttribute') {
          if (!isStandardAttributeAvailable(kind, xmlText, child.name)) {
            continue;
          }
          fields.push({
            name: getStandardAttributeQueryName(child.name),
            synonym: getStandardAttributePresentation(child.name),
          });
        } else if (OBJECT_FIELD_TAGS.has(child.tag)) {
          fields.push(field(child));
        }
      }
      return fields;
    } catch {
      return [];
    }
  }

  private loadConfig(configRoot: string): CachedConfig | undefined {
    const configPath = path.join(configRoot, 'Configuration.xml');
    try {
      const stat = fs.statSync(configPath);
      const fingerprint = `${stat.mtimeMs.toString()}:${stat.size.toString()}`;
      const cached = this.configCache.get(configPath);
      if (cached?.fingerprint === fingerprint) {
        return cached;
      }
      const info = parseConfigXml(configPath);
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

function isStandardAttributeAvailable(kind: MetaKind, xmlText: string, name: string): boolean {
  if (name === 'IsFolder' || name === 'Parent') {
    return !/<Hierarchical>\s*false\s*<\/Hierarchical>/u.test(xmlText);
  }
  if (name === 'Owner' && kind === 'Catalog') {
    if (/<Owners\b[^>]*\/>/u.test(xmlText)) {
      return false;
    }
    const owners = /<Owners\b[^>]*>([\s\S]*?)<\/Owners>/u.exec(xmlText);
    if (owners !== null && owners[1].trim() === '') {
      return false;
    }
  }
  return true;
}

function field(child: MetaChild): QueryMetadataField {
  return child.synonym === ''
    ? { name: child.name }
    : { name: child.name, synonym: child.synonym };
}
