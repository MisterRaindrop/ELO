import { performance } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { localPerformance } from "./local-performance";

// Share wrappers across all statements for a store. Preserve native receivers,
// argument overloads and return values, without changing global SQLite prototypes.
function statementMethods(store: string) {
  function measure(method: "get" | "all" | "run") {
    const operation = store + "." + method;
    const call = StatementSync.prototype[method];
    return function (this: StatementSync, ...args: unknown[]) {
      const start = performance.now();
      try { return Reflect.apply(call, this, args); }
      finally { localPerformance.record("sql", operation, performance.now() - start, this); }
    };
  }
  return { get: measure("get"), all: measure("all"), run: measure("run") };
}

export class MeasuredDatabase extends DatabaseSync {
  private readonly methods: ReturnType<typeof statementMethods>;

  constructor(path: string, private readonly store: "core" | "chat" | "autopilot") {
    super(path);
    this.methods = statementMethods(store);
  }

  override exec(sql: string): void {
    const start = performance.now();
    try { super.exec(sql); }
    finally { localPerformance.record("sql", this.store + ".exec", performance.now() - start, sql); }
  }

  override prepare(sql: string): StatementSync {
    const start = performance.now();
    try { return Object.assign(super.prepare(sql), this.methods); }
    finally { localPerformance.record("sql", this.store + ".prepare", performance.now() - start, sql); }
  }
}
