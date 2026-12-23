import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rmdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import {
  handleGuestLinksRequest,
  MobileGuestLinksManager,
  type ActiveGuestLink,
  type CreatedGuestLink,
  type GuestThreadView,
  type MobileGuestLinksOptions,
  type PendingGuestMessage,
} from "./mobile-guest-links";

const START = 1_800_000_000_125;
const DAY_SECS = 86_400;
const DAY_MS = DAY_SECS * 1000;
const MIB = 1024 * 1024;
const OWNER = "full-control-device";
const READ_ONLY = "read-only-device";
const LINKS = "/v1/guest/links";
const threadPath = (token: string) => `/v1/guest/${token}/thread`;
const messagePath = (token: string) => `/v1/guest/${token}/message`;
const reviewPath = (id: string, action: "approve" | "dismiss") => `/v1/guest/messages/${id}/${action}`;
const attachment = (sizeBytes: number) => ({ name: "note.txt", sizeBytes, mimeType: "text/plain" });

describe("Electron guest links", () => {
  let directory: string;
  let storePath: string;
  let now: number;
  let options: MobileGuestLinksOptions;
  let manager: MobileGuestLinksManager;
  let server: Server;
  let origin: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "mobile-guest-links-"));
    storePath = join(directory, "guest-links.json");
    now = START;
    options = {
      dataDirectory: directory,
      now: () => now,
      readThread: (threadId) => threadId === "missing" ? undefined : { identity: threadId, title: `Room ${threadId}`, messages: [] },
    };
    manager = new MobileGuestLinksManager(options);
    server = createServer(async (req, res) => {
      const bearer = req.headers.authorization;
      const isReadOnly = bearer === `Bearer ${READ_ONLY}`;
      const handled = await handleGuestLinksRequest(req, res, {
        manager,
        isAuthenticatedDevice: isReadOnly || bearer === `Bearer ${OWNER}`,
        isReadOnly,
      });
      if (!handled) res.writeHead(404).end("fallback");
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  });

  function call(method: string, path: string, bearer?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  async function create(threadId = "one", ttlSecs?: number): Promise<CreatedGuestLink> {
    const response = await call("POST", LINKS, OWNER, { threadId, ttlSecs });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json() as Promise<CreatedGuestLink>;
  }

  async function list(bearer = OWNER): Promise<ActiveGuestLink[]> {
    const response = await call("GET", LINKS, bearer);
    expect(response.status).toBe(200);
    return response.json() as Promise<ActiveGuestLink[]>;
  }

  async function submit(token: string, body: unknown = { text: "Please review" }): Promise<PendingGuestMessage> {
    const response = await call("POST", messagePath(token), undefined, body);
    expect(response.status).toBe(202);
    return response.json() as Promise<PendingGuestMessage>;
  }

  it("creates and lists the exact wire fields and persists only the SHA-256 token digest", async () => {
    const link = await create();
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(link.token, "base64url")).toHaveLength(32);
    expect(link).toEqual({
      id: expect.any(String), token: link.token, sharePath: `/guest/${link.token}`, expiresAt: START + DAY_MS,
    });
    const contents = await readFile(storePath, "utf8");
    expect(contents).not.toContain(link.token);
    expect(JSON.parse(contents)).toEqual([{
      id: link.id, threadId: "one", tokenHash: [...createHash("sha256").update(link.token).digest()],
      createdAt: START, expiresAt: START + DAY_MS, revoked: false, pendingMessages: [], transcriptIdentity: "one",
    }]);
    if (process.platform !== "win32") expect((await stat(storePath)).mode & 0o777).toBe(0o600);
    expect(await list()).toEqual([{
      id: link.id, threadId: "one", createdAt: START, expiresAt: START + DAY_MS,
      revoked: false, viewerConnected: false, pendingMessages: [],
    }]);
    expect((await call("POST", LINKS, OWNER, { threadId: "missing" })).status).toBe(404);
    expect((await call("POST", LINKS, OWNER, { threadId: " one" })).status).toBe(400);
    expect((await call("POST", LINKS, OWNER, { threadId: "one", ttlSecs: 1.5 })).status).toBe(400);
  });

  it("authenticates all device endpoints and requires full control for every mutation", async () => {
    const link = await create();
    const pending = await submit(link.token);
    for (const [method, path, body] of [
      ["POST", LINKS, { threadId: "one" }],
      ["DELETE", `${LINKS}/${link.id}`],
      ["POST", reviewPath(pending.id, "approve")],
      ["POST", reviewPath(pending.id, "dismiss")],
    ] as const) {
      expect((await call(method, path, undefined, body)).status).toBe(401);
      expect((await call(method, path, link.token, body)).status).toBe(401);
      expect((await call(method, path, READ_ONLY, body)).status).toBe(403);
    }
    expect((await call("GET", LINKS)).status).toBe(401);
    expect((await call("GET", LINKS, link.token)).status).toBe(401);
    expect(await list(READ_ONLY)).toEqual(await list());
    expect((await list())[0].pendingMessages).toEqual([pending]);
  });

  it("reads only the token's live thread, projects chat fields, and redacts credential text", async () => {
    const secret = "provider-private-value";
    const readThread = vi.fn(() => ({
      identity: "one",
      title: `Project ${secret}`,
      messages: [
        { id: "u", author: "user", text: "Hello", createdAt: 1700.25, meta: { credentials: "extra-data" } },
        { id: "a", author: "assistant", text: "Open keychain://secret/item", kind: "text" },
        { id: "b", author: "bot", text: "key sk-abcdefghijklmnopqrst", type: "message" },
        { id: "encoded", author: "user", text: "provider%2Dprivate%2Dvalue" },
        { id: "d", author: "assistant", type: "diff", text: "private diff" },
        { id: "s", author: "system", text: "private system event" },
        { id: "f", author: "assistant", kind: "file-tree", text: "private file" },
        { id: "m", author: "assistant", text: { payload: "private data" } },
      ],
    }));
    manager = new MobileGuestLinksManager({ ...options, readThread, getProviderSecrets: async () => [secret] });
    const link = await create();
    expect((await list())[0].viewerConnected).toBe(false);
    expect((await call("GET", threadPath("X".repeat(43)), OWNER)).status).toBe(404);
    expect((await call("GET", threadPath(OWNER), OWNER)).status).toBe(404);
    expect((await call("POST", messagePath(OWNER), OWNER, { text: "Hi" })).status).toBe(404);
    expect((await call("POST", messagePath("X".repeat(43)), OWNER, {})).status).toBe(404);
    expect(readThread).toHaveBeenCalledTimes(1);

    const response = await call("GET", `${threadPath(link.token)}?threadId=other`, "invalid-device");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(readThread.mock.calls).toEqual([["one"], ["one"]]);
    expect(await response.json()).toEqual({
      threadId: "one", title: ACTIVITY_REDACTED, expiresAt: START + DAY_MS, pendingCount: 0,
      messages: [
        { id: "u", author: "user", text: "Hello", createdAt: 1700.25 },
        { id: "a", author: "assistant", text: ACTIVITY_REDACTED, createdAt: null },
        { id: "b", author: "bot", text: ACTIVITY_REDACTED, createdAt: null },
        { id: "encoded", author: "user", text: ACTIVITY_REDACTED, createdAt: null },
      ],
    });
    now += 29_999;
    expect((await list())[0].viewerConnected).toBe(true);
    now += 1;
    expect((await list())[0].viewerConnected).toBe(false);
  });

  it("queues guest messages for review and approves only once under concurrent requests", async () => {
    const link = await create();
    const submitted = await submit(link.token, {
      authorName: "Guest", text: "Please review", threadId: "other", linkId: "wrong", status: "approved",
      attachments: [{ fileName: "note.txt", size: 9, contentType: "text/plain", url: "https://example.test/file" }],
    });
    expect(submitted).toEqual({
      id: expect.any(String), linkId: link.id, threadId: "one", authorName: "Guest", text: "Please review",
      attachments: [attachment(9)], receivedAt: START, status: "pending",
    });
    expect((await list())[0].pendingMessages).toEqual([submitted]);
    const view = await call("GET", threadPath(link.token));
    expect(((await view.json()) as GuestThreadView).pendingCount).toBe(1);
    const approve = () => call("POST", reviewPath(submitted.id, "approve"), OWNER);
    const responses = await Promise.all([approve(), approve()]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const approved = { ...submitted, status: "approved", transcriptIdentity: "one" };
    expect(await responses.find((response) => response.ok)?.json()).toEqual(approved);
    expect(await responses.find((response) => response.status === 409)?.json()).toEqual({ error: "Guest message has already been reviewed" });
    expect((await list())[0].pendingMessages).toEqual([]);
    expect((await call("POST", reviewPath(submitted.id, "dismiss"), OWNER)).status).toBe(409);
    expect((await call("POST", reviewPath("unknown", "approve"), OWNER)).status).toBe(404);
  });

  it("dismisses pending messages, clears their attachments, and keeps their review conflict on reload", async () => {
    const link = await create();
    const pending = await submit(link.token, { text: "", attachments: [attachment(4)] });
    expect(pending).not.toHaveProperty("authorName");
    const dismiss = () => call("POST", reviewPath(pending.id, "dismiss"), OWNER);
    const dismissed = await dismiss();
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toEqual({ ...pending, status: "dismissed", attachments: [] });
    manager = new MobileGuestLinksManager(options);
    expect((await dismiss()).status).toBe(409);
    expect((await call("POST", reviewPath(pending.id, "approve"), OWNER)).status).toBe(409);
    expect((await call("POST", reviewPath("unknown", "dismiss"), OWNER)).status).toBe(404);
    expect((await list())[0].pendingMessages).toEqual([]);
  });

  it("bounds text, author names, attachment metadata, and per-message and pending attachment totals", async () => {
    const link = await create();
    for (const body of [
      { text: "😀".repeat(8_001) }, { text: "\0" }, { text: " \n " }, { text: 42 },
      { text: "ok", authorName: "😀".repeat(101) }, { text: "ok", authorName: "" }, { text: "ok", authorName: 42 },
      { text: "ok", attachments: Array(5).fill(attachment(1)) }, { text: "ok", attachments: null },
      { text: "ok", attachments: [attachment(10 * MIB), attachment(1)] },
      ...["..", ".", "a/b", "a\\b", "a\n", "a".repeat(256)].map((name) => ({ text: "ok", attachments: [{ ...attachment(1), name }] })),
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((bytes) => ({ text: "ok", attachments: [attachment(bytes)] })),
      { text: "ok", attachments: [{ ...attachment(1), mimeType: "text/plain\n" }] },
    ]) {
      expect((await call("POST", messagePath(link.token), undefined, body)).status).toBe(400);
    }
    const first = await submit(link.token, { text: "😀".repeat(8_000), attachments: [attachment(6 * MIB), attachment(4 * MIB)] });
    const second = await submit(link.token, { text: "", attachments: [attachment(10 * MIB)] });
    const tooMuch = () => call("POST", messagePath(link.token), undefined, { text: "ok", attachments: [attachment(1)] });
    expect((await tooMuch()).status).toBe(400);
    expect((await call("POST", reviewPath(first.id, "dismiss"), OWNER)).status).toBe(200);
    await submit(link.token, { text: "ok", attachments: [attachment(10 * MIB)] });
    expect((await call("POST", reviewPath(second.id, "approve"), OWNER)).status).toBe(200);
    expect((await tooMuch()).status).toBe(202);
  });

  it("rotates a thread's token and revokes links atomically, clearing their pending messages", async () => {
    const original = await create();
    const oldPending = await submit(original.token);
    const replacement = await create();
    expect(replacement.token).not.toBe(original.token);
    expect((await call("GET", threadPath(original.token))).status).toBe(404);
    expect((await call("POST", reviewPath(oldPending.id, "approve"), OWNER)).status).toBe(404);
    expect((await list()).map(({ id }) => id)).toEqual([replacement.id]);

    const pending = await submit(replacement.token);
    const revoke = () => call("DELETE", `${LINKS}/${replacement.id}`, OWNER);
    const response = await revoke();
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    manager = new MobileGuestLinksManager(options);
    expect((await revoke()).status).toBe(204);
    expect((await call("DELETE", `${LINKS}/unknown`, OWNER)).status).toBe(404);
    expect((await call("GET", threadPath(replacement.token))).status).toBe(404);
    expect((await call("POST", messagePath(replacement.token), OWNER, { text: "hello" })).status).toBe(404);
    expect((await call("POST", reviewPath(pending.id, "dismiss"), OWNER)).status).toBe(404);
    expect(await list()).toEqual([]);
    expect(JSON.parse(await readFile(storePath, "utf8"))).toEqual([
      expect.objectContaining({ id: original.id, revoked: true, pendingMessages: [] }),
      expect.objectContaining({ id: replacement.id, revoked: true, pendingMessages: [] }),
    ]);
  });

  it("expires after 24 hours, clears messages, retains the 410 response on reload, and prunes old digests", async () => {
    const link = await create();
    const pending = await submit(link.token, { text: "attachment", attachments: [attachment(MIB)] });
    now = START + DAY_MS - 1;
    expect((await call("GET", threadPath(link.token))).status).toBe(200);
    now += 1;
    manager = new MobileGuestLinksManager(options);
    expect((await call("GET", threadPath(link.token))).status).toBe(410);
    expect((await call("POST", messagePath(link.token), undefined, {})).status).toBe(410);
    expect((await call("POST", reviewPath(pending.id, "approve"), OWNER)).status).toBe(404);
    expect(await list()).toEqual([]);
    expect(JSON.parse(await readFile(storePath, "utf8"))[0].pendingMessages).toEqual([]);
    now += DAY_MS;
    expect((await call("GET", threadPath(link.token))).status).toBe(404);
    expect(JSON.parse(await readFile(storePath, "utf8"))).toEqual([]);
  });

  it("clamps TTL to 60 seconds through 24 hours and limits active links globally", async () => {
    const short = await create("short", 1);
    expect(short.expiresAt).toBe(START + 60_000);
    expect((await create("long", DAY_SECS * 2)).expiresAt).toBe(START + DAY_MS);
    now += 60_000;
    expect((await call("GET", threadPath(short.token))).status).toBe(410);
    await Promise.all(Array.from({ length: 99 }, (_, index) => manager.createLink({ threadId: `room-${index}` })));
    expect(await manager.listLinks()).toHaveLength(100);
    expect((await call("POST", LINKS, OWNER, { threadId: "over-capacity" })).status).toBe(400);
    const replacement = await create("long");
    expect(await manager.listLinks()).toHaveLength(100);
    expect((await call("DELETE", `${LINKS}/${replacement.id}`, OWNER)).status).toBe(204);
    await create("now-fits");
  });

  it("reloads active links, pending messages, and approved status without persisting viewer leases", async () => {
    const link = await create();
    const first = await submit(link.token);
    const second = await submit(link.token, { text: "Still waiting" });
    await manager.approveMessage(first.id);
    await manager.getGuestThread(link.token);
    expect((await list())[0].viewerConnected).toBe(true);
    manager = new MobileGuestLinksManager(options);
    expect((await list())[0]).toMatchObject({ id: link.id, viewerConnected: false, pendingMessages: [second] });
    expect((await call("POST", reviewPath(first.id, "approve"), OWNER)).status).toBe(409);
    expect((await call("GET", threadPath(link.token))).status).toBe(200);
  });

  it("leaves a review pending and removes the temporary file when the atomic write fails", async () => {
    const link = await create();
    const message = await submit(link.token);
    const saved = join(directory, "saved.json");
    await rename(storePath, saved);
    await mkdir(storePath);
    const approve = () => call("POST", reviewPath(message.id, "approve"), OWNER);
    expect((await approve()).status).toBe(503);
    expect((await list())[0].pendingMessages).toEqual([message]);
    expect((await readdir(directory)).sort()).toEqual(["guest-links.json", "saved.json"]);
    await rmdir(storePath);
    await rename(saved, storePath);
    expect((await approve()).status).toBe(200);
  });

  it("serves a token-protected same-origin page with restrictive response headers", async () => {
    const link = await create();
    const page = await call("GET", link.sharePath);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
    expect(await page.text()).toContain("transcript.replaceChildren");
    await manager.revokeLink(link.id);
    expect((await call("GET", link.sharePath)).status).toBe(404);
  });

  it("bounds text-only submissions and frees a pending slot after review", async () => {
    const link = await create();
    const first = await submit(link.token);
    for (let index = 0; index < 31; index++) await manager.submitGuestMessage(link.token, { text: "feedback" });
    expect((await call("POST", messagePath(link.token), undefined, { text: "queue full" })).status).toBe(429);
    await manager.dismissMessage(first.id);
    expect((await call("POST", messagePath(link.token), undefined, { text: "space available" })).status).toBe(202);
  });

  it("rechecks the token after a thread read races with revocation", async () => {
    const link = await create();
    let completeRead!: (thread: { identity: string; title: string }) => void;
    const reading = new Promise<{ identity: string; title: string }>((resolve) => { completeRead = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    manager = new MobileGuestLinksManager({
      ...options,
      readThread: () => { markStarted(); return reading; },
    });
    const view = call("GET", threadPath(link.token));
    await started;
    expect((await call("DELETE", `${LINKS}/${link.id}`, OWNER)).status).toBe(204);
    completeRead({ identity: "one", title: "Private after revocation" });
    expect((await view).status).toBe(404);
  });

  it("bounds JSON request bodies and leaves unrelated routes to the caller", async () => {
    const link = await create();
    const send = (body: string, contentType: string) => fetch(origin + messagePath(link.token), {
      method: "POST", body, headers: { "content-type": contentType },
    });
    expect((await send("{", "application/json")).status).toBe(400);
    expect((await send("{}", "text/plain")).status).toBe(415);
    expect((await send(JSON.stringify({ text: "a".repeat(1_000_000) }), "application/json")).status).toBe(413);
    const wrongMethod = await call("PUT", threadPath(link.token));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET, HEAD");
    expect(await (await call("GET", "/v1/snapshot", OWNER)).text()).toBe("fallback");
    expect((await list())[0].pendingMessages).toEqual([]);
  });
});
