import { createHash } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

const thresholds = { sql: 5, ipc: 20 };
type Kind = keyof typeof thresholds;
type Metric = { calls: number; slow: number; totalMs: number; maxMs: number };
type SlowCall = { kind: Kind; operation: string; durationMs: number; at: number; queryId?: string };

/** In-process counters only. Never collect IPC arguments, SQL text, bindings or results. */
export class LocalPerformance {
  private readonly counters = { sql: new Map<string, Metric>(), ipc: new Map<string, Metric>() };
  private readonly recent: SlowCall[] = [];
  private cursor = 0;
  private histogram?: ReturnType<typeof monitorEventLoopDelay>;
  private baseline = performance.eventLoopUtilization();

  start(): void {
    if (this.histogram) return;
    this.baseline = performance.eventLoopUtilization();
    this.histogram = monitorEventLoopDelay({ resolution: 10 });
    this.histogram.enable();
  }

  stop(): void {
    this.histogram?.disable();
    this.histogram = undefined;
  }

  record(kind: Kind, operation: string, durationMs: number, statement?: string | { readonly sourceSQL: string }): void {
    const counters = this.counters[kind];
    if (counters.size >= 512 && !counters.has(operation)) operation = "other";
    let metric = counters.get(operation);
    if (!metric) {
      metric = { calls: 0, slow: 0, totalMs: 0, maxMs: 0 };
      counters.set(operation, metric);
    }
    metric.calls++;
    metric.totalMs += durationMs;
    metric.maxMs = Math.max(metric.maxMs, durationMs);
    if (durationMs < thresholds[kind]) return;
    metric.slow++;
    const sample: SlowCall = { kind, operation, durationMs, at: Date.now() };
    if (kind === "sql" && statement) {
      // Fingerprint slow templates only. Do not access expandedSQL (bound values)
      // or let a finalized native statement mask the original database error.
      try {
        const template = typeof statement === "string" ? statement : statement.sourceSQL;
        sample.queryId = createHash("sha256").update(template.slice(0, 4096)).digest("hex").slice(0, 16);
      } catch { /* timing remains useful even without a template */ }
    }
    this.recent[this.cursor] = sample;
    this.cursor = (this.cursor + 1) % 64;
  }

  measureIpc<T>(channel: string, run: () => T): T {
    const start = performance.now();
    const finish = () => this.record("ipc", channel, performance.now() - start);
    let asynchronous = false;
    try {
      const result = run();
      if (result instanceof Promise) {
        asynchronous = true;
        return result.finally(finish) as T;
      }
      return result;
    } finally {
      if (!asynchronous) finish();
    }
  }

  snapshot() {
    const lag = this.histogram;
    const ms = (percentile: number) => lag?.count ? lag.percentile(percentile) / 1e6 : 0;
    return structuredClone({
      eventLoop: {
        samples: lag?.count ?? 0, p50Ms: ms(50), p95Ms: ms(95), p99Ms: ms(99), maxMs: (lag?.max ?? 0) / 1e6,
        utilization: performance.eventLoopUtilization(this.baseline).utilization,
      },
      slowThresholdMs: thresholds,
      ipc: Object.fromEntries(this.counters.ipc),
      sql: Object.fromEntries(this.counters.sql),
      recent: this.recent.slice(this.cursor).concat(this.recent.slice(0, this.cursor)),
    });
  }
}

export const localPerformance = new LocalPerformance();
