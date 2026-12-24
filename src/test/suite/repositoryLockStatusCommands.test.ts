import type { OperationProgress } from '../../domain/OperationProgress';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationOperationGuard } from '../../infra/process/ConfigurationOperationGuard';
import type { RepositoryLockStatusSyncResult } from '../../infra/repository/RepositoryLockStatusService';
import type { RepositoryTarget } from '../../infra/repository/RepositoryService';
import type { CommandServices } from '../../ui/commands/_shared';
import {
  describeLockStatusResult,
  logLockStatusResult,
  refreshRepositoryLockStatuses,
  registerRepositoryLockStatusCommands,
  type RepositoryLockStatusNotifier,
  type RepositoryLockStatusServices,
} from '../../ui/commands/repository/RepositoryLockStatusCommands';
import { RepositoryLockStatusPolling } from '../../ui/commands/repository/RepositoryLockStatusPolling';
import type { MetadataTreeProvider } from '../../ui/tree/MetadataTreeProvider';
import {
  createLockWorkspace,
  PARTIAL_LOCKS_ROOT,
  scenarioFixturePath,
  lockFixturePath,
  readRun,
  readTcpExchange,
  requestVersion,
  startTcpReplayServer,
  tcpRequestBody,
  writeFileShiftingMtime,
  type LockWorkspace,
  type LoopbackServer,
} from './support/repositoryLockFixtures';

/**
 * Команда «Обновить статусы захватов» и автообновление при старте (issue #6): реальный
 * RepositoryService над копией example/2.21; дерево и панель действий — счётчики вызовов,
 * уведомления — шпион notifier (обёртка над vscode.window в тестах не участвует).
 */

const ROOT = path.resolve(__dirname, '../../..');
const TARGET: RepositoryTarget = { configRoot: '/x', configKind: 'cf', displayName: 'ТорговыйУчет' };

interface Spy extends RepositoryLockStatusNotifier {
  readonly messages: { level: string; message: string }[];
}

function spyNotifier(): Spy {
  const messages: { level: string; message: string }[] = [];
  return {
    messages,
    info: (message) => messages.push({ level: 'info', message }),
    warning: (message) => messages.push({ level: 'warning', message }),
    error: (message) => messages.push({ level: 'error', message }),
  };
}

interface Harness {
  ws: LockWorkspace;
  services: RepositoryLockStatusServices;
  log: string[];
  readonly refreshes: number;
}

function harnessFor(ws: LockWorkspace, roots: string[] = [ws.configRoot]): Harness {
  const log: string[] = [];
  let refreshes = 0;
  const services: RepositoryLockStatusServices = {
    repositoryService: ws.service,
    // Дерево и панель действий — только счётчики обновлений; список целей — настоящий корень копии.
    treeProvider: {
      getEntries: () => roots.map((rootPath) => ({ rootPath, kind: 'cf' })),
      refresh: () => { refreshes += 1; },
    } as unknown as MetadataTreeProvider,
    refreshActionsView: () => undefined,
    outputChannel: { appendLine: (line: string) => log.push(line) } as unknown as vscode.OutputChannel,
  };
  return { ws, services, log, get refreshes() { return refreshes; } };
}

