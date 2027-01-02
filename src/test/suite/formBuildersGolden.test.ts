import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { formatNewExportText } from '../../infra/fs/NewExportFile';
import {
  buildAttributeXml,
  buildFormXmlFromDefinition,
  withCollectedWarnings,
} from '../../infra/xml/form/FormBuilders';
import type { FormDefinition } from '../../infra/xml/form/types';

type PlatformFormId = 'minimal' | 'empty' | 'attributes' | 'commands' | 'elements';

const PLATFORM_FORMS: Record<PlatformFormId, string> = {
  minimal: 'Эталон58Форма1',
  empty: 'Эталон58Форма2',
  attributes: 'Эталон58Форма3',
  commands: 'Эталон427Команды',
  elements: 'Эталон427Элементы',
};

/**
 * Form.xml получены на 8.3.27 (выгрузки 8.3.27.1606 и 8.3.27.2342 совпали
 * побайтно): новые общие формы в копии CF 2.20, построение тела по
 * определениям ниже, затем импорт/выгрузка платформой. Для «команды» в
 * временную копию добавлена ОбщаяКартинка.Печать (в example/ её нет).
 * Платформа дописывает пустые Attributes, канонизирует DynamicList, а для
 * сложной формы ещё и недостающие по умолчанию companion-элементы/свойства —
 * они перечислены точечными заменами ниже.
 */
function assertPlatformForm20(actual: string, id: PlatformFormId): void {
  const fixture = path.resolve(__dirname, '../../../src/test/fixtures/platform-golden-220/CommonForms',
    `${PLATFORM_FORMS[id]}/Ext/Form.xml`);
  let canonical = formatNewExportText(fixture, actual);
  if (id === 'elements') {
    canonical = canonical.replace('\t\t\t<Representation>WeakSeparation</Representation>\r\n', '');
    canonical = canonical.replace(
      '\t\t\t\t\t<TitleLocation>Right</TitleLocation>\r\n\t\t\t\t\t<ContextMenu name="АктивностьКонтекстноеМеню"',
      '\t\t\t\t\t<TitleLocation>Right</TitleLocation>\r\n\t\t\t\t\t<CheckBoxType>Auto</CheckBoxType>\r\n\t\t\t\t\t<ContextMenu name="АктивностьКонтекстноеМеню"');
    canonical = canonical.replace(
      '\t\t\t<DataPath>Таблица</DataPath>\r\n\t\t\t<ChangeRowSet>true</ChangeRowSet>\r\n\t\t\t<CommandBarLocation>Top</CommandBarLocation>\r\n',
      '\t\t\t<CommandBarLocation>Top</CommandBarLocation>\r\n\t\t\t<DataPath>Таблица</DataPath>\r\n\t\t\t<RowFilter xsi:nil="true"/>\r\n');
    canonical = canonical.replace(
      '\t\t\t<AutoCommandBar name="ТаблицаКоманднаяПанель" id="31"/>\r\n',
      '\t\t\t<AutoCommandBar name="ТаблицаКоманднаяПанель" id="31"/>\r\n'
      + '\t\t\t<ExtendedTooltip name="ТаблицаРасширеннаяПодсказка" id="47"/>\r\n');
    canonical = canonical.replace(
      '\t\t\t<SearchStringAddition name="ТаблицаСтрокаПоиска" id="32"/>\r\n'
      + '\t\t\t<ViewStatusAddition name="ТаблицаСостояниеПросмотра" id="33"/>\r\n'
      + '\t\t\t<SearchControlAddition name="ТаблицаУправлениеПоиском" id="34"/>\r\n',
      '\t\t\t<SearchStringAddition name="ТаблицаСтрокаПоиска" id="32">\r\n'
      + '\t\t\t\t<AdditionSource>\r\n\t\t\t\t\t<Item>Таблица</Item>\r\n\t\t\t\t\t<Type>SearchStringRepresentation</Type>\r\n\t\t\t\t</AdditionSource>\r\n'
      + '\t\t\t\t<ContextMenu name="ТаблицаСтрокаПоискаКонтекстноеМеню" id="48"/>\r\n'
      + '\t\t\t\t<ExtendedTooltip name="ТаблицаСтрокаПоискаРасширеннаяПодсказка" id="49"/>\r\n'
      + '\t\t\t</SearchStringAddition>\r\n'
      + '\t\t\t<ViewStatusAddition name="ТаблицаСостояниеПросмотра" id="33">\r\n'
      + '\t\t\t\t<AdditionSource>\r\n\t\t\t\t\t<Item>Таблица</Item>\r\n\t\t\t\t\t<Type>ViewStatusRepresentation</Type>\r\n\t\t\t\t</AdditionSource>\r\n'
      + '\t\t\t\t<ContextMenu name="ТаблицаСостояниеПросмотраКонтекстноеМеню" id="50"/>\r\n'
      + '\t\t\t\t<ExtendedTooltip name="ТаблицаСостояниеПросмотраРасширеннаяПодсказка" id="51"/>\r\n'
      + '\t\t\t</ViewStatusAddition>\r\n'
      + '\t\t\t<SearchControlAddition name="ТаблицаУправлениеПоиском" id="34">\r\n'
      + '\t\t\t\t<AdditionSource>\r\n\t\t\t\t\t<Item>Таблица</Item>\r\n\t\t\t\t\t<Type>SearchControl</Type>\r\n\t\t\t\t</AdditionSource>\r\n'
      + '\t\t\t\t<ContextMenu name="ТаблицаУправлениеПоискомКонтекстноеМеню" id="52"/>\r\n'
      + '\t\t\t\t<ExtendedTooltip name="ТаблицаУправлениеПоискомРасширеннаяПодсказка" id="53"/>\r\n'
      + '\t\t\t</SearchControlAddition>\r\n');
    canonical = canonical.replace(
      '\t\t<CommandBar name="ПанельКоманд" id="41">\r\n',
      '\t\t<CommandBar name="ПанельКоманд" id="41">\r\n'
      + '\t\t\t<ExtendedTooltip name="ПанельКомандРасширеннаяПодсказка" id="54"/>\r\n');
    canonical = canonical.replace(
      '\t\t\t</Title>\r\n\t\t\t<ChildItems>\r\n\t\t\t\t<Button name="Печать"',
      '\t\t\t</Title>\r\n\t\t\t<ExtendedTooltip name="ЕщёМенюРасширеннаяПодсказка" id="55"/>\r\n\t\t\t<ChildItems>\r\n\t\t\t\t<Button name="Печать"');
  }
  assert.strictEqual(canonical, fs.readFileSync(fixture, 'utf8'));
}

