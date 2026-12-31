import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { RepositoryCommitViewProvider } from '../../ui/views/RepositoryCommitViewProvider';
import {
  RepositoryConnectionViewProvider,
  type RepositoryConnectionFormData,
  type RepositoryConnectionSubmitOutcome,
} from '../../ui/views/RepositoryConnectionViewProvider';
import { RepositoryHistoryViewProvider, type RepositoryHistoryPanelService } from '../../ui/views/repositoryHistory/RepositoryHistoryViewProvider';
import type { RepositoryHistoryScope } from '../../infra/repository/history/RepositoryHistoryService';
import type { RepositoryTarget } from '../../infra/repository/RepositoryService';
import { readInitialState } from './support/fakeWebviewPanel';
import { installWebviewScenario, type WebviewScenario } from './support/scenario/WebviewScenario';
import { runScenario } from './support/scenario/ScenarioRunner';

/**
 * Первый сценарный тест (issue #109, уровень 1): контракт webview ↔ расширение
 * для панелей хранилища. Проверяется цепочка «панель открылась → Vue прислал
 * ready → пользователь/мусор присылает сообщения → панель закрывается только
 * явным действием», а не отдельные ветки обработчиков.
 */

const EXTENSION_ROOT = path.resolve(__dirname, '../../../');

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function waitFor(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) {
      return;
    }
    await flush();
  }
  throw new Error(message);
}

const CONNECTION_FORM: RepositoryConnectionFormData = {
  repoPath: '/repo/storage',
  repoUser: 'Petrov',
  repoPassword: '123',
};

