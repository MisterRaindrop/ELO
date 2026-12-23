import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatCitation } from "./message-citation";
import {
  isAttachmentExpired,
  partitionStashAttachments,
  PROMPT_STASH_ATTACHMENT_TTL_MS,
  PROMPT_STASH_MAX_ITEMS,
  PromptStashStore,
  type StashedAttachmentMeta,
  type StorageLike,
} from "./prompt-stash";

const attachment: StashedAttachmentMeta = {
  id: "upload-1", name: "Screenshot.png", mimeType: "image/png", sizeBytes: 1024, uploadedAt: 100, hostId: "host-a",
};
const citation: ChatCitation = {
  id: "citation-1", messageId: "message-1", role: "assistant", quotedText: "Quoted answer.",
  comment: "Please verify.", sourceLabel: "Assistant", createdAt: 100,
};

function memoryStorage(initial: string | null = null) {
  let saved = initial;
  return {
    getItem: vi.fn(() => saved),
    setItem: vi.fn((_key: string, value: string) => { saved = value; }),
  } satisfies StorageLike;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PromptStashStore", () => {
  it("stashes text, citations and attachment metadata and skips empty drafts", () => {
    const storage = memoryStorage();
    const store = new PromptStashStore(storage);
    vi.spyOn(Date, "now").mockReturnValue(42);
    expect(store.stash({ text: " \n\t", citations: [], attachments: [] })).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();

    const input = {
      text: "  A draft\nwith\tspacing.  ",
      citations: [citation],
      attachments: [{ ...attachment, data: "image content" }],
      hostId: "host-a",
      scopeKey: "session-a",
    };
    const entry = store.stash(input);
    expect(entry).toStrictEqual({
      ...input, id: expect.any(String), attachments: [attachment], createdAt: 42, updatedAt: 42, preview: "A draft with spacing.",
    });
    expect(storage.getItem()).not.toContain("image content");
    expect(new PromptStashStore({ ...storage }).list()).toStrictEqual([entry]);
    expect(store.stash({ text: "", citations: [citation] })?.preview).toBe(citation.quotedText);
    expect(store.stash({ text: "", attachments: [attachment] })?.preview).toBe(attachment.name);
    expect(store.stash({ text: "a".repeat(121) })?.preview).toBe(`${"a".repeat(119)}…`);
  });

  it("defaults to localStorage and recovers when access to localStorage throws", () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    const entry = new PromptStashStore().stash({ text: "Persist this" });
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(new PromptStashStore().list()).toEqual([entry]);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("Storage access denied"); },
    });
    const inMemory = new PromptStashStore();
    expect(inMemory.stash({ text: "Keep in memory" })).toEqual(inMemory.peekLatest());
  });

  it("orders newest first, including drafts created at the same timestamp, and caps the stash", () => {
    const storage = memoryStorage();
    const store = new PromptStashStore(storage);
    vi.spyOn(Date, "now").mockReturnValue(42);
    for (let index = 0; index <= PROMPT_STASH_MAX_ITEMS; index += 1) store.stash({ text: `Draft ${index}` });
    const entries = store.list();
    expect(entries).toHaveLength(PROMPT_STASH_MAX_ITEMS);
    expect(entries[0].text).toBe(`Draft ${PROMPT_STASH_MAX_ITEMS}`);
    expect(entries.at(-1)?.text).toBe("Draft 1");
    expect(new PromptStashStore({ ...storage }).list()).toEqual(entries);
  });

  it("combines exact scope filtering with case-insensitive search across draft content", () => {
    const store = new PromptStashStore(memoryStorage());
    const first = store.stash({ text: "A deployment draft", scopeKey: "one" });
    const second = store.stash({ text: "Another draft", scopeKey: "two", citations: [citation], attachments: [attachment] });
    const third = store.stash({ text: "An unscoped deployment draft" });
    expect(store.list({ query: "  DEPLOYMENT " })).toEqual([third, first]);
    expect(store.list({ scopeKey: "one", query: "deployment" })).toEqual([first]);
    expect(store.list({ scopeKey: "one", query: "another" })).toEqual([]);
    for (const query of ["quoted", "verify", "assistant", "screenshot"]) {
      expect(store.list({ scopeKey: "two", query })).toEqual([second]);
    }
    expect(store.list({ scopeKey: "" })).toEqual([]);
  });

  it("peeks, pops, restores, removes and clears within the requested scope", () => {
    const store = new PromptStashStore(memoryStorage());
    const first = store.stash({ text: "First", scopeKey: "one" })!;
    const second = store.stash({ text: "Second", scopeKey: "one" })!;
    const third = store.stash({ text: "Third", scopeKey: "two" })!;
    expect(store.peekLatest()).toEqual(third);
    expect(store.peekLatest("one")).toEqual(second);
    expect(store.popLatest("missing")).toBeUndefined();
    expect(store.popLatest("one")).toEqual(second);
    expect(store.restore(second.id)).toBeUndefined();
    expect(store.restore(first.id)).toEqual(first);
    expect(store.peekLatest("one")).toEqual(first);
    expect(store.restore(first.id, { remove: true })).toEqual(first);
    expect(store.remove(first.id)).toBe(false);
    expect(store.remove(third.id)).toBe(true);

    store.stash({ text: "Clear this", scopeKey: "one" });
    store.stash({ text: "Clear this too", scopeKey: "one" });
    store.stash({ text: "Keep this", scopeKey: "two" });
    store.stash({ text: "Keep this too" });
    expect(store.clear("missing")).toBe(0);
    expect(store.clear("one")).toBe(2);
    expect(store.list().map(({ text }) => text)).toEqual(["Keep this too", "Keep this"]);
    expect(store.clear()).toBe(2);
    expect(store.peekLatest()).toBeUndefined();
    expect(store.clear()).toBe(0);
  });

  it("keeps snapshots independent and shares updates between stores using the same storage", () => {
    const storage = memoryStorage();
    const store = new PromptStashStore(storage);
    const other = new PromptStashStore(storage);
    const listener = vi.fn();
    const unsubscribe = other.subscribe(listener);
    const citations = [{ ...citation }];
    const attachments = [{ ...attachment }];
    const entry = store.stash({ text: "Original", citations, attachments })!;
    expect(listener).toHaveBeenCalledTimes(1);

    citations[0].quotedText = "Changed input";
    attachments[0].name = "Changed input";
    entry.citations[0].quotedText = "Changed result";
    other.list()[0].attachments[0].name = "Changed result";
    expect(other.peekLatest()).toMatchObject({ citations: [citation], attachments: [attachment] });
    expect(other.restore(entry.id)).toBeDefined();
    expect(other.remove("missing")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(other.remove(entry.id)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.stash({ text: "After unsubscribe" });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps working through storage read and quota failures and persists on the next successful write", () => {
    const storage = memoryStorage();
    storage.getItem.mockImplementationOnce(() => { throw new Error("Storage unavailable"); });
    storage.setItem.mockImplementationOnce(() => { throw new Error("Quota exceeded"); });
    const store = new PromptStashStore(storage);
    const first = store.stash({ text: "Quota failure" });
    expect(store.peekLatest()).toEqual(first);
    expect(storage.getItem()).toBeNull();
    const second = store.stash({ text: "Recovered" });
    expect(new PromptStashStore({ ...storage }).list()).toEqual([second, first]);
  });

  it("recovers from corrupt JSON and skips malformed records in otherwise valid JSON", () => {
    for (const raw of ["{", "null", "{}", "false"]) {
      const store = new PromptStashStore(memoryStorage(raw));
      expect(store.list()).toEqual([]);
      expect(store.stash({ text: "Recovered" })).toEqual(store.peekLatest());
    }
    const valid = { id: "saved", text: "Saved draft", createdAt: 42, updatedAt: 42 };
    const storage = memoryStorage(JSON.stringify([
      null, { ...valid, id: 42 }, { ...valid, updatedAt: null },
      { ...valid, citations: [null, citation], attachments: [{ ...attachment, uploadedAt: "bad" }, attachment] },
    ]));
    expect(new PromptStashStore(storage).list()).toEqual([
      { ...valid, citations: [citation], attachments: [attachment], preview: "Saved draft" },
    ]);
  });
});

