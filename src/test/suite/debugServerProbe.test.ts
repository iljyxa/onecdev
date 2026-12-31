import * as assert from 'assert';
import * as http from 'http';
import type * as net from 'net';
import { once } from 'events';
import { DebugServerUnavailableError, probeDebugServer } from '../../infra/debug/DebugServerProbe';

interface FakeServer {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

async function fakeServer(handler: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<FakeServer> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer(handler);
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    server,
    port: address.port,
    close: async () => {
      for (const socket of sockets) { socket.destroy(); }
      server.close();
      await once(server, 'close');
    },
  };
}

suite('Проверка HTTP-сервера отладки 1С', () => {
  test('успешный ответ на тестовый запрос адаптера', async () => {
    const requests: { method?: string; url?: string; agent?: string }[] = [];
    const fake = await fakeServer((request, response) => {
      requests.push({ method: request.method, url: request.url, agent: request.headers['user-agent'] });
      response.statusCode = 200;
      response.end('<xml/>');
    });
    try {
      await probeDebugServer({ debugServerHost: '127.0.0.1', debugServerPort: fake.port });
      assert.deepStrictEqual(requests, [{ method: 'POST', url: '/e1crdbg/rdbgTest?cmd=test', agent: '1CV8' }]);
    } finally { await fake.close(); }
  });

  test('ошибка статуса и недоступный порт дают понятную диагностику без секретов', async () => {
    const fake = await fakeServer((_request, response) => {
      response.statusCode = 500;
      response.end('failure');
    });
    let closedPort: number;
    try {
      await assert.rejects(probeDebugServer({ debugServerHost: '127.0.0.1', debugServerPort: fake.port }), (error: unknown) => {
        assert.ok(error instanceof DebugServerUnavailableError);
        assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${String(fake.port)}`));
        assert.ok(error.message.includes('-debug -http'));
        assert.ok(error.message.includes('--debugServerHost'));
        return true;
      });
      closedPort = fake.port;
    } finally { await fake.close(); }
    await assert.rejects(probeDebugServer({ debugServerHost: '127.0.0.1', debugServerPort: closedPort }), (error: unknown) => {
      assert.ok(error instanceof DebugServerUnavailableError);
      assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${String(closedPort)}`));
      return true;
    });
  });

  test('зависший сервер отладки ограничен таймаутом', async () => {
    const fake = await fakeServer(() => { /* Не отвечает. */ });
    try {
      await assert.rejects(probeDebugServer({ debugServerHost: '127.0.0.1', debugServerPort: fake.port }, 50), (error: unknown) => {
        assert.ok(error instanceof DebugServerUnavailableError);
        assert.ok(error.message.includes('недоступен'));
        return true;
      });
    } finally { await fake.close(); }
  });
});
