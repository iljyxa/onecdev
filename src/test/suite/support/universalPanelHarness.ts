/**
 * Обвязка для тестов контекстного меню `UniversalPanelViewProvider`
 * (`resolveWebviewView` встраивает начальное состояние дерева
 * (`rootNodes[].actions`) в HTML, а дочерние узлы приходят сообщением
 * `childrenLoaded` — то же самое, что делает `universalPanelCfFileMenu.test.ts`).
 *
 * Дерево строится РЕАЛЬНЫМ `MetadataTreeProvider` над двумя настоящими
 * фикстурами `example/` — основной конфигурацией 2.20 и расширением EVOLC 2.21
 * (полная 2.21-конфигурация — 44 000+ объектов, разбор которых несопоставим с
 * задачей теста). Единственная внешняя недоступная система — сам `WebviewView`:
 * в headless-хосте видимой панели нет, поэтому `webview` реализован вручную с
 * настоящей семантикой (`postMessage` копит историю).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigEntry } from '../../../infra/fs/ConfigLocator';
import { GitMetadataStatusService } from '../../../infra/git/GitMetadataStatusService';
import { MetadataTreeProvider } from '../../../ui/tree/MetadataTreeProvider';
import type { MetadataNode } from '../../../ui/tree/TreeNode';
import {
  UniversalPanelViewProvider,
  type UniversalPanelProjectServices,
} from '../../../ui/views/universal/UniversalPanelViewProvider';
import { UnloadedChangesScanner } from '../../../infra/cache/UnloadedChangesScanner';
import type { NavigatorToolbarContext } from '../../../ui/views/universal/navigatorToolbarActions';
import { WorkingSetFilterController } from '../../../ui/tree/WorkingSetFilterController';

const EXTENSION_ROOT = path.resolve(__dirname, '../../../../');
const CF_ROOT = path.resolve(EXTENSION_ROOT, 'example/2.20/src/cf');
const CFE_EVOLC_ROOT = path.resolve(EXTENSION_ROOT, 'example/2.21/src/cfe/EVOLC');

export interface ActionDto {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly icon?: { readonly kind: string; readonly name?: string };
  readonly group?: string;
  readonly children?: readonly ActionDto[];
}

/** Листья меню узла в порядке показа: подменю раскрываются на месте (#187). */
export function flattenMenu(actions: readonly ActionDto[]): ActionDto[] {
  return actions.flatMap((action) => (action.children ? flattenMenu(action.children) : [action]));
}

export interface TreeNodeDtoLike {
  readonly id: string;
  readonly key: string;
  readonly nativeMenuContext?: Readonly<Record<string, string | boolean>>;
  readonly kind?: string;
  readonly label: string;
  readonly actions: readonly ActionDto[];
  readonly inlineActions?: readonly ActionDto[];
}

interface InitialStateLike {
  readonly state: {
    readonly rootNodes: readonly TreeNodeDtoLike[];
    readonly selectedNodeId?: string | null;
    readonly projectId?: string;
    readonly treeGeneration?: number;
  };
}

interface ChildrenLoadedMessage {
  readonly type: 'childrenLoaded';
  readonly nodeId: string;
  readonly children: readonly TreeNodeDtoLike[];
  readonly done: boolean;
}

export interface UniversalPanelFixture {
  readonly initialState: {
    readonly state: {
      readonly selectedNodeId?: string | null;
      readonly projectId?: string;
      readonly treeGeneration?: number;
    };
  };
  readonly rootNodes: readonly TreeNodeDtoLike[];
  readonly provider: UniversalPanelViewProvider;
  readonly treeProvider: MetadataTreeProvider;
  setVisible(visible: boolean): void;
  toggleWorkingSetFilter(): Promise<void>;
  /** Сообщение webview → host (как `MessageBus.send`). */
  send(message: unknown): void;
  executeNativeFormMenuAction(actionId: string, context: unknown): Promise<void>;
  /** Загружает дочерние узлы через протокол webview и возвращает их (как это делает UI при раскрытии). */
  loadChildren(nodeId: string): Promise<readonly TreeNodeDtoLike[]>;
  /** Отправляет request webview → расширение (как UI по кнопке). */
  sendRequest(name: string, payload?: unknown): void;
  /** Все сообщения, отправленные провайдером в webview. */
  readonly postedMessages: readonly unknown[];
  dispose(): void;
}

