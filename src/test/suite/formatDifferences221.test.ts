import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { extractTopLevelPropertiesChildren } from '../../infra/xml/MetadataPropertiesXml';
import { EXAMPLE_GENERATIONS, skipWithoutCorpus } from './support/corpus';

/**
 * Отличия формата 2.21 от базового 2.20 — на компактном наборе реальных файлов
 * платформы `example/2.21/src` (cf и cfe/EVOLC). Полный корпус один — 2.20;
 * 2.21 хранит только файлы, которые нужны тестам отличий формата и генерации.
 *
 * Здесь зафиксирован сам набор отличий, по которому сняты ruleset'ы и написаны
 * тесты генераторов: корень `Configuration.xml`, `AuxiliaryVariantForm` отчётов,
 * свойства форм (`WindowOpeningMode`, `Group`, `RowSelectionMode`, …), `xmlns:pal`
 * у настроек СКД и `<Color>auto</Color>` у перечисления PushУведомления.
 */

const CF_20 = EXAMPLE_GENERATIONS.cf20;
const CF_21 = EXAMPLE_GENERATIONS.cf21;
const CFE_20 = EXAMPLE_GENERATIONS.cfe20;
const CFE_21 = EXAMPLE_GENERATIONS.cfe21;

/** Формы компактного набора 2.21 — те же файлы есть и в 2.20. */
const FORM_FILES = [
  'CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml',
  'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form.xml',
  'Catalogs/РолиКонтактныхЛиц/Forms/ФормаЭлемента/Ext/Form.xml',
  'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml',
  'Catalogs/Контрагенты/Forms/ФормаСписка/Ext/Form.xml',
  'ExternalDataSources/ИнтернетМагазин/Tables/Заказы/Forms/ФормаСписка/Ext/Form.xml',
] as const;

const FORM_DESCRIPTORS = [
  'CommonForms/АЛКОВводРеквизитовОП.xml',
  'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента.xml',
] as const;

const REPORTS = ['Запасы', 'Пользователи', 'ПраваДоступа'] as const;

/** Ключи корня Configuration.xml, которые платформа пишет только в 2.21. */
const CONFIG_2_21_ONLY_KEYS = [
  'AuxiliaryReportForm',
  'AuxiliaryReportVariantForm',
  'AuxiliaryReportSettingsForm',
  'AuxiliaryDynamicListSettingsForm',
  'AuxiliaryDataHistoryChangeHistoryForm',
  'AuxiliaryDataHistoryVersionDataForm',
  'AuxiliaryDataHistoryVersionDifferencesForm',
  'AuxiliaryCollaborationSystemUsersChoiceForm',
  'MainClientApplicationWindowInterfaceVariant',
  'ClientApplicationTheme',
  'ClientApplicationWindowsOpenVariant',
  'Caption',
  'ShortCaption',
  'Version85InterfaceMigrationMode',
] as const;

const PAL_NS = 'xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette"';

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf-8');
}

function rootLine(xml: string): string {
  return xml.split(/\r?\n/)[1] ?? '';
}

function rootVersion(xml: string): string | undefined {
  return /<MetaDataObject[^>]*\bversion="([^"]+)"/.exec(xml)?.[1];
}

function propertyKeys(xml: string): string[] {
  return extractTopLevelPropertiesChildren(xml).map((child) => child.tag);
}

function propertyValue(xml: string, tag: string): string | undefined {
  return new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
}

function formProperty(xml: string, tag: string): string | undefined {
  return propertyValue(xml, tag);
}

