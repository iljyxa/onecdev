import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CfeBorrowService } from '../../infra/cfe/CfeBorrowService';
import { CfeDiffService } from '../../infra/cfe/CfeDiffService';
import { CfePatchMethodService } from '../../infra/cfe/CfePatchMethodService';
import { FormInfoService } from '../../infra/xml/form/FormInfoService';
import {
  extractChildMetaElementXml, extractNestingAwareBlock, extractSimpleTag, findNestingAwareElementRange,
} from '../../infra/xml/XmlUtils';

const EXAMPLE = path.resolve(__dirname, '../../../example/2.21/src');
const FIXTURE = path.resolve(__dirname, '../../../src/test/fixtures/cfe-interceptors');
const OWNER = 'Catalogs/Контрагенты.xml';
const OBJECT_MODULE = path.join('Catalogs', 'Контрагенты', 'Ext', 'ObjectModule.bsl');
const FORM = 'Catalogs/Контрагенты/Forms/ФормаЭлемента';
const FORM_XML = path.join(FORM, 'Ext', 'Form.xml');
const FORM_MODULE = path.join(FORM, 'Ext', 'Form', 'Module.bsl');
const GUID = ' uuid="[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"';

function read(root: string, file: string): string {
  return fs.readFileSync(path.join(root, file), 'utf-8');
}

