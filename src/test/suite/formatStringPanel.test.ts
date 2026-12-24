import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildFinalFormatString,
  buildFormatStringState,
  createInitialFormatStringPanel,
  isValidFormatStringForm,
  normalizeFormatStringForm,
} from '../../ui/views/formatString/formatStringDto';
import { FormatStringViewProvider } from '../../ui/views/formatString/FormatStringViewProvider';
import type { FormatStringFormDto, FormatStringStateDto } from '../../ui/views/formatString/formatStringTypes';
import {
  type FakeWebviewPanel,
  type FakeWebviewPanelFactory,
  installFakeWebviewPanels,
  readInitialState,
} from './support/fakeWebviewPanel';

const EXTENSION_URI = vscode.Uri.file(path.resolve(__dirname, '../../../'));

function request(initialFormatString: string) {
  return {
    initialFormatString,
    mode: 'literal' as const,
    title: 'Конструктор форматной строки',
    targetLabel: 'Редактирование строкового литерала',
  };
}

function allFieldsForm(): FormatStringFormDto {
  return {
    kind: 'number',
    trialValue: '1234.5678',
    locale: 'ru',
    number: {
      integerDigits: '6',
      fractionDigits: '2',
      decimalSeparator: ',',
      groupSeparator: '_',
      groupSize: '3',
      zeroText: 'нет',
      leadingZeros: '0',
      scale: '2',
      negativeFormat: '1',
    },
    date: { format: 'dd.MM.yyyy', localFormat: 'ДВ' },
    boolean: { trueText: 'Да', falseText: 'Нет' },
  };
}

