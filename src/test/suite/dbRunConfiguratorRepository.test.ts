import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectSecretStorage } from '../../infra/environment/ProjectSecretStorage';
import { buildRepositoryScopeKey } from '../../infra/repository/RepositoryLockState';
import { RepositoryService, type RepositoryBinding } from '../../infra/repository/RepositoryService';
import { readDbLaunchContextForRun } from '../../infra/environment/DbLaunchContext';
import { resolveDesignerRepositoryBinding, runDbClientFromWorkspace } from '../../ui/commands/db/DbRunCommandRunner';
import { createArgsRecordingDesigner, type ArgsRecordingDesigner } from './support/argsRecordingDesigner';

const EXAMPLE_CF = path.resolve(__dirname, '../../../example/2.21/src/cf');
const EXAMPLE_CFE = path.resolve(__dirname, '../../../example/2.21/src/cfe/EVOLC');

function createSecrets(workspaceRoot: string): ProjectSecretStorage {
  const map = new Map<string, string>();
  return new ProjectSecretStorage({
    get: (key: string) => Promise.resolve(map.get(key)),
    store: (key: string, value: string) => { map.set(key, value); return Promise.resolve(); },
    delete: (key: string) => { map.delete(key); return Promise.resolve(); },
  }, workspaceRoot);
}

function writeEnvJson(workspaceRoot: string, defaults: Record<string, unknown>): void {
  fs.writeFileSync(path.join(workspaceRoot, 'env.json'), JSON.stringify({ default: defaults }), 'utf-8');
}

/**
 * Issue #8: если основная конфигурация подключена к хранилищу, интерактивный
 * конфигуратор запускается с параметрами хранилища, чтобы пользователь не
 * вводил их вручную.
 */
