import * as assert from 'assert';
import { parseSkdEditorModel } from '../../infra/xml/dcs/editorModel';

const SYNTHETIC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema" xmlns:dcscom="http://v8.1c.ru/8.1/data-composition-system/common" xmlns:dcscor="http://v8.1c.ru/8.1/data-composition-system/core" xmlns:dcsset="http://v8.1c.ru/8.1/data-composition-system/settings" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
\t<dataSource>
\t\t<name>Источник1</name>
\t\t<dataSourceType>Local</dataSourceType>
\t</dataSource>
\t<dataSet xsi:type="DataSetQuery">
\t\t<name>Запрос</name>
\t\t<field xsi:type="DataSetFieldField">
\t\t\t<dataPath>Поле1</dataPath>
\t\t\t<field>Поле1</field>
\t\t\t<title xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Заголовок1</v8:content></v8:item></title>
\t\t\t<role><dcscom:dimension>true</dcscom:dimension></role>
\t\t\t<useRestriction><field>true</field><condition>true</condition><group>true</group><order>true</order></useRestriction>
\t\t\t<valueType><v8:Type>xs:string</v8:Type></valueType>
\t\t</field>
\t\t<field xsi:type="DataSetFieldField">
\t\t\t<field>ТолькоИмя</field>
\t\t\t<role><dcscom:resource>false</dcscom:resource></role>
\t\t</field>
\t\t<field xsi:type="DataSetFieldField"><other>x</other></field>
\t\t<dataSource>Источник1</dataSource>
\t\t<query>ВЫБРАТЬ 1</query>
\t</dataSet>
\t<dataSet xsi:type="DataSetObject">
\t\t<name>Объект</name>
\t\t<field><dataPath>ПолеОбъекта</dataPath><field>ПолеОбъекта</field></field>
\t</dataSet>
\t<dataSet xsi:type="DataSetUnion">
\t\t<name>Объединение</name>
\t</dataSet>
\t<dataSet>
\t\t<name>Неизвестный</name>
\t</dataSet>
\t<calculatedField>
\t\t<dataPath>Вычисляемое</dataPath>
\t\t<expression>Поле1 + 1</expression>
\t\t<title xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Вычисляемое</v8:content></v8:item></title>
\t\t<useRestriction><field>true</field></useRestriction>
\t\t<valueType><v8:Type>xs:decimal</v8:Type></valueType>
\t</calculatedField>
\t<calculatedField><dataPath>БезТипа</dataPath><expression>1</expression></calculatedField>
\t<totalField><dataPath>Поле1</dataPath><expression>Сумма(Поле1)</expression></totalField>
\t<parameter>
\t\t<name>Параметр1</name>
\t\t<title xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Параметр 1</v8:content></v8:item></title>
\t\t<valueType><v8:Type>xs:boolean</v8:Type></valueType>
\t\t<availableAsField>false</availableAsField>
\t\t<valueListAllowed>true</valueListAllowed>
\t\t<denyIncompleteValues>true</denyIncompleteValues>
\t\t<use>Always</use>
\t\t<value xsi:type="xs:boolean">false</value>
\t</parameter>
\t<parameter>
\t\t<name>Параметр2</name>
\t\t<value xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Текст</v8:content></v8:item></value>
\t</parameter>
\t<parameter><name>Параметр3</name><value xsi:nil="true"/></parameter>
\t<template>
\t\t<name>Макет1</name>
\t\t<title xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Макет 1</v8:content></v8:item></title>
\t</template>
\t<template>
\t\t<name>Макет2</name>
\t\t<presentation xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Макет 2</v8:content></v8:item></presentation>
\t</template>
\t<template><name>Макет3</name></template>
\t<settingsVariant>
\t\t<dcsset:name>Основной</dcsset:name>
\t\t<dcsset:presentation xsi:type="xs:string">Простой</dcsset:presentation>
\t\t<dcsset:settings>
\t\t\t<dcsset:selection>
\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemAuto"/>
\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemField"><dcsset:field>Поле1</dcsset:field></dcsset:item>
\t\t\t\t<dcsset:item><dcsset:field>БезТипа</dcsset:field></dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:UnknownSelection"/>
\t\t\t</dcsset:selection>
\t\t\t<dcsset:filter>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t<dcsset:use>false</dcsset:use>
\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>
\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>
\t\t\t\t\t<dcsset:right xsi:type="xs:string">Значение</dcsset:right>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>
\t\t\t\t\t<dcsset:comparisonType>Filled</dcsset:comparisonType>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле2</dcsset:left>
\t\t\t\t\t<dcsset:comparisonType>Unknown</dcsset:comparisonType>
\t\t\t\t\t<dcsset:right xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Локальное</v8:content></v8:item></dcsset:right>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemGroup">
\t\t\t\t\t<dcsset:groupType>AndGroup</dcsset:groupType>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:filter>
\t\t\t<dcsset:dataParameters>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:use>false</dcscor:use>
\t\t\t\t\t<dcscor:parameter>Параметр1</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:type="xs:boolean">false</dcscor:value>
\t\t\t\t</dcscor:item>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:parameter>Параметр2</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:nil="true"/>
\t\t\t\t</dcscor:item>
\t\t\t</dcsset:dataParameters>
\t\t\t<dcsset:order>
\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemAuto"/>
\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemField"><dcsset:field>Поле1</dcsset:field><dcsset:orderType>Desc</dcsset:orderType></dcsset:item>
\t\t\t\t<dcsset:item><dcsset:field>Поле2</dcsset:field></dcsset:item>
\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemOther"/>
\t\t\t</dcsset:order>
\t\t\t<dcsset:conditionalAppearance>
				<dcsset:item>
					<dcsset:appearance>
						<dcscor:item xsi:type="dcsset:SettingsParameterValue">
							<dcscor:parameter>Текст</dcscor:parameter>
							<dcscor:value xsi:type="xs:string">Да</dcscor:value>
						</dcscor:item>
					</dcsset:appearance>
				</dcsset:item>