function waitFor(predicate: () => boolean, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > 2000) {
        reject(new Error(`Не дождались: ${what}`));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

suite('Конструктор форматной строки — DTO', () => {
  test('строит начальное состояние из строки со всеми поддерживаемыми и неподдерживаемыми параметрами', () => {
    const initial = createInitialFormatStringPanel(request(
      'ЧЦ=6;ЧДЦ=2;ЧРД=,;ЧРГ=_;ЧГ=3;ЧН=нет;ЧВН=0;ЧС=2;ЧО=1;'
      + 'ДФ="dd.MM.yyyy";ДЛФ=ДВ;БИ=Да;БЛ=Нет;ДП=abc;ZZ="q;r";ЧДЦ=3'
    ));
    assert.deepStrictEqual(initial.session.unsupportedRaw, ['ДП=abc', 'ZZ="q;r"', 'ЧДЦ=3']);
    assert.strictEqual(initial.state.mode, 'literal');
    assert.strictEqual(initial.state.title, 'Конструктор форматной строки');
    assert.strictEqual(initial.state.targetLabel, 'Редактирование строкового литерала');
    assert.strictEqual(initial.state.form.kind, 'date');
    assert.strictEqual(initial.state.form.trialValue, '2026-12-24 15:04:05');
    assert.strictEqual(initial.state.form.locale, 'ru');
    assert.deepStrictEqual(initial.state.form.number, {
      integerDigits: '6',
      fractionDigits: '2',
      decimalSeparator: ',',
      groupSeparator: '_',
      groupSize: '3',
      zeroText: 'нет',
      leadingZeros: '0',
      scale: '2',
      negativeFormat: '1',
    });
    assert.deepStrictEqual(initial.state.form.date, { format: 'dd.MM.yyyy', localFormat: 'ДВ' });
    assert.deepStrictEqual(initial.state.form.boolean, { trueText: 'Да', falseText: 'Нет' });
    assert.strictEqual(
      initial.state.resultString,
      'ЧЦ=6; ЧДЦ=2; ЧРД=,; ЧРГ=_; ЧГ=3; ЧН=нет; ЧВН=0; ЧС=2; ЧО=1; '
      + 'ДФ=dd.MM.yyyy; ДЛФ=ДВ; БИ=Да; БЛ=Нет; ДП=abc; ZZ="q;r"; ЧДЦ=3'
    );
    assert.deepStrictEqual(initial.state.unsupported, ['ДП=abc', 'ZZ="q;r"', 'ЧДЦ=3']);
    assert.strictEqual(initial.state.warnings.length, 1);
    assert.strictEqual(initial.state.preview, '24.12.2026');
    assert.strictEqual(initial.state.previewError, null);
  });

  test('пустая строка даёт числовой предпросмотр без предупреждений', () => {
    const initial = createInitialFormatStringPanel(request(''));
    assert.deepStrictEqual(initial.state.form.number, {
      integerDigits: null,
      fractionDigits: null,
      decimalSeparator: null,
      groupSeparator: null,
      groupSize: null,
      zeroText: null,
      leadingZeros: null,
      scale: null,
      negativeFormat: null,
    });
    assert.deepStrictEqual(initial.state.form.date, { format: null, localFormat: null });
    assert.deepStrictEqual(initial.state.form.boolean, { trueText: null, falseText: null });
    assert.strictEqual(initial.state.form.kind, 'number');
    assert.strictEqual(initial.state.resultString, '');
    assert.strictEqual(initial.state.preview, '1\u00A0234,5678');
    assert.deepStrictEqual(initial.state.unsupported, []);
    assert.deepStrictEqual(initial.state.warnings, []);
  });

  test('определяет тип пробного значения по параметрам и ДЛФ без ДФ', () => {
    assert.strictEqual(createInitialFormatStringPanel(request('ДЛФ=Д')).state.form.kind, 'date');
    assert.strictEqual(createInitialFormatStringPanel(request('БИ=Да')).state.form.kind, 'boolean');
    assert.strictEqual(createInitialFormatStringPanel(request('БЛ=Нет')).state.form.kind, 'boolean');
  });

  test('состояние показывает ошибку предпросмотра и собирает итоговую строку', () => {
    const { session } = createInitialFormatStringPanel(request('ЧДЦ=2; ДП=abc'));
    const form = { ...allFieldsForm(), trialValue: 'не число' };
    const state = buildFormatStringState(session, form);
    assert.strictEqual(state.preview, '');
    assert.ok(state.previewError);
    assert.strictEqual(
      buildFinalFormatString(session, form),
      'ЧЦ=6; ЧДЦ=2; ЧРД=,; ЧРГ=_; ЧГ=3; ЧН=нет; ЧВН=0; ЧС=2; ЧО=1; '
      + 'ДФ=dd.MM.yyyy; ДЛФ=ДВ; БИ=Да; БЛ=Нет; ДП=abc'
    );
  });

  test('показывает предупреждение о неизвестном ДЛФ и сохраняет значение', () => {
    const unknown = createInitialFormatStringPanel(request('ДЛФ=XXX'));
    assert.strictEqual(unknown.state.form.kind, 'date');
    assert.strictEqual(unknown.state.form.date.localFormat, 'XXX');
    assert.strictEqual(unknown.state.resultString, 'ДЛФ=XXX');
    assert.strictEqual(unknown.state.preview, '24.12.2026 15:04:05');
    assert.strictEqual(unknown.state.warnings.length, 1);
    assert.ok(unknown.state.warnings[0].includes('ДЛФ'));

    const combined = createInitialFormatStringPanel(request('ДЛФ=XXX; ДП=abc'));
    assert.strictEqual(combined.state.warnings.length, 2);
    assert.strictEqual(combined.state.resultString, 'ДЛФ=XXX; ДП=abc');
  });

  test('normalizeFormatStringForm безопасно нормализует payload webview', () => {
    assert.deepStrictEqual(normalizeFormatStringForm(null), {
      kind: 'number',
      trialValue: '',
      locale: 'ru',
      number: {
        integerDigits: null,
        fractionDigits: null,
        decimalSeparator: null,
        groupSeparator: null,
        groupSize: null,
        zeroText: null,
        leadingZeros: null,
        scale: null,
        negativeFormat: null,
      },
      date: { format: null, localFormat: null },
      boolean: { trueText: null, falseText: null },
    });
    const full = allFieldsForm();
    assert.deepStrictEqual(normalizeFormatStringForm(full), full);
    const dateForm: FormatStringFormDto = {
      ...full,
      kind: 'date',
      trialValue: '2026-12-24',
      locale: 'en',
      number: { ...full.number, leadingZeros: null },
    };
    assert.deepStrictEqual(normalizeFormatStringForm(dateForm), dateForm);
    const booleanForm: FormatStringFormDto = {
      ...full,
      kind: 'boolean',
      trialValue: 123 as unknown as string,
      locale: 'de' as unknown as 'ru',
      number: 'bad' as unknown as FormatStringFormDto['number'],
      date: null as unknown as FormatStringFormDto['date'],
      boolean: null as unknown as FormatStringFormDto['boolean'],
    };
    const normalized = normalizeFormatStringForm(booleanForm);
    assert.strictEqual(normalized.kind, 'boolean');
    assert.strictEqual(normalized.trialValue, '');
    assert.strictEqual(normalized.locale, 'ru');
    assert.strictEqual(normalized.number.integerDigits, null);
    assert.strictEqual(normalized.number.leadingZeros, null);
    assert.deepStrictEqual(normalized.date, { format: null, localFormat: null });
    assert.deepStrictEqual(normalized.boolean, { trueText: null, falseText: null });
  });

  test('isValidFormatStringForm отклоняет повреждённую форму', () => {
    const full = allFieldsForm();
    assert.strictEqual(isValidFormatStringForm(full), true);
    const dateForm: FormatStringFormDto = {
      ...full,
      kind: 'date',
      locale: 'en',
      number: { ...full.number, fractionDigits: null },
    };
    assert.strictEqual(isValidFormatStringForm(dateForm), true);
    const booleanForm: FormatStringFormDto = { ...full, kind: 'boolean' };
    assert.strictEqual(isValidFormatStringForm(booleanForm), true);
    const invalid: unknown[] = [
      null,
      'строка',
      [],
      { ...full, kind: 'unknown' },
      { ...full, locale: 'de' },
      { ...full, trialValue: 123 },
      { ...full, number: null },
      { ...full, date: [] },
      { ...full, boolean: null },
      { ...full, number: { ...full.number, fractionDigits: 2 } },
      { ...full, date: { ...full.date, format: 1 } },
      { ...full, boolean: { ...full.boolean, trueText: false } },
    ];
    for (const candidate of invalid) {
      assert.strictEqual(isValidFormatStringForm(candidate), false);
    }
  });
});

suite('Конструктор форматной строки — панель', () => {
  let panels: FakeWebviewPanelFactory;
  let provider: FormatStringViewProvider;

  setup(() => {
    panels = installFakeWebviewPanels();
    provider = new FormatStringViewProvider(EXTENSION_URI);
  });

  teardown(() => {
    provider.dispose();
    panels.restore();
  });

  test('показывает Vue-панель с ограниченными localResourceRoots и реагирует на preview/apply/ready/мусор', async () => {
    const promise = provider.show(request('ЧДЦ=2; ДП=abc'));
    assert.strictEqual(panels.panels.length, 1);
    const fake: FakeWebviewPanel = panels.panels[0];
    assert.strictEqual(fake.panel.title, 'Конструктор форматной строки');
    const roots = (fake.panel.webview.options as { localResourceRoots?: vscode.Uri[] }).localResourceRoots ?? [];
    assert.deepStrictEqual(roots.map((uri) => uri.fsPath), [vscode.Uri.joinPath(EXTENSION_URI, 'dist', 'ui').fsPath]);
    const initialState = readInitialState(fake.htmlHistory[0]) as FormatStringStateDto;
    assert.deepStrictEqual(initialState.unsupported, ['ДП=abc']);

    fake.receive({ type: 'ready' });
    fake.receive({ type: 'неизвестное' });
    fake.receive(null);
    fake.receive('строка');
    const postedAfterNoise = fake.posted.length;
    assert.strictEqual(postedAfterNoise, 0);

    const form = { ...initialState.form, number: { ...initialState.form.number, fractionDigits: '3' } };
    fake.receive({ type: 'preview', form });
    await waitFor(() => fake.posted.length === 1, 'ответ на preview');
    const stateMessage = fake.posted[0] as { type: string; state: FormatStringStateDto };
    assert.strictEqual(stateMessage.type, 'state');
    assert.strictEqual(stateMessage.state.resultString, 'ЧДЦ=3; ДП=abc');
    assert.deepStrictEqual(stateMessage.state.unsupported, ['ДП=abc']);
    assert.strictEqual(stateMessage.state.preview, '1\u00A0234,568');

    fake.receive({ type: 'preview', form: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(fake.posted.length, 1);

    fake.receive({ type: 'apply', form });
    const result = await promise;
    assert.strictEqual(result, 'ЧДЦ=3; ДП=abc');
    assert.strictEqual(fake.isDisposed(), true);
    const postedAfterDispose = fake.posted.length;
    fake.receive({ type: 'preview', form });
    assert.strictEqual(fake.posted.length, postedAfterDispose);
  });

  test('повторный show отменяет прошлый вызов и игнорирует запоздалое применение', async () => {
    const first = provider.show(request('ЧДЦ=2'));
    const [oldPanel] = panels.panels;
    const oldState = readInitialState(oldPanel.htmlHistory[0]) as FormatStringStateDto;
    const second = provider.show({ ...request('ЧГ=0'), mode: 'create', title: 'Новая строка', targetLabel: 'Создание' });
    assert.strictEqual(await first, undefined);
    assert.ok(oldPanel.isDisposed());
    assert.strictEqual(panels.panels.length, 2);
    const currentPanel = panels.panels[1];
    const state = readInitialState(currentPanel.htmlHistory[0]) as FormatStringStateDto;
    assert.strictEqual(state.mode, 'create');
    assert.strictEqual(state.form.number.groupSize, '0');
    oldPanel.receive({ type: 'apply', form: oldState.form });
    assert.strictEqual(currentPanel.isDisposed(), false);
    currentPanel.receive({ type: 'apply', form: state.form });
    assert.strictEqual(await second, 'ЧГ=0');
  });

  test('скрытие панели не выгружает незавершённую форму', async () => {
    const window = vscode.window as Pick<typeof vscode.window, 'createWebviewPanel'>;
    const createPanel = window.createWebviewPanel;
    window.createWebviewPanel = (type, title, column, options) => {
      assert.strictEqual(options?.retainContextWhenHidden, true);
      return createPanel(type, title, column, options);
    };
    try {
      const result = provider.show(request('ЧДЦ=2'));
      panels.panels[0].receive({ type: 'cancel' });
      assert.strictEqual(await result, undefined);
    } finally {
      window.createWebviewPanel = createPanel;
    }
  });

  test('отмена и закрытие панели возвращают undefined, dispose безопасен повторно', async () => {
    provider.dispose();
    const cancelPromise = provider.show(request('ЧДЦ=2'));
    panels.panels[0].receive({ type: 'cancel' });
    assert.strictEqual(await cancelPromise, undefined);
    assert.strictEqual(panels.panels[0].isDisposed(), true);

    const closePromise = provider.show(request('ЧГ=0'));
    const secondFake = panels.panels[1];
    secondFake.panel.dispose();
    assert.strictEqual(await closePromise, undefined);

    const disposePromise = provider.show(request('ЧВН=1; ЧЦ=4'));
    provider.dispose();
    assert.strictEqual(await disposePromise, undefined);
    assert.strictEqual(panels.panels[2].isDisposed(), true);
  });

  test('apply с некорректной формой отклоняется и не затирает строку', async () => {
    const promise = provider.show(request('ЧДЦ=2; ДП=abc'));
    const fake = panels.panels[0];
    fake.receive({ type: 'apply', form: null });
    assert.strictEqual(await promise, undefined);
    assert.strictEqual(fake.isDisposed(), true);

    const partialPromise = provider.show(request('ЧДЦ=2; ДФ=dd.MM.yyyy'));
    const second = panels.panels[1];
    second.receive({ type: 'apply', form: { kind: 'number' } });
    assert.strictEqual(await partialPromise, undefined);
    assert.strictEqual(second.isDisposed(), true);
  });
});
