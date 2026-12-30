import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MetaKind } from '../../domain/MetaTypes';
import { MetadataXmlCreator } from '../../infra/xml/MetadataXmlCreator';
import { ObjectXmlReader } from '../../infra/xml/ObjectXmlReader';
import { BASELINE_RULESET } from '../../infra/xml/format/baselineRuleset';
import { FORMAT_2_20_RULESET } from '../../infra/xml/format/format2_20Ruleset';
import { FORMAT_2_21_RULESET } from '../../infra/xml/format/format2_21Ruleset';
import { FORMAT_PRE_2_20_RULESET } from '../../infra/xml/format/formatPre2_20Ruleset';
import { buildFormXmlFromDefinition } from '../../infra/xml/form/FormBuilders';
import {
  DEFAULT_FORMAT_VERSION,
  registerFormatRuleset,
  resolveFormatRuleset,
  setFormatRulesetWarning,
} from '../../infra/xml/format/formatRegistry';
import { STANDARD_ATTRIBUTES_BLOCKS, STANDARD_TABULAR_SECTIONS_BLOCKS } from '../../infra/xml/format/standardAttributes';
import { rootPropertyRank } from '../../infra/xml/properties/PropertyOrder';
import { EXAMPLE_GENERATIONS, skipWithoutCorpus } from './support/corpus';

// Виды → папка выгрузки. Покрывает все затронутые ветки генерации.
const KIND_FOLDER: Partial<Record<MetaKind, string>> = {
  Catalog: 'Catalogs', Document: 'Documents', DocumentJournal: 'DocumentJournals', Enum: 'Enums',
  InformationRegister: 'InformationRegisters', AccumulationRegister: 'AccumulationRegisters',
  AccountingRegister: 'AccountingRegisters', CalculationRegister: 'CalculationRegisters',
  ChartOfAccounts: 'ChartsOfAccounts', ChartOfCharacteristicTypes: 'ChartsOfCharacteristicTypes',
  ChartOfCalculationTypes: 'ChartsOfCalculationTypes', BusinessProcess: 'BusinessProcesses',
  Task: 'Tasks', ExchangePlan: 'ExchangePlans', Report: 'Reports', DataProcessor: 'DataProcessors',
  Constant: 'Constants', CommonModule: 'CommonModules', CommonCommand: 'CommonCommands',
  CommonTemplate: 'CommonTemplates', Subsystem: 'Subsystems', DefinedType: 'DefinedTypes',
  SessionParameter: 'SessionParameters', ScheduledJob: 'ScheduledJobs', FunctionalOption: 'FunctionalOptions',
  FunctionalOptionsParameter: 'FunctionalOptionsParameters', HTTPService: 'HTTPServices',
  WebService: 'WebServices', Role: 'Roles', EventSubscription: 'EventSubscriptions',
  FilterCriterion: 'FilterCriteria', CommandGroup: 'CommandGroups', XDTOPackage: 'XDTOPackages',
  Language: 'Languages', SettingsStorage: 'SettingsStorages', StyleItem: 'StyleItems',
  CommonPicture: 'CommonPictures', Bot: 'Bots', CommonForm: 'CommonForms', CommonAttribute: 'CommonAttributes',
};

