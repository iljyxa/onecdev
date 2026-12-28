import * as assert from 'assert';
import type { ChildProcess } from 'child_process';
import { isProcessTreeAlive, terminateAdapterProcess, waitProcessTreeExit, type ProcessProbe } from '../../infra/debug/AdapterProcessTree';

function errorWithCode(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

suite('Проверка и завершение процессов адаптера', () => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    test(`${platform}: знак pid, ESRCH, прочие ошибки и успешный probe`, () => {
      const calls: [number, number][] = [];
      const aliveProbe: ProcessProbe = (pid, signal) => { calls.push([pid, signal]); };
      assert.strictEqual(isProcessTreeAlive(1234, platform, aliveProbe), true);
      assert.deepStrictEqual(calls, [[platform === 'win32' ? 1234 : -1234, 0]]);

      const deadProbe: ProcessProbe = () => { throw errorWithCode('ESRCH'); };
      assert.strictEqual(isProcessTreeAlive(1234, platform, deadProbe), false);

      const deniedProbe: ProcessProbe = () => { throw errorWithCode('EPERM'); };
      assert.strictEqual(isProcessTreeAlive(1234, platform, deniedProbe), true);

      const stringProbe: ProcessProbe = () => { throw 'EPERM' as unknown as Error; };
      assert.strictEqual(isProcessTreeAlive(1234, platform, stringProbe), true);
    });

    test(`${platform}: невалидный pid не проверяется`, () => {
      for (const pid of [-1, 0]) {
        const probe: ProcessProbe = () => assert.fail('probe не должен вызываться');
        assert.strictEqual(isProcessTreeAlive(pid, platform, probe), false);
      }
    });
  }

  test('платформа по умолчанию выбирает цель по process.platform', () => {
    const calls: [number, number][] = [];
    const probe: ProcessProbe = (pid, signal) => { calls.push([pid, signal]); };
    assert.strictEqual(isProcessTreeAlive(1234, undefined, probe), true);
    assert.deepStrictEqual(calls, [[process.platform === 'win32' ? 1234 : -1234, 0]]);
  });

  test('probe по умолчанию проверяет реально живой процесс с явной платформой win32', () => {
    assert.strictEqual(isProcessTreeAlive(process.pid, 'win32'), true);
  });

  test('waitProcessTreeExit опрашивает процесс до ESRCH и пропускает пустой pid', async () => {
    let calls = 0;
    const probe: ProcessProbe = () => {
      calls++;
      if (calls < 3) { return; }
      throw errorWithCode('ESRCH');
    };
    await waitProcessTreeExit(1234, { platform: 'linux', probe, intervalMs: 1 });
    assert.strictEqual(calls, 3);

    let called = false;
    await waitProcessTreeExit(undefined, { probe: () => { called = true; } });
    assert.strictEqual(called, false);
    await waitProcessTreeExit(0);
  });

  test('terminateAdapterProcess на win32 вызывает kill() без сигнала', () => {
    const calls: unknown[][] = [];
    const child: Pick<ChildProcess, 'pid' | 'kill'> = {
      pid: 42,
      kill: (...args: unknown[]) => { calls.push(args); return true; },
    };
    terminateAdapterProcess(child, 'win32');
    assert.deepStrictEqual(calls, [[]]);
  });

  for (const platform of ['linux', 'darwin'] as const) {
    test(`terminateAdapterProcess на ${platform} отправляет SIGTERM`, () => {
      const calls: unknown[][] = [];
      const child: Pick<ChildProcess, 'pid' | 'kill'> = {
        pid: 42,
        kill: (...args: unknown[]) => { calls.push(args); return true; },
      };
      terminateAdapterProcess(child, platform);
      assert.deepStrictEqual(calls, [['SIGTERM']]);
    });
  }

  test('terminateAdapterProcess по умолчанию использует текущую платформу', () => {
    const calls: unknown[][] = [];
    const child: Pick<ChildProcess, 'pid' | 'kill'> = {
      pid: 42,
      kill: (...args: unknown[]) => { calls.push(args); return true; },
    };
    terminateAdapterProcess(child);
    assert.deepStrictEqual(calls, [process.platform === 'win32' ? [] : ['SIGTERM']]);
  });
});