suite('Запуск конфигуратора с параметрами хранилища (issue #8)', () => {
  let workspaceRoot: string;
  let secrets: ProjectSecretStorage;
  let repositoryService: RepositoryService;

  setup(() => {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-designer-repo-'));
    secrets = createSecrets(workspaceRoot);
    repositoryService = new RepositoryService(workspaceRoot, secrets);
  });

  teardown(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  suite('resolveDesignerRepositoryBinding', () => {
    function cfTarget() {
      const target = repositoryService.resolveTargetByConfigRoot(EXAMPLE_CF);
      assert.ok(target);
      return target;
    }

    test('cf подключена к хранилищу — привязка с паролем из SecretStorage', async () => {
      writeEnvJson(workspaceRoot, { '--repo-path': '/srv/хранилище', '--repo-user': 'Разработчик' });
      await secrets.setRepoPassword(buildRepositoryScopeKey(cfTarget()), 'секрет');
      repositoryService.setConnected(cfTarget(), true);

      const binding = await resolveDesignerRepositoryBinding(repositoryService, [{ kind: 'cf', rootPath: EXAMPLE_CF }]);

      assert.deepStrictEqual(binding, { repoPath: '/srv/хранилище', repoUser: 'Разработчик', repoPassword: 'секрет' });
    });

    test('привязка cf есть, но подключение не установлено — параметры не передаются', async () => {
      writeEnvJson(workspaceRoot, { '--repo-path': '/srv/хранилище', '--repo-user': 'Разработчик' });
      repositoryService.setConnected(cfTarget(), false);

      const binding = await resolveDesignerRepositoryBinding(repositoryService, [{ kind: 'cf', rootPath: EXAMPLE_CF }]);

      assert.strictEqual(binding, null);
    });

    test('привязки cf нет — параметры не передаются', async () => {
      writeEnvJson(workspaceRoot, {});
      repositoryService.setConnected(cfTarget(), true);

      const binding = await resolveDesignerRepositoryBinding(repositoryService, [{ kind: 'cf', rootPath: EXAMPLE_CF }]);

      assert.strictEqual(binding, null);
    });

    test('подключено только расширение — хранилище расширения конфигуратору не передаётся', async () => {
      writeEnvJson(workspaceRoot, { extension: { EVOLC: { 'repo-path': '/srv/хранилище-расширения', 'repo-user': 'Разработчик' } } });
      const cfeTarget = repositoryService.resolveTargetByConfigRoot(EXAMPLE_CFE);
      assert.ok(cfeTarget);
      repositoryService.setConnected(cfeTarget, true);

      const binding = await resolveDesignerRepositoryBinding(repositoryService, [
        { kind: 'cfe', rootPath: EXAMPLE_CFE },
        { kind: 'cf', rootPath: EXAMPLE_CF },
      ]);

      assert.strictEqual(binding, null);
    });

    test('корень без Configuration.xml пропускается, берётся следующая подключённая cf', async () => {
      writeEnvJson(workspaceRoot, { '--repo-path': '/srv/хранилище', '--repo-user': 'Разработчик' });
      repositoryService.setConnected(cfTarget(), true);

      const binding = await resolveDesignerRepositoryBinding(repositoryService, [
        { kind: 'cf', rootPath: path.join(workspaceRoot, 'нет-выгрузки') },
        { kind: 'cf', rootPath: EXAMPLE_CF },
      ]);

      assert.deepStrictEqual(binding, { repoPath: '/srv/хранилище', repoUser: 'Разработчик', repoPassword: '' });
    });
  });

  suite('runDbClientFromWorkspace — командная строка запуска', () => {
    let designer: ArgsRecordingDesigner;
    let outputLines: string[];
    let originalShowInformationMessage: typeof vscode.window.showInformationMessage;
    const infoBasePath = '/tmp/v8-designer-repo-база';

    suiteSetup(function () {
      if (process.platform === 'win32') {
        // Процесс-заглушка — shell-скрипт; на Windows запускать нечем.
        this.skip();
      }
    });

    setup(() => {
      designer = createArgsRecordingDesigner(workspaceRoot);
      writeEnvJson(workspaceRoot, {
        '--ibconnection': `/F${infoBasePath}`,
        '--db-user': 'Админ',
        '--db-pwd': 'пароль-базы',
        '--path': designer.executablePath,
      });
      outputLines = [];
      originalShowInformationMessage = vscode.window.showInformationMessage;
      (vscode.window as Pick<typeof vscode.window, 'showInformationMessage'>).showInformationMessage =
        () => Promise.resolve(undefined);
    });

    teardown(() => {
      (vscode.window as Pick<typeof vscode.window, 'showInformationMessage'>).showInformationMessage = originalShowInformationMessage;
    });

    async function launch(mode: 'DESIGNER' | 'ENTERPRISE', repository: RepositoryBinding | null): Promise<string[]> {
      await runDbClientFromWorkspace(
        { uri: vscode.Uri.file(workspaceRoot), name: 'designer-repo', index: 0 },
        { appendLine: (line: string) => { outputLines.push(line); } } as unknown as vscode.OutputChannel,
        secrets,
        { mode, repository }
      );
      return designer.waitForArgs();
    }

    function launchLogLine(): string {
      const line = outputLines.find((item) => item.startsWith('[db-run] Запуск:'));
      assert.ok(line, outputLines.join('\n'));
      return line;
    }

    test('конфигуратор получает путь, пользователя и пароль хранилища; пароли в лог не попадают', async () => {
      const args = await launch('DESIGNER', { repoPath: '/srv/хранилище', repoUser: 'Разработчик', repoPassword: 'пароль-хранилища' });

      assert.deepStrictEqual(args, [
        'DESIGNER', '/F', infoBasePath, '/NАдмин', '/Pпароль-базы',
        '/ConfigurationRepositoryF', '/srv/хранилище',
        '/ConfigurationRepositoryN', 'Разработчик',
        '/ConfigurationRepositoryP', 'пароль-хранилища',
      ]);
      const logLine = launchLogLine();
      assert.ok(logLine.endsWith(
        `DESIGNER /F ${infoBasePath} /NАдмин /P******** /ConfigurationRepositoryF /srv/хранилище /ConfigurationRepositoryN Разработчик /ConfigurationRepositoryP ********`
      ), logLine);
    });

    test('без сохранённого пароля хранилища параметр /ConfigurationRepositoryP не передаётся', async () => {
      const args = await launch('DESIGNER', { repoPath: '/srv/хранилище', repoUser: 'Разработчик', repoPassword: '' });

      assert.deepStrictEqual(args.slice(5), ['/ConfigurationRepositoryF', '/srv/хранилище', '/ConfigurationRepositoryN', 'Разработчик']);
      assert.ok(!launchLogLine().includes('/ConfigurationRepositoryP'));
    });

    test('без подключения к хранилищу конфигуратор запускается только с параметрами базы', async () => {
      const args = await launch('DESIGNER', null);

      assert.deepStrictEqual(args, ['DESIGNER', '/F', infoBasePath, '/NАдмин', '/Pпароль-базы']);
    });

    test('база без пароля: параметр /P не передаётся, запуск не падает на пустом секрете', async () => {
      writeEnvJson(workspaceRoot, {
        '--ibconnection': `/F${infoBasePath}`,
        '--db-user': 'Админ',
        '--path': designer.executablePath,
      });

      const args = await launch('DESIGNER', null);

      assert.deepStrictEqual(args, ['DESIGNER', '/F', infoBasePath, '/NАдмин']);
    });

    test('env.json с UTF-8 BOM читается (issue #137)', async () => {
      const envPath = path.join(workspaceRoot, 'env.json');
      fs.writeFileSync(envPath, `\uFEFF${fs.readFileSync(envPath, 'utf-8')}`, 'utf-8');

      const args = await launch('DESIGNER', null);

      assert.deepStrictEqual(args, ['DESIGNER', '/F', infoBasePath, '/NАдмин', '/Pпароль-базы']);
    });

    test('обычный запуск без env.json сообщает об отсутствующих настройках', async () => {
      fs.rmSync(path.join(workspaceRoot, 'env.json'));
      await assert.rejects(readDbLaunchContextForRun(workspaceRoot, secrets), /Не найден env.json/);
    });

    test('серверная база передаётся параметром /S', async () => {
      writeEnvJson(workspaceRoot, {
        '--ibconnection': '/Sserver:1541/base',
        '--db-user': 'Админ',
        '--path': designer.executablePath,
      });
      assert.deepStrictEqual(await launch('ENTERPRISE', null), ['ENTERPRISE', '/S', 'server:1541/base', '/NАдмин']);
    });

    test('тонкий клиент параметры хранилища не получает', async () => {
      const args = await launch('ENTERPRISE', { repoPath: '/srv/хранилище', repoUser: 'Разработчик', repoPassword: 'пароль-хранилища' });

      assert.deepStrictEqual(args, ['ENTERPRISE', '/F', infoBasePath, '/NАдмин', '/Pпароль-базы']);
    });

    test('в агентском режиме проверка запущенного агента получает секреты своей папки', async () => {
      let secretReads = 0;
      const agentSecrets = new ProjectSecretStorage({
        get: () => {
          secretReads += 1;
          if (secretReads === 1) {
            return Promise.resolve(undefined);
          }
          return Promise.reject(new Error('секрет-агента'));
        },
        store: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      }, workspaceRoot);
      const originalGetConfiguration = vscode.workspace.getConfiguration;
      vscode.workspace.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
        const config = originalGetConfiguration(section, scope);
        if (section !== 'onecdev.configuration') {
          return config;
        }
        return { ...config, get: () => 'agent' };
      }) as typeof vscode.workspace.getConfiguration;
      try {
        await runDbClientFromWorkspace(
          { uri: vscode.Uri.file(workspaceRoot), name: 'designer-repo', index: 0 },
          { appendLine: (line: string) => { outputLines.push(line); } } as unknown as vscode.OutputChannel,
          agentSecrets,
          { mode: 'DESIGNER', repository: null }
        );
        const args = await designer.waitForArgs();

        assert.deepStrictEqual(args, ['DESIGNER', '/F', infoBasePath, '/NАдмин', '/Pпароль-базы']);
        assert.strictEqual(secretReads, 2);
        assert.ok(outputLines.some((line) => line.includes('[agent][warn]') && line.includes('секрет-агента')), outputLines.join('\n'));
      } finally {
        vscode.workspace.getConfiguration = originalGetConfiguration;
      }
    });
  });
});
