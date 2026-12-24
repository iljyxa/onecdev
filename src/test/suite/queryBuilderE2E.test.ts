import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../domain/Configuration';
import { parseQuery } from '../../domain/query/QueryParser';
import { decodeBslString, scanBslSource } from '../../infra/sdbl/BslLiterals';
import { QueryMetadataService } from '../../infra/query/QueryMetadataService';
import { QueryBuilderViewProvider, type QueryBuilderStateDto } from '../../ui/views/queryBuilder/QueryBuilderViewProvider';
import { type FakeWebviewPanelFactory, installFakeWebviewPanels, readInitialState } from './support/fakeWebviewPanel';

const ROOT = path.resolve(__dirname, '../../../');
const EXTENSION_URI = vscode.Uri.file(ROOT);
const ENTRIES: readonly ConfigEntry[] = [{ rootPath: path.resolve(ROOT, 'example/2.21/src/cf'), kind: 'cf' }];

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

function parseSavedQuery(source: string) {
  const result = parseQuery(decodeOnlyQuery(source));
  if (!result.ok) {
    assert.fail(`Сохранённый запрос не разобран: ${result.reason}`);
  }
  return result.model;
}

suite('Конструктор запросов 1С: E2E на временных файлах и example/2.21 (#256)', () => {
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
    fs.rmSync(tempDir, { recursive: true, force: true });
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
    panel.receive({
      type: 'confirm',
      model: {
        distinct: false,
        select: [
          { expression: 'Т.Наименование', alias: 'Наименование' },
          { expression: 'К.Наименование', alias: 'Контрагент' },
        ],
        from: { table: 'Справочник.Валюты', alias: 'Т' },
        joins: [
          {
            kind: 'left',
            source: { table: 'Справочник.Контрагенты', alias: 'К' },
            condition: 'Т.Ссылка = К.Ссылка',
          },
        ],
        where: 'Т.Код = &Код',
        groupBy: [],
        having: '',
        orderBy: [{ expression: 'Т.Наименование' }],
        autoOrder: false,
        trailingSemicolon: false,
      },
    });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());

    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.includes('\r\n\t|\tЛЕВОЕ СОЕДИНЕНИЕ Справочник.Контрагенты КАК К'));
    assert.ok(saved.includes('\r\n\t|ГДЕ\r\n\t|\tТ.Код = &Код'));
    assert.ok(saved.includes('\tЗапрос.Текст = "ВЫБРАТЬ'));
    const parsed = parseSavedQuery(saved);
    assert.strictEqual(parsed.joins[0].kind, 'left');
    assert.strictEqual(parsed.joins[0].source.table, 'Справочник.Контрагенты');
    assert.strictEqual(parsed.where, 'Т.Код = &Код');
    assert.strictEqual(parsed.select[0].alias, 'Наименование');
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
      model: { ...initial.model, where: 'А = &А' },
    });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());
    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.startsWith('Текст = "ВЫБРАТЬ\n|\tА\n|ИЗ\n|\tТ\n|ГДЕ\n|\tА = &А";\n'));
    assert.ok(!saved.includes('\r\n'));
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
    assert.deepStrictEqual(initial.model.groupBy, ['Т.Вид']);
    assert.strictEqual(initial.model.select[1].aggregate, 'КОЛИЧЕСТВО');
    assert.ok(initial.fields['Справочник.Валюты'].some((field) => field.name === 'Наименование'));

    const nextModel = {
      ...initial.model,
      select: [
        { expression: 'Т.Вид', alias: 'ВидВалюты' },
        { expression: '*', alias: 'Количество', aggregate: 'КОЛИЧЕСТВО' as const },
      ],
      where: 'Т.Вид = &Вид',
      trailingSemicolon: true,
    };
    panel.receive({ type: 'update', model: nextModel });
    panel.receive({ type: 'confirm', model: nextModel });
    await waitFor(() => panel.isDisposed(), 'панель закрыта');
    assert.ok(await document.save());

    const saved = fs.readFileSync(file, 'utf-8');
    assert.ok(saved.startsWith('Процедура Тест()\r\n\tЗапрос = Новый Запрос;\r\n\tЗапрос.Текст = "ВЫБРАТЬ\r\n\t|\tТ.Вид КАК ВидВалюты,'));
    assert.ok(saved.includes('\r\n\t|ГДЕ\r\n\t|\tТ.Вид = &Вид'));
    assert.ok(saved.endsWith('\r\n\t|СГРУППИРОВАТЬ ПО\r\n\t|\tТ.Вид;";\r\nКонецПроцедуры\r\n'));
    const parsed = parseSavedQuery(saved);
    assert.strictEqual(parsed.trailingSemicolon, true);
    assert.deepStrictEqual(parsed.groupBy, ['Т.Вид']);
    assert.strictEqual(parsed.where, 'Т.Вид = &Вид');
    assert.strictEqual(parsed.select[0].alias, 'ВидВалюты');
    assert.strictEqual(parsed.select[1].aggregate, 'КОЛИЧЕСТВО');
    assert.strictEqual(parsed.from?.table, 'Справочник.Валюты');

    const reopenCursor = document.positionAt(editor.document.getText().indexOf('Т.Вид'));
    editor.selection = new vscode.Selection(reopenCursor, reopenCursor);
    provider.open(editor, ENTRIES);
    const reopened = panels.panels[1];
    const reopenedState = readInitialState(reopened.htmlHistory[0]) as QueryBuilderStateDto;
    assert.strictEqual(reopenedState.model.select[0].alias, 'ВидВалюты');
    assert.deepStrictEqual(reopenedState.model.groupBy, ['Т.Вид']);
    assert.strictEqual(reopenedState.model.where, 'Т.Вид = &Вид');
    assert.strictEqual(reopenedState.model.trailingSemicolon, true);
  });
});
