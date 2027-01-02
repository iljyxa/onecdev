import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FormToolsService } from '../../infra/xml';
import { resolveFormatRuleset } from '../../infra/xml/format/formatRegistry';
import { buildFormSnapshot } from '../../infra/xml/form/FormEditorModel';
import {
  buildActionXml,
  buildCommandXml,
  buildEventXml,
  buildFormXmlFromDefinition,
  buildParameterXml,
} from '../../infra/xml/form/FormBuilders';
import { ensureModuleHandler, defaultHandlerName } from '../../infra/xml/form/FormModuleEditor';
import {
  FormEditorConflictError,
  FormEditorSession,
  isFormEditorOperation,
  type FormEditorOperation,
  type FormEditorSnapshot,
} from '../../infra/xml/form';
import {
  addAttributeXml,
  addCommandXml,
  addElementXml,
  addParameterXml,
  bindEventXml,
  moveFormElementXml,
  renameFormElementXml,
  setFormPropertyXml,
  unbindEventXml,
  updateCommandXml,
  updateElementPropertyXml,
} from '../../infra/xml/form/FormEditorMutations';
import {
  insertElementXml,
  moveElementXml,
  removeElementXml,
  rootFormRange,
  walkElements,
  findElementRange,
  findDirectChild,
  findRootChildItems,
} from '../../infra/xml/form/FormEditorXml';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const FORM_20 = path.join(REPO_ROOT, 'example/2.20/src/cf/Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml');
const MODULE_20 = path.join(REPO_ROOT, 'example/2.20/src/cf/Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl');
const FORM_21 = path.join(REPO_ROOT, 'example/2.21/src/cf/CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml');
const FORMAT_CASES = [
  {
    version: '2.20',
    form: path.join(REPO_ROOT, 'example/2.20/src/cf/Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form.xml'),
  },
  {
    version: '2.21',
    form: path.join(REPO_ROOT, 'example/2.21/src/cf/Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form.xml'),
  },
] as const;

interface Fixture {
  readonly root: string;
  readonly formPath: string;
  readonly modulePath: string;
  dispose(): void;
}

