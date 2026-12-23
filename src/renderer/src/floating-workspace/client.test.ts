// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { flushFloatingNotes, writeFloatingNote } from "./client";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";

it("dispatches every edit to main immediately so reload cannot strand the latest text in renderer promises", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const invoke = vi.fn(() => pending); window.moshi = { invoke } as unknown as Window["moshi"];
  const first = writeFloatingNote("note", "first"); const last = writeFloatingNote("note", "last");
  try { expect(invoke).toHaveBeenNthCalledWith(2, ch.writeNote, { id: "note", text: "last" }); }
  finally { finish(); await first; await last; await flushFloatingNotes(); }
});
