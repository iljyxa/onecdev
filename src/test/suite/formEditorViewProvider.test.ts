import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SupportMode, type SupportInfoService } from '../../infra/support/SupportInfoService';
import type { RepositoryService } from '../../infra/repository/RepositoryService';
import { FormToolsService } from '../../infra/xml';
import {
  FormEditorViewProvider,
  type FormEditorState,
} from '../../ui/views/formEditor/FormEditorViewProvider';
import {
  type FakeWebviewPanelFactory,
  installFakeWebviewPanels,
  readInitialState,
} from './support/fakeWebviewPanel';

const EXTENSION_ROOT = path.resolve(__dirname, '../../../');
const FORM_20 = path.join(EXTENSION_ROOT, 'example/2.20/src/cf/Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form.xml');
const FORM_21 = path.join(EXTENSION_ROOT, 'example/2.21/src/cf/CommonForms/АЛКОВводРеквизитовОП/Ext/Form.xml');

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Harness {
  readonly root: string;
  readonly formPath: string;
  readonly provider: FormEditorViewProvider;
  readonly mutations: (readonly string[])[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly logs: string[];
  dispose(): void;
}

function createFixture(moduleText?: string, sourceForm = FORM_20): { root: string; formPath: string; modulePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-form-editor-view-'));
  const formPath = path.join(root, 'Catalogs', 'Тест', 'Forms', 'Форма', 'Ext', 'Form.xml');
  fs.mkdirSync(path.dirname(formPath), { recursive: true });
  fs.copyFileSync(sourceForm, formPath);
  if (moduleText !== undefined) {
    const modulePath = path.join(path.dirname(formPath), 'Form', 'Module.bsl');
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    fs.writeFileSync(modulePath, moduleText, 'utf-8');
  }
  return { root, formPath, modulePath: path.join(path.dirname(formPath), 'Form', 'Module.bsl') };
}

function createHarness(options: {
  readonly supportMode?: SupportMode;
  readonly changesForbidden?: boolean;
  readonly repositoryRestricted?: boolean;
  readonly moduleText?: string;
  readonly sourceForm?: string;
} = {}): Harness {
  const fx = createFixture(options.moduleText, options.sourceForm ?? FORM_20);
  const mutations: (readonly string[])[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  const support = {
    getSupportMode: () => options.supportMode ?? SupportMode.None,
    hasChangesForbidden: () => options.changesForbidden === true,
  } as unknown as Pick<SupportInfoService, 'getSupportMode' | 'hasChangesForbidden'>;
  const repository = {
    isEditRestricted: () => options.repositoryRestricted === true,
  } as unknown as Pick<RepositoryService, 'isEditRestricted'>;
  const provider = new FormEditorViewProvider(
    support,
    repository,
    vscode.Uri.file(EXTENSION_ROOT),
    { appendLine: (line: string) => { logs.push(line); } } as unknown as vscode.OutputChannel,
    (files) => { mutations.push(files); },
  );
  return {
    root: fx.root,
    formPath: fx.formPath,
    provider,
    mutations,
    warnings,
    errors,
    logs,
    dispose: () => {
      provider.dispose();
      fs.rmSync(fx.root, { recursive: true, force: true });
    },
  };
}

suite('FormEditorViewProvider — webview-редактор формы', () => {
  let panels: FakeWebviewPanelFactory;
  let originalWarn: typeof vscode.window.showWarningMessage;
  let originalError: typeof vscode.window.showErrorMessage;
  let harness: Harness | undefined;

  setup(() => {
    panels = installFakeWebviewPanels();
    const windowRef = vscode.window as Pick<typeof vscode.window, 'showWarningMessage' | 'showErrorMessage'>;
    originalWarn = windowRef.showWarningMessage;
    originalError = windowRef.showErrorMessage;
    windowRef.showWarningMessage = ((message: string) => {
      harness?.warnings.push(message);
      return Promise.resolve(undefined);
    });
    windowRef.showErrorMessage = ((message: string) => {
      harness?.errors.push(message);
      return Promise.resolve(undefined);
    });
  });

  teardown(() => {
    harness?.dispose();
    harness = undefined;
    (vscode.window as Pick<typeof vscode.window, 'showWarningMessage' | 'showErrorMessage'>).showWarningMessage = originalWarn;
    (vscode.window as Pick<typeof vscode.window, 'showWarningMessage' | 'showErrorMessage'>).showErrorMessage = originalError;
    panels.restore();
  });

  function open(options: Parameters<typeof createHarness>[0] = {}): { h: Harness; receive: (message: unknown) => void } {
    harness = createHarness(options);
    harness.provider.show('ФормаЭлемента', harness.formPath);
    const [panel] = panels.panels;
    return { h: harness, receive: panel.receive };
  }

  test('открывает редактор, отдаёт начальное состояние и применяет операции с сохранением', async () => {
    const { h, receive } = open({ moduleText: 'Процедура Тест()\r\nКонецПроцедуры\r\n' });
    const [panel] = panels.panels;
    const initial = readInitialState(panel.htmlHistory[0]) as FormEditorState;
    assert.strictEqual(initial.locked, false);
    assert.strictEqual(initial.title, 'Форма');
    assert.strictEqual(initial.canUndo, false);
    assert.ok(initial.elements.some((element) => element.name === 'Наименование'));

    // служебные/некорректные сообщения игнорируются
    receive({ type: 'ready' });
    await flush();
    assert.strictEqual(panel.posted.length, 0);

    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'addElement', payload: { kind: 'button', name: 'Кнопка', title: 'Кнопка' } },
    });
    await flush();
    const afterAdd = (panel.posted.at(-1) as { state: FormEditorState }).state;
    assert.ok(afterAdd.elements.some((element) => element.name === 'Кнопка'));
    assert.strictEqual(afterAdd.dirty, true);
    assert.strictEqual(afterAdd.canUndo, true);

    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'bindEvent', payload: { element: 'Кнопка', event: 'Click', handler: 'КнопкаНажатие' } },
    });
    await flush();
    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'updateElementProperty', payload: { element: 'Кнопка', key: 'Visible', value: false } },
    });
    await flush();

    receive({ type: 'formEditorCommand', command: 'save' });
    await flush();
    assert.strictEqual(h.mutations.length, 1);
    assert.ok(h.mutations[0].includes(h.formPath));
    assert.ok(fs.readFileSync(h.formPath, 'utf-8').includes('name="Кнопка"'));
    assert.ok(fs.readFileSync(path.join(path.dirname(h.formPath), 'Form', 'Module.bsl'), 'utf-8').includes('Процедура КнопкаНажатие'));
    const validation = new FormToolsService().validate({ formPath: h.formPath });
    assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
    const afterSave = (panel.posted.at(-1) as { state: FormEditorState }).state;
    assert.strictEqual(afterSave.dirty, false);

    // повторное сохранение без изменений не вызывает afterMutation
    receive({ type: 'formEditorCommand', command: 'save' });
    await flush();
    assert.strictEqual(h.mutations.length, 1);

    // undo/redo/discard
    receive({ type: 'formEditorCommand', command: 'undo' });
    await flush();
    assert.strictEqual((panel.posted.at(-1) as { state: FormEditorState }).state.canRedo, true);
    receive({ type: 'formEditorCommand', command: 'redo' });
    await flush();
    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'setFormProperty', patch: { title: 'Черновик' } },
    });
    await flush();
    receive({ type: 'formEditorCommand', command: 'discard' });
    await flush();
    assert.strictEqual((panel.posted.at(-1) as { state: FormEditorState }).state.dirty, false);
    receive({ type: 'formEditorCommand', command: 'reload' });
    await flush();
    receive({ type: 'formEditorCommand', command: 'unknown' });
    await flush();
    receive({ type: 'formEditorCommand' });
    await flush();
    assert.deepStrictEqual(h.errors, []);
    assert.deepStrictEqual(h.warnings, []);
  });

  test('ошибки операций, конфликт и ошибка перечитывания', async () => {
    const { h, receive } = open({ moduleText: 'Процедура Тест()\r\nКонецПроцедуры\r\n' });
    const [panel] = panels.panels;

    receive({ type: 'formEditorCommand', command: 'apply', payload: { type: 'unknown' } });
    await flush();
    assert.strictEqual(h.errors.length, 1);
    assert.match(h.errors[0], /Некорректная операция/);

    receive({ type: 'formEditorCommand', command: 'apply', payload: { type: 'removeElement', element: 'Нет' } });
    await flush();
    assert.strictEqual(h.errors.length, 2);
    assert.ok(h.logs.some((line) => line.includes('[formEditor][error]')));

    // внешнее изменение: apply/save дают предупреждение о конфликте
    fs.appendFileSync(h.formPath, '\n');
    const postedBefore = panel.posted.length;
    receive({ type: 'formEditorCommand', command: 'apply', payload: { type: 'setFormProperty', patch: { title: 'X' } } });
    await flush();
    assert.strictEqual(h.warnings.length, 1);
    assert.match(h.warnings[0], /изменён извне/);
    assert.ok(panel.posted.length > postedBefore);
    receive({ type: 'formEditorCommand', command: 'save' });
    await flush();
    assert.strictEqual(h.warnings.length, 2);

    // перечитывание после удаления файла — ошибка
    fs.rmSync(h.formPath);
    receive({ type: 'formEditorCommand', command: 'reload' });
    await flush();
    assert.strictEqual(h.errors.length, 3);
    assert.match(h.errors[2], /Не удалось перечитать форму/);
  });

  test('блокировка поддержкой и хранилищем запрещает правки, но разрешает перечитать', async () => {
    const locked = open({ supportMode: SupportMode.Locked, changesForbidden: true });
    const lockedState = readInitialState(panels.panels[0].htmlHistory[0]) as FormEditorState;
    assert.strictEqual(lockedState.locked, true);
    assert.match(lockedState.lockReason ?? '', /запрещены/);
    const before = fs.readFileSync(locked.h.formPath, 'utf-8');
    locked.receive({ type: 'formEditorCommand', command: 'apply', payload: { type: 'setFormProperty', patch: { title: 'X' } } });
    await flush();
    assert.strictEqual(locked.h.warnings.length, 1);
    assert.match(locked.h.warnings[0], /Редактирование формы запрещено/);
    assert.strictEqual(fs.readFileSync(locked.h.formPath, 'utf-8'), before);
    locked.receive({ type: 'formEditorCommand', command: 'reload' });
    await flush();
    assert.strictEqual(panels.panels[0].posted.length, 1);
    locked.h.dispose();
    harness = undefined;

    const lockedBySupport = createHarness({ supportMode: SupportMode.Locked, changesForbidden: false });
    harness = lockedBySupport;
    lockedBySupport.provider.show('Форма', lockedBySupport.formPath);
    const state2 = readInitialState(panels.panels[panels.panels.length - 1].htmlHistory[0]) as FormEditorState;
    assert.match(state2.lockReason ?? '', /на поддержке/);
    lockedBySupport.dispose();
    harness = undefined;

    const restricted = createHarness({ repositoryRestricted: true });
    harness = restricted;
    restricted.provider.show('Форма', restricted.formPath);
    const state3 = readInitialState(panels.panels[panels.panels.length - 1].htmlHistory[0]) as FormEditorState;
    assert.strictEqual(state3.locked, true);
    assert.match(state3.lockReason ?? '', /хранилище/);
  });

  test('общая форма 2.21: открытие, правка через webview и сохранение с BOM', async () => {
    harness = createHarness({ sourceForm: FORM_21 });
    harness.provider.show('ОбщаяФорма', harness.formPath);
    const [panel] = panels.panels;
    const initial = readInitialState(panel.htmlHistory[0]) as FormEditorState;
    assert.strictEqual(initial.formatVersion, '2.21');
    assert.deepStrictEqual(initial.elements, []);
    const receive = panel.receive;
    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'addAttribute', payload: { name: 'Реквизит', type: 'string' } },
    });
    await flush();
    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'addElement', payload: { kind: 'input', name: 'Поле', title: 'Поле', path: 'Реквизит.Значение' } },
    });
    await flush();
    receive({
      type: 'formEditorCommand',
      command: 'apply',
      payload: { type: 'bindEvent', payload: { event: 'OnCreateAtServer' } },
    });
    await flush();
    receive({ type: 'formEditorCommand', command: 'save' });
    await flush();
    assert.strictEqual(harness.mutations.length, 1);
    const savedXml = fs.readFileSync(harness.formPath);
    assert.deepStrictEqual([...savedXml.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(fs.readFileSync(harness.formPath, 'utf-8').includes('version="2.21"'));
    assert.ok(fs.existsSync(path.join(path.dirname(harness.formPath), 'Form', 'Module.bsl')));
    const validation = new FormToolsService().validate({ formPath: harness.formPath });
    assert.strictEqual(validation.errors, 0, validation.lines.join('\n'));
  });

  test('повторное открытие переиспользует панель, dispose закрывает и игнорирует старые сообщения', async () => {
    const { h, receive } = open({ moduleText: 'Процедура Тест()\r\nКонецПроцедуры\r\n' });
    const [panel] = panels.panels;
    h.provider.show('Другая форма', h.formPath);
    assert.strictEqual(panels.panels.length, 1);
    assert.strictEqual(panel.revealCount(), 1);
    assert.ok(panel.htmlHistory.length >= 2);

    // сообщение от панели после повторного show обрабатывается тем же active
    receive({ type: 'formEditorCommand', command: 'apply', payload: { type: 'setFormProperty', patch: { title: 'После повтора' } } });
    await flush();
    assert.strictEqual((panel.posted.at(-1) as { state: FormEditorState }).state.title, 'После повтора');

    // внешний dispose панели очищает active
    panel.panel.dispose();
    assert.strictEqual(panel.isDisposed(), true);
    // сообщение после dispose игнорируется
    receive({ type: 'formEditorCommand', command: 'save' });
    await flush();
    assert.strictEqual(h.mutations.length, 0);
    // show после dispose создаёт новую панель
    h.provider.show('Заново', h.formPath);
    assert.strictEqual(panels.panels.length, 2);
    // dispose провайдера закрывает панель (ветка false в onDidDispose)
    h.provider.dispose();
    assert.strictEqual(panels.panels[1].isDisposed(), true);
  });
});
