import * as assert from 'assert';
import { repositoryProgress } from '../../ui/commands/repository/RepositoryFileSyncShared';
import type { OperationProgress } from '../../domain/OperationProgress';
import { formatOperationProgress, refreshWithProgress, startOperationProgress, type ProgressClock } from '../../ui/commands/operationProgress';
import type { UniversalPanelProcessingState } from '../../ui/views/universal/UniversalPanelViewProvider';

const phase: OperationProgress = { operation: 'Импорт', step: 3, steps: 5, phase: 'Перенос файлов' };

class Timeline implements ProgressClock {
  time = 0;
  readonly ticks = new Set<() => void>();
  readonly states: UniversalPanelProcessingState[] = [];
  now(): number { return this.time; }
  every(intervalMs: number, tick: () => void): () => void {
    assert.strictEqual(intervalMs, 100);
    this.ticks.add(tick);
    return () => this.ticks.delete(tick);
  }
  advance(ms: number): void {
    for (let i = 0; i < ms; i += 100) {
      this.time += 100;
      this.ticks.forEach(tick => tick());
    }
  }
  setTreeProcessingState(state: UniversalPanelProcessingState): void { this.states.push(state); }
}

suite('OperationProgress', () => {
  test('ручная сверка и обновление навигатора не закрывают индикатор импорта', async () => {
    const timeline = new Timeline();
    const services = { setTreeProcessingState: (state: UniversalPanelProcessingState) => timeline.setTreeProcessingState(state) };
    const main = startOperationProgress(services, timeline);
    try {
      main.report(phase);
      timeline.advance(300);
      await refreshWithProgress({ ...services, reloadEntries: report => {
        report?.({ ...phase, operation: 'Навигатор' });
        timeline.advance(300);
      } }, timeline);
      const locks = repositoryProgress(services, undefined, 'locks');
      locks.report({ ...phase, operation: 'Сверка' });
      locks.dispose();
      main.report({ ...phase, phase: 'Кэши' });
      timeline.advance(100);
      assert.strictEqual(main.visible, true);
      assert.deepStrictEqual(timeline.states.map(state => state.title), ['Импорт', 'Импорт']);
      assert.match(timeline.states[1].message ?? '', /Кэши/);
    } finally {
      main.dispose();
    }
  });

  test('повторное ручное обновление заменяет только прежний статус навигатора', async () => {
    const timeline = new Timeline();
    const services = { setTreeProcessingState: (state: UniversalPanelProcessingState) => timeline.setTreeProcessingState(state) };
    const first = startOperationProgress(services, timeline, 'refresh');
    first.report(phase);
    await refreshWithProgress({ ...services, reloadEntries: report => {
      first.dispose();
      report?.({ ...phase, operation: 'Навигатор' });
      timeline.advance(300);
    } }, timeline);
    assert.strictEqual(timeline.states[0].title, 'Навигатор');
    assert.strictEqual(timeline.ticks.size, 0);
  });

  test('смена цели и фазы сбрасывает время, успешное обновление освобождает индикатор', async () => {
    const timeline = new Timeline();
    await refreshWithProgress({
      setTreeProcessingState: state => timeline.setTreeProcessingState(state),
      reloadEntries: report => {
        for (const [name, done] of [['Список', 0], ['Файлы', 0], ['Файлы', 1]] as const) {
          report?.({ ...phase, phase: name, target: 'CF', targets: { done, total: 2 } });
          timeline.advance(1000);
          assert.match(timeline.states.at(-1)?.message ?? '', /1 с$/);
        }
      },
    }, timeline);
    assert.strictEqual(timeline.states.at(-1)?.active, false);
    assert.strictEqual(timeline.ticks.size, 0);
  });

  test('ручное обновление ждёт дерево и снимает индикатор при ошибке', async () => {
    const timeline = new Timeline();
    await assert.rejects(refreshWithProgress({
      setTreeProcessingState: state => timeline.setTreeProcessingState(state),
      reloadEntries: report => {
        report?.(phase);
        timeline.advance(300);
        assert.strictEqual(timeline.states[0].active, true);
        return Promise.reject(new Error('ошибка чтения'));
      },
    }, timeline), /ошибка чтения/);
    assert.strictEqual(timeline.states[1].active, false);
    assert.strictEqual(timeline.ticks.size, 0);
  });
  test('цель, шаг и файлы имеют независимые счётчики', () => {
    assert.strictEqual(formatOperationProgress({
      ...phase, target: 'EVOLC', targets: { done: 1, total: 4 }, files: { done: 0, total: 10 },
    }, 3500), 'EVOLC (2 из 4) · шаг 3 из 5 · Перенос файлов · файлов 0 из 10');
    assert.strictEqual(formatOperationProgress({
      ...phase, targets: {done: 0, total: 0}, files: {done: 0, total: 0},
    }, 0), 'Выполнено 0 из 0 · шаг 3 из 5 · Перенос файлов · файлов 0 из 0');
    assert.strictEqual(formatOperationProgress({
      ...phase, targets: {done: 3}, files: {done: 15},
    }, 3250), 'Выполнено 3 · шаг 3 из 5 · Перенос файлов · файлов 15 · 3 с');
    assert.strictEqual(formatOperationProgress({ ...phase, target: 'CF', percent: 0 }, 2500),
      'CF · шаг 3 из 5 · Перенос файлов · 0%');
  });

  test('короткая работа завершается без показа и таймеров', () => {
    const timeline = new Timeline();
    const progress = startOperationProgress(timeline);
    progress.report(phase);
    assert.strictEqual(progress.visible, false);
    progress.dispose();
    assert.strictEqual(progress.visible, false);
    assert.strictEqual(timeline.states.length, 0);
  });

  test('отложенный показ, объединение событий и отсчёт времени с начала этапа', () => {
    const timeline = new Timeline();
    const progress = startOperationProgress(timeline, timeline);
    timeline.advance(300);
    assert.strictEqual(timeline.states.length, 0);
    progress.report({ ...phase, percent: 25 });
    timeline.advance(100);
    assert.strictEqual(progress.visible, true);
    assert.deepStrictEqual(timeline.states, [{ active: true, title: 'Импорт', message: 'шаг 3 из 5 · Перенос файлов · 25%' }]);
    for (let done = 1; done <= 500; done++) {
      progress.report({ ...phase, step: 4, phase: 'Хеши', files: { done } });
    }
    assert.strictEqual(timeline.states.length, 1);
    timeline.advance(900);
    assert.strictEqual(timeline.states.length, 2);
    assert.strictEqual(timeline.states[1].message, 'шаг 4 из 5 · Хеши · файлов 500 · 0 с');
    timeline.advance(100);
    assert.strictEqual(timeline.states[2].message, 'шаг 4 из 5 · Хеши · файлов 500 · 1 с');
    progress.dispose();
    assert.strictEqual(progress.visible, false);
    progress.dispose();
    assert.strictEqual(timeline.states.length, 4);
    assert.strictEqual(timeline.states[3].active, false);
    assert.strictEqual(timeline.ticks.size, 0);
  });

  test('повторный запуск исключает устаревшие сообщения и закрытие', () => {
    const timeline = new Timeline();
    const old = startOperationProgress(timeline, timeline);
    old.report(phase);
    timeline.advance(200);
    assert.strictEqual(timeline.states.length, 0);
    timeline.advance(100);
    assert.strictEqual(timeline.states.length, 1);
    const current = startOperationProgress(timeline, timeline);
    current.report({ ...phase, target: 'CF' });
    timeline.advance(300);
    old.report(phase);
    old.dispose();
    timeline.advance(100);
    assert.strictEqual(timeline.states.length, 3);
    assert.strictEqual(timeline.states[2].message, 'CF · шаг 3 из 5 · Перенос файлов · 0 с');
    current.dispose();
    assert.strictEqual(timeline.ticks.size, 0);
  });
});
