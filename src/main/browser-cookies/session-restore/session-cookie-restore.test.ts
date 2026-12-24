import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cookie, CookiesSetDetails, Session } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CdpCookie, CookieStorageEngineApi, SessionCookieRestoreApi } from "../contracts";
import { createSessionCookieRestore } from "./index";
import { SnapshotStore } from "./snapshot-store";

const secure = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
  encryptStringAsync: vi.fn<(plain: string) => Promise<Buffer>>(),
  decryptStringAsync: vi.fn<(sealed: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  encryptString: vi.fn<(plain: string) => Buffer>(),
  decryptString: vi.fn<(sealed: Buffer) => string>(),
}));
vi.mock("electron", () => ({ safeStorage: secure }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { resolve, promise };
}

const partition = "persist:profile-a";
const other = "persist:profile-b";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const row: CdpCookie = {
  name: "sample", value: "sample-local-value", domain: "app.example.org", path: "/",
  httpOnly: true, secure: true, sameSite: "Strict", session: true, expires: -1,
};
const key = { topLevelSite: "https://example.net", hasCrossSiteAncestor: true };
const native: Cookie = {
  name: row.name, value: row.value, domain: row.domain, hostOnly: true, path: "/",
  secure: true, httpOnly: true, sameSite: "strict", session: true,
};

function fakeSession(initial: Cookie[] = []) {
  const cookies = Object.assign(new EventEmitter(), {
    get: vi.fn(async (_filter: object) => initial),
    set: vi.fn(async (_details: CookiesSetDetails) => {}),
  });
  return {
    target: { cookies } as unknown as Session,
    cookies,
    change: (cookie: Cookie = native, removed = false) =>
      cookies.emit("changed", {}, cookie, removed ? "explicit" : "inserted", removed),
  };
}

const read = vi.fn<CookieStorageEngineApi["readAllCookiesViaCdp"]>();
const write = vi.fn<CookieStorageEngineApi["writeCookies"]>();
const storage = { readAllCookiesViaCdp: read, writeCookies: write } as unknown as CookieStorageEngineApi;
let directory: string;
let snapshots: string;
let store: SnapshotStore;
const engines: SessionCookieRestoreApi[] = [];
const vault = new Map<string, string>();

function create(isEnabled = () => true) {
  const engine = createSessionCookieRestore({ dataDirectory: directory, storage, isEnabled });
  engines.push(engine);
  return engine;
}

function path(p = partition) {
  return join(snapshots, `${createHash("sha256").update(p).digest("hex").slice(0, 24)}.enc`);
}

async function seed(rows: CdpCookie[] = [row], p = partition) {
  await store.write(p, rows, () => true);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "moshi-snapshots-"));
  snapshots = join(directory, "browser-cookies", "session-snapshots");
  store = new SnapshotStore(directory);
  vi.resetAllMocks();
  secure.encryptString.mockImplementation((plain) => {
    const id = `test-blob-${vault.size}`;
    vault.set(id, plain);
    return Buffer.from(id);
  });
  secure.decryptString.mockImplementation((sealed) => vault.get(sealed.toString())!);
  secure.encryptStringAsync.mockImplementation(async (plain) => {
    const id = `test-blob-${vault.size}`;
    vault.set(id, plain);
    return Buffer.from(id);
  });
  secure.decryptStringAsync.mockImplementation(async (sealed) => ({
    result: vault.get(sealed.toString())!, shouldReEncrypt: false,
  }));
  read.mockResolvedValue([]);
  write.mockImplementation(async (_target, rows) => ({
    confirmedCount: rows.length, rejectedCount: 0, unknownCount: 0, expiredCount: 0,
    partitionSkippedCount: 0, slotCollisions: 0, domains: [], confirmedKeys: [],
  }));
});

afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  for (const engine of engines.splice(0)) engine.dispose();
  vi.useRealTimers();
  vault.clear();
  await rm(directory, { recursive: true, force: true });
});

