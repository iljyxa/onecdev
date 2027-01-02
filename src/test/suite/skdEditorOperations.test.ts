import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataCompositionSchemaService, type SkdEditOperation } from '../../infra/xml/DataCompositionSchemaService';
import { EXAMPLE_GENERATIONS, skipWithoutCorpus } from './support/corpus';

const BASE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcscom="http://v8.1c.ru/8.1/data-composition-system/common" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
\t<dataSource>
\t\t<name>Источник</name>
\t\t<dataSourceType>Local</dataSourceType>
\t</dataSource>
\t<dataSet xsi:type="DataSetQuery">
\t\t<name>Набор</name>
\t\t<field xsi:type="DataSetFieldField">
\t\t\t<dataPath>Поле1</dataPath>
\t\t\t<field>Поле1</field>
\t\t\t<title xsi:type="v8:LocalStringType">
\t\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Заголовок</v8:content></v8:item>
\t\t\t</title>
\t\t\t<role><dcscom:dimension>true</dcscom:dimension></role>
\t\t\t<useRestriction>
\t\t\t\t<field>true</field>
\t\t\t</useRestriction>
\t\t\t<valueType>
\t\t\t\t<v8:Type>xs:string</v8:Type>
\t\t\t\t<v8:Type>xs:decimal</v8:Type>
\t\t\t</valueType>
\t\t\t<unknownField>keep</unknownField>
\t\t</field>
\t\t<field xsi:type="DataSetFieldField">
\t\t\t<dataPath>Поле2</dataPath>
\t\t\t<field>Поле2</field>
\t\t</field>
\t\t<dataSource>Источник</dataSource>
\t\t<query>ВЫБРАТЬ 1</query>
\t</dataSet>
\t<calculatedField>
\t\t<dataPath>Вычисл</dataPath>
\t\t<expression>1 + 1</expression>
\t\t<title xsi:type="v8:LocalStringType">
\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Вычисл</v8:content></v8:item>
\t\t</title>
\t\t<valueType><v8:Type>xs:decimal</v8:Type></valueType>
\t\t<unknownCalc>keep</unknownCalc>
\t</calculatedField>
\t<totalField>
\t\t<dataPath>Поле1</dataPath>
\t\t<expression>Сумма(Поле1)</expression>
\t\t<unknownTotal>keep</unknownTotal>
\t</totalField>
\t<parameter>
\t\t<name>Параметр1</name>
\t\t<title xsi:type="v8:LocalStringType">
\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Параметр 1</v8:content></v8:item>
\t\t</title>
\t\t<valueType><v8:Type>xs:boolean</v8:Type></valueType>
\t\t<value xsi:type="xs:boolean">false</value>
\t\t<useRestriction>false</useRestriction>
\t\t<use>Always</use>
\t\t<unknownParam>keep</unknownParam>
\t</parameter>
\t<parameter>
\t\t<name>Параметр2</name>
\t\t<title xsi:type="v8:LocalStringType">
\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Параметр 2</v8:content></v8:item>
\t\t</title>
\t\t<valueType><v8:Type>xs:string</v8:Type></valueType>
\t</parameter>
\t<template>
\t\t<name>Макет1</name>
\t\t<title xsi:type="v8:LocalStringType">
\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Макет 1</v8:content></v8:item>
\t\t</title>
\t\t<unknownTemplate>keep</unknownTemplate>
\t</template>
\t<settingsVariant>
\t\t<dcsset:name>Основной</dcsset:name>
\t\t<dcsset:presentation xsi:type="xs:string">Основной</dcsset:presentation>
\t\t<dcsset:settings>
\t\t\t<dcsset:selection>
\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemAuto"/>
\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemField">
\t\t\t\t\t<dcsset:field>Поле1</dcsset:field>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:selection>
\t\t\t<dcsset:filter>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t<dcsset:use>false</dcsset:use>
\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>
\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>
\t\t\t\t\t<dcsset:right xsi:type="xs:string">Старое</dcsset:right>
\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле2</dcsset:left>
\t\t\t\t\t<dcsset:comparisonType>Filled</dcsset:comparisonType>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:filter>
\t\t\t<dcsset:dataParameters>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:use>false</dcscor:use>
\t\t\t\t\t<dcscor:parameter>Параметр1</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:type="xs:boolean">false</dcscor:value>
\t\t\t\t\t<dcsset:userSettingID>id-1</dcsset:userSettingID>
\t\t\t\t</dcscor:item>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:parameter>Параметр2</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:nil="true"/>
\t\t\t\t</dcscor:item>
\t\t\t</dcsset:dataParameters>
\t\t\t<dcsset:order>
\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemAuto"/>
\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemField">
\t\t\t\t\t<dcsset:field>Поле1</dcsset:field>
\t\t\t\t\t<dcsset:orderType>Desc</dcsset:orderType>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:order>
\t\t\t<dcsset:conditionalAppearance>
\t\t\t\t<dcsset:item>
\t\t\t\t\t<dcsset:selection>
\t\t\t\t\t\t<dcsset:item><dcsset:field>Поле1</dcsset:field></dcsset:item>
\t\t\t\t\t</dcsset:selection>
\t\t\t\t\t<dcsset:filter>
\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>
\t\t\t\t\t\t\t<dcsset:comparisonType>Greater</dcsset:comparisonType>
\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">0</dcsset:right>
\t\t\t\t\t\t</dcsset:item>
\t\t\t\t\t</dcsset:filter>
\t\t\t\t\t<dcsset:appearance>
\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t\t\t<dcscor:parameter>Цвет</dcscor:parameter>
\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>
\t\t\t\t\t\t</dcscor:item>
\t\t\t\t\t</dcsset:appearance>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item>
\t\t\t\t\t<dcsset:selection/>
\t\t\t\t\t<dcsset:filter/>
\t\t\t\t\t<dcsset:appearance>
\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t\t\t<dcscor:parameter>Фон</dcscor:parameter>
\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Blue</dcscor:value>
\t\t\t\t\t\t</dcscor:item>
\t\t\t\t\t</dcsset:appearance>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:conditionalAppearance>
\t\t\t<dcsset:outputParameters>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:parameter>Заголовок</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:type="v8:LocalStringType">
\t\t\t\t\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Отчёт</v8:content></v8:item>
\t\t\t\t\t</dcscor:value>
\t\t\t\t</dcscor:item>
\t\t\t</dcsset:outputParameters>
\t\t\t<dcsset:item xsi:type="dcsset:StructureItemGroup">
\t\t\t\t<dcsset:groupItems>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:GroupItemField">
\t\t\t\t\t\t<dcsset:field>Поле1</dcsset:field>
\t\t\t\t\t</dcsset:item>
\t\t\t\t</dcsset:groupItems>
\t\t\t\t<dcsset:selection>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemAuto"/>
\t\t\t\t</dcsset:selection>
\t\t\t</dcsset:item>
\t\t</dcsset:settings>
\t</settingsVariant>
\t<settingsVariant>
\t\t<dcsset:name>Второй</dcsset:name>
\t\t<dcsset:presentation xsi:type="xs:string">Второй</dcsset:presentation>
\t\t<dcsset:settings/>
\t</settingsVariant>
\t<settingsVariant>
\t\t<dcsset:name>БезПрезентации</dcsset:name>
\t\t<dcsset:settings/>
\t</settingsVariant>
</DataCompositionSchema>`;

const service = new DataCompositionSchemaService();

function apply(
  xml: string,
  operation: SkdEditOperation,
  value: string,
  extra: { dataSet?: string; variant?: string; index?: number } = {}
): { xml: string; changed: boolean; warnings: readonly string[] } {
  const result = service.applyEditToXml(xml, {
    templatePath: 'Template.xml',
    operation,
    value,
    ...(extra.dataSet === undefined ? {} : { dataSet: extra.dataSet }),
    ...(extra.variant === undefined ? {} : { variant: extra.variant }),
    ...(extra.index === undefined ? {} : { index: extra.index }),
  });
  return { xml: result.xml, changed: result.changed, warnings: result.warnings };
}

function replaceOnce(text: string, search: string | RegExp, replacement: string): string {
  if (typeof search === 'string') {
    const at = text.indexOf(search);
    assert.ok(at >= 0, `нет фрагмента: ${search}`);
    return text.slice(0, at) + replacement + text.slice(at + search.length);
  }
  assert.match(text, search);
  return text.replace(search, replacement);
}

function blockAround(xml: string, openTag: string, marker: string): string {
  const markerIndex = xml.indexOf(marker);
  const open = xml.lastIndexOf(`<${openTag}`, markerIndex);
  const tagPattern = new RegExp(`<${openTag}\\b[^>]*?(/?)>|</${openTag}>`, 'g');
  tagPattern.lastIndex = open;
  let depth = 0;
  for (let match = tagPattern.exec(xml); match; match = tagPattern.exec(xml)) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return xml.slice(open, match.index + match[0].length);
      }
    } else if (match[1] !== '/') {
      depth += 1;
    }
  }
  return xml.slice(open);
}

suite('Визуальный редактор СКД: операции и сервис (#431)', () => {
  test('applyEditToXml: неизвестные узлы сохраняются, ошибки операции и формата отбиваются', () => {
    const result = apply(BASE_XML, 'update-field', 'Поле1 [Новый заголовок]: xs:string @dimension #noField', { dataSet: 'Набор' });
    assert.strictEqual(result.changed, true);
    assert.match(result.xml, /<v8:content>Новый заголовок<\/v8:content>/);
    assert.match(result.xml, /<v8:Type>xs:string<\/v8:Type>\n\t\t\t\t<v8:Type>xs:decimal<\/v8:Type>/);
    assert.match(result.xml, /<unknownField>keep<\/unknownField>/);
    assert.match(result.xml, /<unknownParam>keep<\/unknownParam>/);
    assert.match(result.xml, /<unknownTemplate>keep<\/unknownTemplate>/);
    assert.throws(
      () => service.applyEditToXml(BASE_XML, { templatePath: 'x', operation: 'bad-op' as SkdEditOperation, value: 'x' }),
      /operation/
    );
    assert.throws(
      () => service.applyEditToXml(BASE_XML, { templatePath: 'x', operation: 'rename-parameter', value: 'плохо' }),
      /ожидается формат/
    );
    // Пустой value допустим у clear-операций — ветка пустого batch.
    const noChange = apply(BASE_XML, 'clear-filter', '', { variant: 'БезПрезентации' });
    assert.strictEqual(noChange.changed, false);
  });

  test('update-field: изменение и очистка атрибутов, предупреждения', () => {
    const titleChanged = apply(BASE_XML, 'update-field', 'Поле1 [Заголовок2]: xs:string @dimension #noField', { dataSet: 'Набор' });
    assert.match(titleChanged.xml, /Заголовок2/);
    assert.ok(titleChanged.xml.includes('<unknownField>keep</unknownField>'));
    assert.strictEqual(titleChanged.warnings.length, 0);

    const roleChanged = apply(titleChanged.xml, 'update-field', 'Поле1 [Заголовок2]: xs:string @resource #noGroup', { dataSet: 'Набор' });
    assert.match(roleChanged.xml, /<dcscom:resource>true<\/dcscom:resource>/);
    assert.match(roleChanged.xml, /<group>true<\/group>/);

    const typeChanged = apply(roleChanged.xml, 'update-field', 'Поле1 [Заголовок2]: decimal(10,2) @resource #noGroup', { dataSet: 'Набор' });
    assert.match(typeChanged.xml, /<v8:Type>xs:decimal<\/v8:Type>/);
    assert.match(typeChanged.xml, /<v8:Digits>10<\/v8:Digits>/);

    const cleared = apply(typeChanged.xml, 'update-field', 'Поле1', { dataSet: 'Набор' });
    const clearedField = blockAround(cleared.xml, 'field', '<dataPath>Поле1</dataPath>');
    assert.ok(!clearedField.includes('<title'));
    assert.ok(!clearedField.includes('<valueType>'));
    assert.ok(!clearedField.includes('<role>'));
    assert.ok(!clearedField.includes('<useRestriction>'));
    assert.ok(clearedField.includes('<unknownField>keep</unknownField>'));

    const second = apply(cleared.xml, 'update-field', 'Поле2 [Второй]', { dataSet: 'Набор' });
    assert.match(second.xml, /<dataPath>Поле2<\/dataPath>\n\t\t\t<field>Поле2<\/field>\n\t\t\t<title/);

    assert.deepStrictEqual(apply(BASE_XML, 'update-field', ' [Пусто]', { dataSet: 'Набор' }).warnings, ['update-field ожидает имя поля.']);
    assert.deepStrictEqual(apply(BASE_XML, 'update-field', 'Поле1', { dataSet: 'Нет' }).warnings, ['update-field: набор данных не найден: Нет.']);
    assert.deepStrictEqual(apply(BASE_XML, 'update-field', 'НетПоля').warnings, ['update-field: поле не найдено: НетПоля.']);
    const noDataSet = apply(BASE_XML, 'update-field', 'Поле1 [БезНабора]');
    assert.match(noDataSet.xml, /БезНабора/);
  });

  test('update-calculated-field и update-total: изменение на месте и предупреждения', () => {
    const calc = apply(BASE_XML, 'update-calculated-field', 'Вычисл [Новое]: decimal(10,2) = 2 + 2 #noFilter');
    assert.match(calc.xml, /<expression>2 \+ 2<\/expression>/);
    assert.match(calc.xml, /Новое/);
    assert.match(calc.xml, /<condition>true<\/condition>/);
    assert.match(calc.xml, /<v8:Digits>10<\/v8:Digits>/);
    assert.ok(calc.xml.includes('<unknownCalc>keep</unknownCalc>'));

    const calcClear = apply(calc.xml, 'update-calculated-field', 'Вычисл = 2 + 2');
    const calcBlock = blockAround(calcClear.xml, 'calculatedField', '<dataPath>Вычисл</dataPath>');
    assert.ok(!calcBlock.includes('<title'));
    assert.ok(!calcBlock.includes('<useRestriction>'));
    assert.ok(!calcBlock.includes('<valueType>'));

    const calcSame = apply(calcClear.xml, 'update-calculated-field', 'Вычисл = 2 + 2');
    assert.strictEqual(calcSame.changed, false);

    assert.deepStrictEqual(apply(BASE_XML, 'update-calculated-field', '= 1').warnings, ['update-calculated-field ожидает имя поля.']);
    assert.deepStrictEqual(apply(BASE_XML, 'update-calculated-field', 'Нет = 1').warnings, ['update-calculated-field: вычисляемое поле не найдено: Нет.']);

    const total = apply(BASE_XML, 'update-total', 'Поле1: Сумма(Поле2)');
    assert.match(total.xml, /<expression>Сумма\(Поле2\)<\/expression>/);
    assert.ok(total.xml.includes('<unknownTotal>keep</unknownTotal>'));
    const totalAuto = apply(BASE_XML, 'update-total', 'Поле1');
    assert.match(totalAuto.xml, /<expression>Сумма\(Поле1\)<\/expression>/);
    const totalShort = apply(BASE_XML, 'update-total', 'Поле1: Максимум');
    assert.match(totalShort.xml, /<expression>Максимум\(Поле1\)<\/expression>/);
    const totalSame = apply(BASE_XML, 'update-total', 'Поле1: Сумма(Поле1)');
    assert.strictEqual(totalSame.changed, false);
    assert.deepStrictEqual(apply(BASE_XML, 'update-total', ': Сумма').warnings, ['update-total ожидает имя ресурса.']);
    assert.deepStrictEqual(apply(BASE_XML, 'update-total', 'НетПоля: Сумма').warnings, ['update-total: ресурс не найден: НетПоля.']);
  });

  test('update-parameter: все флаги, значение с сохранением xsi:type и unknown-узлов', () => {
    const flags = apply(BASE_XML, 'update-parameter', 'Параметр1 [Параметр 1 изм]: xs:boolean = true @hidden @list @denyIncomplete @use(Always)');
    assert.match(flags.xml, /Параметр 1 изм/);
    assert.match(flags.xml, /<value xsi:type="xs:boolean">true<\/value>/);
    assert.match(flags.xml, /<availableAsField>false<\/availableAsField>/);
    assert.match(flags.xml, /<valueListAllowed>true<\/valueListAllowed>/);
    assert.match(flags.xml, /<denyIncompleteValues>true<\/denyIncompleteValues>/);
    assert.ok(flags.xml.includes('<useRestriction>false</useRestriction>'));
    assert.ok(flags.xml.includes('<unknownParam>keep</unknownParam>'));

    const cleared = apply(flags.xml, 'update-parameter', 'Параметр1 = ');
    const clearedParam = blockAround(cleared.xml, 'parameter', '<name>Параметр1</name>');
    assert.ok(!clearedParam.includes('<title'));
    assert.ok(!clearedParam.includes('<valueType>'));
    assert.ok(!clearedParam.includes('<availableAsField>'));
    assert.ok(!clearedParam.includes('<valueListAllowed>'));
    assert.ok(!clearedParam.includes('<denyIncompleteValues>'));
    assert.ok(!clearedParam.includes('<use>'));
    assert.ok(!clearedParam.includes('xsi:type="xs:boolean"'));
    assert.ok(clearedParam.includes('<unknownParam>keep</unknownParam>'));

    const unchanged = apply(BASE_XML, 'update-parameter', 'Параметр1 [Параметр 1]: xs:boolean = false @use(Always)');
    assert.strictEqual(unchanged.changed, false);

    const addedValue = apply(BASE_XML, 'update-parameter', 'Параметр2 = Текст @use(Always)');
    assert.match(addedValue.xml, /<value>Текст<\/value>/);
    assert.match(addedValue.xml, /<use>Always<\/use>/);

    const replacedSelfClosing = apply(
      BASE_XML.replace('<dcscor:value xsi:nil="true"/>', '<dcscor:value xsi:nil="true"/>'),
      'update-parameter',
      'Параметр1 = 42'
    );
    assert.match(replacedSelfClosing.xml, /<value xsi:type="xs:boolean">42<\/value>/);

    const nilValueBlock = BASE_XML.replace('<value xsi:type="xs:boolean">false</value>', '<value xsi:nil="true"/>');
    const expanded = apply(nilValueBlock, 'update-parameter', 'Параметр1 = Да');
    assert.match(expanded.xml, /<value>Да<\/value>/);

    assert.deepStrictEqual(apply(BASE_XML, 'update-parameter', ': string').warnings, ['update-parameter ожидает имя параметра.']);
    assert.deepStrictEqual(apply(BASE_XML, 'update-parameter', 'Нет: string').warnings, ['update-parameter: параметр не найден: Нет.']);
  });

  test('update-filter: хирургическая правка сохраняет viewMode и userSettingID', () => {
    const changed = apply(BASE_XML, 'update-filter', 'Поле2 <> Новое @user', { variant: 'Основной', index: 0 });
    assert.match(changed.xml, /<dcsset:left xsi:type="dcscor:Field">Поле2<\/dcsset:left>/);
    assert.match(changed.xml, /<dcsset:comparisonType>NotEqual<\/dcsset:comparisonType>/);
    assert.match(changed.xml, /<dcsset:right xsi:type="xs:string">Новое<\/dcsset:right>/);
    assert.ok(!changed.xml.includes('<dcsset:use>'));
    assert.match(changed.xml, /<dcsset:viewMode>Inaccessible<\/dcsset:viewMode>/);
    assert.match(changed.xml, /<dcsset:userSettingID>/);

    const useOn = apply(BASE_XML, 'update-filter', 'Поле1 = Новое', { variant: 'Основной', index: 0 });
    assert.ok(!useOn.xml.includes('<dcsset:use>false</dcsset:use>'));
    assert.ok(!useOn.xml.includes('<dcsset:use>true</dcsset:use>'));

    const noRight = apply(BASE_XML, 'update-filter', 'Поле1 = ', { variant: 'Основной', index: 0 });
    assert.strictEqual((noRight.xml.match(/<dcsset:right/g) ?? []).length, 1);

    const insertedRight = apply(BASE_XML, 'update-filter', 'Поле2 = Значение', { variant: 'Основной', index: 1 });
    assert.match(insertedRight.xml, /<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t*\t*<dcsset:left xsi:type="dcscor:Field">Поле2<\/dcsset:left>\n\t*\t*<dcsset:comparisonType>Equal<\/dcsset:comparisonType>\n\t*\t*<dcsset:right xsi:type="xs:string">Значение<\/dcsset:right>/);

    const foundByField = apply(BASE_XML, 'update-filter', 'Поле2 = Авто', { variant: 'Основной' });
    assert.match(foundByField.xml, /Авто/);

    const appended = apply(BASE_XML, 'update-filter', 'НовоеПоле = 1', { variant: 'Основной' });
    assert.match(appended.xml, /<dcsset:field>НовоеПоле<\/dcsset:field>|<dcsset:left xsi:type="dcscor:Field">НовоеПоле<\/dcsset:left>/);

    const missingSection = apply(BASE_XML, 'update-filter', 'Поле = 1', { variant: 'Второй' });
    assert.match(missingSection.xml, /<dcsset:filter>/);

    const missingIndex = apply(BASE_XML, 'update-filter', 'Поле = 1', { variant: 'Второй', index: 0 });
    assert.strictEqual(missingIndex.changed, false);

    const groupFallback = apply(
      BASE_XML.replace(
        '<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false</dcsset:use>',
        '<dcsset:item xsi:type="dcsset:FilterItemGroup"><dcsset:groupType>AndGroup</dcsset:groupType></dcsset:item>\n\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false</dcsset:use>'
      ),
      'update-filter',
      'Поле1 = 1',
      { variant: 'Основной', index: 0 }
    );
    assert.ok(!groupFallback.xml.includes('<dcsset:groupType>AndGroup</dcsset:groupType>'));
    assert.match(groupFallback.xml, /<dcsset:comparisonType>Equal<\/dcsset:comparisonType>/);

    const noType = apply(
      BASE_XML.replace('<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false</dcsset:use>', '<dcsset:item>\n\t\t\t\t\t<dcsset:use>false</dcsset:use>'),
      'update-filter',
      'Поле1 = 1',
      { variant: 'Основной', index: 0 }
    );
    assert.match(noType.xml, /<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>/);

    const noComparison = apply(
      BASE_XML.replace('<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false</dcsset:use>\n\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>\n\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>', '<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false</dcsset:use>\n\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>'),
      'update-filter',
      'Поле1 = 1',
      { variant: 'Основной', index: 0 }
    );
    assert.match(noComparison.xml, /<dcsset:comparisonType>Equal<\/dcsset:comparisonType>/);

    const singleLine = apply(
      BASE_XML.replace(
        /<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t\t\t\t\t<dcsset:use>false<\/dcsset:use>\n\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t\t\t\t\t<dcsset:comparisonType>Equal<\/dcsset:comparisonType>\n\t\t\t\t\t<dcsset:right xsi:type="xs:string">Старое<\/dcsset:right>\n\t\t\t\t\t<dcsset:viewMode>Inaccessible<\/dcsset:viewMode>\n\t\t\t\t<\/dcsset:item>/,
        '<dcsset:item xsi:type="dcsset:FilterItemComparison"><dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left><dcsset:comparisonType>Equal</dcsset:comparisonType></dcsset:item>'
      ),
      'update-filter',
      'Поле1 = 2',
      { variant: 'Основной', index: 0 }
    );
    assert.match(singleLine.xml, /<dcsset:right xsi:type="xs:decimal">2<\/dcsset:right>/);

    const same = apply(BASE_XML, 'update-filter', 'Поле1 = Старое @off', { variant: 'Основной', index: 0 });
    assert.strictEqual(same.changed, false);
    const useOff = apply(BASE_XML, 'update-filter', 'Поле1 = Другое @off', { variant: 'Основной', index: 0 });
    assert.match(useOff.xml, /<dcsset:use>false<\/dcsset:use>/);
  });

  test('modify-order/remove-order и modify/remove-filter с индексом', () => {
    const modified = apply(BASE_XML, 'modify-order', 'Поле2 desc', { variant: 'Основной', index: 0 });
    assert.match(modified.xml, /<dcsset:field>Поле2<\/dcsset:field>\n\t*\t*<dcsset:orderType>Desc<\/dcsset:orderType>/);
    const auto = apply(BASE_XML, 'modify-order', 'Auto', { variant: 'Основной' });
    assert.match(auto.xml, /OrderItemAuto/);
    const missingOrderSection = apply(BASE_XML, 'modify-order', 'Поле = 1', { variant: 'Второй', index: 0 });
    assert.match(missingOrderSection.xml, /<dcsset:order>/);

    const removeByIndex = apply(BASE_XML, 'remove-order', '_', { variant: 'Основной', index: 0 });
    assert.match(removeByIndex.xml, /OrderItemField/);
    assert.ok(!removeByIndex.xml.includes('OrderItemAuto'));
    const removeByValue = apply(BASE_XML, 'remove-order', 'Поле1 desc', { variant: 'Основной' });
    assert.ok(!removeByValue.xml.includes('OrderItemField'));
    assert.match(removeByValue.xml, /OrderItemAuto/);
    const removeAuto = apply(BASE_XML, 'remove-order', 'Auto', { variant: 'Основной' });
    assert.ok(!removeAuto.xml.includes('OrderItemAuto'));
    const removeMissingSection = apply(BASE_XML, 'remove-order', 'Auto', { variant: 'Второй', index: 0 });
    assert.strictEqual(removeMissingSection.changed, false);
    const removeOutOfRange = apply(BASE_XML, 'remove-order', 'Auto', { variant: 'Основной', index: 99 });
    assert.strictEqual(removeOutOfRange.changed, false);
    const removeNoMatch = apply(BASE_XML, 'remove-order', 'Нет');
    assert.strictEqual(removeNoMatch.changed, false);

    const modifyFilterByIndex = apply(BASE_XML, 'modify-filter', 'Поле1 = Индекс', { variant: 'Основной', index: 0 });
    assert.match(modifyFilterByIndex.xml, /<dcsset:right xsi:type="xs:string">Индекс<\/dcsset:right>/);
    const removeFilterByIndex = apply(BASE_XML, 'remove-filter', '_', { variant: 'Основной', index: 0 });
    assert.strictEqual((removeFilterByIndex.xml.match(/Поле1<\/dcsset:left>/g) ?? []).length, 1);
    assert.match(removeFilterByIndex.xml, /Поле2<\/dcsset:left>/);
  });

  test('selection/dataParameter/outputParameter/appearance: удаление и изменение', () => {
    const removeSelectionIndex = apply(BASE_XML, 'remove-selection', '_', { variant: 'Основной', index: 0 });
    assert.strictEqual((removeSelectionIndex.xml.match(/SelectedItemAuto/g) ?? []).length, 1);
    const removeSelectionAuto = apply(BASE_XML, 'remove-selection', 'Auto', { variant: 'Основной' });
    assert.strictEqual((removeSelectionAuto.xml.match(/SelectedItemAuto/g) ?? []).length, 1);
    const removeSelectionField = apply(BASE_XML, 'remove-selection', 'Поле1', { variant: 'Основной' });
    assert.ok(!removeSelectionField.xml.includes('SelectedItemField'));
    const removeSelectionMissing = apply(BASE_XML, 'remove-selection', 'Нет');
    assert.strictEqual(removeSelectionMissing.changed, false);
    const removeSelectionNoSection = apply(BASE_XML, 'remove-selection', 'Auto', { variant: 'Второй', index: 0 });
    assert.strictEqual(removeSelectionNoSection.changed, false);

    const removeDataParamByIndex = apply(BASE_XML, 'remove-dataParameter', '_', { variant: 'Основной', index: 0 });
    assert.ok(!removeDataParamByIndex.xml.includes('<dcscor:parameter>Параметр1</dcscor:parameter>'));
    assert.match(removeDataParamByIndex.xml, /Параметр2/);
    const removeDataParamByName = apply(BASE_XML, 'remove-dataParameter', 'Параметр2', { variant: 'Основной' });
    assert.ok(!removeDataParamByName.xml.includes('<dcscor:parameter>Параметр2</dcscor:parameter>'));
    assert.match(removeDataParamByName.xml, /<dcscor:parameter>Параметр1<\/dcscor:parameter>/);
    const removeDataParamMissing = apply(BASE_XML, 'remove-dataParameter', 'Нет');
    assert.strictEqual(removeDataParamMissing.changed, false);
    const removeDataParamOutOfRange = apply(BASE_XML, 'remove-dataParameter', 'Нет', { variant: 'Основной', index: 99 });
    assert.strictEqual(removeDataParamOutOfRange.changed, false);

    const removeOutputByIndex = apply(BASE_XML, 'remove-outputParameter', '_', { variant: 'Основной', index: 0 });
    assert.ok(!removeOutputByIndex.xml.includes('<dcsset:outputParameters>'));
    const removeOutputByName = apply(BASE_XML, 'remove-outputParameter', 'Заголовок', { variant: 'Основной' });
    assert.ok(!removeOutputByName.xml.includes('<dcsset:outputParameters>'));
    const removeOutputMissing = apply(BASE_XML, 'remove-outputParameter', 'Нет');
    assert.strictEqual(removeOutputMissing.changed, false);

    const modifyAppearance = apply(
      BASE_XML,
      'modify-conditionalAppearance',
      'Цвет = web:Green when Поле1 < 10 for Поле1, Поле2',
      { variant: 'Основной', index: 0 }
    );
    assert.match(modifyAppearance.xml, /<dcscor:parameter>Цвет<\/dcscor:parameter>/);
    assert.match(modifyAppearance.xml, /green|Green/i);
    assert.match(modifyAppearance.xml, /<dcsset:field>Поле2<\/dcsset:field>/);
    const modifyAppearanceByParam = apply(BASE_XML, 'modify-conditionalAppearance', 'Фон = web:White', { variant: 'Основной' });
    assert.match(modifyAppearanceByParam.xml, /<dcscor:parameter>Фон<\/dcscor:parameter>/);
    const modifyAppearanceNew = apply(BASE_XML, 'modify-conditionalAppearance', 'Шрифт = win:Black', { variant: 'Второй' });
    assert.match(modifyAppearanceNew.xml, /Шрифт/);

    const removeAppearanceByIndex = apply(BASE_XML, 'remove-conditionalAppearance', '_', { variant: 'Основной', index: 0 });
    assert.ok(!removeAppearanceByIndex.xml.includes('<dcscor:parameter>Цвет</dcscor:parameter>'));
    assert.match(removeAppearanceByIndex.xml, /Фон/);
    const removeAppearanceByParam = apply(BASE_XML, 'remove-conditionalAppearance', 'Фон', { variant: 'Основной' });
    assert.ok(!removeAppearanceByParam.xml.includes('<dcscor:parameter>Фон</dcscor:parameter>'));
    const removeAppearanceMissing = apply(BASE_XML, 'remove-conditionalAppearance', 'Нет');
    assert.strictEqual(removeAppearanceMissing.changed, false);
  });

  test('варианты: modify-variant, remove-variant, add/remove-template', () => {
    const renamed = apply(BASE_XML, 'modify-variant', 'Основной2 [Новый заголовок]', { variant: 'Основной' });
    assert.match(renamed.xml, /<dcsset:name>Основной2<\/dcsset:name>/);
    assert.match(renamed.xml, /<v8:content>Новый заголовок<\/v8:content>/);
    const sameVariant = apply(BASE_XML, 'modify-variant', 'Основной [Основной]', { variant: 'Основной' });
    assert.strictEqual(sameVariant.changed, false);
    const noPresentation = apply(BASE_XML, 'modify-variant', 'БезПрезентации2', { variant: 'БезПрезентации' });
    assert.match(noPresentation.xml, /<dcsset:name>БезПрезентации2<\/dcsset:name>/);
    const missingVariant = apply(BASE_XML, 'modify-variant', 'X', { variant: 'Нет' });
    assert.deepStrictEqual(missingVariant.warnings, ['Вариант настроек не найден: Нет.']);
    const firstVariant = apply(BASE_XML, 'modify-variant', 'Первый [Первый]');
    assert.match(firstVariant.xml, /<dcsset:name>Первый<\/dcsset:name>/);
    const noName = apply(
      BASE_XML.replace('<dcsset:name>Основной</dcsset:name>', ''),
      'modify-variant',
      'Любое'
    );
    assert.strictEqual(noName.changed, false);
    const mlPresentation = apply(
      BASE_XML.replace('<dcsset:presentation xsi:type="xs:string">Основной</dcsset:presentation>', '<dcsset:presentation xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Основной</v8:content></v8:item></dcsset:presentation>'),
      'modify-variant',
      'Основной [Изменённый]',
      { variant: 'Основной' }
    );
    assert.match(mlPresentation.xml, /<v8:content>Изменённый<\/v8:content>/);

    const removedVariant = apply(BASE_XML, 'remove-variant', 'Второй');
    assert.ok(!removedVariant.xml.includes('<dcsset:name>Второй</dcsset:name>'));
    assert.deepStrictEqual(apply(BASE_XML, 'remove-variant', 'Нет').warnings, ['Вариант настроек не найден: Нет.']);

    const addedTemplate = apply(BASE_XML, 'add-template', 'Макет2 [Второй макет]');
    assert.match(addedTemplate.xml, /<name>Макет2<\/name>/);
    assert.match(addedTemplate.xml, /<v8:content>Второй макет<\/v8:content>/);
    const addedTemplateNoTitle = apply(BASE_XML, 'add-template', 'Макет3');
    assert.match(addedTemplateNoTitle.xml, /<name>Макет3<\/name>/);
    assert.ok(!addedTemplateNoTitle.xml.includes('Макет3 ['));
    const removedTemplate = apply(BASE_XML, 'remove-template', 'Макет1');
    assert.ok(!removedTemplate.xml.includes('<name>Макет1</name>'));
    assert.deepStrictEqual(apply(BASE_XML, 'remove-template', 'Нет').warnings, ['Макет не найден: Нет.']);
  });

  test('saveXml: невалидная схема, внешнее изменение, отсутствие файла и unchanged не пишут файл', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-save-'));
    try {
      const templatePath = path.join(root, 'Ext', 'Template.xml');
      fs.mkdirSync(path.dirname(templatePath), { recursive: true });
      fs.writeFileSync(templatePath, BASE_XML, 'utf-8');
      const changed = apply(BASE_XML, 'update-field', 'Поле1 [Новое]', { dataSet: 'Набор' }).xml;

      const invalidXml = changed.replace('<name>Набор</name>', '<name>Набор</name><field><dataPath>Дубль</dataPath></dataSet><dataSet><name>Набор</name>');
      const invalid = service.saveXml({ templatePath, originalXml: BASE_XML, xml: invalidXml });
      assert.strictEqual(invalid.written, false);
      assert.strictEqual(invalid.reason, 'invalid');
      assert.ok(invalid.validation.errors > 0);
      assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), BASE_XML);

      const externalFile = path.join(root, 'External', 'Template.xml');
      fs.mkdirSync(path.dirname(externalFile), { recursive: true });
      fs.writeFileSync(externalFile, BASE_XML.replace('Поле1', 'Поле3'), 'utf-8');
      const external = service.saveXml({ templatePath: externalFile, originalXml: BASE_XML, xml: changed });
      assert.strictEqual(external.written, false);
      assert.strictEqual(external.reason, 'external-change');
      assert.strictEqual(fs.readFileSync(externalFile, 'utf-8'), BASE_XML.replace('Поле1', 'Поле3'));

      const missing = service.saveXml({ templatePath: path.join(root, 'Missing', 'Template.xml'), originalXml: BASE_XML, xml: changed });
      assert.strictEqual(missing.written, false);
      assert.strictEqual(missing.reason, 'external-change');

      const unchanged = service.saveXml({ templatePath, originalXml: BASE_XML, xml: BASE_XML });
      assert.strictEqual(unchanged.written, false);
      assert.strictEqual(unchanged.reason, 'unchanged');

      const saved = service.saveXml({ templatePath, originalXml: BASE_XML, xml: changed });
      assert.strictEqual(saved.written, true);
      assert.strictEqual(saved.reason, null);
      assert.deepStrictEqual(saved.changedFiles, [templatePath]);
      assert.strictEqual(fs.readFileSync(templatePath, 'utf-8'), changed);

      const read = service.readXml(templatePath);
      assert.strictEqual(read.templatePath, templatePath);
      assert.strictEqual(read.xml, changed);

      const directValidation = service.validateXmlContent({ templatePath, xml: BASE_XML, detailed: true, maxErrors: 1 });
      assert.strictEqual(directValidation.errors, 0);
      assert.ok(directValidation.issues.some((issue) => issue.severity === 'ok'));
      const defaultValidation = service.validateXmlContent({ templatePath, xml: BASE_XML });
      assert.ok(defaultValidation.issues.every((issue) => issue.severity !== 'ok'));

      // Reworked edit() сохраняет прежний контракт.
      const editPath = path.join(root, 'Edit', 'Ext', 'Template.xml');
      fs.mkdirSync(path.dirname(editPath), { recursive: true });
      fs.writeFileSync(editPath, BASE_XML, 'utf-8');
      const editResult = service.edit({ templatePath: editPath, operation: 'update-field', value: 'Поле1 [Из сервиса]', dataSet: 'Набор' });
      assert.deepStrictEqual(editResult.changedFiles, [editPath]);
      assert.match(fs.readFileSync(editPath, 'utf-8'), /Из сервиса/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('BOM/CRLF сохраняются при сохранении через saveXml', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-save-eol-'));
    try {
      const templatePath = path.join(root, 'Ext', 'Template.xml');
      fs.mkdirSync(path.dirname(templatePath), { recursive: true });
      const original = `\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema">\r\n\t<dataSource>\r\n\t\t<name>И</name>\r\n\t</dataSource>\r\n</DataCompositionSchema>`;
      fs.writeFileSync(templatePath, original, 'utf-8');
      const changed = original.replace('\t<dataSource>', '\t<template>\r\n\t\t<name>М</name>\r\n\t</template>\r\n\t<dataSource>');
      const result = service.saveXml({ templatePath, originalXml: original, xml: changed });
      assert.strictEqual(result.written, true);
      const written = fs.readFileSync(templatePath, 'utf-8');
      assert.ok(written.startsWith('\ufeff'));
      assert.ok(written.includes('\r\n\t<template>\r\n'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('граничные и защитные ветви операций и разбора', () => {
    const emptySchema = '<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema"></DataCompositionSchema>';
    assert.deepStrictEqual(apply('<Other/>', 'update-calculated-field', 'Поле = 1').warnings, ['update-calculated-field: вычисляемое поле не найдено: Поле.']);
    assert.deepStrictEqual(apply(emptySchema, 'update-field', 'Поле').warnings, ['update-field: набор данных не найден: первый набор.']);
    assert.deepStrictEqual(apply(emptySchema, 'modify-variant', 'X').warnings, ['Вариант настроек не найден: первый вариант.']);

    const emptyType = apply(BASE_XML, 'update-field', 'Поле1 [Заголовок]:', { dataSet: 'Набор' });
    assert.match(emptyType.xml, /Заголовок/);
    assert.ok(!blockAround(emptyType.xml, 'field', '<dataPath>Поле1</dataPath>').includes('<valueType>'));

    const noEquals = apply(BASE_XML, 'update-parameter', 'Параметр1: boolean');
    assert.match(noEquals.xml, /<name>Параметр1<\/name>/);
    const removeMissingValue = apply(BASE_XML, 'update-parameter', 'Параметр2 =');
    assert.match(removeMissingValue.xml, /<name>Параметр2<\/name>/);
    const clearedParameter = apply(BASE_XML, 'update-parameter', 'Параметр1 =');
    const typeAdded = apply(clearedParameter.xml, 'update-parameter', 'Параметр1: decimal(5,2) = 42');
    assert.match(typeAdded.xml, /<v8:Digits>5<\/v8:Digits>/);

    const localValueXml = BASE_XML.replace(
      '<valueType><v8:Type>xs:string</v8:Type></valueType>\n\t</parameter>\n\t<template>',
      '<valueType><v8:Type>xs:string</v8:Type></valueType>\n\t\t<value xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Старое</v8:content></v8:item></value>\n\t</parameter>\n\t<template>'
    );
    const sameLocal = apply(localValueXml, 'update-parameter', 'Параметр2 [Параметр 2]: string = Старое');
    assert.strictEqual(sameLocal.changed, false);
    const updatedLocal = apply(localValueXml, 'update-parameter', 'Параметр2 [Параметр 2]: string = Новое');
    assert.match(updatedLocal.xml, /<v8:content>Новое<\/v8:content>/);
    assert.ok(!updatedLocal.xml.includes('<v8:content>Старое</v8:content>'));

    const falseRoleXml = BASE_XML.replace('<role><dcscom:dimension>true</dcscom:dimension></role>', '<role><dcscom:resource>false</dcscom:resource></role>');
    const clearedRole = apply(falseRoleXml, 'update-field', 'Поле1', { dataSet: 'Набор' });
    assert.ok(blockAround(clearedRole.xml, 'field', '<dataPath>Поле1</dataPath>').includes('<dcscom:resource>false</dcscom:resource>'));

    const offWithoutUse = apply(BASE_XML, 'update-filter', 'Поле2 = Значение @off', { variant: 'Основной' });
    assert.match(offWithoutUse.xml, /<dcsset:use>false<\/dcsset:use>\n\t*\t*<dcsset:left xsi:type="dcscor:Field">Поле2<\/dcsset:left>/);
    const orderByField = apply(BASE_XML, 'modify-order', 'Поле2 desc', { variant: 'Основной' });
    assert.match(orderByField.xml, /<dcsset:field>Поле2<\/dcsset:field>\n\t*\t*<dcsset:orderType>Desc<\/dcsset:orderType>/);

    assert.ok(service.validateXmlContent({ templatePath: 'Template.xml', xml: '<Other/>' }).errors > 0);
    assert.ok(service.validateXmlContent({ templatePath: 'Template.xml', xml: '<DataCompositionSchema/>' }).errors > 0);
  });

  test('update-parameter: флаги встают в каноническом порядке и до unknown-узла', () => {
    const withUnknown = BASE_XML.replace(
      '<valueType><v8:Type>xs:string</v8:Type></valueType>\n\t</parameter>\n\t<template>',
      '<valueType><v8:Type>xs:string</v8:Type></valueType>\n\t\t<unknownParam2>keep</unknownParam2>\n\t</parameter>\n\t<template>'
    );
    const updated = apply(withUnknown, 'update-parameter', 'Параметр2 [Параметр 2]: xs:string = Текст @hidden @list @denyIncomplete @use(Always)');
    const parameter = blockAround(updated.xml, 'parameter', '<name>Параметр2</name>');
    const tags = [...parameter.matchAll(/<(name|title|valueType|availableAsField|valueListAllowed|use|denyIncompleteValues|value|useRestriction|unknownParam2)[ >]/g)]
      .map((match) => match[1]);
    assert.deepStrictEqual(tags, [
      'name',
      'title',
      'valueType',
      'availableAsField',
      'valueListAllowed',
      'use',
      'denyIncompleteValues',
      'value',
      'unknownParam2',
    ]);
  });

  test('хирургические правки отбора и сортировки сохраняют viewMode, userSettingID и unknown-узлы', () => {
    const surgical = BASE_XML
      .replace(
        '<dcsset:viewMode>Inaccessible</dcsset:viewMode>\n\t\t\t\t</dcsset:item>',
        '<dcsset:viewMode>Inaccessible</dcsset:viewMode>\n\t\t\t\t\t<dcsset:userSettingID>filter-id</dcsset:userSettingID>\n\t\t\t\t\t<unknownFilter>keep</unknownFilter>\n\t\t\t\t</dcsset:item>'
      )
      .replace(
        '<dcsset:orderType>Desc</dcsset:orderType>\n\t\t\t\t</dcsset:item>',
        '<dcsset:orderType>Desc</dcsset:orderType>\n\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>\n\t\t\t\t\t<dcsset:userSettingID>order-id</dcsset:userSettingID>\n\t\t\t\t\t<unknownOrder>keep</unknownOrder>\n\t\t\t\t</dcsset:item>'
      );

    const filter = apply(surgical, 'modify-filter', 'Поле1 = Новое @off', { variant: 'Основной', index: 0 });
    assert.match(filter.xml, /<dcsset:right xsi:type="xs:string">Новое<\/dcsset:right>/);
    assert.ok(filter.xml.includes('<dcsset:viewMode>Inaccessible</dcsset:viewMode>'));
    assert.ok(filter.xml.includes('<dcsset:userSettingID>filter-id</dcsset:userSettingID>'));
    assert.ok(filter.xml.includes('<unknownFilter>keep</unknownFilter>'));

    const order = apply(surgical, 'modify-order', 'Поле2', { variant: 'Основной', index: 1 });
    assert.match(order.xml, /<dcsset:field>Поле2<\/dcsset:field>\n\t*<dcsset:orderType>Asc<\/dcsset:orderType>/);
    assert.ok(order.xml.includes('<dcsset:userSettingID>order-id</dcsset:userSettingID>'));
    assert.ok(order.xml.includes('<unknownOrder>keep</unknownOrder>'));

    const orderToAuto = apply(surgical, 'modify-order', 'Auto', { variant: 'Основной', index: 1 });
    const orderSection = /<dcsset:order>[\s\S]*?<\/dcsset:order>/.exec(orderToAuto.xml)?.[0] ?? '';
    assert.ok(orderSection.includes('dcsset:OrderItemAuto'));
    assert.ok(orderSection.includes('<unknownOrder>keep</unknownOrder>'));
    assert.ok(orderSection.includes('<dcsset:userSettingID>order-id</dcsset:userSettingID>'));
    assert.ok(!orderSection.includes('<dcsset:orderType>'));
    assert.ok(!orderSection.includes('<dcsset:field>Поле1'));

    // Неизвестный тип элемента сортировки — пересборка по билдеру.
    const otherOrder = apply(
      BASE_XML.replace('<dcsset:item xsi:type="dcsset:OrderItemField">', '<dcsset:item xsi:type="dcsset:OrderItemOther">'),
      'modify-order',
      'Поле2 desc',
      { variant: 'Основной', index: 1 }
    );
    assert.match(otherOrder.xml, /<dcsset:field>Поле2<\/dcsset:field>\n\t*<dcsset:orderType>Desc<\/dcsset:orderType>/);
  });

  test('modify-conditionalAppearance: сохраняет остальные параметры, условия/группы, userSettingID и unknown', () => {
    const comparisonRe = /<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Greater<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:decimal">0<\/dcsset:right>\n\t+<\/dcsset:item>/;
    const comparison = comparisonRe.exec(BASE_XML)?.[0];
    assert.ok(comparison);
    const extraConditions = [
      '<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
      '<dcsset:userSettingID>cond-id</dcsset:userSettingID>',
      '<unknownCondition>keep</unknownCondition>',
      '</dcsset:item>',
      '<dcsset:item xsi:type="dcsset:FilterItemComparison"><dcsset:left xsi:type="dcscor:Field">Поле2</dcsset:left><dcsset:comparisonType>Equal</dcsset:comparisonType><dcsset:right xsi:type="xs:string">X</dcsset:right></dcsset:item>',
      '<dcsset:item xsi:type="dcsset:FilterItemGroup"><dcsset:groupType>AndGroup</dcsset:groupType></dcsset:item>',
    ].join('\n');
    const appearanceRe = /<dcsset:appearance>\n\t+<dcscor:item xsi:type="dcsset:SettingsParameterValue">\n\t+<dcscor:parameter>Цвет<\/dcscor:parameter>\n\t+<dcscor:value xsi:type="v8ui:Color">web:Red<\/dcscor:value>\n\t+<\/dcscor:item>\n\t+<\/dcsset:appearance>/;
    const appearance = appearanceRe.exec(BASE_XML)?.[0];
    assert.ok(appearance);
    const extendedAppearance = [
      '<dcsset:appearance>',
      '<dcscor:item xsi:type="dcsset:SettingsParameterValue">',
      '<dcscor:parameter>Цвет</dcscor:parameter>',
      '<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>',
      '<dcsset:userSettingID>color-id</dcsset:userSettingID>',
      '<unknownAppearance>keep</unknownAppearance>',
      '</dcscor:item>',
      '<dcscor:item xsi:type="dcsset:SettingsParameterValue">',
      '<dcscor:parameter>Шрифт</dcscor:parameter>',
      '<dcscor:value xsi:type="xs:string">Жирный</dcscor:value>',
      '</dcscor:item>',
      '</dcsset:appearance>',
    ].join('\n');
    const surgical = BASE_XML
      .replace(comparison, comparison.replace(/<\/dcsset:item>$/, extraConditions))
      .replace(appearance, extendedAppearance);

    const modified = apply(
      surgical,
      'modify-conditionalAppearance',
      'Цвет = web:Green when Поле1 < 10 for Поле1, Поле2',
      { variant: 'Основной', index: 0 }
    );
    const appearanceBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(modified.xml)?.[0] ?? '';
    assert.ok(appearanceBlock.includes('<dcscor:parameter>Цвет</dcscor:parameter>'));
    assert.ok(appearanceBlock.includes('<dcscor:value xsi:type="v8ui:Color">web:Green</dcscor:value>'));
    assert.ok(appearanceBlock.includes('<dcscor:parameter>Шрифт</dcscor:parameter>'));
    assert.ok(appearanceBlock.includes('<dcscor:value xsi:type="xs:string">Жирный</dcscor:value>'));
    assert.ok(appearanceBlock.includes('<dcsset:userSettingID>color-id</dcsset:userSettingID>'));
    assert.ok(appearanceBlock.includes('<unknownAppearance>keep</unknownAppearance>'));
    assert.ok(appearanceBlock.includes('<dcsset:right xsi:type="xs:decimal">10</dcsset:right>'));
    assert.ok(appearanceBlock.includes('<dcsset:viewMode>Inaccessible</dcsset:viewMode>'));
    assert.ok(appearanceBlock.includes('<dcsset:userSettingID>cond-id</dcsset:userSettingID>'));
    assert.ok(appearanceBlock.includes('<unknownCondition>keep</unknownCondition>'));
    assert.ok(appearanceBlock.includes('<dcsset:field>Поле2</dcsset:field>'));
    assert.ok(appearanceBlock.includes('<dcsset:groupType>AndGroup</dcsset:groupType>'));
    assert.ok(appearanceBlock.includes('<dcsset:right xsi:type="xs:string">X</dcsset:right>'));

    // Очистка условия удаляет только первое сравнение; пустой filter становится самозакрытым.
    const cleared = apply(BASE_XML, 'modify-conditionalAppearance', 'Цвет = web:Yellow for Поле1', { variant: 'Основной', index: 0 });
    const clearedBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(cleared.xml)?.[0] ?? '';
    assert.ok(clearedBlock.includes('<dcsset:filter/>'));
    assert.ok(!clearedBlock.includes('<dcsset:comparisonType>'));

    // Переименование единственного параметра и добавление нового в правило с несколькими параметрами.
    const renamedParam = apply(BASE_XML, 'modify-conditionalAppearance', 'Фон2 = web:White', { variant: 'Основной', index: 1 });
    assert.match(renamedParam.xml, /<dcscor:parameter>Фон2<\/dcscor:parameter>/);
    const addedParam = apply(
      surgical,
      'modify-conditionalAppearance',
      'Новый = 1',
      { variant: 'Основной', index: 0 }
    );
    const addedBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(addedParam.xml)?.[0] ?? '';
    assert.ok(addedBlock.includes('<dcscor:parameter>Новый</dcscor:parameter>'));
    assert.ok(addedBlock.includes('<dcscor:parameter>Цвет</dcscor:parameter>'));
    assert.ok(addedBlock.includes('<dcscor:parameter>Шрифт</dcscor:parameter>'));

    // Элемент без секций: selection/filter/appearance создаются в каноническом порядке до unknown.
    const bareItem = replaceOnce(
      BASE_XML,
      /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/,
      '<dcsset:conditionalAppearance>\n\t\t\t\t<dcsset:item>\n\t\t\t\t\t<unknownItem>keep</unknownItem>\n\t\t\t\t</dcsset:item>\n\t\t\t</dcsset:conditionalAppearance>'
    );
    const built = apply(bareItem, 'modify-conditionalAppearance', 'Цвет = web:Red when Поле1 = 1 for Поле1', { variant: 'Основной', index: 0 });
    const builtBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(built.xml)?.[0] ?? '';
    assert.ok(builtBlock.includes('<dcsset:selection>'));
    assert.ok(builtBlock.indexOf('<dcsset:selection>') < builtBlock.indexOf('<dcsset:filter>'));
    assert.ok(builtBlock.indexOf('<dcsset:filter>') < builtBlock.indexOf('<dcsset:appearance>'));
    assert.ok(builtBlock.indexOf('<dcsset:appearance>') < builtBlock.indexOf('<unknownItem>keep</unknownItem>'));
  });

  test('хирургические ветви отбора, сортировки, шаблонов и параметров', () => {
    const missingLeft = replaceOnce(
      BASE_XML,
      /<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:use>false<\/dcsset:use>\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Equal<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:string">Старое<\/dcsset:right>\n\t+<dcsset:viewMode>Inaccessible<\/dcsset:viewMode>\n\t+<\/dcsset:item>/,
      '<dcsset:item xsi:type="dcsset:FilterItemComparison"><dcsset:comparisonType>Equal</dcsset:comparisonType><dcsset:viewMode>Inaccessible</dcsset:viewMode></dcsset:item>'
    );
    const leftAdded = apply(missingLeft, 'update-filter', 'Поле1 = 1', { variant: 'Основной', index: 0 });
    assert.match(leftAdded.xml, /<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t*<dcsset:comparisonType>Equal<\/dcsset:comparisonType>/);
    assert.ok(leftAdded.xml.includes('<dcsset:viewMode>Inaccessible</dcsset:viewMode>'));

    const selfClosedLeft = replaceOnce(
      BASE_XML,
      '<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>',
      '<dcsset:left xsi:type="dcscor:Field"/>'
    );
    const leftExpanded = apply(selfClosedLeft, 'update-filter', 'Поле1 = 1', { variant: 'Основной', index: 0 });
    assert.ok(leftExpanded.xml.includes('<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>'));

    const useTrue = replaceOnce(BASE_XML, '<dcsset:use>false</dcsset:use>', '<dcsset:use>true</dcsset:use>');
    const useReset = apply(useTrue, 'update-filter', 'Поле1 = Старое @off', { variant: 'Основной', index: 0 });
    assert.ok(useReset.xml.includes('<dcsset:use>false</dcsset:use>'));

    const noTypeOrder = replaceOnce(BASE_XML, '<dcsset:item xsi:type="dcsset:OrderItemField">', '<dcsset:item>');
    const typeAdded = apply(noTypeOrder, 'modify-order', 'Поле2', { variant: 'Основной', index: 1 });
    assert.match(typeAdded.xml, /<dcsset:item xsi:type="dcsset:OrderItemField">\n\t*<dcsset:field>Поле2<\/dcsset:field>/);
    const collapsedAuto = apply(BASE_XML, 'modify-order', 'Auto', { variant: 'Основной', index: 1 });
    assert.ok(collapsedAuto.xml.includes('<dcsset:item xsi:type="dcsset:OrderItemAuto"/>'));
    assert.ok(!collapsedAuto.xml.includes('OrderItemField'));

    const typedEmptyValue = replaceOnce(BASE_XML, '<value xsi:type="xs:boolean">false</value>', '<value xsi:type="xs:boolean"/>');
    const typedValue = apply(typedEmptyValue, 'update-parameter', 'Параметр1 = true');
    assert.ok(typedValue.xml.includes('<value xsi:type="xs:boolean">true</value>'));

    const sameField = apply(BASE_XML, 'update-field', 'Поле1 [Заголовок]: xs:string @dimension #noField', { dataSet: 'Набор' });
    assert.strictEqual(sameField.changed, false);

    const noNameTemplate = replaceOnce(BASE_XML, /<template>[\s\S]*?<\/template>/, '<template><unknownTemplate>keep</unknownTemplate></template>');
    const nameAdded = apply(noNameTemplate, 'modify-template', 'Новый [Заголовок]', { index: 0 });
    assert.ok(nameAdded.xml.includes('<name>Новый</name>'));
    assert.ok(nameAdded.xml.includes('<v8:content>Заголовок</v8:content>'));
    assert.ok(nameAdded.xml.includes('<unknownTemplate>keep</unknownTemplate>'));

    const presentationXml = replaceOnce(
      BASE_XML,
      /<title xsi:type="v8:LocalStringType">\n\t+<v8:item><v8:lang>ru<\/v8:lang><v8:content>Макет 1<\/v8:content><\/v8:item>\n\t+<\/title>/,
      '<presentation xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Презентация</v8:content></v8:item></presentation>'
    );
    const presentationUpdated = apply(presentationXml, 'modify-template', 'Макет1 [Новый]', { index: 0 });
    assert.ok(presentationUpdated.xml.includes('<v8:content>Новый</v8:content>'));
    assert.ok(presentationUpdated.xml.includes('<presentation '));
    const presentationRemoved = apply(presentationXml, 'modify-template', 'Макет1', { index: 0 });
    assert.ok(!presentationRemoved.xml.includes('<presentation '));
    assert.ok(presentationRemoved.xml.includes('<unknownTemplate>keep</unknownTemplate>'));
  });

  test('хирургические ветви условного оформления: самозакрытые секции, группы и unknown', () => {
    const selfClosedAppearance = replaceOnce(
      BASE_XML,
      /<dcsset:appearance>\n\t+<dcscor:item[\s\S]*?<\/dcscor:item>\n\t+<\/dcsset:appearance>/,
      '<dcsset:appearance/>'
    );
    const builtAppearance = apply(selfClosedAppearance, 'modify-conditionalAppearance', 'Цвет = web:Green', { variant: 'Основной', index: 0 });
    const builtAppearanceBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(builtAppearance.xml)?.[0] ?? '';
    assert.ok(builtAppearanceBlock.includes('<dcscor:parameter>Цвет</dcscor:parameter>'));
    assert.ok(builtAppearanceBlock.includes('<dcscor:value xsi:type="v8ui:Color">web:Green</dcscor:value>'));

    const selfClosedFilter = replaceOnce(
      BASE_XML,
      /<dcsset:filter>\n\t+<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Greater<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:decimal">0<\/dcsset:right>\n\t+<\/dcsset:item>\n\t+<\/dcsset:filter>/,
      '<dcsset:filter/>'
    );
    const filterBuilt = apply(selfClosedFilter, 'modify-conditionalAppearance', 'Цвет = web:Red when Поле1 = 1', { variant: 'Основной', index: 0 });
    const filterBuiltBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(filterBuilt.xml)?.[0] ?? '';
    assert.ok(filterBuiltBlock.includes('<dcsset:comparisonType>Equal</dcsset:comparisonType>'));
    assert.ok(filterBuiltBlock.includes('<dcsset:right xsi:type="xs:decimal">1</dcsset:right>'));

    const groupFilter = replaceOnce(
      BASE_XML,
      /<dcsset:filter>\n\t+<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Greater<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:decimal">0<\/dcsset:right>\n\t+<\/dcsset:item>\n\t+<\/dcsset:filter>/,
      '<dcsset:filter>\n\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemGroup"><dcsset:groupType>AndGroup</dcsset:groupType></dcsset:item>\n\t\t\t\t\t</dcsset:filter>'
    );
    const groupBuilt = apply(groupFilter, 'modify-conditionalAppearance', 'Цвет = web:Red when Поле1 = 1', { variant: 'Основной', index: 0 });
    const groupBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(groupBuilt.xml)?.[0] ?? '';
    assert.ok(groupBlock.includes('<dcsset:groupType>AndGroup</dcsset:groupType>'));
    assert.ok(groupBlock.includes('<dcsset:comparisonType>Equal</dcsset:comparisonType>'));

    const filterUnknown = replaceOnce(
      BASE_XML,
      /<dcsset:filter>\n\t+<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Greater<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:decimal">0<\/dcsset:right>\n\t+<\/dcsset:item>\n\t+<\/dcsset:filter>/,
      '<dcsset:filter>\n\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison"><dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left><dcsset:comparisonType>Greater</dcsset:comparisonType></dcsset:item>\n\t\t\t\t\t\t<unknownCondition>keep</unknownCondition>\n\t\t\t\t\t</dcsset:filter>'
    );
    const unknownKept = apply(filterUnknown, 'modify-conditionalAppearance', 'Цвет = web:Red', { variant: 'Основной', index: 0 });
    const unknownKeptBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(unknownKept.xml)?.[0] ?? '';
    assert.ok(unknownKeptBlock.includes('<unknownCondition>keep</unknownCondition>'));
    assert.ok(!unknownKeptBlock.includes('<dcsset:comparisonType>'));

    const noFilter = replaceOnce(
      BASE_XML,
      /<dcsset:filter>\n\t+<dcsset:item xsi:type="dcsset:FilterItemComparison">\n\t+<dcsset:left xsi:type="dcscor:Field">Поле1<\/dcsset:left>\n\t+<dcsset:comparisonType>Greater<\/dcsset:comparisonType>\n\t+<dcsset:right xsi:type="xs:decimal">0<\/dcsset:right>\n\t+<\/dcsset:item>\n\t+<\/dcsset:filter>\n?/,
      ''
    );
    const noFilterResult = apply(noFilter, 'modify-conditionalAppearance', 'Цвет = web:Red', { variant: 'Основной', index: 0 });
    const noFilterBlock = /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(noFilterResult.xml)?.[0] ?? '';
    assert.ok(!noFilterBlock.includes('<dcsset:filter>'));

    const noParameter = replaceOnce(
      BASE_XML,
      '<dcscor:parameter>Цвет</dcscor:parameter>\n\t\t\t\t\t\t\t<dcscor:value',
      '<dcscor:value'
    );
    const parameterAdded = apply(noParameter, 'modify-conditionalAppearance', 'Цвет = web:Green', { variant: 'Основной', index: 0 });
    assert.match(parameterAdded.xml, /<dcscor:parameter>Цвет<\/dcscor:parameter>\n\t*<dcscor:value xsi:type="v8ui:Color">web:Green<\/dcscor:value>/);

    const selectionUnknown = replaceOnce(
      BASE_XML,
      /<dcsset:selection>\n\t+<dcsset:item><dcsset:field>Поле1<\/dcsset:field><\/dcsset:item>\n\t+<\/dcsset:selection>/,
      '<dcsset:selection>\n\t\t\t\t\t\t<dcsset:item><dcsset:field>Поле1</dcsset:field></dcsset:item>\n\t\t\t\t\t\t<unknownSelection>keep</unknownSelection>\n\t\t\t\t\t</dcsset:selection>'
    );
    const selectionBuilt = apply(
      selectionUnknown,
      'modify-conditionalAppearance',
      'Цвет = web:Green when Поле1 > 0 for Поле1, Поле2',
      { variant: 'Основной', index: 0 }
    );
    const selectionBlock = /<dcsset:selection>\n\t+<dcsset:item>[\s\S]*?<\/dcsset:selection>/.exec(
      /<dcsset:conditionalAppearance>[\s\S]*?<\/dcsset:conditionalAppearance>/.exec(selectionBuilt.xml)?.[0] ?? ''
    )?.[0] ?? '';
    assert.ok(selectionBlock.includes('<unknownSelection>keep</unknownSelection>'));
    assert.ok(selectionBlock.includes('<dcsset:field>Поле2</dcsset:field>'));
  });

  test('update-filter/modify-filter сохраняют тип и атрибуты значения (v8:LocalStringType)', () => {
    const localXml = BASE_XML.replace(
      '<dcsset:right xsi:type="xs:string">Старое</dcsset:right>',
      '<dcsset:right xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Старое</v8:content></v8:item></dcsset:right>'
    );
    const updated = apply(localXml, 'update-filter', 'Поле1 = Новое', { variant: 'Основной', index: 0 });
    assert.ok(updated.xml.includes('<dcsset:right xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Новое</v8:content></v8:item></dcsset:right>'));
    const modified = apply(localXml, 'modify-filter', 'Поле1 = Другое', { variant: 'Основной', index: 0 });
    assert.ok(modified.xml.includes('<v8:content>Другое</v8:content>'));
    assert.ok(modified.xml.includes('xsi:type="v8:LocalStringType"'));

    const nilRight = BASE_XML.replace(
      '<dcsset:right xsi:type="xs:string">Старое</dcsset:right>',
      '<dcsset:right xsi:nil="true"/>'
    );
    const fromNil = apply(nilRight, 'update-filter', 'Поле1 = 42', { variant: 'Основной', index: 0 });
    assert.match(fromNil.xml, /<dcsset:right xsi:type="xs:decimal">42<\/dcsset:right>/);
  });

  test('шаблоны: modify-template, запрет дублей и валидация дубликатов', () => {
    const modified = apply(BASE_XML, 'modify-template', 'Макет1 [Новый заголовок]', { index: 0 });
    assert.match(modified.xml, /<name>Макет1<\/name>/);
    assert.match(modified.xml, /<v8:content>Новый заголовок<\/v8:content>/);
    assert.ok(modified.xml.includes('<unknownTemplate>keep</unknownTemplate>'));

    const renamed = apply(BASE_XML, 'modify-template', 'МакетНовый [Заголовок]', { index: 0 });
    assert.match(renamed.xml, /<name>МакетНовый<\/name>/);
    assert.ok(renamed.xml.includes('<unknownTemplate>keep</unknownTemplate>'));

    const clearedTitle = apply(BASE_XML, 'modify-template', 'Макет1', { index: 0 });
    const clearedBlock = blockAround(clearedTitle.xml, 'template', '<name>Макет1</name>');
    assert.ok(!clearedBlock.includes('<title'));
    assert.ok(clearedBlock.includes('<unknownTemplate>keep</unknownTemplate>'));

    const noTitleXml = replaceOnce(
      BASE_XML,
      /<template>[\s\S]*?<\/template>/,
      '<template><name>Макет1</name><unknownTemplate>keep</unknownTemplate></template>'
    );
    const withTitle = apply(noTitleXml, 'modify-template', 'Макет1 [Добавленный]', { index: 0 });
    assert.match(withTitle.xml, /<v8:content>Добавленный<\/v8:content>/);
    assert.ok(withTitle.xml.includes('<unknownTemplate>keep</unknownTemplate>'));

    assert.strictEqual(apply(BASE_XML, 'modify-template', 'Макет1 [Макет 1]', { index: 0 }).changed, false);
    assert.deepStrictEqual(apply(BASE_XML, 'modify-template', 'X', { index: 9 }).warnings, ['Макет не найден: #9.']);
    assert.deepStrictEqual(apply(BASE_XML, 'modify-template', 'Нет').warnings, ['Макет не найден: Нет.']);

    const duplicateAdd = apply(BASE_XML, 'add-template', 'Макет1 [Дубль]');
    assert.strictEqual(duplicateAdd.changed, false);
    assert.deepStrictEqual(duplicateAdd.warnings, ['add-template: макет уже существует: Макет1.']);

    const duplicateXml = BASE_XML.replace('\t<template>', '\t<template><name>Макет1</name></template>\n\t<template>');
    const validation = service.validateXmlContent({ templatePath: 'Template.xml', xml: duplicateXml });
    assert.ok(validation.errors > 0);
    assert.ok(validation.lines.some((line) => line.includes('Макет продублирован: Макет1.')), validation.lines.join('\n'));
  });

  test('реальные фикстуры 2.20/2.21: открытие, правки, сохранение, валидация', function () {
    const fixture = path.join(EXAMPLE_GENERATIONS.cf20, 'Reports/ПраваДоступа/Templates/МакетПараметров/Ext/Template.xml');
    const fixture21 = path.join(EXAMPLE_GENERATIONS.cf21, 'Reports/ПраваДоступа/Templates/МакетПараметров/Ext/Template.xml');
    skipWithoutCorpus(this, fixture, fixture21);
    for (const source of [fixture, fixture21]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-skd-real-'));
      try {
        const templatePath = path.join(root, 'Ext', 'Template.xml');
        fs.mkdirSync(path.dirname(templatePath), { recursive: true });
        fs.copyFileSync(source, templatePath);
        const initial = service.readXml(templatePath);
        fs.writeFileSync(
          templatePath,
          initial.xml.replace('</DataCompositionSchema>', '\t<unknownPlatformNode>keep</unknownPlatformNode>\n</DataCompositionSchema>'),
          'utf-8'
        );
        const read = service.readXml(templatePath);
        let xml = read.xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'add-field', value: 'НовыйПоказатель [Новый показатель]: decimal(15,2)', dataSet: 'НаборДанных1' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'update-field', value: 'Пользователь [Пользователь ФИО]: CatalogRef.Пользователи', dataSet: 'НаборДанных1' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'add-total', value: 'НовыйПоказатель: Сумма' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'update-parameter', value: 'ПодробныеСведенияОПравахДоступа [Подробные сведения о правах доступа]: xs:boolean = false @use(Always)' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'set-query', value: 'ВЫБРАТЬ 1 КАК Пользователь', dataSet: 'НаборДанных1' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'add-variant', value: 'Новый [Новый вариант]' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'add-conditionalAppearance', value: 'Цвет = web:Red when Пользователь filled for Пользователь', variant: 'Новый' }).xml;
        xml = service.applyEditToXml(xml, { templatePath, operation: 'modify-conditionalAppearance', value: 'Цвет = web:Blue when Пользователь filled for Пользователь', variant: 'Новый', index: 0 }).xml;
        const save = service.saveXml({ templatePath, originalXml: read.xml, xml });
        assert.strictEqual(save.written, true, save.validation.lines.join('\n'));
        assert.strictEqual(save.validation.errors, 0);
        const saved = fs.readFileSync(templatePath, 'utf-8');
        assert.ok(saved.startsWith(read.xml.startsWith('\ufeff') ? '\ufeff' : '<?xml'));
        assert.ok(saved.includes('<unknownPlatformNode>keep</unknownPlatformNode>'));
        assert.ok(saved.includes('<dcsset:name>Новый</dcsset:name>'));
        assert.ok(saved.includes('<v8:content>Новый показатель</v8:content>'));
        assert.ok(saved.includes('<v8:content>Подробные сведения о правах доступа</v8:content>'));
        assert.ok(saved.includes('<dcsset:field>Пользователь</dcsset:field>'));
        assert.ok(saved.includes('web:Blue'));
        assert.ok(!saved.includes('web:Red'));
        const validation = service.validate({ templatePath, detailed: true });
        assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
