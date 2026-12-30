import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getRepositoryObjectsDir } from '../../infra/repository/RepositoryTempCleanup';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';
import { getRootLockName } from '../../infra/repository/RepositoryObjectNames';
import { runRepositoryUnlockFlow } from '../../ui/commands/repository/RepositoryUnlockSync';
import { registerInitializeProjectCommand } from '../../ui/commands/project/InitializeProjectCommand';
import { registerExtensionCommands, type ExtensionCommandsDeps } from '../../ui/commands/ext/ExtensionCommands';
import { registerRepositoryCommands } from '../../ui/commands/repository/RepositoryCommands';
import type { CommandServices } from '../../ui/commands/_shared';
import type { RepositoryFileSyncDeps } from '../../ui/commands/repository/RepositoryFileSyncShared';
import type { RepositoryBindDeps } from '../../ui/commands/repository/RepositoryBindFlow';
import type { RepositoryDatabaseSyncDeps } from '../../ui/commands/repository/RepositoryDatabaseSync';
import { BIND_LOCKS_ROOT, scenarioFixturePath } from './support/repositoryLockFixtures';
import { snapshotTree } from './support/fsSnapshot';
import { installFsFaults } from './support/scenario/FsFaults';
import { createRepositoryScenarioStand, type RepositoryScenarioStand } from './support/scenario/RepositoryScenarioStand';
import { runScenario } from './support/scenario/ScenarioRunner';

/**
 * Первый сценарный тест (issue #109, уровень 2): цепочка действий пользователя
 * хранилища на одном временном стенде из реальной выгрузки `example/2.20/src/cf`.
 *
 * Шаги идут через настоящие команды и потоки (`initializeProject`,
 * `importConfigurations`, `repository.connect/lock/unlock/commit`), а внешние
 * системы подменены управляемо: процесс Конфигуратора, выгрузка, диалоги и формы.
 * После каждого шага проверяется файловое состояние проекта, `state.json`,
 * снимки, хеш-кэш, журнал, уведомления, обновление дерева и окна сравнения.
 * Отдельные сценарии ниже подставляют сбои: ненулевой код Конфигуратора,
 * неполную/сбойную выгрузку, EPERM/EBUSY на записи файла и удалении снимка.
 */

const FORM = 'Справочник.ПричиныВозврата.Форма.ФормаЭлемента';
const FORM_ITEM = 'Справочник.Контрагенты.Форма.ФормаЭлемента';
const FORM_LIST = 'Справочник.Контрагенты.Форма.ФормаСписка';
const CATALOG = 'Справочник.ПричиныВозврата';
const FORM_REL = 'Catalogs/ПричиныВозврата/Forms/ФормаЭлемента/Ext/Form/Module.bsl';
const CATALOG_REL = 'Catalogs/ПричиныВозврата/Ext/ObjectModule.bsl';

const sortRu = (names: readonly string[]): string[] => [...names].sort((left, right) => left.localeCompare(right, 'ru'));

function resolveValueQuickPick(items: readonly vscode.QuickPickItem[], value: boolean): vscode.QuickPickItem | undefined {
  return items.find((item) => (item as { value?: unknown }).value === value);
}

function closedQuickPick(items: readonly vscode.QuickPickItem[]): vscode.QuickPickItem | undefined {
  return items.find((item) => (item as { value?: unknown }).value === false) ?? items[0];
}

function existingObjectsFiles(stand: RepositoryScenarioStand): string[] {
  const dir = getRepositoryObjectsDir(stand.workspaceRoot);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.xml')) : [];
}

interface WindowStubs {
  showInformationMessage: typeof vscode.window.showInformationMessage;
  showWarningMessage: typeof vscode.window.showWarningMessage;
  showErrorMessage: typeof vscode.window.showErrorMessage;
  showQuickPick: typeof vscode.window.showQuickPick;
  showInputBox: typeof vscode.window.showInputBox;
  showOpenDialog: typeof vscode.window.showOpenDialog;
}

function findBackupWithContent(root: string, marker: string): string | undefined {
  if (!fs.existsSync(root)) {
    return undefined;
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const found = findBackupWithContent(full, marker);
      if (found) {
        return found;
      }
    } else if (fs.readFileSync(full, 'utf-8').includes(marker)) {
      return full;
    }
  }
  return undefined;
}

