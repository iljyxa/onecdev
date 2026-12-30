import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  parseConfigDumpInfo,
  parseConfigDumpInfoEntries,
  parseConfigDumpInfoUnitIds,
  readConfigDumpInfoFile,
} from '../../infra/xml/ConfigDumpInfoReader';

/**
 * `ConfigDumpInfoReader` разбирает `ConfigDumpInfo.xml` (эталон хранилища/базы после
 * `-Mode UpdateInfo`/полной выгрузки) в карту `name → configVersion`. Только записи
 * С атрибутом `configVersion` значимы для инкрементальной стратегии корня
 * (issue #1, RepositoryDumpPlan/ConfigDumpInfoDiff) — вложенные ссылки на
 * реквизиты/колонки без `configVersion` не участвуют в сравнении версий.
 */

const EXAMPLE_2_21_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const EXAMPLE_2_20_CF = path.resolve(__dirname, '../../../example/2.20/src/cf');
const EXAMPLE_2_20_REPO_NEXT = path.resolve(__dirname, '../../../example/2.20/repo-next');
const EXAMPLE_2_21_REPO_NEXT = path.resolve(__dirname, '../../../example/2.21/repo-next');
const EXAMPLE_2_20_EVOLC = path.resolve(__dirname, '../../../example/2.20/src/cfe/EVOLC');
const EXAMPLE_EVOLC = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');

