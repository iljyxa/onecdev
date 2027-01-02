import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildFormSnapshot,
  extractModuleHandlers,
  formModulePath,
  formNameFromPath,
  hasModuleHandler,
  readFormVersion,
} from '../../infra/xml/form/FormEditorModel';
import {
  attributePropertySpecs,
  buildFormPropertyFields,
  commandPropertySpecs,
  elementPropertySpecs,
  formPropertySpecs,
  isFormBooleanProperty,
  parameterPropertySpecs,
} from '../../infra/xml/form/FormPropertySchema';
import {
  allowedEventsForKind,
  elementKindForTag,
  elementTagForKind,
  isContainerKind,
  isFormElementTag,
  previewKindFor,
} from '../../infra/xml/form/FormElementTags';
import type { FormElementKind } from '../../infra/xml/form/FormEditorTypes';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const FORM_20 = path.join(REPO_ROOT, 'example/2.20/src/cf/Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml');
const FORM_21 = path.join(REPO_ROOT, 'example/2.21/src/cf/CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml');

suite('FormEditorModel — модель формы и общая схема свойств', () => {
  test('строит модель реальной формы 2.20: элементы, реквизит, события и предпросмотр', () => {
    const xml = fs.readFileSync(FORM_20, 'utf-8');
    const snapshot = buildFormSnapshot(FORM_20, xml, '');
    assert.strictEqual(snapshot.formName, 'ФормаЭлемента');
    assert.strictEqual(snapshot.formatVersion, '2.20');
    assert.ok(snapshot.elements.some((element) => element.name === 'Наименование'));
    const table = snapshot.elements.find((element) => element.kind === 'table');
    assert.ok(table);
    assert.strictEqual(table.parent, null);
    assert.ok(table.children.length > 0, 'колонки таблицы попадают в дерево');
    assert.strictEqual(table.children[0].parent, table.name);
    assert.ok(table.allowedEvents.includes('OnActivateRow'));
    assert.deepStrictEqual(table.previewKind, 'table');
    assert.ok(snapshot.preview.some((node) => node.kind === 'table'));
    assert.strictEqual(snapshot.attributes[0].name, 'Объект');
    assert.strictEqual(snapshot.attributes[0].main, true);
    assert.match(snapshot.attributes[0].typeText, /CatalogObject\.Контрагенты/);

    const titleField = snapshot.properties.find((field) => field.key === 'Title');
    assert.ok(titleField);
    assert.strictEqual(titleField.label, 'Заголовок');
    assert.strictEqual(titleField.kind, 'string');
    const modeField = formPropertySpecs().find((spec) => spec.key === 'WindowOpeningMode');
    assert.ok(modeField);
    const fields = buildFormPropertyFields([modeField], {});
    assert.strictEqual(fields[0].kind, 'enum');
    assert.ok((fields[0].enumOptions ?? []).length >= 3);
  });

  test('форма 2.21 без элементов читается, версия берётся из Form', () => {
    const xml = fs.readFileSync(FORM_21, 'utf-8');
    const snapshot = buildFormSnapshot(FORM_21, xml, '');
    assert.strictEqual(snapshot.formatVersion, '2.21');
    assert.deepStrictEqual(snapshot.elements, []);
    assert.strictEqual(snapshot.formName, 'АЛКОВводРеквизитовОП');
    assert.strictEqual(snapshot.attributes.length, 0);
    assert.strictEqual(snapshot.commands.length, 0);
    assert.strictEqual(snapshot.parameters.length, 0);
  });

  test('пути, версия и обработчики модуля', () => {
    assert.strictEqual(formModulePath(path.join('root', 'Forms', 'Ф', 'Ext', 'Form.xml')), path.join('root', 'Forms', 'Ф', 'Ext', 'Form', 'Module.bsl'));
    assert.strictEqual(formNameFromPath(path.join('root', 'CommonForms', 'Общая', 'Ext', 'Form.xml')), 'Общая');
    assert.strictEqual(formNameFromPath(path.join('root', 'Forms', 'Форма', 'Ext', 'Form.xml')), 'Форма');
    assert.strictEqual(formNameFromPath(path.join('root', 'Неведомо', 'Имя', 'Ext', 'Form.xml')), 'Имя');
    assert.strictEqual(formNameFromPath(path.join('root', 'Forms')), 'Forms');
    assert.strictEqual(formNameFromPath('Form.xml'), 'Form');
    assert.strictEqual(readFormVersion('<Form version="2.20"/>'), '2.20');
    assert.strictEqual(readFormVersion('<Form/>'), '2.21');
    const moduleText = [
      'Процедура Первая()',
      'КонецПроцедуры',
      'Функция Вторая()',
      'КонецФункции',
      'procedure Third()',
      'endprocedure',
      'Процедура Первая()',
      'КонецПроцедуры',
    ].join('\n');
    assert.deepStrictEqual(extractModuleHandlers(moduleText), ['Первая', 'Вторая', 'Third']);
    assert.strictEqual(hasModuleHandler(moduleText, 'Вторая'), true);
    assert.strictEqual(hasModuleHandler(moduleText, 'Нет'), false);
    assert.strictEqual(hasModuleHandler('', 'Нет'), false);
  });

  test('синтетическая форма покрывает параметры, команды, события callType и отсутствующие блоки', () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" version="2.20">',
      '\t<Title>',
      '\t\t<v8:item><v8:lang>ru</v8:lang><v8:content>Заголовок формы</v8:content></v8:item>',
      '\t</Title>',
      '\t<AutoTitle>true</AutoTitle>',
      '\t<Width>60</Width>',
      '\t<Events>',
      '\t\t<NotEvent/>',
      '\t\t<Event name="OnOpen"/>',
      '\t</Events>',
      '\t<ChildItems>',
      '\t\t<UsualGroup name="Группа" id="1">',
      '\t\t\t<Title><v8:item><v8:lang>ru</v8:lang><v8:content>Группа</v8:content></v8:item></Title>',
      '\t\t\t<ToolTip><v8:item><v8:lang>ru</v8:lang><v8:content>Подсказка</v8:content></v8:item></ToolTip>',
      '\t\t\t<InputHint><v8:item><v8:lang>ru</v8:lang><v8:content>Ввод</v8:content></v8:item></InputHint>',
      '\t\t\t<Visible>false</Visible>',
      '\t\t\t<Group>Vertical</Group>',
      '\t\t\t<ChildItems>',
      '\t\t\t\t<InputField name="Поле" id="2">',
      '\t\t\t\t\t<DataPath>Объект.Имя</DataPath>',
      '\t\t\t\t\t<MaxWidth>abc</MaxWidth>',
      '\t\t\t\t\t<Events>',
      '\t\t\t\t\t\t<Event name="OnChange" callType="After">ПолеПриИзменении</Event>',
      '\t\t\t\t\t\t<Event/>',
      '\t\t\t\t\t</Events>',
      '\t\t\t\t\t<ContextMenu name="ПолеКонтекстноеМеню" id="3"/>',
      '\t\t\t\t</InputField>',
      '\t\t\t\t<LabelDecoration name="Надпись" id="4">',
      '\t\t\t\t\t<Title><v8:item><v8:lang>ru</v8:lang><v8:content>Надпись</v8:content></v8:item></Title>',
      '\t\t\t\t</LabelDecoration>',
      '\t\t\t\t<Button name="Кнопка" id="5">',
      '\t\t\t\t\t<CommandName>Form.Command.Команда</CommandName>',
      '\t\t\t\t\t<Title>Кнопка</Title>',
      '\t\t\t\t</Button>',
      '\t\t\t\t<ChartField name="Диаграмма" id="6"/>',
      '\t\t\t</ChildItems>',
      '\t\t</UsualGroup>',
      '\t\t<CheckBoxField name="Флажок" id="7">',
      '\t\t\t<ChildItems/>',
      '\t\t</CheckBoxField>',
      '\t\t<InputField id="8"/>',
      '\t\t<LabelDecoration name="БезId"/>',
      '\t</ChildItems>',
      '\t<Attributes>',
      '\t\t<NotAttribute/>',
      '\t\t<Attribute name="Реквизит" id="1">',
      '\t\t\t<Type><v8:Type>xs:string</v8:Type></Type>',
      '\t\t\t<Title><v8:item><v8:lang>ru</v8:lang><v8:content>Реквизит</v8:content></v8:item></Title>',
      '\t\t\t<SavedData>true</SavedData>',
      '\t\t\t<FillChecking>ShowError</FillChecking>',
      '\t\t</Attribute>',
      '\t\t<Attribute name="БезТипа" id="2"><Type/></Attribute>',
      '\t\t<Attribute id="3"/>',
      '\t\t<Attribute name="БезId3"/>',
      '\t\t<Attribute name="БезБлока"/>',
      '\t</Attributes>',
      '\t<Parameters>',
      '\t\t<NotParameter/>',
      '\t\t<Parameter name="Параметр" id="1">',
      '\t\t\t<Type><v8:Type>xs:string</v8:Type></Type>',
      '\t\t\t<KeyParameter>true</KeyParameter>',
      '\t\t</Parameter>',
      '\t\t<Parameter name="Пустой" id="2"><Type/></Parameter>',
      '\t\t<Parameter id="3"/>',
      '\t\t<Parameter name="БезId4"/>',
      '\t\t<Parameter name="БезТипаПараметр" id="5"/>',
      '\t</Parameters>',
      '\t<Commands>',
      '\t\t<NotCommand/>',
      '\t\t<Command name="Команда" id="1">',
      '\t\t\t<Title><v8:item><v8:lang>ru</v8:lang><v8:content>Команда</v8:content></v8:item></Title>',
      '\t\t\t<Action callType="After">КомандаОбработка</Action>',
      '\t\t\t<Action>Вторая</Action>',
      '\t\t\t<Shortcut>Ctrl+K</Shortcut>',
      '\t\t\t<Representation>Text</Representation>',
      '\t\t</Command>',
      '\t\t<Command name="БезДействий" id="2"/>',
      '\t\t<Command id="3"/>',
      '\t\t<Command name="БезId5"/>',
      '\t\t<Command name="ПустаяКоманда" id="5"><Action/></Command>',
      '\t</Commands>',
      '</Form>',
    ].join('\n');
    const snapshot = buildFormSnapshot(path.join('root', 'Forms', 'Форма', 'Ext', 'Form.xml'), xml, '');
    assert.strictEqual(snapshot.title, 'Заголовок формы');
    assert.strictEqual(snapshot.properties.find((field) => field.key === 'AutoTitle')?.value, true);
    assert.strictEqual(snapshot.properties.find((field) => field.key === 'Width')?.value, 60);
    const group = snapshot.elements[0];
    assert.strictEqual(group.kind, 'group');
    assert.strictEqual(group.properties.find((field) => field.key === 'Visible')?.value, false);
    const field = group.children[0];
    assert.strictEqual(field.kind, 'input');
    assert.strictEqual(field.properties.find((item) => item.key === 'MaxWidth')?.value, 'abc');
    assert.deepStrictEqual(field.events, [{ name: 'OnChange', handler: 'ПолеПриИзменении', callType: 'After' }]);
    assert.ok(group.children.some((child) => child.kind === 'label'));
    assert.ok(group.children.some((child) => child.kind === 'button' && child.commandName === 'Form.Command.Команда'));
    assert.ok(group.children.some((child) => child.kind === 'unknown'));
    assert.strictEqual(snapshot.elements[1].children.length, 0);
    assert.ok(snapshot.elements.some((element) => element.name === '' && element.id === '8'));
    assert.ok(snapshot.elements.some((element) => element.name === 'БезId' && element.id === ''));
    assert.deepStrictEqual(snapshot.formEvents, [{ name: 'OnOpen', handler: '' }]);
    assert.strictEqual(snapshot.attributes.length, 5);
    assert.strictEqual(snapshot.attributes[0].savedData, true);
    assert.strictEqual(snapshot.attributes[1].typeText, '');
    assert.strictEqual(snapshot.attributes[2].name, '');
    assert.strictEqual(snapshot.attributes[2].id, '3');
    assert.deepStrictEqual(snapshot.attributes[2].types, []);
    assert.strictEqual(snapshot.attributes[2].typeText, '');
    assert.strictEqual(snapshot.attributes[2].main, false);
    assert.strictEqual(snapshot.attributes[2].savedData, false);
    assert.strictEqual(snapshot.attributes[3].name, 'БезId3');
    assert.strictEqual(snapshot.attributes[3].id, '');
    assert.strictEqual(snapshot.attributes[4].name, 'БезБлока');
    assert.deepStrictEqual(snapshot.attributes[4].types, []);
    assert.strictEqual(snapshot.parameters.length, 5);
    assert.strictEqual(snapshot.parameters[0].key, true);
    assert.strictEqual(snapshot.parameters[1].typeText, '');
    assert.strictEqual(snapshot.parameters[2].name, '');
    assert.strictEqual(snapshot.parameters[2].id, '3');
    assert.strictEqual(snapshot.parameters[3].name, 'БезId4');
    assert.strictEqual(snapshot.parameters[3].id, '');
    assert.strictEqual(snapshot.parameters[4].name, 'БезТипаПараметр');
    assert.strictEqual(snapshot.parameters[4].typeText, '');
    assert.strictEqual(snapshot.commands.length, 5);
    assert.strictEqual(snapshot.commands[0].actions.length, 2);
    assert.strictEqual(snapshot.commands[0].actions[0].callType, 'After');
    assert.strictEqual(snapshot.commands[1].actions.length, 0);
    assert.strictEqual(snapshot.commands[2].name, '');
    assert.strictEqual(snapshot.commands[2].id, '3');
    assert.strictEqual(snapshot.commands[3].name, 'БезId5');
    assert.strictEqual(snapshot.commands[3].id, '');
    assert.deepStrictEqual(snapshot.commands[4].actions, [{ handler: '' }]);
  });

  test('минимальная форма без контейнеров и с пустыми секциями', () => {
    const xml = '<Form version="2.20"></Form>';
    const snapshot = buildFormSnapshot('Форма.xml', xml, '');
    assert.strictEqual(snapshot.formName, 'Форма');
    assert.strictEqual(snapshot.title, 'Форма');
    assert.deepStrictEqual(snapshot.elements, []);
    assert.strictEqual(snapshot.properties.find((field) => field.key === 'Title')?.value, '');
    const emptyTitle = buildFormSnapshot('Форма.xml', '<Form version="2.20"><Title></Title></Form>', '');
    assert.strictEqual(emptyTitle.title, 'Форма');
    const selfClosed = '<Form version="2.20"><ChildItems/><Attributes/><Commands/><Parameters/></Form>';
    const empty = buildFormSnapshot('Форма.xml', selfClosed, '');
    assert.deepStrictEqual(empty.elements, []);
    assert.deepStrictEqual(empty.attributes, []);
    assert.deepStrictEqual(empty.commands, []);
    assert.deepStrictEqual(empty.parameters, []);
  });
});

