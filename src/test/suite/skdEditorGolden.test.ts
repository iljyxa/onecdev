import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { DataCompositionSchemaService, type SkdEditOperation } from '../../infra/xml/DataCompositionSchemaService';
import { parseSkdEditorModel } from '../../infra/xml/dcs/editorModel';

/**
 * Golden-проверки визуального редактора СКД на закоммиченном эталоне платформы 8.5.1
 * (`zapasy-variant-roundtrip-8.5.1.xml`) — без `example/`, поэтому выполняются в CI.
 * Каждый сценарий сравнивает ПОЛНЫЙ текст XML: правка должна менять только целевой
 * фрагмент, сохраняя канонический вывод платформы, типы значений и unknown-узлы.
 */
const ROOT = path.resolve(__dirname, '../../..');
const ROUNDTRIP_FIXTURE = path.join(ROOT, 'src/test/fixtures/dcs-settings-variant/zapasy-variant-roundtrip-8.5.1.xml');
const service = new DataCompositionSchemaService();

const toLf = (text: string): string => text.replace(/\r\n/g, '\n').replace(/^\ufeff/, '');
const fixture = (): string => toLf(fs.readFileSync(ROUNDTRIP_FIXTURE, 'utf-8'));

function replaceOnce(text: string, search: string, replacement: string): string {
  const at = text.indexOf(search);
  assert.ok(at >= 0, `в эталоне нет фрагмента:\n${search}`);
  return text.slice(0, at) + replacement + text.slice(at + search.length);
}

function apply(xml: string, operation: SkdEditOperation, value: string, extra: { variant?: string; index?: number } = {}) {
  return service.applyEditToXml(xml, {
    templatePath: 'Template.xml',
    operation,
    value,
    ...(extra.variant === undefined ? {} : { variant: extra.variant }),
    ...(extra.index === undefined ? {} : { index: extra.index }),
  });
}