/** Эталон 2.21 → эталон 2.20: у 2.20 в корне формы нет xmlns:pal и version="2.20". */
function downgradeHeaderFrom21(expected21: string): string {
  const lines = expected21.split('\n');
  assert.ok(lines[1]?.includes('version="2.21"'), 'в эталоне 2.21 ожидался корень формы версии 2.21');
  lines[1] = lines[1]
    .replace(' xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette"', '')
    .replace('version="2.21"', 'version="2.20"');
  return lines.join('\n');
}

/**
 * Байт-в-байт golden-тест `buildFormXmlFromDefinition` — обязательный
 * предварительный шаг перед дроблением `FormBuilders.ts` (God-класс #7,
 * инвариант CLAUDE.md №17). Фиксирует ТЕКУЩИЙ вывод генератора целиком
 * (включая `\n`/табы/самозакрывающиеся теги) для репрезентативного набора
 * определений формы, чтобы при переносе кода в `builders/*` вербатим любое
 * отклонение реального XML от эталона было немедленно замечено.
 *
 * Идентификаторы элементов детерминированы: `createIdAllocator('')` стартует
 * счётчики с 0 и инкрементирует их последовательно при обходе дерева —
 * никакого uuid/недетерминизма нет, поэтому эталон сравнивается через
 * `assert.strictEqual` без regex-плейсхолдеров.
 */
