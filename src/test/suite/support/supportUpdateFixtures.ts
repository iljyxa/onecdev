import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseSupportBinDocument, type SupportBinDocument } from '../../../infra/support/SupportBinEditor';
import { createTempDir, removeTempDir } from './tempDirectory';

export function parseBinDocumentOrThrow(text: string): SupportBinDocument {
  const parsed = parseSupportBinDocument(text);
  if (!parsed.ok) {
    assert.fail(`ParentConfigurations.bin не распознан: ${parsed.reason}`);
  }
  return parsed.document;
}

export const TEST_CONFIG_UUID = '11111111-1111-1111-1111-111111111111';
export const TEST_CONFIG_UUID_2 = '22222222-2222-2222-2222-222222222222';
export const TEST_VENDOR_UUID = '33333333-3333-3333-3333-333333333333';
export const TEST_REMOVED_UUID = '44444444-4444-4444-4444-444444444444';
export const TEST_EDITABLE_UUID = '55555555-5555-5555-5555-555555555555';
export const TEST_LOCKED_UUID = '66666666-6666-6666-6666-666666666666';

export const TEST_CONFIG_NAME = 'ТестоваяКонфигурация';
export const TEST_VENDOR_NAME = 'ТестовыйПоставщик';

export interface SyntheticSupportRecord {
  readonly uuid: string;
  readonly code: 0 | 1 | 2;
}

export interface SyntheticSupportBinOptions {
  readonly configName?: string;
  readonly vendorName?: string;
  readonly vendorVersion?: string;
  readonly configUuid?: string;
  readonly vendorUuid?: string;
  readonly changesForbidden?: boolean;
  readonly vendorCopyMatches?: boolean;
  readonly records?: readonly SyntheticSupportRecord[];
  readonly bom?: boolean;
}

/** Собирает минимальный `.bin` формата платформы для модульных тестов. */
export function buildSyntheticSupportBin(options: SyntheticSupportBinOptions = {}): string {
  const records = options.records ?? [];
  const header = [
    '{6',
    options.changesForbidden ? '1' : '0',
    '1',
    options.vendorUuid ?? TEST_VENDOR_UUID,
    options.vendorCopyMatches ? '1' : '0',
    options.configUuid ?? TEST_CONFIG_UUID_2,
    `"${options.vendorVersion ?? '1.0.0.1'}"`,
    `"${options.vendorName ?? TEST_VENDOR_NAME}"`,
    `"${options.configName ?? TEST_CONFIG_NAME}"`,
    String(records.length),
  ].join(',');
  const body = records.map((record) => `${String(record.code)},0,${record.uuid},${record.uuid}`).join(',');
  const tail = records.length > 0 ? `,${body},1,1}` : ',1,1}';
  return `${options.bom === false ? '' : '\uFEFF'}${header}${tail}`;
}

export interface MinimalConfigXmlOptions {
  readonly uuid?: string;
  readonly version?: string;
  readonly vendor?: string;
  readonly name?: string;
}

export function minimalConfigurationXml(options: MinimalConfigXmlOptions = {}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" version="2.20">',
    `<Configuration uuid="${options.uuid ?? TEST_CONFIG_UUID}">`,
    '<Properties>',
    `<Name>${options.name ?? TEST_CONFIG_NAME}</Name>`,
    `<Version>${options.version ?? '1.0.0.1'}</Version>`,
    `<Vendor>${options.vendor ?? TEST_VENDOR_NAME}</Vendor>`,
    '</Properties>',
    '</Configuration>',
    '</MetaDataObject>',
    '',
  ].join('\n');
}

export function minimalObjectXml(kind: string, uuid: string, name: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" version="2.20">',
    `<${kind} uuid="${uuid}">`,
    '<Properties>',
    `<Name>${name}</Name>`,
    '</Properties>',
    `</${kind}>`,
    '</MetaDataObject>',
    '',
  ].join('\n');
}

export function makeTempRoot(prefix = 'onecdev-support-test-'): string {
  return createTempDir(prefix);
}

export function disposeTempRoot(root: string): void {
  removeTempDir(root);
}

export function writeFiles(root: string, files: Readonly<Record<string, string | Buffer>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const fullPath = path.join(root, rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    if (typeof content === 'string') {
      fs.writeFileSync(fullPath, content, 'utf-8');
    } else {
      fs.writeFileSync(fullPath, content);
    }
  }
}

export function writeSupportBin(configRoot: string, text: string): string {
  const binPath = path.join(configRoot, 'Ext', 'ParentConfigurations.bin');
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, text, 'utf-8');
  return binPath;
}

export function writeVendorCopy(configRoot: string, configurationName: string, content: string | Buffer): string {
  const vendorPath = path.join(configRoot, 'Ext', 'ParentConfigurations', `${configurationName}.cf`);
  fs.mkdirSync(path.dirname(vendorPath), { recursive: true });
  if (typeof content === 'string') {
    fs.writeFileSync(vendorPath, content, 'utf-8');
  } else {
    fs.writeFileSync(vendorPath, content);
  }
  return vendorPath;
}

export interface SupportProjectFixtureOptions {
  readonly changesForbidden?: boolean;
  readonly vendorCopy?: boolean;
  readonly version?: string;
  readonly records?: readonly SyntheticSupportRecord[];
}

export interface SupportProjectFixture {
  readonly root: string;
  readonly configRoot: string;
  readonly binPath: string;
  readonly vendorCopyPath: string;
  readonly disposed: boolean;
  dispose(): void;
}

/** Минимальный проект на поддержке: Configuration.xml, объект, `.bin` и копия поставщика. */
export function createSupportProjectFixture(options: SupportProjectFixtureOptions = {}): SupportProjectFixture {
  const root = makeTempRoot();
  const configRoot = path.join(root, 'cf');
  const records = options.records ?? [
    { uuid: TEST_CONFIG_UUID, code: 1 },
    { uuid: TEST_EDITABLE_UUID, code: 1 },
    { uuid: TEST_LOCKED_UUID, code: 0 },
  ];
  writeFiles(configRoot, {
    'Configuration.xml': minimalConfigurationXml({ version: options.version ?? '1.0.0.1' }),
    'Catalogs/Объект.xml': minimalObjectXml('Catalog', TEST_EDITABLE_UUID, 'Объект'),
  });
  const binPath = writeSupportBin(
    configRoot,
    buildSyntheticSupportBin({
      changesForbidden: options.changesForbidden === true,
      records,
    })
  );
  const vendorCopyPath = path.join(configRoot, 'Ext', 'ParentConfigurations', `${TEST_CONFIG_NAME}.cf`);
  if (options.vendorCopy !== false) {
    writeVendorCopy(configRoot, TEST_CONFIG_NAME, 'OLD-VENDOR-CF');
  }
  let disposed = false;
  return {
    root,
    configRoot,
    binPath,
    vendorCopyPath,
    get disposed() {
      return disposed;
    },
    dispose(): void {
      if (!disposed) {
        disposed = true;
        disposeTempRoot(root);
      }
    },
  };
}
