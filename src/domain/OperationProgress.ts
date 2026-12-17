export interface ProgressCount {
  readonly done: number;
  readonly total?: number;
}

export interface OperationProgress {
  readonly operation: string;
  readonly target?: string;
  /** Число завершённых целей, без текущей. */
  readonly targets?: ProgressCount;
  readonly step: number;
  readonly steps: number;
  readonly phase: string;
  readonly files?: ProgressCount;
  readonly percent?: number;
}

export type ReportProgress = (event: OperationProgress) => void;
export type ReportFiles = (done: number, total?: number) => void;
