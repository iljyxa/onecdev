/**
 * Каркас сценарного теста (issue #109).
 *
 * Сценарий — это именованная последовательность шагов над одним состоянием стенда.
 * Каркас не знает ни про хранилище, ни про VS Code: он отвечает за порядок шагов,
 * наблюдения после каждого шага и диагностику падения (номер шага, наблюдения,
 * причина). Стенд и проверки поставляют шаги сценария; один и тот же каркас
 * переиспользуется для хранилища, импорта/обновления, поддержки и метаданных.
 */

export interface ScenarioObservation {
  readonly label: string;
  readonly value: unknown;
}

export interface ScenarioContext<TState> {
  readonly state: TState;
  readonly stepName: string;
  readonly stepIndex: number;
  /** Зафиксировать наблюдаемое значение шага — попадёт в отчёт и диагностику падения. */
  readonly observe: (label: string, value: unknown) => void;
  readonly observations: () => readonly ScenarioObservation[];
}

export interface ScenarioStep<TState> {
  readonly name: string;
  /** Действие пользователя/системы на стенде. */
  run(context: ScenarioContext<TState>): void | Promise<void>;
  /** Проверка наблюдаемого состояния после шага. */
  verify?(context: ScenarioContext<TState>): void | Promise<void>;
}

export interface ScenarioDefinition<TState> {
  readonly title: string;
  readonly createState: () => TState | Promise<TState>;
  readonly steps: readonly ScenarioStep<TState>[];
  readonly dispose?: (state: TState) => void | Promise<void>;
}

export interface ScenarioStepReport {
  readonly name: string;
  readonly status: 'passed' | 'failed';
  readonly durationMs: number;
  readonly observations: readonly ScenarioObservation[];
  readonly error?: string;
}

export interface ScenarioReport {
  readonly title: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly steps: readonly ScenarioStepReport[];
}

export class ScenarioFailure extends Error {
  constructor(
    readonly title: string,
    readonly stepName: string,
    readonly stepIndex: number,
    readonly observations: readonly ScenarioObservation[],
    readonly cause: unknown,
    readonly report: ScenarioReport
  ) {
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    const observed = observations.length > 0
      ? `\nНаблюдения шага: ${JSON.stringify(observations, null, 2)}`
      : '';
    super(`Сценарий «${title}», шаг ${String(stepIndex + 1)} «${stepName}»: ${causeMessage}${observed}`, { cause });
    this.name = 'ScenarioFailure';
  }
}

function createContext<TState>(state: TState, stepName: string, stepIndex: number): ScenarioContext<TState> {
  const observations: ScenarioObservation[] = [];
  return {
    state,
    stepName,
    stepIndex,
    observe: (label: string, value: unknown): void => {
      observations.push({ label, value });
    },
    observations: (): readonly ScenarioObservation[] => observations,
  };
}

/**
 * Выполняет шаги сценария строго по очереди и всегда освобождает стенд.
 * При падении шага бросает `ScenarioFailure` с накопленным отчётом.
 */
export async function runScenario<TState>(definition: ScenarioDefinition<TState>): Promise<ScenarioReport> {
  const startedAt = Date.now();
  const reports: ScenarioStepReport[] = [];
  let state: TState;
  try {
    state = await definition.createState();
  } catch (error) {
    throw new ScenarioFailure(definition.title, 'создание стенда', -1, [], error, {
      title: definition.title,
      ok: false,
      durationMs: Date.now() - startedAt,
      steps: reports,
    });
  }
  try {
    for (let index = 0; index < definition.steps.length; index += 1) {
      const step = definition.steps[index];
      const context = createContext(state, step.name, index);
      const stepStartedAt = Date.now();
      try {
        await step.run(context);
        await step.verify?.(context);
        reports.push({
          name: step.name,
          status: 'passed',
          durationMs: Date.now() - stepStartedAt,
          observations: context.observations(),
        });
      } catch (error) {
        const failed: ScenarioStepReport = {
          name: step.name,
          status: 'failed',
          durationMs: Date.now() - stepStartedAt,
          observations: context.observations(),
          error: error instanceof Error ? error.message : String(error),
        };
        reports.push(failed);
        throw new ScenarioFailure(definition.title, step.name, index, context.observations(), error, {
          title: definition.title,
          ok: false,
          durationMs: Date.now() - startedAt,
          steps: reports,
        });
      }
    }
    return {
      title: definition.title,
      ok: true,
      durationMs: Date.now() - startedAt,
      steps: reports,
    };
  } finally {
    await definition.dispose?.(state);
  }
}
