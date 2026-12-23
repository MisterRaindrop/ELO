// Which terminal sessions show as chat, remembered per session in this window's storage like the
// sidebar's other per-session state. A session not listed shows its terminal.

export const CHAT_SURFACES_STORAGE_KEY = "moshi-hub.chat-surfaces";
/** Sessions remembered at most; the ones switched longest ago go first. */
const MAX_REMEMBERED = 500;

type SurfacesStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): SurfacesStorage | undefined {
  try {
    return globalThis.window?.localStorage;
  } catch {
    return undefined;
  }
}

/** Session ids shown as chat, the one switched most recently last. */
export function loadChatSessions(storage: SurfacesStorage | undefined = browserStorage()): string[] {
  try {
    const parsed = JSON.parse(storage?.getItem(CHAT_SURFACES_STORAGE_KEY) ?? "null") as unknown;
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 512))] : [];
  } catch {
    return [];
  }
}

/** The list with `sessionId` shown as chat (`chat` true) or as its terminal, and saved. */
export function rememberChatSession(
  sessions: readonly string[],
  sessionId: string,
  chat: boolean,
  storage: SurfacesStorage | undefined = browserStorage(),
): string[] {
  const next = [...sessions.filter((id) => id !== sessionId), ...(chat ? [sessionId] : [])].slice(-MAX_REMEMBERED);
  try {
    storage?.setItem(CHAT_SURFACES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Switching still works for this run when storage is unavailable.
  }
  return next;
}