function configXml(version: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<MetaDataObject version="${version}">\n\t<Configuration>\n\t\t<Properties>\n\t\t\t<Name>Тест</Name>\n\t\t\t<Synonym/>\n\t\t</Properties>\n\t\t<ChildObjects/>\n\t</Configuration>\n</MetaDataObject>`;
}

function generate(kind: MetaKind, version: string): { xml: string; xmlPath: string } {
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-fmt-'));
  fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), configXml(version), 'utf-8');
  const result = new MetadataXmlCreator().addRootObject({
    configRoot,
    kind,
    name: 'Тест',
    templateType: kind === 'CommonTemplate' ? 'SpreadsheetDocument' : undefined,
  });
  assert.strictEqual(result.success, true, `генерация ${kind}@${version}: ${result.errors.join('; ')}`);
  const xmlPath = path.join(configRoot, KIND_FOLDER[kind] ?? "", 'Тест.xml');
  return { xml: fs.readFileSync(xmlPath, 'utf-8'), xmlPath };
}

// Прямые дети первого (корневого) <Properties>: имена тегов по порядку.
function rootPropertyTags(xml: string): string[] {
  const match = /<Properties>([\s\S]*?)<\/Properties>/.exec(xml);
  if (!match) {
    return [];
  }
  const tags: string[] = [];
  let depth = 0;
  const tokenRe = /<(\/?)([A-Za-z][\w:.]*)[^>]*?(\/?)>/g;
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(match[1])) !== null) {
    const closing = token[1] === '/';
    const selfClose = token[3] === '/';
    if (depth === 0 && !closing) {
      tags.push(token[2]);
    }
    if (closing) {
      depth -= 1;
    } else if (!selfClose) {
      depth += 1;
    }
  }
  return tags;
}

function referenceRootTags(cfRoot: string, folder: string, sample: string): string[] {
  return rootPropertyTags(fs.readFileSync(path.join(cfRoot, folder, sample), 'utf-8'));
}

// Виды с шаблоном блока StandardAttributes — ровно ключи таблицы шаблонов.
const SA_KINDS = Object.keys(STANDARD_ATTRIBUTES_BLOCKS) as MetaKind[];
const STS_KINDS = Object.keys(STANDARD_TABULAR_SECTIONS_BLOCKS) as MetaKind[];

suite('formatRegistry — резолвинг ruleset по версии', () => {
  test('база 2.20 → format-2.20 (BASELINE), дельта 2.21 → format-2.21, 2.18 (DEFAULT) → format-pre-2.20', () => {
    assert.strictEqual(resolveFormatRuleset('2.20').id, FORMAT_2_20_RULESET.id);
    assert.strictEqual(resolveFormatRuleset('2.20').id, BASELINE_RULESET.id);
    assert.strictEqual(resolveFormatRuleset('2.21').id, FORMAT_2_21_RULESET.id);
    assert.strictEqual(resolveFormatRuleset(DEFAULT_FORMAT_VERSION).id, FORMAT_PRE_2_20_RULESET.id);
  });

  for (const version of ['2.17', '2.18', '2.19']) {
    test(`${version} → format-pre-2.20 без предупреждения`, () => {
      const warnings: string[] = [];
      setFormatRulesetWarning((message) => warnings.push(message));
      try {
        assert.strictEqual(resolveFormatRuleset(version).id, FORMAT_PRE_2_20_RULESET.id);
        assert.deepStrictEqual(warnings, []);
      } finally {
        setFormatRulesetWarning(() => undefined);
      }
    });
  }

  test('незнакомая версия → самый свежий известный ruleset + предупреждение', () => {
    const warnings: string[] = [];
    setFormatRulesetWarning((message) => warnings.push(message));
    try {
      const ruleset = resolveFormatRuleset('9.99');
      assert.strictEqual(ruleset.id, FORMAT_2_21_RULESET.id, 'самый свежий известный ruleset привязан к максимальной версии 2.21');
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].includes('9.99'));
    } finally {
      setFormatRulesetWarning(() => undefined);
    }
  });

  test('registerFormatRuleset привязывает новую версию к ruleset', () => {
    registerFormatRuleset(FORMAT_2_20_RULESET, ['2.20-test']);
    assert.strictEqual(resolveFormatRuleset('2.20-test').id, FORMAT_2_20_RULESET.id);
  });
});

suite('format2_21Ruleset — дельта от базы 2.20', () => {
  test('namespace: база 2.20 без xmlns:pal, в дельте 2.21 есть', () => {
    assert.ok(!BASELINE_RULESET.metaDataObjectXmlns.includes('xmlns:pal='));
    assert.ok(FORMAT_2_21_RULESET.metaDataObjectXmlns.includes('xmlns:pal='));
    assert.ok(FORMAT_2_21_RULESET.metaDataObjectXmlns.includes('xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette"'));
  });

  test('AuxiliaryVariantForm включён в дельте 2.21 (в базе 2.20 отключён)', () => {
    assert.strictEqual(BASELINE_RULESET.includeReportAuxiliaryVariantForm, false);
    assert.strictEqual(FORMAT_2_21_RULESET.includeReportAuxiliaryVariantForm, true);
  });

  test('standardAttributes: блок для вида с SA и пустая строка для вида без SA', () => {
    assert.ok(FORMAT_2_21_RULESET.standardAttributes('Catalog').includes('<StandardAttributes>'));
    assert.strictEqual(FORMAT_2_21_RULESET.standardAttributes('Enum'), '');
    assert.strictEqual(BASELINE_RULESET.standardAttributes('Enum'), '');
  });

  test('standardTabularSections: только план счетов', () => {
    assert.ok(FORMAT_2_21_RULESET.standardTabularSections('ChartOfAccounts').includes('<StandardTabularSections>'));
    assert.strictEqual(FORMAT_2_21_RULESET.standardTabularSections('Catalog'), '');
    assert.strictEqual(BASELINE_RULESET.standardTabularSections('Catalog'), '');
  });
});

suite('Генерация объектов по версии формата', () => {
  test('2.20: нет xmlns:pal, version="2.20"; 2.21: pal есть', () => {
    const cat20 = generate('Catalog', '2.20').xml;
    const cat21 = generate('Catalog', '2.21').xml;
    assert.ok(cat20.includes('version="2.20"'));
    assert.ok(!cat20.includes('xmlns:pal='));
    assert.ok(cat21.includes('version="2.21"'));
    assert.ok(cat21.includes('xmlns:pal='));
  });

  test('Report: AuxiliaryVariantForm только в 2.21', () => {
    assert.ok(!generate('Report', '2.20').xml.includes('<AuxiliaryVariantForm/>'));
    assert.ok(generate('Report', '2.21').xml.includes('<AuxiliaryVariantForm/>'));
  });

  // Платформа 2.20/2.21 у нового объекта блоки стандартных реквизитов/ТЧ не
  // пишет (в эталонах example/ их нет), генератор — тоже (#16).
  for (const version of ['2.20', '2.21']) {
    test(`${version}: ни один вид не получает StandardAttributes/StandardTabularSections`, () => {
      for (const kind of Object.keys(KIND_FOLDER) as MetaKind[]) {
        const { xml } = generate(kind, version);
        assert.ok(!xml.includes('<StandardAttributes'), `${kind}@${version}: лишний StandardAttributes`);
        assert.ok(!xml.includes('<StandardTabularSections'), `${kind}@${version}: лишний StandardTabularSections`);
      }
    });
  }

  // 2.17–2.19 — статус-кво: доноров нет, блок пишется шаблоном ruleset.
  for (const version of ['2.17', '2.18', '2.19']) {
    test(`${version}: виды с шаблоном получают блок, равный шаблону ruleset`, () => {
      const ruleset = resolveFormatRuleset(version);
      for (const kind of SA_KINDS) {
        const { xml } = generate(kind, version);
        // Файл записан в CRLF, как выгрузка платформы (#165); шаблон ruleset — в LF.
        const template = ruleset.standardAttributes(kind).replace(/\n/g, '\r\n');
        assert.ok(xml.includes(template), `${kind}@${version}: нет шаблона StandardAttributes`);
      }
      for (const kind of STS_KINDS) {
        const { xml } = generate(kind, version);
        assert.ok(
          xml.includes(ruleset.standardTabularSections(kind).replace(/\n/g, '\r\n')),
          `${kind}@${version}: нет шаблона StandardTabularSections`
        );
      }
    });
  }

  test('emitDefaultStandardBlocks: false у 2.20/2.21, true у pre-2.20', () => {
    assert.strictEqual(BASELINE_RULESET.emitDefaultStandardBlocks, false);
    assert.strictEqual(FORMAT_2_20_RULESET.emitDefaultStandardBlocks, false);
    assert.strictEqual(FORMAT_2_21_RULESET.emitDefaultStandardBlocks, false);
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.emitDefaultStandardBlocks, true);
  });

  test('сшивка шаблонов с порядком свойств: у каждого вида с шаблоном есть ранг блока', () => {
    for (const kind of SA_KINDS) {
      assert.notStrictEqual(rootPropertyRank(kind, 'StandardAttributes'), null, kind);
    }
    for (const kind of STS_KINDS) {
      assert.notStrictEqual(rootPropertyRank(kind, 'StandardTabularSections'), null, kind);
    }
  });

  test('CalculationRegister: полный набор свойств (были пропущены)', () => {
    const xml = generate('CalculationRegister', '2.20').xml;
    for (const tag of ['<Periodicity>Month</Periodicity>', '<ActionPeriod>false</ActionPeriod>', '<ChartOfCalculationTypes/>', '<DataLockControlMode>Automatic</DataLockControlMode>']) {
      assert.ok(xml.includes(tag), `CalculationRegister должен содержать ${tag}`);
    }
  });

  test('FunctionalOptionsParameter содержит <Use/>', () => {
    assert.ok(generate('FunctionalOptionsParameter', '2.20').xml.includes('<Use/>'));
  });

  test('Виды из бывшей default-ветки получают свои свойства', () => {
    const cases: [MetaKind, string][] = [
      ['EventSubscription', '<Handler/>'],
      ['FilterCriterion', '<Type/>'],
      ['CommandGroup', '<Representation>Auto</Representation>'],
      ['SettingsStorage', '<DefaultSaveForm/>'],
      ['StyleItem', '<Type>Color</Type>'],
      ['CommonPicture', '<AvailabilityForChoice>false</AvailabilityForChoice>'],
      ['Bot', '<Predefined>false</Predefined>'],
      ['Language', '<LanguageCode/>'],
    ];
    for (const [kind, tag] of cases) {
      assert.ok(generate(kind, '2.20').xml.includes(tag), `${kind} должен содержать ${tag}`);
    }
  });

  test('InternalInfo: Characteristic.<Имя>, а не ChartOfCharacteristicTypesCharacteristic', () => {
    const xml = generate('ChartOfCharacteristicTypes', '2.20').xml;
    assert.ok(xml.includes('name="Characteristic.Тест"'));
    assert.ok(!xml.includes('ChartOfCharacteristicTypesCharacteristic'));
  });

  test('FilterCriterion/SettingsStorage: InternalInfo и пустой ChildObjects', () => {
    const fc = generate('FilterCriterion', '2.20').xml;
    assert.ok(fc.includes('FilterCriterionManager.Тест') && fc.includes('FilterCriterionList.Тест'));
    assert.ok(fc.includes('<ChildObjects/>'));
    const ss = generate('SettingsStorage', '2.20').xml;
    assert.ok(ss.includes('SettingsStorageManager.Тест'));
    assert.ok(ss.includes('<ChildObjects/>'));
  });

  test('Все виды парсятся ObjectXmlReader (well-formed) в обеих версиях', () => {
    const reader = new ObjectXmlReader();
    for (const version of ['2.20', '2.21']) {
      for (const kind of Object.keys(KIND_FOLDER) as MetaKind[]) {
        const { xmlPath } = generate(kind, version);
        const parsed = reader.read(xmlPath);
        assert.ok(parsed, `${kind}@${version} не прочитан ObjectXmlReader`);
        assert.strictEqual(parsed.name, 'Тест');
      }
    }
  });
});

suite('Golden: порядок свойств совпадает с эталонами 2.20 и 2.21', () => {
  // `example/` не отслеживается git — без корпуса сьют пропускается, а не падает
  // (единый гейт: support/corpus.ts).
  suiteSetup(function () {
    skipWithoutCorpus(this);
  });

  const goldenCases: [MetaKind, string][] = [
    ['Catalog', 'Регионы.xml'],
    ['Document', 'Заказ.xml'],
    ['AccumulationRegister', 'Взаиморасчеты.xml'],
    ['AccountingRegister', 'Хозрасчетный.xml'],
    ['CalculationRegister', 'Начисления.xml'],
    ['ChartOfAccounts', 'Хозрасчетный.xml'],
    ['ChartOfCharacteristicTypes', 'ВидыСубконтоХозрасчетные.xml'],
    ['ChartOfCalculationTypes', 'ОсновныеНачисления.xml'],
    ['BusinessProcess', 'Поручение.xml'],
    ['Task', 'ЗадачаИсполнителя.xml'],
    ['ExchangePlan', 'Мобильные.xml'],
    ['EventSubscription', 'ПриЗаписиКонтрагента.xml'],
    ['FilterCriterion', 'ДокументыКонтрагента.xml'],
    ['CommandGroup', 'Информация.xml'],
    ['SettingsStorage', 'ХранилищеВариантовОтчетов.xml'],
    ['Bot', 'ОфисМенеджер.xml'],
    ['Language', 'Русский.xml'],
  ];

  const generations: [string, string][] = [
    ['2.20', EXAMPLE_GENERATIONS.cf20],
    ['2.21', EXAMPLE_GENERATIONS.cf21],
  ];

  for (const [version, cfRoot] of generations) {
    for (const [kind, sample] of goldenCases) {
      test(`${version} ${kind}: теги <Properties> совпадают с эталоном`, () => {
        const folder = KIND_FOLDER[kind] ?? '';
        const reference = referenceRootTags(cfRoot, folder, sample);
        assert.deepStrictEqual(rootPropertyTags(generate(kind, version).xml), reference);
      });
    }
  }
});

suite('formatPre2_20Ruleset — гибрид: объекты 2.21, форма базы 2.20', () => {
  test('данные объектов совпадают с 2.21', () => {
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.metaDataObjectXmlns, FORMAT_2_21_RULESET.metaDataObjectXmlns);
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.graphicalSchemaXmlns, FORMAT_2_21_RULESET.graphicalSchemaXmlns);
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.generatedTypes, FORMAT_2_21_RULESET.generatedTypes);
    assert.strictEqual(
      FORMAT_PRE_2_20_RULESET.includeReportAuxiliaryVariantForm,
      FORMAT_2_21_RULESET.includeReportAuxiliaryVariantForm
    );
    for (const kind of SA_KINDS) {
      assert.strictEqual(FORMAT_PRE_2_20_RULESET.standardAttributes(kind), FORMAT_2_21_RULESET.standardAttributes(kind), kind);
    }
  });

  test('ось формы совпадает с базой 2.20', () => {
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.managedFormXmlns, FORMAT_2_20_RULESET.managedFormXmlns);
    assert.deepStrictEqual(
      FORMAT_PRE_2_20_RULESET.managedFormPropertyValueAliases,
      FORMAT_2_20_RULESET.managedFormPropertyValueAliases
    );
    assert.strictEqual(FORMAT_PRE_2_20_RULESET.includeFormUseInInterfaceCompatibilityMode, false);
    assert.strictEqual(FORMAT_2_20_RULESET.includeFormUseInInterfaceCompatibilityMode, false);
    assert.strictEqual(FORMAT_2_21_RULESET.includeFormUseInInterfaceCompatibilityMode, true);
  });

  test('managedFormXmlns: pal только у дельты 2.21, dcssch у всех, без version', () => {
    for (const ruleset of [BASELINE_RULESET, FORMAT_2_20_RULESET, FORMAT_2_21_RULESET, FORMAT_PRE_2_20_RULESET]) {
      assert.ok(ruleset.managedFormXmlns.startsWith('xmlns="http://v8.1c.ru/8.3/xcf/logform" '), ruleset.id);
      assert.ok(ruleset.managedFormXmlns.includes(' xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema"'), ruleset.id);
      assert.ok(!ruleset.managedFormXmlns.includes('version='), ruleset.id);
      assert.strictEqual(ruleset.managedFormXmlns.includes('xmlns:pal='), ruleset === FORMAT_2_21_RULESET, ruleset.id);
    }
  });
});

suite('buildFormXmlFromDefinition — написание WindowOpeningMode по версии формата', () => {
  // Значение — из строки корня формы; ruleset разрешается по версии (дефолтный аргумент).
  function windowOpeningMode(value: string, version: string): string {
    const xml = buildFormXmlFromDefinition({ properties: { windowOpeningMode: value } }, version);
    const match = /\n\t<WindowOpeningMode>([^<]*)<\/WindowOpeningMode>\n/.exec(xml);
    assert.ok(match, `нет WindowOpeningMode в форме ${version}`);
    return match[1];
  }

  const expected: Record<string, Record<string, string>> = {
    '2.21': { LockOwnerWindow: 'LockOwner', LockOwner: 'LockOwner', DontBlock: 'DontBlock', LockWholeInterface: 'LockWholeInterface' },
    '2.20': { LockOwnerWindow: 'LockOwnerWindow', LockOwner: 'LockOwnerWindow', DontBlock: 'DontBlock', LockWholeInterface: 'LockWholeInterface' },
  };
  for (const version of ['2.17', '2.18', '2.19', '2.20', '2.21']) {
    const table = expected[version === '2.21' ? '2.21' : '2.20'];
    for (const input of Object.keys(table)) {
      test(`${version}: ${input} → ${table[input]}`, () => {
        assert.strictEqual(windowOpeningMode(input, version), table[input]);
      });
    }
  }

  test('свойство без таблицы переименований пишется как есть', () => {
    for (const version of ['2.20', '2.21']) {
      const xml = buildFormXmlFromDefinition({ properties: { width: 60 } }, version, resolveFormatRuleset(version));
      assert.ok(xml.includes('\n\t<Width>60</Width>\n'), version);
    }
  });

  test('значение-имя метода Object.prototype не принимается за алиас и пишется как есть', () => {
    for (const version of ['2.20', '2.21']) {
      for (const value of ['constructor', 'toString', '__proto__']) {
        const xml = buildFormXmlFromDefinition({ properties: { windowOpeningMode: value } }, version, resolveFormatRuleset(version));
        assert.ok(xml.includes(`\n\t<WindowOpeningMode>${value}</WindowOpeningMode>\n`), `${version} ${value}`);
      }
    }
  });

  test('булево свойство формы пишется true/false в обоих форматах', () => {
    for (const version of ['2.20', '2.21']) {
      const xml = buildFormXmlFromDefinition({ properties: { autoTitle: false, autoURL: true } }, version, resolveFormatRuleset(version));
      assert.ok(xml.includes('\n\t<AutoTitle>false</AutoTitle>\n'), xml);
      assert.ok(xml.includes('\n\t<AutoURL>true</AutoURL>\n'), xml);
    }
  });
});
