import * as assert from 'assert';
import { createServer } from 'http';
import * as vscode from 'vscode';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { prepareHotkeysImport } from '../../infra/bslTemplates/HotkeysImport';
import { JiraIssueService } from '../../infra/bslTemplates/JiraIssueService';
import { runBslTemplate, snapshotEditor } from '../../ui/commands/snippets/BslTemplateSession';

suite('Шаблон BSL из Hotkeys с Jira в редакторе', () => {
  test('отмена сохраняет исходник, подтверждение оборачивает код и отменяется одним Undo', async () => {
    const server = createServer((_request, response) => {
      response.end(JSON.stringify({ total: 1, issues: [{
        key: 'TEST-1', fields: { summary: 'Раз два три четыре пять шесть' },
      }] }));
    });
    const abort = new AbortController();
    const jira = new JiraIssueService(() => Promise.resolve('test-token'));
    let editor: vscode.TextEditor | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const report = prepareHotkeysImport({
        comments: JSON.stringify([{ name: 'Код изменён', source: 'Работа',
          template: '{@line_limit max=24 mode=wrap suffix="// "}// [{issue_key}] {issue_summary}{@end}\n{text|prefix="// "}\n{text}\n// - Конец правки' }]),
        jiraSources: JSON.stringify([{ name: 'Работа', url: `http://127.0.0.1:${String(address.port)}/issues?jql=project%20%3D%20TEST` }]),
      });
      assert.deepStrictEqual(report.skipped, []);
      jira.setSources(report.sources);
      const entry = report.templates[0];
      const compiled = compileTemplate(entry);
      assert.ok(compiled.ok);
      const doc = await vscode.workspace.openTextDocument({ language: 'bsl', content: [
        'Если Истина Тогда',
        '    Если Истина Тогда',
        '        Сообщить("Тест");',
        '    КонецЕсли;',
        'КонецЕсли;'
      ].join('\n') });
      editor = await vscode.window.showTextDocument(doc);
      editor.options = { tabSize: 4, insertSpaces: true };
      editor.selection = new vscode.Selection(2, 0, 4, 0);
      const original = doc.getText();
      const request = { template: { id: entry.id, source: 'personal' as const, revision: '1', compiled: compiled.value },
        target: snapshotEditor(editor) };
      const hooks = { isCurrent: () => true, showPreview: () => Promise.resolve(doc.uri) };
      await runBslTemplate(request, { ...hooks, resolveIssue: () => Promise.resolve(undefined) });
      assert.strictEqual(doc.getText(), original);
      assert.ok(editor.selection.isEqual(request.target.selection));
      await runBslTemplate(request, { ...hooks, resolveIssue: async alias => {
        assert.strictEqual(alias, 'Работа');
        const result = await jira.list(report.sources[0].id, { force: false, signal: abort.signal });
        return result.issues[0];
      } });
      assert.strictEqual(doc.getText(), [
        'Если Истина Тогда',
        '    Если Истина Тогда',
        '    // [TEST-1] Раз два три',
        '    // четыре пять шесть',
        '    //     Сообщить("Тест");',
        '    // КонецЕсли;',
        '        Сообщить("Тест");',
        '    КонецЕсли;',
        '    // - Конец правки',
        'КонецЕсли;'
      ].join('\n'));
      await vscode.commands.executeCommand('undo');
      assert.strictEqual(doc.getText(), original);
    } finally {
      abort.abort();
      jira.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (editor) {
        await vscode.window.showTextDocument(editor.document);
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
    }
  });
});