suite('Golden визуального редактора СКД на эталоне платформы 8.5.1 (#431)', () => {
  test('update-filter: round-trip без изменений и точная вставка right в канон эталона', () => {
    const source = fixture();
    const unchanged = apply(source, 'update-filter', 'Номенклатура = _', { variant: 'Основной', index: 0 });
    assert.strictEqual(unchanged.changed, false);
    assert.strictEqual(unchanged.xml, source);

    const updated = apply(source, 'update-filter', 'Номенклатура = Товар', { variant: 'Основной', index: 0 });
    const expected = replaceOnce(
      source,
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Номенклатура</dcsset:left>',
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n'),
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Номенклатура</dcsset:left>',
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t\t<dcsset:right xsi:type="xs:string">Товар</dcsset:right>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n')
    );
    assert.strictEqual(updated.xml, expected);
  });

  test('update-filter/modify-filter: golden сохраняет viewMode, userSettingID и unknown-узлы', () => {
    const source = replaceOnce(
      fixture(),
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Номенклатура</dcsset:left>',
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n'),
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Номенклатура</dcsset:left>',
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
        '\t\t\t\t\t<dcsset:userSettingID>filter-golden-id</dcsset:userSettingID>',
        '\t\t\t\t\t<unknownFilter>keep</unknownFilter>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n')
    );
    const expected = replaceOnce(
      source,
      [
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
      ].join('\n'),
      [
        '\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t\t<dcsset:right xsi:type="xs:string">Товар</dcsset:right>',
        '\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
      ].join('\n')
    );
    assert.strictEqual(apply(source, 'update-filter', 'Номенклатура = Товар', { variant: 'Основной', index: 0 }).xml, expected);
    assert.strictEqual(apply(source, 'modify-filter', 'Номенклатура = Товар', { variant: 'Основной', index: 0 }).xml, expected);
  });

  test('modify-order: golden сохраняет unknown/viewMode/userSettingID и меняет только поле/направление', () => {
    const source = fixture();
    const unchanged = apply(source, 'modify-order', 'Номенклатура', { variant: 'Основной', index: 0 });
    assert.strictEqual(unchanged.changed, false);
    assert.strictEqual(unchanged.xml, source);

    const extended = replaceOnce(
      source,
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemField">',
        '\t\t\t\t\t<dcsset:field>Номенклатура</dcsset:field>',
        '\t\t\t\t\t<dcsset:orderType>Asc</dcsset:orderType>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n'),
      [
        '\t\t\t\t<dcsset:item xsi:type="dcsset:OrderItemField">',
        '\t\t\t\t\t<dcsset:field>Номенклатура</dcsset:field>',
        '\t\t\t\t\t<dcsset:orderType>Asc</dcsset:orderType>',
        '\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
        '\t\t\t\t\t<dcsset:userSettingID>order-golden-id</dcsset:userSettingID>',
        '\t\t\t\t\t<unknownOrder>keep</unknownOrder>',
        '\t\t\t\t</dcsset:item>',
      ].join('\n')
    );
    const expected = replaceOnce(
      extended,
      '\t\t\t\t\t<dcsset:orderType>Asc</dcsset:orderType>',
      '\t\t\t\t\t<dcsset:orderType>Desc</dcsset:orderType>'
    );
    const updated = apply(extended, 'modify-order', 'Номенклатура desc', { variant: 'Основной', index: 0 });
    assert.strictEqual(updated.xml, expected);
  });

  test('modify-conditionalAppearance: round-trip эталона и golden с несколькими параметрами/условиями/unknown', () => {
    const source = fixture();
    const unchanged = apply(
      source,
      'modify-conditionalAppearance',
      'ЦветТекста = web:Red when Количество < 0 for Количество',
      { variant: 'Основной', index: 0 }
    );
    assert.strictEqual(unchanged.changed, false);
    assert.strictEqual(unchanged.xml, source);

    const withExtraFilter = replaceOnce(
      source,
      [
        '\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Количество</dcsset:left>',
        '\t\t\t\t\t\t\t<dcsset:comparisonType>Less</dcsset:comparisonType>',
        '\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">0</dcsset:right>',
        '\t\t\t\t\t\t</dcsset:item>',
      ].join('\n'),
      [
        '\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Количество</dcsset:left>',
        '\t\t\t\t\t\t\t<dcsset:comparisonType>Less</dcsset:comparisonType>',
        '\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">0</dcsset:right>',
        '\t\t\t\t\t\t\t<dcsset:viewMode>Inaccessible</dcsset:viewMode>',
        '\t\t\t\t\t\t\t<dcsset:userSettingID>cond-golden-id</dcsset:userSettingID>',
        '\t\t\t\t\t\t\t<unknownCondition>keep</unknownCondition>',
        '\t\t\t\t\t\t</dcsset:item>',
        '\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemComparison">',
        '\t\t\t\t\t\t\t<dcsset:left xsi:type="dcscor:Field">Склад</dcsset:left>',
        '\t\t\t\t\t\t\t<dcsset:comparisonType>Equal</dcsset:comparisonType>',
        '\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:string">Основной</dcsset:right>',
        '\t\t\t\t\t\t</dcsset:item>',
        '\t\t\t\t\t\t<dcsset:item xsi:type="dcsset:FilterItemGroup"><dcsset:groupType>AndGroup</dcsset:groupType></dcsset:item>',
      ].join('\n')
    );
    const extended = replaceOnce(
      replaceOnce(
        withExtraFilter,
        [
          '\t\t\t\t\t\t\t<dcscor:parameter>ЦветТекста</dcscor:parameter>',
          '\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>',
          '\t\t\t\t\t\t</dcscor:item>',
        ].join('\n'),
        [
          '\t\t\t\t\t\t\t<dcscor:parameter>ЦветТекста</dcscor:parameter>',
          '\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>',
          '\t\t\t\t\t\t\t<dcsset:userSettingID>color-golden-id</dcsset:userSettingID>',
          '\t\t\t\t\t\t\t<unknownAppearance>keep</unknownAppearance>',
          '\t\t\t\t\t\t</dcscor:item>',
          '\t\t\t\t\t\t<dcscor:item xsi:type="dcsset:SettingsParameterValue">',
          '\t\t\t\t\t\t\t<dcscor:parameter>Шрифт</dcscor:parameter>',
          '\t\t\t\t\t\t\t<dcscor:value xsi:type="xs:string">Жирный</dcscor:value>',
          '\t\t\t\t\t\t</dcscor:item>',
        ].join('\n')
      ),
      [
        '\t\t\t\t\t\t</dcscor:item>',
        '\t\t\t\t\t</dcsset:appearance>',
        '\t\t\t\t</dcsset:item>',
        '\t\t\t</dcsset:conditionalAppearance>',
      ].join('\n'),
      [
        '\t\t\t\t\t\t</dcscor:item>',
        '\t\t\t\t\t</dcsset:appearance>',
        '\t\t\t\t\t<unknownAppearanceItem>keep</unknownAppearanceItem>',
        '\t\t\t\t</dcsset:item>',
        '\t\t\t</dcsset:conditionalAppearance>',
      ].join('\n')
    );

    let expected = replaceOnce(
      extended,
      [
        '\t\t\t\t\t<dcsset:selection>',
        '\t\t\t\t\t\t<dcsset:item>',
        '\t\t\t\t\t\t\t<dcsset:field>Количество</dcsset:field>',
        '\t\t\t\t\t\t</dcsset:item>',
        '\t\t\t\t\t</dcsset:selection>',
      ].join('\n'),
      [
        '\t\t\t\t\t<dcsset:selection>',
        '\t\t\t\t\t\t<dcsset:item>',
        '\t\t\t\t\t\t\t<dcsset:field>Количество</dcsset:field>',
        '\t\t\t\t\t\t</dcsset:item>',
        '\t\t\t\t\t\t<dcsset:item>',
        '\t\t\t\t\t\t\t<dcsset:field>Склад</dcsset:field>',
        '\t\t\t\t\t\t</dcsset:item>',
        '\t\t\t\t\t</dcsset:selection>',
      ].join('\n')
    );
    expected = replaceOnce(
      expected,
      [
        '\t\t\t\t\t\t\t<dcsset:comparisonType>Less</dcsset:comparisonType>',
        '\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">0</dcsset:right>',
      ].join('\n'),
      [
        '\t\t\t\t\t\t\t<dcsset:comparisonType>Greater</dcsset:comparisonType>',
        '\t\t\t\t\t\t\t<dcsset:right xsi:type="xs:decimal">5</dcsset:right>',
      ].join('\n')
    );
    expected = replaceOnce(
      expected,
      '\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Red</dcscor:value>',
      '\t\t\t\t\t\t\t<dcscor:value xsi:type="v8ui:Color">web:Blue</dcscor:value>'
    );

    const updated = apply(
      extended,
      'modify-conditionalAppearance',
      'ЦветТекста = web:Blue when Количество > 5 for Количество, Склад',
      { variant: 'Основной', index: 0 }
    );
    assert.strictEqual(updated.xml, expected);
  });

  test('update-parameter: golden канонического порядка флагов и сохранения unknown', () => {
    const source = replaceOnce(
      fixture(),
      [
        '\t\t<value xsi:type="xs:dateTime">0001-01-01T00:00:00</value>',
        '\t\t<useRestriction>false</useRestriction>',
        '\t</parameter>',
      ].join('\n'),
      [
        '\t\t<value xsi:type="xs:dateTime">0001-01-01T00:00:00</value>',
        '\t\t<useRestriction>false</useRestriction>',
        '\t\t<unknownParam>keep</unknownParam>',
        '\t</parameter>',
      ].join('\n')
    );
    const originalBlock = [
      '\t<parameter>',
      '\t\t<name>Период</name>',
      '\t\t<title xsi:type="v8:LocalStringType">',
      '\t\t\t<v8:item>',
      '\t\t\t\t<v8:lang>ru</v8:lang>',
      '\t\t\t\t<v8:content>Период</v8:content>',
      '\t\t\t</v8:item>',
      '\t\t</title>',
      '\t\t<valueType>',
      '\t\t\t<v8:Type>xs:dateTime</v8:Type>',
      '\t\t\t<v8:DateQualifiers>',
      '\t\t\t\t<v8:DateFractions>DateTime</v8:DateFractions>',
      '\t\t\t</v8:DateQualifiers>',
      '\t\t</valueType>',
      '\t\t<value xsi:type="xs:dateTime">0001-01-01T00:00:00</value>',
      '\t\t<useRestriction>false</useRestriction>',
      '\t\t<unknownParam>keep</unknownParam>',
      '\t</parameter>',
    ].join('\n');
    const expectedBlock = [
      '\t<parameter>',
      '\t\t<name>Период</name>',
      '\t\t<title xsi:type="v8:LocalStringType">',
      '\t\t\t<v8:item>',
      '\t\t\t\t<v8:lang>ru</v8:lang>',
      '\t\t\t\t<v8:content>Период</v8:content>',
      '\t\t\t</v8:item>',
      '\t\t</title>',
      '\t\t<valueType>',
      '\t\t\t<v8:Type>xs:dateTime</v8:Type>',
      '\t\t\t<v8:DateQualifiers>',
      '\t\t\t\t<v8:DateFractions>DateTime</v8:DateFractions>',
      '\t\t\t</v8:DateQualifiers>',
      '\t\t</valueType>',
      '\t\t<availableAsField>false</availableAsField>',
      '\t\t<valueListAllowed>true</valueListAllowed>',
      '\t\t<use>Always</use>',
      '\t\t<denyIncompleteValues>true</denyIncompleteValues>',
      '\t\t<value xsi:type="xs:dateTime">0001-01-01T00:00:00</value>',
      '\t\t<useRestriction>false</useRestriction>',
      '\t\t<unknownParam>keep</unknownParam>',
      '\t</parameter>',
    ].join('\n');
    const expected = replaceOnce(source, originalBlock, expectedBlock);
    const updated = apply(source, 'update-parameter', 'Период [Период]: dateTime @hidden @list @denyIncomplete @use(Always)');
    assert.strictEqual(updated.xml, expected);

    const model = parseSkdEditorModel(updated.xml);
    const period = model.parameters.find((parameter) => parameter.name === 'Период');
    assert.ok(period);
    assert.strictEqual(period.hidden, true);
    assert.strictEqual(period.valueListAllowed, true);
    assert.strictEqual(period.denyIncompleteValues, true);
    assert.strictEqual(period.use, 'Always');
  });
});
