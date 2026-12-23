import type { ChatImage } from "./chat-feed";

export interface FailedDelivery { text: string; images: (ChatImage | File)[]; error: string }

// Text-only failures fit beside the draft. IndexedDB keeps failed image payloads out of localStorage.
const textKey = (id: string) => "moshi.chat.failed.v1:" + id;
let database: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open("moshi-chat-deliveries", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("failed"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => { database = undefined; throw error; });
}

export function failedTextDelivery(id: string): FailedDelivery | undefined {
  try {
    const record = JSON.parse(window.localStorage.getItem(textKey(id)) ?? "null");
    if (record && typeof record.text === "string" && typeof record.error === "string") return { text: record.text, images: [], error: record.error };
  } catch { /* Storage may be unavailable. */ }
}

export function hasFailedImageDelivery(id: string): boolean {
  try { return window.localStorage.getItem(textKey(id)) === "images"; } catch { return true; }
}

export async function failedImageDelivery(id: string): Promise<FailedDelivery | undefined> {
  if (!window.indexedDB) return;
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction("failed").objectStore("failed").get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveFailedDelivery(id: string, message?: FailedDelivery): Promise<void> {
  try {
    if (message?.images.length) window.localStorage.setItem(textKey(id), "images");
    else if (message) window.localStorage.setItem(textKey(id), JSON.stringify({ text: message.text, error: message.error }));
    else window.localStorage.removeItem(textKey(id));
  } catch { /* The open composer still owns this failure. */ }
  if (!window.indexedDB) return;
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("failed", "readwrite");
      const store = tx.objectStore("failed");
      if (message?.images.length) store.put(message, id);
      else store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch { /* Keep the failure available in the renderer if persistence is unavailable. */ }
}
