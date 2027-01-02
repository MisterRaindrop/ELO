// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalDaemonDiagnostic } from "../../../../shared/settings/terminal-channels";
import { CJK, productText } from "../../testing/product-text";
import {
  analyzeDaemonFallback,
  ENGINE_ROLLOUT_STORAGE_KEY,
  engineRoutingChannels,
  loadEngineRolloutSettings,
  normalizeEngineRolloutSettings,
  type EngineRolloutSettings,
  type EngineRolloutStorage,
} from "./engine-rollout-settings";
import { EngineRolloutSection } from "./EngineRolloutSection";
import { TerminalSettingsContext } from "./TerminalSessionsSection";
import { TerminalPage } from "../TerminalPage";
import { defaultDisplaySettings } from "../../display-settings";

afterEach(cleanup);

function createMemoryStorage(initial?: Record<string, string>): EngineRolloutStorage {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

const rustDaemon: TerminalDaemonDiagnostic = {
  engine: "rust",
  daemonVersion: "0.20.0+rust",
  pid: 4201,
  protocolVersion: 3,
  terminals: 2,
  acceptingTerminals: true,
  isCurrentOwn: true,
  capabilities: [],
};

const nodeDaemon: TerminalDaemonDiagnostic = {
  engine: "node",
  daemonVersion: "0.20.0",
  pid: 4100,
  protocolVersion: 3,
  terminals: 1,
  acceptingTerminals: true,
  isCurrentOwn: true,
  capabilities: [],
};

const ALL_ON_NODE: EngineRolloutSettings = { defaultEngine: "legacy-node", domains: { knowledge: "legacy-node" } };

describe("EngineRolloutSection", () => {
  it("persists default engine and per-domain toggles and rolls back all domains cleanly", () => {
    const storage = createMemoryStorage({ [ENGINE_ROLLOUT_STORAGE_KEY]: JSON.stringify(ALL_ON_NODE) });
    const onSettingsChange = vi.fn();

    const view = render(
      <EngineRolloutSection language="en" storage={storage} onSettingsChange={onSettingsChange} />,
    );

    expect(screen.getByText(/All domains are currently routed to the Legacy Node fallback path\./)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Roll back all to Legacy Node" })).toBeNull();

    // Switch default local engine to Rust.
    const defaultGroup = screen.getByRole("radiogroup", { name: "Preferred local engine" });
    fireEvent.click(within(defaultGroup).getByRole("radio", { name: "Rust (elo-core)" }));

    expect(onSettingsChange).toHaveBeenLastCalledWith({ ...ALL_ON_NODE, defaultEngine: "rust" });
    expect(loadEngineRolloutSettings(storage)).toEqual({ ...ALL_ON_NODE, defaultEngine: "rust" });
    expect(screen.getByRole("button", { name: "Roll back all to Legacy Node" })).toBeVisible();
    expect(screen.getByText(/Rust routing is enabled/)).toBeVisible();

    // Expand per-domain routing and enable two domains on Rust.
    fireEvent.click(screen.getByRole("button", { name: /Per-domain routing \(0\/14 on Rust\)/ }));
    const knowledgeGroup = screen.getByRole("radiogroup", { name: "Knowledge engine target" });
    fireEvent.click(within(knowledgeGroup).getByRole("radio", { name: "Rust (elo-core)" }));
    const worktreesGroup = screen.getByRole("radiogroup", { name: "Worktrees engine target" });
    fireEvent.click(within(worktreesGroup).getByRole("radio", { name: "Rust (elo-core)" }));

    expect(loadEngineRolloutSettings(storage)).toEqual({
      defaultEngine: "rust",
      domains: { knowledge: "rust", worktrees: "rust" },
    });
    expect(screen.getByText("Rust · 2/14 domains")).toBeVisible();

    // Remount confirms persisted settings reload cleanly.
    view.unmount();
    render(<EngineRolloutSection language="en" storage={storage} />);
    expect(screen.getByText("Rust · 2/14 domains")).toBeVisible();

    // Instant safe rollback restores default engine + all domain overrides to Legacy Node.
    fireEvent.click(screen.getByRole("button", { name: "Roll back all to Legacy Node" }));
    expect(loadEngineRolloutSettings(storage)).toEqual(ALL_ON_NODE);
    expect(screen.getByText(/Rolled back all domains to Legacy Node/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Roll back all to Legacy Node" })).toBeNull();
  });

  it("shows Rust vs Legacy Node fallback and routing-block diagnostics", () => {
    const storage = createMemoryStorage({
      [ENGINE_ROLLOUT_STORAGE_KEY]: JSON.stringify({ defaultEngine: "rust", domains: { search: "rust" } }),
    });

    const view = render(
      <EngineRolloutSection language="en" storage={storage} diagnostics={[nodeDaemon]} />,
    );
    expect(screen.getByText("Fallback to Legacy Node")).toBeVisible();
    expect(screen.getByText(/active daemon fell back to Legacy Node \(version 0\.20\.0, active terminals 1\)/)).toBeVisible();

    view.rerender(
      <EngineRolloutSection
        language="en"
        storage={storage}
        diagnostics={[{ ...rustDaemon, routingBlock: "endpoint-unreachable" }]}
      />,
    );
    expect(screen.getByText(/Engine switch blocked: daemon \(Rust 0\.20\.0\+rust\) is unreachable/)).toBeVisible();

    view.rerender(
      <EngineRolloutSection
        language="en"
        storage={storage}
        diagnostics={[rustDaemon, { ...nodeDaemon, isCurrentOwn: false, acceptingTerminals: false }]}
      />,
    );
    expect(screen.getByText(/2 daemon instances are coexisting \(Rust terminals: 2, Legacy Node terminals: 1\)/)).toBeVisible();

    view.rerender(
      <EngineRolloutSection language="en" storage={storage} diagnostics={[rustDaemon]} />,
    );
    expect(screen.getByText(/Rust daemon is active and healthy \(version 0\.20\.0\+rust, active terminals 2\)/)).toBeVisible();
  });

  it("syncs with optional engine-routing IPC and falls back gracefully on IPC failure", async () => {
    const storage = createMemoryStorage();
    let shouldFailSave = false;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === engineRoutingChannels.get) {
        return { defaultEngine: "rust", domains: { knowledge: "legacy-node", "core-db": "rust" } } satisfies EngineRolloutSettings;
      }
      if (channel === engineRoutingChannels.set) {
        if (shouldFailSave) throw new Error("IPC unavailable");
        return payload;
      }
      return undefined;
    });

    render(<EngineRolloutSection language="en" storage={storage} invoke={invoke} />);
    await waitFor(() => expect(screen.getByText("Rust · 1/14 domains")).toBeVisible());
    expect(invoke).toHaveBeenCalledWith(engineRoutingChannels.get);

    shouldFailSave = true;
    fireEvent.click(screen.getByRole("button", { name: "Roll back all to Legacy Node" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/changes were saved locally/i);
    expect(loadEngineRolloutSettings(storage)).toEqual(ALL_ON_NODE);
  });

  it("renders clean English copy with zero CJK characters and localized Chinese copy", () => {
    const storage = createMemoryStorage({
      [ENGINE_ROLLOUT_STORAGE_KEY]: JSON.stringify({ defaultEngine: "rust", domains: { bots: "rust" } }),
    });

    const enView = render(
      <EngineRolloutSection language="en" storage={storage} diagnostics={[nodeDaemon]} />,
    );
    expect(productText(enView.container)).not.toMatch(CJK);
    enView.unmount();

    const zhView = render(
      <EngineRolloutSection language="zh-CN" storage={storage} diagnostics={[nodeDaemon]} />,
    );
    expect(screen.getByText("引擎灰度与回退")).toBeVisible();
    expect(screen.getByRole("button", { name: "全部回退到传统 Node" })).toBeVisible();
    expect(screen.getByText(/当前活跃后台进程已回退到传统 Node/)).toBeVisible();
    zhView.unmount();
  });

  it("normalizes corrupt storage payloads and analyzes daemon fallback states deterministically", () => {
    expect(normalizeEngineRolloutSettings(null)).toEqual({ defaultEngine: "legacy-node", domains: { knowledge: "rust" } });
    expect(normalizeEngineRolloutSettings(ALL_ON_NODE)).toEqual(ALL_ON_NODE);
    expect(normalizeEngineRolloutSettings({
      defaultEngine: "invalid",
      domains: { knowledge: "rust", unknownDomain: "rust", search: "bad" },
    })).toEqual({
      defaultEngine: "legacy-node",
      domains: { knowledge: "rust" },
    });

    expect(analyzeDaemonFallback({ defaultEngine: "legacy-node", domains: {} }, null)).toEqual({ kind: "unavailable" });
    expect(analyzeDaemonFallback({ defaultEngine: "legacy-node", domains: {} }, [])).toEqual({ kind: "idle" });
    expect(analyzeDaemonFallback({ defaultEngine: "legacy-node", domains: {} }, [nodeDaemon])).toEqual({
      kind: "node-active",
      daemonVersion: "0.20.0",
      terminals: 1,
    });
  });

  it("wires TerminalPage EngineRolloutSection to TerminalSettingsContext invoke for backend sync", async () => {
    const memoryStorage = createMemoryStorage();
    vi.spyOn(window, "localStorage", "get").mockReturnValue(memoryStorage as unknown as Storage);
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === engineRoutingChannels.get) {
        return { defaultEngine: "legacy-node", domains: {} };
      }
      if (channel === engineRoutingChannels.set) {
        return payload;
      }
      return [];
    });

    try {
      render(
        <TerminalSettingsContext.Provider
          value={{ hosts: [], invoke, onOpen: vi.fn(), onCloseView: vi.fn() }}
        >
          <TerminalPage
            language="en"
            value={defaultDisplaySettings}
            onChange={vi.fn()}
          />
        </TerminalSettingsContext.Provider>,
      );

      await waitFor(() => expect(invoke).toHaveBeenCalledWith(engineRoutingChannels.get));

      const defaultGroup = screen.getByRole("radiogroup", { name: "Preferred local engine" });
      fireEvent.click(within(defaultGroup).getByRole("radio", { name: "Rust (elo-core)" }));

      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(engineRoutingChannels.set, {
          defaultEngine: "rust",
          domains: { knowledge: "rust" },
        }),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
