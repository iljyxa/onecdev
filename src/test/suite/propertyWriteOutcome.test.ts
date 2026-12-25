import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigurationXmlEditor } from '../../infra/xml/ConfigurationXmlEditor';
import { ObjectXmlReader } from '../../infra/xml/ObjectXmlReader';
import { McpPropertyService } from '../../ui/mcp/McpPropertyService';
import { skipWithoutCorpus } from './support/corpus';
import * as vscode from 'vscode';
import { MetadataNode } from '../../ui/tree/TreeNode';

type ModifyOptions = Parameters<ConfigurationXmlEditor['modifyObjectProperty']>[1];

const CF = path.resolve(__dirname, '../../../example/2.21/src/cf');

/** Один реальный элемент каждого вида дочернего узла, у которого есть <Properties>. */
const TARGETS: readonly { readonly file: string; readonly options: Omit<ModifyOptions, 'propertyKey' | 'valueKind' | 'value'> }[] = [
  { file: 'Catalogs/Регионы.xml', options: { targetKind: 'Self', targetName: 'Регионы' } },
  { file: 'Documents/Заказ.xml', options: { targetKind: 'Attribute', targetName: 'Реквизит1' } },
  { file: 'Documents/Заказ.xml', options: { targetKind: 'TabularSection', targetName: 'ТабличнаяЧасть1' } },
  { file: 'Documents/Заказ.xml', options: { targetKind: 'Column', targetName: 'Реквизит1', tabularSectionName: 'ТабличнаяЧасть1' } },
  { file: 'InformationRegisters/КурсыВалют.xml', options: { targetKind: 'Dimension', targetName: 'Валюта' } },
  { file: 'InformationRegisters/КурсыВалют.xml', options: { targetKind: 'Resource', targetName: 'Курс' } },
  { file: 'Enums/PushУведомления.xml', options: { targetKind: 'EnumValue', targetName: 'ЗначениеПеречисления1' } },
  { file: 'HTTPServices/Chatbot.xml', options: { targetKind: 'URLTemplate', targetName: 'telegram' } },
  { file: 'HTTPServices/Chatbot.xml', options: { targetKind: 'Method', targetName: 'POST', urlTemplateName: 'telegram' } },
];