describe("stash attachment validation", () => {
  it("expires attachments at exactly 24 hours from upload", () => {
    const cutoff = attachment.uploadedAt + PROMPT_STASH_ATTACHMENT_TTL_MS;
    expect(isAttachmentExpired(attachment, cutoff - 1)).toBe(false);
    expect(isAttachmentExpired(attachment, cutoff)).toBe(true);
    expect(isAttachmentExpired(attachment, cutoff + 1)).toBe(true);
  });

  it("partitions by age and host, using the entry host when an upload has no host", () => {
    const now = attachment.uploadedAt + PROMPT_STASH_ATTACHMENT_TTL_MS;
    const current = { ...attachment, uploadedAt: now };
    const inherited = { ...current, id: "inherited-host", hostId: undefined };
    const wrongHost = { ...current, id: "elsewhere", hostId: "host-b" };
    const expired = { ...attachment, id: "expired", hostId: "host-b" };
    const store = new PromptStashStore(memoryStorage());
    const entry = store.stash({ text: "", hostId: "host-a", attachments: [current, inherited, wrongHost, expired] })!;
    expect(partitionStashAttachments(entry, "host-a", now)).toEqual({ valid: [current, inherited], expired: [expired], wrongHost: [wrongHost] });
    expect(partitionStashAttachments(entry, "host-b", now)).toEqual({ valid: [wrongHost], expired: [expired], wrongHost: [current, inherited] });
    expect(partitionStashAttachments(entry, undefined, now)).toEqual({ valid: [current, inherited, wrongHost], expired: [expired], wrongHost: [] });
    expect(partitionStashAttachments({ ...entry, hostId: undefined }, "host-c", now).valid).toEqual([inherited]);
  });
});
