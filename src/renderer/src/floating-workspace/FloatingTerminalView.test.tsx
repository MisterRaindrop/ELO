// @vitest-environment jsdom
import { useEffect } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { defaultDisplaySettings } from "../display-settings";
import { FloatingTerminalView } from "./FloatingTerminalView";

const state = vi.hoisted(() => ({ renderedConnection: null as string | null, preferences: undefined as unknown, props: {} as Record<string, unknown> }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: (props: { connectionId: string | null; onReady(): void; terminalSettings?: unknown }) => { state.props = props; const { connectionId, onReady, terminalSettings } = props; state.renderedConnection = connectionId; state.preferences = terminalSettings; useEffect(() => { onReady(); }, [onReady]); return <div />; } }));
afterEach(cleanup);
it("makes the connection visible to TerminalView before releasing its daemon snapshot", async () => {
  state.renderedConnection = null; let renderedWhenReady: string | null = null;
  const invoke = vi.fn(async (channel: string) => { if (channel === ch.terminalOpen) return { connectionId: "local-connection" }; if (channel === ch.terminalReady) renderedWhenReady = state.renderedConnection; return undefined; });
  window.moshi = { invoke, onFloatingWorkspace: () => () => undefined } as unknown as Window["moshi"];
  render(<FloatingTerminalView id="one" active focused language="en" />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith(ch.terminalReady, expect.anything()));
  expect(renderedWhenReady).toBe("local-connection");
});

it("passes the shared terminal appearance and interaction preferences to scratch terminals", () => {
  const settings = { ...defaultDisplaySettings, terminalCursorStyle: "bar" as const, terminalScrollback: 25000, terminalCopyOnSelect: true };
  window.moshi = { invoke: vi.fn(async () => ({})) } as unknown as Window["moshi"];
  render(<FloatingTerminalView id="prefs" active focused language="en" settings={settings} />);
  expect(state.preferences).toEqual(settings);
});

it("wires scratch terminal host, cwd, session and link callbacks", async () => {
  const onOpenFile = vi.fn(); const onOpenWebLink = vi.fn();
  window.moshi = { invoke: vi.fn(async (channel) => channel === ch.terminalOpen ? { connectionId: "c", cwd: "/scratch" } : undefined) } as unknown as Window["moshi"];
  render(<FloatingTerminalView id="links" active focused language="en" onOpenFile={onOpenFile} onOpenWebLink={onOpenWebLink} />);
  await waitFor(() => expect(state.props).toMatchObject({ fileLinkHostId: "moshi-floating-local", fileLinkCwd: "/scratch", fileLinkSessionId: "links", onOpenFile, onOpenWebLink }));
});