suite('RepositoryLockStatusCommands — описание исхода (issue #6)', () => {
  test('synced: счётчики, вне проекта и неподтверждённые', () => {
    const result: RepositoryLockStatusSyncResult = { status: 'synced', foreign: 5, own: 3, unmatched: 2, changed: ['a'], ownElsewhere: ['Справочник.А'], confirmedOwnElsewhere: [], unconfirmed: ['Справочник.Б'], released: [], acquiredElsewhere: [] };
    const described = describeLockStatusResult(TARGET, result);
    assert.strictEqual(described.level, 'info');
    for (const part of ['ТорговыйУчет', 'чужих — 5', 'своих — 3', 'не найдено в выгрузке — 2', 'вне проекта — 1', 'не подтверждено сервером — 1']) {
      assert.ok(described.message.includes(part), `${part} в «${described.message}»`);
    }
    const plain = describeLockStatusResult(TARGET, { ...result, unmatched: 0, ownElsewhere: [], confirmedOwnElsewhere: [], unconfirmed: [] }).message;
    assert.ok(!plain.includes('не найдено') && !plain.includes('вне проекта') && !plain.includes('не подтверждено'), plain);
  });

  test('logLockStatusResult: описание и подробности synced — в журнал, возвращает описание (issue #106)', () => {
    const log: string[] = [];
    const services = { outputChannel: { appendLine: (line: string) => log.push(line) } as unknown as vscode.OutputChannel };
    const result: RepositoryLockStatusSyncResult = { status: 'synced', foreign: 1, own: 2, unmatched: 0, changed: [], ownElsewhere: ['Справочник.А'], confirmedOwnElsewhere: [], unconfirmed: ['Справочник.Б'], released: [], acquiredElsewhere: [] };
    const described = logLockStatusResult(services, TARGET, result);
    assert.deepStrictEqual(described, describeLockStatusResult(TARGET, result));
    assert.strictEqual(log.length, 3);
    assert.strictEqual(log[0], `[repository][locks] ${described.message}`);
    assert.ok(log[1].includes('вне проекта') && log[1].includes('Справочник.А'));
    assert.ok(log[2].includes('[warn]') && log[2].includes('Справочник.Б'));
    assert.strictEqual(logLockStatusResult(services, TARGET, { status: 'stale' }).level, 'warning');
    assert.strictEqual(log.length, 4);
  });

  test('not-connected и stale — предупреждения', () => {
    assert.deepStrictEqual(describeLockStatusResult(TARGET, { status: 'not-connected' }).level, 'warning');
    const stale = describeLockStatusResult(TARGET, { status: 'stale' });
    assert.strictEqual(stale.level, 'warning');
    assert.match(stale.message, /повторите/);
  });

  const codes: Extract<RepositoryLockStatusSyncResult, { status: 'failed' }>['code'][] = [
    'not-found', 'unavailable', 'unsupported-format', 'corrupted', 'invalid-address', 'timeout', 'tls', 'protocol',
    'too-large', 'auth-failed', 'server-error', 'version-mismatch', 'no-dump-info', 'unknown',
  ];
  for (const code of codes) {
    test(`failed/${code} — ошибка с причиной`, () => {
      const described = describeLockStatusResult(TARGET, { status: 'failed', code, reason: `причина ${code}` });
      assert.strictEqual(described.level, 'error');
      assert.ok(described.message.includes('ТорговыйУчет') && described.message.includes(`причина ${code}`), described.message);
    });
  }
});

