import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { createClaudeRateLimitProvider, deriveClaudeKeychainService } from "./claude-provider";

const keychain = vi.hoisted(() => vi.fn<() => Promise<{ stdout: string }>>());
vi.mock("node:child_process", async (load) => ({
  ...await load<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: keychain }),
}));
vi.mock("node:fs/promises", async (load) => ({
  ...await load<typeof import("node:fs/promises")>(), readFile: vi.fn(),
}));

afterEach(() => vi.resetAllMocks());

it.each([undefined, "inherited-token"])("uses only the profile file and injected fetch with Keychain disabled (env token %s)", async (envToken) => {
  const profile = { CLAUDE_CONFIG_DIR: "/isolated/claude", CLAUDE_CODE_OAUTH_TOKEN: envToken };
  keychain.mockResolvedValue({ stdout: JSON.stringify({ accessToken: "host-token" }) });
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ claudeAiOauth: { accessToken: "fixture-only" } }));
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  const snapshot = await createClaudeRateLimitProvider({
    disableKeychain: true, env: () => profile, fetchFn,
  }).fetch();

  expect(keychain).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledExactlyOnceWith(join(profile.CLAUDE_CONFIG_DIR, ".credentials.json"), "utf8");
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer fixture-only" }),
  }));
  expect(snapshot).toMatchObject({ status: "error", windows: [], error: "网络请求失败" });
  expect(JSON.stringify(snapshot)).not.toMatch(/fixture-only|host-token|inherited-token/u);
});

it("honors injected credentials without consulting the file or Keychain in isolation", async () => {
  const readCredentials = vi.fn().mockResolvedValue({ accessToken: "injected" });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ five_hour: { utilization: 15 } }));
  const snapshot = await createClaudeRateLimitProvider({ disableKeychain: true, readCredentials, fetchFn }).fetch();
  expect(snapshot).toMatchObject({ status: "ok", windows: [{ usedPercent: 15 }] });
  expect(readCredentials).toHaveBeenCalledOnce();
  expect(keychain).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "darwin")("reads the Keychain service for the selected account and resolves its env once", async () => {
  const profile = { CLAUDE_CONFIG_DIR: "/profile", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/secure" };
  const env = vi.fn(async () => profile);
  keychain.mockResolvedValue({ stdout: JSON.stringify({ claudeAiOauth: { accessToken: "fixture-keychain" } }) });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ five_hour: { utilization: 50 } }));
  const snapshot = await createClaudeRateLimitProvider({ env, fetchFn }).fetch({ accountId: "work" });
  expect(env).toHaveBeenCalledExactlyOnceWith("work");
  expect(keychain).toHaveBeenCalledExactlyOnceWith("/usr/bin/security",
    ["find-generic-password", "-s", deriveClaudeKeychainService(profile), "-w"], expect.any(Object));
  expect(readFile).not.toHaveBeenCalled();
  expect(snapshot).toMatchObject({ status: "ok", windows: [{ usedPercent: 50 }] });
  expect(JSON.stringify(snapshot)).not.toContain("fixture-keychain");
});

it("falls back to the profile file and does not forward a server error body to the renderer", async () => {
  keychain.mockRejectedValue(new Error("missing"));
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ claudeAiOauth: { accessToken: "fixture-secret" } }));
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { message: "fixture-secret" } }, { status: 500 }));
  const provider = createClaudeRateLimitProvider({ env: () => ({ CLAUDE_CONFIG_DIR: "/work" }), fetchFn });
  const snapshot = await provider.fetch();
  expect(readFile).toHaveBeenCalledWith(join("/work", ".credentials.json"), "utf8");
  expect(fetchFn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer fixture-secret" }), redirect: "manual",
  }));
  expect(snapshot).toMatchObject({ status: "error", windows: [], error: expect.stringContaining("HTTP 500") });
  expect(JSON.stringify(snapshot)).not.toContain("fixture-secret");
});
