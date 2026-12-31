import * as assert from 'assert';
import * as fs from 'fs';
import { META_TYPES } from '../../domain/MetaTypes';
import { collectPropertyBlocks, findPropertiesRange } from '../../infra/xml/typedField/PropertyBlockEditor';
import { escapeRegExp } from '../../infra/xml/XmlUtils';
import { skipWithoutCorpus } from './support/corpus';
import {
  metaKindOfXmlRoot,
  relativeToCorpus,
  ROOTS_WITHOUT_META_KIND,
  requirePropertyOrder,
  scanRootPropertyFacts,
  xmlRootOfMetaKind,
} from './support/propertyOrderCorpus';

/**
 * Корпусные гейты канона порядка свойств в `<Properties>` КОРНЕВОГО объекта
 * (`ROOT_PROPERTY_ORDER`).
 *
 * Правило снято с эталона `example/2.20` (cf и cfe/EVOLC) сканом
 * КОНТРПРИМЕРОВ по прямым детям `<Properties>` корня — 48 видов авторского корпуса, ни одного
 * противоречия между файлами: общая надпоследовательность существует. Порядок
 * 2.20 — подпоследовательность 2.21, поэтому оси версии формата нет.
 *
 * Гейты не доверяют таблице на слово: каждый обходит ВСЕ виды корпуса. Критерий
 * присутствия — сам тег, а не заполненное значение: пустой `<DefaultForm/>`
 * доказывает существование свойства у вида ничуть не хуже заполненного.
 *
 * Без корпуса (`example/` в .gitignore) сьют пропускается, а не падает.
 */

/**
 * Число файлов-корней по видам (по корневому тегу XML), базовый корпус 2.20 (cf + cfe/EVOLC).
 * Пин защищает гейты от вырождения: если обход корпуса сломается или корпус
 * подменят, гейт «0 контрпримеров» стал бы вакуумным зелёным, а не проверкой.
 * Замер снят с корпуса форка (платформенная выгрузка `example/`); `Form`/`Template` —
 * дескрипторы форм и макетов (тоже корни `<MetaDataObject>`), а не корень выгрузки.
 */
const EXPECTED_FILES_BY_XML_ROOT: Readonly<Record<string, number>> = {
  AccountingRegister: 1,
  AccumulationRegister: 3,
  Bot: 1,
  BusinessProcess: 1,
  CalculationRegister: 1,
  Catalog: 23,
  ChartOfAccounts: 1,
  ChartOfCalculationTypes: 1,
  ChartOfCharacteristicTypes: 1,
  CommandGroup: 1,
  CommonAttribute: 1,
  CommonCommand: 1,
  CommonForm: 1,
  CommonModule: 5,
  CommonPicture: 1,
  CommonTemplate: 1,
  Configuration: 2,
  Constant: 1,
  Cube: 1,
  DataProcessor: 2,
  DefinedType: 1,
  DimensionTable: 2,
  Document: 5,
  DocumentJournal: 2,
  Enum: 1,
  EventSubscription: 1,
  ExchangePlan: 1,
  ExternalDataSource: 1,
  FilterCriterion: 1,
  Form: 11,
  FunctionalOption: 1,
  FunctionalOptionsParameter: 1,
  HTTPService: 3,
  InformationRegister: 4,
  IntegrationService: 1,
  Language: 2,
  Recalculation: 1,
  Report: 4,
  Role: 4,
  ScheduledJob: 1,
  SessionParameter: 3,
  SettingsStorage: 1,
  Style: 1,
  StyleItem: 1,
  Subsystem: 6,
  Table: 1,
  Task: 1,
  Template: 12,
  WebService: 2,
  WebSocketClient: 1,
  XDTOPackage: 1,
};