suite('Сценарии хранилища (issue #109, уровень 2)', () => {
  const originalWindow: WindowStubs = {
    showInformationMessage: vscode.window.showInformationMessage,
    showWarningMessage: vscode.window.showWarningMessage,
    showErrorMessage: vscode.window.showErrorMessage,
    showQuickPick: vscode.window.showQuickPick,
    showInputBox: vscode.window.showInputBox,
    showOpenDialog: vscode.window.showOpenDialog,
  };
  let currentStand: RepositoryScenarioStand | undefined;
  let context: vscode.ExtensionContext;
  const servicesBox: { current?: CommandServices } = {};
  const servicesProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(servicesBox.current ?? {}, prop) as unknown,
  }) as CommandServices;
  const fileSyncProxy = new Proxy({}, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(currentStand?.fileSyncDeps ?? {}, prop) as unknown,
  }) as RepositoryFileSyncDeps;
  const extensionDepsProxy: ExtensionCommandsDeps = new Proxy({} as ExtensionCommandsDeps, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(currentStand?.extensionDeps ?? {}, prop) as unknown,
  });
  const bindDepsProxy: RepositoryBindDeps = new Proxy({} as RepositoryBindDeps, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(currentStand?.bindDeps ?? {}, prop) as unknown,
  });
  const databaseDepsProxy: RepositoryDatabaseSyncDeps = new Proxy({} as RepositoryDatabaseSyncDeps, {
    get: (_target, prop: PropertyKey): unknown => Reflect.get(currentStand?.databaseDeps ?? {}, prop) as unknown,
  });

  suiteSetup(() => {
    context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    registerInitializeProjectCommand(context, servicesProxy);
    registerExtensionCommands(context, servicesProxy, extensionDepsProxy);
    registerRepositoryCommands(context, servicesProxy, fileSyncProxy, bindDepsProxy, databaseDepsProxy);

    const windowRef = vscode.window as WindowStubs;
    windowRef.showInformationMessage = ((message: string) => {
      currentStand?.infoMessages.push(message);
      return Promise.resolve(undefined);
    });
    windowRef.showWarningMessage = ((message: string) => {
      currentStand?.warnings.push(message);
      return Promise.resolve(undefined);
    });
    windowRef.showErrorMessage = ((message: string) => {
      currentStand?.errors.push(message);
      return Promise.resolve(undefined);
    });
    windowRef.showQuickPick = ((items: readonly vscode.QuickPickItem[] | Promise<readonly vscode.QuickPickItem[]>) => {
      if (!currentStand) {
        return Promise.resolve(undefined);
      }
      currentStand.dialogRequests.push('quickPick');
      return Promise.resolve(items).then((resolved) => currentStand?.dialogs.quickPick(resolved));
    }) as unknown as typeof vscode.window.showQuickPick;
    windowRef.showInputBox = ((options: vscode.InputBoxOptions) => {
      if (!currentStand) {
        return Promise.resolve(undefined);
      }
      currentStand.dialogRequests.push('inputBox');
      return Promise.resolve(currentStand.dialogs.inputBox(options));
    }) as typeof vscode.window.showInputBox;
    windowRef.showOpenDialog = (() => Promise.resolve(undefined));
  });

  suiteTeardown(() => {
    (context.subscriptions as vscode.Disposable[]).forEach((item) => { item.dispose(); });
    Object.assign(vscode.window, originalWindow);
  });

  function activateStand(stand: RepositoryScenarioStand): RepositoryScenarioStand {
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    return stand;
  }

  function lastCliRequest(stand: RepositoryScenarioStand): RepositoryScenarioStand['cliRequests'][number] | undefined {
    return stand.cliRequests[stand.cliRequests.length - 1];
  }

  test('полная цепочка: инициализация → импорт → подключение с захватами → захват/отмена → конфликт/сравнение → рекурсивный захват и помещение', async () => {
    const report = await runScenario({
      title: 'Хранилище: ручной прогон пользователя',
      createState: () => activateStand(createRepositoryScenarioStand()),
      dispose: (stand) => {
        stand.dispose();
        if (currentStand === stand) {
          currentStand = undefined;
          servicesBox.current = undefined;
        }
      },
      steps: [
        {
          name: '1. Инициализация проекта',
          async run() {
            await vscode.commands.executeCommand('onecdev.initializeProject');
          },
          verify({ state, observe }) {
            const root = state.workspaceRoot;
            assert.ok(fs.existsSync(path.join(root, '.vscode')));
            assert.ok(fs.existsSync(path.join(root, 'src', 'cf')));
            assert.ok(fs.existsSync(path.join(root, 'src', 'cfe')));
            assert.ok(fs.existsSync(path.join(root, 'env.json')));
            assert.ok(fs.readFileSync(path.join(root, '.gitignore'), 'utf-8').includes('.onecdev/'));
            assert.strictEqual(state.guard.isBusy, false);
            observe('workspaceRoot', root);
          },
        },
        {
          name: '1. Импорт конфигурации',
          async run() {
            const outcome = await vscode.commands.executeCommand<{ status?: string }>('onecdev.importConfigurations', { mode: 'auto', confirm: true });
            assert.strictEqual(outcome.status, 'done');
          },
          verify({ state, observe }) {
            assert.ok(fs.existsSync(path.join(state.configRoot, 'Configuration.xml')));
            assert.strictEqual(state.getTarget().displayName, 'ТорговыйУчет');
            assert.deepStrictEqual(state.services.getChangedConfigurations(), []);
            assert.ok(state.tree.reloadCount() >= 2, 'инициализация и импорт перечитывают дерево');
            assert.ok(fs.existsSync(path.join(state.workspaceRoot, '.onecdev', 'cache')));
            observe('target', state.getTarget());
          },
        },
        {
          name: '1. Подключение к существующему хранилищу с захватами пользователя',
          async run({ state }) {
            state.connectionForm = {
              repoPath: scenarioFixturePath(BIND_LOCKS_ROOT, '8.3.27'),
              repoUser: 'Petrov',
              repoPassword: '123',
              forceBindAlreadyBindedUser: true,
              forceReplaceCfg: true,
            };
            const before = state.tree.refreshCount();
            await vscode.commands.executeCommand('onecdev.repository.connect', state.rootNode());
            state.connectionForm = undefined;
            assert.ok(state.tree.refreshCount() > before, 'обновление дерева после подключения');
          },
          verify({ state, observe }) {
            const target = state.getTarget();
            assert.strictEqual(state.repositoryService.hasBinding(target), true);
            assert.strictEqual(state.repositoryService.isConnected(target), true);
            assert.strictEqual(state.guard.isBusy, false);
            const expected = sortRu([getRootLockName(target), FORM_ITEM, FORM_LIST]);
            assert.deepStrictEqual(sortRu(state.repositoryService.lockState.getUnmarkedLocks(target)), expected);
            for (const fullName of expected) {
              assert.strictEqual(state.repositoryService.lockState.getLockInfo(target, fullName).state, 'own-elsewhere', fullName);
              assert.strictEqual(state.repositoryService.isLocked(target, fullName), false, fullName);
            }
            const bank = state.repositoryService.lockState.getLockInfo(target, 'Справочник.Банки');
            assert.strictEqual(bank.state, 'foreign');
            assert.strictEqual(bank.user, 'Admin');
            assert.strictEqual(state.stateScope().connected, true);
            assert.ok(state.warnings.some((message) => message.includes('Продолжить редактирование')), 'предупреждение о своих захватах вне проекта');
            assert.strictEqual(existingObjectsFiles(state).length, 0);
            observe('ownElsewhere', expected);
          },
        },
        {
          name: '2. Захват формы, правка без сохранения, отмена захвата',
          async run({ state, observe }) {
            const form = state.formNode('ПричиныВозврата', 'ФормаЭлемента');
            const modulePath = path.join(state.configRoot, FORM_REL);
            const beforeRefresh = state.tree.refreshCount();
            await vscode.commands.executeCommand('onecdev.repository.lock', form);
            assert.strictEqual(state.isLocked(FORM), true);
            assert.ok(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM));
            const lockRequest = lastCliRequest(state);
            assert.ok(lockRequest);
            assert.strictEqual(lockRequest.command, 'repository-lock');
            assert.ok(lockRequest.extraArgs.includes('-Revised'));
            assert.ok(state.tree.refreshCount() > beforeRefresh, 'захват обновляет дерево');
            observe('snapshotAfterLock', true);

            const contentBefore = fs.readFileSync(modulePath, 'utf-8');
            state.setDirtyFiles([modulePath]);
            const outcome = await runRepositoryUnlockFlow(form, { recursive: false, force: false }, state.services, state.fileSyncDeps);
            assert.strictEqual(outcome, 'done');
            const unlockRequest = lastCliRequest(state);
            assert.ok(unlockRequest);
            assert.strictEqual(unlockRequest.command, 'repository-unlock');
            assert.ok(!unlockRequest.extraArgs.includes('-Force'));
            assert.strictEqual(fs.readFileSync(modulePath, 'utf-8'), contentBefore);
            assert.strictEqual(state.isLocked(FORM), false);
            assert.strictEqual(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM), undefined);
            assert.strictEqual(state.rollbackAnswers.length, 0, 'несохранённая правка не вызывает диалог отката');
            state.setDirtyFiles([]);
            assert.strictEqual(state.guard.isBusy, false);
            assert.ok(state.infoMessages.some((message) => message.includes('освобождены')));
            observe('cliCommand', unlockRequest.command);
          },
          verify({ state }) {
            assert.strictEqual(existingObjectsFiles(state).length, 0);
          },
        },
        {
          name: '3. Повторный захват, отмена с -force через команду',
          async run({ state }) {
            const form = state.formNode('ПричиныВозврата', 'ФормаЭлемента');
            await vscode.commands.executeCommand('onecdev.repository.lock', form);
            assert.strictEqual(state.isLocked(FORM), true);
            const beforeRefresh = state.tree.refreshCount();
            await vscode.commands.executeCommand('onecdev.repository.unlock', form);
            const unlockRequest = lastCliRequest(state);
            assert.ok(unlockRequest);
            assert.strictEqual(unlockRequest.command, 'repository-unlock');
            assert.ok(unlockRequest.extraArgs.includes('-Force'));
            assert.ok(state.tree.refreshCount() > beforeRefresh, 'отмена захвата командой обновляет дерево');
            assert.ok(state.infoMessages.some((message) => message.includes('непомещённые изменения в базе отменены')));
            assert.strictEqual(state.isLocked(FORM), false);
            assert.strictEqual(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM), undefined);
          },
          verify({ state }) {
            assert.strictEqual(state.guard.isBusy, false);
            assert.strictEqual(existingObjectsFiles(state).length, 0);
          },
        },
        {
          name: '4. Правка с сохранением, захват, конфликт, «Сравнить»',
          async run({ state, observe }) {
            const form = state.formNode('ПричиныВозврата', 'ФормаЭлемента');
            const marker = '// локальная правка шага 4';
            const original = state.readProjectFile(FORM_REL);
            state.editFile(FORM_REL, `${original}\n${marker}\n`);
            state.conflictChoices.push('compare');
            await vscode.commands.executeCommand('onecdev.repository.lock', form);

            assert.strictEqual(state.isLocked(FORM), true);
            assert.strictEqual(state.conflictChoices.length, 0, 'диалог конфликта получил ответ пользователя');
            assert.strictEqual(state.openDiffsCalls.length, 1, '«Сравнить» открывает окна сравнения');
            const pairs = state.openDiffsCalls[0];
            const pair = pairs.find((item) => item.projectSide === 'repository' && item.local.includes('Forms'))
              ?? pairs.find((item) => item.projectSide === 'repository');
            assert.ok(pair, 'для конфликта передана пара сравнения');
            assert.strictEqual(fs.existsSync(pair.local), true);
            assert.strictEqual(fs.existsSync(pair.repository), true);
            assert.ok(fs.readFileSync(pair.local, 'utf-8').includes(marker), 'локальная правка сохранена в резервной копии');
            assert.ok(!state.readProjectFile(FORM_REL).includes(marker), 'файл проекта получил версию хранилища');
            assert.strictEqual(state.readProjectFile(FORM_REL), state.readRepositoryFile(FORM_REL));
            assert.strictEqual(state.errors.length, 0, `ошибок потока нет: ${state.errors.join(' | ')}`);
            assert.strictEqual(state.guard.isBusy, false);
            observe('diffPairs', pairs.map((item) => ({ rel: item.title, side: item.projectSide })));
          },
          verify({ state }) {
            assert.ok(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM));
          },
        },
        {
          name: '5. Рекурсивный захват справочника, правка, помещение с предварительным обновлением базы',
          async run({ state, observe }) {
            state.dialogs.quickPick = (items) => resolveValueQuickPick(items, true);
            const catalog = state.catalogNode('ПричиныВозврата');
            await vscode.commands.executeCommand('onecdev.repository.lock', catalog);
            assert.strictEqual(state.isLocked(CATALOG), true);
            assert.strictEqual(state.isLocked(FORM), true);
            assert.ok(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), CATALOG));
            observe('lockGroup', state.stateScope().lockGroups ?? null);

            const marker = '// правка справочника перед помещением';
            state.editFile(CATALOG_REL, `${state.readProjectFile(CATALOG_REL)}\n${marker}\n`);
            state.commitForm = { comment: 'Помещение справочника', recursive: true, keepLocked: false, force: false };
            const beforeRefresh = state.tree.refreshCount();
            await vscode.commands.executeCommand('onecdev.repository.commit', catalog);
            assert.ok(state.dialogRequests.includes('confirmUpdateBeforeCommit'), 'предложено обновить базу перед помещением');
            assert.ok(state.dialogRequests.includes('updateBeforeCommit:main'), 'обновление базы выполнено');
            assert.strictEqual(state.commitCalls.length, 1);
            assert.strictEqual(state.commitCalls[0].comment, 'Помещение справочника');
            assert.deepStrictEqual(state.commitCalls[0].fullNames, [CATALOG]);
            assert.deepStrictEqual(state.services.getChangedConfigurations(), [], 'после обновления локальных изменений нет');
            assert.strictEqual(state.isLocked(CATALOG), false);
            assert.strictEqual(state.isLocked(FORM), false);
            assert.strictEqual(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), CATALOG), undefined);
            assert.strictEqual(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM), undefined);
            assert.ok(state.tree.refreshCount() > beforeRefresh, 'помещение обновляет дерево');
            assert.ok(state.infoMessages.some((message) => message.includes('помещены в хранилище')));
            assert.strictEqual(state.guard.isBusy, false);
            assert.ok(state.readRepositoryFile(CATALOG_REL).includes(marker), 'помещённая версия стала версией хранилища');
            observe('commit', state.commitCalls[0]);
          },
          verify({ state }) {
            assert.strictEqual(existingObjectsFiles(state).length, 0);
          },
        },
        {
          name: '6. Отмена без -force и с -force, повторный захват, конфликт, «Сравнить»',
          async run({ state, observe }) {
            const form = state.formNode('ПричиныВозврата', 'ФормаЭлемента');
            // Без -force: UI всегда передаёт -force, поэтому этот путь проверяется
            // напрямую потоком отмены захвата (как в MCP/UI до #190).
            await vscode.commands.executeCommand('onecdev.repository.lock', form);
            const noForce = await runRepositoryUnlockFlow(form, { recursive: false, force: false }, state.services, state.fileSyncDeps);
            assert.strictEqual(noForce, 'done');
            assert.ok(!lastCliRequest(state)?.extraArgs.includes('-Force'));
            assert.strictEqual(state.isLocked(FORM), false);
            assert.strictEqual(state.repositoryService.snapshots.readSnapshotInfo(state.getTarget(), FORM), undefined);

            await vscode.commands.executeCommand('onecdev.repository.lock', form);
            const beforeRefresh = state.tree.refreshCount();
            await vscode.commands.executeCommand('onecdev.repository.unlock', form);
            assert.ok(lastCliRequest(state)?.extraArgs.includes('-Force'));
            assert.ok(state.tree.refreshCount() > beforeRefresh);
            assert.ok(state.infoMessages.some((message) => message.includes('непомещённые изменения в базе отменены')));
            assert.strictEqual(state.isLocked(FORM), false);

            const marker = '// повторный конфликт шага 6';
            state.editFile(FORM_REL, `${state.readProjectFile(FORM_REL)}\n${marker}\n`);
            state.conflictChoices.push('compare');
            await vscode.commands.executeCommand('onecdev.repository.lock', form);
            assert.strictEqual(state.isLocked(FORM), true);
            assert.strictEqual(state.openDiffsCalls.length, 2);
            const pairs = state.openDiffsCalls[1];
            assert.ok(pairs.some((item) => fs.existsSync(item.local) && fs.readFileSync(item.local, 'utf-8').includes(marker)));
            assert.ok(!state.readProjectFile(FORM_REL).includes(marker));
            assert.strictEqual(state.readProjectFile(FORM_REL), state.readRepositoryFile(FORM_REL));
            assert.strictEqual(state.guard.isBusy, false);
            assert.strictEqual(existingObjectsFiles(state).length, 0);
            observe('openDiffsTotal', state.openDiffsCalls.length);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.steps.length, 8);
  });

  test('сбой: ненулевой код Конфигуратора не меняет локальные файлы и состояние захвата', async () => {
    const stand = createRepositoryScenarioStand();
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    try {
      await stand.seedConnectedProject();
      const form = stand.formNode('ПричиныВозврата', 'ФормаЭлемента');
      const before = snapshotTree(stand.configRoot);
      stand.cliOverrides.push({
        command: 'repository-lock',
        result: { status: 'failed', message: 'Ошибка при захвате объектов хранилища: код 1', output: 'Объект захвачен другим пользователем' },
      });
      await vscode.commands.executeCommand('onecdev.repository.lock', form);
      assert.deepStrictEqual([...snapshotTree(stand.configRoot).entries()], [...before.entries()]);
      assert.strictEqual(stand.isLocked(FORM), false);
      assert.strictEqual(stand.repositoryService.snapshots.readSnapshotInfo(stand.getTarget(), FORM), undefined);
      assert.strictEqual(stand.guard.isBusy, false);
      assert.strictEqual(existingObjectsFiles(stand).length, 0);
      assert.ok(stand.errors.some((message) => message.includes('Ошибка при захвате')));
    } finally {
      stand.dispose();
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  });

  test('сбой: неполная выгрузка не перезаписывает локальный файл и предупреждает пользователя', async () => {
    const stand = createRepositoryScenarioStand();
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    try {
      await stand.seedConnectedProject();
      const marker = '// локальная правка до неполной выгрузки';
      stand.editFile(FORM_REL, `${stand.readProjectFile(FORM_REL)}\n${marker}\n`);
      stand.dumpFaults.dropNextUnit = FORM;
      const form = stand.formNode('ПричиныВозврата', 'ФормаЭлемента');
      await vscode.commands.executeCommand('onecdev.repository.lock', form);
      assert.strictEqual(stand.isLocked(FORM), true);
      assert.ok(stand.readProjectFile(FORM_REL).includes(marker), 'локальный файл не потерян');
      assert.ok(stand.warnings.some((message) => message.includes('выгрузка из базы неполная')), 'пользователь предупреждён о неполной выгрузке');
      assert.strictEqual(stand.guard.isBusy, false);
      assert.strictEqual(existingObjectsFiles(stand).length, 0);
    } finally {
      stand.dispose();
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  });

  test('сбой: отказ выгрузки (rc=1) оставляет захват и локальные файлы, сообщает об ошибке синхронизации', async () => {
    const stand = createRepositoryScenarioStand();
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    try {
      await stand.seedConnectedProject();
      const before = snapshotTree(stand.configRoot);
      stand.dumpFaults.failNext = { reason: 'rc=1: платформа не смогла выгрузить объекты' };
      await vscode.commands.executeCommand('onecdev.repository.lock', stand.formNode('ПричиныВозврата', 'ФормаЭлемента'));
      assert.strictEqual(stand.isLocked(FORM), true);
      assert.strictEqual(stand.repositoryService.snapshots.readSnapshotInfo(stand.getTarget(), FORM), undefined);
      assert.deepStrictEqual([...snapshotTree(stand.configRoot).entries()], [...before.entries()]);
      assert.ok(stand.warnings.some((message) => message.includes('Не удалось синхронизировать файлы')));
      assert.strictEqual(stand.guard.isBusy, false);
      assert.strictEqual(existingObjectsFiles(stand).length, 0);
    } finally {
      stand.dispose();
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  });

  test('сбой ФС (EPERM на записи файла проекта): резервная копия сохранена, пользователь предупреждён', async () => {
    const stand = createRepositoryScenarioStand();
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    const injector = installFsFaults();
    try {
      await stand.seedConnectedProject();
      const marker = '// локальная правка при сбое записи';
      stand.editFile(FORM_REL, `${stand.readProjectFile(FORM_REL)}\n${marker}\n`);
      stand.writeRepositoryFile(FORM_REL, `${stand.readRepositoryFile(FORM_REL)}\n// версия хранилища\n`);
      const targetPath = path.resolve(stand.configRoot, FORM_REL);
      const fault = injector.add({
        operation: 'copyFileSync',
        match: (target) => path.resolve(target) === targetPath,
        code: 'EPERM',
      });
      stand.conflictChoices.push('replace');
      await vscode.commands.executeCommand('onecdev.repository.lock', stand.formNode('ПричиныВозврата', 'ФормаЭлемента'));
      injector.restore();

      assert.strictEqual(fault.triggered.length, 1, 'подставленный отказ записи сработал');
      assert.strictEqual(stand.isLocked(FORM), true, 'захват в хранилище выполнен');
      assert.ok(stand.readProjectFile(FORM_REL).includes(marker), 'файл проекта не потерян');
      const backup = findBackupWithContent(path.join(stand.workspaceRoot, '.onecdev', 'repository', 'merge'), marker);
      assert.ok(backup, 'резервная копия локальной правки сохранена');
      assert.ok(stand.warnings.some((message) => message.includes('прежние версии файлов проекта сохранены')), 'предупреждение о резервных копиях');
      assert.ok(stand.errors.some((message) => message.includes('синхронизация файлов')), 'ошибка синхронизации сообщена');
      assert.strictEqual(stand.guard.isBusy, false);
      assert.strictEqual(existingObjectsFiles(stand).length, 0);
    } finally {
      injector.restore();
      stand.dispose();
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  });

  test('сбой ФС (EPERM на удалении снимка при отмене захвата): операция завершается, предупреждение в журнале', async () => {
    let failRemoval = false;
    const stand = createRepositoryScenarioStand({
      repositoryServiceOptions: {
        removeTree: (targetPath: string) => {
          if (failRemoval) {
            const error = new Error(`EPERM: simulated failure on ${targetPath}`) as NodeJS.ErrnoException;
            error.code = 'EPERM';
            throw error;
          }
          removePathWithRetries(targetPath);
        },
      },
    });
    currentStand = stand;
    servicesBox.current = stand.services;
    stand.dialogs = { quickPick: closedQuickPick, inputBox: () => undefined };
    try {
      await stand.seedConnectedProject();
      const form = stand.formNode('ПричиныВозврата', 'ФормаЭлемента');
      await vscode.commands.executeCommand('onecdev.repository.lock', form);
      assert.ok(stand.repositoryService.snapshots.readSnapshotInfo(stand.getTarget(), FORM));
      const content = stand.readProjectFile(FORM_REL);
      failRemoval = true;
      const beforeRefresh = stand.tree.refreshCount();
      await vscode.commands.executeCommand('onecdev.repository.unlock', form);
      assert.strictEqual(stand.isLocked(FORM), false);
      assert.strictEqual(stand.readProjectFile(FORM_REL), content);
      assert.ok(stand.warnings.some((message) => message.includes('не удалено снимков захвата')), 'предупреждение о неснятом снимке');
      assert.ok(stand.log.some((line) => line.includes('не удалён') && line.includes('EPERM')), 'подробность в журнале');
      assert.ok(stand.tree.refreshCount() > beforeRefresh, 'дерево обновлено несмотря на сбой вспомогательного шага');
      assert.ok(stand.repositoryService.snapshots.readSnapshotInfo(stand.getTarget(), FORM), 'снимок остался, но состояние захвата согласовано');
      assert.strictEqual(stand.guard.isBusy, false);
    } finally {
      failRemoval = false;
      stand.dispose();
      currentStand = undefined;
      servicesBox.current = undefined;
    }
  });
});
