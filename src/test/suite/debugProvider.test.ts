import * as assert from 'assert';
import { debugProfile, DEBUG_TYPE, DEBUG_NAME, isOwnLaunchProfile, LAUNCH_TOKEN } from '../../ui/debug/DebugConfigurationProvider';

suite('Конфигурация отладки onecdev', () => {
  test('динамический профиль содержит только собственные поля', () => {
    assert.deepStrictEqual(debugProfile(), { type: DEBUG_TYPE, request: 'launch', name: DEBUG_NAME });
    assert.deepStrictEqual(debugProfile('nonce'), { type: DEBUG_TYPE, request: 'launch', name: DEBUG_NAME, [LAUNCH_TOKEN]: 'nonce' });
  });
  test('пустой F5 и явный launch разрешены, attach и профиль другого отладчика — нет', () => {
    assert.ok(isOwnLaunchProfile({}));
    assert.ok(isOwnLaunchProfile(debugProfile()));
    assert.ok(!isOwnLaunchProfile({ type: 'node', request: 'launch', name: 'node' }));
    assert.ok(!isOwnLaunchProfile({ ...debugProfile(), request: 'attach' }));
  });
  for (const field of ['runtimeExecutable', 'debugServer', 'password', 'platformPath', 'rootProject', 'env', 'args', 'program', 'preLaunchTask', 'postDebugTask']) {
    test(`профиль отвергает подмену ${field}`, () => {
      assert.ok(!isOwnLaunchProfile({ ...debugProfile(), [field]: 'подмена' }));
    });
  }
});

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'crypto';
import type { ExtensionApi } from '../../extension';

function snapshotWorkspace(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  function read(root: string): void {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const file = path.join(root, entry.name);
      const relative = path.relative(directory, file);
      if (entry.isDirectory()) { result[relative] = 'directory'; read(file); }
      else { result[relative] = createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
    }
  }
  read(directory);
  return result;
}

suite('VS Code BSL отладка реальный стенд', function () {
  this.timeout(90000);
  test('импорт, две сессии из VS Code, остановка, стек и завершение', async function () {
    const archive = process.env.ONEC_DEBUG_UI_ARCHIVE;
    if (!archive) { this.skip(); return; }
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder && vscode.workspace.isTrusted);
    const extension = vscode.extensions.getExtension<ExtensionApi>('iljyxa.onecdev');
    assert.ok(extension);
    const { container } = await extension.activate();
    const controller = container.debugSessionController;
    const before = snapshotWorkspace(folder.uri.fsPath);
    await controller.importAdapterArchive(archive);
    const cancelled = new AbortController();
    cancelled.abort();
    assert.strictEqual(await controller.start({ interactive: false, signal: cancelled.signal }), undefined);
    const source = path.join(folder.uri.fsPath, 'src', 'cf', 'CommonModules', 'Проверка', 'Ext', 'Module.bsl');
    const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(source), new vscode.Position(4, 0)));
    vscode.debug.addBreakpoints([breakpoint]);
    try {
      for (let index = 0; index < 2; index++) {
        let stop: { session: vscode.DebugSession; threadId: number } | undefined;
        const observer = controller.onDidProtocolMessage(observation => {
          const packet = observation.message as { event?: string; body?: { threadId?: number } };
          if (observation.direction === 'response' && packet.event === 'stopped' && typeof packet.body?.threadId === 'number') {
            stop = { session: observation.session, threadId: packet.body.threadId };
          }
        });
        let session: vscode.DebugSession | undefined;
        let boundSession: vscode.DebugSession | undefined;
        try {
          session = await controller.start({
            sourcePath: source, interactive: false,
            onSession: value => { boundSession = value; },
            onRequest: raw => {
              const request = raw as { command?: string; arguments?: { __onecdevStopId?: string } };
              return request.command !== 'next' || request.arguments?.__onecdevStopId !== 'stale';
            },
          });
          assert.ok(session, 'Сеанс не запустился');
          assert.strictEqual(boundSession?.id, session.id);
          assert.ok(controller.getSources(session));
          assert.ok(!controller.hasSourceChanged(session));
          const deadline = Date.now() + 20000;
          while (!stop && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 50)); }
          assert.ok(stop, 'Точка не остановила клиент');
          assert.strictEqual(stop.session.id, session.id);
          await assert.rejects(async () => session?.customRequest('next', { threadId: stop?.threadId, __onecdevStopId: 'stale' }));
          const response = await session.customRequest('stackTrace', { threadId: stop.threadId }) as { stackFrames: { source: { path: string }; line: number }[] };
          assert.strictEqual(response.stackFrames[0].source.path, source);
          assert.strictEqual(response.stackFrames[0].line, 5);
        } finally {
          observer.dispose();
          if (session) { await controller.stop(session); }
        }
      }
    } finally { vscode.debug.removeBreakpoints([breakpoint]); }
    assert.deepStrictEqual(snapshotWorkspace(folder.uri.fsPath), before);
  });
});

suite('DebugConfigurationProvider: делегирование фаз', () => {
  test('обе фазы используют один разрешитель', async () => {
    const {DebugConfigurationProvider}=await import('../../ui/debug/DebugConfigurationProvider');
    const called: unknown[][]=[];
    const provider=new DebugConfigurationProvider((folder,config,token)=>{called.push([folder,config,token]);return Promise.resolve(config);});
    const token=new vscode.CancellationTokenSource();
    try {const config=debugProfile();assert.deepStrictEqual(provider.provideDebugConfigurations(),[config]);assert.equal(await provider.resolveDebugConfiguration(undefined,config,token.token),config);assert.equal(await provider.resolveDebugConfigurationWithSubstitutedVariables(undefined,config,token.token),config);assert.equal(called.length,2);}
    finally{token.dispose();}
    assert.equal(isOwnLaunchProfile({...debugProfile(),name:33}),false);
    assert.equal(isOwnLaunchProfile({...debugProfile(),[LAUNCH_TOKEN]:33}),false);
    assert.equal(isOwnLaunchProfile({...debugProfile(),noDebug:true}),false);
  });
});
