import { ipcChannels, type SessionRecord } from "../../../shared/contracts";

// The receipt id travels with the paste request, separately from the user's review text.
const PREFIX = "moshi-hub.review-delivery.";
const CHANGED = "moshi:review-delivery";
const MAX_TRANSCRIPT_TEXT = 24_000; // Normalized user records at this length may have been clipped.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

interface Position { identity: string; offset: number }
interface Receipt {
  id: string; hostId: string; sessionId: string; hash: string; createdAt: number;
  position?: Position; confirmed?: boolean;
}
interface RecordEvent { kind: string; text: string; offset?: number; at?: string }
interface ReadReply { record?: { available: boolean; identity: string; cursor: string; events?: RecordEvent[] } }
type Index = Record<string, string | false>; // false means identical unconfirmed submissions were filled.
const scopeKey = (hostId: string, sessionId: string): string => PREFIX + "pending." + JSON.stringify([hostId, sessionId]);

function read<T>(key: string): T | undefined {
  try {
    const value = window.localStorage.getItem(key);
    return value ? JSON.parse(value) as T : undefined;
  } catch { return undefined; }
}

async function fingerprint(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text.replace(/\r\n/gu, "\n"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Only request the end position. A slow/offline Agent must still accept its normal paste. */
async function positionBeforePaste(hostId: string, sessionId: string): Promise<Position | undefined> {
  let timer: number | undefined;
  try {
    const reply = await Promise.race([
      window.moshi.invoke<ReadReply>(ipcChannels.terminalChatRead, { hostId, sessionId, positionOnly: true }),
      new Promise<undefined>(resolve => { timer = window.setTimeout(resolve, 650); }),
    ]);
    if (!reply?.record?.available || !reply.record.identity) return undefined;
    const cursor: Position = JSON.parse(reply.record.cursor);
    return cursor.identity === reply.record.identity && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 ? cursor : undefined;
  } catch { return undefined; }
  finally { window.clearTimeout(timer); }
}

export async function prepareReviewPaste(id: string, hostId: string, sessionId: string, text: string): Promise<Receipt | undefined> {
  if (!UUID.test(id) || !text.length || text.length >= MAX_TRANSCRIPT_TEXT) return undefined;
  try {
    const [hash, position] = await Promise.all([fingerprint(text), positionBeforePaste(hostId, sessionId)]);
    return { id, hostId, sessionId, hash, position, createdAt: Date.now() };
  } catch { return undefined; }
}

interface Watch { hostId: string; sessionId: string; remaining: number; expires: number; last?: string; busy?: boolean }
const watching = new Map<string, Watch>();
const checkedOnOpen = new Set<string>();

/** Called only after the original paste path acknowledged success. No prompt text is persisted. */
export function recordReviewPaste(receipt: Receipt | undefined): void {
  if (!receipt) return;
  const key = scopeKey(receipt.hostId, receipt.sessionId);
  try {
    const pending = read<Index>(key) ?? {};
    if (pending[receipt.hash] !== undefined) {
      // The terminal may contain either paste. Never use a single matching user row to promote either one.
      pending[receipt.hash] = false;
    } else {
      if (Object.keys(pending).length >= 128) return;
      pending[receipt.hash] = receipt.id;
    }
    window.localStorage.setItem(key, JSON.stringify(pending));
    window.localStorage.setItem(PREFIX + receipt.id, JSON.stringify(receipt));
    watching.set(key, { hostId: receipt.hostId, sessionId: receipt.sessionId, remaining: 4, expires: Date.now() + 15 * 60_000 });
  } catch { /* Storage failure leaves the review filled. */ }
}

export async function observeReviewMessage(hostId: string, sessionId: string, identity: string, event: RecordEvent): Promise<void> {
  if (event.kind !== "user" || !identity || !Number.isSafeInteger(event.offset) || !event.text || event.text.length >= MAX_TRANSCRIPT_TEXT) return;
  const key = scopeKey(hostId, sessionId);
  if (!read<Index>(key)) return;
  try {
    const hash = await fingerprint(event.text);
    // Re-read after hashing; a second identical paste or another observer may have arrived.
    const pending = read<Index>(key);
    const id = pending?.[hash];
    if (!pending || !id) return;
    const receipt = read<Receipt>(PREFIX + id);
    const at = event.at ? Date.parse(event.at) : undefined;
    if (!receipt || receipt.hostId !== hostId || receipt.sessionId !== sessionId || receipt.hash !== hash
      || receipt.position?.identity !== identity || event.offset! < receipt.position.offset
      || (at !== undefined && (!Number.isFinite(at) || at < receipt.createdAt))) return;
    window.localStorage.setItem(PREFIX + id, JSON.stringify({ ...receipt, confirmed: true }));
    delete pending[hash];
    if (Object.keys(pending).length) window.localStorage.setItem(key, JSON.stringify(pending));
    else { window.localStorage.removeItem(key); watching.delete(key); }
    window.dispatchEvent(new Event(CHANGED));
  } catch { /* Without the original record and its cursor the review stays filled. */ }
}

export function reviewWasSubmitted(id: string | undefined): boolean {
  if (!id) return false;
  const receipt = read<Receipt>(PREFIX + id);
  return receipt?.confirmed === true;
}

export function subscribeReviewDelivery(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => { if (event.key?.startsWith(PREFIX)) listener(); };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", onStorage);
  return () => { window.removeEventListener(CHANGED, listener); window.removeEventListener("storage", onStorage); };
}

/** The Chat tab may be closed when Enter is pressed in the terminal. Probe only recent review
 * recipients on a turn boundary. The hook triggers a read; only the transcript can confirm delivery. */
export async function refreshReviewReceipts(sessions: readonly Pick<SessionRecord, "id" | "hostId" | "runtimeState" | "hookState">[]): Promise<void> {
  if (!window.moshi?.invoke) return;
  for (const session of sessions) {
    const key = scopeKey(session.hostId, session.id);
    if (checkedOnOpen.has(key)) continue;
    checkedOnOpen.add(key);
    if (!watching.has(key) && Object.values(read<Index>(key) ?? {}).some(id => typeof id === "string")) {
      watching.set(key, { hostId: session.hostId, sessionId: session.id, remaining: 4, expires: Date.now() + 15 * 60_000 });
    }
  }
  if (!watching.size) return;
  await Promise.all([...watching.entries()].map(async ([key, entry]) => {
    if (entry.expires < Date.now()) { watching.delete(key); return; }
    const session = sessions.find(item => item.hostId === entry.hostId && item.id === entry.sessionId);
    if (!session || entry.busy) return;
    const hook = session.hookState;
    if (entry.last !== undefined && hook?.event && !/^(?:UserPromptSubmit|user_prompt_submit|Stop|stop|TurnComplete)$/u.test(hook.event)) return;
    const signature = hook ? `${hook.seq}-${hook.state}` : session.runtimeState;
    if (entry.last === signature) return;
    entry.last = signature;
    entry.busy = true;
    entry.remaining -= 1;
    try {
      const reply = await window.moshi.invoke<ReadReply>(ipcChannels.terminalChatRead, { hostId: entry.hostId, sessionId: entry.sessionId });
      if (reply?.record?.available) {
        for (const event of reply.record.events ?? []) await observeReviewMessage(entry.hostId, entry.sessionId, reply.record.identity, event);
      }
    } catch { /* Opening the Chat's history can also confirm delivery. */ }
    finally {
      entry.busy = false;
      if (!entry.remaining && watching.get(key) === entry) watching.delete(key);
    }
  }));
}
