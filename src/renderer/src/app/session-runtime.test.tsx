// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRecord } from "../../../shared/contracts";
import { SessionRuntimeContext, SessionRuntimeStore, useSessionActivity } from "./session-runtime";

afterEach(cleanup);

it("updates one of 1,000 subscribers without committing its parent, siblings or a duplicate state", () => {
  const store = new SessionRuntimeStore();
  const renders = vi.fn();
  function Row({ id }: { id: string }) {
    const activity = useSessionActivity(id);
    renders(id);
    return <span>{activity.state}</span>;
  }
  const parent = vi.fn(() => (
    <SessionRuntimeContext.Provider value={store}>
      {Array.from({ length: 1000 }, (_, i) => <Row key={i} id={String(i)} />)}
    </SessionRuntimeContext.Provider>
  ));
  const Table = parent;
  const view = render(<Table />);
  renders.mockClear();
  act(() => store.setState("799", "working"));
  act(() => store.setState("799", "working"));
  expect(renders.mock.calls).toEqual([["799"]]);
  expect(parent).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).toBe("working");
  view.unmount();
  store.remove("799");
  expect(renders).toHaveBeenCalledTimes(1);
});

it("publishes coherent unread, removal and agent override transitions", () => {
  const store = new SessionRuntimeStore();
  const clear = vi.fn();
  store.setState("a", "completed");
  store.setUnread("a", true);
  const previous = store.getSnapshot();
  expect(previous).toBe(store.getSnapshot());
  store.setState("a", "working");
  expect(previous.unread.has("a")).toBe(true);
  expect(store.get("a")).toEqual({ state: "working", unread: false });
  const session: SessionRecord = {
    id: "a", provider: "tmux", hostId: "mac", remoteSessionId: "s", runtimeState: "waiting",
    hookState: { paneId: "%4", state: "waiting_permission", seq: 3 },
  };
  store.reconcile(new Map([["a", session]]), clear);
  expect(clear).toHaveBeenCalledWith("a");
  expect(store.get("a").state).toBeUndefined();
  store.setState("a", "unknown");
  store.reconcile(new Map([["a", { ...session, hookState: undefined, runtimeState: "ready" }]]), clear);
  expect(store.get("a").state).toBeUndefined();
  store.setState("a", "completed");
  store.setUnread("a", true);
  store.reconcile(new Map(), clear);
  expect(store.getSnapshot().unread.size).toBe(0);
  expect(Object.keys(store.getSnapshot().states)).toEqual([]);
});

it("clears stale unread guesses for unknown agents and only publishes the final host removal snapshot", () => {
  const store = new SessionRuntimeStore();
  store.setState("a", "completed");
  const states = store.getSnapshot().states;
  store.setUnread("a", true);
  expect(store.getSnapshot().states).toBe(states);
  store.reconcile(new Map([["a", {
    id: "a", provider: "tmux", hostId: "mac", remoteSessionId: "s", runtimeState: "ready", agentType: "pi",
  }]]), vi.fn());
  expect(store.get("a").unread).toBe(false);
  for (let i = 0; i < 100; i++) store.setState(String(i), "working");
  const snapshots = new Set();
  store.subscribe(() => snapshots.add(store.getSnapshot()));
  store.reconcile(new Map(), vi.fn());
  expect(snapshots).toEqual(new Set([store.getSnapshot()]));
  expect(Object.keys(store.getSnapshot().states)).toEqual([]);
});
