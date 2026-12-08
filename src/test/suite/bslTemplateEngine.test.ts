import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveCatalog } from '../../domain/bslTemplates/TemplateCatalogResolver';
import type { ActiveTemplateEntry, Checked, RenderContext } from '../../domain/bslTemplates/TemplateModel';
import { compileTemplate } from '../../domain/bslTemplates/TemplateParser';
import { renderTemplate } from '../../domain/bslTemplates/TemplateRenderer';
import { parseCatalog } from '../../infra/bslTemplates/TemplateCatalog';
import { FileTemplateCatalogStore } from '../../infra/bslTemplates/TemplateCatalogStore';

const template: ActiveTemplateEntry = { id: 'change', name: 'Изменение', mode: 'insert', body: 'Базовый', prefix: 'код' };
const context: RenderContext = {
  author: 'Автор',
  now: new Date(2026, 11, 8, 15, 41),
  fileBaseName: 'Man',
  selection: 'Строка = "$1 \\ }";\r\n\t\tСледующаяСтрока();\r\n\r\n',
  issue: { key: 'BSL-10', summary: 'Раз два три четыре' },
  inputs: { name: 'Пример' },
  layout: { baseIndent: '\t', tabSize: 4, insertSpaces: false, eol: '\r\n' }
};

function checked<T>(result: Checked<T>): T {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.diagnostics));
  }
  return result.value;
}

