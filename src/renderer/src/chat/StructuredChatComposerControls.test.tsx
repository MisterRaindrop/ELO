// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetection } from "../../../shared/agent-launch-defaults";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import type { ChatFeed, ChatSnapshot } from "./chat-feed";
import { ChatView } from "./ChatView";
import { StructuredChatComposerControls, TerminalChatComposerControls, effortsForAgent } from "./StructuredChatComposerControls";

afterEach(cleanup);

function makeFeed(initial: ChatSnapshot) {
  let snapshot = initial;
  const listeners = new Set<(snap: ChatSnapshot) => void>();
  const send = vi.fn().mockResolvedValue(undefined);
  const setOptions = vi.fn().mockImplementation(async (opts: { model?: string; effort?: ChatSnapshot["effort"] }) => {
    snapshot = {
      ...snapshot,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
    };
    for (const listener of listeners) listener(snapshot);
    return { model: snapshot.model, effort: snapshot.effort };
  });
  const reconnect = vi.fn().mockResolvedValue(undefined);
  const feed: ChatFeed = {
    draftKey: `structured:test-${Math.random().toString(36).slice(2)}`,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot);
      return () => { listeners.delete(listener); };
    },
    loadEarlier: async () => undefined,
    send,
    answer: async () => undefined,
    stop: async () => undefined,
    setOptions,
    reconnect,
    dispose: () => undefined,
  };
  return { feed, send, setOptions, reconnect };
}

const DISCOVERED_MODELS: BrainModelOption[] = [
  { provider: "codex", id: "gpt-5.4", label: "GPT-5.4", isDefault: true, supportedEfforts: ["low", "medium", "high", "xhigh"] },
  { provider: "codex", id: "gpt-5.4-mini", label: "GPT-5.4 Mini", supportedEfforts: ["low", "medium", "high"] },
];

