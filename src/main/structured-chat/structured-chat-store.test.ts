import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeStructuredChat, StructuredChatStore } from "./structured-chat-store";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function store() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-store-"));
  directories.push(dataDirectory);
  return { dataDirectory, store: new StructuredChatStore({ dataDirectory }) };
}
const chat = { id: "c1", hostId: "h1", cwd: "/srv/app", agent: "claude" as const, title: "Fix", createdAt: "2026-11-20T00:00:00Z" };

describe("the kept structured chats", () => {
  it("keeps, updates and forgets chats in structured-chats.json (0600), across instances", async () => {
    const { dataDirectory, store: first } = await store();
    await first.put(chat);
    await first.update("c1", (record) => ({ ...record, agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", updatedAt: "2026-11-20T01:00:00Z" }));
    const file = join(dataDirectory, "structured-chats.json");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const again = new StructuredChatStore({ dataDirectory });
    expect(await again.get("c1")).toEqual({ ...chat, agentSessionId: "0f0e0d0c-1111-4222-8333-444455556666", updatedAt: "2026-11-20T01:00:00Z" });
    expect(await again.remove("c1")).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, chats: [] });
  });

  it("drops what may not be kept, and sets a damaged file aside", async () => {
    expect(sanitizeStructuredChat({ ...chat, agentSessionId: "../../etc/passwd", model: "x y", effort: "huge", permission: "root", extra: 1 })).toEqual(chat);
    expect(sanitizeStructuredChat({ ...chat, cwd: "relative" })).toBeUndefined();
    expect(sanitizeStructuredChat({ ...chat, agent: "shell" })).toBeUndefined();
    const { dataDirectory, store: damaged } = await store();
    await writeFile(join(dataDirectory, "structured-chats.json"), "{not json");
    expect(await damaged.list()).toEqual([]);
    await expect(stat(join(dataDirectory, "structured-chats.json.damaged"))).resolves.toBeDefined();
  });
});
