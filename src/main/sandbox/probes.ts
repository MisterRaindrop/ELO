import { execFile } from "node:child_process";

export function probeOutput(command: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 2_000, maxBuffer: 64 * 1024, killSignal: "SIGKILL" },
      (error, stdout) => resolve(error ? undefined : stdout));
  });
}

const PROBE_TTL_MS = 5_000;

/** Cache one target per backend, sharing concurrent calls and briefly retaining failures. */
export function cacheProbe<T>(probe: (key: string) => Promise<T>): (key: string) => Promise<T> {
  let last: { key: string; until: number; result: Promise<T> } | undefined;
  return (key) => {
    if (last?.key === key && Date.now() < last.until) return last.result;
    const result = probe(key);
    last = { key, until: Date.now() + PROBE_TTL_MS, result };
    return result;
  };
}
