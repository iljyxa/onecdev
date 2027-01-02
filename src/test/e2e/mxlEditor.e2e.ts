import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { MxlTemplateService } from '../../infra/xml/MxlTemplateService';

interface CdpTarget {
  readonly type?: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

interface MinimalWebSocket {
  addEventListener(type: string, listener: (event: { data?: unknown; message?: string }) => void): void;
  send(data: string): void;
  close(): void;
}

interface CdpResponse {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly context?: { readonly id?: number } };
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message?: string };
}

interface CdpConnection {
  readonly contexts: Set<number>;
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  evaluate<T>(expression: string, contextId: number): Promise<T>;
  close(): void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectCdp(url: string): Promise<CdpConnection> {
  const WebSocketCtor = (globalThis as unknown as {
    WebSocket?: new (targetUrl: string) => MinimalWebSocket;
  }).WebSocket;
  assert.ok(WebSocketCtor !== undefined, 'Глобальный WebSocket недоступен в Extension Host');
  return new Promise((resolve, reject) => {
    const ws = new WebSocketCtor(url);
    const contexts = new Set<number>();
    const pending = new Map<number, {
      readonly resolve: (value: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
    }>();
    let nextId = 1;
    let opened = false;
    const failPending = (error: Error): void => {
      for (const item of pending.values()) {
        item.reject(error);
      }
      pending.clear();
    };
    ws.addEventListener('open', () => {
      opened = true;
      const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
        const id = nextId++;
        return new Promise<Record<string, unknown>>((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      };
      resolve({
        contexts,
        send,
        async evaluate<T>(expression: string, contextId: number): Promise<T> {
          const response = await send('Runtime.evaluate', {
            expression,
            contextId,
            returnByValue: true,
            awaitPromise: true,
          }) as {
            readonly result?: { readonly value?: T };
            readonly exceptionDetails?: { readonly text?: string; readonly exception?: { readonly description?: string } };
          };
          if (response.exceptionDetails !== undefined) {
            throw new Error(response.exceptionDetails.exception?.description
              ?? response.exceptionDetails.text
              ?? 'Ошибка выполнения выражения в webview');
          }
          return response.result?.value as T;
        },
        close() {
          failPending(new Error('CDP-соединение закрыто'));
          ws.close();
        },
      });
    });
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as CdpResponse;
      if (message.method === 'Runtime.executionContextCreated') {
        const id = message.params?.context?.id;
        if (typeof id === 'number') {
          contexts.add(id);
        }
        return;
      }
      if (typeof message.id !== 'number') {
        return;
      }
      const item = pending.get(message.id);
      if (item === undefined) {
        return;
      }
      pending.delete(message.id);
      if (message.error !== undefined) {
        item.reject(new Error(message.error.message ?? 'Ошибка CDP'));
      } else {
        item.resolve(message.result ?? {});
      }
    });
    ws.addEventListener('error', (event) => {
      const error = new Error(`Ошибка WebSocket CDP: ${event.message ?? ''}`);
      if (!opened) {
        reject(error);
      }
      failPending(error);
    });
  });
}

async function listTargets(port: number): Promise<CdpTarget[]> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`);
    if (!response.ok) {
      return [];
    }
    return await response.json() as CdpTarget[];
  } catch {
    return [];
  }
}

async function waitForEditorContext(
  port: number,
  timeoutMs: number
): Promise<{ readonly connection: CdpConnection; readonly contextId: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const targets = await listTargets(port);
    const iframes = targets.filter((target) =>
      target.type === 'iframe'
      && target.url?.startsWith('vscode-webview://') === true
      && typeof target.webSocketDebuggerUrl === 'string');
    for (const target of iframes) {
      const webSocketUrl = target.webSocketDebuggerUrl;
      if (typeof webSocketUrl !== 'string') {
        continue;
      }
      let connection: CdpConnection | undefined;
      try {
        connection = await connectCdp(webSocketUrl);
        await connection.send('Runtime.enable');
        const contextDeadline = Date.now() + 1500;
        while (Date.now() < contextDeadline) {
          for (const contextId of [...connection.contexts]) {
            try {
              const found = await connection.evaluate<boolean>(
                'Boolean(document.querySelector(".mxl-editor"))',
                contextId
              );
              if (found) {
                return { connection, contextId };
              }
            } catch {
              // Контекст ещё инициализируется или не является DOM-окном webview.
            }
          }
          await delay(100);
        }
        connection.close();
        connection = undefined;
      } catch {
        connection?.close();
      }
    }
    await delay(200);
  }
  assert.fail('Не найдено DOM-окно webview редактора MXL');
}

async function waitForValue<T>(
  connection: CdpConnection,
  contextId: number,
  expression: string,
  accept: (value: T) => boolean,
  what: string,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await connection.evaluate<T>(expression, contextId);
    if (accept(last)) {
      return last;
    }
    await delay(100);
  }
  assert.fail(`DOM-условие не выполнено: ${what}; последнее значение: ${JSON.stringify(last)}`);
}

function createFixture(root: string): { readonly descriptorPath: string; readonly templatePath: string } {
  const descriptorPath = path.join(root, 'Макет.xml');
  const templatePath = path.join(root, 'Макет', 'Ext', 'Template.xml');
  const service = new MxlTemplateService();
  fs.mkdirSync(path.dirname(templatePath), { recursive: true });
  service.compile({
    outputPath: templatePath,
    definition: {
      columns: 3,
      areas: [],
      sheet: {
        rows: [
          {
            index: 0,
            cells: [
              { col: 1, text: 'Привет' },
              { col: 2, param: 'Параметр' },
            ],
          },
          { index: 1, cells: [] },
        ],
      },
    },
  });
  fs.writeFileSync(
    descriptorPath,
    '<?xml version="1.0" encoding="UTF-8"?><MetaDataObject><Template><TemplateType>SpreadsheetDocument</TemplateType></Template></MetaDataObject>',
    'utf8'
  );
  return { descriptorPath, templatePath };
}

suite('E2E: визуальный редактор MXL (DOM webview)', function () {
  this.timeout(120_000);

  test('открытие, сетка и пустые ячейки, редактирование, добавление строки и сохранение', async function () {
    const portText = process.env.E2E_MXL_CDP_PORT;
    if (portText === undefined) {
      this.skip();
      return;
    }
    const port = Number(portText);
    assert.ok(Number.isFinite(port) && port > 0);
    const extension = vscode.extensions.getExtension('iljyxa.onecdev');
    assert.ok(extension);
    await extension.activate();

    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspaceRoot !== undefined, 'E2E-окно должно быть открыто на рабочей папке');
    const root = fs.mkdtempSync(path.join(workspaceRoot, '.onecdev-mxl-e2e-'));
    try {
      const fixture = createFixture(root);
      await vscode.commands.executeCommand('onecdev.mxl.openEditor', {
        nodeKind: 'Template',
        xmlPath: fixture.descriptorPath,
        label: 'MXL E2E',
      });
      const { connection, contextId } = await waitForEditorContext(port, 60_000);
      try {
        const cellCount = await waitForValue<number>(
          connection,
          contextId,
          'document.querySelectorAll(".mxl-cell").length',
          (value) => value === 6,
          'отрисованы все 6 ячеек сетки 3×2'
        );
        assert.strictEqual(cellCount, 6);
        const title = await connection.evaluate<string>(
          'String(document.querySelector(".mxl-toolbar .title")?.textContent ?? "")',
          contextId
        );
        assert.ok(title.includes('MXL E2E'), `заголовок редактора: ${title}`);
        const texts = await connection.evaluate<string[]>(
          'Array.from(document.querySelectorAll(".mxl-cell")).map((cell) => (cell.textContent ?? "").trim())',
          contextId
        );
        assert.deepStrictEqual(texts.slice(0, 6), ['Привет', '[Параметр]', '', '', '', '']);
        assert.strictEqual(texts.filter((text) => text.length === 0).length, 4);
        const emptyGeometry = await connection.evaluate<string>(
          '(() => { const cell = document.querySelector("[title=\\"Строка 2, колонка 3\\"]"); return cell ? cell.getAttribute("style") ?? "" : ""; })()',
          contextId
        );
        assert.ok(emptyGeometry.includes('width: 80px'));

        await connection.evaluate<string>(`(() => {
          const cell = document.querySelector('[title="Строка 1, колонка 1"]');
          cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          return 'ok';
        })()`, contextId);
        await waitForValue<number>(
          connection,
          contextId,
          'document.querySelectorAll(".mxl-cell-editor").length',
          (value) => value === 1,
          'открыт редактор ячейки после двойного клика'
        );
        await connection.evaluate<string>(`(() => {
          const input = document.querySelector('.mxl-cell-editor');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, 'Изменено');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return 'ok';
        })()`, contextId);
        await waitForValue<string>(
          connection,
          contextId,
          'String(document.querySelector(\'[title="Строка 1, колонка 1"]\')?.textContent ?? "").trim()',
          (value) => value === 'Изменено',
          'текст ячейки обновлён после редактирования'
        );

        await waitForValue<boolean>(
          connection,
          contextId,
          '(() => { const button = Array.from(document.querySelectorAll(".mxl-toolbar button")).find((item) => (item.textContent ?? "").includes("+ Строка")); return button !== undefined && !button.disabled; })()',
          (value) => value,
          'кнопка добавления строки доступна'
        );
        await connection.evaluate<string>(`(() => {
          const button = Array.from(document.querySelectorAll('.mxl-toolbar button')).find((item) => (item.textContent ?? '').includes('+ Строка'));
          button.click();
          return 'ok';
        })()`, contextId);
        await waitForValue<number>(
          connection,
          contextId,
          'document.querySelectorAll(".mxl-cell").length',
          (value) => value === 9,
          'после добавления строки отрисованы 9 ячеек'
        );
        const sheetLabel = await waitForValue<string>(
          connection,
          contextId,
          'Array.from(document.querySelectorAll(".mxl-panel")).map((panel) => panel.textContent ?? "").find((text) => text.includes("Строк:")) ?? ""',
          (value) => value.includes('Строк: 3, колонок: 3'),
          'панель листа показывает 3 строки и 3 колонки'
        );
        assert.ok(sheetLabel.includes('Строк: 3, колонок: 3'));

        await connection.evaluate<string>(`(() => {
          const button = Array.from(document.querySelectorAll('.mxl-toolbar button')).find((item) => (item.textContent ?? '').trim() === 'Сохранить');
          button.click();
          return 'ok';
        })()`, contextId);
        const status = await waitForValue<string>(
          connection,
          contextId,
          'String(document.querySelector(".mxl-status")?.textContent ?? "")',
          (value) => value.includes('Макет сохранён'),
          'статус успешного сохранения макета'
        );
        assert.ok(status.includes('Макет сохранён'));

        const service = new MxlTemplateService();
        const saved = service.decompile({ templatePath: fixture.templatePath });
        assert.strictEqual(saved.sheet.rows.length, 3);
        assert.strictEqual(saved.sheet.rows[0].cells.find((cell) => cell.col === 1)?.text, 'Изменено');
        assert.strictEqual(saved.sheet.rows.some((row) => row.index === 2), true);
        const validation = service.validate({ templatePath: fixture.templatePath, detailed: true });
        assert.strictEqual(validation.errors, 0);
      } finally {
        connection.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