suite('Сценарии webview хранилища (issue #109, уровень 1)', () => {
  test('панель подключения: ready/мусор не закрывают форму, отмена и успешный submit закрывают, ошибка остаётся в форме', async () => {
    const report = await runScenario({
      title: 'Webview подключения к хранилищу',
      createState: () => ({
        webview: installWebviewScenario(),
        provider: new RepositoryConnectionViewProvider(vscode.Uri.file(EXTENSION_ROOT)),
        handlerResult: { value: 'connected' } as RepositoryConnectionSubmitOutcome<string>,
        submits: 0
      }),
      dispose: ({ webview, provider }) => {
        provider.dispose();
        webview.restore();
      },
      steps: [
        {
          name: 'панель открылась и получила ready',
          run({ state }) {
            void state.provider.show('connect', 'ТорговыйУчет', undefined, () => {
              state.submits += 1;
              return Promise.resolve(state.handlerResult);
            });
            const session = state.webview.latestSession();
            session.sendReady();
            assert.ok(readInitialState(session.panel.htmlHistory[0]), 'начальное состояние встроено в HTML');
            session.expectOpen('после ready');
          },
          verify({ state, observe }) {
            assert.strictEqual(state.webview.sessions.length, 1);
            observe('panelTitle', state.webview.sessions[0].panel.panel.title);
          },
        },
        {
          name: 'неизвестная команда и мусор не закрывают панель и не вызывают отправку',
          run({ state }) {
            const session = state.webview.latestSession();
            session.send({ type: 'ready' });
            session.send({ type: 'command', command: 'unknown' });
            session.send({ type: 'mystery' });
            session.send({ type: 'request', requestId: 'r1', name: 'not-a-request' });
            session.expectOpen('после неизвестных сообщений');
            assert.strictEqual(state.submits, 0);
          },
        },
        {
          name: 'явная отмена закрывает панель и возвращает undefined',
          async run({ state }) {
            const session = state.webview.latestSession();
            session.send({ type: 'command', command: 'cancel' });
            // Провайдер получает resolved значение в том же микротаске-цикле.
            await flush();
            session.expectClosed('после cancel');
            assert.strictEqual(state.submits, 0);
          },
        },
        {
          name: 'ошибка submit остаётся в открытой форме, успешный submit закрывает',
          async run({ state, observe }) {
            state.handlerResult = { ok: false, error: 'Неверный путь хранилища' };
            const result = state.provider.show('connect', 'ТорговыйУчет', undefined, () => {
              state.submits += 1;
              return Promise.resolve(state.handlerResult);
            });
            const session = state.webview.latestSession();
            session.sendReady();
            session.send({ type: 'command', command: 'submit', payload: CONNECTION_FORM });
            await waitFor(() => session.postedOfType('error').length > 0, 'ошибка submit не дошла до webview');
            session.expectOpen('после ошибки submit');
            assert.deepStrictEqual(session.postedOfType('error')[0], { type: 'error', message: 'Неверный путь хранилища' });
            observe('errorShown', true);

            state.handlerResult = { ok: true, value: 'connected' };
            session.send({ type: 'command', command: 'submit', payload: CONNECTION_FORM });
            await waitFor(() => session.isClosed(), 'успешный submit не закрыл панель');
            const value = await result;
            assert.strictEqual(value, 'connected');
            assert.strictEqual(state.submits, 2);
            session.expectClosed('после успешного submit');
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
  });

  test('панель помещения: ready не закрывает, submit/cancel закрывают, закрытие вкладки возвращает undefined', async () => {
    const report = await runScenario({
      title: 'Webview помещения в хранилище',
      createState: () => ({
        webview: installWebviewScenario(),
        provider: new RepositoryCommitViewProvider(vscode.Uri.file(EXTENSION_ROOT)),
        payload: { comment: 'Помещение', recursive: false, keepLocked: false, force: false },
      }),
      dispose: ({ webview, provider }) => {
        provider.dispose();
        webview.restore();
      },
      steps: [
        {
          name: 'ready и мусор не закрывают форму, отправка возвращает данные',
          async run({ state }) {
            const result = state.provider.show('Справочник.Контрагенты', true);
            const session = state.webview.latestSession();
            session.sendReady();
            session.send({ type: 'unknown' });
            session.send({ type: 'command', command: 'other' });
            session.expectOpen('после ready/мусора');
            assert.ok(readInitialState(session.panel.htmlHistory[0]));
            session.send({ type: 'command', command: 'submit', payload: state.payload });
            session.expectClosed('после submit');
            assert.deepStrictEqual(await result, state.payload);
          },
        },
        {
          name: 'повторное открытие и отмена возвращают undefined',
          async run({ state }) {
            const result = state.provider.show('Справочник.Контрагенты', false);
            const session = state.webview.latestSession();
            session.sendReady();
            session.expectOpen('после ready');
            session.send({ type: 'command', command: 'cancel' });
            session.expectClosed('после cancel');
            assert.strictEqual(await result, undefined);
          },
        },
        {
          name: 'закрытие вкладки пользователем разрешает ожидание undefined',
          async run({ state }) {
            const result = state.provider.show('Документ.РасходТовара', false);
            const session = state.webview.latestSession();
            session.expectOpen('до закрытия вкладки');
            session.panel.panel.dispose();
            session.expectClosed('после закрытия вкладки');
            assert.strictEqual(await result, undefined);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
  });

  test('панель истории: ready присылает состояние, команды не закрывают панель, закрытие сбрасывает область', async () => {
    const target: RepositoryTarget = {
      configRoot: path.join(path.sep, 'проект', 'src', 'cf'),
      configKind: 'cf',
      displayName: 'Торговый учет',
    };
    const scope: RepositoryHistoryScope = { target };
    const report = await runScenario({
      title: 'Webview истории хранилища',
      createState: () => {
        const changes = new vscode.EventEmitter<void>();
        const calls: { refresh: number; loadMore: number; ensureLoaded: number; scopes: (RepositoryHistoryScope | undefined)[] } = {
          refresh: 0,
          loadMore: 0,
          ensureLoaded: 0,
          scopes: [],
        };
        const commands: unknown[][] = [];
        const service: RepositoryHistoryPanelService = {
          get view() {
            return { state: { kind: 'idle' as const }, scope: calls.scopes[calls.scopes.length - 1] };
          },
          onDidChange: (listener: () => void) => changes.event(listener),
          setScope: (next) => { calls.scopes.push(next); },
          refresh: () => { calls.refresh += 1; return Promise.resolve(); },
          loadMore: () => { calls.loadMore += 1; return Promise.resolve(); },
          ensureLoaded: () => { calls.ensureLoaded += 1; return Promise.resolve(); },
        };
        const webview: WebviewScenario = installWebviewScenario();
        const provider = new RepositoryHistoryViewProvider(vscode.Uri.file(EXTENSION_ROOT), service, (...args) => {
          commands.push(args);
          return Promise.resolve(undefined);
        });
        return { webview, provider, service, changes, calls, commands, scope };
      },
      dispose: ({ webview, provider, changes }) => {
        provider.dispose();
        webview.restore();
        changes.dispose();
      },
      steps: [
        {
          name: 'открытие и ready: состояние доставлено в webview',
          run({ state }) {
            state.provider.show(state.scope);
            const session = state.webview.latestSession();
            session.sendReady();
            session.expectOpen('после ready');
            assert.strictEqual(session.postedOfType('state').length, 1);
            assert.ok(state.calls.ensureLoaded >= 1);
          },
        },
        {
          name: 'команды refresh/loadMore/exportReport выполняются, панель остаётся открытой',
          async run({ state }) {
            const session = state.webview.latestSession();
            session.send({ type: 'command', command: 'refresh' });
            session.send({ type: 'command', command: 'loadMore' });
            session.send({ type: 'command', command: 'exportReport' });
            session.send({ type: 'command', command: 'unknown' });
            session.send({ type: 'mystery' });
            await flush();
            assert.strictEqual(state.calls.refresh, 1);
            assert.strictEqual(state.calls.loadMore, 1);
            assert.strictEqual(state.commands.length, 1);
            assert.strictEqual(state.commands[0][0], 'onecdev.repository.report');
            session.expectOpen('после команд');
          },
        },
        {
          name: 'изменение сервиса присылает state; закрытие панели сбрасывает область',
          run({ state }) {
            const session = state.webview.latestSession();
            const before = session.postedOfType('state').length;
            state.changes.fire();
            assert.strictEqual(session.postedOfType('state').length, before + 1);
            session.panel.panel.dispose();
            session.expectClosed('после закрытия вкладки');
            assert.strictEqual(state.calls.scopes[state.calls.scopes.length - 1], undefined);
          },
        },
      ],
    });
    assert.strictEqual(report.ok, true);
  });
});
