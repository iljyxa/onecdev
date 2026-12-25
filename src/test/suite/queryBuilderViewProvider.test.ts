import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  createEmptyQueryDocument,
  type QueryDocument,
  type QuerySelectBranch,
  type QuerySelectStatement,
} from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { encodeBslStringLiteral } from '../../infra/sdbl/BslLiterals';
import {
  QueryMetadataService,
  type QueryMetadataField,
  type QueryTablesResult,
} from '../../infra/query/QueryMetadataService';
import {
  QueryBuilderViewProvider,
  collectQueryTables,
  type QueryBuilderStateDto,
} from '../../ui/views/queryBuilder/QueryBuilderViewProvider';
import {
  type FakeWebviewPanel,
  type FakeWebviewPanelFactory,
  installFakeWebviewPanels,
  readInitialState,
} from './support/fakeWebviewPanel';

const ROOT = path.resolve(__dirname, '../../../');
const EXTENSION_URI = vscode.Uri.file(ROOT);
const CF_ROOT = path.resolve(ROOT, 'example/2.21/src/cf');
const ENTRIES = [{ rootPath: CF_ROOT, kind: 'cf' as const }];

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Ожидался разбор документа: ${source} (${result.reason})`);
  }
  return result.document;
}

function selectAt(document: QueryDocument, index = 0): QuerySelectStatement {
  const statement = document.statements[index];
  if (statement.kind !== 'select') {
    assert.fail('ожидалась инструкция ВЫБРАТЬ');
  }
  return statement;
}

function withTerminated(document: QueryDocument, terminated: boolean): QueryDocument {
  return {
    ...document,
    statements: document.statements.map((statement) =>
      statement.kind === 'select' ? { ...statement, terminated } : statement
    ),
  };
}

function withHead(
  document: QueryDocument,
  update: (head: QuerySelectBranch) => QuerySelectBranch
): QueryDocument {
  return {
    ...document,
    statements: document.statements.map((statement, index) =>
      index === 0 && statement.kind === 'select'
        ? { ...statement, query: { ...statement.query, head: update(statement.query.head) } }
        : statement
    ),
  };
}

const JOIN_DOCUMENT = parseOk([
  'ВЫБРАТЬ',
  '\tТ.Наименование КАК Наименование,',
  '\tТ.Код КАК Код',
  'ИЗ',
  '\tСправочник.Валюты КАК Т',
  '\tЛЕВОЕ СОЕДИНЕНИЕ Справочник.Контрагенты КАК К',
  '\t\tПО Т.Ссылка = К.Ссылка',
  'ГДЕ',
  '\tТ.Наименование = "Цена"',
  'УПОРЯДОЧИТЬ ПО',
  '\tТ.Наименование ВОЗР',
].join('\n'));

const SIMPLE_DOCUMENT = parseOk('ВЫБРАТЬ А ИЗ Справочник.Валюты');

class CountingMetadataService extends QueryMetadataService {
  readTablesCalls = 0;

  override readTables(configRoot: string): QueryTablesResult {
    this.readTablesCalls++;
    return super.readTables(configRoot);
  }
}

class MutatingFieldsMetadataService extends QueryMetadataService {
  onGetTableFields: (() => void) | undefined;

  override getTableFields(configRoot: string, tableName: string): QueryMetadataField[] {
    const hook = this.onGetTableFields;
    if (hook !== undefined) {
      this.onGetTableFields = undefined;
      hook();
    }
    return super.getTableFields(configRoot, tableName);
  }
}

/**
 * Закрывает редакторы и удаляет временный каталог с реальными файлами.
 * На Windows VS Code освобождает watcher-ы и дескрипторы асинхронно, поэтому
 * асинхронное удаление с ограниченными повторами ждёт освобождения ресурсов
 * без фиксированной паузы; ошибка удаления возвращается вызывающему тесту.
 */
async function closeEditorsAndRemove(temp: string): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await fs.promises.rm(temp, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
}

function stateOf(panel: FakeWebviewPanel): QueryBuilderStateDto {
  const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
  return initial;
}

function lastState(panel: FakeWebviewPanel): QueryBuilderStateDto {
  const message = panel.posted[panel.posted.length - 1] as { type: string; state: QueryBuilderStateDto };
  assert.strictEqual(message.type, 'queryBuilderState');
  return message.state;
}

function lastPreview(panel: FakeWebviewPanel): { previewQuery: string; validationErrors: readonly string[] } {
  const message = panel.posted[panel.posted.length - 1] as {
    type: string;
    previewQuery: string;
    validationErrors: readonly string[];
  };
  assert.strictEqual(message.type, 'queryBuilderPreview');
  return message;
}

function lastStatus(panel: FakeWebviewPanel): { kind: string; message: string } {
  const message = panel.posted[panel.posted.length - 1] as { type: string; kind: string; message: string };
  assert.strictEqual(message.type, 'queryBuilderStatus');
  return message;
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Не дождались: ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function patchTextDocuments(documents: readonly vscode.TextDocument[]): () => void {
  const workspaceRef = vscode.workspace as { textDocuments: readonly vscode.TextDocument[] };
  const descriptor = Object.getOwnPropertyDescriptor(workspaceRef, 'textDocuments');
  Object.defineProperty(workspaceRef, 'textDocuments', { configurable: true, get: () => documents });
  return () => {
    if (descriptor !== undefined) {
      Object.defineProperty(workspaceRef, 'textDocuments', descriptor);
    } else {
      Reflect.deleteProperty(workspaceRef, 'textDocuments');
    }
  };
}

function createTestTextDocument(target: vscode.TextDocument): {
  document: vscode.TextDocument;
  setText: (value: string) => void;
} {
  let text = target.getText();
  const document = {
    uri: target.uri,
    fileName: target.fileName,
    isUntitled: target.isUntitled,
    languageId: target.languageId,
    version: target.version,
    isDirty: target.isDirty,
    isClosed: target.isClosed,
    eol: target.eol,
    lineCount: target.lineCount,
    getText: () => text,
    offsetAt: (position: vscode.Position) => target.offsetAt(position),
    positionAt: (offset: number) => target.positionAt(offset),
  } as unknown as vscode.TextDocument;
  return {
    document,
    setText: (value) => {
      text = value;
    },
  };
}

async function openEditor(content: string, language = 'bsl'): Promise<vscode.TextEditor> {
  const document = await vscode.workspace.openTextDocument({ language, content });
  return vscode.window.showTextDocument(document);
}

async function closeEditors(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

suite('Конструктор запросов 1С: панель и правки документа (#256, #328)', () => {
  let panels: FakeWebviewPanelFactory;
  let provider: QueryBuilderViewProvider;
  let warnings: string[];
  let originalWarning: typeof vscode.window.showWarningMessage;

  setup(() => {
    panels = installFakeWebviewPanels();
    provider = new QueryBuilderViewProvider(EXTENSION_URI, new QueryMetadataService());
    warnings = [];
    const windowRef = vscode.window as Pick<typeof vscode.window, 'showWarningMessage'>;
    originalWarning = windowRef.showWarningMessage;
    windowRef.showWarningMessage = (message: string) => {
      warnings.push(message);
      return Promise.resolve(undefined);
    };
  });

  teardown(async () => {
    provider.dispose();
    panels.restore();
    (vscode.window as Pick<typeof vscode.window, 'showWarningMessage'>).showWarningMessage = originalWarning;
    await closeEditors();
  });

  test('создание: состояние, поля таблиц, обновление документа и вставка с экранированием', async () => {
    const content = '\tЗапрос.Текст = ';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, content.length, 0, content.length);
    provider.create(editor, ENTRIES);

    assert.strictEqual(panels.panels.length, 1);
    const panel = panels.panels[0];
    const initial = stateOf(panel);
    assert.strictEqual(initial.mode, 'create');
    assert.strictEqual(initial.activeStatementIndex, 0);
    assert.deepStrictEqual(initial.document, createEmptyQueryDocument());
    assert.strictEqual(initial.previewQuery, 'ВЫБРАТЬ');
    assert.deepStrictEqual(initial.validationErrors, [
      'Инструкция 1: основная ветвь: список выбора пуст.',
    ]);
    assert.ok(initial.tables.some((table) => table.name === 'Справочник.Валюты'));
    assert.deepStrictEqual(initial.fields, {});

    panel.receive({ type: 'ready' });
    assert.deepStrictEqual(lastState(panel), initial);

    panel.receive({ type: 'requestTableFields', table: 'Справочник.Валюты' });
    const withFields = lastState(panel);
    const fields = withFields.fields['Справочник.Валюты'];
    assert.ok(fields.some((field) => field.name === 'Ссылка'));
    assert.ok(fields.some((field) => field.name === 'Наименование'));
    assert.ok(fields.some((field) => field.name === 'НаименованиеОсновнойВалюты'));
    const postedBeforeRepeat = panel.posted.length;
    panel.receive({ type: 'requestTableFields', table: 'Справочник.Валюты' });
    assert.strictEqual(panel.posted.length, postedBeforeRepeat + 1);
    assert.deepStrictEqual(lastState(panel).fields, withFields.fields);

    panel.receive(null);
    assert.strictEqual(lastStatus(panel).kind, 'error');
    assert.ok(lastStatus(panel).message.includes('Некорректное сообщение'));
    panel.receive({ type: 'update', document: null });
    assert.strictEqual(lastStatus(panel).kind, 'error');

    panel.receive({ type: 'update', document: JOIN_DOCUMENT });
    const updated = lastPreview(panel);
    assert.ok(updated.previewQuery.includes('ЛЕВОЕ СОЕДИНЕНИЕ Справочник.Контрагенты КАК К'));
    assert.ok(updated.previewQuery.includes('ГДЕ\n\tТ.Наименование = "Цена"'));
    assert.deepStrictEqual(updated.validationErrors, []);

    panel.receive({ type: 'confirm', document: withTerminated(JOIN_DOCUMENT, true) });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после вставки');
    const text = editor.document.getText();
    const eol = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    assert.ok(text.startsWith(content + `"ВЫБРАТЬ${eol}\t|\tТ.Наименование КАК Наименование,`), text);
    assert.ok(text.includes(`${eol}\t|ГДЕ${eol}\t|\tТ.Наименование = ""Цена""`), text);
    assert.ok(text.includes(`${eol}\t|УПОРЯДОЧИТЬ ПО${eol}\t|\tТ.Наименование ВОЗР;`), text);
    assert.strictEqual(editor.document.isDirty, true);
  });

  test('отмена создания не меняет документ', async () => {
    const content = 'Исходный текст;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, content.length, 0, content.length);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];
    panel.receive({ type: 'cancel' });
    assert.strictEqual(panel.isDisposed(), true);
    assert.strictEqual(editor.document.getText(), content);
  });

  test('предупреждения: нет редактора, не BSL, нет конфигурации', async () => {
    provider.create(undefined, ENTRIES);
    assert.ok(warnings[0].includes('Откройте редактор'));
    assert.strictEqual(panels.panels.length, 0);

    const plain = await openEditor('Текст', 'plaintext');
    provider.create(plain, ENTRIES);
    assert.ok(warnings[1].includes('только в модулях BSL'));
    assert.strictEqual(panels.panels.length, 0);

    const bsl = await openEditor('Текст;');
    provider.create(bsl, []);
    assert.ok(warnings[2].includes('найдена конфигурация'));
    assert.strictEqual(panels.panels.length, 0);
  });

  test('редактирование существующего запроса с группировкой сохраняет отступы и CRLF', async () => {
    const query = 'ВЫБРАТЬ\r\n\t|\tТ.Вид КАК Вид,\r\n\t|\tКОЛИЧЕСТВО(*) КАК Количество\r\n\t|ИЗ\r\n\t|\tСправочник.Валюты КАК Т\r\n\t|СГРУППИРОВАТЬ ПО\r\n\t|\tТ.Вид';
    const content = `\tЗапрос.Текст = "${query}";`;
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('Т.Вид'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);

    assert.strictEqual(panels.panels.length, 1);
    const panel = panels.panels[0];
    const initial = stateOf(panel);
    assert.strictEqual(initial.mode, 'edit');
    const initialStatement = selectAt(initial.document);
    assert.strictEqual(
      initialStatement.query.head.from?.source.kind === 'table'
        ? initialStatement.query.head.from.source.table
        : '',
      'Справочник.Валюты'
    );
    assert.strictEqual(initialStatement.query.head.groupBy.length, 1);
    assert.strictEqual(initialStatement.query.head.groupBy[0].kind, 'name');
    const countItem = initialStatement.query.head.select[1];
    assert.strictEqual(countItem.expression.kind, 'call');
    const countExpression = countItem.expression;
    assert.strictEqual(countExpression.kind, 'call');
    assert.strictEqual(countExpression.name, 'КОЛИЧЕСТВО');
    assert.strictEqual(countExpression.star, true);
    assert.ok(initial.fields['Справочник.Валюты'].some((field) => field.name === 'Наименование'));
    assert.ok(initial.previewQuery.includes('СГРУППИРОВАТЬ ПО\n\tТ.Вид'));

    const nextDocument = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Вид КАК ВидВалюты,',
      '\tКОЛИЧЕСТВО(*) КАК Количество',
      'ИЗ',
      '\tСправочник.Валюты КАК Т',
      'СГРУППИРОВАТЬ ПО',
      '\tТ.Вид;',
    ].join('\n'));
    panel.receive({ type: 'update', document: nextDocument });
    const preview = lastPreview(panel).previewQuery;
    assert.ok(preview.includes('Т.Вид КАК ВидВалюты,'));
    assert.ok(preview.endsWith('Т.Вид;'), preview);
    panel.receive({ type: 'confirm', document: nextDocument });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после замены литерала');

    const updated = editor.document.getText();
    assert.ok(updated.startsWith('\tЗапрос.Текст = "ВЫБРАТЬ\r\n\t|\tТ.Вид КАК ВидВалюты,'));
    assert.ok(updated.includes('\r\n\t|СГРУППИРОВАТЬ ПО\r\n\t|\tТ.Вид;"'));
    assert.ok(updated.endsWith('";'));
  });

  test('отмена редактирования и конфликты документа не меняют текст', async () => {
    const content = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    panels.panels[0].receive({ type: 'cancel' });
    assert.strictEqual(panels.panels[0].isDisposed(), true);
    assert.strictEqual(editor.document.getText(), content);

    provider.open(editor, ENTRIES);
    const panel = panels.panels[1];
    const edit = new vscode.WorkspaceEdit();
    edit.insert(editor.document.uri, new vscode.Position(0, 0), '// правка\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const changedText = editor.document.getText();
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    await waitFor(
      () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
      'сообщение о конфликте документа'
    );
    const status = lastStatus(panel);
    assert.strictEqual(status.kind, 'error');
    assert.ok(status.message.includes('изменён'));
    assert.strictEqual(panels.panels[1].isDisposed(), false);
    assert.strictEqual(editor.document.getText(), changedText);
  });

  test('ошибки подтверждения: неполный документ, закрытый документ и отказ applyEdit', async () => {
    const content = 'Исходный;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];
    panel.receive({ type: 'confirm', document: createEmptyQueryDocument() });
    const invalidStatus = lastStatus(panel);
    assert.strictEqual(invalidStatus.kind, 'error');
    assert.strictEqual(invalidStatus.message, 'Инструкция 1: основная ветвь: список выбора пуст.');
    assert.strictEqual(panel.isDisposed(), false);
    assert.strictEqual(editor.document.getText(), content);
    panel.receive({ type: 'cancel' });

    const fileEditor = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т";');
    const fileCursor = fileEditor.document.positionAt(fileEditor.document.getText().indexOf('ВЫБРАТЬ'));
    fileEditor.selection = new vscode.Selection(fileCursor, fileCursor);
    provider.open(fileEditor, ENTRIES);
    const editPanel = panels.panels[1];
    const workspaceRef = vscode.workspace as { textDocuments: readonly vscode.TextDocument[] };
    const descriptor = Object.getOwnPropertyDescriptor(workspaceRef, 'textDocuments');
    try {
      Object.defineProperty(workspaceRef, 'textDocuments', { configurable: true, get: () => [] });
      editPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => editPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение о закрытом документе'
      );
      const closedStatus = lastStatus(editPanel);
      assert.ok(closedStatus.message.includes('больше не открыт'));
      assert.strictEqual(editPanel.isDisposed(), false);
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(workspaceRef, 'textDocuments', descriptor);
      } else {
        Reflect.deleteProperty(workspaceRef, 'textDocuments');
      }
    }
    editPanel.receive({ type: 'cancel' });

    const editor2 = await openEditor(content);
    editor2.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor2, ENTRIES);
    const applyPanel = panels.panels[2];
    const applyWorkspaceRef = vscode.workspace as Pick<typeof vscode.workspace, 'applyEdit'>;
    const originalApply = applyWorkspaceRef.applyEdit;
    applyWorkspaceRef.applyEdit = () => Promise.resolve(false);
    try {
      applyPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => applyPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение об ошибке applyEdit'
      );
      const applyStatus = lastStatus(applyPanel);
      assert.ok(applyStatus.message.includes('Не удалось изменить документ'));
      assert.strictEqual(editor2.document.getText(), content);
    } finally {
      applyWorkspaceRef.applyEdit = originalApply;
    }
  });

  test('открытие: предупреждения для отсутствующего литерала, конкатенации и некорректного запроса', async () => {
    provider.open(undefined, ENTRIES);
    assert.ok(warnings[0].includes('Откройте редактор'));

    const plain = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т";', 'plaintext');
    const plainCursor = plain.document.positionAt(9);
    plain.selection = new vscode.Selection(plainCursor, plainCursor);
    provider.open(plain, ENTRIES);
    assert.ok(warnings[1].includes('только в модулях BSL'));

    const editor = await openEditor('Текст = "просто строка";');
    let cursor = editor.document.positionAt(13);
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    assert.ok(warnings[2].includes('не содержит запроса'));

    const invalid = await openEditor('Текст = "ВЫБРАТЬ А ИЗ";');
    cursor = invalid.document.positionAt(invalid.document.getText().indexOf('ВЫБРАТЬ'));
    invalid.selection = new vscode.Selection(cursor, cursor);
    provider.open(invalid, ENTRIES);
    assert.ok(warnings[3].length > 0);
    assert.strictEqual(panels.panels.length, 0);

    const concat = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т" + Хвост;');
    cursor = concat.document.positionAt(concat.document.getText().indexOf('ВЫБРАТЬ'));
    concat.selection = new vscode.Selection(cursor, cursor);
    provider.open(concat, ENTRIES);
    assert.ok(warnings[4].includes('Конкатенация'));

    const valid = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т";');
    cursor = valid.document.positionAt(valid.document.getText().indexOf('ВЫБРАТЬ'));
    valid.selection = new vscode.Selection(cursor, cursor);
    provider.open(valid, []);
    assert.ok(warnings[5].includes('найдена конфигурация'));
    assert.strictEqual(panels.panels.length, 0);
  });

  test('открытие виртуальной таблицы, комментариев и пакета предпросмотр и правка', async () => {
    const query = [
      '// ведущий комментарий',
      'ВЫБРАТЬ',
      '\tТ.Наименование',
      'ПОМЕСТИТЬ Вт',
      'ИЗ',
      '\tСправочник.Валюты КАК Т;',
      'ВЫБРАТЬ',
      '\tВт.Наименование',
      'ИЗ',
      '\tВт;',
      'ВЫБРАТЬ',
      '\tО.Наименование',
      'ИЗ',
      '\tРегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О',
    ].join('\n');
    const content = `Текст = ${encodeBslStringLiteral(query, '', '\n')};`;
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = stateOf(panel);
    assert.strictEqual(initial.mode, 'edit');
    assert.strictEqual(initial.document.statements.length, 3);
    assert.ok(initial.document.statements[0].comments?.some((comment) => comment.raw === '// ведущий комментарий'));
    assert.ok(initial.fields['Справочник.Валюты'].length > 0);
    assert.ok(initial.fields['РегистрНакопления.ТоварыНаСкладах.Остатки'].length > 0);
    assert.ok(initial.previewQuery.startsWith('// ведущий комментарий\nВЫБРАТЬ'));
    assert.ok(initial.previewQuery.includes('ПОМЕСТИТЬ Вт\n'));
    assert.ok(initial.previewQuery.includes('Справочник.Валюты КАК Т;'));
    assert.deepStrictEqual(initial.validationErrors, []);

    panel.receive({ type: 'update', document: initial.document });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
    panel.receive({ type: 'confirm', document: initial.document });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после пакета');
    const updated = editor.document.getText();
    assert.ok(updated.startsWith('Текст = "// ведущий комментарий\n|ВЫБРАТЬ'), updated);
    assert.ok(updated.includes('\n|ПОМЕСТИТЬ Вт\n'), updated);
    assert.ok(updated.includes('\n|\tРегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О'), updated);
  });

  test('подтверждение семантически невалидного документа не меняет текст', async () => {
    const content = 'Исходный текст;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];
    const invalidAlias = withHead(JOIN_DOCUMENT, (head) => ({
      ...head,
      select: [{ expression: head.select[0].expression, alias: 'Поле один' }],
    }));
    const invalidTable = withHead(JOIN_DOCUMENT, (head) => ({
      ...head,
      from: {
        source: { kind: 'table', table: 'Справочник.Валюты КАК Х' },
        joins: [],
      },
    }));
    const emptySelect = withHead(JOIN_DOCUMENT, (head) => ({ ...head, select: [] }));
    const destroyedTemp = parseOk(
      'ВЫБРАТЬ 1 ПОМЕСТИТЬ Вт; УНИЧТОЖИТЬ Вт; ВЫБРАТЬ 1 ИЗ Вт'
    );
    const invalidLiteral = withHead(JOIN_DOCUMENT, (head) => ({
      ...head,
      select: [{
        expression: { kind: 'literal', literalKind: 'number', raw: '' },
      }],
    }));
    const cases: readonly [QueryDocument, string][] = [
      [invalidAlias, 'псевдоним'],
      [invalidTable, 'некорректное имя'],
      [emptySelect, 'список выбора пуст'],
      [destroyedTemp, 'уже уничтожена'],
      [invalidLiteral, 'пустой или некорректный литерал'],
    ];
    for (const [document, expected] of cases) {
      panel.receive({ type: 'confirm', document });
      await waitFor(
        () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        `ошибка проверки документа: ${expected}`
      );
      const status = lastStatus(panel);
      assert.strictEqual(status.kind, 'error');
      assert.ok(status.message.includes(expected), `${expected}: ${status.message}`);
      assert.strictEqual(panel.isDisposed(), false);
      assert.strictEqual(editor.document.getText(), content);
      panel.posted.length = 0;
    }
    panel.receive({ type: 'confirm', document: { statements: [{ kind: 'select' }] } });
    assert.ok(lastStatus(panel).message.includes('Некорректное сообщение'));
    assert.strictEqual(editor.document.getText(), content);
    panel.receive({ type: 'cancel' });
  });

  test('подтверждение ВЫБРАТЬ * и КОЛИЧЕСТВО(*) вставляет запрос', async () => {
    const content = 'Текст = ';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, content.length, 0, content.length);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];
    panel.receive({
      type: 'confirm',
      document: parseOk('ВЫБРАТЬ * ИЗ Справочник.Валюты'),
    });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после ВЫБРАТЬ *');
    const starEol = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    assert.ok(editor.document.getText().startsWith(`Текст = "ВЫБРАТЬ${starEol}|\t*${starEol}|ИЗ${starEol}|\tСправочник.Валюты"`));
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    const countEditor = await openEditor('Текст = ');
    countEditor.selection = new vscode.Selection(0, 'Текст = '.length, 0, 'Текст = '.length);
    provider.create(countEditor, ENTRIES);
    const countPanel = panels.panels[1];
    countPanel.receive({
      type: 'confirm',
      document: parseOk('ВЫБРАТЬ КОЛИЧЕСТВО(*) КАК Количество ИЗ Справочник.Валюты'),
    });
    await waitFor(() => countPanel.isDisposed(), 'панель закрыта после КОЛИЧЕСТВО(*)');
    const countEol = countEditor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    assert.ok(countEditor.document.getText().startsWith(
      `Текст = "ВЫБРАТЬ${countEol}|\tКОЛИЧЕСТВО(*) КАК Количество${countEol}|ИЗ${countEol}|\tСправочник.Валюты"`
    ));
  });

  test('сохранение dirty-документа не мешает подтверждению, внешнее изменение файла отклоняется', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-dirty-'));
    try {
      const file = path.join(temp, 'Грязный.bsl');
      const original = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
      fs.writeFileSync(file, original, 'utf-8');
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      const dirtyEdit = new vscode.WorkspaceEdit();
      dirtyEdit.insert(document.uri, new vscode.Position(0, 0), `// dirty${eol}`);
      assert.ok(await vscode.workspace.applyEdit(dirtyEdit));
      assert.strictEqual(document.isDirty, true);
      const dirtyText = document.getText();
      assert.ok(dirtyText.startsWith(`// dirty${eol}`));
      const cursor = document.positionAt(dirtyText.indexOf('ВЫБРАТЬ'));
      editor.selection = new vscode.Selection(cursor, cursor);
      provider.open(editor, ENTRIES);
      const panel = panels.panels[0];
      const versionBeforeSave = document.version;
      assert.ok(await document.save());
      assert.strictEqual(document.isDirty, false);
      assert.strictEqual(document.version, versionBeforeSave);

      panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(() => panel.isDisposed(), 'панель закрыта после сохранения dirty-документа');
      assert.ok(document.getText().startsWith(`// dirty${eol}Текст = "ВЫБРАТЬ`));
      assert.strictEqual(document.isDirty, true);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

      const externalFile = path.join(temp, 'Внешний.bsl');
      const externalOriginal = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
      fs.writeFileSync(externalFile, externalOriginal, 'utf-8');
      const externalDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(externalFile));
      const externalEditor = await vscode.window.showTextDocument(externalDocument);
      const externalCursor = externalDocument.positionAt(externalOriginal.indexOf('ВЫБРАТЬ'));
      externalEditor.selection = new vscode.Selection(externalCursor, externalCursor);
      provider.open(externalEditor, ENTRIES);
      const externalPanel = panels.panels[1];
      fs.writeFileSync(externalFile, 'Текст = "ВЫБРАТЬ Б ИЗ У";', 'utf-8');
      externalPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => externalPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение о внешнем изменении файла'
      );
      assert.ok(lastStatus(externalPanel).message.includes('на диске'));
      assert.strictEqual(externalDocument.getText(), externalOriginal);
      assert.strictEqual(externalPanel.isDisposed(), false);
      externalPanel.receive({ type: 'cancel' });
    } finally {
      await closeEditorsAndRemove(temp);
    }
  });

  test('снимок текста и цели правки защищают от устаревшей правки', async () => {
    const content = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
    const editor = await openEditor(content);
    const originalDocument = editor.document;
    const cursor = originalDocument.positionAt(content.indexOf('ВЫБРАТЬ'));
    const fakeDocument = createTestTextDocument(originalDocument);
    const fakeEditor = {
      document: fakeDocument.document,
      selection: new vscode.Selection(cursor, cursor),
    } as unknown as vscode.TextEditor;
    provider.open(fakeEditor, ENTRIES);
    const panel = panels.panels[0];
    const restoreDocuments = patchTextDocuments([fakeDocument.document]);
    try {
      fakeDocument.setText(`X${originalDocument.getText()}`);
      panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение об устаревшей цели'
      );
      assert.ok(lastStatus(panel).message.includes('Цель правки устарела'));
      assert.strictEqual(originalDocument.getText(), content);
      assert.strictEqual(panel.isDisposed(), false);
      panel.posted.length = 0;

      fakeDocument.setText(`${originalDocument.getText()} `);
      panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение об изменившемся тексте'
      );
      assert.ok(lastStatus(panel).message.includes('Текст документа изменился'));
      assert.strictEqual(originalDocument.getText(), content);
      assert.strictEqual(panel.isDisposed(), false);
    } finally {
      restoreDocuments();
    }
    panel.receive({ type: 'cancel' });

    fakeDocument.setText(originalDocument.getText());
    const reopenedDocument = createTestTextDocument(originalDocument);
    const restoreReopened = patchTextDocuments([reopenedDocument.document]);
    try {
      provider.open(fakeEditor, ENTRIES);
      const reopenedPanel = panels.panels[1];
      reopenedPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => reopenedPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение о повторном открытии документа'
      );
      assert.ok(lastStatus(reopenedPanel).message.includes('закрыт и открыт заново'));
      assert.strictEqual(originalDocument.getText(), content);
      assert.strictEqual(reopenedPanel.isDisposed(), false);
      reopenedPanel.receive({ type: 'cancel' });
    } finally {
      restoreReopened();
    }

    const createContent = 'А';
    const createBaseEditor = await openEditor(createContent);
    const createOriginalDocument = createBaseEditor.document;
    const createFakeDocument = createTestTextDocument(createOriginalDocument);
    const createFakeEditor = {
      document: createFakeDocument.document,
      selection: new vscode.Selection(0, 1, 0, 1),
    } as unknown as vscode.TextEditor;
    provider.create(createFakeEditor, ENTRIES);
    const createPanel = panels.panels[2];
    const restoreCreateDocuments = patchTextDocuments([createFakeDocument.document]);
    try {
      createFakeDocument.setText('');
      createPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => createPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение об устаревшей позиции вставки'
      );
      assert.ok(lastStatus(createPanel).message.includes('Цель правки устарела'));
      assert.strictEqual(createOriginalDocument.getText(), createContent);
    } finally {
      restoreCreateDocuments();
      createPanel.receive({ type: 'cancel' });
    }
  });

  test('закрытие и повторное открытие документа с совпавшим version не применяет правку', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-reopen-'));
    try {
      const file = path.join(temp, 'Модуль.bsl');
      const content = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
      fs.writeFileSync(file, content, 'utf-8');
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      const version = document.version;
      const cursor = document.positionAt(content.indexOf('ВЫБРАТЬ'));
      editor.selection = new vscode.Selection(cursor, cursor);
      provider.open(editor, ENTRIES);
      const panel = panels.panels[0];

      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      const changedContent = 'Текст = "ВЫБРАТЬ Б ИЗ У";';
      fs.writeFileSync(file, changedContent, 'utf-8');
      const reopenedDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const reopenedEditor = await vscode.window.showTextDocument(reopenedDocument);
      assert.strictEqual(reopenedDocument.version, version);
      const reopenedCursor = reopenedDocument.positionAt(changedContent.indexOf('ВЫБРАТЬ'));
      reopenedEditor.selection = new vscode.Selection(reopenedCursor, reopenedCursor);
      const beforeConfirm = reopenedDocument.getText();

      panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение о повторном открытии документа'
      );
      const message = lastStatus(panel).message;
      assert.ok(
        message.includes('на диске') || message.includes('закрыт и открыт заново'),
        message
      );
      assert.strictEqual(reopenedDocument.getText(), beforeConfirm);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), changedContent);
      assert.strictEqual(panel.isDisposed(), false);
      panel.receive({ type: 'cancel' });

      const deletedFile = path.join(temp, 'Удалён.bsl');
      const deletedContent = 'Текст = "ВЫБРАТЬ А ИЗ Т";';
      fs.writeFileSync(deletedFile, deletedContent, 'utf-8');
      const deletedDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(deletedFile));
      const deletedEditor = await vscode.window.showTextDocument(deletedDocument);
      const deletedCursor = deletedDocument.positionAt(deletedContent.indexOf('ВЫБРАТЬ'));
      deletedEditor.selection = new vscode.Selection(deletedCursor, deletedCursor);
      provider.open(deletedEditor, ENTRIES);
      const deletedPanel = panels.panels[1];
      const deletedBeforeConfirm = deletedDocument.getText();
      fs.unlinkSync(deletedFile);
      deletedPanel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
      await waitFor(
        () => deletedPanel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
        'сообщение об удалённом файле'
      );
      assert.ok(lastStatus(deletedPanel).message.includes('на диске'));
      assert.strictEqual(deletedDocument.getText(), deletedBeforeConfirm);
      assert.strictEqual(deletedPanel.isDisposed(), false);
      deletedPanel.receive({ type: 'cancel' });
    } finally {
      await closeEditorsAndRemove(temp);
    }
  });

  test('отсутствующий Configuration.xml: подтверждение запроса без проверки каталога применяет правку', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-no-config-confirm-'));
    try {
      const content = 'Текст = ';
      const editor = await openEditor(content);
      editor.selection = new vscode.Selection(0, content.length, 0, content.length);
      provider.create(editor, [{ rootPath: temp, kind: 'cf' as const }]);
      assert.ok(warnings.some((message) => message.includes('Configuration.xml')));
      const panel = panels.panels[0];
      assert.deepStrictEqual(stateOf(panel).tables, []);
      const query = parseOk('ВЫБРАТЬ Код ИЗ Справочник.Валюты');
      panel.receive({ type: 'update', document: query });
      assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
      panel.receive({ type: 'confirm', document: query });
      await waitFor(() => panel.isDisposed(), 'панель закрыта после подтверждения без каталога');
      assert.ok(editor.document.getText().includes('Справочник.Валюты'));
      assert.strictEqual(editor.document.getText().startsWith('Текст = "ВЫБРАТЬ'), true);
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('неполный каталог из-за битого XML объекта: подтверждение не отклоняет запрос к пропущенной таблице', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-incomplete-catalog-'));
    try {
      fs.mkdirSync(path.join(temp, 'Catalogs'), { recursive: true });
      fs.writeFileSync(
        path.join(temp, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Валюты</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      fs.writeFileSync(path.join(temp, 'Catalogs', 'Валюты.xml'), 'not xml', 'utf-8');
      const content = 'Текст = "ВЫБРАТЬ 1 ИЗ Справочник.Валюты";';
      const editor = await openEditor(content);
      const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
      editor.selection = new vscode.Selection(cursor, cursor);
      provider.open(editor, [{ rootPath: temp, kind: 'cf' as const }]);
      const panel = panels.panels[0];
      assert.deepStrictEqual(stateOf(panel).tables, []);
      const query = parseOk('ВЫБРАТЬ 1 ИЗ Справочник.Валюты');
      panel.receive({ type: 'update', document: query });
      assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
      panel.receive({ type: 'confirm', document: query });
      await waitFor(() => panel.isDisposed(), 'панель закрыта после подтверждения с неполным каталогом');
      assert.ok(editor.document.getText().includes('Справочник.Валюты'));
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('расширение CFE: запрос к таблице основной конфигурации не блокируется неполным каталогом', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-cfe-catalog-'));
    try {
      fs.writeFileSync(
        path.join(temp, 'Configuration.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Расширение</Name></Properties>
    <ChildObjects/>
  </Configuration>
</MetaDataObject>`,
        'utf-8'
      );
      const entries = [
        { rootPath: CF_ROOT, kind: 'cf' as const },
        { rootPath: temp, kind: 'cfe' as const },
      ];

      const createModule = path.join(temp, 'Модуль.bsl');
      const createContent = 'Текст = ';
      fs.writeFileSync(createModule, createContent, 'utf-8');
      const createDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(createModule));
      const createEditor = await vscode.window.showTextDocument(createDocument);
      createEditor.selection = new vscode.Selection(0, createContent.length, 0, createContent.length);
      provider.create(createEditor, entries);
      const createPanel = panels.panels[0];
      assert.deepStrictEqual(stateOf(createPanel).tables, []);
      const query = parseOk('ВЫБРАТЬ Код ИЗ Справочник.Валюты');
      createPanel.receive({ type: 'update', document: query });
      assert.deepStrictEqual(lastPreview(createPanel).validationErrors, []);
      createPanel.receive({ type: 'confirm', document: query });
      await waitFor(() => createPanel.isDisposed(), 'панель закрыта после подтверждения CFE create');
      assert.ok(createEditor.document.getText().includes('Справочник.Валюты'));
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      const openModule = path.join(temp, 'Модуль2.bsl');
      const openQuery = 'ВЫБРАТЬ Код ИЗ Справочник.Валюты';
      const openContent = `Текст = "${openQuery}";`;
      fs.writeFileSync(openModule, openContent, 'utf-8');
      const openDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(openModule));
      const openEditor = await vscode.window.showTextDocument(openDocument);
      const cursor = openDocument.positionAt(openContent.indexOf('ВЫБРАТЬ'));
      openEditor.selection = new vscode.Selection(cursor, cursor);
      provider.open(openEditor, entries);
      const openPanel = panels.panels[1];
      const openState = stateOf(openPanel);
      assert.deepStrictEqual(openState.validationErrors, []);
      openPanel.receive({ type: 'confirm', document: openState.document });
      await waitFor(() => openPanel.isDisposed(), 'панель закрыта после подтверждения CFE open');
      assert.ok(openEditor.document.getText().includes('Справочник.Валюты'));
    } finally {
      await closeEditorsAndRemove(temp);
    }
  });

  test('отсутствующий Configuration.xml: предупреждение и пустой список без исключения', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-no-config-'));
    try {
      const entries = [{ rootPath: temp, kind: 'cf' as const }];
      const editor = await openEditor('Текст;');
      editor.selection = new vscode.Selection(0, 0, 0, 0);
      provider.create(editor, entries);
      assert.ok(warnings.some((message) => message.includes('Configuration.xml')));
      assert.strictEqual(panels.panels.length, 1);
      assert.deepStrictEqual(stateOf(panels.panels[0]).tables, []);
      panels.panels[0].receive({ type: 'cancel' });

      const openEditorQuery = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т";');
      const cursor = openEditorQuery.document.positionAt(openEditorQuery.document.getText().indexOf('ВЫБРАТЬ'));
      openEditorQuery.selection = new vscode.Selection(cursor, cursor);
      provider.open(openEditorQuery, entries);
      assert.ok(warnings.filter((message) => message.includes('Configuration.xml')).length >= 2);
      assert.strictEqual(panels.panels.length, 2);
      assert.deepStrictEqual(stateOf(panels.panels[1]).tables, []);
      panels.panels[1].receive({ type: 'cancel' });
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('поля виртуальных таблиц и подзапросов загружаются без дублей, валидация использует метаданные и параметры ВТ', async () => {
    const query = [
      'ВЫБРАТЬ Т.Наименование ПОМЕСТИТЬ Вт ИЗ Справочник.Валюты КАК Т;',
      [
        'ВЫБРАТЬ Вр.Наименование, П.Поле',
        'ИЗ Вт КАК Вр',
        'ВНУТРЕННЕЕ СОЕДИНЕНИЕ',
        '\t(ВЫБРАТЬ К.Наименование КАК Поле ИЗ Справочник.Контрагенты КАК К) КАК П',
        '\tПО Вр.Наименование = П.Поле;',
      ].join('\n'),
      'ВЫБРАТЬ О.Товар ИЗ РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О',
    ].join('\n');
    const content = `Текст = ${encodeBslStringLiteral(query, '', '\n')};`;
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = stateOf(panel);
    assert.ok(initial.fields['Справочник.Валюты'].length > 0);
    assert.ok(initial.fields['Справочник.Контрагенты'].length > 0);
    assert.ok(initial.fields['РегистрНакопления.ТоварыНаСкладах.Остатки'].length > 0);
    assert.strictEqual(initial.fields['Вт'], undefined);
    assert.deepStrictEqual(initial.validationErrors, []);

    const fieldsBefore = Object.keys(initial.fields).length;
    panel.receive({
      type: 'requestTableFields',
      table: 'РегистрНакопления.ТоварыНаСкладах.Остатки',
    });
    const repeated = lastState(panel);
    assert.strictEqual(Object.keys(repeated.fields).length, fieldsBefore);
    assert.ok(repeated.fields['РегистрНакопления.ТоварыНаСкладах.Остатки'].length > 0);

    panel.receive({ type: 'update', document: initial.document });
    const preview = lastPreview(panel);
    assert.ok(preview.previewQuery.includes('ПОМЕСТИТЬ Вт'));
    assert.ok(preview.previewQuery.includes('РегистрНакопления.ТоварыНаСкладах.Остатки(&Дата)'));
    assert.deepStrictEqual(preview.validationErrors, []);

    panel.receive({
      type: 'confirm',
      document: parseOk('ВЫБРАТЬ 1 ИЗ Справочник.Несуществующая КАК Н'),
    });
    await waitFor(
      () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
      'ошибка отсутствующей таблицы метаданных'
    );
    assert.ok(lastStatus(panel).message.includes('отсутствует в метаданных'));
    panel.posted.length = 0;

    const turnoverDocument = parseOk(
      'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(&Дата) КАК О'
    );
    panel.receive({ type: 'update', document: turnoverDocument });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);

    panel.receive({
      type: 'confirm',
      document: parseOk(
        'ВЫБРАТЬ 1 ИЗ РегистрНакопления.ТоварыНаСкладах.Обороты(, , , , , &Лишний) КАК О'
      ),
    });
    await waitFor(
      () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
      'ошибка количества параметров виртуальной таблицы'
    );
    assert.ok(lastStatus(panel).message.includes('не более 4 параметров'));
    assert.strictEqual(panel.isDisposed(), false);
    panel.receive({ type: 'cancel' });
  });

  test('открытие слишком большого статического запроса не открывает панель и показывает предупреждение', async () => {
    const query = `ВЫБРАТЬ ${Array.from({ length: 11_000 }, () => '1').join(', ')}`;
    const content = `Текст = ${encodeBslStringLiteral(query, '', '\n')};`;
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 0);
    assert.ok(
      warnings.some((message) => message.includes('слишком большой')),
      warnings.join('\n')
    );
  });

  test('открытие запроса с фактической глубиной JSON сверх лимита не открывает панель', async () => {
    const query = `ВЫБРАТЬ (1)${'.Поле'.repeat(1100)}`;
    const content = `Текст = ${encodeBslStringLiteral(query, '', '\n')};`;
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 0);
    assert.ok(
      warnings.some((message) => message.includes('слишком глубокий')),
      warnings.join('\n')
    );
  });

  test('повторное открытие переиспользует панель, dispose закрывает, collectQueryTables рекурсивно собирает таблицы', async () => {
    const editor = await openEditor('Текст = "ВЫБРАТЬ А ИЗ Т";');
    const cursor = editor.document.positionAt(editor.document.getText().indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    assert.strictEqual(panel.revealCount(), 0);
    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 1);
    assert.strictEqual(panel.revealCount(), 1);
    provider.dispose();
    assert.strictEqual(panel.isDisposed(), true);
    provider.dispose();
    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 2);

    assert.deepStrictEqual(collectQueryTables(createEmptyQueryDocument()), []);
    assert.deepStrictEqual(collectQueryTables(JOIN_DOCUMENT), [
      'Справочник.Валюты',
      'Справочник.Контрагенты',
    ]);
    assert.deepStrictEqual(
      collectQueryTables({
        ...JOIN_DOCUMENT,
        statements: JOIN_DOCUMENT.statements.map((statement) =>
          statement.kind === 'select'
            ? {
                ...statement,
                query: {
                  ...statement.query,
                  head: {
                    ...statement.query.head,
                    from: {
                      source: statement.query.head.from?.source ?? { kind: 'table', table: 'Справочник.Валюты' },
                      joins: [
                        ...(statement.query.head.from?.joins ?? []),
                        {
                          kind: 'inner',
                          source: { kind: 'table', table: 'Справочник.Валюты' },
                          condition: { kind: 'isNull', value: { kind: 'name', parts: ['Т', 'Код'] }, negated: true },
                        },
                      ],
                    },
                  },
                },
              }
            : statement
        ),
      }),
      ['Справочник.Валюты', 'Справочник.Контрагенты']
    );
    const packageDocument = parseOk([
      'ВЫБРАТЬ Т.А ПОМЕСТИТЬ Вт ИЗ Справочник.Валюты КАК Т;',
      'ВЫБРАТЬ * ИЗ Вт;',
      'ВЫБРАТЬ П.А ИЗ (ВЫБРАТЬ К.А ИЗ Справочник.Контрагенты КАК К) КАК П;',
      'ВЫБРАТЬ В2.А ИЗ Справочник.Валюты КАК В2',
    ].join('\n'));
    assert.deepStrictEqual(collectQueryTables(packageDocument), [
      'Справочник.Валюты',
      'Справочник.Контрагенты',
    ]);
  });

  test('повторная инициализация webview с невалидным черновиком блокирует confirm до update', async () => {
    const content = 'Исходный;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];

    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
    panel.receive({ type: 'expressionErrors', errors: ['Ожидалось выражение.'] });

    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    const errorsStatus = lastStatus(panel);
    assert.strictEqual(errorsStatus.kind, 'error');
    assert.ok(errorsStatus.message.includes('ошибк'), errorsStatus.message);
    assert.strictEqual(panel.isDisposed(), false);
    assert.strictEqual(editor.document.getText(), content);

    panel.posted.length = 0;
    panel.receive({ type: 'ready' });
    const reloadedState = panel.posted[0] as { type?: string };
    assert.strictEqual(reloadedState.type, 'queryBuilderState');
    const lostStatus = lastStatus(panel);
    assert.strictEqual(lostStatus.kind, 'error');
    assert.ok(lostStatus.message.includes('потерян'), lostStatus.message);

    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    const blockedStatus = lastStatus(panel);
    assert.strictEqual(blockedStatus.kind, 'error');
    assert.ok(blockedStatus.message.includes('потерян'), blockedStatus.message);
    assert.strictEqual(panel.isDisposed(), false);
    assert.strictEqual(editor.document.getText(), content);

    panel.posted.length = 0;
    panel.receive({ type: 'ready' });
    assert.strictEqual(lastStatus(panel).kind, 'error');
    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    assert.strictEqual(lastStatus(panel).kind, 'error');
    assert.strictEqual(editor.document.getText(), content);

    panel.receive({ type: 'expressionErrors', errors: [] });
    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    assert.strictEqual(lastStatus(panel).kind, 'error');
    assert.strictEqual(panel.isDisposed(), false);

    const fixed = parseOk('ВЫБРАТЬ А ИЗ Справочник.Валюты');
    panel.posted.length = 0;
    panel.receive({ type: 'update', document: fixed });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
    assert.ok(
      panel.posted.some(
        (message) =>
          (message as { type?: string }).type === 'queryBuilderStatus' &&
          (message as { kind?: string }).kind === 'idle' &&
          (message as { message?: string }).message === ''
      ),
      'статус блокировки черновика должен сброситься после update'
    );
    panel.receive({ type: 'confirm', document: fixed });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после исправления');
    assert.ok(editor.document.getText().includes('Справочник.Валюты'));
  });

  test('несинхронизированный документ сверх бюджета блокирует confirm после перезагрузки до update', async () => {
    const content = 'Исходный;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];

    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
    panel.receive({ type: 'documentPending' });

    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    const pendingStatus = lastStatus(panel);
    assert.strictEqual(pendingStatus.kind, 'error');
    assert.ok(pendingStatus.message.includes('синхронизирован'), pendingStatus.message);
    assert.strictEqual(panel.isDisposed(), false);
    assert.strictEqual(editor.document.getText(), content);

    panel.posted.length = 0;
    panel.receive({ type: 'ready' });
    const reloadedState = panel.posted[0] as { type?: string };
    assert.strictEqual(reloadedState.type, 'queryBuilderState');
    const lostStatus = lastStatus(panel);
    assert.strictEqual(lostStatus.kind, 'error');
    assert.ok(lostStatus.message.includes('потерян'), lostStatus.message);

    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    const blockedStatus = lastStatus(panel);
    assert.strictEqual(blockedStatus.kind, 'error');
    assert.ok(blockedStatus.message.includes('потерян'), blockedStatus.message);
    assert.strictEqual(panel.isDisposed(), false);
    assert.strictEqual(editor.document.getText(), content);

    const fixed = parseOk('ВЫБРАТЬ А ИЗ Справочник.Валюты');
    panel.posted.length = 0;
    panel.receive({ type: 'update', document: fixed });
    assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
    assert.ok(
      panel.posted.some(
        (message) =>
          (message as { type?: string }).type === 'queryBuilderStatus' &&
          (message as { kind?: string }).kind === 'idle' &&
          (message as { message?: string }).message === ''
      ),
      'статус потерянного черновика должен сброситься после update'
    );
    panel.receive({ type: 'confirm', document: fixed });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после синхронизации');
    assert.ok(editor.document.getText().includes('Справочник.Валюты'));
  });

  test('статус блокировки сбрасывается только при снятии блокирующего черновика', async () => {
    const content = 'Исходный;';
    const editor = await openEditor(content);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];

    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    panel.receive({ type: 'documentPending' });
    panel.posted.length = 0;
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    assert.ok(lastStatus(panel).message.includes('синхронизирован'));
    panel.posted.length = 0;
    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    assert.ok(
      panel.posted.some(
        (message) =>
          (message as { type?: string }).type === 'queryBuilderStatus' &&
          (message as { kind?: string }).kind === 'idle' &&
          (message as { message?: string }).message === ''
      )
    );

    // Блокирующий черновик без ранее отправленного статуса: сбрасывать нечего.
    panel.receive({ type: 'documentPending' });
    panel.posted.length = 0;
    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    assert.ok(
      !panel.posted.some(
        (message) => (message as { type?: string }).type === 'queryBuilderStatus'
      )
    );

    // Чужой статус после потерянного черновика не стирается.
    panel.receive({ type: 'expressionErrors', errors: ['Ошибка выражения.'] });
    panel.receive({ type: 'ready' });
    panel.receive(null);
    assert.ok(lastStatus(panel).message.includes('Некорректное сообщение'));
    panel.posted.length = 0;
    panel.receive({ type: 'update', document: SIMPLE_DOCUMENT });
    assert.ok(
      !panel.posted.some(
        (message) =>
          (message as { type?: string }).type === 'queryBuilderStatus' &&
          (message as { kind?: string }).kind === 'idle'
      )
    );
    panel.receive({ type: 'confirm', document: SIMPLE_DOCUMENT });
    await waitFor(() => panel.isDisposed(), 'подтверждение работает после снятия флага');
  });

  test('объект, добавленный в XML после открытия панели, проходит актуальную проверку каталога', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-fresh-catalog-'));
    try {
      fs.mkdirSync(path.join(temp, 'Catalogs'), { recursive: true });
      const configXml = (names: readonly string[]): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects>${names.map((name) => `<Catalog>${name}</Catalog>`).join('')}</ChildObjects>
  </Configuration>
</MetaDataObject>`;
      const catalogXml = (name: string): string =>
        `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>${name}</Name></Properties>
    <ChildObjects>
      <Attribute><Properties><Name>Код</Name><Type><v8:Type>xs:string</v8:Type></Type></Properties></Attribute>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const configPath = path.join(temp, 'Configuration.xml');
      let stamp = Date.now() + 5000;
      const writeWithTime = (file: string, content: string): void => {
        fs.writeFileSync(file, content, 'utf-8');
        const time = new Date((stamp += 1000));
        fs.utimesSync(file, time, time);
      };
      writeWithTime(configPath, configXml(['Валюты']));
      writeWithTime(path.join(temp, 'Catalogs', 'Валюты.xml'), catalogXml('Валюты'));

      const content = 'Текст = ';
      const editor = await openEditor(content);
      editor.selection = new vscode.Selection(0, content.length, 0, content.length);
      provider.create(editor, [{ rootPath: temp, kind: 'cf' as const }]);
      const panel = panels.panels[0];
      assert.deepStrictEqual(
        stateOf(panel).tables.map((table) => table.name),
        ['Справочник.Валюты']
      );

      // Объект появляется в выгрузке уже после снимка таблиц в сессии панели.
      writeWithTime(configPath, configXml(['Валюты', 'Новый']));
      writeWithTime(path.join(temp, 'Catalogs', 'Новый.xml'), catalogXml('Новый'));
      const query = parseOk('ВЫБРАТЬ 1 ИЗ Справочник.Новый КАК Н');
      panel.receive({ type: 'update', document: query });
      const preview = lastPreview(panel);
      assert.ok(
        preview.validationErrors.some((message) => message.includes('Справочник.Новый')),
        preview.validationErrors.join('\n')
      );
      panel.receive({ type: 'confirm', document: query });
      await waitFor(() => panel.isDisposed(), 'панель закрыта после проверки свежего каталога');
      assert.ok(editor.document.getText().includes('Справочник.Новый'));
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('предпросмотр и update используют снимок каталога, readTables перечитывается при confirm', async () => {
    const counting = new CountingMetadataService();
    const localProvider = new QueryBuilderViewProvider(EXTENSION_URI, counting);
    try {
      const content = 'Текст = "ВЫБРАТЬ А ИЗ Справочник.Валюты";';
      const editor = await openEditor(content);
      const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
      editor.selection = new vscode.Selection(cursor, cursor);
      localProvider.open(editor, ENTRIES);
      assert.strictEqual(counting.readTablesCalls, 1);
      const panel = panels.panels[0];

      const query = parseOk('ВЫБРАТЬ Код ИЗ Справочник.Валюты');
      panel.receive({ type: 'update', document: query });
      assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
      panel.receive({
        type: 'update',
        document: parseOk('ВЫБРАТЬ Наименование ИЗ Справочник.Валюты'),
      });
      assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
      assert.strictEqual(counting.readTablesCalls, 1);

      panel.receive({ type: 'confirm', document: query });
      await waitFor(() => panel.isDisposed(), 'панель закрыта после перечитывания каталога при confirm');
      assert.strictEqual(counting.readTablesCalls, 3);
      assert.ok(editor.document.getText().includes('Код'));
    } finally {
      localProvider.dispose();
    }
  });

  test('ready без sessionId отклоняется, а ready с sessionId восстанавливает документ', async () => {
    const content = 'Текст = "ВЫБРАТЬ Код ИЗ Справочник.Валюты";';
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = stateOf(panel);
    const updated = parseOk('ВЫБРАТЬ Наименование ИЗ Справочник.Валюты');
    panel.receive({ type: 'update', document: updated });
    const postedBeforeRaw = panel.posted.length;
    panel.receiveRaw({ type: 'ready' });
    assert.strictEqual(lastStatus(panel).kind, 'error');
    assert.ok(lastStatus(panel).message.includes('Некорректное сообщение'));
    const rawStates = panel.posted
      .slice(postedBeforeRaw)
      .filter((message) => (message as { type?: string }).type === 'queryBuilderState');
    assert.deepStrictEqual(rawStates, []);

    panel.receive({ type: 'ready' });
    const restored = panel.posted[panel.posted.length - 1] as {
      type: string;
      replaceDocument: boolean;
      state: QueryBuilderStateDto;
    };
    assert.strictEqual(restored.type, 'queryBuilderState');
    assert.strictEqual(restored.replaceDocument, true);
    assert.strictEqual(restored.state.sessionId, initial.sessionId);
    assert.deepStrictEqual(restored.state.document, updated);
  });

  test('confirm перечитывает поля табличной части и не использует устаревший снимок', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-fresh-fields-'));
    try {
      fs.mkdirSync(path.join(temp, 'Catalogs'), { recursive: true });
      const configPath = path.join(temp, 'Configuration.xml');
      const catalogPath = path.join(temp, 'Catalogs', 'Т.xml');
      let stamp = Date.now() + 5000;
      const writeWithTime = (file: string, content: string): void => {
        fs.writeFileSync(file, content, 'utf-8');
        const time = new Date((stamp += 1000));
        fs.utimesSync(file, time, time);
      };
      const configXml = `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Т</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`;
      const catalogXml = (children: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Т</Name></Properties>
    <ChildObjects>
      <TabularSection><Properties><Name>ТЧ</Name></Properties><ChildObjects>${children}</ChildObjects></TabularSection>
    </ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const queryText = 'ВЫБРАТЬ * ИЗ Справочник.Т.ТЧ ОБЪЕДИНИТЬ ВСЕ ВЫБРАТЬ 1, 2';
      writeWithTime(configPath, configXml);
      writeWithTime(catalogPath, catalogXml(''));

      const content = `Текст = "${queryText}";`;
      const editor = await openEditor(content);
      const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
      editor.selection = new vscode.Selection(cursor, cursor);
      provider.open(editor, [{ rootPath: temp, kind: 'cf' as const }]);
      const panel = panels.panels[0];
      assert.deepStrictEqual(stateOf(panel).validationErrors, []);

      // Новая колонка меняет ширину `*`: снимок сессии ещё даёт 2 колонки,
      // а подтверждение обязано перечитать поля и увидеть 3.
      writeWithTime(
        catalogPath,
        catalogXml(
          '<Attribute><Properties><Name>В</Name><Type><v8:Type>xs:string</v8:Type></Type></Properties></Attribute>'
        )
      );
      const query = parseOk(queryText);
      panel.receive({ type: 'update', document: query });
      assert.deepStrictEqual(lastPreview(panel).validationErrors, []);
      panel.receive({ type: 'confirm', document: query });
      assert.strictEqual(panel.isDisposed(), false);
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.ok(lastStatus(panel).message.includes('число колонок'), lastStatus(panel).message);
    } finally {
      await closeEditorsAndRemove(temp);
    }
  });

  test('confirm не смешивает таблицы и поля из разных версий XML', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-schema-snapshot-'));
    try {
      fs.mkdirSync(path.join(temp, 'Catalogs'), { recursive: true });
      const configPath = path.join(temp, 'Configuration.xml');
      const catalogPath = path.join(temp, 'Catalogs', 'Т.xml');
      let stamp = Date.now() + 5000;
      const writeWithTime = (file: string, content: string): void => {
        fs.writeFileSync(file, content, 'utf-8');
        const time = new Date((stamp += 1000));
        fs.utimesSync(file, time, time);
      };
      const configXml = `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses">
  <Configuration>
    <Properties><Name>Тест</Name></Properties>
    <ChildObjects><Catalog>Т</Catalog></ChildObjects>
  </Configuration>
</MetaDataObject>`;
      const catalogXml = (children: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" xmlns:v8="http://v8.1c.ru/8.1/data/core">
  <Catalog>
    <Properties><Name>Т</Name></Properties>
    <ChildObjects>${children}</ChildObjects>
  </Catalog>
</MetaDataObject>`;
      const field = (name: string): string =>
        `<Attribute><Properties><Name>${name}</Name><Type><v8:Type>xs:string</v8:Type></Type></Properties></Attribute>`;
      writeWithTime(configPath, configXml);
      writeWithTime(catalogPath, catalogXml(field('Код')));

      const metadata = new MutatingFieldsMetadataService();
      const localProvider = new QueryBuilderViewProvider(EXTENSION_URI, metadata);
      try {
        const queryText = 'ВЫБРАТЬ Код ИЗ Справочник.Т';
        const content = `Текст = "${queryText}";`;
        const editor = await openEditor(content);
        const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
        editor.selection = new vscode.Selection(cursor, cursor);
        localProvider.open(editor, [{ rootPath: temp, kind: 'cf' as const }]);
        const panel = panels.panels[0];
        assert.deepStrictEqual(stateOf(panel).validationErrors, []);

        // XML меняется между readTables и getTableFields: подтверждение
        // обязано отказаться от смешанного снимка и не применять правку.
        metadata.onGetTableFields = () => {
          writeWithTime(catalogPath, catalogXml(field('Код') + field('Новое')));
        };
        const query = parseOk(queryText);
        panel.receive({ type: 'confirm', document: query });
        assert.strictEqual(panel.isDisposed(), false);
        assert.strictEqual(lastStatus(panel).kind, 'error');
        assert.ok(lastStatus(panel).message.includes('изменились'), lastStatus(panel).message);
        assert.strictEqual(editor.document.getText(), content);
      } finally {
        localProvider.dispose();
      }
    } finally {
      await closeEditorsAndRemove(temp);
    }
  });

  test('запоздавшие сообщения старого сеанса после переоткрытия панели игнорируются', async () => {
    const content = 'Текст = "ВЫБРАТЬ А ИЗ Справочник.Валюты";';
    const editor = await openEditor(content);
    const cursor = editor.document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const firstSessionId = stateOf(panel).sessionId;

    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 1);
    const lastPosted = panel.posted[panel.posted.length - 1] as {
      type: string;
      state: QueryBuilderStateDto;
    };
    assert.strictEqual(lastPosted.type, 'queryBuilderState');
    assert.notStrictEqual(lastPosted.state.sessionId, firstSessionId);

    panel.receive({ type: 'documentPending', sessionId: firstSessionId });
    panel.receive({ type: 'expressionErrors', sessionId: firstSessionId, errors: ['Старая ошибка.'] });
    panel.receive({ type: 'cancel', sessionId: firstSessionId });
    assert.strictEqual(panel.isDisposed(), false);

    // Пересозданный webview мог взять из HTML загрузочный sessionId первого
    // сеанса: ready со старым id восстанавливает текущее состояние.
    panel.receiveRaw({ type: 'ready', sessionId: firstSessionId });
    const recovered = panel.posted[panel.posted.length - 1] as {
      type: string;
      replaceDocument: boolean;
      state: QueryBuilderStateDto;
    };
    assert.strictEqual(recovered.type, 'queryBuilderState');
    assert.strictEqual(recovered.replaceDocument, true);
    assert.strictEqual(recovered.state.sessionId, lastPosted.state.sessionId);
    assert.notStrictEqual(recovered.state.sessionId, firstSessionId);

    panel.receive({ type: 'confirm', document: parseOk('ВЫБРАТЬ Код ИЗ Справочник.Валюты') });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после подтверждения нового сеанса');
    assert.ok(editor.document.getText().includes('Справочник.Валюты'));
  });
});