suite('FormPropertySchema и FormElementTags — общая схема и реестр видов', () => {
  test('поля строятся для всех видов и источников значений', () => {
    const kinds: FormElementKind[] = [
      'group', 'columnGroup', 'input', 'check', 'radio', 'label', 'labelField',
      'picture', 'picField', 'calendar', 'table', 'pages', 'page', 'button',
      'cmdBar', 'popup', 'buttonGroup', 'unknown',
    ];
    for (const kind of kinds) {
      const specs = elementPropertySpecs(kind);
      assert.ok(specs.length > 0, `нет свойств у ${kind}`);
      const fields = buildFormPropertyFields(specs, { Title: 'Т', Visible: true, Width: 10, TitleLocation: 'Left' });
      assert.strictEqual(fields[0].key, 'Title');
      assert.strictEqual(fields.find((field) => field.key === 'Visible')?.value, true);
    }
    assert.ok(elementPropertySpecs('group').some((spec) => spec.key === 'Group'));
    assert.ok(formPropertySpecs().length > 0);
    assert.ok(attributePropertySpecs().length > 0);
    assert.ok(commandPropertySpecs().length > 0);
    assert.ok(parameterPropertySpecs().length > 0);
    const fields = buildFormPropertyFields(elementPropertySpecs('input'), {
      Visible: undefined,
      MultiLine: undefined,
      Width: undefined,
      DataPath: undefined,
      Title: undefined,
    });
    assert.strictEqual(fields.find((field) => field.key === 'Visible')?.value, false);
    assert.strictEqual(fields.find((field) => field.key === 'DataPath')?.value, '');
    assert.strictEqual(buildFormPropertyFields(formPropertySpecs(), {}).length, formPropertySpecs().length);
    assert.strictEqual(isFormBooleanProperty('Visible'), true);
    assert.strictEqual(isFormBooleanProperty('MultiLine'), true);
    assert.strictEqual(isFormBooleanProperty('Autonumbering'), true);
    assert.strictEqual(isFormBooleanProperty('Title'), false);
    const groupField = buildFormPropertyFields(elementPropertySpecs('group'), { Group: 'Vertical' }).find((field) => field.key === 'Group');
    assert.ok(groupField);
    assert.strictEqual(groupField.label, 'Группировка');
    assert.strictEqual(groupField.value, 'Vertical');

    const customFields = buildFormPropertyFields([
      { key: 'FillChecking', kind: 'enum' },
      { key: 'Group', kind: 'enum', enumKey: 'ElementGroup' },
      { key: 'UnknownEnum', kind: 'enum' },
      { key: 'MultiLine', kind: 'boolean' },
      { key: 'Visible', kind: 'boolean' },
      { key: 'Title', kind: 'string' },
      { key: 'UnknownLabel', kind: 'string' },
    ], { Visible: true, Title: null });
    assert.strictEqual(customFields[0].value, 'DontCheck');
    assert.strictEqual(customFields[1].value, 'Vertical');
    assert.strictEqual(customFields[2].value, '');
    assert.strictEqual(customFields[3].value, false);
    assert.strictEqual(customFields[4].value, true);
    assert.strictEqual(customFields[5].value, '');
    assert.strictEqual(customFields[6].label, 'UnknownLabel');
    assert.strictEqual(customFields[5].label, 'Заголовок');
  });

  test('реестр тегов, контейнеров и событий', () => {
    assert.strictEqual(elementKindForTag('InputField'), 'input');
    assert.strictEqual(elementKindForTag('Неизвестно'), 'unknown');
    assert.strictEqual(elementTagForKind('input'), 'InputField');
    assert.strictEqual(elementTagForKind('unknown'), undefined);
    assert.strictEqual(isFormElementTag('InputField'), true);
    assert.strictEqual(isFormElementTag('ContextMenu'), false);
    assert.strictEqual(isFormElementTag('toString'), false);
    assert.strictEqual(isContainerKind('group'), true);
    assert.strictEqual(isContainerKind('input'), false);
    assert.strictEqual(previewKindFor('unknown'), 'field');
    assert.deepStrictEqual(allowedEventsForKind('button'), ['Click']);
    assert.deepStrictEqual(allowedEventsForKind('unknown'), []);
    assert.deepStrictEqual(allowedEventsForKind('toString' as FormElementKind), []);
  });
});
