import * as assert from 'assert';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { renderTemplate } from '../../domain/bslTemplates/TemplateRenderer';
import { prepareHotkeysImport } from '../../infra/bslTemplates/HotkeysImport';

suite('Импорт 1C Comment Hotkeys', () => {
  test('сохраняет порядок, хоткей, литералы и связь с Jira после пропуска LLM', () => {
    const input = {
      comments: JSON.stringify([
        { name: 'Номер задачи', template: '{issue_key}', source: 'Работа', hidden: true, hotkey: 'ctrl+1' },
        { name: 'Документация', template: '{@llm}{text}{@end}' },
        { name: 'Путь', template: 'C:\\bsl\\$1' },
        { name: 'Код изменен', template: '{@line_limit max=120 mode=wrap suffix="// "}// {issue_summary}{@end}\n{text|prefix="//"}\n{text}' },
      ]),
      jiraSources: JSON.stringify([{
        name: 'Работа', url: 'https://jira.example.com/office/issues/?jql=project%20%3D%20WORK',
        token: 'legacy-secret', ttl_minutes: -1, auto_refresh: true,
      }]),
    };
    const loaded = prepareHotkeysImport(input);
    assert.deepStrictEqual(loaded, prepareHotkeysImport(input));
    assert.deepStrictEqual(loaded.templates.map(entry => entry.name), ['Номер задачи', 'Путь', 'Код изменен']);
    assert.ok(loaded.skipped[0].includes('Документация'));
    assert.strictEqual(loaded.shortcuts[0].args.id, loaded.templates[0].id);
    assert.strictEqual(loaded.sources[0].baseUrl, 'https://jira.example.com/office');
    assert.strictEqual(loaded.sources[0].jql, 'project = WORK');
    assert.ok(!JSON.stringify(loaded).includes('legacy-secret'));
    const [issue, literal] = loaded.templates;
    assert.strictEqual(issue.showInPicker, false);
    assert.strictEqual(issue.jiraSource, 'Работа');
    const compiled = compileTemplate(literal);
    assert.ok(compiled.ok);
    const rendered = renderTemplate(compiled.value, {
      now: new Date(2026, 11, 8), inputs: {},
      layout: { baseIndent: '', eol: '\n', tabSize: 4, insertSpaces: true },
    });
    assert.ok(rendered.ok);
    assert.strictEqual(rendered.value.previewText, 'C:\\bsl\\$1');
  });

  test('сообщает о повреждённом файле и отдельных недопустимых записях', () => {
    assert.throws(() => prepareHotkeysImport({ comments: '[' }), /comments.json/);
    assert.throws(() => prepareHotkeysImport({ comments: '{}' }), /массив/);
    const imported = prepareHotkeysImport({
      jiraSources: JSON.stringify([{ name: 'Без JQL', url: 'https://jira.example.com/issues' }, null]),
      comments: JSON.stringify([{ name: 'Пустой', template: '' }, null]),
    });
    assert.strictEqual(imported.skipped.length, 4);
  });

  test('принимает один файл, оставляет пунктуацию в имени и диагностирует неизвестный макрос', () => {
    const report = prepareHotkeysImport({
      comments: JSON.stringify([
        { name: '###', template: 'Сообщить("Тест");' },
        { name: 'Ошибка', template: '{@wrong}текст{@end}' },
        { name: 'Задача', template: '{issue_key}' },
      ])
    });
    const [first, second] = report.templates;
    assert.strictEqual(first.prefix, undefined);
    assert.strictEqual(second.jiraSource, 'jira');
    assert.match(report.skipped[0], /^Ошибка:/);
    assert.deepStrictEqual(report.sources, []);
  });

  test('переносит числовые настройки из старого источника и сообщает об отсутствующей ссылке', () => {
    const report = prepareHotkeysImport({ jiraSources: JSON.stringify([
      { name: 'Фильтр', url: 'https://example.com/?jql=project%20%3D%20WORK', ttl_minutes: '15', timeout_seconds: '0' },
      { name: 'Без ссылки' },
    ]) });
    assert.strictEqual(report.sources[0].ttlMinutes, 15);
    assert.strictEqual(report.sources[0].timeoutSeconds, 2);
    assert.strictEqual(report.sources[0].baseUrl, 'https://example.com/');
    assert.match(report.skipped[0], /Без ссылки/);
  });

  test('пропускает фильтр Jira с сетевым HTTP', () => {
    const report = prepareHotkeysImport({ jiraSources: JSON.stringify([
      { name: 'Сетевой HTTP', url: 'http://jira.example.com/issues?jql=project%20%3D%20WORK' },
    ]) });
    assert.deepStrictEqual(report.sources, []);
    assert.match(report.skipped[0], /^Сетевой HTTP:/);
  });
});
