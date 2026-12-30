import { installFakeWebviewPanels, type FakeWebviewPanel, type FakeWebviewPanelFactory } from '../fakeWebviewPanel';

/**
 * Сценарная обвязка уровня 1 «контракт webview ↔ расширение» (issue #109):
 * одна панель на сценарий, явные шаги «webview загрузился (ready) → прислал
 * действие → панель открыта/закрыта», накопленная лента сообщений хоста.
 * Семантика панели — настоящий `FakeWebviewPanel`: `dispose()` стреляет
 * `onDidDispose`, `postMessage` копит ответы провайдера.
 */

export interface WebviewScenarioSession {
  readonly panel: FakeWebviewPanel;
  /** Сообщение от Vue-приложения хосту. */
  send(message: unknown): void;
  sendReady(): void;
  /** Все сообщения хоста в webview (в порядке отправки). */
  posted(): readonly unknown[];
  postedOfType(type: string): readonly unknown[];
  isOpen(): boolean;
  isClosed(): boolean;
  expectOpen(step: string): void;
  expectClosed(step: string): void;
}

export interface WebviewScenario {
  readonly factory: FakeWebviewPanelFactory;
  /** Последняя созданная панель; ошибка, если провайдер не открыл панель. */
  latestSession(): WebviewScenarioSession;
  readonly sessions: readonly WebviewScenarioSession[];
  restore(): void;
}

function createSession(panel: FakeWebviewPanel): WebviewScenarioSession {
  const session: WebviewScenarioSession = {
    panel,
    send: (message) => panel.receiveRaw(message),
    sendReady: () => panel.receiveRaw({ type: 'ready' }),
    posted: () => panel.posted,
    postedOfType: (type) => panel.posted.filter((message) =>
      typeof message === 'object' && message !== null && (message as { type?: unknown }).type === type),
    isOpen: () => !panel.isDisposed(),
    isClosed: () => panel.isDisposed(),
    expectOpen: (step) => {
      if (panel.isDisposed()) {
        throw new Error(`Шаг «${step}»: панель не должна закрываться`);
      }
    },
    expectClosed: (step) => {
      if (!panel.isDisposed()) {
        throw new Error(`Шаг «${step}»: панель должна быть закрыта`);
      }
    },
  };
  return session;
}

export function installWebviewScenario(): WebviewScenario {
  const factory = installFakeWebviewPanels();
  const sessions: WebviewScenarioSession[] = [];
  const wrappedFactory: FakeWebviewPanelFactory = {
    panels: factory.panels,
    get onHtml() { return factory.onHtml; },
    set onHtml(handler) { factory.onHtml = handler; },
    restore: () => factory.restore(),
  };
  const scenario: WebviewScenario = {
    factory: wrappedFactory,
    sessions,
    latestSession: () => {
      if (factory.panels.length === 0) {
        throw new Error('Провайдер не открыл webview-панель');
      }
      const panel = factory.panels[factory.panels.length - 1];
      const existing = sessions.find((item) => item.panel === panel);
      if (existing) {
        return existing;
      }
      const session = createSession(panel);
      sessions.push(session);
      return session;
    },
    restore: () => factory.restore(),
  };
  // Новые панели попадают в `sessions` при первом обращении latestSession(),
  // поэтому фабрика остаётся простой обёрткой над installFakeWebviewPanels.
  return scenario;
}
