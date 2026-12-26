// The inbox can queue a deep link before the Bot workspace and its panel have loaded.
import { useSyncExternalStore } from "react";

type ItemRequest = { botId: string; uid: string; conversationId: string; request: number };

let pending: ItemRequest | undefined;
let requests = 0;
const listeners = new Set<() => void>();

/** Opens this item in the items panel once its conversation shows (the bell, notifications). */
export function requestBotItem(input: { botId: string; uid: string; conversationId: string }): void {
  requests += 1;
  pending = { ...input, request: requests };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function consumeBotItem(request: number): void {
  if (pending?.request !== request) return;
  pending = undefined;
  listeners.forEach((listener) => listener());
}

const getPending = () => pending;

export function useBotItemRequest() {
  return useSyncExternalStore(subscribe, getPending, getPending);
}
