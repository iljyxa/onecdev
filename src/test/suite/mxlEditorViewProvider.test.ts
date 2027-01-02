import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { MxlEditorStatusKind, MxlEditorValidationIssueDto } from '../../domain/mxl/MxlEditorProtocol';
import type { MxlEditorStateDto } from '../../domain/mxl/MxlEditorProtocol';
import {
  MxlTemplateService,
  type MxlCanonicalDefinition,
  type MxlCompileOptions,
  type MxlCompileResult,
  type MxlValidationOptions,
  type MxlValidationResult,
} from '../../infra/xml/MxlTemplateService';
import {
  MxlEditorViewProvider,
  type MxlEditorProjectServices,
  type MxlEditorRepositoryLock,
  type MxlEditorSupportLock,
} from '../../ui/views/mxl/MxlEditorViewProvider';
import {
  type FakeWebviewPanel,
  type FakeWebviewPanelFactory,
  installFakeWebviewPanels,
  readInitialState,
} from './support/fakeWebviewPanel';

const ROOT = path.resolve(__dirname, '../../../');
const EXTENSION_URI = vscode.Uri.file(ROOT);
const FIXTURES = path.join(ROOT, 'src/test/fixtures/mxl');

function withTempDir(prefix: string, run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function createTemplate(root: string, name = 'Макет'): {
  readonly dir: string;
  readonly descriptorPath: string;
  readonly templatePath: string;
  readonly raw: string;
} {
  const descriptorPath = path.join(root, `${name}.xml`);
  const templatePath = path.join(root, name, 'Ext', 'Template.xml');
  fs.mkdirSync(path.dirname(templatePath), { recursive: true });
  const raw = fs.readFileSync(path.join(FIXTURES, 'rich-2.20.xml'), 'utf8');
  fs.writeFileSync(templatePath, raw, 'utf8');
  fs.writeFileSync(
    descriptorPath,
    '<?xml version="1.0" encoding="UTF-8"?><MetaDataObject><Template><TemplateType>SpreadsheetDocument</TemplateType></Template></MetaDataObject>',
    'utf8'
  );
  return { dir: root, descriptorPath, templatePath, raw };
}

function lastState(panel: FakeWebviewPanel): MxlEditorStateDto {
  for (let index = panel.posted.length - 1; index >= 0; index -= 1) {
    const message = panel.posted[index] as { type?: string; state?: MxlEditorStateDto };
    if (message.type === 'mxlEditorState' && message.state !== undefined) {
      return message.state;
    }
  }
  assert.fail('В posted нет состояния MXL');
}

function lastStatus(panel: FakeWebviewPanel): {
  readonly kind: MxlEditorStatusKind;
  readonly message: string;
  readonly issues?: readonly MxlEditorValidationIssueDto[];
} {
  for (let index = panel.posted.length - 1; index >= 0; index -= 1) {
    const message = panel.posted[index] as {
      type?: string;
      kind?: MxlEditorStatusKind;
      message?: string;
      issues?: readonly MxlEditorValidationIssueDto[];
    };
    if (message.type === 'mxlEditorStatus' && message.kind !== undefined && message.message !== undefined) {
      return {
        kind: message.kind,
        message: message.message,
        ...(message.issues !== undefined ? { issues: message.issues } : {}),
      };
    }
  }
  assert.fail('В posted нет статуса MXL');
}

function postedCount(panel: FakeWebviewPanel): number {
  return panel.posted.length;
}

function createService(overrides: {
  compileImpl?: (options: MxlCompileOptions) => MxlCompileResult;
  decompileImpl?: (options: { templatePath: string }) => MxlCanonicalDefinition;
  validateImpl?: (options: MxlValidationOptions) => MxlValidationResult;
} = {}): MxlTemplateService {
  const real = new MxlTemplateService();
  let compileImpl = overrides.compileImpl ?? ((options: MxlCompileOptions) => real.compile(options));
  let decompileImpl = overrides.decompileImpl ?? ((options: { templatePath: string }) => real.decompile(options));
  let validateImpl = overrides.validateImpl ?? ((options: MxlValidationOptions) => real.validate(options));
  const service = {
    compile: (options: MxlCompileOptions) => compileImpl(options),
    decompile: (options: { templatePath: string }) => decompileImpl(options),
    validate: (options: MxlValidationOptions) => validateImpl(options),
    info: (options: Parameters<MxlTemplateService['info']>[0]) => real.info(options),
    setCompile: (impl: (options: MxlCompileOptions) => MxlCompileResult) => { compileImpl = impl; },
    setDecompile: (impl: (options: { templatePath: string }) => MxlCanonicalDefinition) => { decompileImpl = impl; },
    setValidate: (impl: (options: MxlValidationOptions) => MxlValidationResult) => { validateImpl = impl; },
  };
  return service;
}

type MutableService = MxlTemplateService & {
  setCompile(impl: (options: MxlCompileOptions) => MxlCompileResult): void;
  setDecompile(impl: (options: { templatePath: string }) => MxlCanonicalDefinition): void;
  setValidate(impl: (options: MxlValidationOptions) => MxlValidationResult): void;
};

suite('MxlEditorViewProvider: webview-редактор табличных документов', function () {
  this.timeout(20_000);
  let panels: FakeWebviewPanelFactory;
  const providers: MxlEditorViewProvider[] = [];

  setup(() => {
    panels = installFakeWebviewPanels();
  });

  teardown(() => {
    while (providers.length > 0) {
      providers.pop()?.dispose();
    }
    panels.restore();
  });

  function createProvider(options: {
    service?: MxlTemplateService;
    supportService?: MxlEditorSupportLock;
    repositoryService?: MxlEditorRepositoryLock;
    resolveProject?: (descriptorPath: string) => MxlEditorProjectServices | undefined;
    afterMutation?: (changedFiles: readonly string[]) => void;
  } = {}): MxlEditorViewProvider {
    const provider = new MxlEditorViewProvider({
      mxlTemplateService: options.service ?? createService(),
      ...(options.supportService !== undefined ? { supportService: options.supportService } : {}),
      ...(options.repositoryService !== undefined ? { repositoryService: options.repositoryService } : {}),
      ...(options.resolveProject !== undefined ? { resolveProject: options.resolveProject } : {}),
      extensionUri: EXTENSION_URI,
      ...(options.afterMutation !== undefined ? { afterMutation: options.afterMutation } : {}),
    });
    providers.push(provider);
    return provider;
  }

  test('открывает макет, отдаёт состояние, выбирает ячейки, редактирует, отменяет и повторяет', () => {
    withTempDir('onecdev-mxl-provider-edit-', (temp) => {
      const file = createTemplate(temp);
      const provider = createProvider();
      assert.strictEqual(provider.show('Печать', file.descriptorPath), true);
      assert.strictEqual(panels.panels.length, 1);
      const panel = panels.panels[0];
      const initial = readInitialState(panel.htmlHistory[0]) as MxlEditorStateDto;
      assert.strictEqual(initial.title, 'Печать');
      assert.strictEqual(initial.fileName, 'Макет');
      assert.strictEqual(initial.readonly, false);
      assert.strictEqual(initial.readonlyReason, undefined);
      assert.strictEqual(initial.dirty, false);
      assert.strictEqual(initial.canUndo, false);
      assert.strictEqual(initial.canRedo, false);
      assert.strictEqual(initial.externalChange, false);
      assert.deepStrictEqual(initial.selection, { row: 0, col: 1 });
      assert.deepStrictEqual(initial.propertySections.map((section) => section.title), [
        'Содержимое', 'Шрифт', 'Выравнивание и перенос', 'Рамка и фон', 'Объединение',
      ]);
      assert.strictEqual(initial.areas.length, 3);
      assert.deepStrictEqual(initial.parameters, ['Номер', 'Номенклатура', 'Количество']);
      assert.deepStrictEqual(initial.details, ['Номенклатура->Строка.Номенклатура']);
      assert.strictEqual(initial.rowCount, 3);
      assert.strictEqual(initial.columnCount, 4);
      assert.strictEqual(initial.selectedRowHeight, 30);
      assert.strictEqual(initial.selectedColumnWidth, null);

      panel.receive({ type: 'ready' });
      assert.strictEqual(lastState(panel).sessionId, initial.sessionId);

      panel.receiveRaw({ type: 'nonsense', sessionId: initial.sessionId });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /Некорректное сообщение/);

      const beforeWrongSession = postedCount(panel);
      panel.receiveRaw({ type: 'save', sessionId: initial.sessionId + 100 });
      assert.strictEqual(postedCount(panel), beforeWrongSession);

      panel.receive({ type: 'selectCell', row: 0, col: 2 });
      let state = lastState(panel);
      assert.deepStrictEqual(state.selection, { row: 0, col: 2 });
      assert.strictEqual(state.selectedColumnWidth, 120);
      assert.strictEqual(state.selectedRowHeight, 30);
      assert.ok(state.propertySections.some((section) => section.controls.some((control) => control.id === 'color')));

      panel.receive({ type: 'selectCell', row: 1, col: 1 });
      state = lastState(panel);
      assert.deepStrictEqual(state.selection, { row: 1, col: 1 });
      assert.strictEqual(state.selectedRowHeight, null);
      assert.strictEqual(state.selectedColumnWidth, null);

      for (const cell of [
        { row: -1, col: 1 },
        { row: 3, col: 1 },
        { row: 0, col: 0 },
        { row: 0, col: 5 },
      ]) {
        panel.receive({ type: 'selectCell', ...cell });
        assert.strictEqual(lastStatus(panel).kind, 'error');
        assert.match(lastStatus(panel).message, /Ячейка вне диапазона/);
      }

      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Новый заголовок' } });
      state = lastState(panel);
      assert.strictEqual(state.dirty, true);
      assert.strictEqual(state.canUndo, true);
      assert.strictEqual(state.canRedo, false);
      const editedSheet = state.definition.sheet;
      assert.ok(editedSheet !== undefined);
      assert.strictEqual(editedSheet.rows[0].cells[0].template, 'Новый заголовок');
      assert.strictEqual(editedSheet.rows[0].cells[0].text, undefined);

      panel.receive({ type: 'edit', operation: { kind: 'setCellProperty', row: 0, col: 1, property: 'color', value: '#ff0000' } });
      state = lastState(panel);
      const styledSheet = state.definition.sheet;
      assert.ok(styledSheet !== undefined);
      const editedStyle = styledSheet.rows[0].cells[0].style;
      assert.ok(editedStyle !== undefined);
      assert.strictEqual(state.definition.styles?.[editedStyle]?.color, '#ff0000');

      panel.receive({ type: 'edit', operation: { kind: 'setColumnWidth', col: 1, width: 50 } });
      state = lastState(panel);
      assert.strictEqual(state.selectedColumnWidth, 50);

      panel.receive({ type: 'edit', operation: { kind: 'setRowHeight', row: 1, height: 25 } });
      state = lastState(panel);
      assert.strictEqual(state.selectedRowHeight, 25);

      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 99, col: 1, value: 'X' } });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /Строка 99 вне диапазона/);

      panel.receive({ type: 'undo' });
      state = lastState(panel);
      assert.strictEqual(state.selectedRowHeight, null);
      assert.strictEqual(state.canRedo, true);
      panel.receive({ type: 'redo' });
      state = lastState(panel);
      assert.strictEqual(state.selectedRowHeight, 25);
      const beforeNoRedo = postedCount(panel);
      panel.receive({ type: 'redo' });
      assert.strictEqual(postedCount(panel), beforeNoRedo);

      panel.receive({ type: 'undo' });
      panel.receive({ type: 'undo' });
      panel.receive({ type: 'undo' });
      panel.receive({ type: 'undo' });
      state = lastState(panel);
      assert.strictEqual(state.dirty, false);
      assert.strictEqual(state.canUndo, false);
      const beforeNoUndo = postedCount(panel);
      panel.receive({ type: 'undo' });
      assert.strictEqual(postedCount(panel), beforeNoUndo);

      panel.receive({ type: 'selectCell', row: 0, col: 1 });
      panel.receive({ type: 'edit', operation: { kind: 'addRow', afterRow: -1 } });
      panel.receive({ type: 'edit', operation: { kind: 'removeRow', row: 0 } });
      state = lastState(panel);
      assert.deepStrictEqual(state.selection, { row: 0, col: 1 });
      panel.receive({ type: 'edit', operation: { kind: 'removeRow', row: 2 } });
      panel.receive({ type: 'edit', operation: { kind: 'removeRow', row: 1 } });
      panel.receive({ type: 'edit', operation: { kind: 'removeRow', row: 0 } });
      state = lastState(panel);
      assert.strictEqual(state.selection, null);
      assert.strictEqual(state.rowCount, 0);
      panel.receive({ type: 'edit', operation: { kind: 'addRow', afterRow: -1 } });
      state = lastState(panel);
      assert.deepStrictEqual(state.selection, { row: 0, col: 1 });
      assert.strictEqual(state.rowCount, 1);
    });
  });

  test('сохранение идёт через MxlTemplateService, валидирует и уведомляет afterMutation', () => {
    withTempDir('onecdev-mxl-provider-save-', (temp) => {
      const file = createTemplate(temp);
      const mutated: string[][] = [];
      const service = createService() as MutableService;
      const provider = createProvider({
        service,
        afterMutation: (changedFiles) => mutated.push([...changedFiles]),
      });
      provider.show('Печать', file.descriptorPath);
      const panel = panels.panels[0];
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Сохранённый текст' } });
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'success');
      assert.match(lastStatus(panel).message, /Макет сохранён и прошёл валидацию/);
      assert.strictEqual(lastState(panel).dirty, false);
      assert.strictEqual(lastState(panel).canUndo, true);
      assert.deepStrictEqual(mutated[0], [file.templatePath]);
      const saved = fs.readFileSync(file.templatePath, 'utf8');
      assert.ok(saved.includes('Сохранённый текст'));
      assert.strictEqual(saved.charCodeAt(0), 0xfeff);
      assert.ok(saved.includes('\r\n'));

      service.setValidate(() => ({
        templatePath: file.templatePath,
        errors: 1,
        warnings: 0,
        checks: 2,
        issues: [
          { severity: 'error', message: 'Ошибка теста' },
          { severity: 'ok', message: 'OK' },
        ],
        lines: [],
      }));
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Ещё текст' } });
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /валидация нашла 1 ошибок/);
      assert.deepStrictEqual(lastStatus(panel).issues, [
        { severity: 'error', message: 'Ошибка теста' },
        { severity: 'ok', message: 'OK' },
      ]);
      assert.strictEqual(lastState(panel).dirty, false);

      service.setCompile(() => { throw new Error('Сбой записи'); });
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Ошибка' } });
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.strictEqual(lastStatus(panel).message, 'Сбой записи');

      // eslint-disable-next-line @typescript-eslint/only-throw-error -- проверяется ветка String(error)
      service.setCompile(() => { throw 'строковый сбой'; });
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.strictEqual(lastStatus(panel).message, 'строковый сбой');

      const noCallbackProvider = createProvider();
      noCallbackProvider.show('Без колбэка', file.descriptorPath);
      const secondPanel = panels.panels[1];
      secondPanel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Без колбэка' } });
      secondPanel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(secondPanel).kind, 'success');
    });
  });

  test('внешние изменения, удаление файла и перезагрузка блокируют и восстанавливают запись', () => {
    withTempDir('onecdev-mxl-provider-external-', (temp) => {
      const file = createTemplate(temp);
      const service = createService() as MutableService;
      const provider = createProvider({ service });
      provider.show('Печать', file.descriptorPath);
      const panel = panels.panels[0];

      provider.handleFileChange(path.join(file.dir, 'Другой.xml'));
      provider.handleFileChange(file.templatePath);
      assert.strictEqual(panel.posted.length, 0);

      const changed = file.raw.replace('Итог', 'Изменено снаружи');
      fs.writeFileSync(file.templatePath, changed, 'utf8');
      provider.handleFileChange(file.templatePath);
      assert.strictEqual(lastState(panel).externalChange, true);
      assert.strictEqual(lastStatus(panel).kind, 'warning');
      assert.match(lastStatus(panel).message, /изменён вне редактора/);

      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /изменён вне редактора/);
      assert.ok(fs.readFileSync(file.templatePath, 'utf8').includes('Изменено снаружи'));

      fs.writeFileSync(file.templatePath, file.raw, 'utf8');
      provider.handleFileChange(file.templatePath);
      assert.strictEqual(lastState(panel).externalChange, false);
      assert.strictEqual(lastStatus(panel).kind, 'info');
      assert.match(lastStatus(panel).message, /снова совпадает/);
      const postsAfterRestore = panel.posted.length;
      provider.handleFileChange(file.templatePath);
      assert.strictEqual(panel.posted.length, postsAfterRestore);

      fs.writeFileSync(file.templatePath, changed, 'utf8');
      provider.handleFileChange(file.templatePath);
      panel.receive({ type: 'reload' });
      assert.strictEqual(lastState(panel).externalChange, false);
      assert.strictEqual(lastState(panel).dirty, false);
      assert.strictEqual(lastState(panel).canUndo, false);
      assert.strictEqual(lastState(panel).canRedo, false);
      assert.strictEqual(lastStatus(panel).kind, 'info');
      assert.match(lastStatus(panel).message, /перезагружен/);
      assert.ok(lastState(panel).definition.sheet?.rows[0].cells[2].text === 'Изменено снаружи');

      fs.unlinkSync(file.templatePath);
      provider.handleFileChange(file.templatePath);
      assert.strictEqual(lastState(panel).externalChange, true);
      assert.match(lastStatus(panel).message, /удалён или перемещён/);

      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /не найден/);

      panel.receive({ type: 'reload' });
      assert.strictEqual(lastStatus(panel).kind, 'error');

      service.setDecompile(() => { throw new Error('Сбой разбора'); });
      fs.writeFileSync(file.templatePath, file.raw, 'utf8');
      panel.receive({ type: 'reload' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.strictEqual(lastStatus(panel).message, 'Сбой разбора');
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- проверяется ветка String(error)
      service.setDecompile(() => { throw 'строковый разбор'; });
      panel.receive({ type: 'reload' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.strictEqual(lastStatus(panel).message, 'строковый разбор');
      service.setDecompile((options) => new MxlTemplateService().decompile(options));

      provider.dispose();
      assert.strictEqual(panel.isDisposed(), true);
      provider.handleFileChange(file.templatePath);
      panel.receiveRaw({ type: 'ready', sessionId: 1 });
      assert.strictEqual(provider.show('Печать', file.descriptorPath), true);
      assert.strictEqual(panels.panels.length, 2);
    });
  });

  test('внешнее изменение до первого сообщения и повторное открытие переиспользуют панель', () => {
    withTempDir('onecdev-mxl-provider-reuse-', (temp) => {
      const first = createTemplate(temp);
      const secondDir = path.join(temp, 'second');
      fs.mkdirSync(secondDir, { recursive: true });
      const second = createTemplate(secondDir, 'Второй');

      const provider = createProvider();
      provider.handleFileChange(first.templatePath);
      provider.show('Первый', first.descriptorPath);
      const panel = panels.panels[0];
      provider.handleFileChange(first.templatePath);
      assert.strictEqual(panel.posted.length, 0);
      assert.strictEqual(provider.show('Второй', second.descriptorPath), true);
      assert.strictEqual(panels.panels.length, 1);
      assert.strictEqual(panel.revealCount(), 1);
      assert.strictEqual(panel.htmlHistory.length, 2);
      const reopened = readInitialState(panel.htmlHistory[1]) as MxlEditorStateDto;
      assert.strictEqual(reopened.title, 'Второй');
      assert.strictEqual(reopened.sessionId, 2);
      panel.receive({ type: 'ready' });
      assert.strictEqual(lastState(panel).sessionId, 2);
    });
  });

  test('readonly по поддержке и хранилищу блокирует правку и сохранение', () => {
    const variants: {
      readonly support?: MxlEditorSupportLock;
      readonly repository?: MxlEditorRepositoryLock;
      readonly reason: 'support' | 'supportChangesForbidden' | 'repository';
    }[] = [
      {
        support: { isLocked: () => true, hasChangesForbidden: () => false },
        reason: 'support',
      },
      {
        support: { isLocked: () => false, hasChangesForbidden: () => true },
        reason: 'supportChangesForbidden',
      },
      {
        support: { isLocked: () => false, hasChangesForbidden: () => false },
        repository: { isEditRestricted: () => true },
        reason: 'repository',
      },
    ];
    for (const variant of variants) {
      withTempDir(`onecdev-mxl-provider-readonly-${variant.reason}-`, (temp) => {
        const file = createTemplate(temp);
        const provider = createProvider({
          ...(variant.support !== undefined ? { supportService: variant.support } : {}),
          ...(variant.repository !== undefined ? { repositoryService: variant.repository } : {}),
        });
        provider.show('Печать', file.descriptorPath);
        const panel = panels.panels[panels.panels.length - 1];
        const state = readInitialState(panel.htmlHistory[0]) as MxlEditorStateDto;
        assert.strictEqual(state.readonly, true);
        assert.strictEqual(state.readonlyReason, variant.reason);
        assert.ok(state.propertySections.every((section) => section.controls.every((control) => control.readonly === true)));
        panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'X' } });
        assert.strictEqual(lastStatus(panel).kind, 'error');
        assert.match(lastStatus(panel).message, /Только чтение/);
        panel.receive({ type: 'save' });
        assert.strictEqual(lastStatus(panel).kind, 'error');
        assert.match(lastStatus(panel).message, /Только чтение/);
        assert.strictEqual(fs.readFileSync(file.templatePath, 'utf8'), file.raw);

        const unlockedProvider = createProvider({
          supportService: { isLocked: () => false, hasChangesForbidden: () => false },
          repositoryService: { isEditRestricted: () => false },
        });
        unlockedProvider.show('Открыт', file.descriptorPath);
        const unlockedPanel = panels.panels[panels.panels.length - 1];
        assert.strictEqual((readInitialState(unlockedPanel.htmlHistory[0]) as MxlEditorStateDto).readonly, false);
      });
    }
  });

  test('блокировка, появившаяся перед сохранением, пересчитывается и блокирует запись', () => {
    withTempDir('onecdev-mxl-provider-lock-late-', (temp) => {
      const file = createTemplate(temp);
      let locked = false;
      const provider = createProvider({
        supportService: { isLocked: () => locked, hasChangesForbidden: () => false },
      });
      provider.show('Печать', file.descriptorPath);
      const panel = panels.panels[0];
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Правка' } });
      locked = true;
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /макет на поддержке/);
      assert.strictEqual(lastState(panel).readonly, true);
      assert.strictEqual(lastState(panel).readonlyReason, 'support');
      assert.strictEqual(fs.readFileSync(file.templatePath, 'utf8'), file.raw);

      const noSupport = createProvider();
      noSupport.show('Без поддержки', file.descriptorPath);
      const secondPanel = panels.panels[1];
      assert.strictEqual((readInitialState(secondPanel.htmlHistory[0]) as MxlEditorStateDto).readonly, false);
    });
  });

  test('реальный ready-поток: ready с sessionId открывает сессию, лишний ready без sessionId отвергается', () => {
    withTempDir('onecdev-mxl-provider-ready-', (temp) => {
      const file = createTemplate(temp);
      const provider = createProvider();
      provider.show('Печать', file.descriptorPath);
      const panel = panels.panels[0];
      assert.strictEqual(panel.posted.length, 0);
      // fake-панель подставляет sessionId из initial state так же, как Vue-клиент.
      panel.receive({ type: 'ready' });
      assert.strictEqual(panel.posted.length, 1);
      const first = panel.posted[0] as { type?: string; state?: MxlEditorStateDto };
      assert.strictEqual(first.type, 'mxlEditorState');
      assert.strictEqual(first.state?.sessionId, (readInitialState(panel.htmlHistory[0]) as MxlEditorStateDto).sessionId);
      assert.ok(!panel.posted.some((message) => {
        const typed = message as { type?: string; kind?: string };
        return typed.type === 'mxlEditorStatus' && typed.kind === 'error';
      }));
      // Лишний ready без sessionId (как раньше в main.ts) — ошибка протокола.
      panel.receiveRaw({ type: 'ready' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /Некорректное сообщение/);
    });
  });

  test('multi-root: сервисы, блокировки и afterMutation берутся у проекта-владельца макета', () => {
    withTempDir('onecdev-mxl-provider-multiroot-', (temp) => {
      const dirA = path.join(temp, 'A');
      const dirB = path.join(temp, 'B');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      const fileA = createTemplate(dirA, 'Первый');
      const fileB = createTemplate(dirB, 'Второй');
      let mutatedA = 0;
      let mutatedB = 0;
      let compiledB = 0;
      const realB = new MxlTemplateService();
      const serviceB = createService({
        compileImpl: (options) => {
          compiledB += 1;
          return realB.compile(options);
        },
        decompileImpl: (options) => realB.decompile(options),
        validateImpl: (options) => realB.validate(options),
      });
      const supportLockedA: MxlEditorSupportLock = { isLocked: () => true, hasChangesForbidden: () => false };
      const supportUnlockedB: MxlEditorSupportLock = { isLocked: () => false, hasChangesForbidden: () => false };
      const repositoryB: MxlEditorRepositoryLock = { isEditRestricted: () => false };
      const provider = createProvider({
        supportService: supportLockedA,
        afterMutation: () => { mutatedA += 1; },
        resolveProject: (descriptorPath) => {
          if (path.resolve(descriptorPath).toLowerCase().startsWith(path.resolve(dirB).toLowerCase())) {
            return {
              mxlTemplateService: serviceB,
              supportService: supportUnlockedB,
              repositoryService: repositoryB,
              afterMutation: () => { mutatedB += 1; },
            };
          }
          return undefined;
        },
      });

      provider.show('Второй', fileB.descriptorPath);
      const panel = panels.panels[0];
      const stateB = readInitialState(panel.htmlHistory[0]) as MxlEditorStateDto;
      assert.strictEqual(stateB.readonly, false);
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Правка B' } });
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'success');
      assert.strictEqual(compiledB, 1);
      assert.strictEqual(mutatedB, 1);
      assert.strictEqual(mutatedA, 0);
      assert.ok(fs.readFileSync(fileB.templatePath, 'utf8').includes('Правка B'));

      provider.show('Первый', fileA.descriptorPath);
      const stateA = readInitialState(panel.htmlHistory[1]) as MxlEditorStateDto;
      assert.strictEqual(stateA.readonly, true);
      assert.strictEqual(stateA.readonlyReason, 'support');
      panel.receive({ type: 'edit', operation: { kind: 'setCellText', row: 0, col: 1, value: 'Правка A' } });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.match(lastStatus(panel).message, /Только чтение/);
      panel.receive({ type: 'save' });
      assert.strictEqual(lastStatus(panel).kind, 'error');
      assert.strictEqual(fs.readFileSync(fileA.templatePath, 'utf8'), fileA.raw);
      assert.strictEqual(mutatedA, 0);

      provider.show('Второй', fileB.descriptorPath);
      const stateB2 = readInitialState(panel.htmlHistory[2]) as MxlEditorStateDto;
      assert.strictEqual(stateB2.readonly, false);
      assert.strictEqual(stateB2.sessionId, 3);
      assert.strictEqual(compiledB, 1);
    });
  });

  test('пустой лист даёт selection=null и корректно восстанавливает выделение после добавления строки', () => {
    withTempDir('onecdev-mxl-provider-empty-', (temp) => {
      const directory = path.join(temp, 'Пустой');
      const templatePath = path.join(directory, 'Ext', 'Template.xml');
      const descriptorPath = path.join(temp, 'Пустой.xml');
      new MxlTemplateService().compile({
        outputPath: templatePath,
        definition: { columns: 2, areas: [], sheet: { rows: [] } },
      });
      fs.writeFileSync(descriptorPath, '<template/>', 'utf8');
      const provider = createProvider();
      provider.show('Пустой', descriptorPath);
      const panel = panels.panels[0];
      const initial = readInitialState(panel.htmlHistory[0]) as MxlEditorStateDto;
      assert.strictEqual(initial.selection, null);
      assert.strictEqual(initial.rowCount, 0);
      assert.strictEqual(initial.selectedRowHeight, null);
      assert.strictEqual(initial.selectedColumnWidth, null);
      assert.deepStrictEqual(initial.propertySections, []);
      panel.receive({ type: 'edit', operation: { kind: 'addRow', afterRow: -1 } });
      assert.deepStrictEqual(lastState(panel).selection, { row: 0, col: 1 });
      panel.receive({ type: 'edit', operation: { kind: 'removeRow', row: 0 } });
      assert.strictEqual(lastState(panel).selection, null);
    });
  });
});
