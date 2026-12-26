// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { activityChannels, type SessionTitlesSnapshot } from "../../../shared/activity";
import { resetSessionTitlesForTests, useSessionTitles } from "./use-session-titles";

afterEach(() => {
  cleanup();
  resetSessionTitlesForTests();
  vi.unstubAllGlobals();
});

function fixture() {
  let resolve!: (value: SessionTitlesSnapshot) => void;
  const pending = new Promise<SessionTitlesSnapshot>((done) => { resolve = done; });
  const invoke = vi.fn(() => pending);
  const subscribers = new Set<(value: SessionTitlesSnapshot) => void>();
  vi.stubGlobal("moshi", {
    invoke,
    onSessionTitlesChanged(listener: (value: SessionTitlesSnapshot) => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  });
  return {
    invoke, subscribers,
    async initial() {
      resolve({ a: { title: "Initial", source: "native", updatedAt: 1 } });
      await pending;
    },
    push() {
      for (const listener of subscribers) listener({ a: { title: "Edited", source: "custom", updatedAt: 2 } });
    },
  };
}

it("keeps the first title request across StrictMode remounts and shares its index only with an open palette", async () => {
  const bridge = fixture();
  const sidebar = renderHook(() => useSessionTitles(), { wrapper: StrictMode });
  const renderPalette = vi.fn((open: boolean) => useSessionTitles(open));
  const palette = renderHook(renderPalette, { initialProps: false });
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(activityChannels.sessionTitlesGet);
  expect(bridge.subscribers.size).toBe(1);
  await act(bridge.initial);
  expect(sidebar.result.current.titlesById.get("a")).toBe("Initial");
  expect(renderPalette).toHaveBeenCalledOnce();
  palette.rerender(true);
  expect(palette.result.current.titlesById).toBe(sidebar.result.current.titlesById);
  expect(bridge.subscribers.size).toBe(1);
  act(bridge.push);
  expect(palette.result.current.titlesById.get("a")).toBe("Edited");
  expect(palette.result.current.titlesById).toBe(sidebar.result.current.titlesById);
  palette.rerender(false);
  sidebar.unmount();
  expect(bridge.subscribers.size).toBe(0);
});

it("does not overwrite a newer title event when the initial snapshot is delayed", async () => {
  const bridge = fixture();
  const view = renderHook(() => useSessionTitles());
  act(bridge.push);
  await act(bridge.initial);
  expect(view.result.current.titlesById.get("a")).toBe("Edited");
});
