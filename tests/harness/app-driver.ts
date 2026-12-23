export type ActionTarget = { selector: string; text?: string } | { x: number; y: number };

export type ActionStep =
  | { type: "click" | "doubleClick"; target: ActionTarget }
  | { type: "fill"; selector: string; value: string }
  | { type: "press"; key: string; selector?: string }
  | { type: "drag"; from: ActionTarget; to: ActionTarget }
  | { type: "resize"; width: number; height: number }
  | { type: "waitVisible"; selector: string }
  | { type: "restart" }
  | { type: "screenshot"; path: string };

export interface AppError {
  source: "pageerror" | "console-error" | "renderer-crash" | "main-exception" | "main-stderr" | "process-exit" | "launch";
  message: string;
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
}

export interface AppMetrics {
  timeToInteractiveMs: number;
  processTreeRssMB: number;
  processCount: number;
}

export interface StopOptions {
  keepProfile?: boolean;
  failure?: boolean;
}

export interface AppDriver {
  launch(): Promise<void>;
  stop(options?: StopOptions): Promise<void>;
  restart(): Promise<void>;
  executeAction(step: ActionStep): Promise<void>;
  getRecordedActions(): readonly ActionStep[];
  getErrors(): readonly AppError[];
  captureScreenshot(path: string): Promise<void>;
  measureMetrics(): Promise<AppMetrics>;
  getIsolationRoot(): string;
}