/**
 * Ждёт появления значения, опрашивая очередь микрозадач: возвращает управление
 * сразу, как только условие выполнено. Тайм-аут — страховка от зависания
 * (тест должен падать с внятным текстом, а не висеть), а не единица ожидания.
 */
async function waitFor<T>(probe: () => T | undefined, failureMessage: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(failureMessage);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function createFakeMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue?: T): T => (store.has(key) ? (store.get(key) as T) : (defaultValue as T)),
    update: (key: string, value: unknown) => { store.set(key, value); return Promise.resolve(); },
    keys: () => [...store.keys()],
  };
}

function extractInitialState(html: string): InitialStateLike {
  const match = /<script[^>]*id="onecdev-initial-state"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!match) {
    throw new Error(`в HTML не найден блок начального состояния: ${html.slice(0, 200)}...`);
  }
  return JSON.parse(match[1]) as InitialStateLike;
}

export function createUniversalPanelFixture(
  state = createFakeMemento(),
  selectPropertiesNode: (node: MetadataNode | undefined) => void = () => undefined,
  entries: ConfigEntry[] = [
    { kind: 'cf', rootPath: CF_ROOT },
    { kind: 'cfe', rootPath: CFE_EVOLC_ROOT },
  ],
  projects?: UniversalPanelProjectServices,
  getToolbarContext?: () => Omit<NavigatorToolbarContext, 'standalone'>,
): UniversalPanelFixture {
  const cacheRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-universal-panel-')));
  const treeProvider = new MetadataTreeProvider(entries, vscode.Uri.file(EXTENSION_ROOT), cacheRoot);

  const standaloneStatus = {
    configured: false,
    state: 'unconfigured' as const,
    message: '',
    pid: null,
    url: null,
    settings: {
      ibsrvPath: '', platformPath: '', dataPath: '', databasePath: '',
      httpAddress: '', httpPort: 0, httpBase: '', name: '',
      distributeLicenses: 'deny' as const, scheduleJobs: 'deny' as const,
    },
    logPath: '',
  };

  // Контроллер и провайдер ссылаются друг на друга: провайдер создаётся следующим.
  const providerRef: { current?: UniversalPanelViewProvider } = {};
  // Реальный контроллер фильтра: у фикстур `example/` в временном проекте нет хеш-кэша.
  const workingSetFilter = new WorkingSetFilterController({
    scanner: new UnloadedChangesScanner(cacheRoot),
    treeProvider,
    onDidChangeStatus: () => providerRef.current?.refresh(),
  });
  const provider = new UniversalPanelViewProvider(vscode.Uri.file(EXTENSION_ROOT), {
    state,
    treeProvider,
    setTreeMessage: () => undefined,
    isProjectInitialized: () => true,
    getToolbarContext,
    getStandaloneServerStatus: () => standaloneStatus,
    refreshStandaloneServerStatus: () => Promise.resolve(standaloneStatus),
    getProcessingState: () => ({ active: false }),
    gitMetadataStatusService: new GitMetadataStatusService(EXTENSION_ROOT),
    refreshActionsView: () => undefined,
    selectPropertiesNode,
    workingSetFilter,
    projects,
  });
  providerRef.current = provider;

  const postedMessages: unknown[] = [];
  let currentTreeGeneration = 0;
  const messageEmitter = new vscode.EventEmitter<unknown>();
  const webview: vscode.Webview = {
    options: {},
    html: '',
    cspSource: 'vscode-webview://fake',
    onDidReceiveMessage: messageEmitter.event,
    postMessage: (message: unknown) => {
      postedMessages.push(message);
      const state = (message as { state?: { treeGeneration?: unknown } } | null)?.state;
      if (typeof state?.treeGeneration === 'number') {
        currentTreeGeneration = state.treeGeneration;
      }
      return Promise.resolve(true);
    },
    asWebviewUri: (uri: vscode.Uri) => uri,
  };
  const visibilityEmitter = new vscode.EventEmitter<void>();
  const disposeEmitter = new vscode.EventEmitter<void>();
  const webviewView = {
    webview,
    visible: true,
    onDidChangeVisibility: visibilityEmitter.event,
    onDidDispose: disposeEmitter.event,
  };
  provider.resolveWebviewView(webviewView as unknown as vscode.WebviewView);
  const initialState = extractInitialState(webview.html);
  currentTreeGeneration = initialState.state.treeGeneration ?? currentTreeGeneration;

  // Сообщение webview по умолчанию несёт актуальное поколение снимка; тест
  // устаревшего сообщения может передать прежнее поколение явно.
  const withTreeGeneration = (message: unknown): unknown => {
    if (typeof message !== 'object' || message === null) {
      return message;
    }
    const record = message as Record<string, unknown>;
    if ((record.type === 'command' || record.type === 'request') && record.treeGeneration === undefined) {
      return { ...record, treeGeneration: currentTreeGeneration };
    }
    return message;
  };

  let requestCounter = 0;
  return {
    initialState: { state: initialState.state },
    rootNodes: initialState.state.rootNodes,
    provider,
    treeProvider,
    setVisible: (visible) => {
      webviewView.visible = visible;
      visibilityEmitter.fire();
    },
    toggleWorkingSetFilter: () => workingSetFilter.toggle(),
    postedMessages,
    sendRequest: (name: string, payload?: unknown) => {
      requestCounter += 1;
      messageEmitter.fire(withTreeGeneration({ type: 'request', requestId: `${name}-${String(requestCounter)}`, name, payload }));
    },
    executeNativeFormMenuAction: (actionId, context) => provider.executeNativeFormMenuAction(actionId, context),
    send: (message: unknown) => messageEmitter.fire(withTreeGeneration(message)),
    loadChildren: async (nodeId: string) => {
      requestCounter += 1;
      messageEmitter.fire(withTreeGeneration({
        type: 'request',
        requestId: `load-${String(requestCounter)}`,
        name: 'loadChildren',
        payload: { nodeId },
      }));
      // Провайдер шлёт детей НЕСКОЛЬКИМИ чанками асинхронно и закрывает серию
      // чанком `done: true`. Ждём именно его, а не «достаточную» паузу: пауза
      // угадывает тайминг и на загруженной машине даёт флейк, причём молчаливый
      // — тест увидел бы часть детей и счёл её полным ответом.
      const finalChunk = await waitFor(
        () => postedMessages.find(
          (item): item is ChildrenLoadedMessage =>
            typeof item === 'object' && item !== null
            && (item as { type?: string }).type === 'childrenLoaded'
            && (item as { nodeId?: string }).nodeId === nodeId
            && (item as { done?: boolean }).done === true
        ),
        `не получено завершающее сообщение childrenLoaded (done) для узла ${nodeId}`
      );
      const children = postedMessages.filter(
        (item): item is ChildrenLoadedMessage =>
          typeof item === 'object' && item !== null
          && (item as { type?: string }).type === 'childrenLoaded'
          && (item as { nodeId?: string }).nodeId === nodeId
      ).flatMap((message) => [...message.children]);
      return children.length > 0 ? children : [...finalChunk.children];
    },
    dispose: () => {
      disposeEmitter.fire();
      provider.dispose();
      messageEmitter.dispose();
      visibilityEmitter.dispose();
      disposeEmitter.dispose();
      workingSetFilter.dispose();
      treeProvider.dispose();
      fs.rmSync(cacheRoot, { recursive: true, force: true });
    },
  };
}