suite('ConfigDumpInfoReader — parseConfigDumpInfo/readConfigDumpInfoFile', () => {
  test('2.21 cf: 158 записей с configVersion, Catalog.Валюты и Configuration.*.SessionModule присутствуют', () => {
    const map = readConfigDumpInfoFile(path.join(EXAMPLE_2_21_CF, 'ConfigDumpInfo.xml'));
    assert.ok(map, 'Файл фикстуры должен разбираться.');
    assert.strictEqual(map.size, 158);
    assert.strictEqual(map.get('Catalog.Валюты'), '1a40c1e04607b24b99e0254f131b116000000000');
    assert.strictEqual(map.get('Configuration.ТорговыйУчет.SessionModule'), '1c0565a424569744bedddd95b1ebe60d00000000');
    assert.ok(map.has('Catalog.СобственныйСправочник'));
    assert.ok(map.has('Subsystem.Продажи.Subsystem.Розница.Subsystem.Интернет'));
    // Вложенная ссылка на реквизит без атрибута configVersion не должна попасть в карту.
    assert.strictEqual(map.has('AccumulationRegister.БонусныеБаллы.Attribute.ВидОперации'), false);
  });

  test('2.20 cf: 158 записей с configVersion, Catalog.Валюты, Configuration.*.SessionModule и вложенная подсистема присутствуют', () => {
    const map = readConfigDumpInfoFile(path.join(EXAMPLE_2_20_CF, 'ConfigDumpInfo.xml'));
    assert.ok(map);
    assert.strictEqual(map.size, 158);
    assert.strictEqual(map.get('Catalog.Валюты'), '350b03c766059ffd5f0c6dd6d720347900000000');
    assert.strictEqual(map.get('Configuration.ТорговыйУчет.SessionModule'), '92fe011721dca88a21b97d5ace33c0dd00000000');
    assert.strictEqual(map.has('Catalog.СобственныйСправочник'), true);
    assert.strictEqual(map.has('Subsystem.Продажи.Subsystem.Розница.Subsystem.Интернет'), true);
  });

  test('2.20 EVOLC (cfe, F2): 24 записи с configVersion, собственная форма ев_РабочийПроцесс присутствует', () => {
    const map = readConfigDumpInfoFile(path.join(EXAMPLE_2_20_EVOLC, 'ConfigDumpInfo.xml'));
    assert.ok(map);
    assert.strictEqual(map.size, 24);
    assert.strictEqual(map.get('Configuration.EVOLC'), 'f88a590e7f6443274698b86aa9e2724455292710');
    assert.ok(map.has('Catalog.ев_РабочийПроцесс.Form.ФормаЭлемента'));
    assert.ok(map.has('Catalog.ев_РабочийПроцесс.ObjectModule'));
  });

  for (const [format, cfRoot, nextRoot] of [
    ['2.20', EXAMPLE_2_20_CF, EXAMPLE_2_20_REPO_NEXT],
    ['2.21', EXAMPLE_2_21_CF, EXAMPLE_2_21_REPO_NEXT],
  ]) {
    test(`${format} repo-next (F4): ConfigDumpInfo следующей версии отражает удалённые и добавленные единицы`, () => {
      const base = readConfigDumpInfoFile(path.join(cfRoot, 'ConfigDumpInfo.xml'));
      const map = readConfigDumpInfoFile(path.join(nextRoot, 'ConfigDumpInfo.xml'));
      assert.ok(base);
      assert.ok(map);
      assert.strictEqual(map.size, 157);
      assert.ok(map.has('Catalog.Контрагенты.Form.ФормаВыбора'));
      assert.strictEqual(map.has('Catalog.Контрагенты.Form.ФормаСписка'), false);
      assert.ok(map.has('ExternalDataSource.ИнтернетМагазин.Table.Клиенты'));
      assert.strictEqual(map.has('ExternalDataSource.ИнтернетМагазин.Cube.Продажи.DimensionTable.Регионы'), false);
      assert.strictEqual(map.get('Catalog.Валюты'), base.get('Catalog.Валюты'));
      assert.notStrictEqual(map.get('Catalog.Контрагенты'), base.get('Catalog.Контрагенты'));
    });
  }

  test('EVOLC (cfe): 24 записи с configVersion, Configuration.EVOLC и единицы справочника Склады присутствуют', () => {
    const map = readConfigDumpInfoFile(path.join(EXAMPLE_EVOLC, 'ConfigDumpInfo.xml'));
    assert.ok(map);
    assert.strictEqual(map.size, 24);
    assert.strictEqual(map.get('Configuration.EVOLC'), '61ae22731467731720263928405d9b8964a98e82');
    assert.strictEqual(map.get('Catalog.Контрагенты'), '765c182ed8840d3a96ed7aa761ea83b8479b4108');
    assert.ok(map.has('Catalog.ев_РабочийПроцесс.Form.ФормаЭлемента'));
    assert.ok(map.has('Catalog.Склады.Form.ев_ФормаЭлемента'));
    assert.ok(map.has('Catalog.Склады.Template.ев_Макет'));
    // У Catalog.Контрагенты есть дочерний Attribute.КПП без configVersion — не должен попасть в карту.
    assert.strictEqual(map.has('Catalog.Контрагенты.Attribute.КПП'), false);
  });

  test('readConfigDumpInfoFile — несуществующий файл даёт null', () => {
    assert.strictEqual(readConfigDumpInfoFile(path.join(EXAMPLE_EVOLC, 'НетТакогоФайла.xml')), null);
  });

  test('parseConfigDumpInfo снимает BOM перед разбором', () => {
    const xml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<ConfigDumpInfo xmlns="http://v8.1c.ru/8.3/xcf/dumpinfo">
  <ConfigVersions>
    <Metadata name="Catalog.Тест" id="11111111-1111-1111-1111-111111111111" configVersion="abc123"/>
  </ConfigVersions>
</ConfigDumpInfo>`;
    const map = parseConfigDumpInfo(xml);
    assert.strictEqual(map.get('Catalog.Тест'), 'abc123');
  });

  test('parseConfigDumpInfoEntries: запись без атрибута id получает id="" (fallback ??)', () => {
    const xml = `<ConfigDumpInfo xmlns="http://v8.1c.ru/8.3/xcf/dumpinfo">
  <ConfigVersions>
    <Metadata name="Catalog.БезId" configVersion="abc123"/>
  </ConfigVersions>
</ConfigDumpInfo>`;
    const entries = parseConfigDumpInfoEntries(xml);
    assert.deepStrictEqual(entries, [{ name: 'Catalog.БезId', id: '', configVersion: 'abc123' }]);
  });

  test('parseConfigDumpInfo на пустой строке отдаёт пустую карту (не бросает)', () => {
    const map = parseConfigDumpInfo('');
    assert.strictEqual(map.size, 0);
  });

  test('parseConfigDumpInfo на нераспознаваемом тексте отдаёт пустую карту (не бросает)', () => {
    const map = parseConfigDumpInfo('это не xml вообще');
    assert.strictEqual(map.size, 0);
  });

  test('readConfigDumpInfoFile на существующем, но пустом файле отдаёт пустую (не null) карту', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-configdumpinfo-empty-'));
    try {
      const filePath = path.join(tempDir, 'ConfigDumpInfo.xml');
      fs.writeFileSync(filePath, '', 'utf-8');
      const map = readConfigDumpInfoFile(filePath);
      assert.ok(map, 'Существующий (пусть и пустой) файл не должен трактоваться как отсутствующий.');
      assert.strictEqual(map.size, 0);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('вложенные записи с configVersion учитываются наравне с корневыми (иерархический формат)', () => {
    const xml = `<ConfigDumpInfo xmlns="http://v8.1c.ru/8.3/xcf/dumpinfo">
  <ConfigVersions>
    <Metadata name="Catalog.Товары" id="uuid-1" configVersion="root-hash">
      <Metadata name="Catalog.Товары.Attribute.Артикул" id="uuid-2"/>
    </Metadata>
    <Metadata name="Catalog.Товары.ObjectModule" id="uuid-3" configVersion="module-hash"/>
  </ConfigVersions>
</ConfigDumpInfo>`;
    const map = parseConfigDumpInfo(xml);
    assert.strictEqual(map.size, 2);
    assert.strictEqual(map.get('Catalog.Товары'), 'root-hash');
    assert.strictEqual(map.get('Catalog.Товары.ObjectModule'), 'module-hash');
    assert.strictEqual(map.has('Catalog.Товары.Attribute.Артикул'), false);
  });
});

/**
 * Issue #6: uuid единицы хранилища (OBJID в 1CD и ответе сервера) = uuid записи
 * ConfigDumpInfo.xml с `configVersion`. Записи модулей (`<uuid>.0` и т.п.) и вложенные
 * ссылки без версии единицами не являются.
 */
suite('ConfigDumpInfoReader — parseConfigDumpInfoUnitIds (issue #6)', () => {
  const text = fs.readFileSync(path.join(EXAMPLE_2_21_CF, 'ConfigDumpInfo.xml'), 'utf-8');

  test('uuid → имя единицы: справочник и его форма', () => {
    const ids = parseConfigDumpInfoUnitIds(text);
    assert.strictEqual(ids.get('2c53bb9d-bda3-431e-95f5-0d4145c8ac74'), 'Catalog.Контрагенты');
    assert.strictEqual(ids.get('aee063ce-8ead-4c2e-9d7b-1bff5536f475'), 'Catalog.Контрагенты.Form.ФормаСписка');
  });

  test('ключей с суффиксом .N нет; записей без configVersion нет', () => {
    const ids = parseConfigDumpInfoUnitIds(text);
    assert.ok([...ids.keys()].every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)));
    const versioned = new Set(parseConfigDumpInfoEntries(text).map((entry) => entry.name));
    assert.ok([...ids.values()].every((name) => versioned.has(name)));
    assert.ok(![...ids.values()].includes('Catalog.Контрагенты.Attribute.ИНН'));
  });

  test('повтор UUID под разными именами исключается из сопоставления', () => {
    const duplicate = text.replace(/(name="Catalog.Банки" id=")[^"]+/, '$12c53bb9d-bda3-431e-95f5-0d4145c8ac74');
    assert.ok(!parseConfigDumpInfoUnitIds(duplicate).has('2c53bb9d-bda3-431e-95f5-0d4145c8ac74'));
  });

  test('BOM снимается; uuid в верхнем регистре нормализуется', () => {
    assert.strictEqual(text.charCodeAt(0), 0xfeff, 'фикстура с BOM');
    const upper = text.replace('2c53bb9d-bda3-431e-95f5-0d4145c8ac74', '2C53BB9D-BDA3-431E-95F5-0D4145C8AC74');
    assert.strictEqual(parseConfigDumpInfoUnitIds(upper).get('2c53bb9d-bda3-431e-95f5-0d4145c8ac74'), 'Catalog.Контрагенты');
  });
});