/**
 * Ключи таблицы, которым базовый корпус форка 2.20 не нашёл примера у своего вида. Таблица снята
 * с большого корпуса (обеих генераций), и отсутствие примера в 2.20 — либо пробел корпуса
 * (стандартные реквизиты платформа пишет только при отличии от умолчания; нумераторов, цветов
 * палитры и WS-ссылок в 2.20 нет вовсе), либо свойство, появившееся только в 2.21 и подтверждённое
 * компактным набором отличий и тестами формата (Auxiliary*, UseInInterfaceCompatibilityMode,
 * AuxiliaryVariantForm). Список пинится в порядке строк таблицы: новый ключ без подтверждения
 * падает.
 */
const UNCONFIRMED_BY_FORK_CORPUS: readonly string[] = [
  'AccountingRegister.StandardAttributes',
  'AccumulationRegister.StandardAttributes',
  'BusinessProcess.StandardAttributes',
  'CalculationRegister.StandardAttributes',
  'ChartOfAccounts.StandardAttributes',
  'ChartOfAccounts.StandardTabularSections',
  'ChartOfCalculationTypes.StandardAttributes',
  'ChartOfCalculationTypes.StandardTabularSections',
  'ChartOfCharacteristicTypes.StandardAttributes',
  'CommonForm.UseInInterfaceCompatibilityMode',
  'CommonPicture.ObjectBelonging',
  'CommonPicture.ExtendedConfigurationObject',
  'configuration.AuxiliaryReportForm',
  'configuration.AuxiliaryReportVariantForm',
  'configuration.AuxiliaryReportSettingsForm',
  'configuration.AuxiliaryDynamicListSettingsForm',
  'configuration.AuxiliaryDataHistoryChangeHistoryForm',
  'configuration.AuxiliaryDataHistoryVersionDataForm',
  'configuration.AuxiliaryDataHistoryVersionDifferencesForm',
  'configuration.AuxiliaryCollaborationSystemUsersChoiceForm',
  'configuration.MainClientApplicationWindowInterfaceVariant',
  'configuration.ClientApplicationTheme',
  'configuration.ClientApplicationWindowsOpenVariant',
  'configuration.Caption',
  'configuration.ShortCaption',
  'configuration.Version85InterfaceMigrationMode',
  'Document.StandardAttributes',
  'DocumentJournal.StandardAttributes',
  'DocumentNumerator.Name',
  'DocumentNumerator.Synonym',
  'DocumentNumerator.Comment',
  'DocumentNumerator.NumberType',
  'DocumentNumerator.NumberLength',
  'DocumentNumerator.NumberAllowedLength',
  'DocumentNumerator.NumberPeriodicity',
  'DocumentNumerator.CheckUnique',
  'Enum.ObjectBelonging',
  'Enum.ExtendedConfigurationObject',
  'Enum.StandardAttributes',
  'ExchangePlan.StandardAttributes',
  'Form.UseInInterfaceCompatibilityMode',
  'InformationRegister.StandardAttributes',
  'PaletteColor.Name',
  'PaletteColor.Synonym',
  'PaletteColor.Comment',
  'PaletteColor.Color',
  'Report.AuxiliaryVariantForm',
  'StyleItem.ObjectBelonging',
  'StyleItem.ExtendedConfigurationObject',
  'Task.StandardAttributes',
  'WSReference.Name',
  'WSReference.Synonym',
  'WSReference.Comment',
  'WSReference.LocationURL',
];

/**
 * Носители `ExtendedConfigurationObject` (только заимствованные объекты
 * расширения): вид → число файлов. Итого 12.
 */
const EXTENDED_CONFIGURATION_OBJECT_CARRIERS: Readonly<Record<string, number>> = {
  Catalog: 5,
  DataProcessor: 1,
  DocumentJournal: 1,
  Form: 2,
  Language: 1,
  Report: 1,
  Template: 1,
};

