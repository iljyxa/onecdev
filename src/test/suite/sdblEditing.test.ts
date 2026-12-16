import { registerSdblCommands } from '../../ui/commands/CommandRegistry';
import { buildBslAnalyzerDocumentOptions } from '../../lsp/LspManager';
import * as assert from 'assert';
import * as vscode from 'vscode';
import { formatQuery, continuation, parameters } from '../../lsp/SdblEditing';

suite('Редактирование SDBL (#258)', () => {
  test('секции, вложенные запятые, кавычки, комментарии и CRLF', () => {
    const source = '\tЗ.Текст = "ВЫБРАТЬ Ф(1, 2), ""ИЗ, "" КАК А ИЗ Т ЛЕВОЕ СОЕДИНЕНИЕ Б ПО Т.А = Б.А ГДЕ А = &А // ИЗ\r\n\t|СГРУППИРОВАТЬ ПО А"; // конец';
    const result = formatQuery(source, source.indexOf('Ф'), '\t');
    assert.strictEqual(result?.text, ['ВЫБРАТЬ','\tФ(1, 2),','\t""ИЗ, "" КАК А','ИЗ','\tТ','\tЛЕВОЕ СОЕДИНЕНИЕ Б','\t\tПО Т.А = Б.А','ГДЕ','\tА = &А // ИЗ','СГРУППИРОВАТЬ ПО','\tА'].join('\r\n\t|'));
    assert.ok(result);
    const after = source.slice(0, result.start) + result.text + source.slice(result.end);
    assert.deepStrictEqual(formatQuery(after, result.start, '\t')?.text, result.text);
  });

  test('вне запроса, конкатенация и неполный текст безопасны', () => {
    for (const s of ['// "ВЫБРАТЬ А"', '"текст"', '"ВЫБРАТЬ А" + хвост', 'х + "ВЫБРАТЬ А"', '"ВЫБРАТЬ (А"', '"ВЫБРАТЬ А)"', '"ВЫБРАТЬ А', '"ВЫБРАТЬ А\nБ"', '"ВЫБРАТЬ А ИЗ"', '"ВЫБРАТЬ А, "', '"ВЫБРАТЬ ""А"', '"ВЫБРАТЬ А /* Б */"']) {
      assert.strictEqual(formatQuery(s, s.indexOf('А'), '  '), undefined, s);
    }
    assert.strictEqual(formatQuery('"ВЫБРАТЬ А";', 0, '  '), undefined);
  });

  test('продолжение с первой строки, запятые без пробела и конкатенация через комментарий', () => {
    const source = '"\n|ВЫБРАТЬ А,Б"';
    assert.strictEqual(formatQuery(source, 5, '  ')?.text, '\n|ВЫБРАТЬ\n|  А,\n|  Б');
    assert.strictEqual(formatQuery(source + ' // часть\n + хвост', 5, '  '), undefined);
  });

  test('различает URL в строке, оператор и длинный комментарий после запроса', () => {
    const query = '"ВЫБРАТЬ А, Б ИЗ Т"';
    for (const prefix of ['Текст = "https://пример/" + ', 'Часть + // текст\n  ']) {
      assert.strictEqual(formatQuery(prefix + query, prefix.length + 2, '  '), undefined);
    }
    const source = 'Адрес = "https://пример/"; З = ' + query + ' //' + '/ '.repeat(10000) + '+\nСледующая();';
    assert.strictEqual(formatQuery(source, source.indexOf('Б ИЗ'), '  ')?.text, 'ВЫБРАТЬ\n|  А,\n|  Б\n|ИЗ\n|  Т');
  });

  test('Enter и параметры ограничены текущим литералом', () => {
    assert.strictEqual(continuation('  З = "ВЫБРАТЬ\n', '  '), '  |  ');
    assert.strictEqual(continuation('З = "ВЫБРАТЬ\n  |    А,\n', '  '), '  |    ');
    assert.strictEqual(continuation('З = "текст\n', '  '), undefined);
    assert.strictEqual(continuation('З = "ВЫБРАТЬ А";\n', '  '), undefined);
    assert.deepStrictEqual(parameters('З = "ВЫБРАТЬ &Имя, &имя, ""&Чужой"" // &Нет\n|ГДЕ А = &И";', 0), []);
  });

  test('параметры, комментарии и дубли', () => {
    const source = 'З = "ВЫБРАТЬ &Имя, &имя, ""&Чужой"" // &Нет\n|ГДЕ А = &И';
    assert.deepStrictEqual(parameters(source, source.length), ['Имя']);
    for (const tail of [' ', ' // &Нет', ' ""&Нет']) {
      const prefix = source + tail;
      assert.deepStrictEqual(parameters(prefix, prefix.length), []);
    }
  });

  test('middleware обрабатывает только Enter в запросе', async () => {
    const handle = buildBslAnalyzerDocumentOptions().middleware?.provideOnTypeFormattingEdits;
    assert.ok(handle);
    const doc = await vscode.workspace.openTextDocument({language:'bsl', content:'З = "ВЫБРАТЬ\n  А";\n'});
    const cancel = new vscode.CancellationTokenSource();
    try {
      for (const [line, ch, insertSpaces, expected] of [
        [1,'\n',true,'|  '], [1,'\n',false,'|\t'], [2,'\n',true,undefined],
        [0,'\n',false,undefined], [1,';',true,undefined],
      ] as const) {
        const edits = await handle(doc, new vscode.Position(line, 0), ch, {insertSpaces, tabSize:2}, cancel.token, () => []);
        assert.strictEqual(edits?.[0]?.newText, expected);
      }
    } finally {
      cancel.dispose();
    }
  });

  test('команда в редакторе меняет только запрос', async () => {
    const id = 'test.formatQuery';
    const registration = registerSdblCommands(id);
    try {
      for (const language of ['bsl','plaintext']) {
        const content = 'А = "строка";\nЗ = "ВЫБРАТЬ &Имя, Б ИЗ Т ГДЕ Б = &И";';
        const doc = await vscode.workspace.openTextDocument({language, content});
        const editor = await vscode.window.showTextDocument(doc);
        try {
          editor.options = {insertSpaces:true, tabSize:2};
          editor.selection = new vscode.Selection(0, 6, 0, 6);
          await vscode.commands.executeCommand(id);
          assert.strictEqual(doc.getText(), content);
          editor.selection = new vscode.Selection(1, 7, 1, 7);
          await vscode.commands.executeCommand(id);
          if (language === 'plaintext') {
            assert.strictEqual(doc.getText(), content);
            continue;
          }
          assert.strictEqual(doc.getText(), 'А = "строка";\nЗ = "ВЫБРАТЬ\n|  &Имя,\n|  Б\n|ИЗ\n|  Т\n|ГДЕ\n|  Б = &И";');
          await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 3));
          const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider',
            doc.uri, doc.positionAt(doc.getText().lastIndexOf('"')));
          assert.ok(list.items.some(item => item.label === 'Имя'));
          editor.options = {insertSpaces:false};
          await vscode.commands.executeCommand(id);
          assert.ok(doc.getText().includes('|\t&Имя'));
        } finally {
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
      }
    } finally {
      registration.dispose();
    }
  });
});
