import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { selectQueryConfiguration } from '../../infra/query/QueryConfigSelector';
import { QueryMetadataService } from '../../infra/query/QueryMetadataService';
import { parseObjectXml } from '../../infra/xml';
import { getStandardAttributePresentation, getStandardAttributeQueryName } from '../../domain/StandardAttribute';
import { META_TYPES, type MetaKind } from '../../domain/MetaTypes';
import {
  getQueryTableKindDef,
  type QueryVirtualTableParameter,
} from '../../domain/query/QueryTableCatalog';
import { resolveQueryDocumentFields } from '../../domain/query/QueryFieldResolver';
import { generateQueryDocument } from '../../domain/query/QueryGenerator';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { validateQueryDocument } from '../../domain/query/QueryValidation';
import { ONE_C_TYPE_NAMES } from '../../infra/repository/RepositoryObjectNames';
import { createTempDir, removeTempDir } from './support/tempDirectory';

const CF_ROOT = path.resolve(__dirname, '../../../example/2.21/src/cf');
const CFE_ROOT = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');

function typedProperty(name: string, types: readonly string[], extra = ''): string {
  const typeTags = types.map((type) => `<v8:Type>${type}</v8:Type>`).join('');
  return `<Properties><Name>${name}</Name>${extra}<Type>${typeTags}</Type></Properties>`;
}

