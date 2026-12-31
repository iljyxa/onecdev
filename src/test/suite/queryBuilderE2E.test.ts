import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import type { QueryDocument, QuerySelectStatement, QuerySource } from '../../domain/query/QueryModel';
import { parseQueryDocument } from '../../domain/query/QueryParser';
import { decodeBslString, encodeBslStringLiteral, scanBslSource } from '../../infra/sdbl/BslLiterals';
import { QueryMetadataService } from '../../infra/query/QueryMetadataService';
import { QueryBuilderViewProvider, type QueryBuilderStateDto } from '../../ui/views/queryBuilder/QueryBuilderViewProvider';
import { type FakeWebviewPanelFactory, installFakeWebviewPanels, readInitialState } from './support/fakeWebviewPanel';

const ROOT = path.resolve(__dirname, '../../../');
const EXTENSION_URI = vscode.Uri.file(ROOT);
const ENTRIES: readonly ConfigEntry[] = [{ rootPath: path.resolve(ROOT, 'example/2.20/src/cf'), kind: 'cf' }];

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Не дождались: ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function decodeOnlyQuery(source: string): string {
  const scan = scanBslSource(source);
  assert.strictEqual(scan.literals.length, 1);
  return decodeBslString(scan.literals[0].inner);
}

function parseOk(source: string): QueryDocument {
  const result = parseQueryDocument(source);
  if (!result.ok) {
    assert.fail(`Запрос не разобран: ${result.reason}`);
  }
  return result.document;
}

function parseSavedQuery(source: string): QueryDocument {
  return parseOk(decodeOnlyQuery(source));
}

function selectAt(document: QueryDocument, index = 0): QuerySelectStatement {
  const statement = document.statements[index];
  if (statement.kind !== 'select') {
    assert.fail('ожидалась инструкция ВЫБРАТЬ');
  }
  return statement;
}

function sourceTableName(source: QuerySource | null | undefined): string {
  return source?.kind === 'table' ? source.table : '';
}