suite('Писатель свойств: повтор того же значения — успех без изменений (#147)', () => {
  const roots: string[] = [];
  teardown(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function copy(relative: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-property-outcome-'));
    roots.push(root);
    const target = path.join(root, path.basename(relative));
    fs.copyFileSync(path.join(CF, relative), target);
    return target;
  }

  for (const { file, options } of TARGETS) {
    test(`${options.targetKind} ${options.targetName}: первая правка changed, повтор — success без записи`, function () {
      skipWithoutCorpus(this);
      const xmlPath = copy(file);
      const editor = new ConfigurationXmlEditor();
      const edit: ModifyOptions = { ...options, propertyKey: 'Comment', valueKind: 'string', value: 'Комментарий #147' };

      const first = editor.modifyObjectProperty(xmlPath, edit);
      assert.deepStrictEqual(first, { success: true, changed: true, changedFiles: [xmlPath], warnings: [], errors: [] });
      const afterFirst = fs.readFileSync(xmlPath);

      const second = editor.modifyObjectProperty(xmlPath, edit);
      assert.deepStrictEqual(second, { success: true, changed: false, changedFiles: [], warnings: [], errors: [] });
      assert.ok(fs.readFileSync(xmlPath).equals(afterFirst), 'повтор переписал файл');
      assert.deepStrictEqual(new ObjectXmlReader().writePropertyInObject(xmlPath, edit), { status: 'unchanged' });
    });
  }

  test('элемент не найден — отказ с причиной, файл не тронут', function () {
    skipWithoutCorpus(this);
    const xmlPath = copy('Documents/Заказ.xml');
    const before = fs.readFileSync(xmlPath);
    const result = new ConfigurationXmlEditor().modifyObjectProperty(xmlPath, {
      targetKind: 'Attribute', targetName: 'НетТакого', propertyKey: 'Comment', valueKind: 'string', value: 'x',
    });
    assert.strictEqual(result.success, false);
    assert.deepStrictEqual(result.errors, ['Элемент "НетТакого" не найден в XML объекта.']);
    assert.ok(fs.readFileSync(xmlPath).equals(before));
  });

  test('у элемента нет <Properties> — отказ no-properties, файл не тронут', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-property-outcome-'));
    roots.push(root);
    const xmlPath = path.join(root, 'Битый.xml');
    fs.writeFileSync(xmlPath, '<MetaDataObject><Catalog><Properties/></Catalog></MetaDataObject>', 'utf-8');
    const outcome = new ObjectXmlReader().writePropertyInObject(xmlPath, {
      targetKind: 'Self', targetName: 'Битый', propertyKey: 'Comment', valueKind: 'string', value: 'x',
    });
    assert.deepStrictEqual(outcome, {
      status: 'refused', reason: 'no-properties', message: 'У выбранного элемента нет блока свойств <Properties>.',
    });
    assert.strictEqual(fs.readFileSync(xmlPath, 'utf-8'), '<MetaDataObject><Catalog><Properties/></Catalog></MetaDataObject>');
  });

  test('файл не читается — отказ read-failed; булев фасад даёт false', () => {
    const missing = path.join(os.tmpdir(), 'onecdev-нет-такого-файла-147.xml');
    const options: ModifyOptions = { targetKind: 'Self', targetName: 'X', propertyKey: 'Comment', valueKind: 'string', value: 'x' };
    assert.deepStrictEqual(new ObjectXmlReader().writePropertyInObject(missing, options), {
      status: 'refused', reason: 'read-failed', message: 'Не удалось прочитать файл объекта.',
    });
    assert.strictEqual(new ObjectXmlReader().updatePropertyInObject(missing, options), false);
  });

  test('MCP setProperty: повтор того же значения — success без changedFiles', function () {
    skipWithoutCorpus(this);
    const xmlPath = copy('Documents/Заказ.xml');
    const service = new McpPropertyService(new ConfigurationXmlEditor());
    const node = new MetadataNode({
      label: 'Реквизит1',
      nodeKind: 'Attribute',
      xmlPath,
      metaContext: { rootMetaKind: 'Document', ownerObjectXmlPath: xmlPath },
    }, vscode.TreeItemCollapsibleState.None);

    const first = service.setProperty(node, 'Comment', 'Комментарий #147');
    const second = service.setProperty(node, 'Comment', 'Комментарий #147');

    assert.strictEqual(first.success, true);
    assert.deepStrictEqual(first.changedFiles, [xmlPath]);
    assert.strictEqual(second.success, true, JSON.stringify(second));
    assert.strictEqual(second.changed, false);
    assert.deepStrictEqual(second.changedFiles, []);
  });
});