suite('Сервисы CFE на выгрузке EVOLC из Конфигуратора (#17)', () => {
  let temp: string;
  let cf: string;
  let cfe: string;

  setup(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-evolc-interceptors-'));
    cf = path.join(temp, 'cf');
    cfe = path.join(temp, 'EVOLC');
    fs.cpSync(path.join(EXAMPLE, 'cf'), cf, { recursive: true });
    fs.cpSync(path.join(EXAMPLE, 'cfe', 'EVOLC'), cfe, { recursive: true });
    fs.cpSync(path.join(FIXTURE, 'cf'), cf, { recursive: true });
    fs.cpSync(path.join(FIXTURE, 'cfe'), cfe, { recursive: true });
  });

  teardown(() => fs.rmSync(temp, { recursive: true, force: true }));

  test('заимствует справочник, форму и ИНН с исходными UUID из выгрузки', () => {
    const target = path.join(temp, 'clean');
    fs.mkdirSync(target);
    const config = read(cfe, 'Configuration.xml');
    const configChildren = findNestingAwareElementRange(config, 'ChildObjects');
    assert.ok(configChildren);
    fs.writeFileSync(
      path.join(target, 'Configuration.xml'),
      `${config.slice(0, configChildren.start)}<ChildObjects/>${config.slice(configChildren.end)}`
    );

    const borrow = new CfeBorrowService();
    assert.strictEqual(borrow.isObjectBorrowed(target, 'Catalog', 'Контрагенты'), false);
    assert.strictEqual(borrow.borrowObject(cf, target, 'Catalog', 'Контрагенты').alreadyBorrowed, false);
    assert.strictEqual(borrow.borrowForm(cf, target, 'Catalog', 'Контрагенты', 'ФормаЭлемента').alreadyBorrowed, false);
    assert.strictEqual(borrow.borrowChild(cf, target, 'Catalog', 'Контрагенты', 'Attribute', 'ИНН').alreadyBorrowed, false);
    assert.strictEqual(borrow.isObjectBorrowed(target, 'Catalog', 'Контрагенты'), true);

    const actual = read(target, OWNER);
    const platform = read(cfe, OWNER);
    assert.deepStrictEqual(extractNestingAwareBlock(actual, 'Properties'), extractNestingAwareBlock(platform, 'Properties'));
    assert.match(actual, /<Form>ФормаЭлемента<\/Form>/);
    assert.match(platform, /<Form>ФормаЭлемента<\/Form>/);
    assert.strictEqual(
      read(target, `${FORM}.xml`).replace(new RegExp(GUID), ' uuid="UUID"'),
      read(cfe, `${FORM}.xml`).replace(new RegExp(GUID), ' uuid="UUID"')
    );
    assert.match(read(target, FORM_XML), /<BaseForm\b/);
    assert.match(read(cfe, FORM_XML), /<InputField name="Актуальность"/);

    const actualInn = extractChildMetaElementXml(actual, 'Attribute', 'ИНН');
    const platformInn = extractChildMetaElementXml(platform, 'Attribute', 'ИНН');
    assert.ok(actualInn && platformInn);
    for (const tag of ['Name', 'ObjectBelonging', 'ExtendedConfigurationObject']) {
      assert.strictEqual(extractSimpleTag(actualInn, tag), extractSimpleTag(platformInn, tag));
    }
    assert.strictEqual(extractNestingAwareBlock(actualInn, 'Type'), extractNestingAwareBlock(platformInn, 'Type'));
  });

  test('распознаёт аннотации BSL, событие формы и статус реальной вставки', () => {
    const diff = new CfeDiffService();
    const analyze = () => diff.analyze({ extensionPath: cfe, configPath: cf, mode: 'transfer' });
    const result = analyze();
    const catalog = result.objects.find((object) => object.ref === 'Catalog.Контрагенты');
    assert.ok(catalog?.borrowed);
    assert.deepStrictEqual(
      catalog.interceptors.map(({ type, method, filePath, line }) => [type, method, path.relative(cfe, filePath), line]),
      [
        ['Перед', 'ПриКопировании', OBJECT_MODULE, 2],
        ['Вместо', 'ПриУстановкеНовогоКода', OBJECT_MODULE, 7],
        ['ИзменениеИКонтроль', 'ПередЗаписью', OBJECT_MODULE, 13],
        ['После', 'OnReadAtServer', FORM_MODULE, 3],
      ].sort((a, b) => String(a[2]).localeCompare(String(b[2]), 'ru'))
    );
    assert.deepStrictEqual(result.transferChecks.map(({ status, startLine, endLine }) => [status, startLine, endLine]), [
      ['not_transferred', 22, 24],
    ]);
    const target = read(cf, OBJECT_MODULE).replace('Справочники.Регионы.СПБ', 'Справочники.Регионы.МСК');
    fs.writeFileSync(path.join(cf, OBJECT_MODULE), target);
    assert.deepStrictEqual(analyze().transferChecks.map(({ status }) => status), ['transferred']);
  });

  test('отчёт формы показывает режим After для события EVOLC', () => {
    const service = new FormInfoService();
    assert.deepStrictEqual(service.info({ formPath: path.join(cfe, FORM_XML) }).events, [
      'OnReadAtServer[After] -> ев_ПриЧтенииНаСервереПосле',
    ]);
    assert.ok(service.info({ formPath: path.join(cf, FORM_XML) }).events.includes(
      'OnReadAtServer -> ПриЧтенииНаСервере'
    ));
  });

  test('учитывает только привязанные перехватчики событий верхнего уровня формы', () => {
    const diff = new CfeDiffService();
    const formInterceptors = () => {
      const result = diff.analyze({ extensionPath: cfe });
      return result.objects.flatMap(({ interceptors }) => interceptors)
        .filter(({ filePath }) => path.relative(cfe, filePath) === FORM_MODULE)
        .map(({ type, method }) => [type, method]);
    };
    const file = path.join(cfe, FORM_XML);
    const xml = read(cfe, FORM_XML);
    const handler = 'ев_ПриЧтенииНаСервереПосле';
    fs.writeFileSync(
      path.join(cfe, FORM_MODULE),
      read(cfe, FORM_MODULE).replace(`${handler}(`, `${handler}\r\n(`)
    );
    const events = [
      `<Event name="OnOpen" callType="Before">${handler.toUpperCase()}</Event>`,
      `<Event name="OnClose" callType="Override">${handler}</Event>`,
      `<Event name="Unknown" callType="constructor">${handler}</Event>`,
      `<Event name="OwnEvent">${handler}</Event>`,
      '<Event name="Missing" callType="After">НетТакойПроцедуры</Event>',
      `<Event callType="After">${handler}</Event>`,
    ];
    fs.writeFileSync(file, xml.replace('</Events>', `${events.join('\n')}\n</Events>`));
    assert.deepStrictEqual(formInterceptors(), [
      ['После', 'OnReadAtServer'], ['Перед', 'OnOpen'], ['Вместо', 'OnClose'],
    ]);

    // События в BaseForm не принадлежат модулю расширения.
    fs.writeFileSync(file, `<Form><BaseForm><Events>${events.join('')}</Events></BaseForm></Form>`);
    assert.deepStrictEqual(formInterceptors(), []);
    fs.writeFileSync(file, '<Other/>');
    assert.deepStrictEqual(formInterceptors(), []);
    fs.unlinkSync(file);
    assert.deepStrictEqual(formInterceptors(), []);
  });

  test('дописывает перехватчик к настоящему модулю EVOLC и сохраняет вставку', () => {
    const before = read(cfe, FORM_MODULE);
    const originalObjectModule = read(cfe, OBJECT_MODULE);
    const result = new CfePatchMethodService().addMethodInterceptor({
      extensionPath: cfe,
      modulePath: 'Catalog.Контрагенты.Form.ФормаЭлемента',
      methodName: 'ПриСозданииНаСервере',
      interceptorType: 'After',
    });
    const modulePath = path.join(cfe, FORM_MODULE);
    assert.strictEqual(result.created, false);
    assert.strictEqual(result.decorator, '&После');
    assert.strictEqual(result.procedureName, 'ев_ПриСозданииНаСервере');
    assert.deepStrictEqual(result.changedFiles, [modulePath]);
    const after = read(cfe, FORM_MODULE);
    assert.ok(after.startsWith(before));
    assert.strictEqual(read(cfe, OBJECT_MODULE), originalObjectModule);
    assert.match(after.slice(before.length), /&После\("ПриСозданииНаСервере"\)\r\nПроцедура ев_ПриСозданииНаСервере\(\)/);
    const diff = new CfeDiffService().analyze({ extensionPath: cfe, configPath: cf, mode: 'transfer' });
    assert.deepStrictEqual(diff.transferChecks.map(({ status }) => status), ['not_transferred']);
  });
});
