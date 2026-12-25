import * as assert from 'assert';
import * as vscode from 'vscode';
import { chooseConflictResolutionModal, confirmRollbackModal, showNotification } from '../../ui/commands/repository/RepositoryFileSyncDialogs';
import {
  DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
  createNonInteractiveRepositoryDeps,
  createRepositoryFeedbackCollector,
} from '../../ui/commands/repository/RepositoryFileSyncShared';
import { UiInteractionGuard } from './support/uiInteractionGuard';

/**
 * `RepositoryFileSyncDialogs.listFiles` — единственная функция файла вне
 * защитной зоны "c8 ignore" (модальные диалоги vscode не автоматизируются в
 * тестовом хосте, см. комментарий в самом файле, CLAUDE.md п.4), но сама она
 * НЕ обращается к vscode — чистое форматирование списка путей. Проверяется
 * через реально экспортированные `chooseConflictResolutionModal`/
 * `confirmRollbackModal` с подменённым `vscode.window.showWarningMessage`
 * (тот же приём, что `editorReadonlyController.test.ts`/`bslReadonlyGuard.test.ts`
 * применяют к `vscode.commands.executeCommand`) — реальный модальный диалог не
 * показывается, но `listFiles` действительно выполняется и формирует `detail`.
 */
suite('RepositoryFileSyncDialogs — listFiles (через chooseConflictResolutionModal/confirmRollbackModal)', () => {
  function stubShowWarningMessage(capture: (detail: string) => void, resolveWith: string): () => void {
    const original = vscode.window.showWarningMessage;
    (vscode.window as { showWarningMessage: typeof vscode.window.showWarningMessage }).showWarningMessage = (
      _message: string,
      options: { detail?: string }
    ) => {
      capture(options.detail ?? '');
      return Promise.resolve(resolveWith);
    };
    return () => {
      (vscode.window as { showWarningMessage: typeof vscode.window.showWarningMessage }).showWarningMessage = original;
    };
  }

  test('список из ≤10 файлов выводится целиком, без сообщения об остатке', async () => {
    let detail = '';
    const restore = stubShowWarningMessage((value) => { detail = value; }, 'Заменить');
    try {
      const files = Array.from({ length: 3 }, (_v, i) => `Catalogs/Объект${String(i + 1)}.xml`);
      const choice = await chooseConflictResolutionModal({ operationLabel: 'Захват', objectLabel: 'Тест', conflictCount: files.length, files });

      assert.strictEqual(choice, 'replace');
      files.forEach((file) => assert.ok(detail.includes(file), `detail должен содержать "${file}"`));
      assert.ok(!detail.includes('и ещё'), 'При ≤10 файлах сообщения об остатке быть не должно.');
    } finally {
      restore();
    }
  });

  test('список из >10 файлов обрезается до 10 с сообщением "… и ещё N"', async () => {
    let detail = '';
    const restore = stubShowWarningMessage((value) => { detail = value; }, 'Оставить изменения');
    try {
      const files = Array.from({ length: 13 }, (_v, i) => `Catalogs/Объект${String(i + 1)}.xml`);
      const choice = await confirmRollbackModal({ objectLabel: 'Тест', objectCount: 1, changedCount: 13, missingCount: 0, extraCount: 0, files });

      assert.strictEqual(choice, false);
      files.slice(0, 10).forEach((file) => assert.ok(detail.includes(file), `detail должен содержать "${file}"`));
      assert.ok(!detail.includes(files[10]), 'Файлы сверх лимита не должны попадать в список целиком.');
      assert.ok(detail.includes('… и ещё 3'), `detail должен упоминать остаток: "${detail}"`);
    } finally {
      restore();
    }
  });
});

/**
 * N4 (issue #1, раздел 10, попутная находка reviewer): `showNotification`
 * принимает функцию показа ЧЕРЕЗ ПАРАМЕТР — vscode.window не используется напрямую,
 * поэтому она тестируется юнит-тестом с внедрённым `show`, а не через vscode-стаб
 * (см. решение оркестратора — функция должна покинуть c8-ignore-блок файла).
 */
suite('RepositoryFileSyncDialogs — showNotification (внедрённый show, issue #1, N4)', () => {
  test('без actions — show вызывается с одним сообщением, без пунктов меню', async () => {
    const calls: unknown[][] = [];
    const show = (...args: unknown[]): Thenable<string | undefined> => {
      calls.push(args);
      return Promise.resolve(undefined);
    };

    showNotification(show, 'Сообщение без действий');
    await Promise.resolve();

    assert.deepStrictEqual(calls, [['Сообщение без действий']]);
  });

  test('с actions — show вызывается с метками кнопок; закрытие без выбора (undefined) не запускает ни один callback', async () => {
    let ranA = false;
    let ranB = false;
    const show = (_message: string, ...items: string[]): Thenable<string | undefined> => {
      assert.deepStrictEqual(items, ['A', 'B']);
      return Promise.resolve(undefined);
    };

    showNotification(show, 'Сообщение с действиями', [
      { label: 'A', run: () => { ranA = true; } },
      { label: 'B', run: () => { ranB = true; } },
    ]);
    await Promise.resolve();

    assert.strictEqual(ranA, false);
    assert.strictEqual(ranB, false);
  });

  test('выбор конкретного действия запускает ИМЕННО его callback, остальные не трогает', async () => {
    let ranA = false;
    let ranB = false;
    const show = (): Thenable<string | undefined> => Promise.resolve('B');

    showNotification(show, 'Сообщение', [
      { label: 'A', run: () => { ranA = true; } },
      { label: 'B', run: () => { ranB = true; } },
    ]);
    await Promise.resolve();

    assert.strictEqual(ranA, false);
    assert.strictEqual(ranB, true);
  });
});

