import * as assert from 'assert';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  AgentPortConflictError,
  AgentPortRegistry,
  DesignerAgentProcess,
  execText,
  findListeningProcessIds,
  isTcpPortAvailable,
  normalizeAgentHost,
  parseLsofPids,
  parseNetstatListeningPids,
  parseSsListeningPids,
  resolveAgentEndpoint,
  verifyAgentPortOwner,
} from '../../infra/agent';
import {
  isAgentConfigurationOperationMode,
  readAgentCommandSettings,
  type ConnectionParams,
} from '../../ui/commands/ext/ExtensionCommandRunner';

function folderOf(root: string, name: string, index = 0): vscode.WorkspaceFolder {
  return { uri: vscode.Uri.file(root), name, index };
}

function listenOnLoopback(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('не удалось получить порт'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => server.close(() => resolve()));
}

suite('AgentPortRegistry — оконное резервирование SSH-портов', () => {
  test('нормализует localhost, 127.*, ::1 и wildcard', () => {
    assert.strictEqual(normalizeAgentHost('localhost'), 'loopback');
    assert.strictEqual(normalizeAgentHost('127.0.0.1'), 'loopback');
    assert.strictEqual(normalizeAgentHost('127.0.0.2'), 'loopback');
    assert.strictEqual(normalizeAgentHost('[::1]'), 'loopback');
    assert.strictEqual(normalizeAgentHost('::ffff:127.0.0.1'), 'loopback');
    assert.strictEqual(normalizeAgentHost('0.0.0.0'), 'wildcard');
    assert.strictEqual(normalizeAgentHost('::'), 'wildcard');
    assert.strictEqual(normalizeAgentHost('*'), 'wildcard');
    assert.strictEqual(normalizeAgentHost('Agent.Example.COM'), 'agent.example.com');
    assert.strictEqual(normalizeAgentHost(undefined), '');
  });

  test('отклоняет совпадающий local-порт с указанием владельца и выходом в batch', () => {
    const registry = new AgentPortRegistry();
    const owner = registry.reserve('/projects/a', 'project-a', {
      host: 'localhost',
      listenAddress: '127.0.0.1',
      port: 1543,
    });
    assert.strictEqual(registry.get('/projects/a'), owner);
    assert.throws(
      () => registry.reserve('/projects/b', 'project-b', {
        host: '127.0.0.1',
        listenAddress: 'localhost',
        port: 1543,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AgentPortConflictError);
        assert.strictEqual(error.port, 1543);
        assert.strictEqual(error.owner.projectRoot, '/projects/a');
        assert.match(error.message, /project-a/);
        assert.match(error.message, /project-b/);
        assert.match(error.message, /batch/);
        return true;
      }
    );
    assert.throws(
      () => registry.reserve('/projects/c', 'project-c', {
        host: '0.0.0.0',
        listenAddress: undefined,
        port: 1543,
      }),
      AgentPortConflictError
    );

    // Другой порт и независимый удалённый хост не конфликтуют.
    registry.reserve('/projects/b', 'project-b', { host: '127.0.0.1', port: 1544 });
    registry.reserve('/projects/r1', 'r1', { host: 'remote-a', port: 1543 });
    registry.reserve('/projects/r2', 'r2', { host: 'remote-b', port: 1543 });
    assert.throws(
      () => registry.reserve('/projects/r3', 'r3', { host: 'REMOTE-A', port: 1543 }),
      AgentPortConflictError
    );
    assert.doesNotThrow(
      () => registry.reserve('/projects/r1', 'r1', { host: 'remote-a', port: 1543 })
    );

    // Глобальный local-порт конфликтует с конкретным удалённым адресом только
    // если совпадает нормализованный хост; пустой набор scopes не конфликтует.
    registry.reserve('/projects/empty', 'empty', { host: '', port: 2000 });
    assert.doesNotThrow(
      () => registry.reserve('/projects/empty2', 'empty2', { host: '', port: 2000 })
    );
    registry.release('/projects/empty');
    assert.strictEqual(registry.get('/projects/empty'), undefined);
    registry.clear();
    assert.strictEqual(registry.get('/projects/a'), undefined);
  });
});

