import type { OperationProgress } from '../../domain/OperationProgress';
import { AgentWorkspaceService } from '../../infra/agent/AgentWorkspaceService';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AgentOperationService,
  collectAllRelativeFiles,
  isInfoBaseAlreadyConnectedMessage,
  type DesignerAgentTransport,
  type DesignerAgentTransportFactory,
  type AgentCommandHooks,
  type AgentCommandResult,
} from '../../infra/agent';
import { buildHashSnapshot, buildScopeKey, diffHashSnapshots, loadHashCache, saveHashCache } from '../../infra/cache/HashCache';
import type { ConfigurationDumpRequest } from '../../infra/agent';

class FakeTransport implements DesignerAgentTransport {
  readonly commands: string[] = [];

  constructor(
    private readonly connectError?: Error,
    private readonly executeHook?: (command: string) => Error | undefined
  ) {}

  execute(command: string, hooks?: AgentCommandHooks): Promise<AgentCommandResult> {
    this.commands.push(command);
    if (command === 'common connect-ib' && this.connectError) {
      return Promise.reject(this.connectError);
    }
    const error = this.executeHook?.(command);
    if (error) {
      return Promise.reject(error);
    }
    hooks?.onMessage?.({ type: 'progress', body: { message: 'обработка' } });
    hooks?.onMessage?.({ type: 'progress', body: { percent: 42 } });
    hooks?.onMessage?.({ type: 'log', message: `выполнено: ${command}` });
    return Promise.resolve({ messages: [] });
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

class FakeTransportFactory implements DesignerAgentTransportFactory {
  constructor(readonly transport: FakeTransport) {}

  create(): Promise<DesignerAgentTransport> {
    return Promise.resolve(this.transport);
  }
}

class ResettableFakeTransportFactory extends FakeTransportFactory {
  resetCount = 0;

  reset(): Promise<void> {
    this.resetCount += 1;
    return Promise.resolve();
  }
}

suite('AgentOperationService', function () {
  // Сценарии выполняют несколько последовательных проходов хеширования и зеркалирования
  // файлов на реальном диске; под нагрузкой параллельных шардов на Windows это дольше
  // дефолтных 2 с Mocha, поэтому suite-level таймаут соответствует прочим fs-тестам.
  this.timeout(15_000);

  test('#282 частичный импорт через агент при сбое кэша сохраняет причину', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-progress-'));
    try {
      const target = { kind: 'cf' as const, name: 'Основная', rootPath: path.join(root, 'src', 'cf') };
      const workspace = new AgentWorkspaceService(root).ensureWorkspace('cf', target);
      fs.writeFileSync(path.join(workspace.targetDir, 'Object.xml'), '<Object/>');
      const service = new AgentOperationService(root, new FakeTransportFactory(new FakeTransport()));
      const reasons: string[] = [];
      await assert.rejects(service.importFromDatabase(target, { onImportIncomplete: reason => reasons.push(reason) }),
        /файлы проекта заменены.*кэш/i);
      assert.strictEqual(reasons.length, 1);
      assert.ok(fs.existsSync(path.join(target.rootPath, 'Object.xml')));
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
  for (const kind of ['cf', 'cfe'] as const) {
    test(`прогресс импорта и полной загрузки ${kind} отделяет процент агента от локальных этапов`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-progress-'));
      try {
        const name = kind === 'cf' ? 'Основная' : 'EVOLC';
        const target = { kind, name, extensionName: name, rootPath: path.join(root, 'src', kind) };
        const workspace = new AgentWorkspaceService(root).ensureWorkspace(kind === 'cf' ? kind : 'cfe-EVOLC', target);
        fs.copyFileSync(path.resolve(__dirname, '../../../example/2.21/src', kind === 'cf' ? 'cf' : 'cfe/EVOLC', 'Configuration.xml'),
          path.join(workspace.targetDir, 'Configuration.xml'));
        const service = new AgentOperationService(root, new FakeTransportFactory(new FakeTransport()));
        const events: OperationProgress[] = [];
        const hooks = { onProgress: (event: OperationProgress) => events.push(event) };
        await service.importFromDatabase(target, hooks);
        assert.deepStrictEqual([...new Set(events.map(e => e.step))], [2, 3, 4]);
        assert.deepStrictEqual(events.filter(e => e.percent !== undefined).map(e => [e.step, e.percent]), [[2, 42]]);
        assert.ok(events.some(e => e.step === 4 && e.files?.done === 1));
        assert.match(events[events.length - 1].phase, /метаданных/);
        events.length = 0;
        fs.rmSync(path.join(root, '.onecdev'), { recursive: true });
        await service.loadChangedAndUpdate(target, hooks);
        assert.deepStrictEqual([...new Set(events.map(e => e.step))], [1, 2, 3, 4]);
        assert.ok(events.some(e => e.phase.includes('полная загрузка')));
        assert.deepStrictEqual(events.filter(e => e.percent !== undefined).map(e => e.step), [3, 4]);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    });
  }

  test('распознаёт русское сообщение агента о уже установленном соединении с переносами строк', () => {
    assert.strictEqual(
      isInfoBaseAlreadyConnectedMessage('Соединение с информационной базой уже\nустановлено'),
      true
    );
  });

  test('считает уже подключенную базу успешным connect-ib и выполняет команду операции', async () => {
    const transport = new FakeTransport(new Error('Соединение с информационной базой уже\nустановлено'));
    const service = new AgentOperationService('/tmp/onecdev-test-project', new FakeTransportFactory(transport));
    const messages: string[] = [];

    await service.updateDatabaseConfiguration({
      kind: 'cf',
      name: 'Основная',
      rootPath: '/tmp/onecdev-test-project/src/cf',
    }, {
      onMessage: (message) => messages.push(message),
    });

    assert.strictEqual(service.isInfoBaseConnected(), false);
    assert.strictEqual(transport.commands[0], 'common connect-ib');
    assert.match(transport.commands[1], /^config update-db-cfg/);
    assert.strictEqual(transport.commands[2], 'common disconnect-ib');
    assert.ok(messages.some((message) => message.startsWith('выполнено: config update-db-cfg')));
  });

  test('после обновления БД заново подключается перед следующей частичной загрузкой', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-reconnect-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      const changedModule = path.join(configRoot, 'Catalogs', 'Товары', 'Ext', 'ObjectModule.bsl');
      fs.mkdirSync(path.dirname(changedModule), { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');
      fs.writeFileSync(path.join(configRoot, 'Catalogs', 'Товары.xml'), '<xml/>', 'utf-8');
      fs.writeFileSync(changedModule, 'Процедура ДоИзменения() КонецПроцедуры', 'utf-8');

      const scopeKey = buildScopeKey('cf', configRoot);
      saveHashCache(tempRoot, buildHashSnapshot(scopeKey, configRoot));

      const transport = new FakeTransport();
      const factory = new ResettableFakeTransportFactory(transport);
      const service = new AgentOperationService(tempRoot, factory);
      const target = { kind: 'cf' as const, name: 'Основная', rootPath: configRoot };

      await service.updateDatabaseConfiguration(target);
      assert.strictEqual(factory.resetCount, 1);
      fs.writeFileSync(changedModule, 'Процедура ПослеИзменения() КонецПроцедуры', 'utf-8');
      const events: OperationProgress[] = [];
      await service.loadChangedAndUpdate(target, { onProgress: e => events.push(e) });
      assert.deepStrictEqual([...new Set(events.map(e => e.step))], [1, 2, 3, 4]);
      assert.ok(events.some(e => e.phase.includes('частичная загрузка')));
      fs.appendFileSync(changedModule, '\n');
      await service.loadChangedAndUpdate(target);
      assert.strictEqual(factory.resetCount, 3);

      assert.strictEqual(
        transport.commands.filter((command) => command === 'common connect-ib').length,
        3
      );
      assert.strictEqual(
        transport.commands.filter((command) => command === 'common disconnect-ib').length,
        3
      );
      assert.match(transport.commands[4], /^config load-config-from-files/);
      assert.match(transport.commands[5], /^config update-db-cfg/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('#266 агент проверяет хеши реально скопированных файлов', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-agent-selective-deps-'));
    try {
      const configRoot = path.join(root, 'src', 'cf');
      const owner = 'Catalogs/Первый.xml';
      const content = 'Catalogs/Первый/Templates/Макет/Ext/Template.txt';
      const template = 'Catalogs/Первый/Templates/Макет.xml';
      for (const file of ['Configuration.xml', owner, content, template]) {
        fs.mkdirSync(path.dirname(path.join(configRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(configRoot, file), 'old');
      }
      const scope = buildScopeKey('cf', configRoot);
      saveHashCache(root, buildHashSnapshot(scope, configRoot));
      const transport = new FakeTransport();
      const service = new AgentOperationService(root, new FakeTransportFactory(transport));
      const target = { kind: 'cf' as const, rootPath: configRoot, name: 'Основная' };
      const selection = ['Справочник.Первый.Макет.Макет'];
      fs.writeFileSync(path.join(configRoot, content), 'new');
      await assert.rejects(service.loadChangedAndUpdate(target, { onMessage: message => {
        if (message.startsWith('Подготовка частичной загрузки')) { fs.writeFileSync(path.join(configRoot, owner), 'concurrent'); }
      } }, selection), /После выбора объектов изменился.*Первый.xml/);
      assert.ok(!transport.commands.some(command => command.startsWith('config load-config-from-files')));
      fs.writeFileSync(path.join(configRoot, owner), 'old');
      const result = await service.loadChangedAndUpdate(target, { onMessage: message => {
        if (message.startsWith('Подготовка частичной загрузки')) { fs.writeFileSync(path.join(configRoot, content), 'old'); }
      } }, selection);
      assert.strictEqual(result.skipped, true);
      assert.ok(!transport.commands.some(command => command.startsWith('config load-config-from-files')));
      fs.writeFileSync(path.join(configRoot, content), 'new');
      await service.loadChangedAndUpdate(target, { onMessage: message => {
        if (message.startsWith('Подготовка частичной загрузки')) { fs.writeFileSync(path.join(configRoot, content), 'newer'); }
      } }, selection);
      assert.deepStrictEqual(diffHashSnapshots(loadHashCache(root, scope), buildHashSnapshot(scope, configRoot)).modified, []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('#266 агент загружает только выбранный объект и оставляет прочие изменения в хеш-кэше', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-agent-selective-'));
    try {
      const configRoot = path.join(root, 'src', 'cf');
      const dir = path.join(configRoot, 'Catalogs');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>');
      const first = 'Catalogs/Первый.xml';
      const second = 'Catalogs/Второй.xml';
      for (const file of [first, second]) { fs.writeFileSync(path.join(configRoot, file), '<old/>'); }
      const target = { kind: 'cf' as const, rootPath: configRoot, name: 'Основная' };
      const scope = buildScopeKey('cf', configRoot);
      const transport = new FakeTransport();
      const service = new AgentOperationService(root, new FakeTransportFactory(transport));
      await assert.rejects(service.loadChangedAndUpdate(target, undefined, ['Справочник.Первый']), /хеш-кэш/);
      const baseline = buildHashSnapshot(scope, configRoot);
      saveHashCache(root, { ...baseline, initializedLocally: true });
      await assert.rejects(service.loadChangedAndUpdate(target, undefined, ['Справочник.Первый']), /хеш-кэш/);
      saveHashCache(root, baseline);
      for (const file of [first, second]) { fs.writeFileSync(path.join(configRoot, file), '<new/>'); }
      await service.loadChangedAndUpdate(target, undefined, []);
      assert.ok(!transport.commands.some(command => command.startsWith('config load-config-from-files')));
      await service.loadChangedAndUpdate(target, undefined, ['Справочник.Первый']);
      assert.deepStrictEqual(diffHashSnapshots(loadHashCache(root, scope), buildHashSnapshot(scope, configRoot)).modified, [second]);
      assert.ok(transport.commands.some(command => command.startsWith('config load-config-from-files') && command.includes('--partial')));
      const listDir = path.join(root, '.onecdev', 'agent');
      const listFiles = collectAllRelativeFiles(listDir).filter(file => file.endsWith('.txt'));
      assert.ok(listFiles.some(file => fs.readFileSync(path.join(listDir, file), 'utf8').includes(first) && !fs.readFileSync(path.join(listDir, file), 'utf8').includes(second)));
      fs.unlinkSync(path.join(configRoot, second));
      fs.appendFileSync(path.join(configRoot, first), '\n');
      await service.loadChangedAndUpdate(target, undefined, ['Справочник.Первый']);
      assert.deepStrictEqual(diffHashSnapshots(loadHashCache(root, scope), buildHashSnapshot(scope, configRoot)).deleted, [second]);
      await service.loadChangedAndUpdate(target);
      assert.ok(transport.commands.some(command => command.startsWith('config load-config-from-files') && !command.includes('--partial')));

    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('частичная загрузка зеркалит проект в воркспейс и обновляет изменённый файл', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-partial-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      const changedModule = path.join(configRoot, 'Documents', 'Заказ', 'Ext', 'ObjectModule.bsl');
      const unchangedModule = path.join(configRoot, 'Documents', 'Заказ', 'Ext', 'ManagerModule.bsl');
      fs.mkdirSync(path.dirname(changedModule), { recursive: true });
      fs.writeFileSync(
        path.join(configRoot, 'Configuration.xml'),
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<MetaDataObject>',
          '<Configuration>',
          '<Properties><Name>Основная</Name><Version>1.0</Version></Properties>',
          '</Configuration>',
          '</MetaDataObject>',
        ].join(''),
        'utf-8'
      );
      fs.writeFileSync(path.join(configRoot, 'Documents', 'Заказ.xml'), '<xml/>', 'utf-8');
      fs.writeFileSync(changedModule, 'Процедура Старая() КонецПроцедуры', 'utf-8');
      fs.writeFileSync(unchangedModule, 'Процедура НеМенялась() КонецПроцедуры', 'utf-8');

      const scopeKey = buildScopeKey('cf', configRoot);
      saveHashCache(tempRoot, buildHashSnapshot(scopeKey, configRoot));
      fs.writeFileSync(changedModule, 'Процедура Новая() КонецПроцедуры', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));

      await service.loadChangedAndUpdate({ kind: 'cf', name: 'Основная', rootPath: configRoot });

      const agentRoot = path.join(tempRoot, '.onecdev', 'agent', '0', 'workspace', 'cf', 'cf');
      // Изменённый модуль скопирован.
      assert.strictEqual(fs.existsSync(path.join(agentRoot, 'Documents', 'Заказ', 'Ext', 'ObjectModule.bsl')), true);
      // Раньше тест требовал, чтобы НЕизменённый модуль отсутствовал в воркспейсе — это и приводило
      // к пустому UnknownError, когда конфигуратору в `--dir` не хватало каркаса конфигурации.
      // Теперь воркспейс зеркалит весь проект, поэтому соседние неизменённые файлы присутствуют.
      assert.strictEqual(fs.existsSync(path.join(agentRoot, 'Documents', 'Заказ', 'Ext', 'ManagerModule.bsl')), true);
      assert.strictEqual(fs.existsSync(path.join(agentRoot, 'Configuration.xml')), true);
      assert.strictEqual(
        fs.readFileSync(path.join(agentRoot, 'Documents', 'Заказ', 'Ext', 'ObjectModule.bsl'), 'utf-8'),
        'Процедура Новая() КонецПроцедуры'
      );

      const loadCommand = transport.commands.find((command) => command.startsWith('config load-config-from-files'));
      assert.ok(loadCommand);
      assert.match(loadCommand, /--partial/);
      assert.match(loadCommand, /--no-check/);
      assert.doesNotMatch(loadCommand, /--extension/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('новые XML-элементы загружает частично через list-file', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-structural-partial-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(path.join(configRoot, 'Catalogs'), { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');
      const scopeKey = buildScopeKey('cf', configRoot);
      saveHashCache(tempRoot, buildHashSnapshot(scopeKey, configRoot));

      fs.writeFileSync(path.join(configRoot, 'Catalogs', 'Новый.xml'), '<xml/>', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));

      await service.loadChangedAndUpdate({ kind: 'cf', name: 'Основная', rootPath: configRoot });

      const loadCommand = transport.commands.find((command) => command.startsWith('config load-config-from-files'));
      assert.ok(loadCommand);
      assert.match(loadCommand, /--partial/);
      assert.match(loadCommand, /--list-file/);
      // На частичной загрузке `--update-config-dump-info` не передаётся: иначе конфигуратор
      // на следующей частичной загрузке падает с пустым UnknownError.
      assert.doesNotMatch(loadCommand, /--update-config-dump-info/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('частичная загрузка восстанавливает каркас в воркспейсе из проекта', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-mirror-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      const changedModule = path.join(configRoot, 'Documents', 'Заказ', 'Forms', 'Форма', 'Ext', 'Form', 'Module.bsl');
      const parentFormXml = path.join(configRoot, 'Documents', 'Заказ', 'Forms', 'Форма.xml');
      const parentObjectXml = path.join(configRoot, 'Documents', 'Заказ.xml');
      fs.mkdirSync(path.dirname(changedModule), { recursive: true });
      fs.writeFileSync(
        path.join(configRoot, 'Configuration.xml'),
        '<?xml version="1.0" encoding="UTF-8"?><MetaDataObject><Configuration><Properties><Name>Основная</Name></Properties></Configuration></MetaDataObject>',
        'utf-8'
      );
      fs.writeFileSync(parentObjectXml, '<xml/>', 'utf-8');
      fs.writeFileSync(parentFormXml, '<xml/>', 'utf-8');
      fs.writeFileSync(changedModule, 'Процедура Старая() КонецПроцедуры', 'utf-8');

      const scopeKey = buildScopeKey('cf', configRoot);
      saveHashCache(tempRoot, buildHashSnapshot(scopeKey, configRoot));
      fs.writeFileSync(changedModule, 'Процедура Новая() КонецПроцедуры', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      await service.loadChangedAndUpdate({ kind: 'cf', name: 'Основная', rootPath: configRoot });

      const agentRoot = path.join(tempRoot, '.onecdev', 'agent', '0', 'workspace', 'cf', 'cf');
      assert.strictEqual(
        fs.existsSync(path.join(agentRoot, 'Configuration.xml')),
        true,
        'воркспейс должен содержать Configuration.xml для контекста частичной загрузки'
      );
      assert.strictEqual(
        fs.existsSync(path.join(agentRoot, 'Documents', 'Заказ.xml')),
        true,
        'воркспейс должен содержать корневой XML объекта формы'
      );
      assert.strictEqual(
        fs.existsSync(path.join(agentRoot, 'Documents', 'Заказ', 'Forms', 'Форма.xml')),
        true,
        'воркспейс должен содержать XML самой формы для модуля формы'
      );
      assert.strictEqual(
        fs.existsSync(path.join(agentRoot, 'Documents', 'Заказ', 'Forms', 'Форма', 'Ext', 'Form', 'Module.bsl')),
        true,
        'актуальный модуль формы должен быть скопирован в воркспейс'
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

});

/**
 * `dumpToDirectory` — issue #1, замена `importPartialFromDatabase` (переименован
 * и обобщён на три режима: `partial`/`update-info`/`full`, план архитектора,
 * раздел «infra/agent»). В отличие от старого метода, НЕ синхронизирует temp с
 * проектом сам — только возвращает `{dir, relativeFiles, dispose()}`, оставляя
 * слияние вызывающей стороне (`RepositoryLockSync`/`RepositoryUnlockSync` через
 * `RepositoryMergePlanner`/`RepositoryMergeApplier`). Одноразовый воркспейс —
 * как и у старого `importPartialFromDatabase`, отдельный от персистентного
 * `ensureWorkspace(buildSessionKey(target), …)`, чтобы не смешивать снимок для
 * частичных ЗАГРУЗОК (файлы→БД) с временной ВЫГРУЗКОЙ (БД→файлы).
 */
suite('AgentOperationService — dumpToDirectory (issue #1)', () => {
  function makeTarget(rootPath: string): { kind: 'cf'; name: string; rootPath: string } {
    return { kind: 'cf', name: 'Основная', rootPath };
  }

  test('mode "full": команда без --list-file/--config-dump-info-only, проект не изменён, dispose удаляет temp-каталог', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-full-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');
      const projectListingBefore = fs.readdirSync(configRoot).sort();

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      const request: ConfigurationDumpRequest = { mode: 'full' };

      const events: OperationProgress[] = [];
      const result = await service.dumpToDirectory(makeTarget(configRoot), request, { onProgress: e => events.push(e) });
      assert.deepStrictEqual(events.map(e => e.percent), [undefined, 42]);

      const dumpCommand = transport.commands.find((command) => command.startsWith('config dump-config-to-files'));
      assert.ok(dumpCommand);
      assert.doesNotMatch(dumpCommand, /--list-file/);
      assert.doesNotMatch(dumpCommand, /--config-dump-info-only/);

      assert.deepStrictEqual(fs.readdirSync(configRoot).sort(), projectListingBefore, 'Проект не должен быть изменён — dumpToDirectory только выгружает во temp.');
      assert.ok(fs.existsSync(result.dir));
      assert.deepStrictEqual(result.relativeFiles, []);

      result.dispose();
      assert.strictEqual(fs.existsSync(result.dir), false, 'dispose() должен удалить временный каталог.');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // Примечание (находка вне объёма задачи): `AgentWorkspaceService.resolveWorkspace`
  // требует непустой `target.extensionName` для ЛЮБОЙ операции с расширением
  // (включая `dumpToDirectory`) и бросает исключение раньше, чем выполнение
  // доходит до `extensionName: target.kind === 'cfe' ? target.extensionName ?? target.name : undefined`
  // в самой команде — правая часть `?? target.name` для `dumpToDirectory`
  // практически недостижима. Тест покрывает единственный реально достижимый
  // случай (`kind==='cfe'` с заданным `extensionName`).
  test('target.kind==="cfe": --extension берётся из target.extensionName', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-cfe-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cfe', 'EVOLC');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      await service.dumpToDirectory(
        { kind: 'cfe', name: 'ЕВОЛК', extensionName: 'EVOLC', rootPath: configRoot },
        { mode: 'full' }
      );
      const dumpCommand = transport.commands.find((command) => command.startsWith('config dump-config-to-files'));
      assert.ok(dumpCommand);
      assert.match(dumpCommand, /--extension=EVOLC/);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('mode "update-info": команда содержит --config-dump-info-only, без --list-file', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-info-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      const request: ConfigurationDumpRequest = { mode: 'update-info' };

      const result = await service.dumpToDirectory(makeTarget(configRoot), request);

      const dumpCommand = transport.commands.find((command) => command.startsWith('config dump-config-to-files'));
      assert.ok(dumpCommand);
      assert.match(dumpCommand, /--config-dump-info-only/);
      assert.doesNotMatch(dumpCommand, /--list-file/);

      result.dispose();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('mode "partial": команда содержит --list-file, указывающий на файл со списком fullNames', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-partial-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      const fullNames = ['Справочник.Товары', 'Документ.Заказ'];
      const request: ConfigurationDumpRequest = { mode: 'partial', fullNames };

      const result = await service.dumpToDirectory(makeTarget(configRoot), request);

      const dumpCommand = transport.commands.find((command) => command.startsWith('config dump-config-to-files'));
      assert.ok(dumpCommand);
      assert.match(dumpCommand, /--list-file/);
      assert.doesNotMatch(dumpCommand, /--config-dump-info-only/);

      const listFileMatch = /--list-file=("[^"]*"|\S+)/.exec(dumpCommand);
      assert.ok(listFileMatch, 'Аргумент --list-file должен присутствовать в команде.');
      // Пути в командах агента задаются относительно его файлового корня
      // `<projectRoot>/.onecdev/agent/0` (AgentWorkspaceService.toAgentPath) —
      // абсолютный путь сломал бы SSH-режим агента.
      const listFilePath = path.join(tempRoot, '.onecdev', 'agent', '0', listFileMatch[1].replace(/^"|"$/g, ''));
      assert.ok(fs.existsSync(listFilePath), `Файл списка объектов должен существовать: ${listFilePath}`);
      const listContent = fs.readFileSync(listFilePath, 'utf-8');
      fullNames.forEach((fullName) => assert.ok(listContent.includes(fullName), `Список должен содержать "${fullName}".`));

      result.dispose();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('одноразовый воркспейс: два последовательных вызова используют разные временные каталоги', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-oneoff-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');

      const transport = new FakeTransport();
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));
      const target = makeTarget(configRoot);

      const first = await service.dumpToDirectory(target, { mode: 'full' });
      const second = await service.dumpToDirectory(target, { mode: 'full' });

      assert.notStrictEqual(path.resolve(first.dir), path.resolve(second.dir));
      first.dispose();
      second.dispose();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('ошибка агента при dump-config-to-files приводит к отключению ИБ и отклонению промиса', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-agent-dump-error-'));
    try {
      const configRoot = path.join(tempRoot, 'src', 'cf');
      fs.mkdirSync(configRoot, { recursive: true });
      fs.writeFileSync(path.join(configRoot, 'Configuration.xml'), '<MetaDataObject/>', 'utf-8');

      const transport = new FakeTransport(undefined, (command) =>
        command.startsWith('config dump-config-to-files') ? new Error('Конфигуратор недоступен') : undefined
      );
      const service = new AgentOperationService(tempRoot, new FakeTransportFactory(transport));

      await assert.rejects(
        service.dumpToDirectory(makeTarget(configRoot), { mode: 'full' }),
        /Конфигуратор недоступен/
      );

      assert.strictEqual(service.isInfoBaseConnected(), false);
      assert.ok(transport.commands.includes('common disconnect-ib'), 'После ошибки операция должна отключить ИБ.');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

/**
 * `collectAllRelativeFiles` — во всех сценариях `dumpToDirectory` выше временный
 * каталог выгрузки пуст (`FakeTransport` не пишет реальные файлы), поэтому тело
 * рекурсивного обхода (вложенные каталоги, файлы) там ни разу не выполняется.
 * Юнит-тест на реальной временной структуре каталогов — по контракту
 * (`export function`, часть `infra/agent`).
 */
suite('collectAllRelativeFiles (issue #1)', () => {
  test('обходит вложенные каталоги и возвращает относительные пути всех файлов', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-collect-all-relative-'));
    try {
      fs.writeFileSync(path.join(tempRoot, 'Configuration.xml'), '', 'utf-8');
      fs.mkdirSync(path.join(tempRoot, 'Catalogs', 'Товары', 'Ext'), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, 'Catalogs', 'Товары.xml'), '', 'utf-8');
      fs.writeFileSync(path.join(tempRoot, 'Catalogs', 'Товары', 'Ext', 'ObjectModule.bsl'), '', 'utf-8');

      const result = collectAllRelativeFiles(tempRoot);

      assert.deepStrictEqual(result.sort(), [
        path.join('Catalogs', 'Товары.xml'),
        path.join('Catalogs', 'Товары', 'Ext', 'ObjectModule.bsl'),
        'Configuration.xml',
      ].sort());
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('несуществующий каталог → пустой список без ошибки', () => {
    const missingDir = path.join(os.tmpdir(), 'v8-collect-all-relative-does-not-exist');
    assert.deepStrictEqual(collectAllRelativeFiles(missingDir), []);
  });
});
