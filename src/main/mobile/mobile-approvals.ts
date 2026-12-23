import { randomUUID } from "node:crypto";
import type { CodexApprovalRequest } from "../voice/codex-subscription";

export class MobileApprovals {
  private pending = new Map<string, { request: CodexApprovalRequest; finish(allowed: boolean): void }>();
  constructor(private timeoutMs = 5 * 60_000) {}
  list() { return [...this.pending].map(([id, entry]) => ({ id, ...entry.request })); }
  resolve(input: unknown): { resolved: true } {
    const value = input as { id?: unknown; allowed?: unknown };
    if (typeof value?.id !== "string" || typeof value.allowed !== "boolean") throw new Error("确认操作无效");
    const entry = this.pending.get(value.id);
    if (!entry) throw new Error("这个确认已处理或过期");
    entry.finish(value.allowed); return { resolved: true };
  }
  request(request: CodexApprovalRequest, desktop: (signal: AbortSignal) => Promise<boolean>, operationSignal?: AbortSignal): Promise<boolean> {
    if (operationSignal?.aborted || this.pending.size >= 10) return Promise.resolve(false);
    const id = randomUUID(); const controller = new AbortController();
    return new Promise<boolean>((resolve) => {
      const finish = (allowed: boolean): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer); operationSignal?.removeEventListener("abort", abort); resolve(allowed); controller.abort();
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), this.timeoutMs); timer.unref();
      this.pending.set(id, { request, finish });
      operationSignal?.addEventListener("abort", abort, { once: true });
      void Promise.resolve().then(() => controller.signal.aborted ? false : desktop(controller.signal)).then(finish, () => finish(false));
    });
  }
  close(): void { for (const entry of [...this.pending.values()]) entry.finish(false); }
}