suite('AgentPortProbe — занятость, парсеры и подтверждение владельца', () => {
  test('isTcpPortAvailable видит свободный и занятый порт', async () => {
    const listening = await listenOnLoopback();
    try {
      assert.strictEqual(await isTcpPortAvailable('127.0.0.1', listening.port), false);
    } finally {
      await closeServer(listening.server);
    }
    assert.strictEqual(await isTcpPortAvailable('127.0.0.1', listening.port), true);
  });

  test('парсеры netstat/ss/lsof извлекают только слушающие PID нужного порта', () => {
    const netstat = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:1543         0.0.0.0:0              LISTENING       111',
      '  TCP    [::1]:1543             [::]:0                 LISTENING       222',
      '  TCP    127.0.0.1:1543         127.0.0.1:50000        ESTABLISHED     333',
      '  TCP    127.0.0.1:1544         0.0.0.0:0              LISTENING       444',
      '  UDP    127.0.0.1:1543         *:*                                    555',
      '  TCP    127.0.0.1:1543         0.0.0.0:0              LISTENING       0',
      '  TCP    invalid                0.0.0.0:0              LISTENING       666',
      '  TCP    127.0.0.1:abc          0.0.0.0:0              LISTENING       667',
      '  TCP    127.0.0.1:1543         0.0.0.0:0              LISTENING       abc',
    ].join('\r\n');
    assert.deepStrictEqual(parseNetstatListeningPids(netstat, 1543).sort((a, b) => a - b), [111, 222]);
    assert.deepStrictEqual(parseNetstatListeningPids('', 1543), []);

    const ss = [
      'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN 0      4096   127.0.0.1:1543   0.0.0.0:*         users:(("1cv8",pid=777,fd=3),("1cv8",pid=888,fd=4))',
      'LISTEN 0      4096   0.0.0.0:1544     0.0.0.0:*         users:(("1cv8",pid=999,fd=3))',
      'ESTAB  0      0      127.0.0.1:1543   127.0.0.1:55555   users:(("x",pid=123,fd=1))',
      'LISTEN 0      4096   127.0.0.1:1543   0.0.0.0:*         users:(("x",pid=0,fd=1))',
      `LISTEN 0      4096   127.0.0.1:1543   0.0.0.0:*         users:(("x",pid=${'9'.repeat(400)},fd=1))`,
    ].join('\n');
    assert.deepStrictEqual(parseSsListeningPids(ss, 1543).sort((a, b) => a - b), [777, 888]);
    assert.deepStrictEqual(parseSsListeningPids('', 1543), []);

    assert.deepStrictEqual(parseLsofPids('101\n202 202\nx\n0\n-5\n'), [101, 202]);
    assert.deepStrictEqual(parseLsofPids(''), []);
  });

  test('findListeningProcessIds выбирает команду платформы и переживает её сбой', async () => {
    const calls: string[] = [];
    const fakeExec = (stdout: string) => (command: string, args: readonly string[]) => {
      calls.push(`${command} ${args.join(' ')}`);
      return Promise.resolve({ stdout });
    };
    assert.deepStrictEqual(
      await findListeningProcessIds('127.0.0.1', 1543, {
        platform: 'win32',
        exec: fakeExec('  TCP    127.0.0.1:1543  0.0.0.0:0  LISTENING  42'),
      }),
      [42]
    );
    assert.deepStrictEqual(
      await findListeningProcessIds('127.0.0.1', 1543, {
        platform: 'linux',
        exec: fakeExec('LISTEN 0 1 127.0.0.1:1543 0.0.0.0:* users:(("x",pid=43,fd=1))'),
      }),
      [43]
    );
    assert.deepStrictEqual(
      await findListeningProcessIds('127.0.0.1', 1543, {
        platform: 'darwin',
        exec: fakeExec('44'),
      }),
      [44]
    );
    assert.strictEqual(
      await findListeningProcessIds('127.0.0.1', 1543, {
        platform: 'freebsd',
        exec: fakeExec(''),
      }),
      undefined
    );
    assert.strictEqual(
      await findListeningProcessIds('127.0.0.1', 1543, {
        platform: 'linux',
        exec: () => Promise.reject(new Error('ss не найден')),
      }),
      undefined
    );
    assert.deepStrictEqual(calls, [
      'netstat -ano',
      'ss -ltnp',
      'lsof -nP -iTCP:1543 -sTCP:LISTEN -t',
    ]);

    // Реальный exec-путь: успех и отказ команды нормализуются без исключения.
    assert.strictEqual(
      (await execText(process.execPath, ['-e', 'process.stdout.write("ok")'])).stdout,
      'ok'
    );
    await assert.rejects(execText(path.join(os.tmpdir(), '__no_such_command__'), []));
    const real = await findListeningProcessIds('127.0.0.1', 1);
    assert.ok(real === undefined || Array.isArray(real));
  });

  test('verifyAgentPortOwner различает своего, чужого и неподтверждённого владельца', async () => {
    assert.deepStrictEqual(await verifyAgentPortOwner(undefined, '127.0.0.1', 1543), {
      ok: false,
      reason: 'unverifiable',
    });
    const ownListener = await listenOnLoopback();
    try {
      // Без подмены probe: ОС-подтверждение либо узнаёт свой PID, либо недоступно,
      // но собственный слушатель не может считаться чужим.
      const real = await verifyAgentPortOwner(process.pid, '127.0.0.1', ownListener.port);
      assert.notStrictEqual(real.reason, 'foreign');
    } finally {
      await closeServer(ownListener.server);
    }
    assert.deepStrictEqual(
      await verifyAgentPortOwner(10, '127.0.0.1', 1543, { probe: () => Promise.resolve(undefined) }),
      { ok: false, reason: 'unverifiable' }
    );
    assert.deepStrictEqual(
      await verifyAgentPortOwner(10, '127.0.0.1', 1543, { probe: () => Promise.resolve([]) }),
      { ok: false, reason: 'unverifiable' }
    );
    assert.deepStrictEqual(
      await verifyAgentPortOwner(10, '127.0.0.1', 1543, { probe: () => Promise.resolve([10, 11]) }),
      { ok: true, reason: 'owned' }
    );
    assert.deepStrictEqual(
      await verifyAgentPortOwner(10, '127.0.0.1', 1543, { probe: () => Promise.resolve([11]) }),
      { ok: false, reason: 'foreign' }
    );
  });
});