suite('Писатель типа: идемпотентный повтор и отказ с причиной (#360)', () => {
  const roots: string[] = [];
  teardown(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function copyFixture(relative: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-type-outcome-'));
    roots.push(root);
    const target = path.join(root, path.basename(relative));
    fs.copyFileSync(path.join(CF, relative), target);
    return target;
  }

  function writeTempXml(content: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-type-outcome-'));
    roots.push(root);
    const target = path.join(root, 'Объект.xml');
    fs.writeFileSync(target, content, 'utf-8');
    return target;
  }

  const STRING_TYPE = '<v8:Type>xs:string</v8:Type>\n<v8:Length>10</v8:Length>';

  test('modifyObjectType: первая смена changed, повтор того же типа — success без записи', function () {
    skipWithoutCorpus(this);
    const xmlPath = copyFixture('InformationRegisters/КурсыВалют.xml');
    const editor = new ConfigurationXmlEditor();
    const options = { targetKind: 'Dimension' as const, targetName: 'Валюта', typeInnerXml: STRING_TYPE };

    const first = editor.modifyObjectType(xmlPath, options);
    assert.deepStrictEqual(first, { success: true, changed: true, changedFiles: [xmlPath], warnings: [], errors: [] });
    const afterFirst = fs.readFileSync(xmlPath);

    const second = editor.modifyObjectType(xmlPath, options);
    assert.deepStrictEqual(second, {
      success: true, changed: false, changedFiles: [], warnings: ['Тип уже установлен.'], errors: [],
    });
    assert.ok(fs.readFileSync(xmlPath).equals(afterFirst), 'повтор переписал файл');
  });

  test('writeTypeInObject: changed/unchanged и булев фасад updateTypeInObject', function () {
    skipWithoutCorpus(this);
    const xmlPath = copyFixture('InformationRegisters/КурсыВалют.xml');
    const reader = new ObjectXmlReader();
    const options = { targetKind: 'Dimension' as const, targetName: 'Валюта', typeInnerXml: STRING_TYPE };

    assert.deepStrictEqual(reader.writeTypeInObject(xmlPath, options), { status: 'changed' });
    assert.deepStrictEqual(reader.writeTypeInObject(xmlPath, options), { status: 'unchanged' });
    assert.strictEqual(reader.updateTypeInObject(xmlPath, options), false);
  });

  test('writeTypeInObject: цель не найдена и Column без tabularSectionName — отказ target-not-found', function () {
    skipWithoutCorpus(this);
    const xmlPath = copyFixture('InformationRegisters/КурсыВалют.xml');
    const reader = new ObjectXmlReader();

    assert.deepStrictEqual(
      reader.writeTypeInObject(xmlPath, { targetKind: 'Dimension', targetName: 'НетТакого', typeInnerXml: STRING_TYPE }),
      { status: 'refused', reason: 'target-not-found', message: 'Элемент "НетТакого" не найден в XML объекта.' }
    );
    assert.deepStrictEqual(
      reader.writeTypeInObject(xmlPath, { targetKind: 'Column', targetName: 'Кол', typeInnerXml: STRING_TYPE }),
      { status: 'refused', reason: 'target-not-found', message: 'Элемент "Кол" не найден в XML объекта.' }
    );
  });

  test('writeTypeInObject: корневой элемент без <Properties> — отказ no-properties, файл не тронут', () => {
    const xmlPath = writeTempXml([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MetaDataObject>',
      '  <SessionParameter>',
      '    <Name>Параметр</Name>',
      '  </SessionParameter>',
      '</MetaDataObject>',
    ].join('\n'));
    const before = fs.readFileSync(xmlPath, 'utf-8');
    const outcome = new ObjectXmlReader().writeTypeInObject(xmlPath, {
      targetKind: 'SessionParameter',
      targetName: 'Параметр',
      typeInnerXml: STRING_TYPE,
    });

    assert.deepStrictEqual(outcome, {
      status: 'refused', reason: 'no-properties', message: 'У выбранного элемента нет блока свойств <Properties>.',
    });
    assert.strictEqual(fs.readFileSync(xmlPath, 'utf-8'), before);
  });

  test('writeTypeInObject: файл не читается — read-failed, modifyObjectType возвращает причину отказа', () => {
    const missing = path.join(os.tmpdir(), 'onecdev-нет-такого-файла-360.xml');
    const options = { targetKind: 'Dimension' as const, targetName: 'X', typeInnerXml: STRING_TYPE };
    const reader = new ObjectXmlReader();

    assert.deepStrictEqual(reader.writeTypeInObject(missing, options), {
      status: 'refused', reason: 'read-failed', message: 'Не удалось прочитать файл объекта.',
    });
    assert.strictEqual(reader.updateTypeInObject(missing, options), false);
    assert.deepStrictEqual(new ConfigurationXmlEditor().modifyObjectType(missing, options), {
      success: false, changed: false, changedFiles: [], warnings: [], errors: ['Не удалось прочитать файл объекта.'],
    });
  });
});
