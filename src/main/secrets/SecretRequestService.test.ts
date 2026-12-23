import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeychainService } from "../hosts/keychain-service";
import { SecretRequestService, type SecretRequestKeychain } from "./SecretRequestService";

function createMemoryKeychain(): SecretRequestKeychain & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const helper = new KeychainService(undefined, "com.moshihub.test.credentials", "/usr/bin/security", {
    platform: "darwin",
  });
  return {
    store,
    referenceForSecretRequest: (name) => helper.referenceForSecretRequest(name),
    getSecret: vi.fn(async (ref: string) => store.get(ref) ?? null),
    setSecret: vi.fn(async (ref: string, value: string) => {
      store.set(ref, value);
    }),
  };
}

describe("SecretRequestService", () => {
  const dirs: string[] = [];
  const services: SecretRequestService[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "elo-secret-req-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.useRealTimers();
    for (const svc of services.splice(0)) {
      svc.dispose();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates Keychain namespace under request-secret:<sanitized> distinct from agent:*", () => {
    const kc = new KeychainService(undefined, "com.moshihub.credentials", "/usr/bin/security", { platform: "darwin" });
    const reqRef = kc.referenceForSecretRequest("OPENAI_API_KEY");
    const agentRef = kc.referenceForAgent("openai");
    expect(reqRef).toContain("request-secret%3Aopenai_api_key");
    expect(reqRef).not.toContain("agent%3A");
    expect(reqRef).not.toBe(agentRef);

    // Non-ASCII names get deterministic hash suffix
    const unicodeRef = kc.referenceForSecretRequest("生产数据库密码");
    expect(unicodeRef).toContain("request-secret%3Asecret-");
    expect(unicodeRef).toBe(kc.referenceForSecretRequest("生产数据库密码"));
  });

  it("purges leftover ephemeral-secrets on startup and writes 0600 temp files with zero transcript leakage", async () => {
    const dataDirectory = makeDir();
    const staleDir = join(dataDirectory, "ephemeral-secrets");
    mkdirSync(staleDir, { recursive: true, mode: 0o700 });
    const staleFile = join(staleDir, "leftover.secret");
    writeFileSync(staleFile, "stale-secret-value");

    const changes: unknown[] = [];
    const onNewRequest = vi.fn();
    const service = new SecretRequestService({
      dataDirectory,
      onChanged: (list) => changes.push(list),
      onNewRequest,
    });
    services.push(service);

    // Leftover file purged immediately on startup
    expect(existsSync(staleFile)).toBe(false);

    const pendingPromise = service.request({
      callerLabel: "Codex Worker",
      name: "STRIPE_SECRET_KEY",
      label: "Stripe Secret Key",
      reason: "Needed to run payment integration test",
      envVar: "STRIPE_SECRET_KEY",
      ttlSeconds: 60,
    });

    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const [view] = service.list();
    expect(onNewRequest).toHaveBeenCalledTimes(1);
    expect(view).toMatchObject({
      callerLabel: "Codex Worker",
      name: "STRIPE_SECRET_KEY",
      label: "Stripe Secret Key",
      envVar: "STRIPE_SECRET_KEY",
      delivery: "file",
      ttlSeconds: 60,
      savedKeychainAvailable: false,
    });

    const secretPlaintext = "sk_live_super_secret_987654321";
    const submitResult = await service.submit({ id: view.id, value: secretPlaintext });
    expect(submitResult).toEqual({ resolved: true });

    const outcome = await pendingPromise;
    expect(outcome.status).toBe("granted");
    if (outcome.status !== "granted") throw new Error("expected granted");

    // Result and change events NEVER contain the secret value
    expect(JSON.stringify(outcome)).not.toContain(secretPlaintext);
    expect(JSON.stringify(changes)).not.toContain(secretPlaintext);

    // File exists with 0600 permissions inside 0700 dir and holds the exact secret
    expect(statSync(service.ephemeralDir).mode & 0o777).toBe(0o700);
    expect(statSync(outcome.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(outcome.path, "utf8")).toBe(secretPlaintext);

    // dispose() wipes and removes the ephemeral file
    service.dispose();
    expect(existsSync(outcome.path)).toBe(false);
  });

  it("auto-wipes ephemeral secret file when TTL expires", async () => {
    vi.useFakeTimers();
    const dataDirectory = makeDir();
    const service = new SecretRequestService({ dataDirectory });
    services.push(service);

    const promise = service.request({
      callerLabel: "Agent",
      name: "TEMP_TOKEN",
      ttlSeconds: 15,
    });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const [view] = service.list();
    await service.submit({ id: view.id, value: "ephemeral-secret-123" });

    const outcome = await promise;
    expect(outcome.status).toBe("granted");
    if (outcome.status !== "granted") throw new Error("expected granted");
    expect(existsSync(outcome.path)).toBe(true);

    vi.advanceTimersByTime(15_001);
    expect(existsSync(outcome.path)).toBe(false);
  });

  it("supports optional Keychain save and direct Main-process reuse without exposing secret to Renderer", async () => {
    const dataDirectory = makeDir();
    const keychain = createMemoryKeychain();
    const service = new SecretRequestService({ dataDirectory, keychain });
    services.push(service);

    // First request: save to Keychain
    const first = service.request({ callerLabel: "Agent", name: "NPM_TOKEN" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const firstView = service.list()[0];
    expect(firstView.savedKeychainAvailable).toBe(false);
    await service.submit({ id: firstView.id, value: "npm_secret_abc", saveToKeychain: true });
    const firstOutcome = await first;
    expect(firstOutcome.status).toBe("granted");
    expect(keychain.setSecret).toHaveBeenCalledTimes(1);

    // Second request: savedKeychainAvailable is true; submit with useSavedKeychain without value
    const second = service.request({ callerLabel: "Agent", name: "NPM_TOKEN" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const secondView = service.list()[0];
    expect(secondView.savedKeychainAvailable).toBe(true);
    expect(JSON.stringify(secondView)).not.toContain("npm_secret_abc");

    await service.submit({ id: secondView.id, useSavedKeychain: true });
    const secondOutcome = await second;
    expect(secondOutcome.status).toBe("granted");
    if (secondOutcome.status !== "granted") throw new Error("expected granted");
    expect(readFileSync(secondOutcome.path, "utf8")).toBe("npm_secret_abc");
  });

  it("enforces max 5 concurrent pending requests, honors AbortSignal, timeout, and cancel", async () => {
    vi.useFakeTimers();
    const dataDirectory = makeDir();
    const service = new SecretRequestService({ dataDirectory, defaultTimeoutMs: 1_000, maxPending: 5 });
    services.push(service);

    const abortController = new AbortController();
    const p1 = service.request({ callerLabel: "A", name: "S1" }, abortController.signal);
    const p2 = service.request({ callerLabel: "A", name: "S2" });
    const p3 = service.request({ callerLabel: "A", name: "S3" });
    const p4 = service.request({ callerLabel: "A", name: "S4" });
    const p5 = service.request({ callerLabel: "A", name: "S5" });
    await vi.waitFor(() => expect(service.list()).toHaveLength(5));

    // 6th request is rejected
    await expect(service.request({ callerLabel: "A", name: "S6" })).rejects.toThrow(/maximum 5/i);

    // Abort cancels p1
    abortController.abort();
    expect(await p1).toMatchObject({ status: "cancelled" });

    // User denies p2
    const s2View = service.list().find((item) => item.name === "S2")!;
    service.cancel({ id: s2View.id, reason: "Not now" });
    expect(await p2).toEqual({ status: "denied", reason: "Not now" });

    // Remaining requests time out
    vi.advanceTimersByTime(1_001);
    expect(await p3).toMatchObject({ status: "timeout" });
    expect(await p4).toMatchObject({ status: "timeout" });
    expect(await p5).toMatchObject({ status: "timeout" });
    expect(service.list()).toHaveLength(0);
  });
});