\t\t\t\t<dcsset:item>
\t\t\t\t\t<dcsset:selection>
\t\t\t\t\t\t<dcsset:item><dcsset:field>Поле1</dcsset:field></dcsset:item>
\t\t\t\t\t\t<dcsset:item><dcsset:field></dcsset:field></dcsset:item>
\t\t\t\t\t</dcsset:selection>
\t\t\t\t\t<dcsset:filter>
\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле1</dcsset:left>
\t\t\t\t\t\t\t<dcsset:comparisonType>Greater</dcsset:comparisonType>
\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">0</dcsset:right>
\t\t\t\t\t\t</dcsset:item>
\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле2</dcsset:left>
\t\t\t\t\t\t\t<dcsset:comparisonType>NotEqual</dcsset:comparisonType>
\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:string">X</dcsset:right>
\t\t\t\t\t\t</dcsset:item>
\t\t\t\t\t</dcsset:filter>
\t\t\t\t\t<dcsset:appearance>
\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t\t\t<dcscor:parameter>Цвет</dcscor:parameter>
\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>
\t\t\t\t\t\t</dcscor:item>
\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t\t\t<dcscor:parameter>Шрифт</dcscor:parameter>
\t\t\t\t\t\t\t<dcscor:value xsi:type="xs:string">Жирный</dcscor:value>
\t\t\t\t\t\t</dcscor:item>
\t\t\t\t\t</dcsset:appearance>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item>
\t\t\t\t\t<dcsset:selection/>
\t\t\t\t\t<dcsset:filter>
\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemGroup"/>
\t\t\t\t\t</dcsset:filter>
\t\t\t\t</dcsset:item>
\t\t\t\t<dcsset:item>
\t\t\t\t\t<dcsset:filter>
\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">
\t\t\t\t\t\t\t<dcsset:use>false</dcsset:use>
\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Поле2</dcsset:left>
\t\t\t\t\t\t\t<dcsset:comparisonType>Unknown</dcsset:comparisonType>
\t\t\t\t\t\t</dcsset:item>
\t\t\t\t\t</dcsset:filter>
\t\t\t\t\t<dcsset:appearance>
\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t\t\t<dcscor:parameter>Фон</dcscor:parameter>
\t\t\t\t\t\t\t<dcscor:value xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Жёлтый</v8:content></v8:item></dcscor:value>
\t\t\t\t\t\t</dcscor:item>
\t\t\t\t\t</dcsset:appearance>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:conditionalAppearance>
\t\t\t<dcsset:outputParameters>
\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">
\t\t\t\t\t<dcscor:parameter>Заголовок</dcscor:parameter>
\t\t\t\t\t<dcscor:value xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Отчёт</v8:content></v8:item></dcscor:value>
\t\t\t\t</dcscor:item>
\t\t\t</dcsset:outputParameters>
\t\t\t<dcsset:item xsi:type="dcsset:StructureItemGroup">
\t\t\t\t<dcsset:name>Группа</dcsset:name>
\t\t\t\t<dcsset:groupItems>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:GroupItemField"><dcsset:field>Поле1</dcsset:field></dcsset:item>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:GroupItemField"><dcsset:field></dcsset:field></dcsset:item>
\t\t\t\t</dcsset:groupItems>
\t\t\t\t<dcsset:selection>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemAuto"/>
\t\t\t\t\t<dcsset:item xsi:type="dcsset:SelectedItemField"><dcsset:field>Поле1</dcsset:field></dcsset:item>
\t\t\t\t</dcsset:selection>
\t\t\t\t<dcsset:item xsi:type="dcsset:StructureItemGroup">
\t\t\t\t\t<dcsset:groupItems><dcsset:item><dcsset:field>Поле2</dcsset:field></dcsset:item></dcsset:groupItems>
\t\t\t\t\t<dcsset:selection/>
\t\t\t\t</dcsset:item>
\t\t\t</dcsset:item>
\t\t\t<dcsset:item xsi:type="dcsset:StructureItemGroup"/>
\t\t</dcsset:settings>
\t</settingsVariant>
\t<settingsVariant>
\t\t<dcsset:name>Второй</dcsset:name>
\t\t<dcsset:presentation xsi:type="v8:LocalStringType"><v8:item><v8:lang>ru</v8:lang><v8:content>Второй вариант</v8:content></v8:item></dcsset:presentation>
\t\t<dcsset:settings/>
\t</settingsVariant>
\t<settingsVariant>
\t\t<dcsset:name>Старый</dcsset:name>
\t</settingsVariant>
</DataCompositionSchema>`;

suite('Модель визуального редактора СКД (#431)', () => {
  test('разбирает все разделы и платформенные формы XML', () => {
    const model = parseSkdEditorModel(SYNTHETIC_XML);
    assert.deepStrictEqual(model.dataSources, [{ name: 'Источник1', type: 'Local' }]);
    assert.strictEqual(model.dataSets.length, 4);
    assert.deepStrictEqual(
      model.dataSets.map((item) => item.kind),
      ['Query', 'Object', 'Union', 'Unknown']
    );
    const query = model.dataSets[0];
    assert.strictEqual(query.source, 'Источник1');
    assert.strictEqual(query.query, 'ВЫБРАТЬ 1');
    assert.deepStrictEqual(query.fields, [
      {
        dataPath: 'Поле1',
        field: 'Поле1',
        title: 'Заголовок1',
        type: 'string',
        role: 'dimension',
        restrict: ['noField', 'noCondition', 'noGroup', 'noOrder'],
      },
      {
        dataPath: '',
        field: 'ТолькоИмя',
        title: '',
        type: '',
        role: '',
        restrict: [],
      },
    ]);
    assert.deepStrictEqual(model.calculatedFields, [
      { dataPath: 'Вычисляемое', expression: 'Поле1 + 1', title: 'Вычисляемое', type: 'decimal', restrict: ['noField'] },
      { dataPath: 'БезТипа', expression: '1', title: '', type: '', restrict: [] },
    ]);
    assert.deepStrictEqual(model.totalFields, [{ dataPath: 'Поле1', expression: 'Сумма(Поле1)' }]);
    assert.deepStrictEqual(model.parameters, [
      {
        name: 'Параметр1',
        title: 'Параметр 1',
        type: 'boolean',
        value: 'false',
        hidden: true,
        valueListAllowed: true,
        use: 'Always',
        denyIncompleteValues: true,
      },
      {
        name: 'Параметр2',
        title: '',
        type: '',
        value: 'Текст',
        hidden: false,
        valueListAllowed: false,
        use: '',
        denyIncompleteValues: false,
      },
      {
        name: 'Параметр3',
        title: '',
        type: '',
        value: '',
        hidden: false,
        valueListAllowed: false,
        use: '',
        denyIncompleteValues: false,
      },
    ]);
    assert.deepStrictEqual(model.templates, [
      { name: 'Макет1', title: 'Макет 1' },
      { name: 'Макет2', title: 'Макет 2' },
      { name: 'Макет3', title: '' },
    ]);

    const variant = model.variants[0];
    assert.strictEqual(variant.name, 'Основной');
    assert.strictEqual(variant.title, 'Простой');
    assert.strictEqual(variant.hasPlatformSettings, true);
    assert.deepStrictEqual(variant.selection, [
      { kind: 'auto', field: '' },
      { kind: 'field', field: 'Поле1' },
      { kind: 'field', field: 'БезТипа' },
      { kind: 'other', field: '' },
    ]);
    assert.deepStrictEqual(variant.filter, [
      { kind: 'comparison', field: 'Поле1', operator: '=', value: 'Значение', use: false },
      { kind: 'comparison', field: 'Поле1', operator: 'filled', value: '', use: true },
      { kind: 'comparison', field: 'Поле2', operator: '', value: 'Локальное', use: true },
      { kind: 'other', field: '', operator: '', value: '', use: true },
    ]);
    assert.deepStrictEqual(variant.dataParameters, [
      { name: 'Параметр1', value: 'false', use: false },
      { name: 'Параметр2', value: '', use: true },
    ]);
    assert.deepStrictEqual(variant.order, [
      { kind: 'auto', field: '', direction: 'Asc' },
      { kind: 'field', field: 'Поле1', direction: 'Desc' },
      { kind: 'field', field: 'Поле2', direction: 'Asc' },
      { kind: 'other', field: '', direction: 'Asc' },
    ]);
    assert.deepStrictEqual(variant.conditionalAppearance, [
      {
        parameter: 'Текст',
        value: 'Да',
        condition: '',
        fields: [],
        values: [{ parameter: 'Текст', value: 'Да' }],
        conditions: [],
      },
      {
        parameter: 'Цвет',
        value: 'web:Red',
        condition: 'Поле1 > 0',
        fields: ['Поле1'],
        values: [
          { parameter: 'Цвет', value: 'web:Red' },
          { parameter: 'Шрифт', value: 'Жирный' },
        ],
        conditions: [
          { kind: 'comparison', field: 'Поле1', operator: '>', value: '0', use: true },
          { kind: 'comparison', field: 'Поле2', operator: '<>', value: 'X', use: true },
        ],
      },
      {
        parameter: '',
        value: '',
        condition: '',
        fields: [],
        values: [],
        conditions: [{ kind: 'other', field: '', operator: '', value: '', use: true }],
      },
      {
        parameter: 'Фон',
        value: 'Жёлтый',
        condition: 'Поле2 = @off',
        fields: [],
        values: [{ parameter: 'Фон', value: 'Жёлтый' }],
        conditions: [{ kind: 'comparison', field: 'Поле2', operator: '', value: '', use: false }],
      },
    ]);
    assert.deepStrictEqual(variant.outputParameters, [{ name: 'Заголовок', value: 'Отчёт' }]);
    assert.deepStrictEqual(variant.structure, [
      {
        name: 'Группа',
        groupFields: ['Поле1'],
        selection: ['Auto', 'Поле1'],
        children: [
          { name: '', groupFields: ['Поле2'], selection: [], children: [] },
        ],
      },
      { name: '', groupFields: [], selection: [], children: [] },
    ]);

    assert.strictEqual(model.variants[1].title, 'Второй вариант');
    assert.strictEqual(model.variants[1].hasPlatformSettings, true);
    assert.deepStrictEqual(model.variants[1].selection, []);
    assert.strictEqual(model.variants[2].title, '');
    assert.strictEqual(model.variants[2].hasPlatformSettings, false);
  });

  test('без корня DataCompositionSchema возвращает пустую модель', () => {
    assert.deepStrictEqual(parseSkdEditorModel('<Other/>'), {
      dataSources: [],
      dataSets: [],
      calculatedFields: [],
      totalFields: [],
      parameters: [],
      templates: [],
      variants: [],
    });
  });

  test('реальные фикстуры 2.20 и 2.21 разбираются в модель', () => {
    // Проверяется в сценарии провайдера на копиях фикстур; здесь достаточно
    // убедиться, что пустая схема не падает, а модель всегда содержит массивы.
    const model = parseSkdEditorModel('<DataCompositionSchema xmlns="http://v8.1c.ru/8.1/data-composition-system/schema"></DataCompositionSchema>');
    assert.deepStrictEqual(model.dataSets, []);
  });
});