suite('RepositoryFileSyncDialogs — UI- и MCP-профили (#315)', () => {
  test('MCP-профиль не вызывает окна/уведомления и не открывает сравнение', async () => {
    const ui = new UiInteractionGuard();
    try {
      const capture = createRepositoryFeedbackCollector();
      const changed: string[] = [];
      const units: string[] = [];
      const deps = createNonInteractiveRepositoryDeps({
        ...DEFAULT_REPOSITORY_FILE_SYNC_DEPS,
        onChangedFiles: (files) => { changed.push(...files); },
        onAffectedUnits: (affected) => { units.push(...affected); },
      }, capture);
      deps.notifyInfo('info', [{ label: 'Сравнить', run: () => { throw new Error('действие UI не должно запускаться'); } }]);
      deps.notifyWarning('warn');
      deps.notifyError('err');
      deps.notifyBusy('busy');
      deps.onChangedFiles?.(['a', 'b']);
      deps.onChangedFiles?.(['b']);
      deps.onAffectedUnits?.(['u1', 'u2']);
      deps.onAffectedUnits?.(['u2']);
      await deps.openDiffs([{
        title: 't', local: 'l', repository: 'r', projectSide: 'local', writable: true,
      }], () => undefined);
      const choice = await deps.chooseConflictResolution({
        operationLabel: 'Захват', objectLabel: 'Тест', conflictCount: 1, files: ['a'],
      });
      const rollback = await deps.confirmRollback({
        objectLabel: 'Тест', objectCount: 1, changedCount: 1, missingCount: 0, extraCount: 0, files: ['a'],
      });
      ui.assertNoUi();
      assert.strictEqual(choice, 'keep-local');
      assert.strictEqual(rollback, false);
      assert.deepStrictEqual(capture.messages, ['info', 'busy']);
      assert.deepStrictEqual(capture.warnings, ['warn', 'err']);
      assert.deepStrictEqual(changed, ['a', 'b', 'b']);
      assert.deepStrictEqual(units, ['u1', 'u2', 'u2']);
      assert.deepStrictEqual(capture.changedFiles, ['a', 'b']);
      assert.deepStrictEqual(capture.units, ['u1', 'u2']);
    } finally {
      ui.dispose();
    }
  });

  test('MCP-профиль строит решение конфликта по данным onConflictReport, если merge-отчёт без конфликтов', async () => {
    const capture = createRepositoryFeedbackCollector();
    const decisions: unknown[] = [];
    const deps = createNonInteractiveRepositoryDeps(DEFAULT_REPOSITORY_FILE_SYNC_DEPS, capture, {
      onDecision: (decision) => { decisions.push(decision); },
    });
    const conflict = {
      path: 'Catalogs/X.xml',
      kind: 'conflict-write' as const,
      localPath: '/ws/Catalogs/X.xml',
      repositoryPath: null,
      localHash: 'local',
      repositoryHash: 'repo',
      baseHash: 'base',
      writable: true,
      options: ['compare', 'replace', 'keep-local'] as const,
    };
    deps.onConflictReport?.({
      operation: 'lock', objectLabel: 'X', conflicts: [conflict], choice: 'keep-local',
    });
    deps.onMergeReport?.({
      operation: 'lock', objectLabel: 'X', conflicts: [],
      changedFiles: [], keptLocalFiles: [], backups: [], repositoryCopies: [],
    });
    await Promise.resolve();
    assert.strictEqual(capture.decisions.length, 1);
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(capture.decisions[0].kind, 'conflict-resolution');
    assert.deepStrictEqual(capture.decisions[0].data?.conflicts, [conflict]);
  });

  test('UI-профиль по умолчанию по-прежнему показывает модальные окна', async () => {
    const ui = new UiInteractionGuard();
    try {
      await DEFAULT_REPOSITORY_FILE_SYNC_DEPS.chooseConflictResolution({
        operationLabel: 'Захват', objectLabel: 'Тест', conflictCount: 1, files: ['a'],
      });
      await DEFAULT_REPOSITORY_FILE_SYNC_DEPS.confirmRollback({
        objectLabel: 'Тест', objectCount: 1, changedCount: 1, missingCount: 0, extraCount: 0, files: ['a'],
      });
      assert.strictEqual(ui.violations.filter((item) => item.api === 'showWarningMessage').length, 2);
    } finally {
      ui.dispose();
    }
  });
});
