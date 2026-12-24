import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerExternalObjectCommands } from '../../ui/commands/external/ExternalObjectCommands';
import type { CommandServices } from '../../ui/commands/_shared';
import { readProjectPlatformHint } from '../../infra/environment/ProjectEnvironmentService';
import { FormAddService } from '../../infra/xml/form/FormAddService';
import { ExternalObjectService } from '../../infra/xml';
import { conversionSteps, discoverExternalObjects, importExternalObject, publishExternalObject, runConversionSteps } from '../../infra/xml/external/externalProject';
import { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import { collectNodeActions } from '../../ui/views/universal/nodeContextMenu';
import { removeTempDir } from './support/tempDirectory';

suite('ExternalProject', () => {
  let root: string;
  let source: string;
  const service = new ExternalObjectService();
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-external-'));
    source = service.createExternalDataProcessor({ name: 'Пример', outputDir: root }).rootPath;
  });
  teardown(() => removeTempDir(root));

  test('импортирует обе выгрузки, открывает исходники независимо от CF/CFE', async () => {
    assert.deepStrictEqual(await discoverExternalObjects(root), []);
    new FormAddService().addForm({ objectPath: source, formName: 'Форма' });
    const report = service.createExternalReport({ name: 'Отчёт', outputDir: root, withSkd: true });
    fs.renameSync(report.rootPath, path.join(root, 'source.xml'));
    fs.renameSync(path.join(root, 'Отчёт'), path.join(root, 'source'));
    await importExternalObject(root, path.join(root, 'source.xml'));
    const xml = await importExternalObject(root, source);
    assert.strictEqual(xml, path.join(root, 'src/epf/Пример/Пример.xml'));
    assert.deepStrictEqual(fs.readFileSync(xml), fs.readFileSync(source));
    const tree = new MetadataTreeProvider([], vscode.Uri.file(root), root);
    await Promise.all([tree.reloadExternalObjects(), tree.reloadExternalObjects()]);
    const groups = tree.getChildren().slice(-2);
    assert.deepStrictEqual(groups.map(g => g.textLabel), ['Внешние обработки', 'Внешние отчёты']);
    const [object] = tree.getChildren(groups[0]);
    assert.strictEqual(tree.getParent(object), groups[0]);
    assert.strictEqual(object.xmlPath, xml);
    const actions = (node: typeof object) => collectNodeActions(node, {getEntries: () => []}).map(a => a.command);
    assert.ok(actions(object).includes('onecdev.externalObject.validate'));
    for (const [i, group] of groups.entries()) {
      const [owner] = tree.getChildren(group);
      const files = tree.getChildren(owner);
      assert.ok(files.some(f => f.xmlPath?.endsWith(i ? 'Template.xml' : path.join('Form', 'Module.bsl'))));
      assert.ok(files.some(f => f.xmlPath?.endsWith(i ? 'ОсновнаяСхемаКомпоновкиДанных.xml' : 'Form.xml')));
      assert.ok(files.some(f => f.textLabel === path.join('Ext', 'ObjectModule.bsl')));
      assert.strictEqual(files[0].command?.command, 'onecdev.openXmlFile');
      assert.deepStrictEqual(actions(files[0]), ['onecdev.openXmlFile']);
    }
    assert.strictEqual(tree.getEntries().length,0);
    tree.setSearchQuery('Пример');
    assert.ok(actions(tree.getChildren(tree.getChildren()[0])[0]).includes('onecdev.externalObject.validate'));
    tree.dispose();
  });

  test('не перезаписывает существующий каталог, в том числе в другом регистре', async () => {
    const dir = path.join(root, 'src/epf/пример');
    fs.mkdirSync(dir, { recursive: true });
    await assert.rejects(importExternalObject(root, source),/существует/);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
    assert.deepStrictEqual(await discoverExternalObjects(root), []);
  });

  test('параллельные импорты резервируют имя без учёта регистра', async () => {
    const other = service.createExternalDataProcessor({ name: 'пример', outputDir: path.join(root, 'other') });
    const results = await Promise.allSettled([source, other.rootPath].map(file => importExternalObject(root, file)));
    assert.strictEqual(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.strictEqual(fs.readdirSync(path.join(root, 'src/epf')).length, 1);
  });

  test('конвертация учитывает путь и версию проекта, XML не требует платформы', async () => {
    const env = path.join(root, 'env.json');
    assert.strictEqual(readProjectPlatformHint(root), '');
    fs.writeFileSync(env, JSON.stringify({ default: { '--v8version': '8.3.99.9876' } }));
    assert.ok(readProjectPlatformHint(root).includes('8.3.99.9876'));
    const missing = path.join(root, 'нет-платформы');
    fs.writeFileSync(env, '\uFEFF' + JSON.stringify({ default: { '--v8version': '8.3.99.9876', '--path': missing } }));
    await assert.rejects(importExternalObject(root, 'Тест.epf'), /нет-платформы/);
    assert.ok(await importExternalObject(root, source));
  });

  test('отмена, неверный XML и ошибка платформы не меняют проект', async () => {
    const token = new vscode.CancellationTokenSource();
    token.cancel();
    assert.strictEqual(await importExternalObject(root, source, token.token), undefined);
    assert.strictEqual(await publishExternalObject(root, path.join(root, 'dest'), 'Test', token.token), undefined);
    const binary = path.join(root, 'Отмена.epf');
    fs.writeFileSync(binary, 'Сохранить');
    assert.strictEqual(await importExternalObject(root, binary, token.token, 'node'), undefined);
    assert.strictEqual(fs.readFileSync(binary, 'utf8'), 'Сохранить');
    token.dispose();
    await assert.rejects(publishExternalObject(path.join(root, 'missing'), path.join(root, 'dest'), 'Test'));
    assert.ok(!fs.existsSync(path.join(root, 'dest')));
    for (const xml of ['<broken>', '<MetaDataObject><Catalog/></MetaDataObject>']) {
      fs.writeFileSync(source, xml);
      await assert.rejects(importExternalObject(root, source));
    }
    await assert.rejects(importExternalObject(root, path.join(root, 'bad.epf'), undefined, path.join(root, 'unavailable')));
    assert.ok(!fs.existsSync(path.join(root, 'src')));
  });

  test('отмена после начала публикации удаляет только новую копию', async () => {
    const token = new vscode.CancellationTokenSource();
    const stage = path.join(root, 'Пример');
    const dest = path.join(root, 'Новый');
    const publication = publishExternalObject(stage, dest, 'Новый', token.token);
    // Вызов уже прошёл начальную проверку токена и запустил mkdir.
    token.cancel();
    assert.strictEqual(await publication, undefined);
    assert.ok(!fs.existsSync(dest));
    assert.ok(fs.existsSync(path.join(stage, 'Ext/ObjectModule.bsl')));
    token.dispose();
  });

  test('ошибка в соседнем объекте не скрывает исправные исходники', async () => {
    const xml = await importExternalObject(root, source);
    const broken = path.join(root, 'src/epf/Повреждён');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'Повреждён.xml'), '<broken>');
    fs.symlinkSync(root, path.join(broken, 'Повреждён'), 'junction');
    assert.deepStrictEqual((await discoverExternalObjects(root)).map(o => o.xml), [xml]);
  });

  test('команда открывает XML, отмена выбора и конфликт безопасны', async () => {
    const tree = new MetadataTreeProvider([], vscode.Uri.file(root), root);
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const services = { treeProvider: tree, workspaceFolder: { uri: vscode.Uri.file(root) } };
    const dialog = vscode.window.showOpenDialog;
    const warning = vscode.window.showWarningMessage;
    const warnings: string[] = [];
    const command = 'onecdev.externalObject.import';
    try {
      registerExternalObjectCommands(context, services as CommandServices);
      vscode.window.showOpenDialog = () => Promise.resolve(undefined);
      await vscode.commands.executeCommand(command);
      assert.ok(!fs.existsSync(path.join(root, 'src')));
      await vscode.commands.executeCommand(command, vscode.Uri.file(source));
      const xml = path.join(root, 'src/epf/Пример/Пример.xml');
      const activePath = vscode.window.activeTextEditor?.document.uri.fsPath;
      assert.ok(activePath);
      assert.strictEqual(fs.realpathSync.native(activePath), fs.realpathSync.native(xml));
      await vscode.commands.executeCommand(command, vscode.Uri.file(source));
      assert.deepStrictEqual(fs.readFileSync(xml), fs.readFileSync(source));
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      vscode.window.showWarningMessage = (message: string) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      };
      fs.writeFileSync(path.join(root, 'src/erf'), 'Не каталог');
      const other = service.createExternalDataProcessor({ name: 'Другой', outputDir: root });
      await vscode.commands.executeCommand(command, vscode.Uri.file(other.rootPath));
      assert.ok(fs.existsSync(path.join(root, 'src/epf/Другой/Другой.xml')));
      assert.match(warnings.join(' '), /добавлен/);
    } finally {
      vscode.window.showOpenDialog = dialog;
      vscode.window.showWarningMessage = warning;
      for (const subscription of context.subscriptions) {subscription.dispose();}
      tree.dispose();
    }
  });

  test('передаёт пути отдельными аргументами и обрабатывает код возврата процесса', async () => {
    const db = path.join(root, 'db');
    assert.deepStrictEqual(conversionSteps(root, 'Тест 1.epf', source), [
      ['CREATEINFOBASE', `File="${db}";`],
      ['DESIGNER', '/F', db, '/DumpExternalDataProcessorOrReportToFiles', source, 'Тест 1.epf'],
    ]);
    const log = path.join(root, 'out');
    const seen: string[][] = [];
    const runOk = (options: { args: string[] }) => {
      seen.push(options.args);
      return Promise.resolve({ exitCode: 0, lastStdout: '', lastStderr: '' });
    };
    await runConversionSteps('node', [['--version']], log, undefined, runOk);
    assert.deepStrictEqual(seen, [['--version', '/DisableStartupDialogs', '/Out', log]]);
    const runFail = () => Promise.resolve({ exitCode: 1, lastStdout: '', lastStderr: 'stderr-detail' });
    await assert.rejects(runConversionSteps('node', [['--invalid-option']], log, undefined, runFail), /Ошибка Конфигуратора/);
    fs.writeFileSync(log, 'Подробности');
    await assert.rejects(runConversionSteps('node', [['--invalid-option']], log, undefined, runFail), /Подробности/);
    await assert.rejects(importExternalObject(root, 'other.bin'));
    await assert.rejects(importExternalObject(root, 'test.erf', undefined, 'node'), /Ошибка Конфигуратора/);
  });

  test('отвергает повреждённый комплект и не следует по ссылкам', async () => {
    const report = service.createExternalReport({ name: 'Отчёт', outputDir: root, withSkd: true });
    fs.rmSync(path.join(root, 'Отчёт/Templates'), { recursive: true });
    await assert.rejects(importExternalObject(root, report.rootPath), /Missing template/);
    fs.symlinkSync(root, path.join(root, 'Пример/link'), 'junction');
    await assert.rejects(importExternalObject(root, source), /ссылка/);
    fs.unlinkSync(path.join(root, 'Пример/link'));
    fs.symlinkSync(root, path.join(root, 'src'), 'junction');
    await assert.rejects(importExternalObject(root, source), /без ссылок/);
    assert.deepStrictEqual(await discoverExternalObjects(root), []);
    fs.unlinkSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'Пример/Ext/ObjectModule.bsl'), 'Тест');
    await assert.rejects(importExternalObject(path.join(root, 'missing'), source), /ENOENT/);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/epf'), '');
    await assert.rejects(discoverExternalObjects(root), /без ссылок/);
  });
});
