import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { ConfigurationXmlEditor } from '../../infra/xml/ConfigurationXmlEditor';
import { EXAMPLE_GENERATIONS } from './support/corpus';
import {
  GOLDEN_BusinessProcess20,
  GOLDEN_BusinessProcess21,
  GOLDEN_Catalog20,
  GOLDEN_Catalog21,
  GOLDEN_CHILD_2_20,
  GOLDEN_CHILD_2_21,
  GOLDEN_CommonForm20,
  GOLDEN_CommonForm21,
  GOLDEN_DataProcessor20,
  GOLDEN_DataProcessor21,
  GOLDEN_Document20,
  GOLDEN_Document21,
  GOLDEN_Enum20,
  GOLDEN_Enum21,
  GOLDEN_InformationRegister20,
  GOLDEN_InformationRegister21,
  GOLDEN_Report20,
  GOLDEN_Report21,
  GOLDEN_Role20,
  GOLDEN_Role21,
} from './support/metadataXmlCreatorGoldenFixtures';

/**
 * Байт-в-байт характеризация `MetadataXmlCreator` ДО дробления God-класса
 * (1714 строк, ~86 module-level функций генерации XML) на подфайлы
 * `src/infra/xml/creator/*`. Инвариант проекта (CLAUDE.md, п. 17 «Известные
 * технические долги»/анти-паттерны): любой рефактор XML-генератора обязан
 * предваряться golden-тестом, фиксирующим ПОЛНЫЙ текст каждого созданного
 * файла — не подстроки (в отличие от formatVersionGeneration.test.ts, который
 * проверяет .includes на конкретные теги). Этот тест — страховочная сеть:
 * он обязан остаться зелёным после дробления на creator/*, иначе рефактор
 * изменил поведение генератора, а не только структуру кода. Switch по kind
 * НЕ преобразуется в таблицу в рамках этой задачи — дробление вербатим.
 *
 * База — формат 2.20 (основная платформа 8.3.27), для отличий формата
 * сохраняются эталоны 2.21.
 *
 * Единственный источник недетерминизма — crypto.randomUUID() внутри newUuid()
 * (uuid корневого объекта, InternalInfo.GeneratedType.TypeId/ValueId, uuid
 * дескрипторов формы/шаблона). Эти значения не участвуют в бизнес-контракте
 * (валидируются платформой только по форме GUID), поэтому перед сравнением с
 * эталоном нормализуются в плейсхолдер "<UUID>" через regex — единственная
 * точка, где допустима не побайтовая строка. Весь остальной текст (переводы
 * строк, отступы, BOM, самозакрытие тегов, порядок свойств) сравнивается
 * буквально с эталонами из support/metadataXmlCreatorGoldenFixtures.ts.
 */
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

function readNormalized(filePath: string): string {
  return fs.readFileSync(filePath, 'utf-8').replace(UUID_RE, '<UUID>');
}

