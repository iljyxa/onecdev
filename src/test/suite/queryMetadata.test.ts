import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { selectQueryConfiguration } from '../../infra/query/QueryConfigSelector';
import { QueryMetadataService } from '../../infra/query/QueryMetadataService';
import { parseObjectXml } from '../../infra/xml';
import { getStandardAttributePresentation, getStandardAttributeQueryName } from '../../domain/StandardAttribute';

const CF_ROOT = path.resolve(__dirname, '../../../example/2.21/src/cf');
const CFE_ROOT = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');

function createTempConfig(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-'));
  fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Configuration.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <Catalog>Отсутствует</Catalog>
      <Catalog>Битый</Catalog>
      <Catalog>СБитымКодом</Catalog>
      <Catalog>БезСвойств</Catalog>
      <Catalog>СРеквизитами</Catalog>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`, 'utf-8');
  fs.writeFileSync(path.join(root, 'Catalogs', 'Битый.xml'), '<Other/>', 'utf-8');
  fs.writeFileSync(path.join(root, 'Catalogs', 'СБитымКодом.xml'), '<', 'utf-8');
  fs.writeFileSync(path.join(root, 'Catalogs', 'БезСвойств.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Catalog>
    <ChildObjects/>
  </Catalog>
</MetaDataObject>`, 'utf-8');
  fs.writeFileSync(path.join(root, 'Catalogs', 'СРеквизитами.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties>
      <Name>СРеквизитами</Name>
      <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>С реквизитами</v8:content></v8:item></Synonym>
    </Properties>
    <ChildObjects>
      <Attribute>
        <Properties>
          <Name>Поле1</Name>
          <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Поле один</v8:content></v8:item></Synonym>
        </Properties>
      </Attribute>
      <Attribute><Properties><Name>Поле2</Name></Properties></Attribute>
      <TabularSection>
        <Properties><Name>ТЧ</Name></Properties>
        <ChildObjects>
          <Attribute><Properties><Name>Колонка1</Name></Properties></Attribute>
          <Attribute>
            <Properties>
              <Name>Колонка2</Name>
              <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Вторая колонка</v8:content></v8:item></Synonym>
            </Properties>
          </Attribute>
        </ChildObjects>
      </TabularSection>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`, 'utf-8');
  return root;
}

suite('Конструктор запросов 1С: метаданные и выбор конфигурации (#256)', () => {
  const service = new QueryMetadataService();
  let tempRoot: string | undefined;

  teardown(() => {
    if (tempRoot !== undefined) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  test('таблицы и поля example/2.21/src/cf', () => {
    const tables = service.listTables(CF_ROOT);
    const names = tables.map((table) => table.name);
    assert.ok(names.includes('Справочник.Контрагенты'));
    assert.ok(names.includes('Справочник.Контрагенты.КонтактныеЛица'));
    assert.ok(names.includes('Документ.Заказ'));
    assert.ok(names.includes('Документ.Заказ.ТабличнаяЧасть1'));
    assert.ok(names.includes('РегистрНакопления.ТоварыНаСкладах'));
    assert.ok(names.includes('РегистрСведений.КурсыВалют'));
    assert.ok(tables.some((table) => table.tabularSection === 'КонтактныеЛица'));

    const contractorFields = service.getTableFields(CF_ROOT, 'Справочник.Контрагенты');
    const contractorNames = contractorFields.map((field) => field.name);
    for (const expected of ['Ссылка', 'Код', 'Наименование', 'ПометкаУдаления', 'ИНН', 'КПП', 'Регион']) {
      assert.ok(contractorNames.includes(expected), expected);
    }
    for (const absent of ['Родитель', 'Владелец', 'ЭтоГруппа']) {
      assert.ok(!contractorNames.includes(absent), `не должно быть ${absent}: ${contractorNames.join(', ')}`);
    }
    const description = contractorFields.find((field) => field.name === 'Наименование');
    assert.strictEqual(description?.synonym, 'Наименование');

    const warehouseNames = service.getTableFields(CF_ROOT, 'Справочник.Склады').map((field) => field.name);
    assert.ok(warehouseNames.includes('Владелец'), warehouseNames.join(', '));
    assert.ok(!warehouseNames.includes('Родитель'));
    assert.ok(!warehouseNames.includes('ЭтоГруппа'));
    assert.deepStrictEqual(parseObjectXml(path.join(CF_ROOT, 'Catalogs', 'Контрагенты.xml'))?.properties, {
      hierarchical: false,
      hasOwners: false,
    });
    assert.deepStrictEqual(parseObjectXml(path.join(CF_ROOT, 'Catalogs', 'Склады.xml'))?.properties, {
      hierarchical: false,
      hasOwners: true,
    });

    const tabularFields = service.getTableFields(CF_ROOT, 'Документ.Заказ.ТабличнаяЧасть1');
    assert.deepStrictEqual(tabularFields.map((field) => field.name), ['Реквизит1', 'Реквизит2', 'Реквизит3']);

    const registerFields = service.getTableFields(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах');
    const registerNames = registerFields.map((field) => field.name);
    for (const expected of ['Период', 'Регистратор', 'НомерСтроки', 'Активность', 'ВидДвижения', 'Количество', 'Номенклатура', 'Склад']) {
      assert.ok(registerNames.includes(expected), expected);
    }
  });

  test('таблицы расширения EVOLC читаются отдельно', () => {
    const tables = service.listTables(CFE_ROOT).map((table) => table.name);
    assert.ok(tables.includes('Справочник.ев_РабочийПроцесс'));
    assert.ok(tables.includes('Справочник.Контрагенты'));
  });

  test('регистр имён стандартных реквизитов в запросах', () => {
    assert.strictEqual(getStandardAttributeQueryName('Ref'), 'Ссылка');
    assert.strictEqual(getStandardAttributeQueryName('Description'), 'Наименование');
    assert.strictEqual(getStandardAttributeQueryName('Неизвестный'), 'Неизвестный');
    assert.strictEqual(getStandardAttributePresentation('Description'), 'Наименование');
  });

  test('неизвестные таблицы, отсутствующие XML и псевдонимы полей', () => {
    tempRoot = createTempConfig();
    const tables = service.listTables(tempRoot).map((table) => table.name);
    assert.deepStrictEqual(tables, [
      'Справочник.БезСвойств',
      'Справочник.СРеквизитами',
      'Справочник.СРеквизитами.ТЧ',
    ]);

    const fields = service.getTableFields(tempRoot, `справочник.${'СРеквизитами'.toLowerCase()}`);
    const field1 = fields.find((field) => field.name === 'Поле1');
    const field2 = fields.find((field) => field.name === 'Поле2');
    assert.ok(field1, JSON.stringify(fields));
    assert.deepStrictEqual(field1, { name: 'Поле1', synonym: 'Поле один' });
    assert.ok(field2, JSON.stringify(fields));
    assert.deepStrictEqual(field2, { name: 'Поле2' });
    assert.ok(fields.some((field) => field.name === 'Ссылка'));

    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.СРеквизитами.тч'), [
      { name: 'Колонка1' },
      { name: 'Колонка2', synonym: 'Вторая колонка' },
    ]);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.А.Б.В'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Отчет.НеТаблица'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Задача.Нет'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.Нет'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.Отсутствует'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.Битый'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.СБитымКодом'), []);
    assert.deepStrictEqual(service.getTableFields(tempRoot, 'Справочник.СРеквизитами.НетТЧ'), []);
    assert.strictEqual(parseObjectXml(path.join(tempRoot, 'Catalogs', 'СРеквизитами.xml'))?.properties, undefined);
    assert.strictEqual(parseObjectXml(path.join(tempRoot, 'Catalogs', 'БезСвойств.xml'))?.properties, undefined);
    assert.strictEqual(parseObjectXml(path.join(tempRoot, 'Catalogs', 'Битый.xml')), null);
  });

  test('фильтрация стандартных реквизитов по свойствам объекта и кэш таблиц', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-hier-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'Configuration.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <Catalog>Иерархический</Catalog>
      <Catalog>Подчиненный</Catalog>
      <Catalog>СВладельцемТекстом</Catalog>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`, 'utf-8');
      fs.writeFileSync(path.join(root, 'Catalogs', 'Иерархический.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Catalog>
    <Properties>
      <Name>Иерархический</Name>
      <Hierarchical>true</Hierarchical>
      <Owners>
      </Owners>
    </Properties>
    <ChildObjects/>
  </Catalog>
</MetaDataObject>`, 'utf-8');
      fs.writeFileSync(path.join(root, 'Catalogs', 'Подчиненный.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Catalog>
    <Properties>
      <Name>Подчиненный</Name>
      <Hierarchical>false</Hierarchical>
      <Owners>
        <xr:Item xmlns:xr="http://v8.1c.ru/8.3/xcf/readable">Catalog.Иерархический</xr:Item>
      </Owners>
    </Properties>
    <ChildObjects/>
  </Catalog>
</MetaDataObject>`, 'utf-8');
      fs.writeFileSync(path.join(root, 'Catalogs', 'СВладельцемТекстом.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Catalog>
    <Properties>
      <Name>СВладельцемТекстом</Name>
      <Hierarchical>false</Hierarchical>
      <Owners>Catalog.Иерархический</Owners>
    </Properties>
    <ChildObjects/>
  </Catalog>
</MetaDataObject>`, 'utf-8');

      const firstTables = service.listTables(root);
      const secondTables = service.listTables(root);
      assert.deepStrictEqual(firstTables.map((table) => table.name), [
        'Справочник.Иерархический',
        'Справочник.Подчиненный',
        'Справочник.СВладельцемТекстом',
      ]);
      assert.deepStrictEqual(secondTables.map((table) => table.name), firstTables.map((table) => table.name));

      assert.deepStrictEqual(parseObjectXml(path.join(root, 'Catalogs', 'Иерархический.xml'))?.properties, {
        hierarchical: true,
        hasOwners: false,
      });
      assert.deepStrictEqual(parseObjectXml(path.join(root, 'Catalogs', 'Подчиненный.xml'))?.properties, {
        hierarchical: false,
        hasOwners: true,
      });
      assert.deepStrictEqual(parseObjectXml(path.join(root, 'Catalogs', 'СВладельцемТекстом.xml'))?.properties, {
        hierarchical: false,
        hasOwners: true,
      });
      assert.ok(
        service.getTableFields(root, 'Справочник.СВладельцемТекстом').some((field) => field.name === 'Владелец')
      );

      const hierarchical = service.getTableFields(root, 'Справочник.Иерархический').map((field) => field.name);
      assert.ok(hierarchical.includes('Родитель'));
      assert.ok(hierarchical.includes('ЭтоГруппа'));
      assert.ok(!hierarchical.includes('Владелец'));

      const subordinate = service.getTableFields(root, 'Справочник.Подчиненный').map((field) => field.name);
      assert.ok(subordinate.includes('Владелец'));
      assert.ok(!subordinate.includes('Родитель'));
      assert.ok(!subordinate.includes('ЭтоГруппа'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('отсутствующий и битый Configuration.xml не бросают исключение', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-broken-'));
    try {
      const missingRoot = path.join(root, 'НетКонфигурации');
      fs.mkdirSync(missingRoot, { recursive: true });
      const missingResult = service.readTables(missingRoot);
      assert.deepStrictEqual(missingResult.tables, []);
      assert.ok(missingResult.error?.includes('Configuration.xml'), String(missingResult.error));
      assert.deepStrictEqual(service.listTables(missingRoot), []);
      assert.deepStrictEqual(service.getTableFields(missingRoot, 'Справочник.Тест'), []);

      const brokenRoot = path.join(root, 'Битый');
      fs.mkdirSync(brokenRoot, { recursive: true });
      fs.writeFileSync(path.join(brokenRoot, 'Configuration.xml'), '<MetaDataObject><Configuration><Properties>', 'utf-8');
      const brokenResult = service.readTables(brokenRoot);
      assert.deepStrictEqual(brokenResult.tables, []);
      assert.deepStrictEqual(service.listTables(brokenRoot), []);
      assert.deepStrictEqual(service.getTableFields(brokenRoot, 'Справочник.Тест'), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('выбор конфигурации по активному файлу и умолчанию', () => {
    const entries = [
      { rootPath: CF_ROOT, kind: 'cf' as const },
      { rootPath: CFE_ROOT, kind: 'cfe' as const },
    ];
    assert.strictEqual(selectQueryConfiguration(entries, path.join(CF_ROOT, 'Catalogs', 'Валюты.xml'))?.rootPath, CF_ROOT);
    assert.strictEqual(selectQueryConfiguration(entries, path.join(CFE_ROOT, 'Catalogs', 'ев_РабочийПроцесс.xml'))?.rootPath, CFE_ROOT);
    assert.strictEqual(selectQueryConfiguration(entries, path.join(os.tmpdir(), 'Внешний.bsl'))?.rootPath, CF_ROOT);
    assert.strictEqual(selectQueryConfiguration(entries)?.rootPath, CF_ROOT);
    const onlyExtension = [{ rootPath: CFE_ROOT, kind: 'cfe' as const }];
    assert.strictEqual(selectQueryConfiguration(onlyExtension, path.join(CFE_ROOT, 'Module.bsl'))?.rootPath, CFE_ROOT);
    assert.strictEqual(selectQueryConfiguration(onlyExtension)?.rootPath, CFE_ROOT);
    assert.strictEqual(selectQueryConfiguration([], undefined), undefined);
  });
});