suite('Движок и каталог шаблонов BSL', () => {
  test('переносит только комментарий, воспроизводит повтор выделения и сохраняет буквальный текст', () => {
    const body = [
      '{@line_limit max=17 mode=wrap suffix="// "}',
      '// {issue_key} {issue_summary}',
      '{@end}',
      '{text|prefix="// "}',
      '{text}'
    ];
    const compiled = checked(compileTemplate({ ...template, mode: 'surround', jiraSource: 'team', body }));
    assert.strictEqual(compiled.requirements.jira, true);
    assert.strictEqual(compiled.requirements.selection, true);
    // Эталон 1c-comment-hotkeys @ 3afaaeb с добавленным базовым отступом и CRLF редактора.
    assert.strictEqual(checked(renderTemplate(compiled, context)).previewText, [
      '// BSL-10 Раз два', '\t// три четыре', '\t// Строка = "$1 \\ }";',
      '\t// \tСледующаяСтрока();', '', '', '\tСтрока = "$1 \\ }";', '\t\tСледующаяСтрока();', '', ''
    ].join('\r\n'));
  });

  test('связывает повторные именованные поля и оставляет числовые поля редактору', () => {
    const compiled = checked(compileTemplate({
      ...template,
      fields: { name: { label: 'Имя', default: 'Имя' } },
      body: '${2:Текст} {field:name} ({field:name}) $2 $0 {author} {datetime} {date} {time} {file_basename}'
    }));
    const result = checked(renderTemplate(compiled, context));
    assert.deepStrictEqual(result.segments.filter(segment => segment.kind === 'tabStop'), [
      { kind: 'tabStop', index: 2, initialValue: 'Текст' },
      { kind: 'tabStop', index: 3, initialValue: 'Имя' },
      { kind: 'tabStop', index: 3 },
      { kind: 'tabStop', index: 2 },
      { kind: 'tabStop', index: 0 }
    ]);
    assert.strictEqual(result.previewText, 'Текст Имя (Имя) Текст  Автор 08.12.2026 15:41 08.12.2026 15:41 Man');
  });

  test('вкладывает блоки, убирает отдельные строки директив и принимает input внутри переноса', () => {
    const compiled = checked(compileTemplate({
      ...template, fields: { name: { label: 'Имя', kind: 'input' } },
      body: [
        'Далее',
        '   {@line_limit max=0}',
        '{@line_limit max=10 suffix="// "}// {field:name} длинноеслово{@end}',
        '   {@end}',
        'Конец'
      ]
    }));
    assert.deepStrictEqual(compiled.requirements.inputs, ['name']);
    assert.strictEqual(checked(renderTemplate(compiled, context)).previewText,
      'Далее\r\n\t// Пример\r\n\t// длинноеслово\r\n\tКонец');
    assert.strictEqual(renderTemplate(compiled, { ...context, inputs: {} }).ok, false);
  });

  for (const body of ['{unknown}', '{@llm}текст{@end}', '{@end}', '{@line_limit max=17}', '{@line_limit max=a}text{@end}',
    '{field:unknown}', '{@line_limit max=10}$1{@end}', '{text|unknown="!"}']) {
    test(`диагностирует ошибочный шаблон ${body}`, () => {
      const result = compileTemplate({ ...template, body });
      if (result.ok) {
        assert.fail('Ожидалась ошибка компиляции');
      }
      assert.strictEqual(result.diagnostics[0].templateId, 'change');
      assert.strictEqual(result.diagnostics[0].offset, Math.max(0, body.indexOf('$1')));
    });
  }

  test('пустое и пробельное выделение остаются доступными для макроса в режиме вставки', () => {
    const compiled = checked(compileTemplate({ ...template, body: 'До{text}после' }));
    assert.strictEqual(checked(renderTemplate(compiled, { ...context, selection: undefined })).previewText, 'Допосле');
    assert.strictEqual(checked(renderTemplate(compiled, { ...context, selection: '\t ' })).previewText, 'До\t после');
  });

  test('сохраняет относительный отступ при выделении после отступа первой строки', () => {
    const compiled = checked(compileTemplate({ ...template, mode: 'surround', body: 'Если Истина Тогда\n\t{text}\nКонецЕсли;' }));
    const result = checked(renderTemplate(compiled, {
      ...context,
      selection: 'Внешняя();\n    \tВложенная();',
      layout: { baseIndent: '    ', tabSize: 4, insertSpaces: true, eol: '\n' }
    }));
    assert.strictEqual(result.previewText,
      'Если Истина Тогда\n        Внешняя();\n            Вложенная();\n    КонецЕсли;');
  });

  test('нормализует текст Jira и не интерпретирует экранированные макросы и позиции Tab', () => {
    const mark = String.fromCharCode(36);
    const compiled = checked(compileTemplate({
      ...template,
      jiraSource: 'team',
      body: '\\' + mark + '1 \\\\ \\{author} {issue_summary}'
    }));
    const result = checked(renderTemplate(compiled, {
      ...context,
      issue: { key: 'BSL-10', summary: ' «Буква» ‘значение’\n  \u200B  текст ' }
    }));
    assert.strictEqual(result.previewText, mark + '1 \\ {author} "Буква" \'значение\' текст');
    assert.ok(result.segments.every(segment => segment.kind === 'text'));
  });

  test('объясняет недоступность контекста и принимает пустую строку из явного ввода', () => {
    const compiled = checked(compileTemplate({
      ...template, mode: 'surround', jiraSource: 'team', fields: { name: { label: 'Имя', kind: 'input' } },
      body: '{author} {issue_key} {file_basename} {field:name}'
    }));
    const absent = renderTemplate(compiled, { ...context, author: '', issue: undefined, selection: '', fileBaseName: '' });
    if (absent.ok) {
      assert.fail('Ожидалась ошибка отсутствующего контекста');
    }
    assert.strictEqual(absent.diagnostics.length, 4);
    assert.ok(renderTemplate(compiled, { ...context, inputs: { name: '' } }).ok);
  });

  test('отмечает макрос Jira без jiraSource до вставки шаблона', () => {
    const result = compileTemplate({ ...template, body: '// {issue_key}' });
    assert.ok(!result.ok);
    assert.strictEqual(result.diagnostics[0].code, 'jira-source-required');
    assert.match(result.diagnostics[0].message, /jiraSource/);
    assert.strictEqual(result.diagnostics[0].offset, 3);
  });

  test('проверяет аргументы и синтаксические границы директив', () => {
    const prompt = '{field:name}';
    const cases = [
      { body: '$9007199254740992', code: 'tab-index' },
      { body: '$9007199254740991' + prompt, code: 'tab-index' },
      { body: '{@line_limit max=1}'.repeat(65) + '{@end}'.repeat(65), code: 'block-depth' },
      { body: '{@line_limit max=1}' + prompt + '{@end}', code: 'tab-in-wrap' },
      { body: '{@line_limit max=1 mode=clip}Текст{@end}', code: 'wrap-options' },
      { body: '{@line_limit unknown=1}Текст{@end}', code: 'wrap-options' },
      { body: '{@line_limit max=1 max=2}Текст{@end}', code: 'wrap-options' },
      { body: '{@line_limit max=x|y}Текст{@end}', code: 'wrap-options' },
      { body: '{@line_limit max=1}Текст{@end ignored}', code: 'unexpected-end' },
      { body: '{author|prefix="// "}', code: 'macro-options' },
      { body: '{text|prefix?}', code: 'macro-options' }
    ];
    for (const { body, code } of cases) {
      const result = compileTemplate({ ...template, fields: { name: { label: 'Имя' } }, body });
      if (result.ok) {
        assert.fail('Ожидалась ошибка: ' + body);
      }
      assert.strictEqual(result.diagnostics[0].code, code, body);
    }
  });

  test('разбирает строковые аргументы и отступ отдельно стоящих CRLF-директив', () => {
    const body = 'До\r\n  {@line_limit max="100"}  \r\nкоротко\r\n' +
      '  {@end}  \r\n{@line_limit max=100}Встроено{@end}\r\n' +
      "{text|prefix='//\\t'} {field:name}";
    const compiled = checked(compileTemplate({ ...template, mode: 'surround', fields: { name: { label: 'Имя' } }, body }));
    assert.strictEqual(checked(renderTemplate(compiled, {
      now: context.now, selection: 'код', inputs: {}, layout: { ...context.layout, baseIndent: '' }
    })).previewText, 'До\r\nкоротко\r\nВстроено\r\n//\tкод ');
  });

  test('исключает невалидный шаблон и оставляет доступными остальные при отсутствии верхнего слоя', () => {
    const snapshot = resolveCatalog({
      personal: { revision: 'local', entries: [{ ...template, id: 'broken', body: '{@end}' }, template] }
    }, new Set());
    assert.deepStrictEqual(snapshot.entries.map(value => value.id), ['change']);
    assert.strictEqual(snapshot.diagnostics[0].templateId, 'broken');
  });

  test('разрешает приоритет, скрытие и порядок каталогов', () => {
    const snapshot = resolveCatalog({
      builtin: {revision: 'a', entries: [{...template, id: 'base'}, template]},
      personal: {revision: 'b', entries: [{...template, name: 'Личный'}, {...template, id: 'hidden'}]},
      project: {revision: 'c', entries: [{...template, id: 'project'}, { id: 'change', enabled: false }]}
    }, new Set(['hidden']));
    assert.deepStrictEqual(snapshot.entries.map(entry => [entry.id, entry.source]),
      [['project', 'project'], ['base', 'builtin']]);
    assert.deepStrictEqual(snapshot.diagnostics, []);
  });

  test('сохраняет корректные записи каталога при ошибках соседних записей', () => {
    const result = checked(parseCatalog('\uFEFF' + JSON.stringify({
      version: 1,
      templates: [template, { ...template, id: 'dup' }, { ...template, id: 'dup' },
        { ...template, id: 'invalid', showInPicker: 'нет' }, { id: 'disabled', enabled: false }]
    })));
    assert.deepStrictEqual(result.file.templates.map(item => item.id), ['change', 'disabled']);
    assert.deepStrictEqual(result.diagnostics.map(item => item.templateId), ['dup', 'dup', 'invalid']);
    for (const invalid of ['null', '{', '{"version":2,"templates":[]}']) {
      assert.strictEqual(parseCatalog(invalid).ok, false);
    }
  });

  test('проверяет явные значения полей каталога и указывает ошибочные записи', () => {
    const valid = { ...template, enabled: true, mode: 'surround', description: 'Описание',
      prefix: ['код'], body: ['{text}'], fields: {
        withoutDefault: { label: 'Обычное' },
        namedTab: { label: 'Имя', kind: 'tab', default: 'Олег' },
        namedInput: { label: 'Проект', kind: 'input' }
      }, jiraSource: 'team', showInPicker: false };
    const catalog = checked(parseCatalog(JSON.stringify({ version: 1, templates: [
      valid, null, { id: 1 }, { id: '' }, { ...valid, id: 'disabled', enabled: false },
      { ...valid, id: 'badEnabled', enabled: 'true' },
      { ...valid, id: 'badName', name: '' },
      { ...valid, id: 'badMode', mode: 'copy' },
      { ...valid, id: 'badBody', body: 1 },
      { ...valid, id: 'badDescription', description: false },
      { ...valid, id: 'badPrefix', prefix: [123] },
      { ...valid, id: 'badJiraSource', jiraSource: 42 },
      { ...valid, id: 'badFields', fields: [] },
      { ...valid, id: 'badFieldType', fields: { a: 42 } },
      { ...valid, id: 'badFieldLabel', fields: { a: { label: 42 } } },
      { ...valid, id: 'badFieldDefault', fields: { a: { label: 'Имя', default: 42 } } },
      { ...valid, id: 'badFieldKind', fields: { a: { label: 'Имя', kind: 'other' } } }
    ] })));
    assert.deepStrictEqual(catalog.file.templates.map(item => item.id), ['change', 'disabled']);
    assert.strictEqual(catalog.diagnostics.length, 15);
  });

  test('атомарно пишет каталог и отклоняет параллельную запись по устаревшей ревизии', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'onecdev-bsl-catalog-'));
    const key = path.join(folder, 'nested', 'templates.json');
    const storage = new FileTemplateCatalogStore();
    try {
      assert.strictEqual(await storage.read(key), undefined);
      await assert.rejects(() => storage.read(folder), { code: 'EISDIR' });
      const initial = await storage.write(key, { version: 1, templates: [template] }, undefined);
      const edits = await Promise.allSettled([
        storage.write(key, { version: 1, templates: [{ ...template, name: 'Первая' }] }, initial.revision),
        storage.write(key, { version: 1, templates: [{ ...template, name: 'Вторая' }] }, initial.revision)
      ]);
      assert.deepStrictEqual(edits.map(result => result.status), ['fulfilled', 'rejected']);
      const saved = await storage.read(key);
      assert.match(saved?.content ?? '', /Первая/);
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });
});
