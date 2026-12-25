import * as vscode from 'vscode';

/**
 * Панель, которую отдаёт подменённый `vscode.window.createWebviewPanel`.
 * Настоящую `WebviewPanel` в headless-хосте получить нельзя: сообщения из её webview
 * приходят только от исполняемого в ней Vue-приложения. Поэтому семантика воспроизведена
 * вручную: `dispose` один раз стреляет `onDidDispose`, `html` хранит историю присваиваний,
 * сообщения webview доставляются через тот же `onDidReceiveMessage`.
 */
export interface FakeWebviewPanel {
  readonly panel: vscode.WebviewPanel;
  /** Все значения, присвоенные `webview.html`, по порядку. */
  readonly htmlHistory: string[];
  /** Все сообщения, отправленные провайдером в webview через `postMessage`, по порядку. */
  readonly posted: unknown[];
  readonly isDisposed: () => boolean;
  readonly revealCount: () => number;
  /** Доставляет провайдеру сообщение так, как его прислал бы webview. */
  readonly receive: (message: unknown) => void;
  /** Доставляет сообщение без автоматической подстановки sessionId. */
  readonly receiveRaw: (message: unknown) => void;
}

export interface FakeWebviewPanelFactory {
  readonly panels: FakeWebviewPanel[];
  /** Вызывается при каждом присваивании `webview.html` — момент, когда webview начинает загрузку. */
  onHtml: (panel: FakeWebviewPanel) => void;
  readonly restore: () => void;
}

/** Состояние, встроенное в HTML webview (`#onecdev-initial-state`). */
export function readInitialState(html: string): unknown {
  const match = /id="onecdev-initial-state">([^<]*)<\/script>/.exec(html);
  if (!match) {
    throw new Error('В HTML нет начального состояния webview');
  }
  return (JSON.parse(match[1]) as { state: unknown }).state;
}

function createFakePanel(title: string, onHtml: (panel: FakeWebviewPanel) => void): FakeWebviewPanel {
  const messages = new vscode.EventEmitter<unknown>();
  const disposeEmitter = new vscode.EventEmitter<void>();
  const htmlHistory: string[] = [];
  const posted: unknown[] = [];
  let disposed = false;
  let reveals = 0;

  const webview = {
    options: {},
    cspSource: 'vscode-webview://fake',
    get html(): string {
      return htmlHistory[htmlHistory.length - 1] ?? '';
    },
    set html(value: string) {
      htmlHistory.push(value);
      onHtml(fake);
    },
    onDidReceiveMessage: messages.event,
    postMessage: (message: unknown) => {
      posted.push(message);
      return Promise.resolve(true);
    },
    asWebviewUri: (uri: vscode.Uri) => uri,
  } as unknown as vscode.Webview;

  const panel = {
    title,
    webview,
    onDidDispose: disposeEmitter.event,
    reveal: () => { reveals += 1; },
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      disposeEmitter.fire();
    },
  } as unknown as vscode.WebviewPanel;

  const latestQueryBuilderSessionId = (): number | undefined => {
    for (let index = posted.length - 1; index >= 0; index--) {
      const message = posted[index] as { type?: unknown; state?: { sessionId?: unknown } };
      if (message.type === 'queryBuilderState' && typeof message.state?.sessionId === 'number') {
        return message.state.sessionId;
      }
    }
    for (let index = htmlHistory.length - 1; index >= 0; index--) {
      const match = /id="onecdev-initial-state">([^<]*)<\/script>/.exec(htmlHistory[index]);
      if (match === null) {
        continue;
      }
      try {
        const parsed = JSON.parse(match[1]) as { state?: { sessionId?: unknown } };
        if (typeof parsed.state?.sessionId === 'number') {
          return parsed.state.sessionId;
        }
      } catch {
        // Некорректный HTML в тесте не должен маскироваться подставкой sessionId.
      }
    }
    return undefined;
  };
  const withCurrentSessionId = (message: unknown): unknown => {
    if (
      typeof message !== 'object' ||
      message === null ||
      Array.isArray(message) ||
      'sessionId' in message
    ) {
      return message;
    }
    const sessionId = latestQueryBuilderSessionId();
    return sessionId === undefined ? message : { ...message, sessionId };
  };
  const fake: FakeWebviewPanel = {
    panel,
    htmlHistory,
    posted,
    isDisposed: () => disposed,
    revealCount: () => reveals,
    receive: (message) => messages.fire(withCurrentSessionId(message)),
    receiveRaw: (message) => messages.fire(message),
  };
  return fake;
}

/** Подменяет `vscode.window.createWebviewPanel`; `restore()` возвращает оригинал. */
export function installFakeWebviewPanels(): FakeWebviewPanelFactory {
  const windowRef = vscode.window as Pick<typeof vscode.window, 'createWebviewPanel'>;
  const original = windowRef.createWebviewPanel;
  const factory: FakeWebviewPanelFactory = {
    panels: [],
    onHtml: () => undefined,
    restore: () => { windowRef.createWebviewPanel = original; },
  };
  windowRef.createWebviewPanel = (_viewType: string, title: string) => {
    const fake = createFakePanel(title, (panel) => factory.onHtml(panel));
    factory.panels.push(fake);
    return fake.panel;
  };
  return factory;
}
