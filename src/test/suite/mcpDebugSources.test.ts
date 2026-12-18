import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { McpMetadataPathService } from '../../ui/mcp/McpMetadataPathService';
import { McpDebugSources } from '../../ui/mcp/McpDebugSources';

suite('McpDebugSources', () => {
  let temp: string;
  let root: string;
  let cfe: string;
  let tree: MetadataTreeProvider;
  let sources: McpDebugSources;
  let cfName: string;
  let cfeName: string;
  const common = 'ОбщиеМодули.РаботаСКонтрагентами';
  const form = 'Справочники.Контрагенты.Форма.ФормаЭлемента.МодульФормы';
  const commonRelative = 'CommonModules/РаботаСКонтрагентами/Ext/Module.bsl';
  const formRelative = 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';

  setup(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onec-mcp-debug-sources-')));
    root = path.join(temp, 'cf');
    cfe = path.join(temp, 'cfe');
    fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cf'), root, { recursive: true });
    fs.cpSync(path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC'), cfe, { recursive: true });
    tree = new MetadataTreeProvider([{ rootPath: root, kind: 'cf' }, { rootPath: cfe, kind: 'cfe' }], vscode.Uri.file(temp), path.join(temp, 'cache'));
    const paths = new McpMetadataPathService(tree);
    const overview = paths.getWorkspaceOverview();
    cfName = overview.mainConfigurations[0].configuration;
    cfeName = overview.extensions[0].configuration;
    sources = new McpDebugSources(paths);
  });
  teardown(() => { tree.dispose(); fs.rmSync(temp, { recursive: true, force: true }); });

  test('общий модуль, форма, модуль конфигурации и расширение отображаются в обе стороны', async () => {
    for (const [configuration, canonical, base, relative] of [
      [cfName, common, root, commonRelative],
      [cfName, form, root, formRelative],
      [cfName, 'Конфигурация.МодульУправляемогоПриложения', root, 'Ext/ManagedApplicationModule.bsl'],
      [cfeName, 'Справочники.ев_РабочийПроцесс.МодульОбъекта', cfe, 'Catalogs/ев_РабочийПроцесс/Ext/ObjectModule.bsl'],
    ]) {
      const selected = { cfRoot: root, cfeRoots: [cfe] };
      const location = await sources.resolve(configuration, canonical, [1], selected);
      assert.deepStrictEqual(location, { configuration, path: canonical, file: path.join(base, relative), lines: [1] });
      assert.deepStrictEqual(await sources.map(location.file, selected), { configuration, path: canonical });
    }
  });

  test('BOM, CRLF и пустая последняя строка сохраняют позиции редактора', async () => {
    fs.writeFileSync(path.join(root, commonRelative), '\ufeffПеременная = 42;\r\n\r\n');
    const result = await sources.resolve(cfName, common, [1, 3]);
    assert.deepStrictEqual(result.lines, [1, 3]);
    for (const lines of [[0], [4], [1, 1], [1.5]]) { await assert.rejects(sources.resolve(cfName, common, lines), /номера строк/); }
    assert.deepStrictEqual((await sources.resolve(cfName, common, [])).lines, []);
  });

  test('английский канон, абсолютный путь, неподдерживаемый слот и чужая конфигурация отклоняются', async () => {
    for (const canonical of ['CommonModules.РаботаСКонтрагентами', path.join(root, commonRelative), 'ОбщиеМодули.РаботаСКонтрагентами.МодульОбъекта', 'Справочники.Контрагенты']) {
      await assert.rejects(sources.resolve(cfName, canonical, [1]));
    }
    await assert.rejects(sources.resolve(cfeName, 'Справочники.ев_РабочийПроцесс.МодульОбъекта', [1], {cfRoot: root, cfeRoots: []}), /не входит/);
    await assert.rejects(sources.configuration('не существует'), /не найдена/);
    assert.strictEqual(await sources.map(path.join(temp, 'foreign.bsl'), { cfRoot: root, cfeRoots: [cfe] }), undefined);
  });

  test('симлинк на чужой файл и отсутствующее тело формы отклоняются', async function () {
    if (process.platform !== 'win32') {
      const external = path.join(temp, 'foreign.bsl');
      fs.writeFileSync(external, '');
      const file = path.join(root, commonRelative);
      fs.rmSync(file);
      fs.symlinkSync(external, file);
      await assert.rejects(sources.resolve(cfName, common, [1]));
      assert.strictEqual(await sources.map(file, { cfRoot: root, cfeRoots: [] }), undefined);
    }
    fs.rmSync(path.join(root, formRelative.replace('Form/Module.bsl', 'Form.xml')));
    await assert.rejects(sources.resolve(cfName, form, [1]));
  });

  test('грязный модуль не должен сохраняться и не принимается', async () => {
    const file = path.join(root, commonRelative);
    const doc = await vscode.workspace.openTextDocument(file);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), '// Несохранённое изменение\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    try { await assert.rejects(sources.resolve(cfName, common, [1]), /Сохраните модуль/); }
    finally {
      const undo = new vscode.WorkspaceEdit();
      undo.delete(doc.uri, new vscode.Range(new vscode.Position(0, 0), new vscode.Position(1, 0)));
      await vscode.workspace.applyEdit(undo);
      await doc.save();
    }
  });
});