function configXml(version: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<MetaDataObject version="${version}">\n\t<Configuration>\n\t\t<Properties>\n\t\t\t<Name>Тест</Name>\n\t\t\t<Synonym/>\n\t\t</Properties>\n\t\t<ChildObjects/>\n\t</Configuration>\n</MetaDataObject>`;
}

function newConfigRoot(version: string): string {
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-golden-creator-'));
  fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), configXml(version), 'utf-8');
  return configRoot;
}

interface Golden {
  changedFiles: string[];
  files: Record<string, string>;
}

/**
 * Сверяет фактический набор изменённых файлов и содержимое каждого из них
 * (нормализованное по UUID) с эталоном. Порядок `changedFiles` — часть
 * контракта, но сортируем для устойчивости к порядку обхода `fs.readdirSync`
 * относительно самого набора файлов, порождённых MetadataXmlCreator
 * (порядок elements внутри `changedFiles`, возвращаемый addRootObject/
 * addChildElement, фиксирован кодом и проверяется отдельно deepStrictEqual).
 */
function assertMatchesGolden(
  configRoot: string,
  actualChangedFiles: string[],
  golden: { changedFiles: string[]; files: Record<string, string> }
): void {
  const relChanged = actualChangedFiles.map((f) => path.relative(configRoot, f).split(path.sep).join('/'));
  assert.deepStrictEqual(relChanged, golden.changedFiles, 'состав и порядок changedFiles должны совпасть с эталоном');

  for (const [rel, expected] of Object.entries(golden.files)) {
    const actualPath = path.join(configRoot, ...rel.split('/'));
    assert.ok(fs.existsSync(actualPath), `эталонный файл ${rel} должен существовать`);
    assert.strictEqual(readNormalized(actualPath), expected, `содержимое ${rel} должно побайтово совпасть с эталоном`);
  }
}

type Version = '2.20' | '2.21';

const ROOT_GOLDENS: Record<string, Record<Version, Golden>> = {
  Catalog: { '2.20': GOLDEN_Catalog20, '2.21': GOLDEN_Catalog21 },
  Document: { '2.20': GOLDEN_Document20, '2.21': GOLDEN_Document21 },
  InformationRegister: { '2.20': GOLDEN_InformationRegister20, '2.21': GOLDEN_InformationRegister21 },
  Enum: { '2.20': GOLDEN_Enum20, '2.21': GOLDEN_Enum21 },
  Report: { '2.20': GOLDEN_Report20, '2.21': GOLDEN_Report21 },
  DataProcessor: { '2.20': GOLDEN_DataProcessor20, '2.21': GOLDEN_DataProcessor21 },
  Role: { '2.20': GOLDEN_Role20, '2.21': GOLDEN_Role21 },
  BusinessProcess: { '2.20': GOLDEN_BusinessProcess20, '2.21': GOLDEN_BusinessProcess21 },
  CommonForm: { '2.20': GOLDEN_CommonForm20, '2.21': GOLDEN_CommonForm21 },
};

const ROOT_CASES: readonly { readonly kind: string; readonly description: string }[] = [
  { kind: 'Catalog', description: 'полный XML (без StandardAttributes, InternalInfo, childTags Attribute/TabularSection/Form/Command/Template) + Ext/ObjectModule.bsl' },
  { kind: 'Document', description: 'полный XML (Posting/RegisterRecords, без StandardAttributes) + Ext/ObjectModule.bsl' },
  { kind: 'InformationRegister', description: 'полный XML (без StandardAttributes, Dimension/Resource childTags) + Ext/RecordSetModule.bsl' },
  { kind: 'Enum', description: 'полный XML (без StandardAttributes, EnumValue childTag) + Ext/ManagerModule.bsl' },
  { kind: 'Report', description: 'полный XML (MainDataCompositionSchema, AuxiliaryVariantForm только в 2.21) + Ext/ObjectModule.bsl + Ext/ManagerModule.bsl' },
  { kind: 'DataProcessor', description: 'полный XML (DefaultForm/AuxiliaryForm) + Ext/ObjectModule.bsl + Ext/ManagerModule.bsl' },
  { kind: 'Role', description: 'полный XML роли (без модулей) + Ext/Rights.xml (buildEmptyRightsXml)' },
  { kind: 'BusinessProcess', description: 'полный XML (AddressingAttribute-совместимые свойства) + Ext/ObjectModule.bsl + Ext/Flowchart.xml (buildBusinessProcessFlowchartXml)' },
  { kind: 'CommonForm', description: 'вид с формой по умолчанию — полный XML + Ext/Form/Module.bsl + Ext/Form.xml (buildManagedFormXml)' },
];

suite('MetadataXmlCreator — байт-golden характеризация (предусловие дробления на infra/xml/creator/*)', () => {
  for (const version of ['2.20', '2.21'] as const) {
    suite(`addRootObject: репрезентативный набор видов, версия ${version}`, () => {
      for (const { kind, description } of ROOT_CASES) {
        test(`${kind}: ${description}`, () => {
          const configRoot = newConfigRoot(version);
          const result = new MetadataXmlCreator().addRootObject({ configRoot, kind: kind as Parameters<MetadataXmlCreator['addRootObject']>[0]['kind'], name: 'Тест' });
          assert.strictEqual(result.success, true, result.errors.join('; '));
          assertMatchesGolden(configRoot, result.changedFiles, ROOT_GOLDENS[kind][version]);
        });
      }
    });

    suite(`addChildElement: Attribute/TabularSection/Form/Template на владельце Catalog, версия ${version}`, () => {
      test('последовательное добавление 4 дочерних элементов: полный XML владельца после мутаций + созданные файлы Form/Template', () => {
        const configRoot = newConfigRoot(version);
        const creator = new MetadataXmlCreator();
        const rootResult = creator.addRootObject({ configRoot, kind: 'Catalog', name: 'Тест' });
        assert.strictEqual(rootResult.success, true, rootResult.errors.join('; '));

        const ownerXml = path.join(configRoot, 'Catalogs', 'Тест.xml');
        const steps: { childTag: 'Attribute' | 'TabularSection' | 'Form' | 'Template'; name: string; templateType?: 'SpreadsheetDocument' }[] = [
          { childTag: 'Attribute', name: 'Реквизит1' },
          { childTag: 'TabularSection', name: 'ТЧ1' },
          { childTag: 'Form', name: 'Форма1' },
          { childTag: 'Template', name: 'Макет1', templateType: 'SpreadsheetDocument' },
        ];

        const allChanged = new Set<string>();
        for (const step of steps) {
          const result = creator.addChildElement({ ownerObjectXmlPath: ownerXml, ...step });
          assert.strictEqual(result.success, true, `${step.childTag} ${step.name}: ${result.errors.join('; ')}`);
          for (const changed of result.changedFiles) {
            allChanged.add(path.relative(configRoot, changed).split(path.sep).join('/'));
          }
        }

        assertMatchesGolden(
          configRoot,
          [...allChanged].map((rel) => path.join(configRoot, ...rel.split('/'))),
          version === '2.20' ? GOLDEN_CHILD_2_20 : GOLDEN_CHILD_2_21
        );
      });
    });
  }
});

/**
 * Независимые эталоны сняты через ibcmd import/export 8.3.27.2342: копия
 * полного CF 2.20, добавление объектов с именем Эталон58, заполнение
 * обязательной задачи бизнес-процесса и измерения регистра, полная выгрузка.
 * В каталоге platform-golden-220 хранятся исходные байты платформы.
 */
suite('MetadataXmlCreator — эталон платформы 8.3.27', () => {
  const roots = [
    ['Catalog', 'Catalogs'], ['Document', 'Documents'],
    ['InformationRegister', 'InformationRegisters'], ['Enum', 'Enums'],
    ['Report', 'Reports'], ['DataProcessor', 'DataProcessors'],
    ['Role', 'Roles'], ['BusinessProcess', 'BusinessProcesses'],
    ['CommonForm', 'CommonForms'],
  ] as const;

  test('дескрипторы девяти видов совпадают с реальной выгрузкой 2.20', () => {
    const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-golden-220-'));
    try {
      fs.cpSync(EXAMPLE_GENERATIONS.cf20, configRoot, { recursive: true });
      const creator = new MetadataXmlCreator();
      for (const [kind, folder] of roots) {
        const created = creator.addRootObject({ configRoot, kind, name: 'Эталон58' });
        assert.ok(created.success, created.errors.join('; '));
        const rel = path.join(folder, 'Эталон58.xml');
        const actualPath = path.join(configRoot, rel);
        if (kind === 'BusinessProcess') {
          const edited = new ConfigurationXmlEditor().modifyObjectProperty(actualPath, {
            targetKind: 'Self', targetName: 'Эталон58', propertyKey: 'Task', value: 'Task.ЗадачаИсполнителя', valueKind: 'string',
          });
          assert.ok(edited.success, edited.errors.join('; '));
        }
        if (kind === 'InformationRegister') {
          const edited = creator.addChildElement({ ownerObjectXmlPath: actualPath, childTag: 'Dimension', name: 'Измерение' });
          assert.ok(edited.success, edited.errors.join('; '));
        }
        let expected = readNormalized(path.resolve(__dirname, '../../../src/test/fixtures/platform-golden-220', rel));
        if (kind === 'InformationRegister') {
          // При импорте платформа дописывает эти значения по умолчанию для нового измерения.
          const defaults = [
            '<MarkNegatives>false</MarkNegatives>', '<MinValue xsi:nil="true"/>', '<MaxValue xsi:nil="true"/>',
            '<ChoiceParameterLinks/>', '<ChoiceParameters/>', '<ChoiceForm/>', '<LinkByType/>',
          ];
          for (const property of defaults) {
            const line = `\t\t\t\t\t${property}\r\n`;
            assert.ok(expected.includes(line), property);
            expected = expected.replace(line, '');
          }
        }
        assert.strictEqual(readNormalized(actualPath), expected, rel);
      }
    } finally {
      fs.rmSync(configRoot, { recursive: true, force: true });
    }
  });
});