suite('Конструктор запросов 1С: E2E на временных файлах и example/2.20 (#256, #328)', () => {
  let panels: FakeWebviewPanelFactory;
  let provider: QueryBuilderViewProvider;
  let tempDir: string;

  setup(() => {
    panels = installFakeWebviewPanels();
    provider = new QueryBuilderViewProvider(EXTENSION_URI, new QueryMetadataService());
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-query-e2e-'));
  });

  teardown(async () => {
    provider.dispose();
    panels.restore();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    // На Windows VS Code освобождает watcher-ы и дескрипторы открытых файлов
    // асинхронно. Синхронный rmSync без повторов падает EPERM, а блокируя event
    // loop, не даёт хосту обработать закрытие документов; асинхронные повторы
    // ждут освобождения ресурсов.
    await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  test('создание запроса с соединением сохраняется во временном BSL-файле', async () => {
    const file = path.join(tempDir, 'МодульСоздание.bsl');
    const content = 'Процедура Тест()\r\n\tЗапрос = Новый Запрос;\r\n\tЗапрос.Текст = \r\nКонецПроцедуры\r\n';
    fs.writeFileSync(file, content, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const offset = content.indexOf('Запрос.Текст = ') + 'Запрос.Текст = '.length;
    const cursor = document.positionAt(offset);
    editor.selection = new vscode.Selection(cursor, cursor);

    provider.create(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
    assert.ok(initial.tables.some((table) => table.name === 'Справочник.Валюты'));
    panel.receive({ type: 'requestTableFields', table: 'Справочник.Валюты' });
    const query = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Наименование КАК Наименование,',
      '\tК.Наименование КАК Контрагент',
      'ИЗ',
      '\tСправочник.Валюты КАК Т',
      '\tЛЕВОЕ СОЕДИНЕНИЕ Справочник.Контрагенты КАК К',
      '\t\tПО Т.Ссылка = К.Ссылка',
      'ГДЕ',
      '\tТ.Код = &Код',
      'УПОРЯДОЧИТЬ ПО',
      '\tТ.Наименование',
    ].join('\n'));
    panel.receive({ type: 'confirm', document: query });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());

    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.includes('\r\n\t|\tЛЕВОЕ СОЕДИНЕНИЕ Справочник.Контрагенты КАК К'));
    assert.ok(saved.includes('\r\n\t|ГДЕ\r\n\t|\tТ.Код = &Код'));
    assert.ok(saved.includes('\tЗапрос.Текст = "ВЫБРАТЬ'));
    const parsed = parseSavedQuery(saved);
    const head = selectAt(parsed).query.head;
    assert.strictEqual(head.from?.joins[0].kind, 'left');
    assert.strictEqual(sourceTableName(head.from.joins[0].source), 'Справочник.Контрагенты');
    assert.strictEqual(head.where?.kind, 'binary');
    assert.strictEqual(head.select[0].alias, 'Наименование');
  });

  test('LF-файл сохраняет LF при замене запроса', async () => {
    const file = path.join(tempDir, 'МодульLF.bsl');
    const content = 'Текст = "ВЫБРАТЬ А ИЗ Т";\n';
    fs.writeFileSync(file, content, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const cursor = document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
    panel.receive({
      type: 'confirm',
      document: parseOk('ВЫБРАТЬ А ИЗ Справочник.Валюты ГДЕ А = &А'),
    });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());
    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.startsWith('Текст = "ВЫБРАТЬ\n|\tА\n|ИЗ\n|\tСправочник.Валюты\n|ГДЕ\n|\tА = &А";\n'), saved);
    assert.ok(!saved.includes('\r\n'));
    assert.strictEqual(selectAt(initial.document).query.head.select.length, 1);
  });

  test('повторное открытие существующего запроса с группировкой и сохранение изменений', async () => {
    const file = path.join(tempDir, 'МодульГруппировка.bsl');
    const queryLines = [
      'ВЫБРАТЬ',
      '\tТ.Вид КАК Вид,',
      '\tКОЛИЧЕСТВО(*) КАК Количество',
      'ИЗ',
      '\tСправочник.Валюты КАК Т',
      'СГРУППИРОВАТЬ ПО',
      '\tТ.Вид',
    ];
    const literal = `"${queryLines.map((line, index) => (index === 0 ? line : `\r\n\t|${line}`)).join('')}"`;
    const content = `Процедура Тест()\r\n\tЗапрос = Новый Запрос;\r\n\tЗапрос.Текст = ${literal};\r\nКонецПроцедуры\r\n`;
    fs.writeFileSync(file, content, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const cursor = document.positionAt(content.indexOf('Т.Вид'));
    editor.selection = new vscode.Selection(cursor, cursor);

    provider.open(editor, ENTRIES);
    assert.strictEqual(panels.panels.length, 1);
    const panel = panels.panels[0];
    const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
    assert.strictEqual(initial.mode, 'edit');
    const initialHead = selectAt(initial.document).query.head;
    assert.strictEqual(initialHead.groupBy.length, 1);
    assert.strictEqual(initialHead.groupBy[0].kind, 'name');
    const initialCount = initialHead.select[1].expression;
    if (initialCount.kind !== 'call') {
      assert.fail('ожидался КОЛИЧЕСТВО(*)');
    }
    assert.strictEqual(initialCount.name, 'КОЛИЧЕСТВО');
    assert.strictEqual(initialCount.star, true);
    assert.ok(initial.fields['Справочник.Валюты'].some((field) => field.name === 'Наименование'));

    const nextDocument = parseOk([
      'ВЫБРАТЬ',
      '\tТ.Вид КАК ВидВалюты,',
      '\tКОЛИЧЕСТВО(*) КАК Количество',
      'ИЗ',
      '\tСправочник.Валюты КАК Т',
      'ГДЕ',
      '\tТ.Вид = &Вид',
      'СГРУППИРОВАТЬ ПО',
      '\tТ.Вид;',
    ].join('\n'));
    panel.receive({ type: 'update', document: nextDocument });
    panel.receive({ type: 'confirm', document: nextDocument });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());

    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.startsWith('Процедура Тест()\r\n\tЗапрос = Новый Запрос;\r\n\tЗапрос.Текст = "ВЫБРАТЬ\r\n\t|\tТ.Вид КАК ВидВалюты,'));
    assert.ok(saved.includes('\r\n\t|ГДЕ\r\n\t|\tТ.Вид = &Вид'));
    assert.ok(saved.endsWith('\r\n\t|СГРУППИРОВАТЬ ПО\r\n\t|\tТ.Вид;";\r\nКонецПроцедуры\r\n'));
    const parsed = parseSavedQuery(saved);
    const parsedStatement = selectAt(parsed);
    assert.strictEqual(parsedStatement.terminated, true);
    const parsedHead = parsedStatement.query.head;
    assert.strictEqual(parsedHead.groupBy.length, 1);
    assert.strictEqual(parsedHead.where?.kind, 'binary');
    assert.strictEqual(parsedHead.select[0].alias, 'ВидВалюты');
    const parsedCount = parsedHead.select[1].expression;
    if (parsedCount.kind !== 'call') {
      assert.fail('ожидался КОЛИЧЕСТВО(*)');
    }
    assert.strictEqual(parsedCount.name, 'КОЛИЧЕСТВО');
    assert.strictEqual(parsedHead.from?.source.kind === 'table' ? parsedHead.from.source.table : '', 'Справочник.Валюты');

    const reopenCursor = document.positionAt(editor.document.getText().indexOf('Т.Вид'));
    editor.selection = new vscode.Selection(reopenCursor, reopenCursor);
    provider.open(editor, ENTRIES);
    const reopened = panels.panels[1];
    const reopenedState = readInitialState(reopened.htmlHistory[0]) as QueryBuilderStateDto;
    const reopenedHead = selectAt(reopenedState.document).query.head;
    assert.strictEqual(reopenedHead.select[0].alias, 'ВидВалюты');
    assert.strictEqual(reopenedHead.groupBy.length, 1);
    assert.strictEqual(reopenedHead.where?.kind, 'binary');
    assert.strictEqual(selectAt(reopenedState.document).terminated, true);
  });

  test('BOM и CRLF исходного файла сохраняются при замене литерала пакета', async () => {
    const file = path.join(tempDir, 'МодульBOM.bsl');
    const content = 'Текст = "ВЫБРАТЬ А ИЗ Т";\r\n';
    fs.writeFileSync(file, `\uFEFF${content}`, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const cursor = document.positionAt(document.getText().indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);
    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const packet = parseOk([
      '// комментарий пакета',
      'ВЫБРАТЬ А ПОМЕСТИТЬ Вт ИЗ Справочник.Валюты КАК В2;',
      'ВЫБРАТЬ * ИЗ Вт;',
      'УНИЧТОЖИТЬ Вт;',
    ].join('\n'));
    panel.receive({ type: 'confirm', document: packet });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());

    const bytes = fs.readFileSync(file);
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const saved = bytes.toString('utf-8').replace(/^\uFEFF/u, '');
    assert.ok(saved.startsWith('Текст = "// комментарий пакета\r\n|ВЫБРАТЬ'), saved);
    assert.ok(saved.includes('\r\n|ПОМЕСТИТЬ Вт\r\n'), saved);
    assert.ok(saved.includes('\r\n|УНИЧТОЖИТЬ Вт;"'), saved);
    assert.ok(!saved.replace(/\r\n/g, '').includes('\n'), saved);
    const parsed = parseSavedQuery(saved);
    assert.strictEqual(parsed.statements.length, 3);
    assert.ok(parsed.statements[0].comments?.some((comment) => comment.raw === '// комментарий пакета'));
  });

  test('сложный пакет: ВТ, виртуальная таблица, объединение, итоги, ПЕРВЫЕ, подзапрос, комментарии, правка и roundtrip', async () => {
    const query = [
      '// ведущий комментарий пакета',
      'ВЫБРАТЬ РАЗЛИЧНЫЕ ПЕРВЫЕ 10',
      '\tО.Товар КАК Товар,',
      '\t// поле списка',
      '\tО.Товар КАК Повтор',
      'ПОМЕСТИТЬ Вт',
      'ИЗ',
      '\tРегистрНакопления.ТоварыНаСкладах.Остатки(&Дата) КАК О',
      'ГДЕ',
      '\tО.Товар <> &Товар // условие отбора',
      'СГРУППИРОВАТЬ ПО',
      '\tО.Товар;',
      'SELECT',
      '\tВт.Товар AS Товар,',
      '\tП.Наименование AS Контрагент',
      'FROM',
      '\tВт AS Вт',
      '\tLEFT JOIN',
      '\t\t(ВЫБРАТЬ К.Наименование КАК Наименование ИЗ Справочник.Контрагенты КАК К) КАК П',
      '\t\tON Вт.Товар = П.Наименование',
      'UNION ALL',
      'SELECT',
      '\tВ2.Наименование AS Товар,',
      '\tВ2.Наименование AS Контрагент',
      'FROM',
      '\tСправочник.Валюты AS В2',
      'ORDER BY',
      '\tТовар ASC',
      'TOTALS',
      '\tSUM(Товар)',
      'BY',
      '\tOVERALL;',
      'УНИЧТОЖИТЬ Вт;',
      '// хвост пакета',
    ].join('\n');
    const literal = encodeBslStringLiteral(query, '\t', '\r\n');
    const content = `Процедура Тест()\r\n\tЗапрос = Новый Запрос;\r\n\tЗапрос.Текст = ${literal};\r\nКонецПроцедуры\r\n`;
    const file = path.join(tempDir, 'МодульПакет.bsl');
    fs.writeFileSync(file, `\uFEFF${content}`, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const cursor = document.positionAt(document.getText().indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);

    provider.open(editor, ENTRIES);
    const panel = panels.panels[0];
    const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
    assert.strictEqual(initial.mode, 'edit');
    assert.strictEqual(initial.document.statements.length, 3);
    assert.deepStrictEqual(initial.validationErrors, []);
    assert.ok(initial.fields['РегистрНакопления.ТоварыНаСкладах.Остатки'].length > 0);
    assert.ok(initial.fields['Справочник.Контрагенты'].length > 0);
    assert.ok(initial.fields['Справочник.Валюты'].length > 0);
    assert.strictEqual(initial.fields['Вт'], undefined);
    assert.ok(initial.previewQuery.startsWith('// ведущий комментарий пакета\nВЫБРАТЬ'));
    assert.ok(initial.previewQuery.includes('ОБЪЕДИНИТЬ ВСЕ'));
    assert.ok(initial.previewQuery.includes('ИТОГИ'));
    assert.ok(initial.previewQuery.includes('УНИЧТОЖИТЬ Вт;'));
    assert.ok(initial.previewQuery.includes('// хвост пакета'));
    assert.ok(!initial.previewQuery.includes('UNION ALL'));

    const firstStatement = initial.document.statements[0];
    if (firstStatement.kind !== 'select' || firstStatement.query.head.top === undefined) {
      assert.fail('ожидалась инструкция ВЫБРАТЬ с ПЕРВЫЕ');
    }
    const edited: QueryDocument = {
      ...initial.document,
      statements: [
        {
          ...firstStatement,
          query: {
            ...firstStatement.query,
            head: {
              ...firstStatement.query.head,
              top: { ...firstStatement.query.head.top, count: '5' },
            },
          },
        },
        ...initial.document.statements.slice(1),
      ],
    };
    panel.receive({ type: 'update', document: edited });
    const previewMessage = panel.posted[panel.posted.length - 1] as {
      type: string;
      previewQuery: string;
      validationErrors: readonly string[];
    };
    assert.strictEqual(previewMessage.type, 'queryBuilderPreview');
    assert.ok(previewMessage.previewQuery.includes('ПЕРВЫЕ 5'));
    assert.deepStrictEqual(previewMessage.validationErrors, []);
    panel.receive({ type: 'confirm', document: edited });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после сложного пакета');
    assert.ok(await document.save());

    const bytes = fs.readFileSync(file);
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const saved = bytes.toString('utf-8').replace(/^\uFEFF/u, '');
    assert.ok(!saved.replace(/\r\n/g, '').includes('\n'), saved);
    const commentRaws = [
      '// ведущий комментарий пакета',
      '// поле списка',
      '// условие отбора',
      '// хвост пакета',
    ];
    let previousComment = -1;
    for (const raw of commentRaws) {
      const position = saved.indexOf(raw);
      assert.ok(position > previousComment, `${raw}\n${saved}`);
      previousComment = position;
    }
    const orderMarkers = ['ПОМЕСТИТЬ Вт', 'ОБЪЕДИНИТЬ ВСЕ', 'ИТОГИ', 'УНИЧТОЖИТЬ Вт;', '// хвост пакета'];
    let previousMarker = -1;
    for (const marker of orderMarkers) {
      const position = saved.indexOf(marker);
      assert.ok(position > previousMarker, `${marker}\n${saved}`);
      previousMarker = position;
    }

    const parsed = parseSavedQuery(saved);
    assert.deepStrictEqual(parsed, edited);
    assert.strictEqual(parsed.statements.length, 3);
    assert.ok(parsed.statements.every((statement) => statement.terminated));

    const reopenCursor = document.positionAt(editor.document.getText().indexOf('ПОМЕСТИТЬ'));
    editor.selection = new vscode.Selection(reopenCursor, reopenCursor);
    provider.open(editor, ENTRIES);
    const reopenedPanel = panels.panels[1];
    const reopenedState = readInitialState(reopenedPanel.htmlHistory[0]) as QueryBuilderStateDto;
    assert.deepStrictEqual(reopenedState.document, edited);
    reopenedPanel.receive({ type: 'cancel' });
  });

  test('E2E с метаданными расширения EVOLC: таблица расширения доступна и сохраняется', async () => {
    const cfeEntries: readonly ConfigEntry[] = [
      { rootPath: path.resolve(ROOT, 'example/2.20/src/cfe/EVOLC'), kind: 'cfe' },
    ];
    const query = [
      '// запрос к расширению',
      'ВЫБРАТЬ',
      '\tТ.Ссылка КАК Ссылка',
      'ИЗ',
      '\tСправочник.ев_РабочийПроцесс КАК Т',
    ].join('\n');
    const content = `Текст = ${encodeBslStringLiteral(query, '', '\n')};\n`;
    const file = path.join(tempDir, 'МодульРасширение.bsl');
    fs.writeFileSync(file, content, 'utf-8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const cursor = document.positionAt(content.indexOf('ВЫБРАТЬ'));
    editor.selection = new vscode.Selection(cursor, cursor);

    provider.open(editor, cfeEntries);
    const panel = panels.panels[0];
    const initial = readInitialState(panel.htmlHistory[0]) as QueryBuilderStateDto;
    assert.ok(initial.tables.some((table) => table.name === 'Справочник.ев_РабочийПроцесс'));
    assert.ok(initial.fields['Справочник.ев_РабочийПроцесс'].length > 0);
    assert.deepStrictEqual(initial.validationErrors, []);
    assert.ok(initial.previewQuery.startsWith('// запрос к расширению'));
    panel.receive({ type: 'confirm', document: initial.document });
    await waitFor(() => panel.isDisposed(), 'панель закрыта после запроса к расширению');
    assert.ok(await document.save());
    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.startsWith('Текст = "// запрос к расширению\n|ВЫБРАТЬ'), saved);
    assert.ok(saved.includes('Справочник.ев_РабочийПроцесс'));
    const parsed = parseSavedQuery(saved);
    assert.strictEqual(parsed.statements.length, 1);
  });

  test('отказ литерала и изменение документа не меняют BSL-файл', async () => {
    const cases: readonly { readonly content: string; readonly from: string; readonly to: string }[] = [
      {
        content: 'Текст = "ВЫБРАТЬ А ИЗ Т" + Хвост;\r\n',
        from: 'ВЫБРАТЬ',
        to: 'ВЫБРАТЬ',
      },
      {
        content: 'Текст = СтрШаблон("ВЫБРАТЬ %1 ИЗ Т", Поле);\r\n',
        from: 'ВЫБРАТЬ',
        to: 'ВЫБРАТЬ',
      },
      {
        content: 'Текст = "ВЫБРАТЬ %1 ИЗ Т";\r\n',
        from: 'ВЫБРАТЬ',
        to: 'ВЫБРАТЬ',
      },
      {
        content: 'Текст = "ВЫБРАТЬ А ИЗ Т" И "ВЫБРАТЬ Б ИЗ У";\r\n',
        from: 'Текст',
        to: ';',
      },
    ];
    for (const [index, item] of cases.entries()) {
      const file = path.join(tempDir, `МодульОтказ${String(index)}.bsl`);
      fs.writeFileSync(file, item.content, 'utf-8');
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(document);
      const fromOffset = item.content.indexOf(item.from);
      const toOffset = item.content.indexOf(item.to, fromOffset) + item.to.length;
      editor.selection = new vscode.Selection(
        document.positionAt(fromOffset),
        document.positionAt(toOffset)
      );
      provider.open(editor, ENTRIES);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), item.content, item.content);
      assert.strictEqual(panels.panels.length, 0, item.content);
    }

    const staleContent = 'Текст = "ВЫБРАТЬ А ИЗ Т";\r\n';
    const staleFile = path.join(tempDir, 'МодульУстаревший.bsl');
    fs.writeFileSync(staleFile, staleContent, 'utf-8');
    const staleDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(staleFile));
    const staleEditor = await vscode.window.showTextDocument(staleDocument);
    const staleCursor = staleDocument.positionAt(staleContent.indexOf('ВЫБРАТЬ'));
    staleEditor.selection = new vscode.Selection(staleCursor, staleCursor);
    provider.open(staleEditor, ENTRIES);
    const panel = panels.panels[0];
    const edit = new vscode.WorkspaceEdit();
    edit.insert(staleDocument.uri, new vscode.Position(0, 0), '// правка\r\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const modifiedText = staleDocument.getText();
    panel.receive({ type: 'confirm', document: parseOk('ВЫБРАТЬ А ИЗ Справочник.Валюты') });
    await waitFor(
      () => panel.posted.some((message) => (message as { type?: string }).type === 'queryBuilderStatus'),
      'сообщение о конфликте документа'
    );
    const status = panel.posted[panel.posted.length - 1] as { type: string; kind: string; message: string };
    assert.strictEqual(status.type, 'queryBuilderStatus');
    assert.strictEqual(status.kind, 'error');
    assert.ok(status.message.includes('изменён'), status.message);
    assert.strictEqual(staleDocument.getText(), modifiedText);
    assert.strictEqual(fs.readFileSync(staleFile, 'utf-8'), staleContent);
    assert.strictEqual(panel.isDisposed(), false);
    panel.receive({ type: 'cancel' });
  });
});
