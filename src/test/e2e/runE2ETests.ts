import * as net from 'net';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { takeRunnerSettingsAndSanitize } from '../runnerEnv';
import { withIsolatedTempDir } from '../runnerTempDir';

function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        if (port === undefined) {
          reject(new Error('Не удалось выделить свободный порт CDP'));
          return;
        }
        resolve(port);
      });
    });
  });
}

/**
 * Запуск E2E-набора: открывает проект-выгрузку 1С как workspace и гоняет
 * реальные команды/сервисы расширения (создание → загрузка в базу → правка →
 * удаление). Workspace по умолчанию — `example/2.20`; переопределяется
 * переменной `E2E_WORKSPACE` (абсолютный путь), чтобы прогонять на другой
 * выгрузке/базе (напр. временной). Реальная загрузка в базу требует платформы
 * 1С и базы из `env.json`; без них тесты внутри набора пропускаются.
 */
async function main(): Promise<void> {
  try {
    const { version } = takeRunnerSettingsAndSanitize();

    const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
    const extensionTestsPath = path.resolve(__dirname, './index');
    const workspace = process.env.E2E_WORKSPACE ?? path.resolve(__dirname, '../../../example/2.20');
    const cdpPort = await reserveFreePort();

    await withIsolatedTempDir((extensionTestsEnv) => runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: { ...extensionTestsEnv, E2E_MXL_CDP_PORT: String(cdpPort) },
      launchArgs: [workspace, '--disable-extensions', `--remote-debugging-port=${String(cdpPort)}`],
      version,
    }));
  } catch (err) {
    console.error('E2E завершились с ошибкой:', err);
    process.exit(1);
  }
}

void main();