suite('RepositoryLockStatusCommands — обновление и автообновление (issue #6)', () => {
  const disposables: { dispose(): unknown }[] = [];
  const servers: LoopbackServer[] = [];
  const run = readRun('8.5.1');

  teardown(async () => {
    disposables.splice(0).forEach((item) => item.dispose());
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function fileHarness(repoUser = 'Admin'): Promise<Harness> {
    const ws = await createLockWorkspace({ repoPath: lockFixturePath('8.5.1'), repoUser, repoPassword: '' });
    disposables.push(ws);
    return harnessFor(ws);
  }

  async function networkHarness(repoPassword: string): Promise<Harness> {
    const ok = readTcpExchange('8.5.1', 'statistic-petrov').server;
    const server = await startTcpReplayServer(ok, (client) =>
      (requestVersion(tcpRequestBody(client)) !== run.platform ? readTcpExchange('8.5.1', 'version-mismatch').server
        : repoPassword === '123' ? ok : readTcpExchange('8.5.1', 'auth-failed').server));
    servers.push(server);
    const ws = await createLockWorkspace({ repoPath: `tcp://127.0.0.1:${String(server.port)}/${run.alias}`, repoUser: 'Petrov', repoPassword });
    disposables.push(ws);
    return harnessFor(ws);
  }

  async function databaseHarness(initialDatabase: string): Promise<{ harness: Harness; database: string }> {
    const harness = await fileHarness();
    const directory = path.join(harness.ws.workspaceRoot, 'depot');
    fs.mkdirSync(directory);
    const database = path.join(directory, '1cv8ddb.1CD');
    fs.copyFileSync(initialDatabase, database);
    await harness.ws.service.saveBinding(harness.ws.target, { repoPath: directory, repoUser: 'Admin', repoPassword: '' });
    return { harness, database };
  }

  function syncDriver(mode: 'фоновая' | 'ручная', harness: Harness): { sync: () => Promise<void>; warnings: () => string[] } {
    const notifier = spyNotifier();
    if (mode === 'ручная') {
      return {
        sync: () => refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier),
        warnings: () => notifier.messages.filter(({ level }) => level === 'warning').map(({ message }) => message),
      };
    }
    const notifications: string[] = [];
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, (message) => notifications.push(message), () => time);
    disposables.push(polling);
    return {
      sync: async () => {
        await polling.poll();
        time += 30_000;
      },
      warnings: () => notifications,
    };
  }

  const rootNode = (harness: Harness): { nodeKind: string; label: string; xmlPath: string } =>
    ({ nodeKind: 'configuration', label: 'ТорговыйУчет', xmlPath: path.join(harness.ws.configRoot, 'Configuration.xml') });

  test('файловая цель по узлу: info, дерево обновлено один раз; повтор без изменений — без обновления', async () => {
    const harness = await fileHarness();
    const notifier = spyNotifier();
    harness.services.setTreeProcessingState = () => undefined;
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['info']);
    assert.strictEqual(harness.refreshes, 1);
    assert.ok(harness.log.some((line) => line.includes('[repository][locks]') && line.includes('вне проекта')));
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    assert.strictEqual(harness.refreshes, 1);
  });

  test('#281: ручная сверка повторно предлагает продолжить все захваты, фоновая — только при изменении списка', async () => {
    const harness = await fileHarness();
    const offered: string[] = [];
    const continued: RepositoryTarget[] = [];
    const offer = (message: string, action: { label: string; run: () => void }): void => {
      assert.match(message, /вне проекта — 3/);
      assert.strictEqual(action.label, 'Продолжить редактирование для всех');
      offered.push(message);
      action.run();
    };
    const resume = (target: RepositoryTarget): void => { continued.push(target); };
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, () => undefined, () => time, { offer, resume });
    disposables.push(polling);
    await polling.poll();
    time += 30_000;
    await polling.poll();
    assert.strictEqual(offered.length, 1);
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier(), { offer, resume });
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier(), { offer, resume });
    assert.strictEqual(offered.length, 3);
    assert.deepStrictEqual(continued.map((target) => target.configRoot), Array(3).fill(harness.ws.configRoot));
    const state = harness.ws.service.lockState;
    const members = state.getOwnLocksOutsideProject(harness.ws.target);
    state.applyLock(harness.ws.target, { anchor: members[0], members });
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier(), { offer, resume });
    assert.strictEqual(offered.length, 3);

    state.applyUnlock(harness.ws.target, { anchor: members[0], members, recursive: false, isRoot: false });
    time += 30_000;
    await polling.poll();
    assert.strictEqual(offered.length, 4);
  });

  test('#281: фоновая сверка предлагает захваты после подтверждения того же списка', async () => {
    const { ws, services } = await fileHarness();
    const dumpInfo = path.join(ws.configRoot, 'ConfigDumpInfo.xml');
    const original = fs.readFileSync(dumpInfo, 'utf8');
    const originalResult = await ws.service.lockStatus.syncTarget(ws.target);
    assert.ok(originalResult.status === 'synced');
    const unmarked = originalResult.confirmedOwnElsewhere[0];
    ws.service.lockState.recordUnmarkedLocks(ws.target, [unmarked]);
    fs.writeFileSync(dumpInfo, original.replace(/ id="[^"]+"/g, ''));
    const offered: string[] = [];
    let time = 0;
    const polling = new RepositoryLockStatusPolling(services, () => true, () => undefined, () => time, {
      offer: (message) => { offered.push(message); },
      resume: () => undefined,
    });
    disposables.push(polling);
    await polling.poll();
    assert.deepStrictEqual(offered, []);
    assert.deepStrictEqual(ws.service.lockState.getOwnLocksOutsideProject(ws.target).sort(), [...originalResult.ownElsewhere].sort());
    fs.writeFileSync(dumpInfo, original);
    time += 30_000;
    await polling.poll();
    assert.strictEqual(offered.length, 1);
    assert.match(offered[0], /вне проекта — 2/);
  });

  test('неподтверждённый локальный захват — предупреждение в логе', async () => {
    const harness = await fileHarness();
    const unknown = 'Справочник.ЛокальныйОбъект';
    harness.ws.service.lockState.applyLock(harness.ws.target, { anchor: unknown, members: [unknown] });
    const dumpInfo = path.join(harness.ws.configRoot, 'ConfigDumpInfo.xml');
    fs.writeFileSync(dumpInfo, fs.readFileSync(dumpInfo, 'utf-8').replace(/ id="[^"]+"/g, ''));
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier());
    assert.ok(harness.log.some((line) => line.includes('не подтверждены сервером') && line.includes(unknown)));
    assert.strictEqual(harness.refreshes, 1);
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier());
    assert.strictEqual(harness.refreshes, 1);
  });

  test('сетевая цель (loopback): info', async () => {
    const harness = await networkHarness('123');
    const notifier = spyNotifier();
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['info']);
  });

  test('сетевой отказ аутентификации: error с подсказкой про пароль', async () => {
    const harness = await networkHarness('wrong');
    const notifier = spyNotifier();
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    assert.strictEqual(notifier.messages.length, 1);
    assert.strictEqual(notifier.messages[0].level, 'error');
    assert.match(notifier.messages[0].message, /Подключить к хранилищу/);
  });

  test('узел вне конфигурации — error', async () => {
    const harness = await fileHarness();
    const notifier = spyNotifier();
    await refreshRepositoryLockStatuses({ nodeKind: 'configuration', label: 'x' }, harness.services, notifier);
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['error']);
  });

  test('без узла — все подключённые цели; нет подключённых — предупреждение', async () => {
    const harness = await fileHarness();
    const notifier = spyNotifier();
    await refreshRepositoryLockStatuses(undefined, harness.services, notifier);
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['info']);
    harness.ws.service.setConnected(harness.ws.target, false);
    await refreshRepositoryLockStatuses(undefined, harness.services, notifier);
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['info', 'warning']);
  });

  test('#282 — ручная сверка показывает номер каждой подключённой цели', async () => {
    const { ws } = await fileHarness();
    const secondRoot = path.join(ws.workspaceRoot, 'additional', 'cf');
    fs.cpSync(ws.configRoot, secondRoot, { recursive: true });
    const harness = harnessFor(ws, [ws.configRoot, secondRoot]);
    const events: OperationProgress[] = [];
    await refreshRepositoryLockStatuses(undefined, harness.services, spyNotifier(), undefined, event => events.push(event));
    assert.deepStrictEqual(events.map(event => event.targets), [{ done: 0, total: 2 }, { done: 1, total: 2 }]);
    assert.ok(events.every(event => event.target === ws.target.displayName));
  });

  test('успешный фоновый опрос обновляет дерево без записей в журнал', async () => {
    const harness = await fileHarness();
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, () => undefined, () => time);
    disposables.push(polling);
    await polling.poll();
    assert.strictEqual(harness.refreshes, 1);
    assert.deepStrictEqual(harness.log, []);
    time += 30_000;
    await polling.poll();
    assert.strictEqual(harness.refreshes, 1);
    assert.deepStrictEqual(harness.log, []);
  });

  test('смена снимка 1CD снимает свой захват и сообщает только о потере локального захвата', async () => {
    const harness = await fileHarness();
    const { ws } = harness;
    const directory = path.join(ws.workspaceRoot, 'depot');
    fs.mkdirSync(directory);
    const database = path.join(directory, '1cv8ddb.1CD');
    fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
    await ws.service.saveBinding(ws.target, { repoPath: directory, repoUser: 'Admin', repoPassword: '' });
    const lost = 'Справочник.Контрагенты';
    ws.service.lockState.applyLock(ws.target, { anchor: lost, members: [lost], mode: 'object' });
    let time = 0;
    const notifications: string[] = [];
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, (message) => notifications.push(message), () => time);
    await polling.poll();
    assert.strictEqual(ws.service.getLockInfo(ws.target, lost).state, 'own');
    assert.deepStrictEqual(notifications, []);

    fs.copyFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', '1cv8ddb.1CD'), database);
    time = 5_000;
    await Promise.all([polling.poll(true), polling.poll(true)]);
    assert.strictEqual(ws.service.getLockInfo(ws.target, lost).state, 'free');
    assert.strictEqual(ws.service.getLockInfo(ws.target, 'Справочник.ПричиныВозврата').state, 'own-elsewhere');
    const foreign = ws.service.getLockInfo(ws.target, 'Справочник.РолиКонтактныхЛиц');
    assert.ok(foreign.state === 'foreign');
    assert.strictEqual(foreign.user, 'Petrov');
    assert.strictEqual(notifications.length, 1);
    assert.match(notifications[0], /Потерян локальный захват/);
    assert.doesNotMatch(notifications[0], /Захвачено вне проекта/);
    assert.doesNotMatch(notifications[0], /журнал/);
    assert.deepStrictEqual(harness.log, []);
    time += 30_000;
    await polling.poll();
    assert.strictEqual(notifications.length, 1);

    polling.dispose();
    fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
    time += 30_000;
    await polling.poll();
    assert.strictEqual(ws.service.getLockInfo(ws.target, lost).state, 'free');
  });

  test('ручная сверка при потере своего захвата и новом чужом предупреждает только о потере своего', async () => {
    const { harness, database } = await databaseHarness(lockFixturePath('8.5.1', '1cv8ddb.1CD'));
    const { ws } = harness;
    const lost = 'Справочник.Контрагенты';
    ws.service.lockState.applyLock(ws.target, { anchor: lost, members: [lost], mode: 'object' });
    const notifier = spyNotifier();
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    assert.strictEqual(ws.service.getLockInfo(ws.target, lost).state, 'own');

    fs.copyFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', '1cv8ddb.1CD'), database);
    const logBefore = harness.log.length;
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
    const warnings = notifier.messages.filter(({ level }) => level === 'warning');
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0].message, /Потерян локальный захват/);
    assert.doesNotMatch(warnings[0].message, /Захвачено вне проекта/);
    assert.strictEqual(ws.service.getLockInfo(ws.target, lost).state, 'free');
    assert.ok(harness.log.slice(logBefore).some((line) => line.includes('Потерян локальный захват') && line.includes(lost)));
    assert.ok(!harness.log.slice(logBefore).some((line) => line.includes('Захвачено вне проекта')));
  });

  for (const mode of ['фоновая', 'ручная'] as const) {
    test(`${mode} сверка: появление и освобождение чужих захватов обновляют дерево без уведомлений и записей журнала`, async () => {
      const { harness, database } = await databaseHarness(lockFixturePath('8.5.1', '1cv8ddb.1CD'));
      const { ws } = harness;
      const driver = syncDriver(mode, harness);
      await driver.sync();
      assert.strictEqual(harness.refreshes, 1);
      assert.strictEqual(ws.service.getLockInfo(ws.target, 'Справочник.Банки').state, 'foreign');

      fs.copyFileSync(scenarioFixturePath(PARTIAL_LOCKS_ROOT, '8.5.1', '1cv8ddb.1CD'), database);
      let logBefore = harness.log.length;
      await driver.sync();
      assert.strictEqual(ws.service.getLockInfo(ws.target, 'Справочник.Банки').state, 'free');
      const appeared = ws.service.getLockInfo(ws.target, 'Справочник.РолиКонтактныхЛиц');
      assert.ok(appeared.state === 'foreign' && appeared.user === 'Petrov');
      assert.strictEqual(harness.refreshes, 2);
      assert.deepStrictEqual(driver.warnings(), []);
      assert.ok(!harness.log.slice(logBefore).some((line) => line.includes('Захвачено вне проекта')
        || line.includes('Справочник.РолиКонтактныхЛиц (Petrov)')));

      fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
      logBefore = harness.log.length;
      await driver.sync();
      assert.strictEqual(ws.service.getLockInfo(ws.target, 'Справочник.РолиКонтактныхЛиц').state, 'free');
      const returned = ws.service.getLockInfo(ws.target, 'Справочник.Банки');
      assert.ok(returned.state === 'foreign' && returned.user === 'Petrov');
      assert.strictEqual(harness.refreshes, 3);
      assert.deepStrictEqual(driver.warnings(), []);
      assert.ok(!harness.log.slice(logBefore).some((line) => line.includes('Захвачено вне проекта')
        || line.includes('Справочник.Банки (Petrov)')));
    });

    test(`${mode} сверка: смена владельца чужого захвата обновляет дерево без уведомлений и записей журнала`, async () => {
      const { harness } = await databaseHarness(lockFixturePath('8.5.1', '1cv8ddb.1CD'));
      const { ws } = harness;
      const unit = 'Справочник.Банки';
      const driver = syncDriver(mode, harness);
      await driver.sync();
      const initial = ws.service.getLockInfo(ws.target, unit);
      assert.ok(initial.state === 'foreign' && initial.user === 'Petrov');

      ws.service.lockState.applyLockRefusals(ws.target, [{ fullName: unit, user: 'Ivanov' }], '2026-09-27T13:00:00');
      const refused = ws.service.getLockInfo(ws.target, unit);
      assert.ok(refused.state === 'foreign' && refused.user === 'Ivanov');
      const logBefore = harness.log.length;
      await driver.sync();
      const updated = ws.service.getLockInfo(ws.target, unit);
      assert.ok(updated.state === 'foreign' && updated.user === 'Petrov');
      assert.strictEqual(harness.refreshes, 2);
      assert.deepStrictEqual(driver.warnings(), []);
      assert.ok(!harness.log.slice(logBefore).some((line) => line.includes('Захвачено вне проекта')
        || line.includes(`${unit} (Petrov)`)));
    });
  }

  for (const mode of ['фоновая', 'ручная', 'сначала фоновая', 'сначала ручная'] as const) {
    test(`групповое уведомление о потере захватов: ${mode} сверка`, async () => {
      const harness = await fileHarness();
      const { ws } = harness;
      const units = ['Справочник.Банки', 'Справочник.Номенклатура'];
      for (const unit of units) {
        ws.service.lockState.applyLock(ws.target, { anchor: unit, members: [unit], mode: 'object' });
      }
      const notifier = spyNotifier();
      if (mode === 'ручная') {
        await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
      } else {
        const polling = new RepositoryLockStatusPolling(harness.services, () => true, notifier.warning);
        disposables.push(polling);
        const manual = mode === 'сначала ручная'
          ? refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier)
          : undefined;
        const background = polling.poll();
        if (mode === 'сначала фоновая') {
          await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
        }
        await Promise.all([background, manual]);
      }
      const warnings = notifier.messages.filter(({ level }) => level === 'warning');
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0].message, /Потерян локальный захват.*2 ед\./);
      assert.strictEqual(harness.refreshes, 1);
      if (mode === 'ручная' || mode === 'сначала ручная') {
        assert.match(warnings[0].message, /Подробности в журнале/);
      } else {
        assert.doesNotMatch(warnings[0].message, /журнал/);
      }
      if (mode !== 'фоновая') {
        assert.ok(harness.log.some((line) => line.includes('Потерян локальный захват')
          && units.every((unit) => line.includes(unit))));
      } else {
        assert.deepStrictEqual(harness.log, []);
      }
    });
  }

  test('временная недоступность сохраняет статус и удлиняет интервал, успешный опрос сбрасывает паузу', async () => {
    const harness = await fileHarness();
    const { ws } = harness;
    const directory = path.join(ws.workspaceRoot, 'depot');
    fs.mkdirSync(directory);
    const database = path.join(directory, '1cv8ddb.1CD');
    const captured = lockFixturePath('8.5.1', '1cv8ddb.1CD');
    fs.copyFileSync(captured, database);
    await ws.service.saveBinding(ws.target, { repoPath: directory, repoUser: 'Admin', repoPassword: '' });
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, spyNotifier().warning, () => time);
    await polling.poll();
    const banks = 'Справочник.Банки';
    assert.strictEqual(ws.service.getLockInfo(ws.target, banks).state, 'foreign');

    fs.unlinkSync(database);
    time = 30_000;
    await polling.poll();
    assert.strictEqual(ws.service.getLockInfo(ws.target, banks).state, 'foreign');
    const afterFailure = harness.log.length;
    time = 35_000;
    await polling.poll(true);
    assert.strictEqual(harness.log.length, afterFailure);

    assert.strictEqual(afterFailure, 1);
    for (time of [90_000, 210_000]) {
      await polling.poll();
      assert.strictEqual(harness.log.length, afterFailure);
    }

    fs.copyFileSync(captured, database);
    const dumpInfo = path.join(ws.configRoot, 'ConfigDumpInfo.xml');
    fs.renameSync(dumpInfo, dumpInfo + '.bak');
    time = 450_000;
    await polling.poll();
    assert.strictEqual(harness.log.length, afterFailure + 1);
    assert.match(harness.log[harness.log.length - 1] ?? '', /Нет ConfigDumpInfo.xml/);
    fs.renameSync(dumpInfo + '.bak', dumpInfo);
    time = 750_000;
    await polling.poll();
    assert.strictEqual(harness.log.length, afterFailure + 1);

    fs.unlinkSync(database);
    time += 5_000;
    await polling.poll(true);
    assert.strictEqual(harness.log[harness.log.length - 1], harness.log[0]);
    assert.strictEqual(harness.log.length, afterFailure + 2);

    ws.service.setConnected(ws.target, false);
    await polling.poll();
    ws.service.setConnected(ws.target, true);
    await polling.poll();
    assert.strictEqual(harness.log.length, afterFailure + 3);
  });

  test('во время импорта фон молчит, ручная команда называет операцию, а после импорта фон обновляет статусы', async () => {
    const guard = new ConfigurationOperationGuard();
    const ws = await createLockWorkspace(
      { repoPath: lockFixturePath('8.5.1'), repoUser: 'Admin', repoPassword: '' },
      { operationGuard: guard },
    );
    disposables.push(ws);
    const harness = harnessFor(ws);
    const notifier = spyNotifier();
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, notifier.warning, () => time);
    disposables.push(polling);
    const inFlight = polling.poll();
    const held = guard.tryAcquire('Импорт конфигураций');
    assert.ok(held);
    try {
      await inFlight;
      for (time of [0, 30_000, 60_000, 90_000]) {
        await polling.poll();
        assert.strictEqual(harness.refreshes, 0);
        assert.deepStrictEqual(harness.log, []);
      }
      await refreshRepositoryLockStatuses(rootNode(harness), harness.services, notifier);
      assert.deepStrictEqual(notifier.messages.map(({ level }) => level), ['warning']);
      assert.match(notifier.messages[0].message, /Импорт конфигураций/);
      assert.strictEqual(harness.log.length, 1);
    } finally {
      held.release();
    }
    time += 5_000;
    await polling.poll();
    assert.strictEqual(harness.refreshes, 1);
    assert.strictEqual(harness.log.length, 1);
    assert.strictEqual(ws.service.getLockInfo(ws.target, 'Справочник.Банки').state, 'foreign');
  });

  test('ручная успешная сверка сбрасывает фоновую паузу после ошибки', async () => {
    const harness = await fileHarness();
    const { ws } = harness;
    const directory = path.join(ws.workspaceRoot, 'depot');
    fs.mkdirSync(directory);
    await ws.service.saveBinding(ws.target, { repoPath: directory, repoUser: 'Admin', repoPassword: '' });
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, spyNotifier().warning, () => time);
    disposables.push(polling);
    await polling.poll();
    const database = path.join(directory, '1cv8ddb.1CD');
    fs.copyFileSync(lockFixturePath('8.5.1', '1cv8ddb.1CD'), database);
    time = 5_000;
    await refreshRepositoryLockStatuses(rootNode(harness), harness.services, spyNotifier());
    const afterManual = harness.log.length;
    fs.unlinkSync(database);
    time = 10_000;
    await polling.poll(true);
    assert.strictEqual(harness.log.length, afterManual + 1);
    assert.strictEqual(harness.log[harness.log.length - 1], harness.log[0]);
  });

  test('возврат фокуса во время обычного прохода проверяет цель, пропущенную этим проходом', async () => {
    const { ws } = await fileHarness();
    const roots = [ws.configRoot];
    const harness = harnessFor(ws, roots);
    let time = 0;
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, spyNotifier().warning, () => time);
    disposables.push(polling);
    await polling.poll();
    const secondRoot = path.join(ws.workspaceRoot, 'additional', 'cf');
    fs.cpSync(ws.configRoot, secondRoot, { recursive: true });
    roots.push(secondRoot);
    time = 5_000;
    const synced: string[] = [];
    disposables.push(ws.service.lockStatus.onDidSync((target) => synced.push(target.configRoot)));
    await Promise.all([polling.poll(), polling.poll(true)]);
    assert.deepStrictEqual(synced, [secondRoot, ws.configRoot]);
    assert.deepStrictEqual(harness.log, []);
  });

  test('остановка фонового опроса пропускает обновление дерева из текущего запроса', async () => {
    const harness = await fileHarness();
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, spyNotifier().warning);
    const running = polling.poll();
    polling.dispose();
    harness.ws.service.lockStatus.dispose();
    await running;
    assert.strictEqual(harness.refreshes, 0);
    assert.deepStrictEqual(harness.log, []);
  });

  test('автообновление: ошибки только в лог', async () => {
    const harness = await networkHarness('wrong');
    await new RepositoryLockStatusPolling(harness.services, () => true, () => undefined).poll();
    assert.ok(harness.log.some((line) => line.includes('[repository][locks]') && line.includes('Подключить к хранилищу')));
    assert.strictEqual(harness.refreshes, 0);
  });

  test('автообновление в недоверенной рабочей области не обращается к хранилищу', async () => {
    const harness = await networkHarness('123');
    await new RepositoryLockStatusPolling(harness.services, () => false, () => undefined).poll();
    assert.strictEqual(servers[0].requests.length, 0);
  });

  test('автообновление не отклоняется при повреждённом env.json', async () => {
    const harness = await fileHarness();
    writeFileShiftingMtime(harness.ws.service.getEnvJsonPath(), '{ битый');
    const polling = new RepositoryLockStatusPolling(harness.services, () => true, () => undefined);
    disposables.push(polling);
    await polling.poll();
    await polling.poll();
    assert.strictEqual(harness.log.length, 1);
    assert.ok(harness.log[0].includes('[repository][locks]') && harness.log[0].includes('env.json повреждён'));
  });

  test('регистрация: команда выполняется через vscode.commands и объявлена в package.json', async () => {
    const harness = await fileHarness();
    const notifier = spyNotifier();
    const context = { subscriptions: [] as { dispose(): unknown }[] } as unknown as vscode.ExtensionContext;
    registerRepositoryLockStatusCommands(context, harness.services as unknown as CommandServices, notifier);
    disposables.push(...context.subscriptions);
    assert.ok((await vscode.commands.getCommands(true)).includes('onecdev.repository.refreshLocks'));
    await vscode.commands.executeCommand('onecdev.repository.refreshLocks', rootNode(harness));
    assert.deepStrictEqual(notifier.messages.map((item) => item.level), ['info']);
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as { contributes: { commands: { command: string; title: string; icon?: string }[] } };
    assert.deepStrictEqual(
      manifest.contributes.commands.find((item) => item.command === 'onecdev.repository.refreshLocks'),
      { command: 'onecdev.repository.refreshLocks', title: 'Обновить статусы захватов', icon: '$(refresh)' }
    );
  });
});
