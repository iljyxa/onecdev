import * as http from 'http';

export interface DebugServerEndpoint {
  debugServerHost: string;
  debugServerPort: number;
}

export class DebugServerUnavailableError extends Error {}

export function debugServerUnavailableMessage(host: string, port: number): string {
  return `Сервер отладки ${host}:${String(port)} недоступен. Запустите службу сервера 1С с ключами -debug -http или укажите --debugServerHost и --debugServerPort в env.json`;
}

/** Проверяет HTTP-сервер отладки тем же тестовым запросом, что и адаптер. */
export async function probeDebugServer(endpoint: DebugServerEndpoint, timeoutMs = 1500): Promise<void> {
  const message = debugServerUnavailableMessage(endpoint.debugServerHost, endpoint.debugServerPort);
  await new Promise<void>((resolve, reject) => {
    const request = http.request({
      hostname: endpoint.debugServerHost.replace(/^\[|\]$/g, ''),
      port: endpoint.debugServerPort,
      path: '/e1crdbg/rdbgTest?cmd=test',
      method: 'POST',
      headers: { 'User-Agent': '1CV8', Accept: 'application/xml' },
    }, response => {
      response.resume();
      if (response.statusCode === 200) { resolve(); }
      else { reject(new DebugServerUnavailableError(message)); }
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      reject(new DebugServerUnavailableError(message));
    });
    request.on('error', () => { reject(new DebugServerUnavailableError(message)); });
    request.end();
  });
}
