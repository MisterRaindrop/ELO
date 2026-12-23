// Which Bots have a computer of their own, for a group room's line and its members dialog. Read from
// Core when a room opens and again whenever a picker changes one.
import { useEffect, useState } from "react";
import { botComputerChannels, type BotComputerPin } from "../../../../shared/bot-package";
import type { BotClient } from "../bot-client";

const listeners = new Set<() => void>();

/** A Bot's computer changed: every open room reads the pins again. */
export function botComputersChanged(): void {
  for (const listener of [...listeners]) listener();
}

/** The pins by Bot id; empty until read, and on a Core without computers. */
export function useBotComputerPins(client: Pick<BotClient, "invoke">, enabled = true): ReadonlyMap<string, BotComputerPin> {
  const [pins, setPins] = useState<ReadonlyMap<string, BotComputerPin>>(new Map());
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const read = (): void => {
      // Through a promise, so a client that can't answer (a window without Core) just shows no pins.
      void Promise.resolve().then(() => client.invoke<BotComputerPin[]>(botComputerChannels.list)).then(
        (list) => { if (live && Array.isArray(list)) setPins(new Map(list.map((pin) => [pin.botId, pin]))); },
        () => undefined,
      );
    };
    read();
    listeners.add(read);
    return () => {
      live = false;
      listeners.delete(read);
    };
  }, [client, enabled]);
  return pins;
}