suite('Отличия формата 2.21 на компактном корпусе example/2.21', () => {
  suiteSetup(function () {
    skipWithoutCorpus(this, CF_20, CF_21, CFE_20, CFE_21);
  });

  test('компактный набор на месте: все опорные файлы 2.21 существуют', () => {
    const required = [
      ...FORM_FILES.map((rel) => path.join(CF_21, rel)),
      ...FORM_DESCRIPTORS.map((rel) => path.join(CF_21, rel)),
      ...REPORTS.map((name) => path.join(CF_21, 'Reports', `${name}.xml`)),
      path.join(CF_21, 'Configuration.xml'),
      path.join(CF_21, 'Enums/PushУведомления.xml'),
      path.join(CF_21, 'Reports/Запасы/Templates/ОсновнаяСхемаКомпоновкиДанных/Ext/Template.xml'),
      path.join(CFE_21, 'Configuration.xml'),
    ];
    for (const file of required) {
      assert.ok(fs.existsSync(file), `в компактном наборе 2.21 нет файла ${file}`);
    }
  });

  test('Configuration.xml: корень 2.21 и 14 новых ключей, корень 2.20 их не содержит и остаётся подпоследовательностью', () => {
    const xml20 = read(CF_20, 'Configuration.xml');
    const xml21 = read(CF_21, 'Configuration.xml');
    assert.strictEqual(rootVersion(xml20), '2.20');
    assert.strictEqual(rootVersion(xml21), '2.21');
    assert.ok(rootLine(xml21).includes(PAL_NS), 'в корне 2.21 должен быть xmlns:pal');

    const keys20 = propertyKeys(xml20);
    const keys21 = propertyKeys(xml21);
    assert.deepStrictEqual(keys21.filter((key) => !keys20.includes(key)), [...CONFIG_2_21_ONLY_KEYS]);
    assert.deepStrictEqual(keys20.filter((key) => !keys21.includes(key)), []);
    assert.deepStrictEqual(
      keys21.filter((key) => keys20.includes(key)),
      keys20,
      'порядок ключей 2.20 — подпоследовательность порядка 2.21'
    );
    assert.strictEqual(propertyValue(xml20, 'ConfigurationExtensionCompatibilityMode'), 'Version8_3_27');
    assert.strictEqual(propertyValue(xml21, 'ConfigurationExtensionCompatibilityMode'), 'Version8_5_1');
  });

  test('Configuration.xml расширения EVOLC: 2.21 добавляет Caption и ShortCaption', () => {
    const xml20 = read(CFE_20, 'Configuration.xml');
    const xml21 = read(CFE_21, 'Configuration.xml');
    assert.strictEqual(rootVersion(xml20), '2.20');
    assert.strictEqual(rootVersion(xml21), '2.21');
    const keys20 = propertyKeys(xml20);
    const keys21 = propertyKeys(xml21);
    assert.deepStrictEqual(keys21.filter((key) => !keys20.includes(key)), ['Caption', 'ShortCaption']);
    assert.deepStrictEqual(keys20.filter((key) => !keys21.includes(key)), []);
  });

  test('Отчёты: в 2.21 <AuxiliaryVariantForm/> стоит между DefaultVariantForm и VariantsStorage, в 2.20 его нет', () => {
    for (const name of REPORTS) {
      const xml20 = read(CF_20, `Reports/${name}.xml`);
      const xml21 = read(CF_21, `Reports/${name}.xml`);
      assert.ok(!xml20.includes('<AuxiliaryVariantForm'), `${name}: в 2.20 тега быть не должно`);
      assert.ok(xml21.includes('<AuxiliaryVariantForm/>'), `${name}: в 2.21 тег обязателен`);
      const keys21 = propertyKeys(xml21);
      const index = keys21.indexOf('AuxiliaryVariantForm');
      assert.strictEqual(keys21[index - 1], 'DefaultVariantForm', name);
      assert.strictEqual(keys21[index + 1], 'VariantsStorage', name);
    }
  });

  test('Формы: корень 2.21 с xmlns:pal, корень 2.20 без pal', () => {
    for (const rel of FORM_FILES) {
      const head20 = rootLine(read(CF_20, rel));
      const head21 = rootLine(read(CF_21, rel));
      assert.ok(!head20.includes('xmlns:pal='), `${rel}: в 2.20 pal не должно быть`);
      assert.ok(head20.includes('version="2.20"'), `${rel}: версия корня 2.20`);
      assert.ok(head21.includes(PAL_NS), `${rel}: в 2.21 pal обязателен`);
      assert.ok(head21.includes('version="2.21"'), `${rel}: версия корня 2.21`);
    }
  });

  test('Формы: свойства 2.21 (WindowOpeningMode, Group, AutoEditMode, RowSelectionMode, UseAlternationRowColorBWA)', () => {
    const cases: readonly {
      readonly rel: string;
      readonly values20: Readonly<Record<string, string | undefined>>;
      readonly values21: Readonly<Record<string, string | undefined>>;
    }[] = [
      {
        rel: FORM_FILES[0],
        values20: { WindowOpeningMode: undefined, Group: undefined },
        values21: { WindowOpeningMode: 'DontBlock', Group: 'Vertical' },
      },
      {
        rel: FORM_FILES[1],
        values20: { WindowOpeningMode: 'LockOwnerWindow', Group: undefined, AutoEditMode: undefined },
        values21: { WindowOpeningMode: 'LockOwner', Group: 'Vertical', AutoEditMode: 'true' },
      },
      {
        rel: FORM_FILES[2],
        values20: { WindowOpeningMode: 'LockOwnerWindow', Group: undefined, AutoEditMode: undefined },
        values21: { WindowOpeningMode: 'LockOwner', Group: 'Vertical', AutoEditMode: 'true' },
      },
      {
        rel: FORM_FILES[3],
        values20: {
          WindowOpeningMode: 'LockOwnerWindow',
          Group: undefined,
          AutoEditMode: undefined,
          RowSelectionMode: undefined,
          UseAlternationRowColorBWA: undefined,
        },
        values21: {
          WindowOpeningMode: 'LockOwner',
          Group: 'Vertical',
          AutoEditMode: 'true',
          RowSelectionMode: 'Cell',
          UseAlternationRowColorBWA: 'false',
        },
      },
      {
        rel: FORM_FILES[4],
        values20: { WindowOpeningMode: undefined, Group: 'Vertical', RowSelectionMode: undefined },
        values21: { WindowOpeningMode: 'DontBlock', Group: 'Vertical', RowSelectionMode: 'Cell' },
      },
      {
        rel: FORM_FILES[5],
        values20: { WindowOpeningMode: undefined, Group: 'Vertical', RowSelectionMode: undefined },
        values21: { WindowOpeningMode: 'DontBlock', Group: 'Vertical', RowSelectionMode: 'Cell' },
      },
    ];
    for (const item of cases) {
      const xml20 = read(CF_20, item.rel);
      const xml21 = read(CF_21, item.rel);
      for (const [tag, expected] of Object.entries(item.values20)) {
        assert.strictEqual(formProperty(xml20, tag), expected, `${item.rel} 2.20 ${tag}`);
      }
      for (const [tag, expected] of Object.entries(item.values21)) {
        assert.strictEqual(formProperty(xml21, tag), expected, `${item.rel} 2.21 ${tag}`);
      }
    }
  });

  test('Дескрипторы форм: UseInInterfaceCompatibilityMode и xmlns:pal только в 2.21', () => {
    for (const rel of FORM_DESCRIPTORS) {
      const xml20 = read(CF_20, rel);
      const xml21 = read(CF_21, rel);
      assert.ok(!xml20.includes('<UseInInterfaceCompatibilityMode>'), `${rel}: в 2.20 тега нет`);
      assert.ok(!rootLine(xml20).includes('xmlns:pal='), `${rel}: в 2.20 pal нет`);
      assert.ok(
        xml21.includes('\n\t\t\t<UseInInterfaceCompatibilityMode>Any</UseInInterfaceCompatibilityMode>'),
        `${rel}: в 2.21 тег UseInInterfaceCompatibilityMode=Any`
      );
      assert.ok(rootLine(xml21).includes(PAL_NS), `${rel}: в 2.21 pal обязателен`);
    }
  });

  test('СКД: xmlns:pal на dcsset:settings только в 2.21', () => {
    const rel = 'Reports/Запасы/Templates/ОсновнаяСхемаКомпоновкиДанных/Ext/Template.xml';
    const xml20 = read(CF_20, rel);
    const xml21 = read(CF_21, rel);
    const settings20 = /<dcsset:settings[^>]*>/.exec(xml20)?.[0] ?? '';
    const settings21 = /<dcsset:settings[^>]*>/.exec(xml21)?.[0] ?? '';
    assert.ok(settings20.length > 0 && settings21.length > 0, 'в макете нет dcsset:settings');
    assert.ok(!settings20.includes('xmlns:pal='), 'в 2.20 xmlns:pal отсутствует');
    assert.ok(settings21.includes(PAL_NS), 'в 2.21 xmlns:pal объявлен на dcsset:settings');
    for (const common of [
      'xmlns:style="http://v8.1c.ru/8.1/data/ui/style"',
      'xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system"',
      'xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web"',
      'xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows"',
    ]) {
      assert.ok(settings20.includes(common) && settings21.includes(common), `нет общего объявления ${common}`);
    }
  });

  test('Перечисление PushУведомления: <Color>auto</Color> только в 2.21', () => {
    const rel = 'Enums/PushУведомления.xml';
    const xml20 = read(CF_20, rel);
    const xml21 = read(CF_21, rel);
    assert.strictEqual(rootVersion(xml20), '2.20');
    assert.strictEqual(rootVersion(xml21), '2.21');
    assert.ok(!xml20.includes('<Color>'), 'в 2.20 тега Color нет');
    assert.ok(xml21.includes('<Color>auto</Color>'), 'в 2.21 значение auto');
  });
});