describe("StructuredChatComposerControls & P1-5 ChatView interactions", () => {
  it("deduplicates live ACP families and hides empty catalog efforts", () => {
    const family: BrainModelOption = { provider: "antigravity", id: "neon", label: "Neon", supportedEfforts: ["high", "xhigh"], variants: { high: "neon-high", xhigh: "neon-xhigh" } };
    const catalog: BrainModelOption[] = [
      family,
      { provider: "antigravity", id: "neon-high", label: "Neon (High)", supportedEfforts: [] },
      { provider: "antigravity", id: "orchestrator", label: "Orchestrator", supportedEfforts: [] },
    ];
    const { feed } = makeFeed({
      agent: "antigravity", model: "orchestrator", status: "idle", events: [], hasEarlier: false,
      liveOptions: { models: [{ id: "neon", label: "Neon" }, { id: "orchestrator", label: "Orchestrator" }], efforts: ["high"] },
    });
    render(<TerminalChatComposerControls feed={feed} language="zh-CN" onOpenTerminal={vi.fn()}
      onSwitchOptions={vi.fn()} discoveredModels={catalog} />);
    expect(screen.queryByRole("button", { name: "选择思考深度" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    expect(screen.getAllByRole("menuitemradio", { name: /Neon/ })).toHaveLength(1);
    expect(effortsForAgent("antigravity", undefined, catalog, "neon-xhigh")).toEqual(["auto", "high", "xhigh"]);
  });

  it("replaces a saved variant with the canonical family when editing effort", async () => {
    const { feed, setOptions } = makeFeed({
      agent: "antigravity", model: "neon-xhigh", status: "idle", events: [], hasEarlier: false,
    });
    render(<StructuredChatComposerControls
      chat={{ id: "legacy", hostId: "local", cwd: "/repo", agent: "antigravity", model: "neon-xhigh" }}
      feed={feed} language="zh-CN" discoveredModels={[{
        provider: "antigravity", id: "neon", label: "Neon", supportedEfforts: ["high", "xhigh"],
        variants: { high: "neon-high", xhigh: "neon-xhigh" },
      }]} />);
    fireEvent.click(screen.getByRole("button", { name: "选择思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    await waitFor(() => expect(setOptions).toHaveBeenCalledWith({ model: "neon", effort: "high" }));
  });

  it("keeps the live model name in the button and puts the pending notice in the tooltip", () => {
    const label = "Orchestrator (Claude Sonnet 4.6)";
    const { feed } = makeFeed({
      agent: "antigravity", model: "orchestrator", effort: "high", status: "idle", events: [], hasEarlier: false,
      liveOptions: { models: [{ id: "orchestrator", label }] },
      optionState: { model: "next_turn" },
    });
    render(
      <StructuredChatComposerControls
        chat={{ id: "chat-2", hostId: "local", cwd: "/repo", agent: "antigravity" }}
        feed={feed}
        language="zh-CN"
      />,
    );
    const model = screen.getByRole("button", { name: "选择模型或切换 Agent" });
    expect(model.textContent).toBe(label);
    expect(model.title).toBe(`${label} · 下轮生效`);
    expect(screen.queryByRole("button", { name: "选择思考深度" })).toBeNull();
  });

  it("keeps terminal model information read-only and gives terminal chat the same attachment menu", () => {
    const { feed } = makeFeed({ agent: "codex", model: "gpt-5.4", status: "idle", events: [], hasEarlier: false });
    const onOpenTerminal = vi.fn();
    render(
      <ChatView feed={feed} language="en" composerControls={
        <TerminalChatComposerControls feed={feed} language="en" onOpenTerminal={onOpenTerminal} />
      } />,
    );
    expect(screen.getByText("Codex · gpt-5.4").closest("button")).toBeNull();
    const add = screen.getByRole("button", { name: "Attachments and tools" });
    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: "Files" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Folders" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Capture Frontmost Window|Window screenshot/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Files" }), { key: "Escape" });
    expect(add.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Show terminal" }));
    expect(onOpenTerminal).toHaveBeenCalledOnce();
  });

  it("switches same-agent model & effort live and commits cross-agent switch on send", async () => {
    const { feed, send, setOptions } = makeFeed({
      agent: "codex",
      model: "gpt-5.4",
      effort: "medium",
      permission: "auto",
      status: "idle",
      events: [
        { id: "e1", kind: "user", text: "Hello world" },
        { id: "e2", kind: "assistant", text: "Ready to help with needle-token." },
      ],
      hasEarlier: false,
      plan: [
        { id: "p1", title: "Analyze files", status: "completed" },
        { id: "p2", title: "Run verification", status: "in_progress" },
      ],
      availableCommands: [
        { name: "compact", description: "Compact context" },
      ],
    });

    const onSearchFiles = vi.fn().mockResolvedValue({
      files: [{ path: "/repo/src/index.ts", relativePath: "src/index.ts", name: "index.ts" }],
    });

    render(
      <ChatView
        feed={feed}
        language="zh-CN"
        cwd="/repo"
        onSearchFiles={onSearchFiles}
        composerControls={
          <StructuredChatComposerControls
            chat={{
              id: "chat-1",
              hostId: "local",
              cwd: "/repo",
              agent: "codex",
              model: "gpt-5.4",
              effort: "medium",
              permission: "auto",
            }}
            feed={feed}
            language="zh-CN"
            discoveredModels={DISCOVERED_MODELS}
            installedAgents={["codex", "antigravity", "gemini"]}
            gitBranch="feat/terminal-chat"
          />
        }
      />,
    );

    // Inline step plan chip and branch pill are visible.
    expect(screen.getByTestId("inline-step-plan-chip").textContent).toContain("1/2 步");
    expect(screen.getByText("⎇ feat/terminal-chat")).toBeTruthy();

    // Same-agent live model switch calls feed.setOptions.
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /GPT-5\.4 Mini/ }));
    await waitFor(() => expect(setOptions).toHaveBeenCalledWith({ model: "gpt-5.4-mini" }));

    // Same-agent live effort switch calls feed.setOptions.
    fireEvent.click(screen.getByRole("button", { name: "选择思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    await waitFor(() => expect(setOptions).toHaveBeenCalledWith({ effort: "high" }));

    // Cross-agent selection updates the model button & placeholder directly without an extra badge, then commits on send!
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Gemini 3 Pro Preview/ }));
    expect(screen.getByRole("button", { name: "选择模型或切换 Agent" }).textContent).toContain("Gemini 3 Pro Preview");
    expect(screen.getByPlaceholderText("给 Gemini 发消息")).toBeTruthy();

    expect(send).not.toHaveBeenCalled();
    // Slash menu shows dynamic ACP/provider commands.
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "/comp" } });
    expect(screen.getByRole("option", { name: /\/compact/ })).toBeTruthy();

    // Mention menu searches workspace files on @query.
    fireEvent.change(box, { target: { value: "Review @ind" } });
    await waitFor(() => expect(onSearchFiles).toHaveBeenCalledWith("ind"));
    const fileOption = await screen.findByRole("option", { name: /index\.ts/ });
    fireEvent.mouseDown(fileOption);
    expect((box as HTMLTextAreaElement).value).toBe("Review @src/index.ts ");

    // Sending submits with the staged cross-agent target!
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toBe("Review @src/index.ts ");
    expect(send.mock.calls[0]?.[2]).toMatchObject({
      target: { agent: "gemini", model: "gemini-3-pro-preview", effort: "auto" },
    });

    // Cmd+F opens in-chat Find bar and finds matching event.
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    const findInput = screen.getByPlaceholderText("在对话中查找…");
    fireEvent.change(findInput, { target: { value: "needle-token" } });
    expect(screen.getByText("1 / 1")).toBeTruthy();
  });

  it("does not promote a terminal when reselecting its current model or effort", () => {
    const { feed } = makeFeed({ agent: "codex", model: "gpt-5.4", effort: "high", status: "idle", events: [], hasEarlier: false });
    const onSwitchOptions = vi.fn();
    render(
      <TerminalChatComposerControls
        feed={feed}
        language="zh-CN"
        onOpenTerminal={vi.fn()}
        onSwitchOptions={onSwitchOptions}
        discoveredModels={DISCOVERED_MODELS}
        installedAgents={["codex"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "GPT-5.4" }));
    fireEvent.click(screen.getByRole("button", { name: "选择思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    expect(onSwitchOptions).not.toHaveBeenCalled();
  });

  it("renders Bot-aligned interactive model, effort, and permission controls for Terminal-backed Chat", async () => {
    const { feed } = makeFeed({
      agent: "antigravity",
      model: "gemini-4-neon-high",
      status: "idle",
      events: [],
      hasEarlier: false,
    });
    // TerminalChatFeed has no setPermission or setOptions
    const terminalFeed: ChatFeed = {
      draftKey: feed.draftKey,
      getSnapshot: feed.getSnapshot,
      subscribe: feed.subscribe,
      loadEarlier: feed.loadEarlier,
      send: feed.send,
      answer: feed.answer,
      stop: feed.stop,
      dispose: feed.dispose,
    };
    const onSwitchOptions = vi.fn(async () => undefined);
    const onPermissionChange = vi.fn(async () => undefined);

    render(
      <ChatView
        feed={terminalFeed}
        language="zh-CN"
        onPermissionChange={onPermissionChange}
        composerControls={
          <TerminalChatComposerControls
            feed={terminalFeed}
            language="zh-CN"
            onOpenTerminal={vi.fn()}
            onSwitchOptions={onSwitchOptions}
            discoveredModels={[...DISCOVERED_MODELS, {
              provider: "antigravity", id: "gemini-4-neon", label: "Gemini Neon",
              variants: { high: "gemini-4-neon-high" }, supportedEfforts: ["medium", "high"],
            }]}
            installedAgents={["antigravity", "codex"]}
          />
        }
      />,
    );

    // No clunky "切到终端" button in the toolbar; matches Bot layout with permission + model + effort!
    expect(screen.queryByRole("button", { name: "切到终端" })).toBeNull();

    // Selecting permission promotes to Structured Chat with that permission.
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全访问/ }));
    await waitFor(() => expect(onPermissionChange).toHaveBeenCalledWith("full"));

    // Selecting another agent's model promotes to Structured Chat with that agent + model.
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /GPT-5\.4 Mini/ }));
    await waitFor(() => expect(onSwitchOptions).toHaveBeenCalledWith({
      targetAgentType: "codex",
      model: "gpt-5.4-mini", effort: "auto",
    }));

    // Selecting thinking depth promotes with the chosen effort.
    fireEvent.click(screen.getByRole("button", { name: "选择思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "中" }));
    await waitFor(() => expect(onSwitchOptions).toHaveBeenCalledWith({
      targetAgentType: "antigravity",
      model: "gemini-4-neon",
      effort: "medium",
    }));
  });

  it("caches model options, installed agents, and git branch across remounts on the same window bridge", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "bot:model-options") return DISCOVERED_MODELS;
      if (channel === "agent-catalog:detect") return { hostId: "h1", installed: ["codex", "antigravity"] };
      if (channel === "remote:git:inspect") return { branch: "main", repositoryPath: "/repo", changes: [] };
      return undefined;
    });
    const prevMoshi = (window as unknown as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", { configurable: true, value: { invoke } });
    try {
      const chat = { id: "c-cache", hostId: "h1", cwd: "/repo", agent: "codex" as const, model: "gpt-5.4" };
      const { feed } = makeFeed({ agent: "codex", model: "gpt-5.4", status: "idle", events: [], hasEarlier: false });
      const first = render(<StructuredChatComposerControls chat={chat} feed={feed} language="zh-CN" />);
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
      first.unmount();

      // Remounting another composer for the same host/cwd should reuse cached data without re-invoking IPC.
      render(<StructuredChatComposerControls chat={chat} feed={feed} language="zh-CN" />);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(window, "moshi", { configurable: true, value: prevMoshi });
    }
  });

  it.each(["structured", "terminal"])("keeps stale %s choices during a hanging load and receives model and host pushes", async (kind) => {
    const models: BrainModelOption[] = [
      { provider: "codex", id: "local", label: "Cached local", supportedEfforts: ["low"] },
      { provider: "antigravity", id: "carbon", label: "Cached carbon", supportedEfforts: [] },
    ];
    const saved = new Map([
      ["elo.model-catalog-cache.v1", JSON.stringify(models)],
      ["elo.agent-detection-cache.v1", JSON.stringify([{ hostId: "h1", installed: ["antigravity"], checkedAt: "" }])],
    ]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: vi.fn() });
    let update!: (value: BrainModelOption[]) => void;
    let detect!: (value: AgentDetection) => void;
    const invoke = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("moshi", {
      invoke,
      onModelOptionsUpdated: (fn: typeof update) => { update = fn; return vi.fn(); },
      onAgentDetectionUpdated: (fn: typeof detect) => { detect = fn; return vi.fn(); },
    });
    try {
      const chat = { id: "stale", hostId: "h1", cwd: "/repo", agent: "codex" as const, model: "local" };
      const { feed } = makeFeed({ agent: "codex", model: "local", status: "idle", events: [], hasEarlier: false });
      const view = render(kind === "structured"
        ? <StructuredChatComposerControls chat={chat} feed={feed} language="zh-CN" gitBranch="main" />
        : <TerminalChatComposerControls hostId="h1" onOpenTerminal={vi.fn()} onSwitchOptions={vi.fn()} feed={feed} language="zh-CN" />);
      const trigger = screen.getByRole("button", { name: "选择模型或切换 Agent" });
      expect(trigger.textContent).toContain("Cached local");
      fireEvent.click(trigger);
      expect(screen.getByRole("menuitemradio", { name: /Cached carbon/ })).toBeTruthy();
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
      act(() => update([{ ...models[0], label: "Pushed local" }, models[1]]));
      expect(trigger.textContent).toContain("Pushed local");
      act(() => detect({ hostId: "other", installed: ["claude"], checkedAt: "" }));
      expect(screen.queryByText("Cached carbon")).toBeTruthy();
      act(() => detect({ hostId: "h1", installed: ["claude"], checkedAt: "" }));
      expect(screen.queryByText("Cached carbon")).toBeNull();
      view.unmount();
    } finally { vi.unstubAllGlobals(); }
  });

  it("never fabricates xhigh/max efforts beyond what the live agent or selected model supports", async () => {
    // 1. Live ACP configOptions (e.g. Gemini Neon: low/medium/high/xhigh, no max) must not union agent-catalog's max.
    expect(effortsForAgent("antigravity", {
      agent: "antigravity",
      model: "gemini-neon",
      status: "idle",
      events: [],
      hasEarlier: false,
      liveOptions: {
        models: [
          { id: "gemini-neon", label: "Gemini Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
          { id: "orchestrator-neon", label: "Orchestrator (Neon)", supportedEfforts: [] },
        ],
        efforts: ["low", "medium", "high", "xhigh"],
      },
    }, DISCOVERED_MODELS, "gemini-neon")).toEqual(["auto", "low", "medium", "high", "xhigh"]);

    // 2. Explicit empty live efforts (e.g. Orchestrator or non-thinking model) yields only ["auto"].
    expect(effortsForAgent("antigravity", {
      agent: "antigravity",
      model: "orchestrator-neon",
      status: "idle",
      events: [],
      hasEarlier: false,
      liveOptions: {
        models: [{ id: "orchestrator-neon", label: "Orchestrator (Neon)", supportedEfforts: [] }],
        efforts: [],
      },
    }, DISCOVERED_MODELS, "orchestrator-neon")).toEqual(["auto"]);

    // 3. Discovered catalog exact activeModel beats earlier isDefault model (gpt-5.4-mini must NOT inherit gpt-5.4's xhigh or catalog's max).
    expect(effortsForAgent("codex", undefined, DISCOVERED_MODELS, "gpt-5.4-mini")).toEqual(["auto", "low", "medium", "high"]);

    // 4. Switching from xhigh-capable model to a model without xhigh resets effort to auto automatically.
    const { feed, setOptions } = makeFeed({
      agent: "codex",
      model: "gpt-5.4",
      effort: "xhigh",
      status: "idle",
      events: [],
      hasEarlier: false,
    });
    render(
      <StructuredChatComposerControls
        chat={{ id: "c-effort", hostId: "local", cwd: "/repo", agent: "codex", model: "gpt-5.4", effort: "xhigh" }}
        feed={feed}
        language="zh-CN"
        discoveredModels={DISCOVERED_MODELS}
        installedAgents={["codex", "gemini"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "选择思考深度" }));
    expect(screen.getAllByRole("menuitemradio").map((el) => el.textContent?.replace("✓", "").trim())).toEqual(["Auto", "低", "中", "高", "超高"]);
    expect(screen.queryByRole("menuitemradio", { name: "最大" })).toBeNull();

    // Switch same-agent to gpt-5.4-mini (only supports low/medium/high) -> resets effort to auto.
    fireEvent.click(screen.getByRole("button", { name: "选择模型或切换 Agent" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /GPT-5\.4 Mini/ }));
    await waitFor(() => expect(setOptions).toHaveBeenCalledWith({ model: "gpt-5.4-mini", effort: "auto" }));
  });

  it("hides the effort picker in TerminalChatComposerControls when the agent/model has no effort options", () => {
    const { feed } = makeFeed({ agent: "gemini", model: "gemini-2.5-pro", status: "idle", events: [], hasEarlier: false });
    render(
      <TerminalChatComposerControls
        feed={feed}
        language="zh-CN"
        onOpenTerminal={vi.fn()}
        onSwitchOptions={vi.fn(async () => undefined)}
        discoveredModels={[{ provider: "gemini", id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", supportedEfforts: [] }]}
        installedAgents={["gemini"]}
      />,
    );
    expect(screen.queryByRole("button", { name: "选择思考深度" })).toBeNull();
  });

  it("manages menu focus with Escape return, flips menus below when space above is tight, and renders SVG checkmarks", () => {
    const { feed } = makeFeed({
      agent: "codex",
      model: "gpt-5.4",
      effort: "medium",
      status: "idle",
      events: [],
      hasEarlier: false,
    });
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    try {
      render(
        <StructuredChatComposerControls
          chat={{ id: "c-menu", hostId: "local", cwd: "/repo", agent: "codex", model: "gpt-5.4", effort: "medium" }}
          feed={feed}
          language="en"
          discoveredModels={DISCOVERED_MODELS}
          installedAgents={["codex"]}
        />,
      );
      const trigger = screen.getByRole("button", { name: "Choose model or switch Agent" });
      trigger.getBoundingClientRect = () => new DOMRect(40, 24, 160, 34);
      const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(220);
      try {
        fireEvent.click(trigger);
        const menu = screen.getByRole("menu", { name: "Choose model or switch Agent" });
        expect(menu.dataset.placement).toBe("below");
        expect(menu.className).toContain("chat-control-menu--below");
        const activeOption = screen.getByRole("menuitemradio", { name: "GPT-5.4" });
        expect(activeOption.querySelector("svg")).toBeTruthy();
        expect(activeOption.textContent).not.toContain("✓");

        // Escape closes the menu via useFocusScope and returns focus to trigger.
        fireEvent.keyDown(activeOption, { key: "Escape" });
        expect(screen.queryByRole("menu", { name: "Choose model or switch Agent" })).toBeNull();
        expect(document.activeElement).toBe(trigger);
      } finally {
        scrollHeightSpy.mockRestore();
      }
    } finally {
      Object.defineProperty(window, "innerHeight", { value: prevInnerHeight, configurable: true });
    }
  });
});