function xmlForKind(kind: MetaKind, name: string, supportsTabularSections: boolean): string {
  const properties =
    kind === 'InformationRegister'
      ? '<InformationRegisterPeriodicity>Day</InformationRegisterPeriodicity>'
      : kind === 'CalculationRegister'
        ? '<Periodicity>Month</Periodicity><ActionPeriod>true</ActionPeriod>'
        : kind === 'Constant'
          ? '<Type><v8:Type>xs:boolean</v8:Type></Type>'
          : '';
  const tabularSection = supportsTabularSections
    ? `<TabularSection><Properties><Name>ТЧ</Name></Properties><ChildObjects>
        <Attribute>${typedProperty('Колонка', ['xs:decimal'])}</Attribute>
      </ChildObjects></TabularSection>`
    : '';
  let children = tabularSection;
  if (kind === 'Catalog') {
    children = `
      <Attribute>${typedProperty('Строковый', ['xs:string'])}</Attribute>
      <Attribute>${typedProperty('Ссылочный', ['cfg:CatalogRef.Товары'])}</Attribute>
      <Attribute>${typedProperty('Смешанный', ['xs:string', 'xs:decimal'])}</Attribute>
      ${tabularSection}`;
  } else if (kind === 'Enum') {
    children = '<EnumValue><Properties><Name>Значение1</Name></Properties></EnumValue>';
  } else if (kind === 'Task') {
    children = `<AddressingAttribute>${typedProperty('Адресация', ['xs:string'])}</AddressingAttribute>${tabularSection}`;
  } else if (
    kind === 'InformationRegister' ||
    kind === 'AccumulationRegister' ||
    kind === 'AccountingRegister' ||
    kind === 'CalculationRegister'
  ) {
    children = `
      <Dimension>${typedProperty('Номенклатура', ['cfg:CatalogRef.Номенклатура'])}</Dimension>
      <Resource>${typedProperty('Количество', ['xs:decimal'])}</Resource>
      <Attribute>${typedProperty('Комментарий', ['xs:string'])}</Attribute>
      ${tabularSection}`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <${kind}>
    <Properties><Name>${name}</Name>${properties}</Properties>
    <ChildObjects>${children}</ChildObjects>
  </${kind}>
</MetaDataObject>`;
}

const QUERY_KINDS: readonly MetaKind[] = (Object.keys(META_TYPES) as MetaKind[]).filter(
  (kind) => META_TYPES[kind].queryTables !== undefined
);

function createAllKindsConfig(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-kinds-'));
  const childObjects: string[] = [];
  for (const kind of QUERY_KINDS) {
    const folder = META_TYPES[kind].folder;
    if (folder === undefined) {
      throw new Error(`Нет папки выгрузки для ${kind}`);
    }
    const def = getQueryTableKindDef(kind);
    if (def === undefined) {
      throw new Error(`Нет описания вида ${kind}`);
    }
    fs.mkdirSync(path.join(root, folder), { recursive: true });
    const name = `Объект_${kind}`;
    childObjects.push(`<${kind}>${name}</${kind}>`);
    fs.writeFileSync(
      path.join(root, folder, `${name}.xml`),
      xmlForKind(kind, name, def.supportsTabularSections),
      'utf-8'
    );
  }
  childObjects.push('<InformationRegister>Непериодический</InformationRegister>');
  fs.writeFileSync(
    path.join(root, 'InformationRegisters', 'Непериодический.xml'),
    xmlForKind('InformationRegister', 'Непериодический', false).replace(
      '<InformationRegisterPeriodicity>Day</InformationRegisterPeriodicity>',
      ''
    ),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(root, 'Configuration.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${childObjects.join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`,
    'utf-8'
  );
  return root;
}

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
    assert.deepStrictEqual(tabularFields.map((field) => field.name), [
      'Ссылка',
      'НомерСтроки',
      'Реквизит1',
      'Реквизит2',
      'Реквизит3',
    ]);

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
      { name: 'Ссылка', synonym: 'Ссылка', type: 'Ссылка' },
      { name: 'НомерСтроки', synonym: 'НомерСтроки', type: 'Число' },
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

  test('неполный каталог: битый или отсутствующий XML объекта помечает readTables как incomplete', () => {
    const root = createAllKindsConfig();
    const service = new QueryMetadataService();
    try {
      const catalogXml = path.join(root, 'Catalogs', 'Объект_Catalog.xml');
      // parseObjectXml кэширует по mtimeMs: каждой версии файла назначаем
      // гарантированно возрастающую метку, не полагаясь на скорость записи.
      let mtime = Date.now() - 60_000;
      const assignMtime = (): void => {
        const time = new Date(mtime);
        fs.utimesSync(catalogXml, time, time);
        mtime += 2_000;
      };
      assignMtime();
      const valid = service.readTables(root);
      assert.strictEqual(valid.incomplete, undefined);
      assert.ok(valid.tables.some((table) => table.name === 'Справочник.Объект_Catalog'));

      fs.writeFileSync(catalogXml, 'not xml', 'utf-8');
      assignMtime();
      const broken = service.readTables(root);
      assert.strictEqual(broken.incomplete, true);
      assert.ok(!broken.tables.some((table) => table.name === 'Справочник.Объект_Catalog'));
      assert.strictEqual(service.readTables(root).incomplete, true);

      fs.rmSync(catalogXml, { force: true });
      const missing = service.readTables(root);
      assert.strictEqual(missing.incomplete, true);
      assert.ok(!missing.tables.some((table) => table.name === 'Справочник.Объект_Catalog'));

      fs.writeFileSync(catalogXml, xmlForKind('Catalog', 'Объект_Catalog', true), 'utf-8');
      assignMtime();
      const restored = service.readTables(root);
      assert.strictEqual(restored.incomplete, undefined);
      assert.ok(restored.tables.some((table) => table.name === 'Справочник.Объект_Catalog'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш отсутствующего объекта: удаление XML и восстановление без правки Configuration.xml', () => {
    const root = createAllKindsConfig();
    const service = new QueryMetadataService();
    try {
      const listNames = (): string[] => service.listTables(root).map((table) => table.name);
      assert.ok(listNames().includes('Справочник.Объект_Catalog'));

      const catalogXml = path.join(root, 'Catalogs', 'Объект_Catalog.xml');
      fs.rmSync(catalogXml, { force: true });
      assert.ok(!listNames().includes('Справочник.Объект_Catalog'));
      assert.strictEqual(service.readTables(root).incomplete, true);

      fs.writeFileSync(catalogXml, xmlForKind('Catalog', 'Объект_Catalog', true), 'utf-8');
      const restoredTime = new Date(Date.now() + 2000);
      fs.utimesSync(catalogXml, restoredTime, restoredTime);
      const restored = listNames();
      assert.ok(restored.includes('Справочник.Объект_Catalog'));
      assert.ok(restored.includes('Справочник.Объект_Catalog.ТЧ'));
      assert.strictEqual(service.readTables(root).incomplete, undefined);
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

  test('физический путь BSL в расширении при алиасе корней выбирает расширение (#398)', function () {
    const sandbox = createTempDir('onecdev-query-config-alias-');
    try {
      const project = path.join(sandbox, 'project');
      const cfRoot = path.join(project, 'src', 'cf');
      const cfeRoot = path.join(project, 'src', 'cfe', 'Ext');
      fs.cpSync(CF_ROOT, cfRoot, { recursive: true });
      fs.cpSync(CFE_ROOT, cfeRoot, { recursive: true });
      const alias = path.join(sandbox, 'L');
      try {
        fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        this.skip();
        return;
      }
      const entries = [
        { rootPath: path.join(alias, 'src', 'cf'), kind: 'cf' as const },
        { rootPath: path.join(alias, 'src', 'cfe', 'Ext'), kind: 'cfe' as const },
      ];
      const cfeModule = path.join(cfeRoot, 'Catalogs', 'ев_РабочийПроцесс', 'Ext', 'ObjectModule.bsl');
      assert.strictEqual(selectQueryConfiguration(entries, cfeModule)?.kind, 'cfe');
      assert.strictEqual(
        selectQueryConfiguration(entries, path.join(cfRoot, 'Catalogs', 'Валюты.xml'))?.kind,
        'cf'
      );
      const nestedEntries = [
        { rootPath: path.join(alias, 'src', 'cfe', 'Ext'), kind: 'cfe' as const },
        { rootPath: path.join(alias, 'src'), kind: 'cf' as const },
      ];
      assert.strictEqual(selectQueryConfiguration(nestedEntries, cfeModule)?.kind, 'cfe');
    } finally {
      removeTempDir(sandbox);
    }
  });

  test('example/2.21/src/cf: виртуальные таблицы, типы полей, схема и группы', () => {
    const tables = service.listTables(CF_ROOT);
    const byName = new Map(tables.map((table) => [table.name, table]));
    assert.ok(byName.has('РегистрСведений.КурсыВалют.СрезПоследних'));
    assert.ok(byName.has('РегистрСведений.КурсыВалют.СрезПервых'));
    assert.ok(byName.has('РегистрНакопления.ТоварыНаСкладах.Остатки'));
    assert.ok(byName.has('РегистрНакопления.ТоварыНаСкладах.Обороты'));
    assert.ok(byName.has('РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты'));
    assert.ok(byName.has('РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт'));
    assert.ok(byName.has('РегистрРасчета.Начисления.БазовыеДанные'));
    assert.ok(byName.has('Перечисление.PushУведомления'));
    assert.ok(byName.has('Константа.ИспользоватьВозвраты'));

    const virtual = byName.get('РегистрНакопления.ТоварыНаСкладах.Остатки');
    assert.ok(virtual);
    assert.strictEqual(virtual.kind, 'AccumulationRegister');
    assert.strictEqual(virtual.objectName, 'ТоварыНаСкладах');
    assert.strictEqual(virtual.virtualTable, 'Остатки');
    assert.deepStrictEqual(
      virtual.parameters?.map((parameter) => parameter.name),
      ['Период', 'Условие']
    );

    const schema = service.getTableSchema(CF_ROOT, 'Справочник.Контрагенты');
    assert.ok(schema);
    assert.strictEqual(schema.table.kind, 'Catalog');
    assert.strictEqual(schema.virtualTable, undefined);
    assert.strictEqual(schema.fields.find((field) => field.name === 'ИНН')?.type, 'Строка');
    assert.strictEqual(schema.fields.find((field) => field.name === 'Регион')?.type, 'Справочник.Регионы');
    assert.deepStrictEqual(service.getTableFields(CF_ROOT, 'Справочник.Контрагенты'), schema.fields);

    const groups = service.getTableFieldGroups(CF_ROOT, 'Справочник.Контрагенты');
    assert.ok(groups);
    assert.ok(groups.attributes.some((field) => field.name === 'ИНН' && field.type === 'Строка'));
    assert.ok(groups.standard.some((field) => field.name === 'Ссылка'));
    assert.deepStrictEqual(groups.dimensions, []);
    assert.deepStrictEqual(groups.resources, []);

    assert.deepStrictEqual(
      service
        .getVirtualTableParameters(CF_ROOT, 'РегистрСведений.КурсыВалют', 'СрезПоследних')
        .map((parameter) => parameter.name),
      ['Период', 'Условие']
    );
    assert.deepStrictEqual(
      service.getVirtualTableParameters(CF_ROOT, 'РегистрСведений.КурсыВалют', 'срезпоследних'),
      service.getVirtualTableParameters(CF_ROOT, 'РегистрСведений.КурсыВалют', 'СрезПоследних')
    );
    assert.deepStrictEqual(
      service
        .getVirtualTableParameters(CF_ROOT, 'РегистрБухгалтерии.Хозрасчетный', 'Обороты')
        .map((parameter) => parameter.name),
      [
        'НачалоПериода',
        'КонецПериода',
        'Периодичность',
        'УсловиеСчета',
        'Субконто',
        'Условие',
        'УсловиеКорСчета',
        'КорСубконто',
      ]
    );
    assert.deepStrictEqual(
      service.getVirtualTableParameters(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах', 'НетТакой'),
      []
    );
    assert.deepStrictEqual(
      service.getVirtualTableParameters(CF_ROOT, 'Справочник.Контрагенты', 'Остатки'),
      []
    );

    const sliceFields = service.getTableFields(CF_ROOT, 'РегистрСведений.КурсыВалют.СрезПоследних');
    const slice = new Map(sliceFields.map((field) => [field.name, field]));
    assert.strictEqual(slice.get('Период')?.type, 'Дата');
    assert.strictEqual(slice.get('Валюта')?.type, 'Справочник.Номенклатура');
    assert.strictEqual(slice.get('Курс')?.type, 'Число');

    const sliceSchema = service.getTableSchema(CF_ROOT, 'РегистрСведений.КурсыВалют.СрезПоследних');
    assert.ok(sliceSchema);
    assert.strictEqual(sliceSchema.virtualTable?.name, 'СрезПоследних');
    assert.deepStrictEqual(sliceSchema.fields, sliceFields);

    assert.strictEqual(
      parseObjectXml(path.join(CF_ROOT, 'InformationRegisters', 'КонтактнаяИнформация.xml'))?.properties?.periodicity,
      'Nonperiodical'
    );
    assert.ok(!byName.has('РегистрСведений.КонтактнаяИнформация.СрезПоследних'));
    assert.ok(!byName.has('РегистрСведений.КонтактнаяИнформация.СрезПервых'));
    assert.deepStrictEqual(
      service.getTableFields(CF_ROOT, 'РегистрСведений.КонтактнаяИнформация.СрезПоследних'),
      []
    );
    assert.strictEqual(
      service.getTableSchema(CF_ROOT, 'РегистрСведений.КонтактнаяИнформация.СрезПервых'),
      undefined
    );
    assert.deepStrictEqual(
      service.getVirtualTableParameters(
        CF_ROOT,
        'РегистрСведений.КонтактнаяИнформация',
        'СрезПоследних'
      ),
      []
    );
    assert.strictEqual(
      service.getTableFieldGroups(
        CF_ROOT,
        'РегистрСведений.КонтактнаяИнформация.СрезПоследних'
      ),
      undefined
    );

    const balance = service.getTableFields(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах.Остатки');
    const balanceMap = new Map(balance.map((field) => [field.name, field]));
    assert.strictEqual(balanceMap.get('КоличествоОстаток')?.type, 'Число');
    assert.strictEqual(balanceMap.get('Номенклатура')?.type, 'Справочник.Номенклатура');
    assert.ok(balanceMap.has('Склад'));
    assert.ok(!balanceMap.has('Период'));

    const turnover = service
      .getTableFields(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах.Обороты')
      .map((field) => field.name);
    assert.ok(turnover.includes('КоличествоОборот'));
    assert.ok(turnover.includes('Период'));

    const balanceAndTurnover = service
      .getTableFields(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты')
      .map((field) => field.name);
    for (const name of [
      'КоличествоНачальныйОстаток',
      'КоличествоОборот',
      'КоличествоПриход',
      'КоличествоРасход',
      'КоличествоКонечныйОстаток',
      'Период',
    ]) {
      assert.ok(balanceAndTurnover.includes(name), name);
    }

    const accountingBalance = service
      .getTableFields(CF_ROOT, 'РегистрБухгалтерии.Хозрасчетный.Остатки')
      .map((field) => field.name);
    for (const name of ['Счет', 'Субконто1', 'Субконто3', 'Измерение1', 'Ресурс1Остаток']) {
      assert.ok(accountingBalance.includes(name), name);
    }
    const dtkt = service
      .getTableFields(CF_ROOT, 'РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт')
      .map((field) => field.name);
    assert.ok(dtkt.includes('СчетДт'));
    assert.ok(dtkt.includes('СчетКт'));
    assert.ok(dtkt.includes('Ресурс1Оборот'));

    const calculation = service.getTableFields(CF_ROOT, 'РегистрРасчета.Начисления.БазовыеДанные');
    assert.ok(calculation.some((field) => field.name === 'Сумма' && field.type === 'Число'));
    assert.ok(calculation.some((field) => field.name === 'Организация' && field.type === 'Справочник.Организации'));
    const actualActions = service.getTableSchema(
      CF_ROOT,
      'РегистрРасчета.Начисления.ФактическиеДействия'
    );
    assert.ok(actualActions);
    assert.strictEqual(actualActions.virtualTable?.name, 'ФактическийПериодДействия');
    assert.strictEqual(
      actualActions.table.name,
      'РегистрРасчета.Начисления.ФактическийПериодДействия'
    );
    assert.deepStrictEqual(
      service.getTableSchema(
        CF_ROOT,
        'РегистрРасчета.Начисления.ФактическийПериодДействия'
      )?.fields,
      actualActions.fields
    );
    assert.deepStrictEqual(
      service.getTableFields(CF_ROOT, 'РегистрРасчета.Начисления.ActualActionPeriod'),
      actualActions.fields
    );
    assert.deepStrictEqual(
      service.getVirtualTableParameters(
        CF_ROOT,
        'РегистрРасчета.Начисления',
        'ФактическиеДействия'
      ),
      actualActions.table.parameters
    );
    assert.ok(byName.has('РегистрРасчета.Начисления.ФактическийПериодДействия'));
    assert.ok(!byName.has('РегистрРасчета.Начисления.ФактическиеДействия'));
    assert.deepStrictEqual(
      service
        .getVirtualTableParameters(CF_ROOT, 'РегистрРасчета.Начисления', 'БазовыеДанные')
        .map((parameter) => [parameter.name, parameter.optional, parameter.repeatable]),
      [
        ['НачалоПериода', true, false],
        ['КонецПериода', true, false],
        ['ВидРасчета', true, true],
        ['Условие', true, false],
      ]
    );

    assert.strictEqual(service.getTableSchema(CF_ROOT, 'РегистрНакопления.ТоварыНаСкладах.НетВТ'), undefined);
    assert.strictEqual(service.getTableSchema(CF_ROOT, 'Справочник.Контрагенты.КонтактныеЛица.Лишнее'), undefined);
    assert.strictEqual(service.getTableSchema(CF_ROOT, 'Отчет.НеТаблица'), undefined);
    assert.strictEqual(service.getTableFieldGroups(CF_ROOT, 'Перечисление.PushУведомления')?.attributes.length, 0);
  });

  test('английские префиксы и имена виртуальных таблиц находят каноническую схему, поля и параметры', () => {
    const cases: readonly [string, string][] = [
      ['InformationRegister.КурсыВалют.SliceLast', 'РегистрСведений.КурсыВалют.СрезПоследних'],
      ['InformationRegister.КурсыВалют.SliceFirst', 'РегистрСведений.КурсыВалют.СрезПервых'],
      ['AccumulationRegister.ТоварыНаСкладах.Balance', 'РегистрНакопления.ТоварыНаСкладах.Остатки'],
      ['AccumulationRegister.ТоварыНаСкладах.Turnovers', 'РегистрНакопления.ТоварыНаСкладах.Обороты'],
      ['AccumulationRegister.ТоварыНаСкладах.BalanceAndTurnovers', 'РегистрНакопления.ТоварыНаСкладах.ОстаткиИОбороты'],
      ['AccountingRegister.Хозрасчетный.Balance', 'РегистрБухгалтерии.Хозрасчетный.Остатки'],
      ['AccountingRegister.Хозрасчетный.Turnovers', 'РегистрБухгалтерии.Хозрасчетный.Обороты'],
      ['AccountingRegister.Хозрасчетный.RecordsWithSubconto', 'РегистрБухгалтерии.Хозрасчетный.ДвиженияССубконто'],
      ['AccountingRegister.Хозрасчетный.TurnoversDrCr', 'РегистрБухгалтерии.Хозрасчетный.ОборотыДтКт'],
      ['CalculationRegister.Начисления.ActionPeriod', 'РегистрРасчета.Начисления.ДействияПериода'],
      ['CalculationRegister.Начисления.BaseData', 'РегистрРасчета.Начисления.БазовыеДанные'],
      [
        'CalculationRegister.Начисления.ActualActionPeriod',
        'РегистрРасчета.Начисления.ФактическийПериодДействия',
      ],
      [
        'CalculationRegister.Начисления.ФактическиеДействия',
        'РегистрРасчета.Начисления.ФактическийПериодДействия',
      ],
    ];
    for (const [englishTable, canonicalTable] of cases) {
      const schema = service.getTableSchema(CF_ROOT, englishTable);
      assert.ok(schema, englishTable);
      assert.strictEqual(schema.table.name, canonicalTable, englishTable);
      assert.deepStrictEqual(schema.fields, service.getTableFields(CF_ROOT, canonicalTable), englishTable);
      const objectTable = englishTable.split('.').slice(0, 2).join('.');
      const virtualAlias = englishTable.split('.')[2];
      const canonicalObject = canonicalTable.split('.').slice(0, 2).join('.');
      const canonicalVirtual = canonicalTable.split('.')[2];
      assert.deepStrictEqual(
        service.getVirtualTableParameters(CF_ROOT, objectTable, virtualAlias),
        service.getVirtualTableParameters(CF_ROOT, canonicalObject, canonicalVirtual),
        englishTable
      );
    }
    const listed = service.listTables(CF_ROOT).map((table) => table.name);
    assert.ok(listed.includes('РегистрНакопления.ТоварыНаСкладах.Остатки'));
    assert.ok(!listed.some((name) => name.startsWith('AccumulationRegister.')));
  });

  test('временная конфигурация со всеми видами каталога', () => {
    const root = createAllKindsConfig();
    try {
      const tables = service.listTables(root);
      const names = new Set(tables.map((table) => table.name));
      for (const kind of QUERY_KINDS) {
        const def = getQueryTableKindDef(kind);
        assert.ok(def, kind);
        const prefix = ONE_C_TYPE_NAMES[kind];
        assert.ok(prefix, kind);
        const objectTable = `${prefix}.Объект_${kind}`;
        assert.ok(names.has(objectTable), objectTable);
        assert.strictEqual(service.getTableSchema(root, objectTable)?.table.kind, kind);
        if (def.supportsTabularSections) {
          assert.ok(names.has(`${objectTable}.ТЧ`), `${objectTable}.ТЧ`);
        }
        for (const virtualTable of def.virtualTables) {
          const virtualName = `${objectTable}.${virtualTable.name}`;
          assert.ok(names.has(virtualName), virtualName);
          const table = tables.find((item) => item.name === virtualName);
          assert.ok(table);
          assert.strictEqual(table.virtualTable, virtualTable.name);
          assert.deepStrictEqual(table.parameters, virtualTable.parameters);
          const schema = service.getTableSchema(root, virtualName);
          assert.ok(schema, virtualName);
          assert.strictEqual(schema.virtualTable?.name, virtualTable.name);
          assert.deepStrictEqual(schema.fields, service.getTableFields(root, virtualName));
          assert.deepStrictEqual(
            service.getVirtualTableParameters(root, objectTable, virtualTable.name),
            virtualTable.parameters
          );
        }
      }

      const enumFields = service.getTableFields(root, 'Перечисление.Объект_Enum');
      assert.ok(enumFields.some((field) => field.name === 'Ссылка'));
      assert.ok(enumFields.some((field) => field.name === 'Порядок' && field.type === 'Число'));
      const constantFields = service.getTableFields(root, 'Константа.Объект_Constant');
      assert.deepStrictEqual(constantFields, [{ name: 'Значение' }]);
      const taskFields = service.getTableFields(root, 'Задача.Объект_Task');
      assert.strictEqual(taskFields.find((field) => field.name === 'Адресация')?.type, 'Строка');
      const taskGroups = service.getTableFieldGroups(root, 'Задача.Объект_Task');
      assert.ok(taskGroups?.attributes.some((field) => field.name === 'Адресация'));

      const catalogFields = service.getTableFields(root, 'Справочник.Объект_Catalog');
      assert.strictEqual(catalogFields.find((field) => field.name === 'Строковый')?.type, 'Строка');
      assert.strictEqual(catalogFields.find((field) => field.name === 'Ссылочный')?.type, 'Справочник.Товары');
      assert.strictEqual(catalogFields.find((field) => field.name === 'Смешанный')?.type, 'Составной');
      const tabularSchema = service.getTableSchema(root, 'Справочник.Объект_Catalog.ТЧ');
      assert.ok(tabularSchema);
      assert.strictEqual(tabularSchema.table.tabularSection, 'ТЧ');
      assert.deepStrictEqual(tabularSchema.fields, [
        { name: 'Ссылка', synonym: 'Ссылка', type: 'Ссылка' },
        { name: 'НомерСтроки', synonym: 'НомерСтроки', type: 'Число' },
        { name: 'Колонка', type: 'Число' },
      ]);
      assert.strictEqual(
        service.getTableSchema(root, 'Документ.Объект_Document.ТЧ')?.table.kind,
        'Document'
      );

      const catalogXml = path.join(root, 'Catalogs', 'Объект_Catalog.xml');
      const catalogInfo = parseObjectXml(catalogXml);
      assert.ok(catalogInfo);
      const referenced = catalogInfo.children.find((child) => child.name === 'Ссылочный');
      assert.deepStrictEqual(referenced?.types, ['cfg:CatalogRef.Товары']);
      const mixed = catalogInfo.children.find((child) => child.name === 'Смешанный');
      assert.deepStrictEqual(mixed?.types, ['xs:string', 'xs:decimal']);
      const tabularSection = catalogInfo.children.find((child) => child.name === 'ТЧ');
      assert.deepStrictEqual(tabularSection?.columns?.[0].types, ['xs:decimal']);
      assert.strictEqual(catalogInfo.properties, undefined);

      const periodicInfoXml = path.join(root, 'InformationRegisters', 'Объект_InformationRegister.xml');
      const periodicInfo = parseObjectXml(periodicInfoXml);
      assert.strictEqual(periodicInfo?.properties?.periodicity, 'Day');
      const periodicSlice = new Map(
        service
          .getTableFields(root, 'РегистрСведений.Объект_InformationRegister.СрезПоследних')
          .map((field) => [field.name, field])
      );
      assert.strictEqual(periodicSlice.get('Период')?.type, 'Дата');
      assert.strictEqual(periodicSlice.get('Номенклатура')?.type, 'Справочник.Номенклатура');
      assert.strictEqual(periodicSlice.get('Количество')?.type, 'Число');
      assert.strictEqual(periodicSlice.get('Комментарий')?.type, 'Строка');

      const nonPeriodicInfoXml = path.join(root, 'InformationRegisters', 'Непериодический.xml');
      assert.strictEqual(parseObjectXml(nonPeriodicInfoXml)?.properties, undefined);
      const allNames = new Set(tables.map((table) => table.name));
      assert.ok(!allNames.has('РегистрСведений.Непериодический.СрезПоследних'));
      assert.ok(!allNames.has('РегистрСведений.Непериодический.СрезПервых'));
      assert.deepStrictEqual(
        service.getTableFields(root, 'РегистрСведений.Непериодический.СрезПоследних'),
        []
      );
      assert.deepStrictEqual(
        service.getTableFields(root, 'РегистрСведений.Непериодический.СрезПервых'),
        []
      );
      assert.strictEqual(
        service.getTableSchema(root, 'РегистрСведений.Непериодический.СрезПоследних'),
        undefined
      );
      assert.strictEqual(
        service.getTableSchema(root, 'РегистрСведений.Непериодический.СрезПервых'),
        undefined
      );
      assert.deepStrictEqual(
        service.getVirtualTableParameters(
          root,
          'РегистрСведений.Непериодический',
          'СрезПоследних'
        ),
        []
      );
      assert.strictEqual(
        service.getTableFieldGroups(
          root,
          'РегистрСведений.Непериодический.СрезПоследних'
        ),
        undefined
      );
      assert.strictEqual(
        service.getTableFieldGroups(
          root,
          'РегистрСведений.Непериодический.СрезПервых'
        ),
        undefined
      );

      const calculationXml = path.join(root, 'CalculationRegisters', 'Объект_CalculationRegister.xml');
      assert.strictEqual(parseObjectXml(calculationXml)?.properties?.periodicity, 'Month');
      assert.strictEqual(parseObjectXml(calculationXml)?.properties?.actionPeriod, true);
      assert.deepStrictEqual(
        parseObjectXml(path.join(root, 'Catalogs', 'Объект_Catalog.xml'))?.properties,
        undefined
      );

      const infoGroups = service.getTableFieldGroups(root, 'РегистрСведений.Объект_InformationRegister');
      assert.ok(infoGroups);
      assert.deepStrictEqual(infoGroups.dimensions.map((field) => field.name), ['Номенклатура']);
      assert.deepStrictEqual(infoGroups.resources.map((field) => field.name), ['Количество']);
      assert.deepStrictEqual(infoGroups.attributes.map((field) => field.name), ['Комментарий']);
      assert.ok(infoGroups.standard.some((field) => field.name === 'Период'));
      assert.deepStrictEqual(
        service.getTableFieldGroups(root, 'РегистрСведений.Объект_InformationRegister.СрезПоследних'),
        infoGroups
      );
      assert.deepStrictEqual(
        service.getTableFieldGroups(root, 'Справочник.Объект_Catalog.ТЧ'),
        service.getTableFieldGroups(root, 'Справочник.Объект_Catalog')
      );
      assert.strictEqual(service.getTableFieldGroups(root, 'Справочник.Объект_Catalog.Нет'), undefined);
      assert.strictEqual(service.getTableFieldGroups(root, 'Справочник'), undefined);
      assert.deepStrictEqual(service.getVirtualTableParameters(root, 'Справочник', 'Остатки'), []);
      assert.deepStrictEqual(
        service.getVirtualTableParameters(root, 'Справочник.Объект_Catalog.ТЧ', 'ТЧ'),
        []
      );
      assert.deepStrictEqual(
        service.getVirtualTableParameters(root, 'РегистрНакопления.Нет', 'Остатки'),
        []
      );
      assert.deepStrictEqual(service.getTableFields(root, 'Справочник..Т'), []);
      assert.strictEqual(service.getTableSchema(root, 'Справочник..Т'), undefined);

      assert.strictEqual(service.getTableSchema(root, 'РегистрНакопления.Объект_AccumulationRegister.НетВТ'), undefined);
      assert.deepStrictEqual(
        service.getTableFields(root, 'РегистрНакопления.Объект_AccumulationRegister.НетВТ'),
        []
      );
      assert.deepStrictEqual(
        service.getVirtualTableParameters(root, 'РегистрНакопления.Объект_AccumulationRegister', 'НетВТ'),
        []
      );
      assert.strictEqual(service.getTableSchema(root, 'Справочник.Объект_Catalog.ТЧ.Лишнее'), undefined);
      assert.strictEqual(service.getTableSchema(root, 'Справочник.Нет'), undefined);
      assert.strictEqual(service.getTableFieldGroups(root, 'Справочник.Нет'), undefined);
      assert.strictEqual(service.getTableFieldGroups(root, 'РегистрНакопления.Объект_AccumulationRegister.x'), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('ObjectXmlReader: отсутствие Properties, пустая периодичность и локальные имена Type', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-xml-'));
    try {
      const xmlPath = path.join(root, 'Catalog.xml');
      fs.writeFileSync(
        xmlPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties>
      <Name>Типы</Name>
      <InformationRegisterPeriodicity></InformationRegisterPeriodicity>
      <RegisterType></RegisterType>
      <ActionPeriod></ActionPeriod>
    </Properties>
    <ChildObjects>
      <Attribute><Name>БезСвойств</Name></Attribute>
      <Attribute><Properties><Name>БезТипа</Name></Properties></Attribute>
      <Attribute><Properties><Name>Типы</Name><Type>
        <Type>xs:string</Type>
        <v8:Other>игнор</v8:Other>
        <v8:Type></v8:Type>
        <v8:Type>xs:decimal</v8:Type>
      </Type></Properties></Attribute>
      <Attribute><Properties><Name>ПустойТип</Name><Type>
        <v8:Other>игнор</v8:Other>
        <v8:Type></v8:Type>
      </Type></Properties></Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`,
        'utf-8'
      );
      const info = parseObjectXml(xmlPath);
      assert.ok(info);
      assert.strictEqual(info.properties, undefined);
      const withoutProperties = info.children.find((child) => child.name === 'БезСвойств');
      assert.strictEqual(withoutProperties?.types, undefined);
      const withoutType = info.children.find((child) => child.name === 'БезТипа');
      assert.strictEqual(withoutType?.types, undefined);
      const emptyTypes = info.children.find((child) => child.name === 'ПустойТип');
      assert.strictEqual(emptyTypes?.types, undefined);
      const withTypes = info.children.find((child) => child.name === 'Типы' && child.types !== undefined);
      assert.deepStrictEqual(withTypes?.types, ['xs:string', 'xs:decimal']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('повторный getTableFields использует кэш и замечает правку той же длины с тем же mtime', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-hit-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      const configPath = path.join(root, 'Configuration.xml');
      const objectPath = path.join(root, 'Catalogs', 'Объект.xml');
      fs.writeFileSync(
        configPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Объект</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const catalogXml = (attribute: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Объект</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty(attribute, ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const fixedTime = new Date('2030-01-01T00:00:00.000Z');
      const writeWithTime = (content: string, time: Date): void => {
        fs.writeFileSync(objectPath, content, 'utf-8');
        fs.utimesSync(objectPath, time, time);
      };
      writeWithTime(catalogXml('Первое'), fixedTime);
      const first = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(first.some((field) => field.name === 'Первое'));
      const repeated = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(repeated.some((field) => field.name === 'Первое'));

      // Меняем содержимое на ту же длину и тот же mtime: ctime меняется,
      // поэтому оба уровня кэша обязаны перечитать XML. Ждём фактической
      // смены ctime ограниченным циклом повторной записи, а не таймером.
      const before = fs.statSync(objectPath);
      const sameBytes = catalogXml('Старое');
      assert.strictEqual(Buffer.byteLength(sameBytes, 'utf8'), before.size);
      let after = before;
      for (let attempt = 0; attempt < 200 && after.ctimeMs === before.ctimeMs; attempt++) {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        writeWithTime(sameBytes, fixedTime);
        after = fs.statSync(objectPath);
      }
      assert.strictEqual(after.size, before.size);
      assert.strictEqual(after.mtimeMs, before.mtimeMs);
      assert.notStrictEqual(after.ctimeMs, before.ctimeMs, 'ctime должен измениться');
      const refreshed = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(refreshed.some((field) => field.name === 'Старое'));
      assert.ok(!refreshed.some((field) => field.name === 'Первое'));

      writeWithTime(catalogXml('Старое'), new Date('2030-01-01T00:00:01.000Z'));
      const moved = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(moved.some((field) => field.name === 'Старое'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш сервиса и parseObjectXml замечают изменение размера XML при том же mtime', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-size-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      const configPath = path.join(root, 'Configuration.xml');
      const objectPath = path.join(root, 'Catalogs', 'Объект.xml');
      fs.writeFileSync(
        configPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Объект</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const catalogXml = (attribute: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Объект</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty(attribute, ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const fixedTime = new Date('2030-01-01T00:00:00.000Z');
      const writeWithTime = (content: string): void => {
        fs.writeFileSync(objectPath, content, 'utf-8');
        fs.utimesSync(objectPath, fixedTime, fixedTime);
      };
      writeWithTime(catalogXml('П'));
      const first = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(first.some((field) => field.name === 'П'));

      // Размер вырос, mtime тот же: оба уровня кэша обязаны увидеть изменение.
      writeWithTime(catalogXml('ОченьДлинноеИмя'));
      const updated = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(updated.some((field) => field.name === 'ОченьДлинноеИмя'));
      assert.ok(!updated.some((field) => field.name === 'П'));
      const schema = service.getTableSchema(root, 'Справочник.Объект');
      assert.ok(schema?.fields.some((field) => field.name === 'ОченьДлинноеИмя'));
      const info = parseObjectXml(objectPath);
      assert.ok(
        info?.children.some(
          (child) => child.tag === 'Attribute' && child.name === 'ОченьДлинноеИмя'
        )
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('симлинк наружу из каталога не читается сервисом и не даёт отпечаток файла', function () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-outside-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <Catalog>ТолькоСсылка</Catalog>
      <Catalog>Второй</Catalog>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const catalogXml = (name: string, attribute: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>${name}</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty(attribute, ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const outsideOnly = path.join(outside, 'ТолькоСсылка');
      fs.mkdirSync(outsideOnly);
      fs.writeFileSync(
        path.join(outsideOnly, 'ТолькоСсылка.xml'),
        catalogXml('ТолькоСсылка', 'СекретИзВнешнегоФайла'),
        'utf-8'
      );
      const outsideSecond = path.join(outside, 'Второй');
      fs.mkdirSync(outsideSecond);
      fs.writeFileSync(
        path.join(outsideSecond, 'Второй.xml'),
        catalogXml('Второй', 'СекретИзВнешнегоФайла'),
        'utf-8'
      );
      try {
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        fs.symlinkSync(outsideOnly, path.join(root, 'Catalogs', 'ТолькоСсылка'), linkType);
        fs.symlinkSync(outsideSecond, path.join(root, 'Catalogs', 'Второй'), linkType);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EINVAL') {
          this.skip();
          return;
        }
        throw error;
      }
      fs.writeFileSync(
        path.join(root, 'Catalogs', 'Второй.xml'),
        catalogXml('Второй', 'ВнутриКорня'),
        'utf-8'
      );

      const result = service.readTables(root);
      const names = result.tables.map((table) => table.name);
      assert.ok(!names.includes('Справочник.ТолькоСсылка'));
      assert.ok(names.includes('Справочник.Второй'));
      assert.strictEqual(result.incomplete, true);
      assert.deepStrictEqual(service.getTableFields(root, 'Справочник.ТолькоСсылка'), []);

      const secondFields = service.getTableFields(root, 'Справочник.Второй');
      assert.ok(secondFields.some((field) => field.name === 'ВнутриКорня'));
      assert.ok(!secondFields.some((field) => field.name === 'СекретИзВнешнегоФайла'));
      assert.deepStrictEqual(
        service.listTables(root).map((table) => table.name),
        names,
        'повторный вызов проверяет отпечатки без stat внешнего симлинка'
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('Configuration.xml-симлинк наружу не читается сервисом', function () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-config-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-config-outside-'));
    try {
      const outsideConfig = path.join(outside, 'Configuration.xml');
      fs.writeFileSync(
        outsideConfig,
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Внешняя</Name></Properties>
    <ChildObjects><Catalog>Секрет</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      try {
        fs.symlinkSync(outsideConfig, path.join(root, 'Configuration.xml'), 'file');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EINVAL') {
          this.skip();
          return;
        }
        throw error;
      }
      const result = service.readTables(root);
      assert.ok(result.error !== undefined);
      assert.deepStrictEqual(result.tables, []);
      assert.deepStrictEqual(service.getTableFields(root, 'Справочник.Секрет'), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('RegisterType=Turnovers: остатки и ОстаткиИОбороты недоступны, балансовый и без вида — все три', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-register-type-'));
    try {
      fs.mkdirSync(path.join(root, 'AccumulationRegisters'), { recursive: true });
      const accumulationXml = (name: string, registerType?: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <AccumulationRegister>
    <Properties>
      <Name>${name}</Name>
      ${registerType === undefined ? '' : `<RegisterType>${registerType}</RegisterType>`}
    </Properties>
    <ChildObjects>
      <Dimension>${typedProperty('Номенклатура', ['cfg:CatalogRef.Номенклатура'])}</Dimension>
      <Resource>${typedProperty('Количество', ['xs:decimal'])}</Resource>
    </ChildObjects>
  </AccumulationRegister>
</MetaDataObject>`;
      const objects: readonly [string, string | undefined][] = [
        ['Оборотный', 'Turnovers'],
        ['Балансовый', 'Balance'],
        ['БезВида', undefined],
      ];
      for (const [name, registerType] of objects) {
        fs.writeFileSync(
          path.join(root, 'AccumulationRegisters', `${name}.xml`),
          accumulationXml(name, registerType),
          'utf-8'
        );
      }
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${objects
      .map(([name]) => `<AccumulationRegister>${name}</AccumulationRegister>`)
      .join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );

      assert.strictEqual(
        parseObjectXml(path.join(root, 'AccumulationRegisters', 'Оборотный.xml'))?.properties
          ?.registerType,
        'Turnovers'
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'AccumulationRegisters', 'Балансовый.xml'))?.properties
          ?.registerType,
        'Balance'
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'AccumulationRegisters', 'БезВида.xml'))?.properties,
        undefined
      );

      const names = new Set(service.listTables(root).map((table) => table.name));
      assert.ok(names.has('РегистрНакопления.Оборотный.Обороты'));
      assert.ok(!names.has('РегистрНакопления.Оборотный.Остатки'));
      assert.ok(!names.has('РегистрНакопления.Оборотный.ОстаткиИОбороты'));
      for (const kind of ['Балансовый', 'БезВида']) {
        for (const virtualTable of ['Остатки', 'Обороты', 'ОстаткиИОбороты']) {
          assert.ok(names.has(`РегистрНакопления.${kind}.${virtualTable}`), `${kind}.${virtualTable}`);
        }
      }

      const turnoverFields = service.getTableFields(
        root,
        'РегистрНакопления.Оборотный.Обороты'
      );
      assert.ok(turnoverFields.some((field) => field.name === 'КоличествоОборот' && field.type === 'Число'));
      assert.deepStrictEqual(
        service
          .getVirtualTableParameters(root, 'РегистрНакопления.Оборотный', 'Обороты')
          .map((parameter) => parameter.name),
        ['НачалоПериода', 'КонецПериода', 'Периодичность', 'Условие']
      );
      assert.ok(service.getTableFieldGroups(root, 'РегистрНакопления.Оборотный.Обороты'));

      for (const unavailable of [
        'Остатки',
        'ОстаткиИОбороты',
        'Balance',
        'BalanceAndTurnovers',
      ]) {
        const tableName = `РегистрНакопления.Оборотный.${unavailable}`;
        assert.strictEqual(service.getTableSchema(root, tableName), undefined, tableName);
        assert.deepStrictEqual(service.getTableFields(root, tableName), [], tableName);
        assert.strictEqual(service.getTableFieldGroups(root, tableName), undefined, tableName);
        assert.deepStrictEqual(
          service.getVirtualTableParameters(root, 'РегистрНакопления.Оборотный', unavailable),
          [],
          tableName
        );
      }
      for (const kind of ['Балансовый', 'БезВида']) {
        for (const virtualTable of ['Остатки', 'ОстаткиИОбороты']) {
          const tableName = `РегистрНакопления.${kind}.${virtualTable}`;
          assert.ok(service.getTableSchema(root, tableName), tableName);
          assert.ok(service.getVirtualTableParameters(root, `РегистрНакопления.${kind}`, virtualTable).length > 0);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш таблиц и полей инвалидируется при изменении XML', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-cache-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      // Явные возрастающие метки времени делают инвалидацию кэша
      // независимой от скорости выполнения записи файлов.
      let stamp = Date.now() + 5000;
      const writeWithTime = (filePath: string, content: string): void => {
        fs.writeFileSync(filePath, content, 'utf-8');
        const time = new Date((stamp += 1000));
        fs.utimesSync(filePath, time, time);
      };
      const writeConfig = (names: readonly string[]): void => {
        writeWithTime(
          path.join(root, 'Configuration.xml'),
          `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${names.map((name) => `<Catalog>${name}</Catalog>`).join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`
        );
      };
      const writeCatalog = (name: string, attribute: string): void => {
        writeWithTime(
          path.join(root, 'Catalogs', `${name}.xml`),
          `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>${name}</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty(attribute, ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`
        );
      };

      writeConfig(['Объект']);
      writeCatalog('Объект', 'Первое');
      const first = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(first.some((field) => field.name === 'Первое' && field.type === 'Строка'));
      const second = service.getTableFields(root, 'Справочник.Объект');
      assert.deepStrictEqual(second, first);
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), ['Справочник.Объект']);

      writeCatalog('Объект', 'ВтороеИзмененноеИмя');
      const updated = service.getTableFields(root, 'Справочник.Объект');
      assert.ok(updated.some((field) => field.name === 'ВтороеИзмененноеИмя'));
      assert.ok(!updated.some((field) => field.name === 'Первое'));

      writeCatalog('Новый', 'Поле');
      writeConfig(['Объект', 'Новый']);
      const updatedTables = service.listTables(root).map((table) => table.name);
      assert.ok(updatedTables.includes('Справочник.Объект'));
      assert.ok(updatedTables.includes('Справочник.Новый'));

      writeWithTime(path.join(root, 'Catalogs', 'Объект.xml'), '<');
      assert.deepStrictEqual(service.getTableFields(root, 'Справочник.Объект'), []);
      assert.strictEqual(service.getTableSchema(root, 'Справочник.Объект'), undefined);
      assert.deepStrictEqual(service.getTableFieldGroups(root, 'Справочник.Объект'), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш таблиц замечает восстановление отсутствующего XML объекта', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-restore-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Объект</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const objectXml = `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Объект</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty('Поле', ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      // Объект заявлен в Configuration.xml, но XML объекта ещё отсутствует.
      assert.deepStrictEqual(service.listTables(root), []);
      assert.deepStrictEqual(service.listTables(root), []);

      const flatPath = path.join(root, 'Catalogs', 'Объект.xml');
      fs.writeFileSync(flatPath, objectXml, 'utf-8');
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
      ]);

      fs.rmSync(flatPath);
      assert.deepStrictEqual(service.listTables(root), []);

      const deepPath = path.join(root, 'Catalogs', 'Объект', 'Объект.xml');
      fs.mkdirSync(path.dirname(deepPath), { recursive: true });
      fs.writeFileSync(deepPath, objectXml, 'utf-8');
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
      ]);
      assert.ok(service.getTableFields(root, 'Справочник.Объект').some((field) => field.name === 'Поле'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш списка таблиц замечает появление приоритетного глубокого XML при существующем плоском', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-priority-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Объект</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const objectXml = (section: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Объект</Name></Properties>
    <ChildObjects>
      <TabularSection>
        <Properties><Name>${section}</Name></Properties>
        <ChildObjects><Attribute>${typedProperty('Кол', ['xs:decimal'])}</Attribute></ChildObjects>
      </TabularSection>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const flatPath = path.join(root, 'Catalogs', 'Объект.xml');
      fs.writeFileSync(flatPath, objectXml('ПлоскаяТЧ'), 'utf-8');
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
        'Справочник.Объект.ПлоскаяТЧ',
      ]);

      const deepPath = path.join(root, 'Catalogs', 'Объект', 'Объект.xml');
      fs.mkdirSync(path.dirname(deepPath), { recursive: true });
      fs.writeFileSync(deepPath, objectXml('ГлубокаяТЧ'), 'utf-8');
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
        'Справочник.Объект.ГлубокаяТЧ',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('кэш списка таблиц инвалидируется при изменении XML объекта', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-objects-'));
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Объект</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const catalogPath = path.join(root, 'Catalogs', 'Объект.xml');
      const writeCatalogWithSection = (withSection: boolean, time: number): void => {
        const section = withSection
          ? `<TabularSection><Properties><Name>НоваяТЧ</Name></Properties><ChildObjects>
              <Attribute>${typedProperty('Кол', ['xs:decimal'])}</Attribute>
            </ChildObjects></TabularSection>`
          : '';
        fs.writeFileSync(
          catalogPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Объект</Name></Properties>
    <ChildObjects>${section}</ChildObjects>
  </Catalog>
</MetaDataObject>`,
          'utf-8'
        );
        const stamp = new Date(time);
        fs.utimesSync(catalogPath, stamp, stamp);
      };

      const baseTime = Date.now() + 1000;
      writeCatalogWithSection(false, baseTime);
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
      ]);
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
      ]);

      writeCatalogWithSection(true, baseTime + 1000);
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
        'Справочник.Объект.НоваяТЧ',
      ]);

      fs.writeFileSync(catalogPath, '<', 'utf-8');
      const brokenTime = new Date(baseTime + 2000);
      fs.utimesSync(catalogPath, brokenTime, brokenTime);
      assert.deepStrictEqual(service.listTables(root), []);

      writeCatalogWithSection(true, baseTime + 3000);
      assert.deepStrictEqual(service.listTables(root).map((table) => table.name), [
        'Справочник.Объект',
        'Справочник.Объект.НоваяТЧ',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('ActionPeriod: ДанныеГрафика доступна только у регистра расчёта с периодом действия', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-action-period-'));
    try {
      fs.mkdirSync(path.join(root, 'CalculationRegisters'), { recursive: true });
      const objects: readonly [string, string][] = [
        ['СПериодом', '<ActionPeriod>true</ActionPeriod>'],
        ['БезПериода', '<ActionPeriod>false</ActionPeriod>'],
        ['БезТега', ''],
        ['ПустойТег', '<ActionPeriod></ActionPeriod>'],
      ];
      const calcXml = (name: string, actionTag: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <CalculationRegister>
    <Properties>
      <Name>${name}</Name>
      <Periodicity>Month</Periodicity>
      ${actionTag}
    </Properties>
    <ChildObjects>
      <Dimension>${typedProperty('Организация', ['cfg:CatalogRef.Организации'])}</Dimension>
      <Resource>${typedProperty('Сумма', ['xs:decimal'])}</Resource>
    </ChildObjects>
  </CalculationRegister>
</MetaDataObject>`;
      for (const [name, actionTag] of objects) {
        fs.writeFileSync(
          path.join(root, 'CalculationRegisters', `${name}.xml`),
          calcXml(name, actionTag),
          'utf-8'
        );
      }
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${objects
      .map(([name]) => `<CalculationRegister>${name}</CalculationRegister>`)
      .join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );

      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'СПериодом.xml'))?.properties
          ?.actionPeriod,
        true
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'БезПериода.xml'))?.properties
          ?.actionPeriod,
        false
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'БезТега.xml'))?.properties
          ?.actionPeriod,
        undefined
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'ПустойТег.xml'))?.properties
          ?.actionPeriod,
        undefined
      );

      const names = new Set(service.listTables(root).map((table) => table.name));
      assert.ok(names.has('РегистрРасчета.СПериодом.ДанныеГрафика'));
      assert.ok(service.getTableSchema(root, 'РегистрРасчета.СПериодом.ДанныеГрафика'));
      assert.ok(
        service.getTableSchema(root, 'CalculationRegister.СПериодом.ScheduleData')
      );
      assert.ok(
        service.getVirtualTableParameters(
          root,
          'РегистрРасчета.СПериодом',
          'ДанныеГрафика'
        ).length > 0
      );
      for (const [name] of objects.filter(([objectName]) => objectName !== 'СПериодом')) {
        assert.ok(!names.has(`РегистрРасчета.${name}.ДанныеГрафика`), name);
        assert.strictEqual(
          service.getTableSchema(root, `РегистрРасчета.${name}.ДанныеГрафика`),
          undefined,
          name
        );
        assert.strictEqual(
          service.getTableSchema(root, `CalculationRegister.${name}.ScheduleData`),
          undefined,
          name
        );
        assert.deepStrictEqual(
          service.getTableFields(root, `РегистрРасчета.${name}.ДанныеГрафика`),
          [],
          name
        );
        assert.deepStrictEqual(
          service.getVirtualTableParameters(root, `РегистрРасчета.${name}`, 'ДанныеГрафика'),
          [],
          name
        );
        assert.strictEqual(
          service.getTableFieldGroups(root, `РегистрРасчета.${name}.ДанныеГрафика`),
          undefined,
          name
        );
        for (const virtualTable of [
          'ДействияПериода',
          'БазовыеДанные',
          'ФактическийПериодДействия',
        ]) {
          const tableName = `РегистрРасчета.${name}.${virtualTable}`;
          assert.ok(names.has(tableName), tableName);
          assert.ok(service.getTableSchema(root, tableName), tableName);
          assert.ok(
            service.getVirtualTableParameters(root, `РегистрРасчета.${name}`, virtualTable).length > 0,
            tableName
          );
        }
      }

      assert.ok(
        !service
          .listTables(CF_ROOT)
          .some((table) => table.name === 'РегистрРасчета.Начисления.ДанныеГрафика')
      );
      assert.strictEqual(
        service.getTableSchema(CF_ROOT, 'РегистрРасчета.Начисления.ДанныеГрафика'),
        undefined
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('ДанныеГрафика: поля ресурсов связанного графика, отсутствие графика и инвалидация кэша', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-graph-'));
    try {
      fs.mkdirSync(path.join(root, 'CalculationRegisters'), { recursive: true });
      fs.mkdirSync(path.join(root, 'InformationRegisters'), { recursive: true });
      const calcXml = (name: string, schedule: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <CalculationRegister>
    <Properties>
      <Name>${name}</Name>
      <Periodicity>Month</Periodicity>
      <ActionPeriod>true</ActionPeriod>
      ${schedule}
    </Properties>
    <ChildObjects>
      <Dimension>${typedProperty('Организация', ['cfg:CatalogRef.Организации'])}</Dimension>
      <Resource>${typedProperty('Сумма', ['xs:decimal'])}</Resource>
    </ChildObjects>
  </CalculationRegister>
</MetaDataObject>`;
      const graphXml = (resources: readonly string[]): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <InformationRegister>
    <Properties>
      <Name>График</Name>
      <InformationRegisterPeriodicity>Day</InformationRegisterPeriodicity>
    </Properties>
    <ChildObjects>
      ${resources.join('')}
    </ChildObjects>
  </InformationRegister>
</MetaDataObject>`;
      const graphPath = path.join(root, 'InformationRegisters', 'График.xml');
      fs.writeFileSync(
        graphPath,
        graphXml([
          `<Resource>${typedProperty('Значение', ['xs:decimal'], '<Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Значение графика</v8:content></v8:item></Synonym>')}</Resource>`,
          `<Resource>${typedProperty('Отметка', ['xs:string'])}</Resource>`,
        ]),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'СГрафиком.xml'),
        calcXml('СГрафиком', '<Schedule>InformationRegister.График</Schedule>'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'БезГрафика.xml'),
        calcXml('БезГрафика', '<Schedule/>'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <CalculationRegister>СГрафиком</CalculationRegister>
      <CalculationRegister>БезГрафика</CalculationRegister>
      <InformationRegister>График</InformationRegister>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );

      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'СГрафиком.xml'))?.properties
          ?.schedule,
        'InformationRegister.График'
      );
      assert.strictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'БезГрафика.xml'))?.properties
          ?.schedule,
        undefined
      );

      const names = new Set(service.listTables(root).map((table) => table.name));
      assert.ok(names.has('РегистрРасчета.СГрафиком.ДанныеГрафика'));
      assert.ok(names.has('РегистрРасчета.БезГрафика.ДанныеГрафика'));

      const tableName = 'РегистрРасчета.СГрафиком.ДанныеГрафика';
      const schema = service.getTableSchema(root, tableName);
      assert.ok(schema, tableName);
      const byName = new Map(schema.fields.map((field) => [field.name, field]));
      for (const suffix of ['БазовыйПериод', 'ПериодДействия', 'ПериодРегистрации', 'ФактическийПериодДействия']) {
        assert.deepStrictEqual(byName.get(`Значение${suffix}`), {
          name: `Значение${suffix}`,
          synonym: `Значение графика${suffix}`,
          type: 'Число',
        });
        assert.deepStrictEqual(byName.get(`Отметка${suffix}`), {
          name: `Отметка${suffix}`,
          synonym: `Отметка${suffix}`,
          type: 'Строка',
        });
      }
      assert.deepStrictEqual(service.getTableFields(root, tableName), schema.fields);
      assert.deepStrictEqual(
        service.getTableFields(root, 'CalculationRegister.СГрафиком.ScheduleData'),
        schema.fields
      );

      const parsed = parseQueryDocument(
        'ВЫБРАТЬ * ПОМЕСТИТЬ ВтГрафик ИЗ РегистрРасчета.СГрафиком.ДанныеГрафика КАК Г'
      );
      if (!parsed.ok) {
        assert.fail(parsed.reason);
      }
      const resolved = resolveQueryDocumentFields(parsed.document, {
        metadataFields: { [tableName]: schema.fields },
      });
      assert.deepStrictEqual(
        resolved.tempTables['ВтГрафик'].map((field) => field.name),
        schema.fields.map((field) => field.name)
      );

      const withoutGraph = service.getTableFields(
        root,
        'РегистрРасчета.БезГрафика.ДанныеГрафика'
      );
      const withoutNames = withoutGraph.map((field) => field.name);
      assert.ok(withoutNames.includes('Сумма'));
      assert.ok(withoutNames.includes('Период'));
      assert.ok(!withoutNames.some((name) => name.startsWith('Значение')), withoutNames.join(', '));
      assert.ok(!withoutNames.some((name) => name.startsWith('Отметка')), withoutNames.join(', '));

      fs.writeFileSync(
        graphPath,
        graphXml([`<Resource>${typedProperty('Новое', ['xs:dateTime'])}</Resource>`]),
        'utf-8'
      );
      const graphTime = new Date(Date.now() + 4000);
      fs.utimesSync(graphPath, graphTime, graphTime);
      const updated = service.getTableFields(root, tableName);
      const updatedNames = updated.map((field) => field.name);
      assert.ok(updatedNames.includes('НовоеБазовыйПериод'));
      assert.ok(!updatedNames.includes('ЗначениеБазовыйПериод'));
      assert.deepStrictEqual(
        service.getTableSchema(root, tableName)?.fields,
        updated
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('базовые регистры расчёта: таблицы База<Имя>/Base<Имя>, параметры, валидация и roundtrip', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-base-regs-'));
    try {
      fs.mkdirSync(path.join(root, 'CalculationRegisters'), { recursive: true });
      const calculationXml = (
        name: string,
        properties: string,
        actionPeriod: string
      ): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <CalculationRegister>
    <Properties>
      <Name>${name}</Name>
      <Periodicity>Month</Periodicity>
      <ActionPeriod>${actionPeriod}</ActionPeriod>
      ${properties}
    </Properties>
    <ChildObjects>
      <Dimension>${typedProperty('Организация', ['cfg:CatalogRef.Организации'])}</Dimension>
      <Resource>${typedProperty('Сумма', ['xs:decimal'])}</Resource>
    </ChildObjects>
  </CalculationRegister>
</MetaDataObject>`;
      const baseRegisters = `<BaseCalculationRegisters>
        <xr:Item xsi:type="xr:MDObjectRef">CalculationRegister.Базовый</xr:Item>
        <xr:Item xsi:type="xr:MDObjectRef">CalculationRegister.Accruals</xr:Item>
        <CalculationRegister>Прямой</CalculationRegister>
        <xr:Item/>
      </BaseCalculationRegisters>`;
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'Начисления.xml'),
        calculationXml('Начисления', baseRegisters, 'true'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'БезБазовых.xml'),
        calculationXml('БезБазовых', '', 'true'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'ПустыеБазовые.xml'),
        calculationXml('ПустыеБазовые', '<BaseCalculationRegisters/>', 'false'),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'CalculationRegisters', 'Базовый.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <CalculationRegister>
    <Properties>
      <Name>Базовый</Name>
      <Periodicity>Month</Periodicity>
      <ActionPeriod>true</ActionPeriod>
    </Properties>
    <ChildObjects>
      <Dimension>${typedProperty('Сотрудник', ['cfg:CatalogRef.Сотрудники'])}</Dimension>
      <Resource>${typedProperty('Оклад', ['xs:decimal'])}</Resource>
      <Attribute>${typedProperty('Примечание', ['xs:string'])}</Attribute>
    </ChildObjects>
  </CalculationRegister>
</MetaDataObject>`,
        'utf-8'
      );
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>
      <CalculationRegister>Начисления</CalculationRegister>
      <CalculationRegister>БезБазовых</CalculationRegister>
      <CalculationRegister>ПустыеБазовые</CalculationRegister>
      <CalculationRegister>Базовый</CalculationRegister>
    </ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );

      const info = parseObjectXml(path.join(root, 'CalculationRegisters', 'Начисления.xml'));
      assert.deepStrictEqual(info?.properties?.baseCalculationRegisters, [
        'Базовый',
        'Accruals',
        'Прямой',
      ]);
      assert.deepStrictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'БезБазовых.xml'))?.properties,
        { periodicity: 'Month', actionPeriod: true }
      );
      assert.deepStrictEqual(
        parseObjectXml(path.join(root, 'CalculationRegisters', 'ПустыеБазовые.xml'))?.properties,
        { periodicity: 'Month', actionPeriod: false }
      );

      const result = service.readTables(root);
      assert.strictEqual(result.incomplete, undefined);
      const names = new Set(result.tables.map((table) => table.name));
      const cases: readonly [string, string, string][] = [
        ['БазаБазовый', 'BaseБазовый', 'Базовый'],
        ['BaseAccruals', 'БазаAccruals', 'Accruals'],
        ['БазаПрямой', 'BaseПрямой', 'Прямой'],
      ];
      for (const [canonical, alias, baseName] of cases) {
        const canonicalTable = `РегистрРасчета.Начисления.${canonical}`;
        assert.ok(names.has(canonicalTable), canonicalTable);
        const table = result.tables.find((item) => item.name === canonicalTable);
        assert.ok(table, canonicalTable);
        assert.strictEqual(table.virtualTable, canonical);
        assert.deepStrictEqual(
          table.parameters?.map((parameter) => parameter.name),
          ['ИзмеренияОсновного', 'ИзмеренияБазового', 'Разрезы']
        );
        const schema = service.getTableSchema(root, canonicalTable);
        assert.ok(schema, canonicalTable);
        assert.strictEqual(schema.table.name, canonicalTable);
        assert.strictEqual(schema.virtualTable?.name, canonical);
        const fieldNames = schema.fields.map((field) => field.name);
        for (const expected of ['Период', 'ВидРасчета', 'Регистратор', 'ПериодДействия']) {
          assert.ok(fieldNames.includes(expected), `${canonicalTable}: ${expected}`);
        }
        assert.ok(
          schema.fields.some((field) => field.name === 'Сумма' && field.type === 'Число'),
          `${canonicalTable}: поле регистра-хозяина`
        );
        assert.ok(
          schema.fields.some(
            (field) => field.name === 'Организация' && field.type === 'Справочник.Организации'
          ),
          `${canonicalTable}: измерение регистра-хозяина`
        );
        assert.ok(!fieldNames.includes('База'), `${canonicalTable}: нет статического поля База`);
        if (baseName === 'Базовый') {
          assert.ok(
            schema.fields.some((field) => field.name === 'ОкладБаза' && field.type === 'Число'),
            `${canonicalTable}: ресурс базового регистра с суффиксом База`
          );
          assert.ok(
            schema.fields.some(
              (field) =>
                field.name === 'СотрудникРазрез' &&
                field.type === 'Справочник.Сотрудники'
            ),
            `${canonicalTable}: измерение базового регистра с суффиксом Разрез`
          );
          assert.ok(!fieldNames.includes('Оклад'), canonicalTable);
          assert.ok(!fieldNames.includes('Сотрудник'), canonicalTable);
          assert.ok(!fieldNames.includes('Примечание'), `${canonicalTable}: реквизит базового регистра не входит`);
        } else {
          // Не найденный в выгрузке базовый регистр не даёт производных полей,
          // но поля регистра-хозяина остаются доступны.
          assert.ok(!fieldNames.includes('СуммаБаза'), canonicalTable);
          assert.ok(!fieldNames.includes('ОрганизацияРазрез'), canonicalTable);
        }
        assert.deepStrictEqual(service.getTableFields(root, `CalculationRegister.Начисления.${alias}`), schema.fields);
        const aliasSchema = service.getTableSchema(
          root,
          `CalculationRegister.Начисления.${alias}`
        );
        assert.ok(aliasSchema, alias);
        assert.strictEqual(aliasSchema.table.name, canonicalTable);
        assert.deepStrictEqual(
          service.getVirtualTableParameters(root, 'РегистрРасчета.Начисления', canonical),
          table.parameters
        );
        assert.deepStrictEqual(
          service.getVirtualTableParameters(root, 'CalculationRegister.Начисления', alias),
          table.parameters
        );
        assert.ok(service.getTableFieldGroups(root, `CalculationRegister.Начисления.${alias}`), baseName);
      }

      const noBaseTables = service
        .listTables(root)
        .filter((table) => table.objectName === 'БезБазовых' || table.objectName === 'ПустыеБазовые')
        .map((table) => table.name);
      for (const tableName of noBaseTables) {
        assert.ok(
          !tableName.includes('.БазаБазовый') &&
            !tableName.includes('.BaseAccruals') &&
            !tableName.includes('.БазаПрямой'),
          tableName
        );
      }
      assert.ok(noBaseTables.includes('РегистрРасчета.БезБазовых.БазовыеДанные'));
      assert.strictEqual(
        service.getTableSchema(root, 'РегистрРасчета.БезБазовых.БазаБазовый'),
        undefined
      );
      assert.deepStrictEqual(
        service.getVirtualTableParameters(root, 'РегистрРасчета.БезБазовых', 'БазаБазовый'),
        []
      );
      assert.strictEqual(
        service.getTableSchema(root, 'РегистрРасчета.Начисления.БазаЧужой'),
        undefined
      );

      const metadataTables = new Set<string>();
      const virtualTables: Record<string, readonly QueryVirtualTableParameter[]> = {};
      for (const table of result.tables) {
        metadataTables.add(table.name);
        if (table.virtualTable !== undefined && table.parameters !== undefined) {
          virtualTables[table.name] = table.parameters;
        }
      }
      for (const source of [
        'ВЫБРАТЬ * ИЗ РегистрРасчета.Начисления.БазаБазовый(&MainDimensions, &BaseDimensions, &Разрезы)',
        'ВЫБРАТЬ * ИЗ CalculationRegister.Начисления.BaseБазовый',
        'ВЫБРАТЬ * ИЗ РегистрРасчета.Начисления.БазаAccruals',
        'ВЫБРАТЬ * ИЗ CalculationRegister.Начисления.BaseAccruals',
      ]) {
        const parsed = parseQueryDocument(source);
        if (!parsed.ok) {
          assert.fail(`${source}: ${parsed.reason}`);
        }
        assert.deepStrictEqual(
          validateQueryDocument(parsed.document, { metadataTables, virtualTables }),
          [],
          source
        );
        const generated = generateQueryDocument(parsed.document);
        const reparsed = parseQueryDocument(generated);
        if (!reparsed.ok) {
          assert.fail(`${source}\n${generated}\n${reparsed.reason}`);
        }
        assert.deepStrictEqual(reparsed.document, parsed.document, source);
        assert.strictEqual(generateQueryDocument(reparsed.document), generated, source);
      }
      const unavailable = parseQueryDocument(
        'ВЫБРАТЬ * ИЗ РегистрРасчета.БезБазовых.БазаБазовый'
      );
      if (!unavailable.ok) {
        assert.fail(unavailable.reason);
      }
      assert.ok(
        validateQueryDocument(unavailable.document, { metadataTables, virtualTables }).some(
          (error) => error.includes('отсутствует в метаданных')
        )
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('имена объектов из Configuration.xml не читают XML за пределами корня конфигурации', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-meta-traversal-'));
    const root = path.join(parent, 'Конфигурация');
    try {
      fs.mkdirSync(path.join(root, 'Catalogs'), { recursive: true });
      const catalogXml = (name: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>${name}</Name></Properties>
    <ChildObjects>
      <Attribute>${typedProperty('Поле', ['xs:string'])}</Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      fs.writeFileSync(path.join(parent, 'outside.xml'), catalogXml('outside'), 'utf-8');
      fs.writeFileSync(path.join(parent, 'outside'), catalogXml('outside'), 'utf-8');
      fs.writeFileSync(path.join(root, 'Catalogs', 'Нормальный.xml'), catalogXml('Нормальный'), 'utf-8');
      const names = ['Нормальный', '../../outside', '..\\outside', '/abs', 'C:\\abs', 'a/b'];
      fs.writeFileSync(
        path.join(root, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${names
      .map((name) => `<Catalog>${name}</Catalog>`)
      .join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );

      const result = service.readTables(root);
      assert.strictEqual(result.incomplete, true);
      assert.deepStrictEqual(
        result.tables.map((table) => table.name),
        ['Справочник.Нормальный']
      );
      const normalFields = service.getTableFields(root, 'Справочник.Нормальный').map((field) => field.name);
      assert.ok(normalFields.includes('Ссылка'));
      assert.ok(normalFields.includes('Поле'));
      for (const name of names.slice(1)) {
        assert.deepStrictEqual(service.getTableFields(root, `Справочник.${name}`), []);
        assert.strictEqual(service.getTableSchema(root, `Справочник.${name}`), undefined);
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