function makeFixture(
  sourceForm: string,
  options: { readonly withModule?: boolean; readonly xmlOverride?: string; readonly sourceModule?: boolean } = {},
): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-form-editor-'));
  const formPath = path.join(root, 'Catalogs', 'Тест', 'Forms', 'Форма', 'Ext', 'Form.xml');
  const modulePath = path.join(root, 'Catalogs', 'Тест', 'Forms', 'Форма', 'Ext', 'Form', 'Module.bsl');
  fs.mkdirSync(path.dirname(formPath), { recursive: true });
  if (options.xmlOverride !== undefined) {
    fs.writeFileSync(formPath, options.xmlOverride, 'utf-8');
  } else {
    fs.copyFileSync(sourceForm, formPath);
  }
  const sourceModule = path.join(path.dirname(sourceForm), 'Form', 'Module.bsl');
  if (options.sourceModule === true && fs.existsSync(sourceModule)) {
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    fs.copyFileSync(sourceModule, modulePath);
  } else if (options.withModule) {
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    if (options.xmlOverride === undefined) {
      fs.copyFileSync(MODULE_20, modulePath);
    }
  }
  return {
    root,
    formPath,
    modulePath,
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function expectOperationError(session: FormEditorSession, operation: FormEditorOperation, pattern: RegExp): void {
  assert.throws(() => session.apply(operation), pattern);
}

/** Сценарий golden/round-trip: свойства, поле, кнопка, таблица, параметр, команда и обработчики. */
function applyFormEditScenario(session: FormEditorSession): void {
  session.apply({ type: 'setFormProperty', patch: { properties: { WindowOpeningMode: 'DontBlock' } } });
  session.apply({
    type: 'updateElementProperty',
    payload: { element: 'Наименование', key: 'DataPath', value: 'Объект.Code' },
  });
  session.apply({
    type: 'addAttribute',
    payload: { name: 'ТаблицаДанных', title: 'Таблица данных', type: 'ValueTable' },
  });
  session.apply({
    type: 'addElement',
    payload: { kind: 'input', name: 'ПолеНовое', title: 'Поле', path: 'Объект.Наименование' },
  });
  session.apply({
    type: 'addParameter',
    payload: { name: 'ПараметрНовый', type: 'string(20)', key: true },
  });
  session.apply({
    type: 'addCommand',
    payload: { name: 'КомандаНовая', title: 'Команда', action: 'КомандаНоваяОбработка' },
  });
  session.apply({
    type: 'addElement',
    payload: { kind: 'button', name: 'КнопкаНовая', title: 'Кнопка', command: 'КомандаНовая' },
  });
  session.apply({
    type: 'addElement',
    payload: { kind: 'table', name: 'ТаблицаНовая', title: 'Таблица', path: 'ТаблицаДанных' },
  });
  session.apply({ type: 'bindEvent', payload: { element: 'ПолеНовое', event: 'OnChange' } });
  session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click' } });
  session.apply({ type: 'bindEvent', payload: { element: 'ТаблицаНовая', event: 'OnActivateRow' } });
  session.apply({ type: 'bindEvent', payload: { event: 'OnCreateAtServer' } });
  session.apply({ type: 'bindEvent', payload: { event: 'OnReadAtServer' } });
  session.apply({ type: 'bindEvent', payload: { event: 'BeforeClose' } });
}

function normalizeSnapshot(snapshot: FormEditorSnapshot): FormEditorSnapshot {
  return { ...snapshot, dirty: false, canUndo: false, canRedo: false };
}

suite('FormEditorSession — операции на реальных фикстурах 2.20 и 2.21', () => {
  test('форма 2.20: добавить/изменить/переместить элементы, события, реквизиты, команды, параметры, сохранить и провалидировать', () => {
    const fx = makeFixture(FORM_20, { withModule: true });
    try {
      const session = new FormEditorSession({ formPath: fx.formPath });
      const originalXml = fs.readFileSync(fx.formPath, 'utf-8');
      const originalModule = fs.readFileSync(fx.modulePath, 'utf-8');
      assert.strictEqual(session.snapshot().title, 'Форма');

      let snap = session.apply({ type: 'addElement', payload: { kind: 'group', name: 'ГруппаНовая', title: 'Группа', path: '' } });
      assert.ok(snap.elements.some((element) => element.name === 'ГруппаНовая'));
      snap = session.apply({
        type: 'addElement',
        payload: { kind: 'input', name: 'ПолеНовое', title: 'Поле', path: 'Объект.Наименование', parent: 'ГруппаНовая' },
      });
      const group = snap.elements.find((element) => element.name === 'ГруппаНовая');
      assert.strictEqual(group?.children[0].name, 'ПолеНовое');
      session.apply({ type: 'addElement', payload: { kind: 'table', name: 'ТаблицаНовая', title: 'Таблица' } });
      session.apply({
        type: 'addElement',
        payload: { kind: 'button', name: 'КнопкаНовая', title: 'Кнопка', command: 'КомандаНовая', parent: 'ГруппаНовая', after: 'ПолеНовое' },
      });
      const before = session.snapshot();
      assert.throws(
        () => session.apply({ type: 'addElement', payload: { kind: 'button', name: 'КнопкаОшибка', after: 'НетТакого' } }),
        /after="НетТакого"/,
      );
      assert.deepStrictEqual(session.snapshot().elements, before.elements);
      session.apply({ type: 'addElement', payload: { kind: 'button', name: 'КнопкаПосле', after: 'ТаблицаНовая' } });
      session.apply({ type: 'addElement', payload: { kind: 'group', name: 'ГруппаВложенная', parent: 'ГруппаНовая' } });
      assert.throws(
        () => session.apply({ type: 'moveElement', element: 'ГруппаНовая', parent: 'ГруппаВложенная' }),
        /самого себя/,
      );

      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Title', value: 'Поле изменённое' } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Visible', value: false } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'DataPath', value: 'Объект.Код' } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Visible', value: null } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Visible', value: 'true' } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Width', value: 12 } });
      session.apply({ type: 'updateElementProperty', payload: { element: 'ПолеНовое', key: 'Title', value: null } });
      snap = session.snapshot();
      const groupAfterUpdate = snap.elements.find((element) => element.name === 'ГруппаНовая');
      assert.ok(groupAfterUpdate);
      const updatedField = groupAfterUpdate.children[0];
      assert.strictEqual(updatedField.dataPath, 'Объект.Код');
      assert.strictEqual(updatedField.title, undefined);
      const visible = updatedField.properties.find((field) => field.key === 'Visible');
      assert.strictEqual(visible?.value, true);

      // события и модуль
      snap = session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click', handler: 'КнопкаНоваяНажатие', callType: 'After' } });
      const boundButton = snap.elements.find((element) => element.name === 'ГруппаНовая')?.children.find((element) => element.name === 'КнопкаНовая');
      assert.ok(boundButton?.events[0].handler === 'КнопкаНоваяНажатие' && boundButton.events[0].callType === 'After');
      assert.ok(snap.moduleHandlers.includes('КнопкаНоваяНажатие'));
      const moduleAfterBind = fs.readFileSync(fx.modulePath, 'utf-8');
      assert.strictEqual(moduleAfterBind, originalModule, 'до сохранения модуль на диске не меняется');
      // повторная привязка того же обработчика не дублирует процедуру
      session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click', handler: 'КнопкаНоваяНажатие' } });
      assert.strictEqual(session.snapshot().moduleHandlers.filter((name) => name === 'КнопкаНоваяНажатие').length, 1);
      // привязка без генерации процедуры в модуле
      session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click', handler: 'БезСоздания', createHandler: false } });
      assert.ok(!session.snapshot().moduleHandlers.includes('БезСоздания'));
      // привязка существующего обработчика из модуля (ПриСозданииНаСервере уже есть в фикстуре)
      const createdExisting = ensureModuleHandler(originalModule, 'ПриСозданииНаСервере', { scope: 'form', event: 'OnCreateAtServer' });
      assert.strictEqual(createdExisting.created, false);
      session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click', handler: 'ПриСозданииНаСервере' } });
      session.apply({ type: 'bindEvent', payload: { element: 'КнопкаНовая', event: 'Click', handler: 'КнопкаНоваяНажатие' } });
      // событие формы и его удаление
      session.apply({ type: 'bindEvent', payload: { event: 'OnOpen', handler: 'ПриОткрытииФормы' } });
      assert.ok(session.snapshot().formEvents.some((event) => event.name === 'OnOpen' && event.handler === 'ПриОткрытииФормы'));
      session.apply({ type: 'unbindEvent', payload: { event: 'OnOpen' } });
      assert.ok(!session.snapshot().formEvents.some((event) => event.name === 'OnOpen'));
      session.apply({ type: 'unbindEvent', payload: { event: 'OnClose' } }); // события нет — без изменений
      session.apply({ type: 'unbindEvent', payload: { element: 'КнопкаНовая', event: 'Click' } });
      const rootGroup = session.snapshot().elements.find((element) => element.name === 'ГруппаНовая');
      assert.strictEqual(rootGroup?.children.find((element) => element.name === 'КнопкаНовая')?.events.length, 0);

      // переименование и перемещение
      snap = session.apply({ type: 'renameElement', element: 'КнопкаНовая', newName: 'КнопкаПереименованная' });
      assert.ok(snap.elements.find((element) => element.name === 'ГруппаНовая')?.children.some((item) => item.name === 'КнопкаПереименованная'));
      session.apply({ type: 'renameElement', element: 'КнопкаПереименованная', newName: 'КнопкаПереименованная' });
      snap = session.apply({ type: 'moveElement', element: 'КнопкаПереименованная', parent: 'ГруппаНовая', index: 0 });
      assert.strictEqual(snap.elements.find((element) => element.name === 'ГруппаНовая')?.children[0].name, 'КнопкаПереименованная');
      snap = session.apply({ type: 'moveElement', element: 'КнопкаПереименованная', parent: null });
      assert.ok(snap.elements.some((element) => element.name === 'КнопкаПереименованная'));

      // кнопка с командой удаляется до удаления команды, чтобы CommandName оставался валидным
      session.apply({ type: 'removeElement', element: 'КнопкаПереименованная' });

      // реквизиты
      session.apply({ type: 'addAttribute', payload: { name: 'РеквизитНовый', title: 'Реквизит', type: 'string(50)', main: false, savedData: true, fillChecking: 'ShowError' } });
      session.apply({
        type: 'updateAttribute',
        payload: { originalName: 'РеквизитНовый', name: 'РеквизитПереименованный', title: 'Новый заголовок', type: 'decimal(10,2)', main: true, savedData: false, fillChecking: 'DontCheck' },
      });
      session.apply({ type: 'updateAttribute', payload: { originalName: 'РеквизитПереименованный', name: 'РеквизитПереименованный', title: '' } });
      session.apply({ type: 'updateAttribute', payload: { originalName: 'РеквизитПереименованный', name: 'РеквизитПереименованный', main: false, savedData: true, fillChecking: '' } });
      const attr = session.snapshot().attributes.find((item) => item.name === 'РеквизитПереименованный');
      assert.ok(attr);
      assert.strictEqual(attr.main, false);
      assert.strictEqual(attr.savedData, true);
      session.apply({ type: 'removeAttribute', name: 'РеквизитПереименованный' });
      assert.ok(!session.snapshot().attributes.some((item) => item.name === 'РеквизитПереименованный'));

      // команды
      session.apply({
        type: 'addCommand',
        payload: { name: 'КомандаНовая', title: 'Команда', action: 'КомандаОбработка', shortcut: 'Ctrl+Q', callType: 'After', representation: 'Text' },
      });
      session.apply({
        type: 'updateCommand',
        payload: { originalName: 'КомандаНовая', name: 'КомандаДругая', title: 'Другая', shortcut: 'Ctrl+W', representation: 'Picture', callType: 'Before' },
      });
      session.apply({
        type: 'updateCommand',
        payload: { originalName: 'КомандаДругая', name: 'КомандаДругая', action: 'ДругаяОбработка' },
      });
      session.apply({
        type: 'updateCommand',
        payload: { originalName: 'КомандаДругая', name: 'КомандаДругая', title: '', shortcut: '', representation: '' },
      });
      const command = session.snapshot().commands.find((item) => item.name === 'КомандаДругая');
      assert.ok(command);
      assert.strictEqual(command.actions[0].handler, 'ДругаяОбработка');
      // команда без явного действия получает обработчик по имени, callType обновляется
      session.apply({ type: 'addCommand', payload: { name: 'КомандаБезДействия' } });
      session.apply({ type: 'updateCommand', payload: { originalName: 'КомандаБезДействия', name: 'КомандаБезДействия', callType: 'After' } });
      const defaultCommand = session.snapshot().commands.find((item) => item.name === 'КомандаБезДействия');
      assert.ok(defaultCommand);
      const defaultAction = defaultCommand.actions[0];
      assert.strictEqual(defaultAction.handler, 'КомандаБезДействияОбработка');
      assert.strictEqual(defaultAction.callType, 'After');
      session.apply({ type: 'removeCommand', name: 'КомандаБезДействия' });
      session.apply({ type: 'removeCommand', name: 'КомандаДругая' });

      // параметры
      session.apply({ type: 'addParameter', payload: { name: 'ПараметрНовый', type: 'string', key: true } });
      session.apply({ type: 'updateParameter', payload: { originalName: 'ПараметрНовый', name: 'ПараметрДругой', type: 'decimal(5,2)', key: false } });
      const parameter = session.snapshot().parameters.find((item) => item.name === 'ПараметрДругой');
      assert.ok(parameter);
      assert.strictEqual(parameter.key, false);
      session.apply({ type: 'updateParameter', payload: { originalName: 'ПараметрДругой', name: 'ПараметрДругой', key: true } });
      session.apply({ type: 'removeParameter', name: 'ПараметрДругой' });

      // свойства формы
      session.apply({ type: 'setFormProperty', patch: { title: 'Новый заголовок формы', properties: { WindowOpeningMode: 'LockOwner', AutoTitle: true, Width: 70 } } });
      const formProps = session.snapshot();
      assert.strictEqual(formProps.title, 'Новый заголовок формы');
      assert.strictEqual(formProps.properties.find((item) => item.key === 'WindowOpeningMode')?.value, 'LockOwnerWindow');
      session.apply({ type: 'setFormProperty', patch: { properties: { WindowOpeningMode: 'DontBlock' } } });
      assert.strictEqual(session.snapshot().properties.find((item) => item.key === 'WindowOpeningMode')?.value, 'DontBlock');
      session.apply({ type: 'setFormProperty', patch: { title: 'Новый заголовок формы', properties: { AutoTitle: false, Width: '' } } });
      session.apply({ type: 'setFormProperty', patch: { properties: { Width: null as unknown as string } } });
      session.apply({ type: 'setFormProperty', patch: { title: 'Финальный заголовок' } });

      assert.strictEqual(session.isDirty, true);
      const saved = session.save();
      assert.deepStrictEqual([...saved.changedFiles].sort(), [fx.formPath, fx.modulePath].sort());
      assert.strictEqual(session.isDirty, false);
      assert.deepStrictEqual(session.save().changedFiles, []);

      const savedXmlBytes = fs.readFileSync(fx.formPath);
      const savedModuleBytes = fs.readFileSync(fx.modulePath);
      assert.deepStrictEqual([...savedXmlBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM Form.xml сохранён');
      assert.deepStrictEqual([...savedModuleBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM модуля сохранён');
      assert.ok(savedModuleBytes.includes(Buffer.from('\r\n')), 'EOL модуля сохранён');
      assert.ok(savedModuleBytes.includes(Buffer.from('Процедура КнопкаНоваяНажатие')));
      assert.ok(fs.readFileSync(fx.modulePath, 'utf-8').includes(originalModule.trimEnd().split(/\r?\n/)[1]));
      const validation = new FormToolsService().validate({ formPath: fx.formPath, detailed: true });
      assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
      assert.strictEqual(fs.readFileSync(fx.formPath, 'utf-8').startsWith(originalXml.slice(0, 20)), true);

      // undo / redo
      assert.strictEqual(session.canUndo, true);
      assert.strictEqual(session.canRedo, false);
      const titleBeforeUndo = session.snapshot().title;
      assert.strictEqual(titleBeforeUndo, 'Финальный заголовок');
      const undone = session.undo();
      assert.strictEqual(undone.title, 'Новый заголовок формы');
      assert.strictEqual(undone.canRedo, true);
      assert.strictEqual(undone.dirty, true);
      const redone = session.redo();
      assert.strictEqual(redone.title, titleBeforeUndo);
      assert.strictEqual(redone.canRedo, false);
      assert.strictEqual(redone.dirty, false);
      const snapshotBeforeDiscard = session.snapshot();
      assert.strictEqual(snapshotBeforeDiscard.dirty, false);
      session.apply({ type: 'setFormProperty', patch: { title: 'Временный' } });
      assert.strictEqual(session.snapshot().dirty, true);
      assert.strictEqual(session.snapshot().title, 'Временный');
      assert.strictEqual(session.snapshot().canUndo, true);
      session.discard();
      assert.strictEqual(session.snapshot().dirty, false);
      assert.strictEqual(session.snapshot().title, titleBeforeUndo);
      assert.strictEqual(session.snapshot().canUndo, false);
      session.reload();
      assert.strictEqual(session.snapshot().dirty, false);
    } finally {
      fx.dispose();
    }
  });

  test('форма 2.21: общая форма с пустыми секциями, WindowOpeningMode нормализуется, validate=0', () => {
    const fx = makeFixture(FORM_21);
    try {
      const session = new FormEditorSession({ formPath: fx.formPath });
      const original = fs.readFileSync(fx.formPath, 'utf-8');
      assert.ok(original.includes('version="2.21"'));
      session.apply({ type: 'setFormProperty', patch: { properties: { WindowOpeningMode: 'LockOwnerWindow' } } });
      assert.strictEqual(session.snapshot().properties.find((item) => item.key === 'WindowOpeningMode')?.value, 'LockOwner');
      session.apply({ type: 'addAttribute', payload: { name: 'Реквизит', type: 'string', main: true, savedData: true } });
      session.apply({ type: 'addElement', payload: { kind: 'input', name: 'Поле', title: 'Поле', path: 'Реквизит.Имя' } });
      session.apply({ type: 'addCommand', payload: { name: 'Команда', action: 'КомандаОбработка' } });
      session.apply({ type: 'addParameter', payload: { name: 'Параметр', type: 'string', key: true } });
      session.apply({ type: 'bindEvent', payload: { event: 'OnCreateAtServer' } });
      session.apply({ type: 'bindEvent', payload: { element: 'Поле', event: 'OnChange' } });
      const saved = session.save();
      assert.ok(saved.changedFiles.includes(fx.formPath));
      assert.ok(saved.changedFiles.includes(fx.modulePath));
      const xml = fs.readFileSync(fx.formPath, 'utf-8');
      assert.ok(xml.includes('version="2.21"'));
      assert.ok(xml.includes('WindowOpeningMode>LockOwner<'));
      assert.ok(!xml.includes('LockOwnerWindow'));
      assert.ok(xml.startsWith('\ufeff'));
      assert.ok(fs.readFileSync(fx.modulePath, 'utf-8').includes('Процедура ПриСозданииНаСервере(Отказ, СтандартнаяОбработка)'));
      assert.ok(fs.readFileSync(fx.modulePath, 'utf-8').includes('Процедура ПолеПриИзменении(Элемент)'));
      const validation = new FormToolsService().validate({ formPath: fx.formPath, detailed: true });
      assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
    } finally {
      fx.dispose();
    }
  });

  test('форма без модуля и LF без BOM: создание модуля и сохранение стиля исходника', () => {
    const source = fs.readFileSync(FORM_21, 'utf-8').replace(/^\ufeff/, '').replace(/\r\n/g, '\n');
    const fx = makeFixture(FORM_21, { xmlOverride: source });
    try {
      const session = new FormEditorSession({ formPath: fx.formPath });
      session.apply({ type: 'bindEvent', payload: { element: undefined, event: 'OnCreateAtServer', handler: 'ПриСозданииНаСервере' } });
      // элемента нет — форма без элементов, привязка события формы
      const saved = session.save();
      assert.ok(saved.changedFiles.includes(fx.modulePath));
      assert.ok(fs.existsSync(fx.modulePath));
      const moduleBytes = fs.readFileSync(fx.modulePath);
      assert.deepStrictEqual([...moduleBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'новый модуль пишется с BOM платформы');
      const xmlBytes = fs.readFileSync(fx.formPath);
      assert.notDeepStrictEqual([...xmlBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM формы не появился');
      assert.ok(!xmlBytes.includes(Buffer.from('\r\n')), 'LF формы сохранён');
    } finally {
      fx.dispose();
    }
  });
});

suite('FormEditorSession — ошибки, конфликты и защита от внешних изменений', () => {
  test('ошибки операций не меняют рабочую копию и стек отмены', () => {
    const fx = makeFixture(FORM_20, { withModule: true });
    try {
      const session = new FormEditorSession({ formPath: fx.formPath });
      const initialTitle = session.snapshot().title;
      expectOperationError(session, { type: 'updateElementProperty', payload: { element: 'Наименование', key: 'Неизвестное', value: 'x' } }, /недоступно/);
      expectOperationError(session, { type: 'updateElementProperty', payload: { element: 'Нет', key: 'Title', value: 'x' } }, /не найден/);
      expectOperationError(session, { type: 'removeElement', element: 'Нет' }, /не найден/);
      expectOperationError(session, { type: 'renameElement', element: 'Нет', newName: 'Имя' }, /не найден/);
      expectOperationError(session, { type: 'renameElement', element: 'Наименование', newName: 'bad name' }, /идентификатором/);
      expectOperationError(session, { type: 'moveElement', element: 'Нет', parent: null }, /не найден/);
      expectOperationError(session, { type: 'moveElement', element: 'КонтактныеЛица', parent: 'Наименование' }, /не является контейнером/);
      expectOperationError(session, { type: 'moveElement', element: 'КонтактныеЛица', parent: 'КонтактныеЛица' }, /самого себя/);
      expectOperationError(session, { type: 'addElement', payload: { kind: 'unknown-kind', name: 'X' } }, /Неизвестный вид/);
      expectOperationError(session, { type: 'addElement', payload: { kind: 'input', name: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'addElement', payload: { kind: 'input', name: 'Наименование' } }, /уже существует/);
      expectOperationError(session, { type: 'addElement', payload: { kind: 'input', name: 'Новое', parent: 'Наименование' } }, /не является контейнером/);
      expectOperationError(session, { type: 'addElement', payload: { kind: 'input', name: 'Новое', parent: 'Нет' } }, /не найден/);
      expectOperationError(session, { type: 'bindEvent', payload: { element: 'Наименование', event: 'НетТакого' } }, /недоступно/);
      expectOperationError(session, { type: 'bindEvent', payload: { event: 'НетТакого' } }, /Неизвестное событие/);
      expectOperationError(session, { type: 'bindEvent', payload: { element: 'Наименование', event: 'OnChange', handler: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'addAttribute', payload: { name: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'addAttribute', payload: { name: 'Объект' } }, /уже существует/);
      expectOperationError(session, { type: 'updateAttribute', payload: { originalName: 'Нет', name: 'Нет' } }, /не найден/);
      expectOperationError(session, { type: 'updateAttribute', payload: { originalName: 'Объект', name: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'removeAttribute', name: 'Нет' }, /не найден/);
      expectOperationError(session, { type: 'addCommand', payload: { name: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'updateCommand', payload: { originalName: 'Нет', name: 'Нет' } }, /не найден/);
      expectOperationError(session, { type: 'removeCommand', name: 'Нет' }, /не найден/);
      expectOperationError(session, { type: 'addParameter', payload: { name: 'bad name' } }, /идентификатором/);
      expectOperationError(session, { type: 'updateParameter', payload: { originalName: 'Нет', name: 'Нет' } }, /не найден/);
      expectOperationError(session, { type: 'removeParameter', name: 'Нет' }, /не найден/);
      expectOperationError(session, { type: 'setFormProperty', patch: { properties: { Неизвестное: 'x' } } }, /Неизвестное свойство/);
      assert.strictEqual(session.snapshot().title, initialTitle);
      // повторное имя элемента/реквизита/команды/параметра
      session.apply({ type: 'addElement', payload: { kind: 'input', name: 'Временный' } });
      expectOperationError(session, { type: 'renameElement', element: 'Временный', newName: 'Наименование' }, /уже существует/);
      session.apply({ type: 'addAttribute', payload: { name: 'А1' } });
      session.apply({ type: 'addAttribute', payload: { name: 'А2' } });
      expectOperationError(session, { type: 'updateAttribute', payload: { originalName: 'А1', name: 'А2' } }, /уже существует/);
      expectOperationError(session, { type: 'addAttribute', payload: { name: 'А1' } }, /уже существует/);
      session.apply({ type: 'addCommand', payload: { name: 'К1' } });
      session.apply({ type: 'addCommand', payload: { name: 'К2' } });
      expectOperationError(session, { type: 'updateCommand', payload: { originalName: 'К1', name: 'К2' } }, /уже существует/);
      expectOperationError(session, { type: 'addCommand', payload: { name: 'К1' } }, /уже существует/);
      session.apply({ type: 'addParameter', payload: { name: 'П1' } });
      session.apply({ type: 'addParameter', payload: { name: 'П2' } });
      expectOperationError(session, { type: 'updateParameter', payload: { originalName: 'П1', name: 'П2' } }, /уже существует/);
      expectOperationError(session, { type: 'addParameter', payload: { name: 'П1' } }, /уже существует/);
      // обновление без originalName (имя берётся из name)
      session.apply({ type: 'updateAttribute', payload: { name: 'А1', title: 'Заголовок' } });
      session.apply({ type: 'updateCommand', payload: { name: 'К1', title: 'Заголовок' } });
      session.apply({ type: 'updateParameter', payload: { name: 'П1', key: true } });
      assert.strictEqual(session.canUndo, true);
      // отмена при пустом стеке
      const fresh = new FormEditorSession({ formPath: fx.formPath });
      assert.strictEqual(fresh.undo().canUndo, false);
      assert.strictEqual(fresh.redo().canRedo, false);
    } finally {
      fx.dispose();
    }
  });

  test('конфликт внешнего изменения Form.xml и модуля: apply/save падают, reload подхватывает диск', () => {
    const fx = makeFixture(FORM_20, { withModule: true });
    try {
      const session = new FormEditorSession({ formPath: fx.formPath });
      const disk = fs.readFileSync(fx.formPath, 'utf-8');
      const external = disk.replace('<Form ', '<Form data-external="1" ');
      fs.writeFileSync(fx.formPath, external, 'utf-8');
      assert.strictEqual(session.hasExternalChange(), true);
      assert.throws(() => session.apply({ type: 'setFormProperty', patch: { title: 'X' } }), FormEditorConflictError);
      assert.throws(() => session.save(), FormEditorConflictError);
      session.reload();
      assert.strictEqual(session.hasExternalChange(), false);
      assert.strictEqual(session.snapshot().title, 'Форма');
      // внешнее изменение модуля
      const moduleDisk = fs.readFileSync(fx.modulePath, 'utf-8');
      fs.writeFileSync(fx.modulePath, `${moduleDisk}\n// внешнее`, 'utf-8');
      assert.strictEqual(session.hasExternalChange(), true);
      assert.throws(() => session.save(), FormEditorConflictError);
      session.reload();
      assert.strictEqual(session.hasExternalChange(), false);
      // файл модуля удалён извне
      fs.rmSync(fx.modulePath);
      assert.strictEqual(session.hasExternalChange(), true);
      session.reload();
      assert.strictEqual(session.hasExternalChange(), false);
      assert.deepStrictEqual(session.snapshot().moduleHandlers, []);
      // файл формы удалён извне
      fs.rmSync(fx.formPath);
      assert.strictEqual(session.hasExternalChange(), true);
    } finally {
      fx.dispose();
    }
  });

  test('валидация операций и ошибки XML-мутаций', () => {
    assert.strictEqual(isFormEditorOperation({ type: 'addElement' }), true);
    assert.strictEqual(isFormEditorOperation({ type: 'unknown' }), false);
    assert.strictEqual(isFormEditorOperation(null), false);
    assert.strictEqual(isFormEditorOperation('x'), false);
    assert.strictEqual(isFormEditorOperation({ type: 1 }), false);

    assert.throws(() => rootFormRange('не xml'), /корневой элемент Form/);
    const noChildren = '<Form version="2.20"></Form>';
    assert.strictEqual(findElementRange(noChildren, 'X'), null);
    assert.strictEqual(findRootChildItems(noChildren), null);
    assert.throws(() => removeElementXml(noChildren, 'X'), /не найден/);
    assert.throws(() => moveFormElementXml(noChildren, 'X', null), /не найден/);
    assert.throws(() => addElementXml(noChildren, { kind: 'input', name: 'X', parent: 'Нет' }), /не найден/);
    assert.throws(() => insertElementXml(noChildren, 'Нет', '<X/>'), /Родительский элемент не найден/);
    assert.throws(() => renameFormElementXml(noChildren, 'X', 'Y'), /не найден/);
    const selfClosedParent = '<Form version="2.20"><ChildItems><UsualGroup name="Г" id="1"/></ChildItems></Form>';
    assert.throws(
      () => addElementXml(selfClosedParent, { kind: 'input', name: 'X', parent: 'Г' }),
      /не может принимать дочерние элементы/,
    );
    assert.throws(
      () => addElementXml(selfClosedParent, { kind: 'input', name: 'X', after: 'Нет' }),
      /after="Нет"/,
    );
    const nullChildItemsParent = '<Form version="2.20"><ChildItems><UsualGroup name="Г" id="1"><Title>G</Title></UsualGroup></ChildItems></Form>';
    const added = addElementXml(nullChildItemsParent, { kind: 'input', name: 'X', parent: 'Г' });
    assert.ok(added.includes('ChildItems'));
    assert.ok(added.includes('name="X"'));
    const selfClosedChildItems = '<Form version="2.20"><ChildItems><UsualGroup name="Г" id="1"><ChildItems/></UsualGroup></ChildItems></Form>';
    const expanded = addElementXml(selfClosedChildItems, { kind: 'input', name: 'Y', parent: 'Г' });
    assert.ok(expanded.includes('<ChildItems>'));
    assert.ok(expanded.includes('name="Y"'));
    const compact = '<Form version="2.20"><ChildItems><InputField name="A" id="1"><DataPath>X</DataPath></InputField></ChildItems></Form>';
    const compactUpdated = updateElementPropertyXml(compact, { element: 'A', key: 'DataPath', value: 'Y' });
    assert.ok(compactUpdated.includes('<DataPath>Y</DataPath>'));
    const compactMoved = moveFormElementXml(compact, 'A', null, 0);
    assert.ok(compactMoved.includes('name="A"'));
    const two = '<Form version="2.20"><ChildItems><InputField name="A" id="1"/><InputField name="B" id="2"/></ChildItems></Form>';
    const inlineIndex = insertElementXml(two, null, '<InputField name="C" id="3"/>', { index: 0 });
    assert.ok(inlineIndex.indexOf('name="C"') < inlineIndex.indexOf('name="A"'));
    assert.throws(() => insertElementXml(two, null, '<InputField name="C" id="3"/>', { index: 5 }), /индекс/);
    assert.throws(() => insertElementXml(two, null, '<InputField name="C" id="3"/>', { index: -1 }), /индекс/);
    // move parent missing after removal
    const orphanParent = '<Form version="2.20"><ChildItems><InputField name="A" id="1"/></ChildItems></Form>';
    assert.throws(
      () => moveFormElementXml(orphanParent, 'A', 'Нет'),
      /не найден/,
    );
    assert.throws(
      () => moveElementXml(orphanParent, 'A', 'Нет'),
      /Родительский элемент не найден/,
    );
    // setFormPropertyXml Title null и неизвестный ключ
    assert.ok(!setFormPropertyXml('<Form version="2.20"><Title><v8:item><v8:lang>ru</v8:lang><v8:content>T</v8:content></v8:item></Title></Form>', 'Title', null).includes('<Title'));
    assert.throws(() => setFormPropertyXml(noChildren, 'Unknown', 'x'), /Неизвестное свойство/);
    // unbind/event branch: Events selfclosing и отсутствие Event
    const eventsSelfClosed = '<Form version="2.20"><Events/><ChildItems><InputField name="A" id="1"/></ChildItems></Form>';
    assert.strictEqual(unbindEventXml(eventsSelfClosed, { event: 'OnOpen' }), eventsSelfClosed);
    assert.strictEqual(unbindEventXml('<Form version="2.20"><ChildItems/></Form>', { event: 'OnOpen' }), '<Form version="2.20"><ChildItems/></Form>');
    assert.strictEqual(unbindEventXml(eventsSelfClosed, { element: 'A', event: 'OnChange' }), eventsSelfClosed);
    const boundToSelfClosed = bindEventXml(eventsSelfClosed, { event: 'OnOpen' });
    assert.ok(boundToSelfClosed.xml.includes('name="OnOpen"'));
    const withEvents = '<Form version="2.20"><Events><Event name="OnOpen">Старый</Event></Events><ChildItems><InputField name="A" id="1"/></ChildItems></Form>';
    assert.ok(bindEventXml(withEvents, { event: 'OnOpen', handler: 'Новый' }).xml.includes('>Новый<'));
    assert.ok(!unbindEventXml(withEvents, { event: 'OnOpen' }).includes('OnOpen'));
    // элемент без допустимых событий (cmdBar/group/popup/unknown) отклоняет любую привязку
    const cmdBar = '<Form version="2.20"><ChildItems><CommandBar name="КП" id="1"/></ChildItems></Form>';
    assert.throws(() => bindEventXml(cmdBar, { element: 'КП', event: 'Custom' }), /недоступно/);
    const groupNoEvents = '<Form version="2.20"><ChildItems><UsualGroup name="Г" id="1"/></ChildItems></Form>';
    assert.throws(() => bindEventXml(groupNoEvents, { element: 'Г', event: 'Click' }), /недоступно/);
    const unknownKind = '<Form version="2.20"><ChildItems><ChartField name="Диаграмма" id="1"/></ChildItems></Form>';
    assert.throws(() => bindEventXml(unknownKind, { element: 'Диаграмма', event: 'Click' }), /недоступно/);
    // ошибка отсутствующего события
    assert.throws(() => bindEventXml(noChildren, { event: '' }), /Не указано событие/);
    // удаление отсутствующего скалярного тега
    assert.strictEqual(updateElementPropertyXml('<Form version="2.20"><ChildItems><InputField name="A" id="1"/></ChildItems></Form>', { element: 'A', key: 'Visible', value: null }).includes('Visible'), false);

    // indented-блок с пустой строкой: stripCommonIndent/indentBlock с ненулевым отступом
    const indented = insertElementXml(
      '<Form version="2.20">\n\t<ChildItems>\n\t\t<InputField name="A" id="1"/>\n\t</ChildItems>\n</Form>',
      null,
      '\t<InputField name="C" id="3">\n\n\t</InputField>',
      { index: 1 },
    );
    assert.ok(indented.includes('\t\t<InputField name="C" id="3">'));
    assert.ok(indented.includes('\n\n\t\t</InputField>'));
    const appended = insertElementXml(two, null, '<InputField name="C" id="3"/>', { index: 2 });
    assert.ok(appended.indexOf('name="C"') > appended.indexOf('name="B"'));

    // walkElements пропускает служебные теги внутри ChildItems
    const companion = '<Form version="2.20"><ChildItems><ContextMenu name="М" id="1"/><InputField name="A" id="2"/></ChildItems></Form>';
    assert.strictEqual(findElementRange(companion, 'A')?.tag, 'InputField');
    let visited = 0;
    walkElements(companion, rootFormRange(companion), () => { visited += 1; return undefined; });
    assert.strictEqual(visited, 0);
    const rootChildren = findRootChildItems(companion);
    assert.ok(rootChildren);
    walkElements(companion, rootChildren, () => { visited += 1; return undefined; });
    assert.strictEqual(visited, 1);
    assert.ok(findDirectChild(companion, rootFormRange(companion), 'ChildItems'));

    // CRLF: удаление элемента, перемещение, удаление тега и события
    const crlf = '<Form version="2.20">\r\n\t<Events>\r\n\t\t<Event name="OnOpen">Старый</Event>\r\n\t\t<Event name="OnClose">Второй</Event>\r\n\t</Events>\r\n\t<ChildItems>\r\n\t\t<InputField name="A" id="1">\r\n\t\t\t<Visible>true</Visible>\r\n\t\t</InputField>\r\n\t\t<InputField name="B" id="2"/>\r\n\t</ChildItems>\r\n</Form>';
    const withoutB = removeElementXml(crlf, 'B');
    assert.ok(!withoutB.includes('name="B"'));
    assert.ok(withoutB.includes('name="A"'));
    const movedB = moveElementXml(crlf, 'B', null, 0);
    assert.ok(movedB.indexOf('name="B"') < movedB.indexOf('name="A"'));
    assert.ok(!updateElementPropertyXml(crlf, { element: 'A', key: 'Visible', value: null }).includes('Visible'));
    const unboundCrlf = unbindEventXml(crlf, { event: 'OnOpen' });
    assert.ok(!unboundCrlf.includes('OnOpen'));
    assert.ok(unboundCrlf.includes('OnClose'));

    // self-closing корневые контейнеры Attributes/Parameters/Commands — в builder-формате
    assert.ok(addAttributeXml('<Form version="2.20"><Attributes/></Form>', { name: 'Р', type: 'string' }).includes('<Attributes>\n'));
    const indentedParameters = '<Form version="2.20">\n\t<Parameters/>\n</Form>';
    const addedParameter = addParameterXml(indentedParameters, { name: 'П', type: 'string', key: true });
    assert.ok(addedParameter.includes(
      `\t<Parameters>\n${buildParameterXml('\t\t', { name: 'П', type: 'string', key: true })}\n\t</Parameters>`,
    ));
    const noTypeParameter = addParameterXml('<Form version="2.20"><Parameters/></Form>', { name: 'П' });
    assert.ok(noTypeParameter.includes(buildParameterXml('\t', { name: 'П', type: '' })));
    assert.ok(noTypeParameter.includes('<Type/>'));
    assert.ok(addCommandXml('<Form version="2.20"><Commands/></Form>', { name: 'К', action: 'К' }).includes('<Commands>\n'));

    // self-closing Events сохраняет отступы уровня контейнера
    const indentedEvents = '<Form version="2.20">\n\t<Events/>\n\t<ChildItems><InputField name="A" id="1"/></ChildItems>\n</Form>';
    const boundIndented = bindEventXml(indentedEvents, { event: 'OnOpen' });
    assert.ok(boundIndented.xml.includes(
      `\t<Events>\n${buildEventXml('\t\t', { name: 'OnOpen', handler: 'ПриОткрытии' })}\n\t</Events>`,
    ));

    // updateCommandXml: канонический Action без пустого обработчика, формат builder
    const commandNoAction = '<Form version="2.20"><Commands><Command name="К" id="1"><Title>К</Title></Command></Commands></Form>';
    const withNewAction = updateCommandXml(commandNoAction, { name: 'К', action: 'Новый' });
    assert.ok(withNewAction.includes('<Action>Новый</Action>'));
    const withCallType = updateCommandXml(commandNoAction, { name: 'К', callType: 'After' });
    assert.ok(withCallType.includes('<Action callType="After">КОбработка</Action>'));
    const commandSelfClosingAction = '<Form version="2.20"><Commands><Command name="К" id="1"><Action/></Command></Commands></Form>';
    assert.ok(updateCommandXml(commandSelfClosingAction, { name: 'К', callType: 'Before' }).includes('<Action callType="Before">КОбработка</Action>'));
    const commandExistingAction = '<Form version="2.20"><Commands><Command name="К" id="1"><Action callType="Before">Старый</Action></Command></Commands></Form>';
    assert.ok(updateCommandXml(commandExistingAction, { name: 'К', action: 'Новый' }).includes('<Action callType="Before">Новый</Action>'));
    assert.ok(updateCommandXml(commandExistingAction, { name: 'К', callType: 'After' }).includes('<Action callType="After">Старый</Action>'));
    const clearedAction = updateCommandXml(commandExistingAction, { name: 'К', action: '' });
    assert.ok(!clearedAction.includes('<Action'));
    assert.ok(clearedAction.includes('name="К"'));
  });
});

suite('FormEditorSession — round-trip и golden на 2.20/2.21', () => {
  for (const item of FORMAT_CASES) {
    test(`round-trip ${item.version}: save → новый FormEditorSession/buildFormSnapshot совпадает`, () => {
      const fx = makeFixture(item.form, { sourceModule: true });
      try {
        const session = new FormEditorSession({ formPath: fx.formPath });
        applyFormEditScenario(session);
        const beforeSave = session.snapshot();
        const saved = session.save();
        assert.deepStrictEqual([...saved.changedFiles].sort(), [fx.formPath, fx.modulePath].sort());

        const reopened = new FormEditorSession({ formPath: fx.formPath });
        const afterSave = reopened.snapshot();
        const freshModel = buildFormSnapshot(
          fx.formPath,
          fs.readFileSync(fx.formPath, 'utf-8'),
          fs.readFileSync(fx.modulePath, 'utf-8'),
        );
        assert.deepStrictEqual(normalizeSnapshot(afterSave), normalizeSnapshot(beforeSave));
        assert.deepStrictEqual(normalizeSnapshot(freshModel), normalizeSnapshot(beforeSave));
        assert.strictEqual(afterSave.dirty, false);
        assert.strictEqual(afterSave.canUndo, false);
        assert.strictEqual(afterSave.canRedo, false);
        assert.ok(afterSave.moduleHandlers.includes('ПолеНовоеПриИзменении'));
        assert.ok(afterSave.moduleHandlers.includes('КнопкаНоваяНажатие'));
        assert.ok(afterSave.moduleHandlers.includes('ТаблицаНоваяПриАктивизацииСтроки'));
        assert.ok(afterSave.moduleHandlers.includes('ПриСозданииНаСервере'));
        assert.ok(afterSave.moduleHandlers.includes('ПриЧтенииНаСервере'));
        assert.ok(afterSave.moduleHandlers.includes('ПередЗакрытием'));
        assert.strictEqual(afterSave.formEvents.find((event) => event.name === 'OnOpen')?.handler, 'ПриОткрытии');
      } finally {
        fx.dispose();
      }
    });

    test(`golden ${item.version}: Form.xml/Module.bsl байт-в-байт, ruleset и validate_form`, () => {
      const fx = makeFixture(item.form, { sourceModule: true });
      try {
        const session = new FormEditorSession({ formPath: fx.formPath });
        applyFormEditScenario(session);
        const saved = session.save();
        assert.deepStrictEqual([...saved.changedFiles].sort(), [fx.formPath, fx.modulePath].sort());

        const formBytes = fs.readFileSync(fx.formPath);
        const moduleBytes = fs.readFileSync(fx.modulePath);
        const goldenDir = path.join(REPO_ROOT, 'src/test/fixtures/form-editor-golden', item.version);
        assert.deepStrictEqual(formBytes, fs.readFileSync(path.join(goldenDir, 'Form.xml')), 'Form.xml = golden');
        assert.deepStrictEqual(moduleBytes, fs.readFileSync(path.join(goldenDir, 'Module.bsl')), 'Module.bsl = golden');
        assert.deepStrictEqual([...formBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM формы');
        assert.deepStrictEqual([...moduleBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM модуля');

        const formText = formBytes.toString('utf-8').replace(/^\uFEFF/, '');
        assert.ok(formText.includes('\r\n'));
        assert.ok(!/(?<!\r)\n/.test(formText), 'в разметке формы только CRLF');
        assert.strictEqual(formBytes[formBytes.length - 1], 0x3e, 'без перевода строки после </Form>');
        assert.strictEqual(
          formText.split('\r\n')[1],
          `<Form ${resolveFormatRuleset(item.version).managedFormXmlns} version="${item.version}">`,
        );
        assert.ok(!/<(?:Action|Event)\b[^>]*><\/(?:Action|Event)>/.test(formText), 'нет пустых Action/Event');
        const formLf = formText.replace(/\r\n/g, '\n');
        assert.ok(formLf.includes(buildActionXml('\t\t\t', 'КомандаНоваяОбработка')));
        assert.ok(formLf.includes(buildParameterXml('\t\t', { name: 'ПараметрНовый', type: 'string(20)', key: true })));
        assert.ok(formLf.includes(buildEventXml('\t\t', { name: 'OnReadAtServer', handler: 'ПриЧтенииНаСервере' })));

        const validation = new FormToolsService().validate({ formPath: fx.formPath, detailed: true });
        assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
        assert.strictEqual(validation.warnings, 0, validation.lines.join('\n'));
      } finally {
        fx.dispose();
      }
    });
  }
});

suite('FormBuilders — канонический формат параметров, событий и команд', () => {
  test('builder-формат: параметры, события элементов и команды с actions совпадают с каноном', () => {
    const xml = buildFormXmlFromDefinition({
      parameters: [{ name: 'Параметр', type: 'string(10)', key: true }, { name: 'БезТипа' }],
      elements: [{ input: 'Поле', on: ['OnChange'] }],
    }, '2.20');
    assert.ok(xml.includes(
      `\t<Parameters>\n${buildParameterXml('\t\t', { name: 'Параметр', type: 'string(10)', key: true })}\n`
      + `${buildParameterXml('\t\t', { name: 'БезТипа', type: '' })}\n\t</Parameters>`,
    ));
    assert.ok(buildParameterXml('\t', { name: 'БезТипа' }).includes('<Type/>'));
    assert.ok(xml.includes(buildEventXml('\t\t\t\t', { name: 'OnChange', handler: 'ПолеПриИзменении' })));
    const commandXml = buildCommandXml({
      name: 'Команда',
      actions: [{ handler: 'Первая' }, { handler: 'Вторая', callType: 'After' }],
    }, '\t\t', 1);
    assert.ok(commandXml.includes(buildActionXml('\t\t\t', 'Первая')));
    assert.ok(commandXml.includes(buildActionXml('\t\t\t', 'Вторая', 'After')));
  });
});

suite('FormModuleEditor — генерация обработчиков', () => {
  test('имя по умолчанию и создание/поиск процедуры', () => {
    assert.strictEqual(defaultHandlerName('Кнопка', 'Click'), 'КнопкаНажатие');
    assert.strictEqual(defaultHandlerName('Кнопка', 'UnknownEvent'), 'КнопкаUnknownEvent');
    assert.strictEqual(defaultHandlerName(undefined, 'OnCreateAtServer'), 'ПриСозданииНаСервере');
    assert.strictEqual(defaultHandlerName(undefined, 'ChoiceProcessing'), 'ОбработкаВыбора');
    assert.strictEqual(defaultHandlerName(undefined, 'Opening'), 'Открытие');
    assert.strictEqual(defaultHandlerName(undefined, 'Неизвестное'), 'Неизвестное');
    const empty = ensureModuleHandler('', 'Обработчик', { scope: 'form', event: 'OnCreateAtServer' });
    assert.strictEqual(empty.created, true);
    assert.ok(empty.text.includes('&НаСервере'));
    assert.ok(empty.text.includes('Процедура Обработчик(Отказ, СтандартнаяОбработка)'));
    const existing = ensureModuleHandler(empty.text, 'Обработчик', { scope: 'form', event: 'OnCreateAtServer' });
    assert.strictEqual(existing.created, false);
    assert.strictEqual(existing.text, empty.text);
    const client = ensureModuleHandler('Процедура А()\r\nКонецПроцедуры\r\n', 'Б', { scope: 'element', event: 'Click' });
    assert.ok(client.text.includes('\r\n'));
    assert.ok(client.text.includes('&НаКлиенте'));
    assert.ok(client.text.includes('Процедура Б(Элемент, СтандартнаяОбработка)'));
    const formClient = ensureModuleHandler('', 'В', { scope: 'form', event: 'OnOpen' });
    assert.ok(formClient.text.includes('&НаКлиенте'));
    assert.ok(formClient.text.includes('Процедура В(Отказ)'));
    const formChoice = ensureModuleHandler('', 'Выбор', { scope: 'form', event: 'ChoiceProcessing' });
    assert.ok(formChoice.text.includes('&НаКлиенте'));
    assert.ok(formChoice.text.includes('Процедура Выбор(ВыбранноеЗначение, ИсточникВыбора)'));
    const formRead = ensureModuleHandler('', 'Чтение', { scope: 'form', event: 'OnReadAtServer' });
    assert.ok(formRead.text.includes('&НаСервере'));
    assert.ok(formRead.text.includes('Процедура Чтение(ТекущийОбъект)'));
    const formBeforeClose = ensureModuleHandler('', 'Закрытие', { scope: 'form', event: 'BeforeClose' });
    assert.ok(formBeforeClose.text.includes('Процедура Закрытие(Отказ, ЗавершениеРаботы)'));
    const unknownForm = ensureModuleHandler('', 'БезСигнатуры', { scope: 'form', event: 'Custom' });
    assert.ok(unknownForm.text.includes('&НаКлиенте'));
    assert.ok(unknownForm.text.includes('Процедура БезСигнатуры()'));

    const elementChange = ensureModuleHandler('', 'Изменение', { scope: 'element', event: 'OnChange' });
    assert.ok(elementChange.text.includes('&НаКлиенте'));
    assert.ok(elementChange.text.includes('Процедура Изменение(Элемент)'));
    const elementRow = ensureModuleHandler('', 'Строка', { scope: 'element', event: 'OnActivateRow' });
    assert.ok(elementRow.text.includes('Процедура Строка(Элемент)'));
    const elementStart = ensureModuleHandler('', 'Выбор', { scope: 'element', event: 'StartChoice' });
    assert.ok(elementStart.text.includes('Процедура Выбор(Элемент, ДанныеВыбора, СтандартнаяОбработка)'));
    const elementServer = ensureModuleHandler('', 'Данные', { scope: 'element', event: 'OnGetDataAtServer' });
    assert.ok(elementServer.text.includes('&НаСервере'));
    assert.ok(elementServer.text.includes('Процедура Данные(Элемент, НастройкиЭлемента, ДополнительныеПараметры)'));
    const unknownElement = ensureModuleHandler('', 'БезСигнатурыЭлемента', { scope: 'element', event: 'Custom' });
    assert.ok(unknownElement.text.includes('&НаКлиенте'));
    assert.ok(unknownElement.text.includes('Процедура БезСигнатурыЭлемента(Элемент)'));

    const command = ensureModuleHandler('', 'КомандаОбработка', { scope: 'command', event: 'Action' });
    assert.ok(command.text.includes('&НаКлиенте'));
    assert.ok(command.text.includes('Процедура КомандаОбработка(Команда)'));
  });
});