suite('Агент Конфигуратора — настройки по папке и фактические параметры', () => {
  test('resolveAgentEndpoint учитывает /AgentPort и /AgentListenAddress в agentModeArgs', () => {
    assert.deepStrictEqual(resolveAgentEndpoint('127.0.0.1', 1543, []), {
      port: 1543,
      listenAddress: '127.0.0.1',
      portOverridden: false,
      listenAddressOverridden: false,
    });
    assert.deepStrictEqual(
      resolveAgentEndpoint('127.0.0.1', 1543, [
        '/Visible',
        '/AgentPort',
        '1601',
        '-AgentListenAddress',
        '127.0.0.2',
        '/AgentPort=1602',
        '/AgentListenAddress=127.0.0.3',
        'other=value',
      ]),
      {
        port: 1602,
        listenAddress: '127.0.0.3',
        portOverridden: true,
        listenAddressOverridden: true,
      }
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentPort']),
      /Некорректный параметр \/AgentPort/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentPort=abc']),
      /Некорректный параметр \/AgentPort/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentPort=0']),
      /Некорректный параметр \/AgentPort/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentPort=70000']),
      /Некорректный параметр \/AgentPort/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, [`/AgentPort=${'9'.repeat(400)}`]),
      /Некорректный параметр \/AgentPort/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentListenAddress']),
      /Некорректный параметр \/AgentListenAddress/
    );
    assert.throws(
      () => resolveAgentEndpoint('127.0.0.1', 1543, ['/AgentListenAddress=']),
      /Некорректный параметр \/AgentListenAddress/
    );
  });

  test('getPid возвращает PID запущенного процесса и undefined без процесса', () => {
    const process = new DesignerAgentProcess();
    assert.strictEqual(process.getPid(), undefined);
    (process as unknown as { child: { pid: number } }).child = { pid: 4242 };
    assert.strictEqual(process.getPid(), 4242);
  });

  const workspaceRef = vscode.workspace as {
    getConfiguration: typeof vscode.workspace.getConfiguration;
    workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined;
  };
  let originalGetConfiguration: typeof vscode.workspace.getConfiguration;
  let originalFoldersDescriptor: PropertyDescriptor | undefined;
  const folderA = folderOf(path.resolve('/projects/a'), 'a', 0);
  const folderB = folderOf(path.resolve('/projects/b'), 'b', 1);
  const connection: ConnectionParams = { infoBasePath: '/ib', userName: 'Admin', password: 'secret' };

  setup(() => {
    originalGetConfiguration = workspaceRef.getConfiguration;
    originalFoldersDescriptor = Object.getOwnPropertyDescriptor(workspaceRef, 'workspaceFolders');
  });

  teardown(() => {
    workspaceRef.getConfiguration = originalGetConfiguration;
    if (originalFoldersDescriptor) {
      Object.defineProperty(workspaceRef, 'workspaceFolders', originalFoldersDescriptor);
    } else {
      delete (workspaceRef as { workspaceFolders?: unknown }).workspaceFolders;
    }
  });

  function setWorkspaceFolders(folders: readonly vscode.WorkspaceFolder[] | undefined): void {
    Object.defineProperty(workspaceRef, 'workspaceFolders', {
      configurable: true,
      value: folders,
    });
  }

  function configOf(
    values: Record<string, unknown>,
    inspect?: (key: string) => Record<string, unknown> | undefined
  ): vscode.WorkspaceConfiguration {
    const result = {
      get: (name: string, fallback: unknown) => (name in values ? values[name] : fallback),
    } as vscode.WorkspaceConfiguration;
    if (inspect) {
      result.inspect = ((key: string) => inspect(key)) as vscode.WorkspaceConfiguration['inspect'];
    }
    return result;
  }

  test('режим операции читается с ресурсом папки', () => {
    const calls: { section: string; scope: unknown }[] = [];
    workspaceRef.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
      calls.push({ section, scope });
      const mode = scope === folderB.uri ? 'agent' : 'batch';
      return { get: () => mode } as unknown as vscode.WorkspaceConfiguration;
    }) as typeof vscode.workspace.getConfiguration;
    assert.strictEqual(isAgentConfigurationOperationMode(folderB), true);
    assert.strictEqual(isAgentConfigurationOperationMode(folderA), false);
    assert.strictEqual(isAgentConfigurationOperationMode(), false);
    assert.deepStrictEqual(calls, [
      { section: 'onecdev.configuration', scope: folderB.uri },
      { section: 'onecdev.configuration', scope: folderA.uri },
      { section: 'onecdev.configuration', scope: undefined },
    ]);
  });

  test('readAgentCommandSettings: одиночный режим, переопределения и multi-root autoStart=false', () => {
    setWorkspaceFolders(undefined);
    const scopes: unknown[] = [];
    workspaceRef.getConfiguration = ((section: string, scope?: vscode.ConfigurationScope | null) => {
      scopes.push(scope);
      assert.strictEqual(section, 'onecdev.agent');
      return configOf({
        host: 'localhost',
        listenAddress: '127.0.0.1',
        port: 1543,
        autoStart: false,
        agentModeArgs: '/AgentPort=1601 "/AgentListenAddress=127.0.0.2"',
        user: 'ConfiguredUser',
        privateKeyPath: '',
        visible: false,
        progressInterval: 0.25,
        startupTimeoutMs: 1000,
      });
    }) as typeof vscode.workspace.getConfiguration;

    const single = readAgentCommandSettings(connection, folderA);
    assert.deepStrictEqual(scopes, [folderA.uri]);
    assert.strictEqual(single.port, 1601);
    assert.strictEqual(single.listenAddress, '127.0.0.2');
    assert.strictEqual(single.autoStart, false);
    assert.strictEqual(single.user, 'ConfiguredUser');
    assert.strictEqual(single.password, 'secret');
    assert.strictEqual(single.progressInterval, 0.25);
    assert.strictEqual(single.startupTimeoutMs, 1000);

    setWorkspaceFolders([folderA, folderB]);
    workspaceRef.getConfiguration = () => configOf({
      host: 'localhost',
      port: 1543,
      autoStart: false,
    });
    assert.throws(
      () => readAgentCommandSettings(connection, folderA),
      /onecdev\.agent\.host и onecdev\.agent\.port/
    );

    workspaceRef.getConfiguration = () => configOf(
      { host: 'localhost', port: 1543, autoStart: false },
      (key) => (key === 'host' ? { workspaceFolderValue: 'localhost' } : undefined)
    );
    assert.throws(
      () => readAgentCommandSettings(connection, folderA),
      /onecdev\.agent\.port/
    );

    workspaceRef.getConfiguration = () => configOf(
      { host: 'localhost', port: 1543, autoStart: false },
      () => ({ workspaceFolderValue: 'value' })
    );
    const explicit = readAgentCommandSettings(connection, folderA);
    assert.strictEqual(explicit.port, 1543);
    assert.strictEqual(explicit.autoStart, false);

    // autoStart=true не требует явных настроек папки даже в многопапочном окне.
    workspaceRef.getConfiguration = () => configOf({
      host: 'localhost',
      port: 1543,
      autoStart: true,
    });
    const auto = readAgentCommandSettings(connection, folderA);
    assert.strictEqual(auto.autoStart, true);
    assert.strictEqual(auto.agentModeArgs.length, 0);

    // Пустые/отсутствующие значения падают на значения по умолчанию.
    workspaceRef.getConfiguration = () => configOf({
      host: '   ',
      listenAddress: '',
      port: 1543,
      autoStart: true,
      user: '',
    }, () => ({ workspaceFolderValue: 'value' }));
    const defaults = readAgentCommandSettings({ infoBasePath: '/ib' }, folderA);
    assert.strictEqual(defaults.host, 'localhost');
    assert.strictEqual(defaults.listenAddress, '127.0.0.1');
    assert.strictEqual(defaults.user, 'admin');
    assert.strictEqual(defaults.password, '');
  });
});
