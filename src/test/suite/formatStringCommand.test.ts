import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CommandServices } from '../../ui/commands/_shared';
import { registerCommands } from '../../ui/commands/CommandRegistry';
import {
  FORMAT_STRING_COMMAND_ID,
  openFormatStringConstructor,
  registerFormatStringCommands,
} from '../../ui/commands/format/FormatStringCommand';
import { FormatStringViewProvider } from '../../ui/views/formatString/FormatStringViewProvider';
import type { FormatStringFormDto, FormatStringStateDto } from '../../ui/views/formatString/formatStringTypes';
import { type FakeWebviewPanelFactory, installFakeWebviewPanels, readInitialState } from './support/fakeWebviewPanel';
import { revertDirtyAndCloseAll } from './support/editorTabsHarness';

const ROOT = path.resolve(__dirname, '../../..');
const EXTENSION_URI = vscode.Uri.file(ROOT);

function createFakeContext(): vscode.ExtensionContext {
  return { subscriptions: [] } as unknown as vscode.ExtensionContext;
}

function disposeContext(context: vscode.ExtensionContext): void {
  for (const disposable of context.subscriptions) {
    disposable.dispose();
  }
}

function waitFor(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Не дождались: ${what}`));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function waitTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setCursor(editor: vscode.TextEditor, offset: number): void {
  const position = editor.document.positionAt(offset);
  editor.selection = new vscode.Selection(position, position);
}

function setSelection(editor: vscode.TextEditor, start: number, end: number): void {
  editor.selection = new vscode.Selection(
    editor.document.positionAt(start),
    editor.document.positionAt(end)
  );
}

suite('Конструктор форматной строки — команда и редактор', function () {
  this.timeout(15_000);

  let panels: FakeWebviewPanelFactory;
  let provider: FormatStringViewProvider;
  let context: vscode.ExtensionContext;

  setup(() => {
    panels = installFakeWebviewPanels();
    provider = new FormatStringViewProvider(EXTENSION_URI);
    context = createFakeContext();
    registerFormatStringCommands(context, { formatStringViewProvider: provider });
  });

  teardown(() => {
    disposeContext(context);
    provider.dispose();
    panels.restore();
  });

  test('команда объявлена в package.json и регистрируется через CommandRegistry', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as {
      contributes: {
        commands: { command: string; title?: string; enablement?: string }[];
        menus: { 'editor/context': { command?: string; when?: string }[] };
      };
    };
    const declared = manifest.contributes.commands.find((entry) => entry.command === FORMAT_STRING_COMMAND_ID);
    assert.ok(declared, 'команда должна быть объявлена в package.json');
    assert.ok(declared.title?.includes('форматной строки'));
    assert.ok(declared.enablement?.includes('editorLangId == bsl'));
    assert.ok(manifest.contributes.menus['editor/context'].some((entry) => entry.command === FORMAT_STRING_COMMAND_ID));

    disposeContext(context);
    context = createFakeContext();
    registerCommands(context, {} as unknown as CommandServices);
    try {
      const registered = await vscode.commands.getCommands(true);
      assert.ok(registered.includes(FORMAT_STRING_COMMAND_ID));
    } finally {
      disposeContext(context);
      context = createFakeContext();
      registerFormatStringCommands(context, { formatStringViewProvider: provider });
    }
  });

  test('без провайдера и в не-BSL документе команда безопасно ничего не делает', async () => {
    const bsl = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Сообщить("ЧДЦ=2");' });
    const bslEditor = await vscode.window.showTextDocument(bsl);
    await openFormatStringConstructor(bslEditor, {});
    assert.strictEqual(panels.panels.length, 0);

    const plain = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'ЧДЦ=2' });
    const plainEditor = await vscode.window.showTextDocument(plain);
    await openFormatStringConstructor(plainEditor, { formatStringViewProvider: provider });
    assert.strictEqual(panels.panels.length, 0);
  });

  test('редактирует строковый аргумент Формат(): отмена сохраняет документ', async () => {
    const content = 'Результат = Формат(Сумма, "ЧДЦ=2; ЧН=""нет""");';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    setCursor(editor, content.indexOf('ЧДЦ'));
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
    assert.strictEqual(state.mode, 'callArgument');
    assert.strictEqual(state.form.number.fractionDigits, '2');
    assert.strictEqual(state.form.number.zeroText, 'нет');
    panels.panels[0].receive({ type: 'cancel' });
    await waitFor(() => panels.panels[0].isDisposed(), 'закрытие панели');
    await waitTick();
    assert.strictEqual(document.getText(), content);
  });

  test('вставляет отредактированный литерал с экранированием кавычек и сохраняет остальной текст', async () => {
    const content = 'Результат = Формат(Сумма, "ЧДЦ=2; ЧН=""нет"""); // хвост';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    setCursor(editor, content.indexOf('ЧДЦ'));
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
    const form: FormatStringFormDto = {
      ...state.form,
      number: { ...state.form.number, fractionDigits: '3', zeroText: 'нет;все' },
    };
    panels.panels[0].receive({ type: 'preview', form });
    await waitFor(() => panels.panels[0].posted.length === 1, 'предпросмотр');
    assert.strictEqual(
      (panels.panels[0].posted[0] as { state: FormatStringStateDto }).state.resultString,
      'ЧДЦ=3; ЧН="нет;все"'
    );
    panels.panels[0].receive({ type: 'apply', form });
    const expected = 'Результат = Формат(Сумма, "ЧДЦ=3; ЧН=""нет;все"""); // хвост';
    await waitFor(() => document.getText() === expected, 'замена литерала');
  });

  test('многострочный литерал и CRLF-документ: заменяется только литерал', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-format-string-'));
    const file = path.join(dir, 'Module.bsl');
    const content = 'Текст = "ЧДЦ=2;\r\n|ЧГ=0";\r\n';
    fs.writeFileSync(file, content, 'utf-8');
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      assert.strictEqual(document.eol, vscode.EndOfLine.CRLF);
      setCursor(editor, content.indexOf('ЧДЦ'));
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 1, 'открытие панели');
      const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
      assert.strictEqual(state.mode, 'literal');
      assert.strictEqual(state.form.number.fractionDigits, '2');
      assert.strictEqual(state.form.number.groupSize, '0');
      const form: FormatStringFormDto = {
        ...state.form,
        number: { ...state.form.number, fractionDigits: '1' },
      };
      panels.panels[0].receive({ type: 'apply', form });
      const expected = 'Текст = "ЧДЦ=1; ЧГ=0";\r\n';
      await waitFor(() => document.getText() === expected, 'замена многострочного литерала');
    } finally {
      await revertDirtyAndCloseAll();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('создаёт строку в позиции курсора и при отмене не меняет несохранённый документ', async () => {
    const content = 'Сообщить();';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    assert.strictEqual(document.isUntitled, true);
    setCursor(editor, content.indexOf('()') + 1);
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
    assert.strictEqual(state.mode, 'create');
    const form: FormatStringFormDto = {
      ...state.form,
      number: { ...state.form.number, fractionDigits: '2' },
    };
    panels.panels[0].receive({ type: 'apply', form });
    await waitFor(() => document.getText() === 'Сообщить("ЧДЦ=2");', 'вставка новой строки');

    const cancelDoc = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Сообщить();' });
    const cancelEditor = await vscode.window.showTextDocument(cancelDoc);
    setCursor(cancelEditor, 9);
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 2, 'вторая панель');
    panels.panels[1].receive({ type: 'cancel' });
    await waitFor(() => panels.panels[1].isDisposed(), 'отмена');
    await waitTick();
    assert.strictEqual(cancelDoc.getText(), 'Сообщить();');
  });

  test('выделенный текст без кавычек заменяется литералом', async () => {
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'ЧДЦ=2' });
    const editor = await vscode.window.showTextDocument(document);
    setSelection(editor, 0, document.getText().length);
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
    assert.strictEqual(state.mode, 'selection');
    assert.strictEqual(state.form.number.fractionDigits, '2');
    panels.panels[0].receive({ type: 'apply', form: state.form });
    await waitFor(() => document.getText() === '"ЧДЦ=2"', 'оборачивание выделения');
  });

  test('неподдерживаемые параметры явно показываются и сохраняются при применении', async () => {
    const content = 'Х = "ЧДЦ=2; ДП=abc";';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    setCursor(editor, content.indexOf('ЧДЦ'));
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    const fake = panels.panels[0];
    const state = readInitialState(fake.htmlHistory[0]) as FormatStringStateDto;
    assert.deepStrictEqual(state.unsupported, ['ДП=abc']);
    assert.strictEqual(state.warnings.length, 1);
    const form: FormatStringFormDto = {
      ...state.form,
      number: { ...state.form.number, fractionDigits: '3' },
    };
    fake.receive({ type: 'preview', form });
    await waitFor(() => fake.posted.length === 1, 'предпросмотр');
    assert.strictEqual((fake.posted[0] as { state: FormatStringStateDto }).state.resultString, 'ЧДЦ=3; ДП=abc');
    fake.receive({ type: 'apply', form });
    await waitFor(() => document.getText() === 'Х = "ЧДЦ=3; ДП=abc";', 'сохранение неподдерживаемого параметра');
  });

  test('изменение или закрытие документа во время редактирования отменяет вставку', async () => {
    const warnings: string[] = [];
    const windowRef = vscode.window as unknown as { showWarningMessage: typeof vscode.window.showWarningMessage };
    const original = windowRef.showWarningMessage;
    windowRef.showWarningMessage = (message: string) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    };
    try {
      const content = 'Х = "ЧДЦ=2";';
      const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
      const editor = await vscode.window.showTextDocument(document);
      setCursor(editor, content.indexOf('ЧДЦ'));
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 1, 'открытие панели');
      const state = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
      await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), '!'));
      panels.panels[0].receive({ type: 'apply', form: state.form });
      await waitFor(() => warnings.length === 1, 'предупреждение об изменении');
      await waitTick();
      assert.strictEqual(document.getText(), '!Х = "ЧДЦ=2";');

      const second = await vscode.workspace.openTextDocument({ language: 'bsl', content: 'Y = "ЧГ=0";' });
      const secondEditor = await vscode.window.showTextDocument(second);
      setCursor(secondEditor, 7);
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 2, 'вторая панель');
      const secondState = readInitialState(panels.panels[1].htmlHistory[0]) as FormatStringStateDto;
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      await waitFor(() => second.isClosed, 'закрытие документа');
      panels.panels[1].receive({ type: 'apply', form: secondState.form });
      await waitFor(() => warnings.length === 2, 'предупреждение о закрытом документе');
    } finally {
      windowRef.showWarningMessage = original;
    }
  });

  test('сообщает об отклонённой редактором вставке', async () => {
    const content = 'Х = "ЧДЦ=2";';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    setCursor(editor, content.indexOf('ЧДЦ'));
    const workspace = vscode.workspace as Pick<typeof vscode.workspace, 'applyEdit'>;
    const window = vscode.window as Pick<typeof vscode.window, 'showWarningMessage'>;
    const applyEdit = workspace.applyEdit;
    const showWarningMessage = window.showWarningMessage;
    const warnings: string[] = [];
    workspace.applyEdit = () => Promise.resolve(false);
    window.showWarningMessage = (message: string) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    };
    try {
      const command = openFormatStringConstructor(editor, { formatStringViewProvider: provider });
      const fake = panels.panels[0];
      const state = readInitialState(fake.htmlHistory[0]) as FormatStringStateDto;
      fake.receive({ type: 'apply', form: state.form });
      await command;
      assert.match(warnings[0], /Не удалось вставить/);
      assert.strictEqual(document.getText(), content);
    } finally {
      workspace.applyEdit = applyEdit;
      window.showWarningMessage = showWarningMessage;
    }
  });

  test('создаёт и повторно открывает формат даты в реальном файле (ДФ и ДЛФ)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-format-date-'));
    const file = path.join(dir, 'Module.bsl');
    fs.writeFileSync(file, 'Текст = ;', 'utf-8');
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      setCursor(editor, 'Текст = '.length);
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 1, 'открытие панели даты');
      const createState = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
      assert.strictEqual(createState.mode, 'create');
      const dateForm: FormatStringFormDto = {
        ...createState.form,
        kind: 'date',
        trialValue: '2026-12-24 15:04:05',
        date: { format: 'dd MMMM yyyy', localFormat: null },
      };
      panels.panels[0].receive({ type: 'apply', form: dateForm });
      const expectedCreated = 'Текст = "ДФ=""dd MMMM yyyy""";';
      await waitFor(() => document.getText() === expectedCreated, 'создание форматной строки даты');
      await document.save();
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), expectedCreated);
      await revertDirtyAndCloseAll();

      const reopened = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      assert.strictEqual(reopened.getText(), expectedCreated);
      const reopenedEditor = await vscode.window.showTextDocument(reopened);
      setCursor(reopenedEditor, reopened.getText().indexOf('ДФ'));
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 2, 'повторное открытие панели даты');
      const reopenedState = readInitialState(panels.panels[1].htmlHistory[0]) as FormatStringStateDto;
      assert.strictEqual(reopenedState.mode, 'literal');
      assert.strictEqual(reopenedState.form.kind, 'date');
      assert.strictEqual(reopenedState.form.date.format, 'dd MMMM yyyy');
      assert.strictEqual(reopenedState.preview, '24 декабря 2026');
      const localDateForm: FormatStringFormDto = {
        ...reopenedState.form,
        date: { format: null, localFormat: 'ДЛ' },
      };
      panels.panels[1].receive({ type: 'apply', form: localDateForm });
      await waitFor(() => reopened.getText() === 'Текст = "ДЛФ=ДЛ";', 'замена на ДЛФ=ДЛ');
    } finally {
      await revertDirtyAndCloseAll();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('создаёт и повторно открывает булев формат в реальном файле (БИ и БЛ)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-format-boolean-'));
    const file = path.join(dir, 'Module.bsl');
    fs.writeFileSync(file, 'Флаг = ;', 'utf-8');
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      setCursor(editor, 'Флаг = '.length);
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 1, 'открытие панели булева');
      const createState = readInitialState(panels.panels[0].htmlHistory[0]) as FormatStringStateDto;
      assert.strictEqual(createState.mode, 'create');
      const booleanForm: FormatStringFormDto = {
        ...createState.form,
        kind: 'boolean',
        trialValue: 'Истина',
        boolean: { trueText: 'Есть', falseText: 'Нету' },
      };
      panels.panels[0].receive({ type: 'apply', form: booleanForm });
      const expectedCreated = 'Флаг = "БИ=Есть; БЛ=Нету";';
      await waitFor(() => document.getText() === expectedCreated, 'создание булевой форматной строки');
      await document.save();
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), expectedCreated);
      await revertDirtyAndCloseAll();

      const reopened = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      assert.strictEqual(reopened.getText(), expectedCreated);
      const reopenedEditor = await vscode.window.showTextDocument(reopened);
      setCursor(reopenedEditor, reopened.getText().indexOf('БИ'));
      await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
      await waitFor(() => panels.panels.length === 2, 'повторное открытие панели булева');
      const reopenedState = readInitialState(panels.panels[1].htmlHistory[0]) as FormatStringStateDto;
      assert.strictEqual(reopenedState.mode, 'literal');
      assert.strictEqual(reopenedState.form.kind, 'boolean');
      assert.deepStrictEqual(reopenedState.form.boolean, { trueText: 'Есть', falseText: 'Нету' });
      assert.strictEqual(reopenedState.preview, 'Есть');
      const editedForm: FormatStringFormDto = {
        ...reopenedState.form,
        boolean: { ...reopenedState.form.boolean, falseText: 'Ложь' },
      };
      panels.panels[1].receive({ type: 'apply', form: editedForm });
      await waitFor(() => reopened.getText() === 'Флаг = "БИ=Есть; БЛ=Ложь";', 'изменение БЛ');
    } finally {
      await revertDirtyAndCloseAll();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('apply с повреждённой формой не меняет документ', async () => {
    const content = 'Х = "ЧДЦ=2";';
    const document = await vscode.workspace.openTextDocument({ language: 'bsl', content });
    const editor = await vscode.window.showTextDocument(document);
    setCursor(editor, content.indexOf('ЧДЦ'));
    await vscode.commands.executeCommand(FORMAT_STRING_COMMAND_ID);
    await waitFor(() => panels.panels.length === 1, 'открытие панели');
    panels.panels[0].receive({ type: 'apply', form: null });
    await waitFor(() => panels.panels[0].isDisposed(), 'отклонение повреждённой формы');
    await waitTick();
    assert.strictEqual(document.getText(), content);
  });
});
