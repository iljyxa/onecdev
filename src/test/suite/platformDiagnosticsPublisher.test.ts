import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  PLATFORM_DIAGNOSTICS_COLLECTION,
  PLATFORM_DIAGNOSTICS_SOURCE,
  PlatformDiagnosticsPublisher,
} from '../../ui/diagnostics/PlatformDiagnosticsPublisher';
import type { PlatformCheckDiagnostic } from '../../infra/platform';
import { removePathWithRetries } from '../../infra/fs/PathRemoval';

suite('PlatformDiagnosticsPublisher — отдельная коллекция Problems', () => {
  let root: string;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecdev-platform-diag-'));
  });

  teardown(() => {
    removePathWithRetries(root);
  });

  test('публикует ошибки/предупреждения в файлы модулей, сохраняет source и снимает устаревшие', () => {
    const modulePath = path.join(root, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl');
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    fs.writeFileSync(modulePath, 'А = ;\n', 'utf-8');

    const publisher = new PlatformDiagnosticsPublisher();
    try {
      publisher.publish(root, [
        {
          objectPath: 'Справочник.Валюты.МодульОбъекта',
          relativePath: path.join('Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl'),
          line: 2,
          column: 3,
          severity: 'error',
          message: 'Ожидается выражение',
          checkScope: 'Сервер',
          snippet: 'А =<<?>> ;',
        },
        {
          objectPath: 'Справочник.Неизвестный.МодульМенеджера',
          line: undefined,
          severity: 'warning',
          message: 'Пустой обработчик',
        },
        {
          objectPath: 'НеизвестныйТип.X.Модуль',
          severity: 'error',
          message: 'Ошибка без пути',
        },
      ]);

      const moduleDiagnostics = vscode.languages.getDiagnostics(vscode.Uri.file(modulePath));
      assert.strictEqual(moduleDiagnostics.length, 1);
      const [published] = moduleDiagnostics;
      assert.strictEqual(published.source, PLATFORM_DIAGNOSTICS_SOURCE);
      assert.strictEqual(published.severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(published.message, 'Ожидается выражение\nА =<<?>> ;');
      assert.strictEqual(published.code, 'Сервер');
      assert.strictEqual(published.range.start.line, 1);
      assert.strictEqual(published.range.start.character, 2);
      assert.strictEqual(published.range.end.character, 3);

      const managerDiagnostics = vscode.languages.getDiagnostics(
        vscode.Uri.file(path.join(root, 'Catalogs', 'Неизвестный', 'Ext', 'ManagerModule.bsl'))
      );
      assert.strictEqual(managerDiagnostics[0].severity, vscode.DiagnosticSeverity.Warning);
      assert.strictEqual(managerDiagnostics[0].range.start.line, 0);
      assert.strictEqual(managerDiagnostics[0].range.start.character, 0);
      assert.strictEqual(managerDiagnostics[0].code, 'Справочник.Неизвестный.МодульМенеджера');

      const fallbackDiagnostics = vscode.languages.getDiagnostics(
        vscode.Uri.file(path.join(root, 'Configuration.xml'))
      );
      assert.strictEqual(fallbackDiagnostics.length, 1);
      assert.match(fallbackDiagnostics[0].message, /НеизвестныйТип\.X\.Модуль: Ошибка без пути/);

      publisher.clear();
      assert.strictEqual(vscode.languages.getDiagnostics(vscode.Uri.file(modulePath)).length, 0);

      publisher.publish(root, []);
      assert.strictEqual(vscode.languages.getDiagnostics(vscode.Uri.file(modulePath)).length, 0);
      assert.strictEqual(
        PLATFORM_DIAGNOSTICS_COLLECTION,
        'onecdev-platform-check',
        'коллекция должна быть отдельной от bsl-analyzer'
      );
    } finally {
      publisher.dispose();
    }
  });

  test('поддерживает внедрённую коллекцию, пересобирает путь из objectPath и очищает перед публикацией', () => {
    const calls: { clear: number; set: [string, vscode.Diagnostic[]][]; disposed: boolean } = {
      clear: 0,
      set: [],
      disposed: false,
    };
    const collection = {
      clear: () => {
        calls.clear += 1;
      },
      set: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]) => {
        calls.set.push([uri.fsPath, [...diagnostics]]);
      },
      dispose: () => {
        calls.disposed = true;
      },
    } as unknown as vscode.DiagnosticCollection;

    const publisher = new PlatformDiagnosticsPublisher(collection);
    publisher.publish(root, [
      {
        objectPath: 'Справочник.Валюты.МодульОбъекта',
        severity: 'error',
        message: 'Без относительного пути',
      },
    ] satisfies PlatformCheckDiagnostic[]);

    assert.strictEqual(calls.clear, 1);
    assert.strictEqual(calls.set.length, 1);
    assert.strictEqual(
      calls.set[0][0],
      vscode.Uri.file(path.join(root, 'Catalogs', 'Валюты', 'Ext', 'ObjectModule.bsl')).fsPath
    );
    assert.strictEqual(calls.set[0][1][0].message, 'Без относительного пути');

    publisher.publish(root, []);
    assert.strictEqual(calls.clear, 2);
    publisher.dispose();
    assert.strictEqual(calls.disposed, true);
  });
});
