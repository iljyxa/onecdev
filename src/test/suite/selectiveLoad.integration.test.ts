import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { importGitChanges } from '../../cli/commands/importGitChanges';
import { updateConfiguration } from '../../cli/commands/updateConfiguration';
import { buildHashSnapshot, buildScopeKey, diffHashSnapshots, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';

const run = promisify(execFile);

suite('#266 — выборочная загрузка в файловую базу с хранилищем', () => {
  test('захваченный объект загружается, локальная правка незахваченного сохраняется', async function () {
    this.timeout(180000);
    const platform = '/opt/1cv8/x86_64/8.5.1.1529';
    const ibcmd = path.join(platform, 'ibcmd');
    const v8 = path.join(platform, '1cv8');
    const example = path.resolve(__dirname, '../../../example/2.21/src/cf');
    if (!fs.existsSync(ibcmd) || !fs.existsSync(v8) || !fs.existsSync(example)) { this.skip(); }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-selective-load-'));
    try {
      const base = path.join(work, 'ib');
      const data = path.join(work, 'data');
      const repository = path.join(work, 'repo');
      const root = path.join(work, 'src');
      const after = path.join(work, 'after');
      fs.mkdirSync(data);
      fs.mkdirSync(root);
      fs.mkdirSync(after);
      const dbArgs = [`--data=${data}`, `--db-path=${base}`];
      await run(ibcmd, ['infobase', 'create', '--create-database', ...dbArgs]);
      await run(ibcmd, ['infobase', 'config', 'import', ...dbArgs, example]);
      await run(ibcmd, ['infobase', 'config', 'apply', ...dbArgs, '--force']);
      const log = path.join(work, 'designer.log');
      const designer = (args: string[]) => run(v8, ['DESIGNER', '/F', base, '/DisableStartupDialogs', '/DisableStartupMessages', '/Out', log, ...args]);
      const repositoryArgs = ['/ConfigurationRepositoryF', repository, '/ConfigurationRepositoryN', 'Admin'];
      await designer([...repositoryArgs, '/ConfigurationRepositoryCreate', '-AllowConfigurationChanges', '-ChangesAllowedRule', 'ObjectIsEditableSupportEnabled', '-ChangesNotRecommendedRule', 'ObjectIsEditableSupportEnabled']);
      const objects = path.join(work, 'objects.xml');
      fs.writeFileSync(objects, '<?xml version="1.0" encoding="UTF-8"?>\n<Objects xmlns="http://v8.1c.ru/8.3/config/objects" version="1.0"><Object fullName="Справочник.Контрагенты" includeChildObjects="false"/></Objects>');
      await designer([...repositoryArgs, '/ConfigurationRepositoryLock', '-Objects', objects]);
      await designer(['/DumpConfigToFiles', root, '-Format', 'Hierarchical']);
      const scope = buildScopeKey('cf', root);
      saveHashCache(work, buildHashSnapshot(scope, root));
      const selectedPath = 'Catalogs/Контрагенты.xml';
      const otherPath = 'Catalogs/Номенклатура.xml';
      for (const [file, marker] of [[selectedPath, 'selected266'], [otherPath, 'unselected266']]) {
        const source = path.join(root, file);
        const text = fs.readFileSync(source, 'utf8');
        assert.ok(text.includes('<Comment/>'));
        fs.writeFileSync(source, text.replace('<Comment/>', `<Comment>${marker}</Comment>`));
      }
      const args = { ProjectRoot: work, ConfigDir: root, InfoBasePath: base, V8Path: v8 };
      const remaining = () => diffHashSnapshots(loadHashCache(work, scope), buildHashSnapshot(scope, root)).modified;
      assert.deepStrictEqual(remaining().sort(), [selectedPath, otherPath].sort());
      assert.strictEqual(await importGitChanges({ ...args, SelectedObjects: '[]' }), 0);
      assert.deepStrictEqual(remaining().sort(), [selectedPath, otherPath].sort());
      assert.strictEqual(await importGitChanges({ ...args, SelectedObjects: JSON.stringify(['Справочник.Контрагенты']) }), 0);
      assert.strictEqual(await updateConfiguration(args), 0);
      assert.deepStrictEqual(remaining(), [otherPath]);
      assert.notStrictEqual(await importGitChanges({ ...args, SelectedObjects: JSON.stringify(['Справочник.Номенклатура']) }), 0);
      assert.deepStrictEqual(remaining(), [otherPath]);
      assert.match(fs.readFileSync(path.join(root, otherPath), 'utf8'), /unselected266/);
      const form = 'Справочник.Контрагенты.Форма.ФормаЭлемента';
      fs.writeFileSync(objects, `<?xml version="1.0" encoding="UTF-8"?>\n<Objects xmlns="http://v8.1c.ru/8.3/config/objects" version="1.0"><Object fullName="${form}" includeChildObjects="false"/></Objects>`);
      await designer([...repositoryArgs, '/ConfigurationRepositoryLock', '-Objects', objects]);
      const formFile = 'Catalogs/Контрагенты/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
      const otherForm = 'Catalogs/Контрагенты/Forms/ФормаСписка/Ext/Form/Module.bsl';
      const ownerFile = path.join(root, selectedPath);
      fs.writeFileSync(ownerFile, fs.readFileSync(ownerFile, 'utf8').replace('selected266', 'ownerUnselected266'));
      fs.appendFileSync(path.join(root, formFile), '\n// selectedForm266\n');
      fs.appendFileSync(path.join(root, otherForm), '\n// unselectedForm266\n');
      assert.strictEqual(await importGitChanges({ ...args, SelectedObjects: JSON.stringify([form]) }), 0);
      assert.strictEqual(await updateConfiguration(args), 0);
      assert.deepStrictEqual(remaining().sort(), [selectedPath, otherPath, otherForm].sort());
      await designer(['/DumpConfigToFiles', after, '-Format', 'Hierarchical']);
      assert.match(fs.readFileSync(path.join(after, selectedPath), 'utf8'), /selected266/);
      assert.doesNotMatch(fs.readFileSync(path.join(after, selectedPath), 'utf8'), /ownerUnselected266/);
      assert.doesNotMatch(fs.readFileSync(path.join(after, otherPath), 'utf8'), /unselected266/);
      assert.match(fs.readFileSync(path.join(after, formFile), 'utf8'), /selectedForm266/);
      assert.doesNotMatch(fs.readFileSync(path.join(after, otherForm), 'utf8'), /unselectedForm266/);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });
});