suite('FormBuilders — golden byte-for-byte эталон', () => {
  for (const version of ['2.20', '2.21'] as const) {
  test(`минимальная форма (только заголовок) — детерминированный полный XML (${version})`, () => {
    const definition: FormDefinition = { title: 'Простая форма' };

    const actual = buildFormXmlFromDefinition(definition, version);

    const expected21 =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.21">\n' +
      '\t<Title>\n' +
      '\t\t<v8:item>\n' +
      '\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t<v8:content>Простая форма</v8:content>\n' +
      '\t\t</v8:item>\n' +
      '\t</Title>\n' +
      '\t<AutoTitle>false</AutoTitle>\n' +
      '\t<AutoCommandBar name="ФормаКоманднаяПанель" id="-1"/>\n' +
      '\t<Attributes/>\n' +
      '</Form>\n';
    const expected = version === '2.20' ? downgradeHeaderFrom21(expected21) : expected21;

    assert.strictEqual(actual, expected);
    if (version === '2.20') {
      assertPlatformForm20(actual, 'minimal');
    }
  });
  }

  for (const version of ['2.20', '2.21'] as const) {
  test(`пустое определение (без заголовка) — только каркас Form + AutoCommandBar id=-1 (${version})`, () => {
    // Задевает ветку buildFormXmlFromDefinition, где title отсутствует вовсе:
    // тогда не эмитятся ни <Title>, ни <AutoTitle>, а AutoCommandBar остаётся
    // самозакрывающимся (hasInner=false).
    const actual = buildFormXmlFromDefinition({}, version);

    const expected21 =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.21">\n' +
      '\t<AutoCommandBar name="ФормаКоманднаяПанель" id="-1"/>\n' +
      '\t<Attributes/>\n' +
      '</Form>\n';
    const expected = version === '2.20' ? downgradeHeaderFrom21(expected21) : expected21;

    assert.strictEqual(actual, expected);
    if (version === '2.20') {
      assertPlatformForm20(actual, 'empty');
    }
  });
  }

  for (const version of ['2.20', '2.21'] as const) {
  test(`форма с атрибутами: основной реквизит, скалярные типы, ValueTable с колонками, DynamicList-настройки (${version})`, () => {
    // Задевает buildAttributeXml-ветки внутри emitAttributes: MainAttribute+SavedData
    // (объектный тип главного реквизита), string(N), decimal(N,M), date, boolean,
    // ValueTable.Columns и Settings xsi:type="DynamicList".
    const definition: FormDefinition = {
      title: 'Форма с атрибутами',
      attributes: [
        { name: 'Объект', type: 'CatalogObject.Контрагенты', main: true },
        { name: 'Комментарий', type: 'string(150)' },
        { name: 'Количество', type: 'decimal(10,2)' },
        { name: 'ДатаДокумента', type: 'date' },
        { name: 'Активность', type: 'boolean' },
        {
          name: 'ТаблицаСтрок', type: 'ValueTable', columns: [
            { name: 'Товар', type: 'CatalogRef.Номенклатура' },
            { name: 'Сумма', type: 'decimal(15,2)' },
          ],
        },
        {
          name: 'СписокДинамический', type: 'DynamicList',
          settings: { mainTable: 'Справочник.Контрагенты', manualQuery: false, dynamicDataRead: true },
        },
      ],
    };

    const actual = buildFormXmlFromDefinition(definition, version);

    const expected21 =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.21">\n' +
      '\t<Title>\n' +
      '\t\t<v8:item>\n' +
      '\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t<v8:content>Форма с атрибутами</v8:content>\n' +
      '\t\t</v8:item>\n' +
      '\t</Title>\n' +
      '\t<AutoTitle>false</AutoTitle>\n' +
      '\t<UseForFoldersAndItems>Items</UseForFoldersAndItems>\n' +
      '\t<AutoCommandBar name="ФормаКоманднаяПанель" id="-1"/>\n' +
      '\t<Attributes>\n' +
      '\t\t<Attribute name="Объект" id="1">\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>cfg:CatalogObject.Контрагенты</v8:Type>\n' +
      '\t\t\t</Type>\n' +
      '\t\t\t<MainAttribute>true</MainAttribute>\n' +
      '\t\t\t<SavedData>true</SavedData>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="Комментарий" id="2">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Комментарий</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>xs:string</v8:Type>\n' +
      '\t\t\t\t<v8:StringQualifiers>\n' +
      '\t\t\t\t\t<v8:Length>150</v8:Length>\n' +
      '\t\t\t\t\t<v8:AllowedLength>Variable</v8:AllowedLength>\n' +
      '\t\t\t\t</v8:StringQualifiers>\n' +
      '\t\t\t</Type>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="Количество" id="3">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Количество</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>xs:decimal</v8:Type>\n' +
      '\t\t\t\t<v8:NumberQualifiers>\n' +
      '\t\t\t\t\t<v8:Digits>10</v8:Digits>\n' +
      '\t\t\t\t\t<v8:FractionDigits>2</v8:FractionDigits>\n' +
      '\t\t\t\t\t<v8:AllowedSign>Any</v8:AllowedSign>\n' +
      '\t\t\t\t</v8:NumberQualifiers>\n' +
      '\t\t\t</Type>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="ДатаДокумента" id="4">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Дата документа</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>xs:dateTime</v8:Type>\n' +
      '\t\t\t\t<v8:DateQualifiers>\n' +
      '\t\t\t\t\t<v8:DateFractions>Date</v8:DateFractions>\n' +
      '\t\t\t\t</v8:DateQualifiers>\n' +
      '\t\t\t</Type>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="Активность" id="5">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Активность</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>xs:boolean</v8:Type>\n' +
      '\t\t\t</Type>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="ТаблицаСтрок" id="6">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Таблица строк</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>v8:ValueTable</v8:Type>\n' +
      '\t\t\t</Type>\n' +
      '\t\t\t<Columns>\n' +
      '\t\t\t\t<Column name="Товар" id="7">\n' +
      '\t\t\t\t\t<Type>\n' +
      '\t\t\t\t\t\t<v8:Type>cfg:CatalogRef.Номенклатура</v8:Type>\n' +
      '\t\t\t\t\t</Type>\n' +
      '\t\t\t\t</Column>\n' +
      '\t\t\t\t<Column name="Сумма" id="8">\n' +
      '\t\t\t\t\t<Type>\n' +
      '\t\t\t\t\t\t<v8:Type>xs:decimal</v8:Type>\n' +
      '\t\t\t\t\t\t<v8:NumberQualifiers>\n' +
      '\t\t\t\t\t\t\t<v8:Digits>15</v8:Digits>\n' +
      '\t\t\t\t\t\t\t<v8:FractionDigits>2</v8:FractionDigits>\n' +
      '\t\t\t\t\t\t\t<v8:AllowedSign>Any</v8:AllowedSign>\n' +
      '\t\t\t\t\t\t</v8:NumberQualifiers>\n' +
      '\t\t\t\t\t</Type>\n' +
      '\t\t\t\t</Column>\n' +
      '\t\t\t</Columns>\n' +
      '\t\t</Attribute>\n' +
      '\t\t<Attribute name="СписокДинамический" id="9">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Список динамический</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Type>\n' +
      '\t\t\t\t<v8:Type>cfg:DynamicList</v8:Type>\n' +
      '\t\t\t</Type>\n' +
      '\t\t\t<Settings xsi:type="DynamicList">\n' +
      '\t\t\t\t<ManualQuery>false</ManualQuery>\n' +
      '\t\t\t\t<DynamicDataRead>true</DynamicDataRead>\n' +
      '\t\t\t\t<MainTable>Catalog.Контрагенты</MainTable>\n' +
      '\t\t\t\t<ListSettings/>\n' +
      '\t\t\t</Settings>\n' +
      '\t\t</Attribute>\n' +
      '\t</Attributes>\n' +
      '</Form>\n';
    const expected = version === '2.20' ? downgradeHeaderFrom21(expected21) : expected21;

    assert.strictEqual(actual, expected);
    if (version === '2.20') {
      assertPlatformForm20(actual, 'attributes');
    }
  });
  }

  for (const version of ['2.20', '2.21'] as const) {
  test(`форма с командами (Action/Shortcut/Picture) и событиями формы (Events-блок) (${version})`, () => {
    // Задевает emitCommands (три ветки Command: action+shortcut, picture,
    // без action/title — авто-заголовок из имени) и Events-блок формы.
    const definition: FormDefinition = {
      title: 'Форма с командами',
      events: {
        OnCreateAtServer: 'ПриСозданииНаСервере',
        OnOpen: 'ПриОткрытии',
        BeforeClose: 'ПередЗакрытием',
      },
      commands: [
        { name: 'ЗаписатьИЗакрыть', action: 'ЗаписатьИЗакрытьОбработка', shortcut: 'Ctrl+Enter' },
        { name: 'Печать', title: 'Печать документа', picture: 'ОбщаяКартинка.Печать' },
        { name: 'ОбновитьДанные', actions: [{ handler: 'ОбновитьДанныеНаСервере', callType: 'Before' }] },
      ],
    };

    const actual = buildFormXmlFromDefinition(definition, version);

    const expected21 =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.21">\n' +
      '\t<Title>\n' +
      '\t\t<v8:item>\n' +
      '\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t<v8:content>Форма с командами</v8:content>\n' +
      '\t\t</v8:item>\n' +
      '\t</Title>\n' +
      '\t<AutoTitle>false</AutoTitle>\n' +
      '\t<AutoCommandBar name="ФормаКоманднаяПанель" id="-1"/>\n' +
      '\t<Events>\n' +
      '\t\t<Event name="OnOpen">ПриОткрытии</Event>\n' +
      '\t\t<Event name="BeforeClose">ПередЗакрытием</Event>\n' +
      '\t\t<Event name="OnCreateAtServer">ПриСозданииНаСервере</Event>\n' +
      '\t</Events>\n' +
      '\t<Attributes/>\n' +
      '\t<Commands>\n' +
      '\t\t<Command name="ЗаписатьИЗакрыть" id="1">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Записать и закрыть</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Shortcut>Ctrl+Enter</Shortcut>\n' +
      '\t\t\t<Action>ЗаписатьИЗакрытьОбработка</Action>\n' +
      '\t\t</Command>\n' +
      '\t\t<Command name="Печать" id="2">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Печать документа</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t\t<Picture>\n' +
      '\t\t\t\t<xr:Ref>CommonPicture.Печать</xr:Ref>\n' +
      '\t\t\t\t<xr:LoadTransparent>true</xr:LoadTransparent>\n' +
      '\t\t\t</Picture>\n' +
      '\t\t</Command>\n' +
      '\t\t<Command name="ОбновитьДанные" id="3">\n' +
      '\t\t\t<Title>\n' +
      '\t\t\t\t<v8:item>\n' +
      '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
      '\t\t\t\t\t<v8:content>Обновить данные</v8:content>\n' +
      '\t\t\t\t</v8:item>\n' +
      '\t\t\t</Title>\n' +
      '\t\t</Command>\n' +
      '\t</Commands>\n' +
      '</Form>\n';
    const expected = version === '2.20' ? downgradeHeaderFrom21(expected21) : expected21;

    assert.strictEqual(actual, expected);
    if (version === '2.20') {
      assertPlatformForm20(actual, 'commands');
    }
  });
  }

  // Полная форма с максимальным ветвлением emitElement: главная авто-командная
  // панель с HorizontalAlign и дочерней кнопкой (stdCommand), группа (representation,
  // ExtendedTooltip, вложенные input/check/label/picture), ColumnGroup, Pages→Page
  // с CalendarField, Table с колонками (InputField) и собственным AutoCommandBar,
  // отдельная CommandBar и Popup с кнопками (command). Один и тот же definition
  // используется дважды (2.21 и 2.20), чтобы явно показать: versionVersion влияет
  // только на атрибут `version` корневого <Form>, структура и ID-аллокация — нет.
  const richElementsDefinition: FormDefinition = {
    title: 'Форма с элементами',
    properties: { windowOpeningMode: 'LockOwnerWindow' },
    attributes: [
      { name: 'Объект', type: 'CatalogObject.Контрагенты', main: true },
      { name: 'СпособОплаты', type: 'string(20)' },
      { name: 'ДатаДокумента', type: 'date' },
      {
        name: 'Таблица', type: 'ValueTable', columns: [
          { name: 'Дата', type: 'date' },
          { name: 'Сумма', type: 'decimal(15,2)' },
        ],
      },
    ],
    commands: [
      { name: 'ОбновитьДанные', action: 'ОбновитьДанныеОбработка' },
      { name: 'Печать', title: 'Печать документа', picture: 'ОбщаяКартинка.ОбщаяКартинка1' },
    ],
    elements: [
      {
        autoCmdBar: 'ФормаКоманднаяПанель', horizontalAlign: 'Right', children: [
          { button: 'Записать', stdCommand: 'Write', defaultButton: true },
        ],
      },
      {
        group: 'Основное', representation: 'weak', children: [
          { input: 'Наименование', path: 'Объект.Description' },
          { check: 'Активность', path: 'Объект.DeletionMark' },
          { label: 'Заголовок', title: 'Реквизиты контрагента' },
          { picture: 'Логотип', src: 'ОбщаяКартинка.ОбщаяКартинка1' },
        ],
      },
      {
        columnGroup: 'Колонки', children: [
          { labelField: 'СпособОплатыПоле', path: 'СпособОплаты' },
        ],
      },
      {
        pages: 'Страницы', children: [
          {
            page: 'СтраницаОсновная', children: [
              { calendar: 'ДатаДокумента', path: 'ДатаДокумента' },
            ],
          },
        ],
      },
      {
        table: 'Таблица', path: 'Таблица', changeRowSet: true, commandBarLocation: 'Top', columns: [
          { input: 'Дата', path: 'Таблица.Дата' },
          { input: 'Сумма', path: 'Таблица.Сумма' },
        ],
      },
      {
        cmdBar: 'ПанельКоманд', children: [
          { button: 'Обновить', command: 'ОбновитьДанные' },
        ],
      },
      {
        popup: 'ЕщёМеню', children: [
          { button: 'Печать', command: 'Печать' },
        ],
      },
    ],
  };

  const richElementsExpectedBody =
    '\t<Title>\n' +
    '\t\t<v8:item>\n' +
    '\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t<v8:content>Форма с элементами</v8:content>\n' +
    '\t\t</v8:item>\n' +
    '\t</Title>\n' +
    '\t<WindowOpeningMode>LockOwnerWindow</WindowOpeningMode>\n' +
    '\t<AutoTitle>false</AutoTitle>\n' +
    '\t<UseForFoldersAndItems>Items</UseForFoldersAndItems>\n' +
    '\t<AutoCommandBar name="ФормаКоманднаяПанель" id="-1">\n' +
    '\t\t<HorizontalAlign>Right</HorizontalAlign>\n' +
    '\t\t<ChildItems>\n' +
    '\t\t\t<Button name="Записать" id="1">\n' +
    '\t\t\t\t<Type>CommandBarButton</Type>\n' +
    '\t\t\t\t<DefaultButton>true</DefaultButton>\n' +
    '\t\t\t\t<CommandName>Form.StandardCommand.Write</CommandName>\n' +
    '\t\t\t\t<ExtendedTooltip name="ЗаписатьРасширеннаяПодсказка" id="2"/>\n' +
    '\t\t\t</Button>\n' +
    '\t\t</ChildItems>\n' +
    '\t</AutoCommandBar>\n' +
    '\t<ChildItems>\n' +
    '\t\t<UsualGroup name="Основное" id="3">\n' +
    '\t\t\t<Representation>WeakSeparation</Representation>\n' +
    '\t\t\t<ExtendedTooltip name="ОсновноеРасширеннаяПодсказка" id="4"/>\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<InputField name="Наименование" id="5">\n' +
    '\t\t\t\t\t<DataPath>Объект.Description</DataPath>\n' +
    '\t\t\t\t\t<ContextMenu name="НаименованиеКонтекстноеМеню" id="6"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="НаименованиеРасширеннаяПодсказка" id="7"/>\n' +
    '\t\t\t\t</InputField>\n' +
    '\t\t\t\t<CheckBoxField name="Активность" id="8">\n' +
    '\t\t\t\t\t<DataPath>Объект.DeletionMark</DataPath>\n' +
    '\t\t\t\t\t<TitleLocation>Right</TitleLocation>\n' +
    '\t\t\t\t\t<ContextMenu name="АктивностьКонтекстноеМеню" id="9"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="АктивностьРасширеннаяПодсказка" id="10"/>\n' +
    '\t\t\t\t</CheckBoxField>\n' +
    '\t\t\t\t<LabelDecoration name="Заголовок" id="11">\n' +
    '\t\t\t\t\t<Title formatted="false">\n' +
    '\t\t\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t\t\t<v8:content>Реквизиты контрагента</v8:content>\n' +
    '\t\t\t\t\t\t</v8:item>\n' +
    '\t\t\t\t\t</Title>\n' +
    '\t\t\t\t\t<ContextMenu name="ЗаголовокКонтекстноеМеню" id="12"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="ЗаголовокРасширеннаяПодсказка" id="13"/>\n' +
    '\t\t\t\t</LabelDecoration>\n' +
    '\t\t\t\t<PictureDecoration name="Логотип" id="14">\n' +
    '\t\t\t\t\t<Picture>\n' +
    '\t\t\t\t\t\t<xr:Ref>CommonPicture.ОбщаяКартинка1</xr:Ref>\n' +
    '\t\t\t\t\t\t<xr:LoadTransparent>true</xr:LoadTransparent>\n' +
    '\t\t\t\t\t</Picture>\n' +
    '\t\t\t\t\t<ContextMenu name="ЛоготипКонтекстноеМеню" id="15"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="ЛоготипРасширеннаяПодсказка" id="16"/>\n' +
    '\t\t\t\t</PictureDecoration>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</UsualGroup>\n' +
    '\t\t<ColumnGroup name="Колонки" id="17">\n' +
    '\t\t\t<ExtendedTooltip name="КолонкиРасширеннаяПодсказка" id="18"/>\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<LabelField name="СпособОплатыПоле" id="19">\n' +
    '\t\t\t\t\t<DataPath>СпособОплаты</DataPath>\n' +
    '\t\t\t\t\t<ContextMenu name="СпособОплатыПолеКонтекстноеМеню" id="20"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="СпособОплатыПолеРасширеннаяПодсказка" id="21"/>\n' +
    '\t\t\t\t</LabelField>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</ColumnGroup>\n' +
    '\t\t<Pages name="Страницы" id="22">\n' +
    '\t\t\t<ExtendedTooltip name="СтраницыРасширеннаяПодсказка" id="23"/>\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<Page name="СтраницаОсновная" id="24">\n' +
    '\t\t\t\t\t<Title>\n' +
    '\t\t\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t\t\t<v8:content>Страница основная</v8:content>\n' +
    '\t\t\t\t\t\t</v8:item>\n' +
    '\t\t\t\t\t</Title>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="СтраницаОсновнаяРасширеннаяПодсказка" id="25"/>\n' +
    '\t\t\t\t\t<ChildItems>\n' +
    '\t\t\t\t\t\t<CalendarField name="ДатаДокумента" id="26">\n' +
    '\t\t\t\t\t\t\t<DataPath>ДатаДокумента</DataPath>\n' +
    '\t\t\t\t\t\t\t<ContextMenu name="ДатаДокументаКонтекстноеМеню" id="27"/>\n' +
    '\t\t\t\t\t\t\t<ExtendedTooltip name="ДатаДокументаРасширеннаяПодсказка" id="28"/>\n' +
    '\t\t\t\t\t\t</CalendarField>\n' +
    '\t\t\t\t\t</ChildItems>\n' +
    '\t\t\t\t</Page>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</Pages>\n' +
    '\t\t<Table name="Таблица" id="29">\n' +
    '\t\t\t<DataPath>Таблица</DataPath>\n' +
    '\t\t\t<ChangeRowSet>true</ChangeRowSet>\n' +
    '\t\t\t<CommandBarLocation>Top</CommandBarLocation>\n' +
    '\t\t\t<ContextMenu name="ТаблицаКонтекстноеМеню" id="30"/>\n' +
    '\t\t\t<AutoCommandBar name="ТаблицаКоманднаяПанель" id="31"/>\n' +
    '\t\t\t<SearchStringAddition name="ТаблицаСтрокаПоиска" id="32"/>\n' +
    '\t\t\t<ViewStatusAddition name="ТаблицаСостояниеПросмотра" id="33"/>\n' +
    '\t\t\t<SearchControlAddition name="ТаблицаУправлениеПоиском" id="34"/>\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<InputField name="Дата" id="35">\n' +
    '\t\t\t\t\t<DataPath>Таблица.Дата</DataPath>\n' +
    '\t\t\t\t\t<ContextMenu name="ДатаКонтекстноеМеню" id="36"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="ДатаРасширеннаяПодсказка" id="37"/>\n' +
    '\t\t\t\t</InputField>\n' +
    '\t\t\t\t<InputField name="Сумма" id="38">\n' +
    '\t\t\t\t\t<DataPath>Таблица.Сумма</DataPath>\n' +
    '\t\t\t\t\t<ContextMenu name="СуммаКонтекстноеМеню" id="39"/>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="СуммаРасширеннаяПодсказка" id="40"/>\n' +
    '\t\t\t\t</InputField>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</Table>\n' +
    '\t\t<CommandBar name="ПанельКоманд" id="41">\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<Button name="Обновить" id="42">\n' +
    '\t\t\t\t\t<Type>CommandBarButton</Type>\n' +
    '\t\t\t\t\t<CommandName>Form.Command.ОбновитьДанные</CommandName>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="ОбновитьРасширеннаяПодсказка" id="43"/>\n' +
    '\t\t\t\t</Button>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</CommandBar>\n' +
    '\t\t<Popup name="ЕщёМеню" id="44">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>ЕщёМеню</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<ChildItems>\n' +
    '\t\t\t\t<Button name="Печать" id="45">\n' +
    '\t\t\t\t\t<Type>CommandBarButton</Type>\n' +
    '\t\t\t\t\t<CommandName>Form.Command.Печать</CommandName>\n' +
    '\t\t\t\t\t<ExtendedTooltip name="ПечатьРасширеннаяПодсказка" id="46"/>\n' +
    '\t\t\t\t</Button>\n' +
    '\t\t\t</ChildItems>\n' +
    '\t\t</Popup>\n' +
    '\t</ChildItems>\n' +
    '\t<Attributes>\n' +
    '\t\t<Attribute name="Объект" id="1">\n' +
    '\t\t\t<Type>\n' +
    '\t\t\t\t<v8:Type>cfg:CatalogObject.Контрагенты</v8:Type>\n' +
    '\t\t\t</Type>\n' +
    '\t\t\t<MainAttribute>true</MainAttribute>\n' +
    '\t\t\t<SavedData>true</SavedData>\n' +
    '\t\t</Attribute>\n' +
    '\t\t<Attribute name="СпособОплаты" id="2">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>Способ оплаты</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<Type>\n' +
    '\t\t\t\t<v8:Type>xs:string</v8:Type>\n' +
    '\t\t\t\t<v8:StringQualifiers>\n' +
    '\t\t\t\t\t<v8:Length>20</v8:Length>\n' +
    '\t\t\t\t\t<v8:AllowedLength>Variable</v8:AllowedLength>\n' +
    '\t\t\t\t</v8:StringQualifiers>\n' +
    '\t\t\t</Type>\n' +
    '\t\t</Attribute>\n' +
    '\t\t<Attribute name="ДатаДокумента" id="3">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>Дата документа</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<Type>\n' +
    '\t\t\t\t<v8:Type>xs:dateTime</v8:Type>\n' +
    '\t\t\t\t<v8:DateQualifiers>\n' +
    '\t\t\t\t\t<v8:DateFractions>Date</v8:DateFractions>\n' +
    '\t\t\t\t</v8:DateQualifiers>\n' +
    '\t\t\t</Type>\n' +
    '\t\t</Attribute>\n' +
    '\t\t<Attribute name="Таблица" id="4">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>Таблица</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<Type>\n' +
    '\t\t\t\t<v8:Type>v8:ValueTable</v8:Type>\n' +
    '\t\t\t</Type>\n' +
    '\t\t\t<Columns>\n' +
    '\t\t\t\t<Column name="Дата" id="5">\n' +
    '\t\t\t\t\t<Type>\n' +
    '\t\t\t\t\t\t<v8:Type>xs:dateTime</v8:Type>\n' +
    '\t\t\t\t\t\t<v8:DateQualifiers>\n' +
    '\t\t\t\t\t\t\t<v8:DateFractions>Date</v8:DateFractions>\n' +
    '\t\t\t\t\t\t</v8:DateQualifiers>\n' +
    '\t\t\t\t\t</Type>\n' +
    '\t\t\t\t</Column>\n' +
    '\t\t\t\t<Column name="Сумма" id="6">\n' +
    '\t\t\t\t\t<Type>\n' +
    '\t\t\t\t\t\t<v8:Type>xs:decimal</v8:Type>\n' +
    '\t\t\t\t\t\t<v8:NumberQualifiers>\n' +
    '\t\t\t\t\t\t\t<v8:Digits>15</v8:Digits>\n' +
    '\t\t\t\t\t\t\t<v8:FractionDigits>2</v8:FractionDigits>\n' +
    '\t\t\t\t\t\t\t<v8:AllowedSign>Any</v8:AllowedSign>\n' +
    '\t\t\t\t\t\t</v8:NumberQualifiers>\n' +
    '\t\t\t\t\t</Type>\n' +
    '\t\t\t\t</Column>\n' +
    '\t\t\t</Columns>\n' +
    '\t\t</Attribute>\n' +
    '\t</Attributes>\n' +
    '\t<Commands>\n' +
    '\t\t<Command name="ОбновитьДанные" id="1">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>Обновить данные</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<Action>ОбновитьДанныеОбработка</Action>\n' +
    '\t\t</Command>\n' +
    '\t\t<Command name="Печать" id="2">\n' +
    '\t\t\t<Title>\n' +
    '\t\t\t\t<v8:item>\n' +
    '\t\t\t\t\t<v8:lang>ru</v8:lang>\n' +
    '\t\t\t\t\t<v8:content>Печать документа</v8:content>\n' +
    '\t\t\t\t</v8:item>\n' +
    '\t\t\t</Title>\n' +
    '\t\t\t<Picture>\n' +
    '\t\t\t\t<xr:Ref>CommonPicture.ОбщаяКартинка1</xr:Ref>\n' +
    '\t\t\t\t<xr:LoadTransparent>true</xr:LoadTransparent>\n' +
    '\t\t\t</Picture>\n' +
    '\t\t</Command>\n' +
    '\t</Commands>\n' +
    '</Form>\n';

  // Корни сняты со строки 2 эталона CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml
  // своей генерации: в 2.21 есть `xmlns:pal`, в 2.20 — нет.
  function buildRichHeader(version: '2.20' | '2.21'): string {
    const xmlns = version === '2.21'
      ? `xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:pal="http://v8.1c.ru/8.1/data/ui/colors/palette" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`
      : `xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcssch="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:ent="http://v8.1c.ru/8.1/data/enterprise" xmlns:lf="http://v8.1c.ru/8.2/managed-application/logform" xmlns:style="http://v8.1c.ru/8.1/data/ui/style" xmlns:sys="http://v8.1c.ru/8.1/data/ui/fonts/system" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:v8ui="http://v8.1c.ru/8.1/data/ui" xmlns:web="http://v8.1c.ru/8.1/data/ui/colors/web" xmlns:win="http://v8.1c.ru/8.1/data/ui/colors/windows" xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`;
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + `<Form ${xmlns} version="${version}">\n`;
  }

  test('форма с вложенными элементами (группы/таблица/командная панель/декорации), формат 2.21 — максимум веток emitElement', () => {
    // Один прогон задевает: группу (representation, ExtendedTooltip), ColumnGroup,
    // Pages→Page (вложенность на 2 уровня), Table с колонками-InputField и
    // собственным AutoCommandBar (companion-элементы), отдельный CommandBar,
    // Popup, кнопки со stdCommand/command, декорации Label/Picture — вместе с
    // последовательной ID-аллокацией через вложенность (id растёт монотонно
    // 1..46 для элементов и 1..6 для атрибутов/колонок).
    const actual = buildFormXmlFromDefinition(richElementsDefinition, '2.21');
    // В 2.21 «блокировать окно владельца» пишется LockOwner (эталон
    // example/2.20/src/cf/Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form.xml).
    const expected = buildRichHeader('2.21') + richElementsExpectedBody.replace(
      '\t<WindowOpeningMode>LockOwnerWindow</WindowOpeningMode>\n',
      '\t<WindowOpeningMode>LockOwner</WindowOpeningMode>\n'
    );

    assert.strictEqual(actual, expected);
  });

  test('та же форма в формате 2.20 — отличаются только корень (version, без pal) и написание LockOwnerWindow', () => {
    // Явно фиксирует: formatVersion не участвует в id-аллокации и структуре
    // XML — от версии зависят лишь набор префиксов корня и написание значений
    // по ruleset. Если это изменится при дроблении FormBuilders.ts — тест упадёт.
    const actual = buildFormXmlFromDefinition(richElementsDefinition, '2.20');
    const expected = buildRichHeader('2.20') + richElementsExpectedBody;

    assert.strictEqual(actual, expected);
    assertPlatformForm20(actual, 'elements');
  });

  test('канонизация 2.20: Picture-ссылки, DynamicList и порядок событий/свойств', () => {
    const definition: FormDefinition = {
      // Порядок свойств и событий — канонический для платформы; два неизвестных
      // свойства/события проверяют стабильный хвост сортировки (#427).
      properties: { constructor: 'x', hasOwnProperty: 'y', windowOpeningMode: 'LockOwner' },
      events: {
        НеизвестноеСобытие1: 'Обработчик1',
        OnCreateAtServer: 'ПриСозданииНаСервере',
        НеизвестноеСобытие2: 'Обработчик2',
        OnOpen: 'ПриОткрытии',
      },
      attributes: [
        {
          name: 'Список', type: 'DynamicList',
          settings: { mainTable: 'ВнешнийИсточникДанных.Магазин.Таблица.Заказы', manualQuery: true, dynamicDataRead: false },
        },
        { name: 'ПустойСписок', type: 'DynamicList', settings: {} },
        { name: 'БезТипа' },
      ],
      elements: [
        { button: 'Печать', command: 'Печать', picture: 'СтандартнаяКартинка.Print', representation: 'Picture' },
        { picture: 'Логотип', src: 'ОбщаяКартинка.Логотип' },
        { picture: 'БезТочки', src: 'СтандартнаяКартинка' },
        { name: 'Иконка', picture: 'ОбщаяКартинка.Иконка' },
        { popup: 'Меню', picture: 'CommonPicture.Меню' },
      ],
    };

    const xml = buildFormXmlFromDefinition(definition, '2.20');

    assert.ok(xml.includes('<PictureDecoration name="Иконка"'), xml);
    assert.ok(xml.includes('<xr:Ref>CommonPicture.Иконка</xr:Ref>'), xml);
    assert.ok(xml.includes('<Representation>Picture</Representation>'), xml);
    assert.ok(xml.includes('<Attribute name="БезТипа" id="3">'), xml);
    assert.ok(xml.includes('\t\t\t<Type/>\n\t\t</Attribute>\n\t</Attributes>'), xml);

    assert.ok(xml.includes('<xr:Ref>StdPicture.Print</xr:Ref>'), xml);
    assert.ok(xml.includes('<xr:Ref>CommonPicture.Логотип</xr:Ref>'), xml);
    assert.ok(xml.includes('<xr:Ref>СтандартнаяКартинка</xr:Ref>'), xml);
    assert.ok(xml.includes('<xr:Ref>CommonPicture.Меню</xr:Ref>'), xml);
    assert.ok(xml.includes('<Popup name="Меню"'), xml);
    assert.ok(!xml.includes('<PictureDecoration name="Меню"'), xml);
    assert.ok(xml.includes(
      '\t\t\t<Settings xsi:type="DynamicList">\n'
      + '\t\t\t\t<ManualQuery>true</ManualQuery>\n'
      + '\t\t\t\t<DynamicDataRead>false</DynamicDataRead>\n'
      + '\t\t\t\t<MainTable>ExternalDataSource.Магазин.Table.Заказы</MainTable>\n'
      + '\t\t\t\t<ListSettings/>\n'
      + '\t\t\t</Settings>\n'), xml);
    assert.ok(xml.includes(
      '\t\t\t<Settings xsi:type="DynamicList">\n'
      + '\t\t\t\t<ManualQuery>false</ManualQuery>\n'
      + '\t\t\t\t<DynamicDataRead>false</DynamicDataRead>\n'
      + '\t\t\t\t<ListSettings/>\n'
      + '\t\t\t</Settings>\n'), xml);
    const events = /\t<Events>\n([\s\S]*?)\t<\/Events>/.exec(xml)?.[1] ?? '';
    assert.deepStrictEqual(
      [...events.matchAll(/<Event name="([^"]+)"/g)].map((m) => m[1]),
      ['OnOpen', 'OnCreateAtServer', 'НеизвестноеСобытие1', 'НеизвестноеСобытие2']);
    assert.ok(xml.indexOf('<WindowOpeningMode>') < xml.indexOf('<Constructor>'), xml);
    assert.ok(xml.indexOf('<Constructor>') < xml.indexOf('<HasOwnProperty>'), xml);

    const legacyAttr = buildAttributeXml({
      name: 'Список', type: 'DynamicList',
      settings: { mainTable: 'Справочник.Контрагенты', manualQuery: false, dynamicDataRead: true },
    }, '\t', 1);
    assert.ok(legacyAttr.includes(
      '\t\t<Settings xsi:type="DynamicList">\n'
      + '\t\t\t<ManualQuery>false</ManualQuery>\n'
      + '\t\t\t<DynamicDataRead>true</DynamicDataRead>\n'
      + '\t\t\t<MainTable>Catalog.Контрагенты</MainTable>\n'
      + '\t\t\t<ListSettings/>\n'
      + '\t\t</Settings>'), legacyAttr);
  });

  test('главный реквизит: UseForFoldersAndItems только для CatalogObject и не перетирает явное свойство', () => {
    const nonCatalog = buildFormXmlFromDefinition({
      attributes: [
        { name: 'Данные', type: 'DynamicList', main: true },
        { name: 'БезТипа', main: true },
      ],
    }, '2.20');
    assert.ok(!nonCatalog.includes('<UseForFoldersAndItems>'), nonCatalog);

    const explicit = buildFormXmlFromDefinition({
      properties: { useForFoldersAndItems: 'FoldersAndItems' },
      attributes: [{ name: 'Объект', type: 'CatalogObject.Контрагенты', main: true }],
    }, '2.20');
    assert.ok(explicit.includes('<UseForFoldersAndItems>FoldersAndItems</UseForFoldersAndItems>'), explicit);
    assert.ok(!explicit.includes('<UseForFoldersAndItems>Items</UseForFoldersAndItems>'), explicit);
  });

  test('withCollectedWarnings собирает предупреждения и изолирует WARN_SINK между вызовами', () => {
    // WARN_SINK — module-синглтон; при дроблении FormBuilders.ts на builders/*
    // он переедет в общий модуль, поэтому его поведение фиксируется отдельно:
    // (1) вызов внутри withCollectedWarnings собирает [WARN]/[INFO]-сообщения
    //     из разных источников (неизвестное событие формы, авто-вывод главного
    //     реквизита, нераспознанный тип атрибута);
    // (2) вне обёртки функция не падает и не накапливает предупреждения молча
    //     (WARN_SINK.warnings восстанавливается в null через finally).
    const definitionWithWarnings: FormDefinition = {
      events: { НеизвестноеСобытие: 'Обработчик' },
      attributes: [
        { name: 'А1', type: 'object-like' },
        { name: 'А2', type: 'CatalogObject.Тест' },
      ],
    };

    const { result, warnings } = withCollectedWarnings(() =>
      buildFormXmlFromDefinition(definitionWithWarnings, '2.21')
    );

    assert.deepStrictEqual(warnings, [
      '[INFO] Inferred main attribute: А2 (CatalogObject.Тест)',
      "[WARN] Unknown form event 'НеизвестноеСобытие'. Known: OnCreateAtServer, OnOpen, BeforeClose, OnClose, NotificationProcessing, ChoiceProcessing, OnReadAtServer, AfterWriteAtServer, BeforeWriteAtServer, AfterWrite, BeforeWrite, OnWriteAtServer, FillCheckProcessingAtServer, OnLoadDataFromSettingsAtServer, BeforeLoadDataFromSettingsAtServer, OnSaveDataInSettingsAtServer, ExternalEvent, OnReopen, Opening",
      "WARNING: Unrecognized bare type 'object-like' — will be emitted without namespace prefix",
    ]);
    // Результат генерации не зависит от того, собираются предупреждения или нет.
    assert.ok(result.includes('<Event name="НеизвестноеСобытие">Обработчик</Event>'));

    // Повторный вызов ВНЕ withCollectedWarnings не должен ни падать, ни
    // «утекать» предупреждениями из предыдущего вызова — WARN_SINK.warnings
    // должен быть null (see finally в withCollectedWarnings), warn() — no-op.
    const plainResult = buildFormXmlFromDefinition(definitionWithWarnings, '2.21');
    assert.strictEqual(plainResult, result, 'вызов вне обёртки должен давать идентичный XML');

    // Проверка изоляции между двумя последовательными вызовами withCollectedWarnings:
    // второй набор предупреждений не должен содержать данных первого вызова.
    const { warnings: warnings2 } = withCollectedWarnings(() => buildFormXmlFromDefinition({}, '2.21'));
    assert.deepStrictEqual(warnings2, [], 'форма без предупреждений не должна наследовать warnings предыдущего вызова');
  });
});
