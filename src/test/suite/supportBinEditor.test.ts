import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildEmptySupportBin,
  isCanonicalEmptySupportBin,
  parseSupportBinDocument,
  rewriteSupportBin,
  updateSupportBinForVendor,
} from '../../infra/support/SupportBinEditor';
import { parseParentConfigurations } from '../../infra/support/ParentConfigurationsParser';
import { readConfigurationIdentity } from '../../infra/xml/ConfigurationIdentity';
import {
  CHANGES_FORBIDDEN_BIN_PATH,
  EXAMPLE_CF_ROOTS,
  readRootUuid,
} from './support/realConfigFixtures';
import { disposeTempRoot, makeTempRoot } from './support/supportUpdateFixtures';

const UUID_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const UUID_C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function syntheticProject(): string {
  return `\uFEFF{6,0,1,11111111-1111-1111-1111-111111111111,0,22222222-2222-2222-2222-222222222222,`
    + `"1.0.0.1","Vendor","Config",2,2,0,${UUID_A},${UUID_A},0,0,${UUID_B},${UUID_B},0,0,1,0,1,1}`;
}

function syntheticTarget(): string {
  return `{6,1,1,33333333-3333-3333-3333-333333333333,1,44444444-4444-4444-4444-444444444444,`
    + `"2.0.0.1","Vendor","Config",3,0,0,${UUID_A},${UUID_A},1,0,${UUID_B},${UUID_B},1,0,`
    + `${UUID_C},${UUID_C},0,0,1,1}`;
}

const REAL_NORMAL = fs.readFileSync(
  path.join(EXAMPLE_CF_ROOTS['2.20'], 'Ext', 'ParentConfigurations.bin'),
  'utf-8'
);
const REAL_FORBIDDEN = fs.readFileSync(CHANGES_FORBIDDEN_BIN_PATH, 'utf-8');

