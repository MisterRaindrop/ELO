import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MobileServer, type MobileTerminal } from "../mobile-server";
import { muxPair } from "./mux-test-support";

const fingerprint = "b".repeat(64);
const endpoint = { url: "wss://relay.example.com/ws", serverId: "test-mac", publicKeyB64Url: "A".repeat(43) };
const terminal = {
  open: async () => ({ connectionId: "unused", transport: "unused" }),
  ready() {}, write() {}, resize() {}, close() {}, onData: () => () => {}, onExit: () => () => {},
};

function startPairRequest(mac: MobileServer, connectionId: string, code: string) {
  return relayRequest(mac, connectionId, "pairing", "/v1/pair", JSON.stringify({ code, name: "Relay phone" }));
}

function relayRequest(mac: MobileServer, connectionId: string, deviceId: string, path: string, body?: string, token?: string) {
  const pair = muxPair();
  mac.attachRelaySession(pair.server, { kind: "interactive", deviceId, connectionId });
  const stream = pair.client.open();
  const result = new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    let data = "";
    stream.once("reset", reject);
    stream.on("readable", () => {
      for (let chunk = stream.read(); chunk; chunk = stream.read()) data += chunk.toString();
      const offset = data.indexOf("\r\n\r\n");
      if (offset < 0) return;
      const length = Number(/\r\nContent-Length: (\d+)/i.exec(data.slice(0, offset))?.[1]);
      const bytes = data.slice(offset + 4);
      if (Number.isFinite(length) && Buffer.byteLength(bytes) >= length) {
        stream.off("reset", reject);
        resolve({ status: Number(data.slice(9, 12)), body: JSON.parse(bytes) });
      }
    });
    const headers = body === undefined ? "" : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`;
    const authorization = token ? `Authorization: Bearer ${token}\r\n` : "";
    void stream.send(Buffer.from(`${body === undefined ? "GET" : "POST"} ${path} HTTP/1.1\r\nHost: moshi.local\r\n${headers}${authorization}\r\n${body ?? ""}`)).catch(reject);
  });
  return { result, close: () => pair.client.close() };
}

it("waits for the QR and device allowlist ACKs, persists before disclosure and consumes the pairing code once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moshi-relay-pairing-"));
  let acknowledge: (() => void) | undefined;
  const sync = vi.fn((_snapshot: ReturnType<MobileServer["relayAllowlist"]>, required?: boolean) => required
    ? new Promise<void>((resolve) => { acknowledge = resolve; }) : Promise.resolve());
  const server = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", snapshot: () => ({}),
    commands: new Map(), terminal, relayFingerprint: fingerprint, onRelayAllowlistChanged: sync });
  let first: ReturnType<typeof startPairRequest> | undefined;
  let second: ReturnType<typeof startPairRequest> | undefined;
  try {
    await server.start();
    let showed = false;
    const invitation = server.createRelayPairing(endpoint).then((url) => { showed = true; return new URL(url); });
    expect(showed).toBe(false);
    expect(sync).toHaveBeenCalledExactlyOnceWith({ devices: [], pairing: expect.objectContaining({ hash: expect.any(String) }) }, true);
    acknowledge!();
    const url = await invitation;
    const access = url.searchParams.get("ra")!;
    const code = url.searchParams.get("code")!;
    expect(sync.mock.calls[0]![0].pairing?.hash).toBe(createHash("sha256").update(access).digest("hex"));

    first = startPairRequest(server, "first", code);
    let returned = false;
    const response = first.result.then((result) => { returned = true; return result; });
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
    const list = JSON.parse(await readFile(join(directory, "relay-devices.json"), "utf8"));
    expect(list).toEqual([expect.objectContaining({ identityScope: fingerprint, relayAccessHash: expect.any(String) })]);
    expect(returned).toBe(false);
    expect(sync.mock.calls[1]![0]).toMatchObject({ devices: [{ deviceId: list[0].id, tokenHash: list[0].relayAccessHash }],
      pairing: sync.mock.calls[0]![0].pairing });
    second = startPairRequest(server, "second", code);
    expect((await second.result).status).toBe(401);
    acknowledge!();
    const committed = await response;
    expect(committed).toMatchObject({ status: 200, body: { deviceId: list[0].id, protocol: 1, macFingerprint: fingerprint } });
    expect(createHash("sha256").update(String(committed.body.relayAccessToken)).digest("hex")).toBe(list[0].relayAccessHash);
    await vi.waitFor(() => expect(server.relayAllowlist().pairing).toBeUndefined());
  } finally {
    acknowledge?.();
    first?.close();
    second?.close();
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("retries a failed pairing rollback in the background while existing Relay phones stay authorized", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moshi-relay-pair-rollback-"));
  const path = join(directory, "relay-devices.json");
  const backup = join(directory, "devices-before-rollback.json");
  const token = "existing-token";
  const healthy = { id: "healthy-phone", name: "Already paired", hash: createHash("sha256").update(token).digest("hex"),
    relayAccessHash: "c".repeat(64), expiresAt: Date.now() + 60_000, identityScope: fingerprint };
  await writeFile(path, JSON.stringify([healthy]));
  const sync = async (snapshot: ReturnType<MobileServer["relayAllowlist"]>, required?: boolean) => {
    if (!required || snapshot.devices.length !== 2) return;
    await rename(path, backup);
    await mkdir(path);
    throw new Error("Missing allowlist ACK");
  };
  const disconnect = vi.fn();
  const server = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", snapshot: () => ({}),
    commands: new Map(), terminal, relayFingerprint: fingerprint, onRelayAllowlistChanged: sync, onRelayDisconnectDevice: disconnect });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    await server.start();
    const code = new URL(await server.createRelayPairing(endpoint)).searchParams.get("code")!;
    const failed = startPairRequest(server, "failed-pairing", code);
    try {
      const response = await failed.result;
      expect(response).toEqual({ status: 400, body: { error: "Missing allowlist ACK" } });
    } finally { failed.close(); }
    expect(warn).toHaveBeenCalledWith("手机配对回滚未能保存，将重试清理");
    expect(server.authorizationBlocked).toBe(false);
    expect(disconnect).not.toHaveBeenCalled();
    expect(server.relayAllowlist().devices.map(({ deviceId }) => deviceId)).toEqual([healthy.id]);
    const request = relayRequest(server, "existing-phone", healthy.id, "/v1/snapshot", undefined, token);
    try { expect((await request.result).status).toBe(200); } finally { request.close(); }

    await rm(path, { recursive: true });
    await rename(backup, path);
    expect(JSON.parse(await readFile(path, "utf8"))).toHaveLength(2);
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(path, "utf8"))).toEqual([healthy]));
  } finally {
    await server.stop();
    vi.useRealTimers();
    warn.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps Relay working when HTTPS authorization is corrupt and refuses a session without a device ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moshi-relay-pair-isolation-"));
  const active = { id: "active", identityScope: fingerprint };
  const old = { id: "old", identityScope: "a".repeat(64) };
  const token = "fixture-token";
  await writeFile(join(directory, "devices.json"), "[{\n");
  await writeFile(join(directory, "relay-devices.json"), JSON.stringify([active, old].map((device) => ({ ...device,
    name: "Phone", hash: createHash("sha256").update(token).digest("hex"), relayAccessHash: "c".repeat(64), expiresAt: Date.now() + 60_000,
  }))));
  const server = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", snapshot: () => ({}),
    commands: new Map(), terminal, relayFingerprint: fingerprint });
  try {
    await server.start();
    expect(server.authorizationBlocked).toBe(true);
    expect(server.relayAllowlist().devices.map(({ deviceId }) => deviceId)).toEqual([active.id]);
    const authorized = relayRequest(server, "authorized", active.id, "/v1/snapshot", undefined, token);
    try { expect((await authorized.result).status).toBe(200); } finally { authorized.close(); }
    for (const deviceId of [undefined, old.id]) {
      const pair = muxPair();
      const closed = vi.fn();
      pair.client.once("close", closed);
      server.attachRelaySession(pair.server, { kind: "interactive", connectionId: "unauthorized", deviceId });
      expect(closed).toHaveBeenCalledOnce();
    }
    // A stopped service can recover without loading either old store.
    await server.stop();
    const offline = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", snapshot: () => ({}), commands: new Map(), terminal });
    await offline.revokeAll();
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe("[]");
    expect(await readFile(join(directory, "relay-devices.json"), "utf8")).toBe("[]");
  } finally {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("limits pairing attempts globally even across different Relay connections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moshi-relay-pair-rate-"));
  const server = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", snapshot: () => ({}),
    commands: new Map(), terminal, relayFingerprint: fingerprint });
  await server.start();
  try {
    for (let index = 0; index < 13; index++) {
      const request = startPairRequest(server, `connection-${index}`, "invalid");
      try { expect((await request.result).status).toBe(index < 12 ? 401 : 429); }
      finally { request.close(); }
    }
  } finally {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([true, false])("recovers large terminal baselines and repeated overflow via Relay (resync=%s)", async (resync) => {
  const directory = await mkdtemp(join(tmpdir(), "moshi-relay-terminal-"));
  const deviceId = "terminal-phone", token = "terminal-token", connectionID = "tty";
  const oversizedScreen = (label: string) => "x".repeat(2_000_001) + "\x1b[2J\x1b[H" + label;
  await writeFile(join(directory, "relay-devices.json"), JSON.stringify([{
    id: deviceId, name: "Already paired", hash: createHash("sha256").update(token).digest("hex"),
    relayAccessHash: "c".repeat(64), expiresAt: Date.now() + 60_000, identityScope: fingerprint,
  }]));
  let output!: Parameters<MobileTerminal["onData"]>[0];
  const adapter: MobileTerminal = {
    ...terminal,
    open: async () => ({ connectionId: connectionID, transport: "daemon" }),
    ready: () => output({ connectionId: connectionID, data: oversizedScreen("baseline"), reset: true }),
    onData: (listener) => { output = listener; return () => {}; },
  };
  const server = new MobileServer({
    dataDirectory: directory, name: "Mac", version: "test", snapshot: () => ({}),
    commands: new Map(), terminal: adapter, relayFingerprint: fingerprint,
  });
  const call = async (path: string, body: object) => {
    const request = relayRequest(server, "terminal", deviceId, path, JSON.stringify(body), token);
    try { return await request.result; }
    finally { request.close(); }
  };
  const poll = (cursor: unknown) => call("/v1/terminal/poll", { connectionID, cursor, ...(resync ? { resync: 1 } : {}) });
  try {
    await server.start();
    expect((await call("/v1/terminal/open", { requestId: "open", hostID: "h", sessionID: "s", columns: 80, rows: 24 })).status).toBe(200);
    const baseline = await poll(0);
    expect(baseline).toMatchObject({ status: 200, body: { cursor: 1, reset: true, truncated: true } });
    expect(String(baseline.body.data)).toContain("baseline");
    expect(Buffer.byteLength(String(baseline.body.data))).toBeLessThan(2_000_000);
    if (!resync) expect(String(baseline.body.data).startsWith("\x18\x1bc")).toBe(true);

    let cursor = baseline.body.cursor;
    for (const round of [1, 2, 3]) {
      output({ connectionId: connectionID, data: oversizedScreen(`fresh-${round}`) });
      const recovered = await poll(cursor);
      if (!resync) {
        expect(recovered).toMatchObject({ status: 409, body: { code: "terminal_output_gap" } });
        break;
      }
      expect(recovered).toMatchObject({ status: 200, body: { cursor: round * 2, reset: true, truncated: true } });
      expect(String(recovered.body.data)).toContain(`fresh-${round}`);
      output({ connectionId: connectionID, data: " tail" });
      const delta = await poll(recovered.body.cursor);
      expect(delta).toMatchObject({ status: 200, body: { data: " tail", cursor: round * 2 + 1 } });
      cursor = delta.body.cursor;
    }
  } finally {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
