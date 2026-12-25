import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ConfigEntry } from '../../domain/Configuration';
import { DebugSourceError, resolveDebugSources } from '../../infra/debug/DebugSources';

suite('DebugSources', () => {
  let root: string;
  let cf: ConfigEntry;
  let other: ConfigEntry;
  let cfe: ConfigEntry;
  function copyEntry(relative: string, name: string, kind: ConfigEntry['kind']): ConfigEntry {
    const fixture = path.resolve(__dirname, '../../../example', relative);
    const rootPath = path.join(root, name);
    fs.cpSync(fixture, rootPath, {recursive: true});
    return {rootPath, kind};
  }
  setup(() => {
    // native-вариант даёт канонический длинный путь, совпадающий с fs.promises.realpath.
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'debug-sources-')));
    cf = copyEntry('2.21/src/cf', 'main', 'cf');
    other = copyEntry('2.20/src/cf', 'other', 'cf');
    cfe = copyEntry('2.21/src/cfe/EVOLC', 'extension', 'cfe');
  });
  teardown(() => fs.rmSync(root, { recursive: true, force: true }));
  const modulePath = 'Ext/ManagedApplicationModule.bsl';

  test('активный модуль CF определяет точный корень без чужих расширений', async () => {
    assert.deepStrictEqual(await resolveDebugSources([other, cf, cfe], path.join(cf.rootPath, modulePath)), {cfRoot: cf.rootPath, cfeRoots: []});
  });
  test('вложенный корень и модуль формы', async () => {
    const nested = path.join(cf.rootPath, 'nested');
    fs.renameSync(other.rootPath, nested);
    const entries = [cf, {...other, rootPath: nested}];
    assert.deepStrictEqual(await resolveDebugSources(entries, path.join(nested, modulePath)), {cfRoot: nested, cfeRoots: []});
    const form = 'Catalogs/РолиКонтактныхЛиц/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
    assert.deepStrictEqual(await resolveDebugSources(entries, path.join(cf.rootPath, form)), {cfRoot: cf.rootPath, cfeRoots: []});
  });
  test('без файла один CF, неоднозначность требует явного выбора', async () => {
    assert.deepStrictEqual(await resolveDebugSources([cf], undefined), {cfRoot: cf.rootPath, cfeRoots: []});
    await assert.rejects(resolveDebugSources([cf, other], undefined), (error: DebugSourceError) => error.candidates.length === 2);
    assert.deepStrictEqual(await resolveDebugSources([cf, other], undefined, other.rootPath), {cfRoot: other.rootPath, cfeRoots: []});
    await assert.rejects(resolveDebugSources([], undefined), DebugSourceError);
  });
  test('активный CFE требует конкретный CF, вложенные расширения не смешиваются', async () => {
    const active = path.join(cfe.rootPath, 'Catalogs/ев_РабочийПроцесс/Ext/ObjectModule.bsl');
    await assert.rejects(resolveDebugSources([cf, other, cfe], active), (error: DebugSourceError) => error.candidates.length === 2);
    assert.deepStrictEqual(await resolveDebugSources([cf, other, cfe], active, cf.rootPath), {cfRoot: cf.rootPath, cfeRoots: [cfe.rootPath]});
    const nested = path.join(other.rootPath, 'extension');
    fs.renameSync(cfe.rootPath, nested);
    const entries = [cf, other, {...cfe, rootPath: nested}];
    assert.deepStrictEqual(await resolveDebugSources(entries, path.join(cf.rootPath, modulePath)), {cfRoot: cf.rootPath, cfeRoots: []});
    assert.deepStrictEqual(await resolveDebugSources(entries, undefined, other.rootPath), {cfRoot: other.rootPath, cfeRoots: [nested]});
  });
  test('две выгрузки одного расширения не передаются адаптеру', async () => {
    const nested = path.join(cf.rootPath, 'first');
    fs.renameSync(cfe.rootPath, nested);
    const duplicate = copyEntry('2.21/src/cfe/EVOLC', 'main/second', 'cfe');
    await assert.rejects(resolveDebugSources([cf, {...cfe, rootPath: nested}, duplicate], undefined), /Неоднозначное имя/);
  });
  test('для формы проверяются дескриптор и тело; устаревший путь не принимается', async () => {
    const formDir = path.join(cf.rootPath, 'Catalogs/РолиКонтактныхЛиц/Forms/ФормаЭлемента/Ext');
    const file = path.join(formDir, 'Form/Module.bsl');
    const legacy = path.join(formDir, 'Module.bsl');
    fs.copyFileSync(file, legacy);
    await assert.rejects(resolveDebugSources([cf], legacy), DebugSourceError);
    fs.rmSync(path.join(formDir, 'Form.xml'));
    await assert.rejects(resolveDebugSources([cf], file), DebugSourceError);
  });
  test('алиас корня через симлинк сохраняет реальный путь конфигурации', async function () {
    if (process.platform === 'win32') { this.skip(); }
    const alias = path.join(root, 'alias');
    fs.symlinkSync(cf.rootPath, alias);
    assert.deepStrictEqual(await resolveDebugSources([{...cf, rootPath: alias}], path.join(alias, modulePath)), {cfRoot: cf.rootPath, cfeRoots: []});
  });
  test('распознаёт общий модуль формы и дочернюю команду, проверяет владельца и допустимый слот', async () => {
    const valid = [
      'CommonForms/АЛКОВводРеквизитовОП/Ext/Form/Module.bsl',
      'Catalogs/Контрагенты/Commands/Покупатели/Ext/CommandModule.bsl',
    ];
    for (const relative of valid) {
      assert.deepStrictEqual(await resolveDebugSources([cf], path.join(cf.rootPath, relative)), {cfRoot: cf.rootPath, cfeRoots: []});
    }
    const invalid = 'CommonModules/РаботаСКонтрагентами/Commands/Несуществующая/Ext/CommandModule.bsl';
    fs.mkdirSync(path.dirname(path.join(cf.rootPath, invalid)), {recursive: true});
    fs.writeFileSync(path.join(cf.rootPath, invalid), '');
    await assert.rejects(resolveDebugSources([cf], path.join(cf.rootPath, invalid)), DebugSourceError);
    const orphan = 'Catalogs/БезВладельца/Ext/ObjectModule.bsl';
    fs.mkdirSync(path.dirname(path.join(cf.rootPath, orphan)), {recursive: true});
    fs.writeFileSync(path.join(cf.rootPath, orphan), '');
    await assert.rejects(resolveDebugSources([cf], path.join(cf.rootPath, orphan)), DebugSourceError);
  });

  test('реальный путь допустим и при обнаружении корня через алиас', async function () {
    if (process.platform === 'win32') { this.skip(); }
    const alias = path.join(root, 'alias');
    fs.symlinkSync(cf.rootPath, alias);
    assert.deepStrictEqual(await resolveDebugSources([{...cf, rootPath: alias}], path.join(cf.rootPath, modulePath)), {cfRoot: cf.rootPath, cfeRoots: []});
    const moduleAlias = path.join(cf.rootPath, 'Ext', 'Alias.bsl');
    fs.symlinkSync(path.join(cf.rootPath, modulePath), moduleAlias);
    await assert.rejects(resolveDebugSources([cf], moduleAlias), DebugSourceError);
  });

  test('чужой, неподдерживаемый модуль и подмена симлинком отклоняются', async function () {
    const foreign = path.join(root, 'foreign.bsl');
    fs.writeFileSync(foreign, '');
    await assert.rejects(resolveDebugSources([cf], foreign), DebugSourceError);
    const invalid = path.join(cf.rootPath, 'Ext', 'Invalid.bsl');
    fs.writeFileSync(invalid, '');
    await assert.rejects(resolveDebugSources([cf], invalid), DebugSourceError);
    if (process.platform !== 'win32') {
      const module = path.join(cf.rootPath, modulePath);
      fs.rmSync(module);
      fs.symlinkSync(foreign, module);
      await assert.rejects(resolveDebugSources([cf], module), DebugSourceError);
    }
  });
});

suite('isDebugSourceFile', () => {
  test('проверяет каноническую принадлежность файла, открытого через симлинк', async function () {
    if (process.platform === 'win32') { this.skip(); return; }
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'debug-source-alias-')));
    try {
      const cfRoot = path.join(directory, 'cf'); fs.mkdirSync(cfRoot);
      const real = path.join(cfRoot,'module.bsl'); fs.writeFileSync(real,'');
      const alias = path.join(directory,'alias'); fs.symlinkSync(cfRoot,alias);
      const {isDebugSourceFile} = await import('../../infra/debug/DebugSources');
      assert.equal(isDebugSourceFile({cfRoot,cfeRoots:[]},path.join(alias,'module.bsl')),true);
      assert.equal(isDebugSourceFile({cfRoot,cfeRoots:[]},path.join(alias,'missing.bsl')),false);
      const other = path.join(directory,'other.bsl'); fs.writeFileSync(other,'');
      assert.equal(isDebugSourceFile({cfRoot,cfeRoots:[]},other),false);
    } finally { fs.rmSync(directory,{recursive:true,force:true}); }
  });
});