suite('SupportBinEditor — разбор и точечное редактирование ParentConfigurations.bin', () => {
  test('разбор реальных фикстур: BOM, заголовок, записи', () => {
    const normal = parseSupportBinDocument(REAL_NORMAL);
    assert.strictEqual(normal.ok, true);
    assert.strictEqual(normal.document.hasBom, true);
    assert.strictEqual(normal.document.header.changesForbidden, false);
    assert.strictEqual(normal.document.header.vendorCopyMatches, false);
    assert.strictEqual(normal.document.header.vendorVersion, '0.0.0.1');
    assert.strictEqual(normal.document.header.vendorName, 'Example');
    assert.strictEqual(normal.document.header.configurationName, 'ТорговыйУчет');
    assert.strictEqual(normal.document.records.length, 230);

    const forbidden = parseSupportBinDocument(REAL_FORBIDDEN);
    assert.strictEqual(forbidden.ok, true);
    assert.strictEqual(forbidden.document.header.changesForbidden, true);
    assert.strictEqual(forbidden.document.header.vendorCopyMatches, true);

    const bad = parseSupportBinDocument('не bin');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.reason, 'заголовок не распознан');
  });

  test('buildEmptySupportBin сохраняет наличие BOM', () => {
    assert.strictEqual(buildEmptySupportBin(REAL_NORMAL), '\uFEFF{6,0,0,0,1,0}');
    assert.strictEqual(buildEmptySupportBin('{6,0,1}'), '{6,0,0,0,1,0}');
    assert.strictEqual(buildEmptySupportBin(), '{6,0,0,0,1,0}');
  });

  test('канонический пустой .bin: парсинг, rewrite и updateSupportBinForVendor', () => {
    const empty = '\uFEFF{6,0,0,0,1,0}';
    assert.strictEqual(isCanonicalEmptySupportBin(empty), true);
    const parsed = parseSupportBinDocument(empty);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.document.hasBom, true);
    assert.strictEqual(parsed.document.header.vendorName, '');
    assert.deepStrictEqual(parsed.document.records, []);
    const parsedParent = parseParentConfigurations(empty);
    assert.strictEqual(parsedParent.ok, true);
    assert.strictEqual(parsedParent.info.changesForbidden, false);
    assert.strictEqual(parsedParent.info.vendorCount, 0);
    assert.deepStrictEqual(parsedParent.info.records, []);
    const rewrittenNoModes = rewriteSupportBin(empty, {});
    assert.strictEqual(rewrittenNoModes.ok, true);
    assert.strictEqual(rewrittenNoModes.changed, false);
    assert.strictEqual(rewrittenNoModes.text, empty);
    assert.deepStrictEqual(rewrittenNoModes.missingUuids, []);
    const rewrittenModes = rewriteSupportBin(empty, { modes: new Map([[UUID_A, 1]]) });
    assert.strictEqual(rewrittenModes.ok, true);
    assert.strictEqual(rewrittenModes.changed, false);
    assert.deepStrictEqual(rewrittenModes.missingUuids, [UUID_A]);
    assert.strictEqual(
      updateSupportBinForVendor({ projectText: empty, targetText: syntheticTarget() }),
      empty
    );
    assert.strictEqual(
      updateSupportBinForVendor({
        projectText: syntheticProject(),
        targetText: empty,
        vendorVersion: '9.9.9.9',
      }).startsWith('\uFEFF{6,0,1,'),
      true
    );
  });

  test('rewriteSupportBin меняет только код записи и сохраняет BOM/EOL/остальной текст', () => {
    const formatted = REAL_NORMAL.replace(/,/g, ',\r\n  ');
    const objectXml = path.join(EXAMPLE_CF_ROOTS['2.20'], 'Documents', 'ПриходТовара.xml');
    const uuid = readRootUuid(objectXml);
    const result = rewriteSupportBin(formatted, { modes: new Map([[uuid.toUpperCase(), 2]]) });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.changed, true);
    assert.deepStrictEqual(result.updatedUuids, [uuid]);
    assert.deepStrictEqual(result.missingUuids, []);
    assert.ok(result.text.startsWith('\uFEFF{6,\r\n  0,\r\n  1,'), 'BOM сохранён');
    assert.ok(result.text.includes(',\r\n  '), 'CRLF/пробелы сохранены');
    const parsed = parseSupportBinDocument(result.text);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.document.records.find((record) => record.uuid === uuid)?.code, 2);
    const unchanged = parseSupportBinDocument(REAL_NORMAL);
    assert.strictEqual(unchanged.ok, true);
    // Число записей и остальные коды не затронуты.
    const countCodes = new Map<number, number>();
    for (const record of parsed.document.records) {
      countCodes.set(record.code, (countCodes.get(record.code) ?? 0) + 1);
    }
    const originalCount = new Map<number, number>();
    const original = parseSupportBinDocument(formatted.replace(/,\r\n {2}/g, ','));
    for (const record of original.ok ? original.document.records : []) {
      originalCount.set(record.code, (originalCount.get(record.code) ?? 0) + 1);
    }
    assert.strictEqual(parsed.document.records.length, 230);
    assert.notDeepStrictEqual(countCodes, originalCount);
  });

  test('rewriteSupportBin: отсутствующий uuid попадает в missingUuids, текст не меняется', () => {
    const result = rewriteSupportBin(REAL_NORMAL, { modes: new Map([[UUID_A, 1]]) });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.changed, false);
    assert.deepStrictEqual(result.updatedUuids, []);
    assert.deepStrictEqual(result.missingUuids, [UUID_A]);
    assert.strictEqual(result.text, REAL_NORMAL);
  });

  test('rewriteSupportBin: правка флагов и версии поставщика с экранированием кавычек', () => {
    const result = rewriteSupportBin(REAL_NORMAL, {
      changesForbidden: true,
      vendorCopyMatches: true,
      vendorVersion: '1.0 "beta"',
      vendorUuid: 'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.changed, true);
    const parsed = parseSupportBinDocument(result.text);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.document.header.changesForbidden, true);
    assert.strictEqual(parsed.document.header.vendorCopyMatches, true);
    assert.strictEqual(parsed.document.header.vendorVersion, '1.0 "beta"');
    assert.strictEqual(parsed.document.header.vendorUuid, 'abcdefab-cdef-abcd-efab-cdefabcdefab');

    const headerOnly = rewriteSupportBin(REAL_NORMAL, {});
    assert.strictEqual(headerOnly.ok, true);
    assert.strictEqual(headerOnly.changed, false);
    assert.deepStrictEqual(headerOnly.missingUuids, []);
    const emptyModes = rewriteSupportBin(REAL_NORMAL, { modes: new Map() });
    assert.strictEqual(emptyModes.ok, true);
    assert.strictEqual(emptyModes.changed, false);

    const idempotent = rewriteSupportBin(result.text, {
      changesForbidden: true,
      vendorCopyMatches: true,
      vendorVersion: '1.0 "beta"',
      vendorUuid: 'ABCDEFAB-CDEF-ABCD-EFAB-CDEFABCDEFAB',
    });
    assert.strictEqual(idempotent.ok, true);
    assert.strictEqual(idempotent.changed, false);
  });

  test('rewriteSupportBin: несколько записей, включая уже совпадающий код', () => {
    const result = rewriteSupportBin(syntheticProject(), {
      modes: new Map([[UUID_A, 1], [UUID_B, 2]]),
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.changed, true);
    const parsed = parseSupportBinDocument(result.text);
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(
      parsed.document.records.map((record) => [record.uuid, record.code]),
      [[UUID_A, 1], [UUID_B, 2]]
    );
  });

  test('rewriteSupportBin: нераспознанный заголовок возвращает ошибку', () => {
    const result = rewriteSupportBin('bad', { changesForbidden: false });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'заголовок не распознан');
  });

  test('updateSupportBinForVendor: сохраняет коды проекта, берёт новые записи и версию поставщика', () => {
    const updated = updateSupportBinForVendor({
      projectText: syntheticProject(),
      targetText: syntheticTarget(),
    });
    const parsed = parseSupportBinDocument(updated);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.document.header.changesForbidden, false, 'флаг проекта сохраняется');
    assert.strictEqual(parsed.document.header.vendorCopyMatches, false);
    assert.strictEqual(parsed.document.header.vendorVersion, '2.0.0.1');
    assert.deepStrictEqual(
      parsed.document.records.map((record) => [record.uuid, record.code]),
      [[UUID_A, 2], [UUID_B, 0], [UUID_C, 1]]
    );
    assert.ok(!updated.startsWith('\uFEFF'), 'BOM берётся из шаблона поставщика');
  });

  test('updateSupportBinForVendor: без targetText обновляет только заголовок из проекта', () => {
    const updated = updateSupportBinForVendor({
      projectText: syntheticProject(),
      vendorVersion: '3.0.0.1',
      vendorUuid: '55555555-5555-5555-5555-555555555555',
    });
    const parsed = parseSupportBinDocument(updated);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.document.header.vendorVersion, '3.0.0.1');
    assert.strictEqual(parsed.document.header.vendorUuid, '55555555-5555-5555-5555-555555555555');
    assert.deepStrictEqual(parsed.document.records.map((record) => record.code), [2, 0]);
  });

  test('updateSupportBinForVendor: ошибки нераспознанных файлов', () => {
    assert.throws(() => updateSupportBinForVendor({ projectText: 'bad' }), /проекта не распознан/);
    assert.throws(
      () => updateSupportBinForVendor({ projectText: syntheticProject(), targetText: 'bad' }),
      /поставщика не распознан/
    );
  });

  test('readConfigurationIdentity читает uuid, версию, поставщика и имя', () => {
    const identity = readConfigurationIdentity(
      path.join(EXAMPLE_CF_ROOTS['2.20'], 'Configuration.xml')
    );
    assert.strictEqual(identity.uuid, readRootUuid(path.join(EXAMPLE_CF_ROOTS['2.20'], 'Configuration.xml')));
    assert.strictEqual(identity.version, '0.0.0.2');
    assert.strictEqual(identity.vendor, 'Example');
    assert.strictEqual(identity.name, 'ТорговыйУчет');

    const root = makeTempRoot();
    try {
      const minimalPath = path.join(root, 'Configuration.xml');
      fs.writeFileSync(
        minimalPath,
        '<?xml version="1.0" encoding="UTF-8"?>\n<MetaDataObject><Configuration></Configuration></MetaDataObject>\n',
        'utf-8'
      );
      assert.deepStrictEqual(readConfigurationIdentity(minimalPath), {
        uuid: '',
        version: '',
        vendor: '',
        name: '',
      });
    } finally {
      disposeTempRoot(root);
    }
  });
});