suite('Порядок свойств корня — гейты по эталону example/', () => {
  // Единый гейт наличия корпуса: без example/ сьют пропускается, а не падает.
  suiteSetup(function () {
    skipWithoutCorpus(this);
  });

  test('прямой гейт: ни один файл корпуса не нарушает порядок таблицы (0 контрпримеров по всем видам базового корпуса 2.20)', function () {
    this.timeout(300_000);
    const order = requirePropertyOrder();
    const violations = new Map<string, { count: number; example: string }>();
    const comparedPairs = new Map<string, number>();

    for (const [xmlRoot, bucket] of scanRootPropertyFacts()) {
      for (const file of bucket.files) {
        // Теги, которых нет в таблице, здесь пропускаются: их отсутствие ловит
        // гейт полноты (следующий тест), а не гейт порядка.
        const ranked = file.keys
          .map((key) => ({ key, rank: order.rootPropertyRank(xmlRoot, key) }))
          .filter((item): item is { key: string; rank: number } => item.rank !== null);
        for (let index = 1; index < ranked.length; index++) {
          comparedPairs.set(xmlRoot, (comparedPairs.get(xmlRoot) ?? 0) + 1);
          // >=, а не >: повтор одного тега в документе тоже не канон (ранги строго растут).
          if (ranked[index - 1].rank >= ranked[index].rank) {
            const label = `вид «${xmlRoot}»: «${ranked[index - 1].key}» идёт раньше «${ranked[index].key}», а таблица требует обратного`;
            const known = violations.get(label);
            if (known) {
              known.count++;
            } else {
              violations.set(label, { count: 1, example: relativeToCorpus(file.file) });
            }
          }
        }
      }
    }

    assert.deepStrictEqual(
      [...violations].map(([label, fact]) => `${label} (${String(fact.count)} файлов, пример — ${fact.example})`),
      [],
      'платформа пишет свойства корня в порядке, противоречащем таблице ROOT_PROPERTY_ORDER'
    );
    // Гейт не должен быть вакуумным: у каждого вида, где в файле ≥2 свойств, что-то сравнено.
    // Корни без вида в META_TYPES строки иметь не могут — они пинятся отдельно.
    const vacuous = [...scanRootPropertyFacts()]
      .filter(([xmlRoot]) => !ROOTS_WITHOUT_META_KIND.includes(xmlRoot))
      .filter(([, bucket]) => bucket.files.some((file) => file.keys.length >= 2))
      .map(([xmlRoot]) => xmlRoot)
      .filter((xmlRoot) => (comparedPairs.get(xmlRoot) ?? 0) === 0);
    assert.deepStrictEqual(vacuous, [], 'у этих видов гейт порядка не сравнил ни одной пары — таблица не знает их тегов');
  });

  test('полнота: каждый тег, наблюдаемый у вида в эталоне, есть в строке таблицы (иначе он не станет якорем вставки)', function () {
    this.timeout(300_000);
    const order = requirePropertyOrder();
    const missing: string[] = [];
    for (const [xmlRoot, bucket] of scanRootPropertyFacts()) {
      if (ROOTS_WITHOUT_META_KIND.includes(xmlRoot)) {
        continue;
      }
      const kind = metaKindOfXmlRoot(xmlRoot);
      const row = kind ? order.ROOT_PROPERTY_ORDER[kind] ?? [] : [];
      for (const [tag, fact] of bucket.tags) {
        if (!row.includes(tag)) {
          missing.push(
            `вид «${xmlRoot}», тег «${tag}»: в эталоне ${String(fact.count)} файлов, пример — ${relativeToCorpus(fact.example)}, но в строке таблицы его нет`
          );
        }
      }
    }
    assert.deepStrictEqual(missing, [], 'добавьте тег в строку ROOT_PROPERTY_ORDER по месту, снятому с эталона:\n' + missing.join('\n'));
  });

  test('обратный гейт: каждый ключ строки таблицы подтверждён примером эталона у своего вида', function () {
    this.timeout(300_000);
    const order = requirePropertyOrder();
    const facts = scanRootPropertyFacts();
    const unconfirmed: string[] = [];
    for (const [kind, row] of Object.entries(order.ROOT_PROPERTY_ORDER)) {
      const bucket = facts.get(xmlRootOfMetaKind(kind as keyof typeof META_TYPES));
      for (const key of row) {
        if ((bucket?.tags.get(key)?.count ?? 0) === 0) {
          unconfirmed.push(`${kind}.${key}`);
        }
      }
    }
    assert.deepStrictEqual(
      unconfirmed,
      UNCONFIRMED_BY_FORK_CORPUS,
      'ключ таблицы без подтверждения корпусом — решение об удалении принимает человек, молча не убирать:\n' + unconfirmed.join('\n')
    );
  });

  test('каждый вид с экземплярами в эталоне резолвится из META_TYPES и имеет строку; виды без экземпляров — вакуумный ноль', function () {
    this.timeout(300_000);
    const order = requirePropertyOrder();
    const facts = scanRootPropertyFacts();

    const problems: string[] = [];
    const withoutKind: string[] = [];
    for (const xmlRoot of facts.keys()) {
      const kind = metaKindOfXmlRoot(xmlRoot);
      if (!kind) {
        withoutKind.push(xmlRoot);
        continue;
      }
      if (!order.ROOT_PROPERTY_ORDER[kind]?.length) {
        problems.push(`вид «${kind}» (корень «${xmlRoot}») есть в эталоне, но строки в ROOT_PROPERTY_ORDER нет`);
      }
      if (!order.hasRootPropertyOrderRule(xmlRoot)) {
        problems.push(`hasRootPropertyOrderRule('${xmlRoot}') === false, хотя вид есть в эталоне`);
      }
    }
    assert.deepStrictEqual(problems, []);
    assert.deepStrictEqual(withoutKind.sort(), [...ROOTS_WITHOUT_META_KIND], 'корни без вида в META_TYPES');

    // Корневые объекты выгрузки (есть папка), которых в корпусе нет вовсе: гейт по ним
    // вакуумный, строку они не требуют. Список пинится — расширение реестра новым видом
    // без экземпляров в корпусе должно быть осознанным решением, а не молчаливым.
    const vacuousKinds = Object.values(META_TYPES)
      .filter((def) => def.folder !== undefined && !facts.has(def.englishKind ?? def.kind))
      .map((def) => def.kind)
      .sort();
    assert.deepStrictEqual(vacuousKinds, ['DocumentNumerator', 'Interface', 'Sequence', 'WSReference']);
  });

  test('пин замера: число файлов по каждому виду совпадает с заявленным', function () {
    this.timeout(300_000);
    const facts = scanRootPropertyFacts();
    const actual: Record<string, number> = {};
    for (const xmlRoot of [...facts.keys()].sort()) {
      actual[xmlRoot] = facts.get(xmlRoot)?.files.length ?? 0;
    }
    assert.deepStrictEqual(actual, EXPECTED_FILES_BY_XML_ROOT);
    assert.strictEqual(Object.keys(actual).length, 51, 'замер снят по 51 корню');
  });

  test('ExtendedConfigurationObject стоит непосредственно после Comment во всех заимствованных объектах; ObjectBelonging — первым', function () {
    this.timeout(300_000);
    const carriers = new Map<string, number>();
    let carrierTotal = 0;
    let objectBelongingTotal = 0;
    for (const [xmlRoot, bucket] of scanRootPropertyFacts()) {
      for (const file of bucket.files) {
        const belongingIndex = file.keys.indexOf('ObjectBelonging');
        if (belongingIndex >= 0) {
          objectBelongingTotal++;
          assert.strictEqual(belongingIndex, 0, `${relativeToCorpus(file.file)}: ObjectBelonging обязан идти первым, до Name`);
        }
        const index = file.keys.indexOf('ExtendedConfigurationObject');
        if (index < 0) {
          continue;
        }
        carrierTotal++;
        carriers.set(xmlRoot, (carriers.get(xmlRoot) ?? 0) + 1);
        assert.strictEqual(
          file.keys[index - 1],
          'Comment',
          `${relativeToCorpus(file.file)}: ExtendedConfigurationObject не сразу после Comment`
        );
      }
    }
    assert.strictEqual(carrierTotal, 12);
    assert.deepStrictEqual(Object.fromEntries([...carriers].sort()), EXTENDED_CONFIGURATION_OBJECT_CARRIERS);
    // Заимствованные объекты и корень расширения.
    assert.strictEqual(objectBelongingTotal, 13);
  });

  test('таблица кладёт ExtendedConfigurationObject сразу за Comment и ObjectBelonging первым во всех строках, где они есть', function () {
    this.timeout(300_000);
    const order = requirePropertyOrder();
    for (const [kind, row] of Object.entries(order.ROOT_PROPERTY_ORDER)) {
      const extended = row.indexOf('ExtendedConfigurationObject');
      if (extended >= 0) {
        // Порядок относительно остальных тегов корпус не определяет (у заимствованных объектов
        // их нет), поэтому место задано замером «после Comment», а не выведено из графа пар.
        assert.strictEqual(extended, row.indexOf('Comment') + 1, `вид «${kind}»: ExtendedConfigurationObject должен идти сразу за Comment`);
      }
      const belonging = row.indexOf('ObjectBelonging');
      if (belonging >= 0) {
        assert.strictEqual(belonging, 0, `вид «${kind}»: ObjectBelonging должен быть первым`);
      }
    }
    // Хотя бы у одного вида оба тега действительно заведены — иначе цикл выше вырожден.
    assert.ok(order.ROOT_PROPERTY_ORDER.Catalog?.includes('ExtendedConfigurationObject'));
    assert.strictEqual(order.ROOT_PROPERTY_ORDER.Catalog?.[0], 'ObjectBelonging');
  });

  test('допущение nesting: у прямых детей корневого <Properties> нет вложенного ОДНОИМЁННОГО тега', function () {
    this.timeout(300_000);
    // collectPropertyBlocks не nesting-aware: закрывающий тег ищется первым indexOf.
    // Вложенный одноимённый тег обрезал бы блок посередине, и splice-вставка
    // разорвала бы XML. Допущение проверяется на всём корпусе, а не берётся на веру
    // (прецедент — CfeBorrowService).
    const nested: string[] = [];
    let checkedChildren = 0;
    for (const bucket of scanRootPropertyFacts().values()) {
      for (const file of bucket.files) {
        for (const child of file.children) {
          checkedChildren++;
          if (new RegExp(`<${escapeRegExp(child.tag)}[\\s/>]`).test(child.inner)) {
            nested.push(`${relativeToCorpus(file.file)}: внутри «${child.tag}» есть вложенный «${child.tag}»`);
          }
        }
      }
    }
    assert.deepStrictEqual(nested.slice(0, 20), []);
    // Базовый корпус 2.20 (cf и cfe) даёт 2384 прямых свойства; порог страхует от
    // тихого обнуления обхода.
    assert.ok(checkedChildren >= 2000, 'обход корпуса выродился: проверено подозрительно мало свойств');
  });

  test('collectPropertyBlocks на корне выгрузки видит ровно те же прямые дети, что и nesting-aware скан', function () {
    this.timeout(300_000);
    // Прямая проверка применимости механики вставки: если хоть один файл корпуса даст
    // другой список ключей, якоря каноничной вставки окажутся не там, где их видит скан.
    const mismatches: string[] = [];
    for (const bucket of scanRootPropertyFacts().values()) {
      for (const file of bucket.files) {
        if (file.keys.length === 0) {
          continue;
        }
        const range = findPropertiesRange(fs.readFileSync(file.file, 'utf-8'));
        const blockKeys = range ? collectPropertyBlocks(range.inner).map((block) => block.key) : [];
        if (JSON.stringify(blockKeys) !== JSON.stringify(file.keys)) {
          mismatches.push(relativeToCorpus(file.file));
        }
      }
    }
    assert.deepStrictEqual(mismatches.slice(0, 20), []);
  });
});