describe("encrypted session snapshots", () => {
  it.each(["basic_text", "unknown"])("rejects Linux %s even if encryption reports available", async (backend) => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    secure.getSelectedStorageBackend.mockReturnValue(backend);
    const service = create();
    expect(service.checkSecureStorage()).toMatchObject({ available: false, backend, reason: expect.any(String) });
    const { target, cookies } = fakeSession([native]);
    await service.ensureRestored(partition, target);
    await service.saveAfterImport(partition, target);
    await service.flushBeforeExit();
    await expect(seed()).rejects.toThrow();
    expect(cookies.listenerCount("changed")).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(secure.encryptStringAsync).not.toHaveBeenCalled();
    expect(secure.encryptString).not.toHaveBeenCalled();
    await expect(stat(path())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never falls back to synchronous encryption when the asynchronous backend refuses", async () => {
    secure.isAsyncEncryptionAvailable.mockResolvedValueOnce(false);
    await expect(seed()).rejects.toThrow();
    secure.encryptStringAsync.mockRejectedValueOnce(new Error("locked"));
    await expect(seed()).rejects.toThrow("locked");
    expect(secure.encryptString).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it("writes only encrypted bytes through a private file and binds the envelope to its partition", async () => {
    await seed();
    expect(await readFile(path(), "utf8")).not.toContain(row.value);
    expect(await store.read(partition)).toEqual([row]);
    expect(secure.encryptString).not.toHaveBeenCalled();
    expect(secure.decryptString).not.toHaveBeenCalled();
    if (process.platform !== "win32") {
      expect((await stat(path())).mode & 0o777).toBe(0o600);
      expect((await stat(snapshots)).mode & 0o777).toBe(0o700);
    }
    expect(await readdir(snapshots)).toHaveLength(1);
    await rename(path(), path(other));
    await expect(store.read(other)).rejects.toThrow("Invalid session snapshot");
  });

  it("supports test bindings with only synchronous methods", async () => {
    const { encryptStringAsync, decryptStringAsync } = secure;
    Object.assign(secure, { encryptStringAsync: undefined, decryptStringAsync: undefined });
    try {
      await seed();
      expect(await store.read(partition)).toEqual([row]);
      expect(secure.encryptString).toHaveBeenCalledOnce();
      expect(secure.decryptString).toHaveBeenCalledOnce();
    } finally {
      Object.assign(secure, { encryptStringAsync, decryptStringAsync });
    }
  });

  it("preserves unreadable files through import and quit, until an explicit clear", async () => {
    await seed();
    const original = await readFile(path());
    await rename(path(), path() + ".saved");
    await mkdir(path()); // EISDIR, even when running as root
    const { target } = fakeSession();
    const engine = create();
    await engine.ensureRestored(partition, target);
    await rm(path(), { recursive: true });
    await rename(path() + ".saved", path());
    await engine.saveAfterImport(partition, target);
    await engine.flushBeforeExit();
    expect(read).not.toHaveBeenCalled();
    expect(await readFile(path())).toEqual(original);
    await engine.clearSnapshot(partition);
    expect(await readdir(snapshots)).toEqual([]);
  });

  it("does not rewrite a snapshot after a temporary decryption error", async () => {
    await seed();
    secure.decryptStringAsync.mockRejectedValueOnce(new Error("locked"));
    const engine = create();
    const { target, cookies } = fakeSession();
    await engine.ensureRestored(partition, target);
    await engine.saveAfterImport(partition, target);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(await store.read(partition)).toEqual([row]);
  });
});

describe("partition lifetime", () => {
  it("joins the same restore, uses no helper for ordinary rows and never overwrites a live row", async () => {
    await seed([row, { ...row, name: "existing" }, { ...row, name: "wide", domain: ".example.org" }]);
    const { target, cookies } = fakeSession([{ ...native, name: "existing", value: "newer" }]);
    const engine = create();
    const first = engine.ensureRestored(partition, target);
    engine.trackSession(partition, target);
    expect(engine.ensureRestored(partition, target)).toBe(first);
    await first;
    await engine.ensureRestored(partition, target);
    expect(secure.decryptStringAsync).toHaveBeenCalledOnce();
    expect(cookies.listenerCount("changed")).toBe(1);
    expect(cookies.set).toHaveBeenCalledTimes(2);
    const [host, wide] = cookies.set.mock.calls.map(([c]) => c);
    expect(host).toMatchObject({ name: row.name, url: "https://app.example.org/", sameSite: "strict" });
    expect(host).not.toHaveProperty("domain");
    expect(wide.domain).toBe(".example.org");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("falls back only for CHIPS, ambiguous scopes and native failures", async () => {
    const chip = { ...row, partitionKey: key };
    await seed([row, chip, { ...row, name: "normal" }, { ...row, name: "failed" }]);
    read.mockResolvedValueOnce([{ ...chip, value: "already-present" }]);
    const { target, cookies } = fakeSession();
    cookies.set.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unavailable"));
    await create().ensureRestored(partition, target);
    expect(cookies.set.mock.calls.map(([c]) => c.name)).toEqual(["normal", "failed"]);
    expect(write).toHaveBeenCalledOnce();
    const [session, rows, options] = write.mock.calls[0];
    expect(session).toBe(target);
    expect(rows.map((c) => c.name)).toEqual([row.name, "failed"]);
    expect(options).toMatchObject({ enableChips: true, enableShadowRemoval: false });
  });

  it("requires an independent live check when native enumeration fails", async () => {
    await seed([row, { ...row, name: "missing" }]);
    const { target, cookies } = fakeSession();
    cookies.get.mockRejectedValueOnce(new Error("native enumeration unavailable"));
    read.mockResolvedValueOnce([{ ...row, value: "newer" }]);
    await create().ensureRestored(partition, target);
    expect(cookies.set).not.toHaveBeenCalled();
    expect(write.mock.calls[0][1].map((c) => c.name)).toEqual(["missing"]);
  });

  it("releases navigation after 3s but blocks all saves until the actual restore is settled", async () => {
    await seed();
    const { target, cookies, change } = fakeSession();
    const gate = deferred<Cookie[]>();
    const started = deferred<void>();
    cookies.get.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
    const engine = create();
    vi.useFakeTimers();
    let ready = false;
    const nav = engine.ensureRestored(partition, target).then(() => { ready = true; });
    await started.promise;
    const saving = engine.saveAfterImport(partition, target);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await nav;
    change({ ...native, value: "later" });
    expect(read).not.toHaveBeenCalled();
    expect(await store.read(partition)).toEqual([row]);
    read.mockResolvedValueOnce([{ ...row, value: "later" }]);
    gate.resolve([]); // Stale result from a read started before the page changed.
    await saving;
    expect(cookies.set).not.toHaveBeenCalled();
    expect((await store.read(partition))[0].value).toBe("later");
  });

  it("debounces only session changes and flushes immediately on import", async () => {
    const { target, change } = fakeSession();
    const engine = create();
    await engine.ensureRestored(partition, target);
    vi.useFakeTimers();
    change({ ...native, expirationDate: 2_000_000_000, session: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).not.toHaveBeenCalled();
    change();
    await vi.advanceTimersByTimeAsync(29_999);
    change();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    change();
    read.mockResolvedValueOnce([row, { ...row, name: "persistent", session: false, expires: 2_000_000_000 }]);
    await engine.saveAfterImport(partition, target);
    expect(await store.read(partition)).toEqual([row]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("clear and shutdown", () => {
  it("clears only after pending restores settle and invalidates queued writes", async () => {
    await seed();
    const pending = deferred<void>();
    const started = deferred<void>();
    const { target, cookies } = fakeSession();
    cookies.set.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const engine = create();
    const ready = engine.ensureRestored(partition, target);
    await started.promise;
    const saving = engine.saveAfterImport(partition, target);
    const clear = engine.clearSnapshot(partition);
    expect(await readdir(snapshots)).toHaveLength(1);
    pending.resolve();
    await Promise.all([clear, ready, saving]);
    expect(read).not.toHaveBeenCalled();
    expect(await readdir(snapshots)).toHaveLength(0);
    await engine.ensureRestored(partition, target);
    expect(cookies.set).toHaveBeenCalledOnce();
  });

  it("does not let a delayed encryption commit after disabling", async () => {
    const { target, cookies, change } = fakeSession();
    const pending = deferred<Buffer>();
    const started = deferred<void>();
    const engine = create();
    await engine.ensureRestored(partition, target);
    read.mockResolvedValue([row]);
    secure.encryptStringAsync.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const save = engine.saveAfterImport(partition, target);
    await started.promise;
    const queued = engine.saveAfterImport(partition, target);
    change();
    const disable = engine.setEnabled(false);
    expect(cookies.listenerCount("changed")).toBe(0);
    pending.resolve(Buffer.from("test-blob"));
    expect(await disable).toEqual({ ok: true });
    await Promise.all([queued, save]);
    expect(read).toHaveBeenCalledOnce();
    await expect(stat(path())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await engine.setEnabled(true)).toEqual({ ok: true });
    expect(cookies.listenerCount("changed")).toBe(1);
  });

  it("reports deletion failures, still deletes other profiles and supports a retry", async () => {
    await seed();
    await mkdir(path(other)); // unlink must fail, irrespective of POSIX permissions
    await writeFile(join(snapshots, "unrelated.txt"), "preserve");
    const engine = create();
    await expect(engine.clearSnapshot(other)).rejects.toThrow();
    expect(await engine.setEnabled(false)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(engine.isEnabled()).toBe(false);
    await expect(stat(path())).rejects.toMatchObject({ code: "ENOENT" });
    await rm(path(other), { recursive: true });
    expect(await engine.setEnabled(false)).toEqual({ ok: true });
    expect(await readdir(snapshots)).toEqual(["unrelated.txt"]);
  });

  it("retries deletion at startup when disabled without opening the old snapshot", async () => {
    await seed();
    const engine = create(() => false);
    const { target, cookies } = fakeSession();
    await engine.ensureRestored(partition, target);
    await engine.setEnabled(false);
    expect(cookies.listenerCount("changed")).toBe(0);
    expect(secure.decryptStringAsync).not.toHaveBeenCalled();
    expect(await readdir(snapshots)).toEqual([]);
  });

  it("starts tracking an already open session when the disabled preference becomes enabled", async () => {
    let preference = false;
    const engine = create(() => preference);
    const { target, cookies } = fakeSession([native]);
    read.mockResolvedValue([row]);
    await engine.ensureRestored(partition, target);
    engine.trackSession(partition, target);
    expect(cookies.listenerCount("changed")).toBe(0);
    expect(await engine.setEnabled(true)).toEqual({ ok: true });
    // The settings store confirms its preference only after this callback.
    preference = true;
    expect(cookies.listenerCount("changed")).toBe(1);
    await engine.flushBeforeExit();
    expect(await store.read(partition)).toEqual([row]);
  });

  it("starts native reads in parallel at quit, keeps known partition keys and creates no helper when verified", async () => {
    const chip = { ...row, partitionKey: key };
    const plainRow: CdpCookie = { ...row, name: "plain", secure: false };
    const plainNative: Cookie = { ...native, name: "plain", secure: false };
    await seed([chip]);
    const first = fakeSession();
    const second = fakeSession([plainNative, { ...native, name: "persistent", expirationDate: 42 }]);
    const engine = create();
    await Promise.all([engine.ensureRestored(partition, first.target), engine.ensureRestored(other, second.target)]);
    expect(write.mock.calls[0][1][0].partition).toEqual({ status: "partitioned", partitionKey: key });
    const gate = deferred<Cookie[]>();
    first.cookies.get.mockReturnValueOnce(gate.promise);
    read.mockClear();
    write.mockClear();
    first.change();
    second.change(plainNative);
    const flushing = engine.flushBeforeExit();
    expect(engine.flushBeforeExit()).toBe(flushing);
    await vi.waitFor(() => expect(second.cookies.get).toHaveBeenCalledOnce());
    expect(first.cookies.get).toHaveBeenLastCalledWith({});
    gate.resolve([native]);
    await flushing;
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await store.read(partition)).toEqual([chip]);
    expect(await store.read(other)).toEqual([plainRow]);
  });

  it("keeps newly set partitioned session cookies partitioned on exit and never downgrades on fallback", async () => {
    const chip = { ...row, name: "chips", partitionKey: key };
    const chipsNative: Cookie = { ...native, name: "chips" };
    const { target, change } = fakeSession([chipsNative]);
    const engine = create();
    await engine.ensureRestored(partition, target);
    change(chipsNative);
    read.mockResolvedValueOnce([chip]);
    await engine.flushBeforeExit();
    expect(read).toHaveBeenCalledOnce();
    expect(await store.read(partition)).toEqual([chip]);

    // When the partition-aware exit read is unavailable, omit unverified Secure cookies
    // rather than persisting them as unpartitioned.
    const secondSession = fakeSession([chipsNative]);
    const secondEngine = create();
    await secondEngine.ensureRestored(other, secondSession.target);
    secondSession.change(chipsNative);
    read.mockRejectedValueOnce(new Error("cdp unavailable at exit"));
    await secondEngine.flushBeforeExit();
    expect(await store.read(other)).toEqual([]);
  });

  it("re-verifies live Secure cookies whose restore was skipped due to an existing scope", async () => {
    await seed([row]);
    const liveChip = { ...row, value: "live-chips-value", partitionKey: key };
    const { target } = fakeSession([{ ...native, value: liveChip.value }]);
    const engine = create();
    await engine.ensureRestored(partition, target);
    read.mockResolvedValueOnce([liveChip]);
    await engine.flushBeforeExit();
    expect(read).toHaveBeenCalledOnce();
    expect(await store.read(partition)).toEqual([liveChip]);

    // Even when the previously saved row was non-Secure, a live Secure cookie at the same
    // scope must be verified rather than assumed unpartitioned.
    await seed([{ ...row, secure: false }], other);
    const second = fakeSession([{ ...native, value: liveChip.value }]);
    const secondEngine = create();
    await secondEngine.ensureRestored(other, second.target);
    read.mockRejectedValueOnce(new Error("cdp unavailable"));
    await secondEngine.flushBeforeExit();
    expect(await store.read(other)).toEqual([]);
  });

  it("does not revive a removed partitioned row on exit", async () => {
    await seed([{ ...row, partitionKey: key }]);
    const { target, change } = fakeSession();
    const engine = create();
    await engine.ensureRestored(partition, target);
    change(native, true);
    await engine.flushBeforeExit();
    expect(await store.read(partition)).toEqual([]);
  });

  it("lets exit overtake a stalled helper read and discards the late result", async () => {
    const plainRow: CdpCookie = { ...row, secure: false };
    const plainNative: Cookie = { ...native, secure: false };
    const engine = create();
    const { target, cookies } = fakeSession([plainNative]);
    const started = deferred<void>();
    const pending = deferred<CdpCookie[]>();
    read.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const save = engine.saveAfterImport(partition, target);
    await started.promise;
    await engine.flushBeforeExit(500);
    expect(cookies.get).toHaveBeenCalledOnce();
    expect(await store.read(partition)).toEqual([plainRow]);
    pending.resolve([{ ...plainRow, value: "stale" }]);
    await save;
    expect(read).toHaveBeenCalledOnce();
    expect(await store.read(partition)).toEqual([plainRow]);
  });

  it("falls back to the native jar when a CDP reader is not available without downgrading unverified Secure rows", async () => {
    const plainRow: CdpCookie = { ...row, name: "plain", secure: false };
    const plainNative: Cookie = { ...native, name: "plain", secure: false };
    const { target } = fakeSession([native, plainNative, { ...native, name: "persistent", expirationDate: 0 }]);
    read.mockRejectedValueOnce(new Error("unavailable"));
    await create().saveAfterImport(partition, target);
    expect(await store.read(partition)).toEqual([plainRow]);
  });

  it("skips incomplete restores at quit and bounds a hung native read", async () => {
    await seed();
    const first = fakeSession();
    const second = fakeSession();
    const restoreGate = deferred<Cookie[]>();
    const quitGate = deferred<Cookie[]>();
    first.cookies.get.mockReturnValueOnce(restoreGate.promise);
    second.cookies.get.mockReturnValueOnce(quitGate.promise);
    const engine = create();
    await engine.ensureRestored(other, second.target);
    const restoring = engine.ensureRestored(partition, first.target);
    await vi.waitFor(() => expect(first.cookies.get).toHaveBeenCalled());
    vi.useFakeTimers();
    const exiting = engine.flushBeforeExit(50);
    await vi.advanceTimersByTimeAsync(50);
    await exiting;
    restoreGate.resolve([]);
    quitGate.resolve([native]);
    await restoring;
    await vi.advanceTimersByTimeAsync(0);
    expect(first.cookies.get).toHaveBeenCalledOnce();
    expect(first.cookies.set).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await store.read(partition)).toEqual([row]);
    expect(await store.read(other)).toEqual([]);
  });
});
