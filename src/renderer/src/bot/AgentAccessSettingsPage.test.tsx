// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentAccessChannels as legacyChannels, type McpPublicStatus } from "../../../shared/settings/agent-access-channels";
import { agentHubChannels as hubChannels, type AgentHubActionResult, type AgentHubLocalSnapshot } from "../../../shared/settings/agent-hub-channels";
import type {
  CustomMcpCatalogSnapshot,
  GlobalInstructionsConfig,
  InstructionPreviewResult,
  InstructionSyncState,
  InstructionTargetStatus,
  InstructionsSaveRequest,
  LocalSkillAssetStatus,
  RemoteHostShareStatus,
  RemoteProvisionApplyResult,
  RemoteProvisionPlan,
} from "../../../shared/settings/agent-hub-channels";
import { AgentAccessSettingsPage } from "./AgentAccessSettingsPage";
import type { BotClient } from "./bot-client";

afterEach(cleanup);

const baseHosted: McpPublicStatus = {
  running: true,
  configured: true,
  url: "http://127.0.0.1:45555/mcp",
  scope: "read-only",
  mayWrite: false,
};

function makeSnapshot(overrides: Partial<AgentHubLocalSnapshot> = {}): AgentHubLocalSnapshot {
  return {
    profile: "moshi-hub",
    localSocketReady: true,
    localSocketPath: "/tmp/moshi-d-501/mcp-local.sock",
    shimPath: "/Users/alice/.moshi/bin/moshi-mcp-stdio",
    supported: true,
    hostedMcp: baseHosted,
    mcpTargets: [
      {
        targetId: "claude:default",
        client: "claude",
        isDefaultAccount: true,
        accountLabel: "系统默认",
        configPath: "/Users/alice/.claude.json",
        cliInstalled: true,
        state: "not_installed",
      },
      {
        targetId: "codex:default",
        client: "codex",
        isDefaultAccount: true,
        accountLabel: "系统默认",
        configPath: "/Users/alice/.codex/config.toml",
        cliInstalled: true,
        state: "outdated",
        existingSummary: "HTTP http://127.0.0.1:45555/mcp",
      },
      {
        targetId: "claude:work",
        client: "claude",
        isDefaultAccount: false,
        accountId: "work",
        accountLabel: "Work Claude",
        configPath: "/Users/alice/Library/Application Support/moshi-hub/provider-accounts/claude/work/.claude.json",
        cliInstalled: true,
        state: "conflict",
        existingSummary: "stdio custom-mcp",
      },
      {
        targetId: "codex:other",
        client: "codex",
        isDefaultAccount: false,
        accountId: "other",
        accountLabel: "Dev Codex",
        configPath: "/Users/alice/Library/Application Support/moshi-hub/provider-accounts/codex/other/config.toml",
        cliInstalled: true,
        state: "other_profile",
        detectedProfile: "moshi-hub-dev",
        existingSummary: "stdio moshi-mcp-stdio --profile moshi-hub-dev",
      },
    ],
    skills: [
      {
        slug: "kb-lookup",
        name: "查经验",
        nameEn: "Knowledge lookup",
        description: "遇到问题先查知识库里的历史经验。",
        descriptionEn: "Search the Moshi knowledge base for prior experience.",
        source: { kind: "builtin", pluginKey: "moshi.knowledge" },
        requiresTools: ["kb_index", "kb_search_knowledge"],
        remoteSupported: true,
        state: "not_installed",
        needsWritePermission: false,
        placements: [],
      },
      {
        slug: "kb-distill",
        name: "提炼经验",
        nameEn: "Distill experience",
        description: "把排错过程整理成经验草稿。",
        descriptionEn: "Turn troubleshooting into an experience draft.",
        source: { kind: "builtin", pluginKey: "moshi.knowledge" },
        requiresTools: ["kb_propose_entry"],
        remoteSupported: true,
        state: "modified",
        needsWritePermission: true,
        placements: [
          { agent: "canonical", path: "/Users/alice/.agents/skills/kb-distill", mode: "canonical", ok: true },
          { agent: "claude", path: "/Users/alice/.claude/skills/kb-distill", mode: "symlink", ok: true },
        ],
      },
      {
        slug: "custom-deploy",
        name: "发版流程",
        nameEn: "Release workflow",
        description: "团队自定义发版检查清单。",
        descriptionEn: "Team release checklist.",
        source: { kind: "kb-entry", entryId: "skills/custom-deploy" },
        requiresTools: [],
        remoteSupported: false,
        state: "conflict",
        needsWritePermission: false,
        placements: [],
      },
    ],
    ...overrides,
  };
}

function setupHub(options: {
  language?: "zh-CN" | "en";
  snapshot?: AgentHubLocalSnapshot;
  onOpenProviders?: () => void;
  onInvoke?: (channel: string, input?: unknown) => Promise<unknown> | unknown;
} = {}) {
  let current = options.snapshot ?? makeSnapshot();
  const invoke = vi.fn(async (channel: string, input?: unknown) => {
    const custom = options.onInvoke ? await options.onInvoke(channel, input) : undefined;
    if (custom !== undefined) return custom;
    if (channel === hubChannels.status) return current;
    if (channel === hubChannels.mcpInstallAll) {
      current = {
        ...current,
        mcpTargets: current.mcpTargets.map((target) =>
          target.isDefaultAccount && (target.state === "not_installed" || target.state === "outdated")
            ? { ...target, state: "installed", existingSummary: undefined }
            : target,
        ),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === hubChannels.mcpInstall) {
      const req = input as { targetId: string; force?: boolean };
      current = {
        ...current,
        mcpTargets: current.mcpTargets.map((target) =>
          target.targetId === req.targetId ? { ...target, state: "installed", existingSummary: undefined } : target,
        ),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === hubChannels.mcpUninstall) {
      const req = input as { targetId: string };
      current = {
        ...current,
        mcpTargets: current.mcpTargets.map((target) =>
          target.targetId === req.targetId ? { ...target, state: "not_installed" } : target,
        ),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === hubChannels.skillsSyncAll) {
      current = {
        ...current,
        skills: current.skills.map((skill) =>
          skill.state === "not_installed" || skill.state === "update_available"
            ? { ...skill, state: "installed" }
            : skill,
        ),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === hubChannels.skillInstall) {
      const req = input as { slug: string; force?: boolean };
      current = {
        ...current,
        skills: current.skills.map((skill) => (skill.slug === req.slug ? { ...skill, state: "installed" } : skill)),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === hubChannels.skillUninstall) {
      const req = input as { slug: string };
      current = {
        ...current,
        skills: current.skills.map((skill) => (skill.slug === req.slug ? { ...skill, state: "not_installed" } : skill)),
      };
      return { ok: true, snapshot: current } satisfies AgentHubActionResult;
    }
    if (channel === legacyChannels.mcpWriteAllow) {
      const mayWrite = Boolean(input);
      const nextHosted: McpPublicStatus = { ...current.hostedMcp, mayWrite, scope: mayWrite ? "read-write" : "read-only" };
      current = { ...current, hostedMcp: nextHosted };
      return nextHosted;
    }
    if (channel === legacyChannels.mcpCopy) return { ok: true };
    if (channel === legacyChannels.mcpRegenerate) return current.hostedMcp;
    return undefined;
  });
  render(
    <AgentAccessSettingsPage
      language={options.language ?? "zh-CN"}
      client={{ invoke } as unknown as BotClient}
      onOpenProviders={options.onOpenProviders}
    />,
  );
  return { invoke };
}

function setupLegacy(language: "zh-CN" | "en" = "zh-CN", onOpenProviders?: () => void) {
  const status = { ...baseHosted };
  const invoke = vi.fn(async (channel: string, input?: unknown) => {
    if (channel === legacyChannels.mcpStatus || channel === legacyChannels.mcpRegenerate) return status;
    if (channel === legacyChannels.mcpWriteAllow) return { ...status, mayWrite: Boolean(input), scope: input ? "read-write" : "read-only" };
    if (channel === legacyChannels.mcpCopy) return { ok: true };
    return undefined;
  });
  const clipboard = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
  render(
    <AgentAccessSettingsPage
      language={language}
      client={{ invoke } as unknown as BotClient}
      onOpenProviders={onOpenProviders}
    />,
  );
  return { invoke, clipboard };
}

describe("AgentAccessSettingsPage (Phase 2A Agent Hub)", () => {
  it("renders local hub overview, connects all default CLIs, handles managed account conflict confirmation, and syncs skills", async () => {
    const onOpenProviders = vi.fn();
    const { invoke } = setupHub({ onOpenProviders });

    expect(await screen.findByText("0/2")).toBeInTheDocument();
    expect(screen.getByText("本机私有通道")).toBeInTheDocument();
    expect(screen.getByText("0/3")).toBeInTheDocument();

    // One-click connect all default CLIs
    fireEvent.click(screen.getByRole("button", { name: "一键全部接入" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.mcpInstallAll));
    expect(await screen.findByText("2/2")).toBeInTheDocument();

    // Expand managed accounts disclosure and verify conflict requires explicit force confirmation
    fireEvent.click(screen.getByRole("button", { name: /托管多账号（2）/u }));
    fireEvent.click(screen.getByRole("button", { name: "查看并覆盖… Claude Code · Work Claude" }));
    const conflictDialog = screen.getByRole("alertdialog");
    expect(conflictDialog).toHaveTextContent(/不是 ELO 写入的/u);
    expect(conflictDialog).toHaveTextContent("stdio custom-mcp");
    fireEvent.click(within(conflictDialog).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.mcpInstall, { targetId: "claude:work", force: true }));

    // Verify other_profile rebind confirmation passes force: true
    fireEvent.click(screen.getByRole("button", { name: "查看并覆盖… Codex · Dev Codex" }));
    const rebindDialog = screen.getByRole("alertdialog");
    expect(rebindDialog).toHaveTextContent("moshi-hub-dev");
    fireEvent.click(within(rebindDialog).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.mcpInstall, { targetId: "codex:other", force: true }));

    // Switch to Skills tab -> open 内部市场 pill: sync all eligible, overwrite modified with confirmation, keep conflict protected
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("button", { name: /内部市场/u }));
    expect(screen.getByText("需开启写权限")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "安装 发版流程" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "一键同步内置" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillsSyncAll));

    fireEvent.click(screen.getByRole("button", { name: "覆盖… 提炼经验" }));
    const skillDialog = screen.getByRole("alertdialog");
    expect(skillDialog).toHaveTextContent(/手工改动/u);
    fireEvent.click(within(skillDialog).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillInstall, { slug: "kb-distill", force: true }));

    // Expand skill placements disclosure
    fireEvent.click(screen.getByRole("button", { name: "查经验" }));
    expect(screen.getByText(/~\/\.agents\/skills\/kb-lookup/u)).toBeInTheDocument();

    // Provider accounts link still works
    fireEvent.click(screen.getByRole("button", { name: "前往 AI 提供商账户" }));
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
  });

  it("opens advanced manual HTTP section on demand and keeps regenerate confirmation keyboard-trapped", async () => {
    const { invoke } = setupHub();
    await screen.findByText("本机私有通道");

    fireEvent.click(screen.getByRole("button", { name: "高级 · 手动 HTTP 接入与令牌管理" }));
    expect(screen.getAllByText(/Bearer <已隐藏>/u)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "复制 Claude Code 命令" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(legacyChannels.mcpCopy, "claude-command"));

    fireEvent.click(screen.getByRole("button", { name: "重新生成令牌" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent(/托管模式接入的 CLI 不使用令牌/u);
    const outerKeydown = vi.fn();
    document.body.addEventListener("keydown", outerKeydown);
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(within(dialog).getByRole("button", { name: "确认重新生成" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    document.body.removeEventListener("keydown", outerKeydown);
    expect(outerKeydown).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新生成令牌" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "确认重新生成" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(legacyChannels.mcpRegenerate));
  });

  it("falls back gracefully to legacy manual HTTP mode when agent-hub IPC is unavailable", async () => {
    const onOpenProviders = vi.fn();
    const { invoke, clipboard } = setupLegacy("zh-CN", onOpenProviders);

    expect(await screen.findAllByText(/Bearer <已隐藏>/u)).toHaveLength(2);
    expect(screen.getByRole("switch", { name: "允许插件写操作" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "复制 Claude Code 命令" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(legacyChannels.mcpCopy, "claude-command"));
    fireEvent.click(screen.getByRole("button", { name: "复制 Codex 配置" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(legacyChannels.mcpCopy, "codex-config"));
    expect(clipboard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(legacyChannels.mcpWriteAllow, true));
    await waitFor(() => expect(screen.getByRole("switch")).toBeChecked());
  });

  it("renders zero Chinese characters in English mode across all sections and dialogs, and hides backend error text", async () => {
    const onOpenProviders = vi.fn();
    const { invoke } = setupHub({
      language: "en",
      onOpenProviders,
      snapshot: makeSnapshot({
        localSocketReady: false,
        localSocketError: "中文底层错误不应混入英文界面",
      }),
    });

    expect(await screen.findByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByText("Private local channel")).toBeInTheDocument();
    // Expand all disclosures across MCP & Skills tabs so every rendered string is verified for zero Han characters
    fireEvent.click(screen.getByRole("button", { name: /Managed accounts \(2\)/u }));
    fireEvent.click(screen.getByRole("button", { name: /Advanced · Manual HTTP setup/u }));

    expect(screen.getAllByText(/Bearer <hidden>/u)).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);

    // Open conflict dialog and check zero Han characters
    fireEvent.click(screen.getByRole("button", { name: /Review & overwrite.*Work Claude/u }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

    // Copy failure hides sensitive backend text
    invoke.mockRejectedValueOnce(new Error("sensitive backend text"));
    fireEvent.click(screen.getByRole("button", { name: "Copy for Claude Code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy");
    expect(document.body).not.toHaveTextContent("sensitive backend text");

    // Also verify Skills tab (External + Internal market) has zero Han characters
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
    fireEvent.click(screen.getByRole("button", { name: /Internal market/u }));
    fireEvent.click(screen.getByRole("button", { name: "Knowledge lookup" }));
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
  });

  it("manages remote Linux knowledge sharing: precheck, enable/disable, write policy toggle, remote CLI install & conflict confirmation, and zero Chinese in EN", async () => {
    const remoteHost = {
      hostId: "host-linux-1",
      hostName: "GPU-Dev-01",
      targetKey: "10.0.0.12:22:alice",
      connected: true,
      sessionKeeper: "tmux" as const,
      enabled: false,
      grantEpoch: 1,
      policy: { allowWrite: false, allowCrossHostRaw: false },
      relayState: "disabled" as const,
      engine: "rust" as const,
      probe: {
        checkedAt: "2026-12-09T08:00:00Z",
        os: "Linux",
        arch: "x64",
        supported: true,
        daemonEngine: "rust" as const,
        claudeDetected: true,
        codexDetected: true,
      },
      mcpTargets: [
        {
          targetId: "remote:host-linux-1:claude",
          client: "claude" as const,
          isDefaultAccount: true,
          accountLabel: "GPU-Dev-01",
          configPath: "/home/alice/.claude.json",
          cliInstalled: true,
          state: "not_installed" as const,
        },
        {
          targetId: "remote:host-linux-1:codex",
          client: "codex" as const,
          isDefaultAccount: true,
          accountLabel: "GPU-Dev-01",
          configPath: "/home/alice/.codex/config.toml",
          cliInstalled: true,
          state: "conflict" as const,
          existingSummary: "custom remote mcp",
        },
      ],
    };

    let current = makeSnapshot({ remoteHosts: [remoteHost] });
    const { invoke } = setupHub({
      snapshot: current,
      onInvoke: (channel, input) => {
        if (channel === hubChannels.status) return current;
        if (channel === hubChannels.remoteEnable) {
          current = {
            ...current,
            remoteHosts: current.remoteHosts!.map((item) => ({ ...item, enabled: true, relayState: "connected" })),
          };
          return { ok: true, snapshot: current } satisfies AgentHubActionResult;
        }
        if (channel === hubChannels.remoteUpdatePolicy) {
          const patch = input as { allowWrite?: boolean; allowCrossHostRaw?: boolean };
          current = {
            ...current,
            remoteHosts: current.remoteHosts!.map((item) => ({
              ...item,
              policy: { ...item.policy, ...patch },
            })),
          };
          return { ok: true, snapshot: current } satisfies AgentHubActionResult;
        }
        if (channel === hubChannels.remoteMcpInstall) {
          const req = input as { client: "claude" | "codex"; force?: boolean };
          current = {
            ...current,
            remoteHosts: current.remoteHosts!.map((item) => ({
              ...item,
              mcpTargets: item.mcpTargets.map((target) =>
                target.client === req.client ? { ...target, state: "installed" } : target,
              ),
            })),
          };
          return { ok: true, snapshot: current } satisfies AgentHubActionResult;
        }
        if (channel === hubChannels.remoteDisable) {
          current = {
            ...current,
            remoteHosts: current.remoteHosts!.map((item) => ({ ...item, enabled: false, relayState: "disabled" })),
          };
          return { ok: true, snapshot: current } satisfies AgentHubActionResult;
        }
        return undefined;
      },
    });

    expect(await screen.findByText("远程服务器知识库共享")).toBeInTheDocument();
    expect(screen.getByText("GPU-Dev-01")).toBeInTheDocument();

    // Enable sharing opens details and connects relay
    fireEvent.click(screen.getByRole("button", { name: "开启共享 · GPU-Dev-01" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteEnable, { hostId: "host-linux-1" }));
    expect(await screen.findByText("已连通")).toBeInTheDocument();

    // Toggle remote write policy
    fireEvent.click(screen.getByRole("switch", { name: "允许远程提交经验草稿与交接文档 · GPU-Dev-01" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteUpdatePolicy, { hostId: "host-linux-1", allowWrite: true }));

    // Install remote Claude CLI
    fireEvent.click(screen.getByRole("button", { name: "写入配置 · GPU-Dev-01 · Claude Code" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteMcpInstall, { hostId: "host-linux-1", client: "claude" }));

    // Conflict on remote Codex CLI asks for explicit confirmation with force: true
    fireEvent.click(screen.getByRole("button", { name: "查看并覆盖… · GPU-Dev-01 · Codex" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("custom remote mcp");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteMcpInstall, { hostId: "host-linux-1", client: "codex", force: true }));

    // Disable sharing revokes immediately
    fireEvent.click(screen.getByRole("button", { name: "停用 · GPU-Dev-01" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteDisable, { hostId: "host-linux-1" }));

    // Verify English mode has zero Chinese characters even when backend returns Chinese conflict summary/error
    cleanup();
    setupHub({
      language: "en",
      snapshot: makeSnapshot({
        remoteHosts: [{
          ...remoteHost,
          enabled: true,
          relayState: "error",
          relayError: "中文远程错误文本",
          mcpTargets: remoteHost.mcpTargets.map((item) =>
            item.client === "codex" ? { ...item, existingSummary: "已有自定义 moshi MCP 条目" } : item,
          ),
        }],
      }),
    });
    expect(await screen.findByText("Remote server knowledge sharing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Review & overwrite… · GPU-Dev-01 · Codex" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Existing custom moshi entry");
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
  });
});

// ── Phase 2C: host matrix, global instructions, remote Skills, provisioning wizard ──

const HAN = /\p{Script=Han}/u;

/** Text a user reads, sees on hover or hears: none of it may be Chinese on the English page. */
function expectNoHan(): void {
  expect(document.body.textContent).not.toMatch(HAN);
  for (const attribute of ["title", "aria-label", "placeholder", "alt"]) {
    for (const element of document.body.querySelectorAll(`[${attribute}]`)) {
      expect(`${attribute}: ${element.getAttribute(attribute)}`).not.toMatch(HAN);
    }
  }
}

function remoteHost(overrides: Partial<RemoteHostShareStatus> = {}): RemoteHostShareStatus {
  return {
    hostId: "host-linux-1",
    hostName: "GPU-Dev-01",
    targetKey: "10.0.0.12:22:alice",
    connected: true,
    sessionKeeper: "tmux",
    enabled: true,
    grantEpoch: 1,
    policy: { allowWrite: false, allowCrossHostRaw: false },
    relayState: "connected",
    engine: "rust",
    probe: { checkedAt: "2026-12-09T08:00:00Z", os: "Linux", arch: "x64", supported: true, daemonEngine: "rust", claudeDetected: true, codexDetected: true },
    mcpTargets: [
      { targetId: "remote:host-linux-1:claude", client: "claude", isDefaultAccount: true, accountLabel: "GPU-Dev-01", configPath: "/home/alice/.claude.json", cliInstalled: true, state: "installed" },
      { targetId: "remote:host-linux-1:codex", client: "codex", isDefaultAccount: true, accountLabel: "GPU-Dev-01", configPath: "/home/alice/.codex/config.toml", cliInstalled: true, state: "conflict", existingSummary: "custom remote mcp" },
    ],
    ...overrides,
  };
}

const buildBox = (overrides: Partial<RemoteHostShareStatus> = {}): RemoteHostShareStatus => remoteHost({
  hostId: "host-linux-2",
  hostName: "Build-Box",
  targetKey: "build.example.com:2222:ci",
  connected: false,
  sessionKeeper: "daemon",
  engine: "node",
  enabled: false,
  relayState: "disabled",
  probe: undefined,
  mcpTargets: [],
  ...overrides,
});

function skill(overrides: Partial<LocalSkillAssetStatus> & Pick<LocalSkillAssetStatus, "slug">): LocalSkillAssetStatus {
  return {
    name: "查经验",
    nameEn: "Knowledge lookup",
    description: "遇到问题先查知识库里的历史经验。",
    descriptionEn: "Search the Moshi knowledge base for prior experience.",
    source: { kind: "builtin", pluginKey: "moshi.knowledge" },
    requiresTools: [],
    remoteSupported: true,
    state: "not_installed",
    needsWritePermission: false,
    placements: [],
    ...overrides,
  };
}

const SNIPPET = "# Release workflow\n\n1. Confirm CI is green on main.\n2. Tag the release and tell the team.";

/** One Skill of every kind the remote lists have to tell apart; the fourth cannot go to a remote host at all. */
function remoteSkills(): LocalSkillAssetStatus[] {
  return [
    skill({ slug: "kb-lookup" }),
    skill({ slug: "kb-distill", name: "提炼经验", nameEn: "Distill experience", description: "把排错过程整理成经验草稿。", descriptionEn: "Turn troubleshooting into an experience draft.", state: "modified" }),
    skill({ slug: "kb-handover", name: "交接文档", nameEn: "Handover doc", description: "生成交接文档并保存到知识库。", descriptionEn: "Write a handover document.", needsWritePermission: true }),
    skill({ slug: "kb-summary", name: "工作总结", nameEn: "Work summary", description: "汇总一段时间内的工作。", descriptionEn: "Summarize the work of a period.", remoteSupported: false }),
    skill({
      slug: "custom-deploy",
      name: "发版流程",
      nameEn: "Release workflow",
      description: "团队自定义发版检查清单。",
      descriptionEn: "Team release checklist.",
      source: { kind: "kb-entry", entryId: "skills/custom-deploy" },
      previewSnippet: SNIPPET,
      proposedBy: "remote:host-linux-2",
    }),
  ];
}

function instruction(overrides: Partial<InstructionTargetStatus> & Pick<InstructionTargetStatus, "targetId" | "client" | "state">): InstructionTargetStatus {
  return {
    hostId: "local",
    isDefaultAccount: true,
    accountLabel: "系统默认",
    filePath: overrides.client === "claude" ? "/Users/alice/.claude/CLAUDE.md" : "/Users/alice/.codex/AGENTS.md",
    fileExists: true,
    ...overrides,
  };
}

const remoteInstruction = (client: "claude" | "codex", state: InstructionSyncState, overrides: Partial<InstructionTargetStatus> = {}): InstructionTargetStatus => instruction({
  targetId: `remote:host-linux-1:${client}`,
  hostId: "host-linux-1",
  client,
  state,
  accountLabel: "GPU-Dev-01",
  filePath: client === "claude" ? "/home/alice/.claude/CLAUDE.md" : "/home/alice/.codex/AGENTS.md",
  ...overrides,
});

function instructionsConfig(overrides: Partial<GlobalInstructionsConfig> = {}): GlobalInstructionsConfig {
  return { schemaVersion: 1, placement: "bottom", common: "- Reply in English", byClient: {}, byHost: {}, ...overrides };
}

const fence = (rev: string, ...lines: string[]): string =>
  [`<!-- moshi:managed:begin version=1 profile=moshi-hub rev=sha256:${rev} -->`, ...lines, "<!-- moshi:managed:end -->"].join("\n");

interface TestHub {
  get(): AgentHubLocalSnapshot;
  /** Replaces the snapshot and answers the way every hub action does. */
  set(next: AgentHubLocalSnapshot): AgentHubActionResult;
}

/** A hub whose snapshot the test owns: `on` answers the channels a test cares about and may move the snapshot on. */
function setupDistribution(options: {
  language?: "zh-CN" | "en";
  snapshot: AgentHubLocalSnapshot;
  on?: Record<string, (input: unknown, hub: TestHub) => unknown>;
}) {
  let current = options.snapshot;
  const hub: TestHub = {
    get: () => current,
    set: (next) => { current = next; return { ok: true, snapshot: current }; },
  };
  const { invoke } = setupHub({
    language: options.language,
    snapshot: current,
    onInvoke: (channel, input) => (channel === hubChannels.status ? current : options.on?.[channel]?.(input, hub)),
  });
  return { invoke, hub };
}

const patchHost = (hub: TestHub, patch: (host: RemoteHostShareStatus) => RemoteHostShareStatus): AgentHubActionResult =>
  hub.set({ ...hub.get(), remoteHosts: hub.get().remoteHosts?.map((host) => (host.hostId === "host-linux-1" ? patch(host) : host)) });

const patchLocalInstruction = (hub: TestHub, targetId: string, state: InstructionSyncState): AgentHubActionResult =>
  hub.set({ ...hub.get(), localInstructions: hub.get().localInstructions?.map((target) => (target.targetId === targetId ? { ...target, state } : target)) });

/** A button is really disabled while another action runs; the next click has to wait for it. */
async function ready(name: string): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

describe("AgentAccessSettingsPage (Phase 2C distribution center)", () => {
  it("lays this Mac and every remote host out in the overview matrix, and says where new servers will show up", async () => {
    setupDistribution({
      snapshot: makeSnapshot({
        instructions: instructionsConfig(),
        localInstructions: [
          instruction({ targetId: "local:claude:default", client: "claude", state: "installed" }),
          instruction({ targetId: "local:codex:default", client: "codex", state: "update_available" }),
        ],
        remoteHosts: [
          remoteHost({
            skills: remoteSkills().map((item) => (item.slug === "kb-lookup" ? { ...item, state: "installed" } : item)),
            instructions: [remoteInstruction("claude", "installed"), remoteInstruction("codex", "drift")],
          }),
          buildBox(),
        ],
      }),
    });

    const matrix = await screen.findByRole("table", { name: "主机总览" });
    expect(within(matrix).getAllByRole("columnheader").map((header) => header.textContent)).toEqual(["主机", "状态", "MCP", "Skills", "全局指令", "快捷操作"]);
    const [, local, gpu, build] = within(matrix).getAllByRole("row");
    const figures = (row: HTMLElement): Array<string | null | undefined> =>
      within(row).getAllByRole("cell").slice(1, 4).map((cell) => cell.querySelector("strong")?.textContent);

    // This Mac: how it is reached, then MCP, Skills and instructions on its default accounts.
    expect(within(local).getByRole("rowheader")).toHaveTextContent("本机 Mac");
    expect(within(local).getByRole("rowheader")).toHaveTextContent("本机私有通道");
    expect(within(local).getAllByRole("cell")[0]).toHaveTextContent("运行中");
    expect(figures(local)).toEqual(["0/2", "0/3", "1/2"]);
    expect(within(local).getByRole("button", { name: "一键全部接入" })).toBeEnabled();

    // A connected host that has been looked at: real figures, and what needs attention said beside them.
    expect(within(gpu).getByRole("rowheader")).toHaveTextContent("GPU-Dev-01");
    expect(within(gpu).getByRole("rowheader")).toHaveTextContent("tmux 独立中继");
    expect(within(gpu).getByRole("rowheader")).toHaveTextContent("alice@10.0.0.12");
    expect(within(gpu).getAllByRole("cell")[0]).toHaveTextContent("中继已连通");
    expect(figures(gpu)).toEqual(["1/2", "1/4", "1/2"]);
    expect(within(gpu).getByText("1 项需要你确认")).toBeInTheDocument();
    expect(within(gpu).getByRole("button", { name: "装配主机… · GPU-Dev-01" })).toBeEnabled();

    // An offline host that was never checked: nothing is guessed, and the wizard says why it will not open.
    expect(within(build).getByRole("rowheader")).toHaveTextContent("Build-Box");
    expect(within(build).getByRole("rowheader")).toHaveTextContent("Node 后台");
    expect(within(build).getByRole("rowheader")).toHaveTextContent("ci@build.example.com:2222");
    expect(within(build).getAllByRole("cell")[0]).toHaveTextContent("离线");
    expect(figures(build)).toEqual(["未检查", "未检查", "未检查"]);
    const offline = within(build).getByRole("button", { name: "装配主机… · Build-Box" });
    expect(offline).toBeDisabled();
    expect(offline).toHaveAttribute("title", "主机离线，连接 SSH 后才能装配");
    expect(offline).toHaveAccessibleDescription("主机离线，连接 SSH 后才能装配");

    // The manual HTTP section no longer claims remote hosts are out of reach: it points at the SSH channel.
    fireEvent.click(screen.getByRole("button", { name: "高级 · 手动 HTTP 接入与令牌管理" }));
    expect(screen.getByText(/SSH 反向通道/u)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/连不到|即将推出/u);

    cleanup();
    setupDistribution({ snapshot: makeSnapshot({ remoteHosts: [] }) });
    const alone = await screen.findByRole("table", { name: "主机总览" });
    expect(within(alone).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText("在「远程主机 › SSH 主机」添加的 Linux 服务器会出现在这里。")).toBeInTheDocument();
  });

  it("edits the one instruction source, saves and syncs it, and overwrites a drifted file only after the comparison is confirmed", async () => {
    const edited = "- 回答使用中文\n- 提交前先跑测试";
    const onDisk = fence("aaaa", "- 回答使用中文", "- 手工加的一行");
    const expected = fence("bbbb", "- 回答使用中文", "- 提交前先跑测试");
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        instructions: instructionsConfig({ common: "- 回答使用中文" }),
        localInstructions: [
          instruction({ targetId: "local:claude:default", client: "claude", state: "not_installed", fileExists: false }),
          instruction({ targetId: "local:codex:default", client: "codex", state: "drift" }),
          instruction({
            targetId: "local:claude:work",
            client: "claude",
            state: "git_repo_blocked",
            isDefaultAccount: false,
            accountId: "work",
            accountLabel: "Work Claude",
            filePath: "/Users/alice/work/.claude/CLAUDE.md",
          }),
        ],
      }),
      on: {
        [hubChannels.instructionsSave]: (input, hub) => {
          const request = input as InstructionsSaveRequest;
          return hub.set({ ...hub.get(), instructions: instructionsConfig({ placement: request.placement, common: request.common, byClient: request.byClient ?? {}, byHost: request.byHost ?? {} }) });
        },
        [hubChannels.instructionsSyncLocal]: (_input, hub) => patchLocalInstruction(hub, "local:claude:default", "installed"),
        [hubChannels.instructionPreview]: (input, hub): InstructionPreviewResult => {
          const target = hub.get().localInstructions?.find((item) => item.targetId === (input as { targetId: string }).targetId);
          return { ok: true, target, composedBody: expected, existingManaged: target?.state === "drift" ? onDisk : target?.state === "installed" ? expected : undefined };
        },
        [hubChannels.instructionApply]: (input, hub) => patchLocalInstruction(hub, (input as { targetId: string }).targetId, "installed"),
        [hubChannels.instructionRemove]: (input, hub) => patchLocalInstruction(hub, (input as { targetId: string }).targetId, "not_installed"),
      },
    });

    fireEvent.click(await screen.findByRole("tab", { name: /全局指令/u }));
    const section = await screen.findByRole("region", { name: "全局指令" });
    expect(section).toHaveTextContent("~/.claude/CLAUDE.md");
    expect(section).toHaveTextContent(/绝不碰项目 Git 仓库/u);
    // Opens on the active host ("local"), never silently on "global": switch deliberately to Global to edit common rules.
    expect(within(section).getByRole("combobox", { name: "作用域" })).toHaveValue("local");
    fireEvent.change(within(section).getByRole("combobox", { name: "作用域" }), { target: { value: "global" } });
    const editor = within(section).getByRole("textbox", { name: "通用指令" });
    expect(editor).toHaveValue("- 回答使用中文");
    expect(within(section).getByRole("radio", { name: "底部" })).toBeChecked();
    expect(within(section).getByRole("button", { name: "保存配置" })).toBeDisabled();

    // Edit the text and the placement: the draft is marked, and nothing can be written from it yet.
    fireEvent.change(editor, { target: { value: edited } });
    fireEvent.click(within(section).getByRole("radio", { name: "顶部" }));
    expect(within(section).getByRole("radio", { name: "顶部" })).toBeChecked();
    expect(within(section).getByText("有未保存的修改")).toBeInTheDocument();
    expect(within(section).getByText(`${[...edited].length} 字符`)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "同步本机默认" })).toBeDisabled();
    expect(within(section).getByRole("button", { name: "应用 · Claude Code" })).toBeDisabled();
    expect(within(section).getByRole("button", { name: "查看漂移并覆盖… · Codex" })).toBeDisabled();

    fireEvent.click(within(section).getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsSave, { placement: "top", common: edited, byClient: {}, byHost: {} }));
    await waitFor(() => expect(within(section).queryByText("有未保存的修改")).not.toBeInTheDocument());
    expect(within(section).getByText(/^已保存。/u)).toBeInTheDocument();
    expect(editor).toHaveValue(edited);

    // One click writes it into this Mac's default files; the drifted one is left for its own review.
    fireEvent.click(await ready("同步本机默认"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsSyncLocal));
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.instructionApply, expect.anything());

    // Drift: the file's block and the one to be written are shown side by side before anything is replaced.
    fireEvent.click(await ready("查看漂移并覆盖… · Codex"));
    const drift = await screen.findByRole("dialog", { name: "覆盖 Codex 里被改过的受管块？" });
    expect(invoke).toHaveBeenCalledWith(hubChannels.instructionPreview, { hostId: "local", targetId: "local:codex:default" });
    expect(within(drift).getByRole("region", { name: "文件里现在的受管块" })).toHaveTextContent("- 手工加的一行");
    expect(within(drift).getByRole("region", { name: "将写入的受管块" })).toHaveTextContent("- 提交前先跑测试");
    expect([...drift.querySelectorAll("[data-side='current'] [data-changed]")].map((line) => line.textContent)).toContain("- 手工加的一行");
    expect([...drift.querySelectorAll("[data-side='expected'] [data-changed]")].map((line) => line.textContent)).toContain("- 提交前先跑测试");
    expect(within(drift).getByRole("button", { name: "取消" })).toHaveFocus();
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.instructionApply, expect.anything());
    fireEvent.click(within(drift).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionApply, { hostId: "local", targetId: "local:codex:default", force: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // A file that is already in sync can still be looked at: the exact block, and nothing to confirm.
    fireEvent.click(await ready("预览 · Claude Code"));
    const preview = await screen.findByRole("dialog", { name: "预览 Claude Code 的全局指令" });
    expect(invoke).toHaveBeenCalledWith(hubChannels.instructionPreview, { hostId: "local", targetId: "local:claude:default" });
    expect(within(preview).getByRole("region", { name: "将写入的受管块" }).textContent).toBe(expected.split("\n").join(""));
    expect(within(preview).queryByRole("region", { name: "文件里现在的受管块" })).not.toBeInTheDocument();
    expect(within(preview).getAllByRole("button")).toHaveLength(1);
    fireEvent.keyDown(preview, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // A file that resolves into a Git repository is never written: its actions are off, and say why.
    fireEvent.click(within(section).getByRole("button", { name: "托管账号的指令文件（1）" }));
    const blocked = within(section).getByRole("button", { name: "应用 · Claude Code · Work Claude" });
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAttribute("title", "已拦截：文件位于 Git 仓库内");
    expect(blocked).toHaveAccessibleDescription(/Git 仓库/u);
    expect(within(section).getByRole("button", { name: "预览 · Claude Code · Work Claude" })).toBeDisabled();
    expect(within(section).queryByRole("button", { name: "移除受管块 · Claude Code · Work Claude" })).not.toBeInTheDocument();

    // Moshi's own block comes out again without touching the rest of the file.
    fireEvent.click(await ready("移除受管块 · Claude Code"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionRemove, { hostId: "local", targetId: "local:claude:default" }));
  });

  it("switches scopes via dropdown, edits per-host CLI instructions, and saves & applies directly to that host", async () => {
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        instructions: instructionsConfig({ common: "- Global rule" }),
        localInstructions: [
          instruction({ targetId: "local:claude:default", client: "claude", state: "installed" }),
        ],
        remoteHosts: [
          remoteHost({
            hostId: "host-245",
            hostName: "test-245",
            connected: true,
            instructions: [
              remoteInstruction("claude", "empty_source", { hostId: "host-245", targetId: "remote:host-245:claude" }),
              remoteInstruction("codex", "empty_source", { hostId: "host-245", targetId: "remote:host-245:codex" }),
            ],
          }),
        ],
      }),
      on: {
        [hubChannels.instructionsSave]: (input, hub) => {
          const request = input as InstructionsSaveRequest;
          return hub.set({
            ...hub.get(),
            instructions: instructionsConfig({
              placement: request.placement,
              common: request.common,
              byClient: request.byClient ?? {},
              byHost: request.byHost ?? {},
              ...(request.byHostClient ? { byHostClient: request.byHostClient } : {}),
            }),
          });
        },
        [hubChannels.instructionsSyncScope]: (input, hub) => {
          const scope = (input as { scope: string }).scope;
          const current = hub.get();
          return hub.set({
            ...current,
            remoteHosts: (current.remoteHosts ?? []).map((host) =>
              host.hostId === scope || scope === "global"
                ? {
                    ...host,
                    instructions: (host.instructions ?? []).map((item) => ({ ...item, state: "installed" })),
                  }
                : host,
            ),
          });
        },
      },
    });

    fireEvent.click(await screen.findByRole("tab", { name: /全局指令/u }));
    const section = await screen.findByRole("region", { name: "全局指令" });
    const scopeSelect = within(section).getByRole("combobox", { name: "作用域" });
    fireEvent.change(scopeSelect, { target: { value: "host-245" } });

    const cliGroup = within(section).getByRole("radiogroup", { name: "对象" });
    fireEvent.click(within(cliGroup).getByRole("radio", { name: "Claude Code" }));

    const hostEditor = within(section).getByRole("textbox", { name: "test-245 · Claude Code" });
    fireEvent.change(hostEditor, { target: { value: "- 245 Claude only rule" } });

    fireEvent.click(within(section).getByRole("button", { name: "保存并应用 · test-245" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsSave, {
      placement: "bottom",
      common: "- Global rule",
      byClient: {},
      byHost: {},
      byHostClient: { "host-245": { claude: "- 245 Claude only rule" } },
    }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsSyncScope, { scope: "host-245" }));
    await waitFor(() => expect(within(section).getByText("已将全局指令应用到「test-245」。重启正在运行的 Agent 后生效。")).toBeInTheDocument());
  });

  it("names all eight instruction states, holds back what cannot be written, and reads the source on its own channel when the snapshot leaves it out", async () => {
    const states: InstructionSyncState[] = ["installed", "update_available", "drift", "other_profile", "malformed_fence", "git_repo_blocked", "not_installed", "empty_source"];
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        // No `instructions` here: a hub that lists the files but not their source is asked for it.
        localInstructions: states.map((state, index) => instruction({
          targetId: `local:claude:${state}`,
          client: "claude",
          state,
          isDefaultAccount: index === 0,
          accountId: state,
          accountLabel: `Account ${index}`,
          filePath: `/Users/alice/accounts/${index}/CLAUDE.md`,
          detectedProfile: state === "other_profile" ? "moshi-hub-dev" : undefined,
        })),
      }),
      on: { [hubChannels.instructionsGet]: () => instructionsConfig({ placement: "top", common: "- from the instructions channel" }) },
    });

    fireEvent.click(await screen.findByRole("tab", { name: /全局指令/u }));
    const section = await screen.findByRole("region", { name: "全局指令" });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsGet));
    fireEvent.change(within(section).getByRole("combobox", { name: "作用域" }), { target: { value: "global" } });
    await waitFor(() => expect(within(section).getByRole("textbox", { name: "通用指令" })).toHaveValue("- from the instructions channel"));
    expect(within(section).getByRole("radio", { name: "顶部" })).toBeChecked();

    fireEvent.click(within(section).getByRole("button", { name: "托管账号的指令文件（7）" }));
    for (const label of ["已同步", "可更新", "已漂移", "属于其他配置", "标记损坏", "已拦截", "未同步", "未填写指令"]) {
      expect(within(section).getByText(label)).toBeInTheDocument();
    }
    expect(within(section).getByText(/另一个 ELO 配置「moshi-hub-dev」/u)).toBeInTheDocument();

    // The three states nothing can be written past: every action off, each with its reason.
    const refusals: Array<[number, string]> = [[4, "标记损坏：先手工修正这个文件"], [5, "已拦截：文件位于 Git 仓库内"], [7, "先填写并保存指令内容"]];
    for (const [index, reason] of refusals) {
      const apply = within(section).getByRole("button", { name: `应用 · Claude Code · Account ${index}` });
      expect(apply).toBeDisabled();
      expect(apply).toHaveAttribute("title", reason);
      expect(within(section).getByRole("button", { name: `预览 · Claude Code · Account ${index}` })).toBeDisabled();
    }
    // The two that replace something are reviewed first; the plain ones act directly.
    expect(within(section).getByRole("button", { name: "查看漂移并覆盖… · Claude Code · Account 2" })).toBeEnabled();
    expect(within(section).getByRole("button", { name: "查看并改写… · Claude Code · Account 3" })).toBeEnabled();
    expect(within(section).getByRole("button", { name: "更新 · Claude Code · Account 1" })).toBeEnabled();
    expect(within(section).getByRole("button", { name: "应用 · Claude Code · Account 6" })).toBeEnabled();
    expect(within(section).queryByRole("button", { name: "应用 · Claude Code" })).not.toBeInTheDocument();
  });

  it("distributes Skills to a remote host, and never a custom one before its body has been shown and confirmed", async () => {
    const setSkill = (hub: TestHub, input: unknown, state: LocalSkillAssetStatus["state"]): AgentHubActionResult => patchHost(hub, (host) => ({
      ...host,
      skills: host.skills?.map((item) => (item.slug === (input as { slug: string }).slug ? { ...item, state } : item)),
    }));
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        skills: makeSnapshot().skills.map((item) => (item.slug === "custom-deploy" ? { ...item, proposedBy: "remote:host-linux-2" } : item)),
        remoteHosts: [remoteHost({ skills: remoteSkills() }), buildBox()],
      }),
      on: {
        [hubChannels.remoteSkillInstall]: (input, hub) => setSkill(hub, input, "installed"),
        [hubChannels.remoteSkillUninstall]: (input, hub) => setSkill(hub, input, "not_installed"),
        [hubChannels.remoteSkillsSyncAll]: (_input, hub) => hub.set(hub.get()),
      },
    });

    // This Mac's own list marks a knowledge-base Skill and says who proposed it (in Skills tab -> Internal market).
    await screen.findByText("远程服务器知识库共享");
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("button", { name: /内部市场/u }));
    expect(screen.getByText("知识库技能")).toBeInTheDocument();
    expect(screen.getByText("由远程主机「Build-Box」提交")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /MCP/u }));

    fireEvent.click(screen.getByRole("button", { name: "GPU-Dev-01" }));
    expect(screen.getByText("远端 Skills")).toBeInTheDocument();
    expect(screen.getByText("自定义 Skill")).toBeInTheDocument();
    expect(screen.getByText("需写权限")).toBeInTheDocument();
    // A Skill that is local-only is not offered for a remote host.
    expect(screen.queryByRole("button", { name: /GPU-Dev-01 · 工作总结/u })).not.toBeInTheDocument();
    // The wizard can be started from the host's own panel as well.
    expect(screen.getByRole("button", { name: "装配向导… · GPU-Dev-01" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "同步内置 Skills · GPU-Dev-01" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillsSyncAll, { hostId: "host-linux-1" }));

    // A built-in Skill goes straight out.
    fireEvent.click(await ready("安装 · GPU-Dev-01 · 查经验"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillInstall, { hostId: "host-linux-1", slug: "kb-lookup" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    // A custom one stops at its own sheet: the body, where it came from, and nothing sent until confirmed.
    fireEvent.click(await ready("安装 · GPU-Dev-01 · 发版流程"));
    const review = screen.getByRole("alertdialog", { name: "把自定义 Skill「发版流程」分发到 GPU-Dev-01？" });
    expect(review).toHaveTextContent("Confirm CI is green on main.");
    expect(review).toHaveTextContent("它最初由远程主机「Build-Box」上的 Agent 提交");
    expect(review).toHaveTextContent("skills/custom-deploy");
    expect(within(review).getByRole("button", { name: "取消" })).toHaveFocus();
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.remoteSkillInstall, expect.objectContaining({ slug: "custom-deploy" }));
    fireEvent.click(within(review).getByRole("button", { name: "确认分发" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillInstall, { hostId: "host-linux-1", slug: "custom-deploy", confirmKbEntry: true }));

    // Edits made on the server are only replaced after the question.
    fireEvent.click(await ready("覆盖… · GPU-Dev-01 · 提炼经验"));
    const overwrite = screen.getByRole("alertdialog", { name: "覆盖 GPU-Dev-01 上改过的「提炼经验」？" });
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.remoteSkillInstall, expect.objectContaining({ slug: "kb-distill" }));
    fireEvent.click(within(overwrite).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillInstall, { hostId: "host-linux-1", slug: "kb-distill", force: true }));

    fireEvent.click(await ready("卸载 · GPU-Dev-01 · 查经验"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillUninstall, { hostId: "host-linux-1", slug: "kb-lookup" }));
  });

  it("asks before replacing a remote Skill the hub finds changed, and sends the confirmation only once it is given", async () => {
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({ remoteHosts: [remoteHost({ skills: [skill({ slug: "kb-lookup" })] })] }),
      on: {
        [hubChannels.remoteSkillInstall]: (input, hub): AgentHubActionResult => {
          const changed = patchHost(hub, (host) => ({ ...host, skills: [skill({ slug: "kb-lookup", state: (input as { force?: boolean }).force ? "installed" : "modified" })] }));
          return (input as { force?: boolean }).force ? changed : { ...changed, ok: false, needsConfirmation: true, confirmationReason: "modified", message: "远端目录已被修改" };
        },
      },
    });

    // One enabled host opens its panel on its own.
    fireEvent.click(await ready("安装 · GPU-Dev-01 · 查经验"));
    const question = await screen.findByRole("alertdialog", { name: "覆盖 GPU-Dev-01 上改过的「查经验」？" });
    expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillInstall, { hostId: "host-linux-1", slug: "kb-lookup" });
    fireEvent.click(within(question).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteSkillInstall, { hostId: "host-linux-1", slug: "kb-lookup", force: true }));
    expect(await screen.findByRole("button", { name: "卸载 · GPU-Dev-01 · 查经验" })).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("provisions a new host in three steps: read-only precheck, a diff with risky items unchecked, then itemized receipts", async () => {
    const host = remoteHost({ enabled: false, relayState: "disabled", mcpTargets: [], probe: undefined });
    const plan: RemoteProvisionPlan = {
      ok: true,
      hostId: "host-linux-1",
      hostName: "GPU-Dev-01",
      targetKey: "10.0.0.12:22:alice",
      connected: true,
      probe: remoteHost().probe,
      sharingEnabled: false,
      relayState: "disabled",
      mcpTargets: [
        { ...remoteHost().mcpTargets[0]!, state: "not_installed" },
        remoteHost().mcpTargets[1]!,
      ],
      skills: [...remoteSkills(), skill({ slug: "team-notes", name: "团队笔记", nameEn: "Team notes", state: "conflict" })],
      instructions: [remoteInstruction("claude", "not_installed", { fileExists: false }), remoteInstruction("codex", "drift")],
      hasInstructionsContent: true,
    };
    let releasePlan!: (value: RemoteProvisionPlan) => void;
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({ remoteHosts: [host, buildBox()] }),
      on: {
        [hubChannels.remoteProvisionPlan]: () => new Promise<RemoteProvisionPlan>((resolve) => { releasePlan = resolve; }),
        [hubChannels.remoteProvisionApply]: (_input, hub): RemoteProvisionApplyResult => ({
          ok: true,
          items: [
            { category: "relay", id: "relay", label: "知识库中继", status: "applied" },
            { category: "mcp", id: "claude", label: "Claude Code MCP", status: "applied" },
            { category: "mcp", id: "codex", label: "Codex MCP", status: "failed", message: "config.toml 在执行期间被修改" },
            { category: "skill", id: "kb-lookup", label: "kb-lookup", status: "applied" },
            { category: "skill", id: "custom-deploy", label: "custom-deploy", status: "skipped", message: "远端磁盘空间不足，已跳过" },
            { category: "instruction", id: "claude", label: "CLAUDE.md", status: "applied" },
          ],
          snapshot: patchHost(hub, (current) => ({ ...current, enabled: true, relayState: "connected" })).snapshot,
        }),
      },
    });

    // Step 1 starts on its own, and says it only reads.
    fireEvent.click(await screen.findByRole("button", { name: "装配主机… · GPU-Dev-01" }));
    const dialog = screen.getByRole("dialog", { name: "装配主机 · GPU-Dev-01" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteProvisionPlan, { hostId: "host-linux-1" }));
    expect(within(dialog).getByRole("status")).toHaveTextContent("只读检查，未写入任何文件");
    const steps = within(within(dialog).getByRole("list", { name: "装配步骤" })).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual(["1环境预检", "2差异预览与勾选", "3执行与回执"]);
    expect(steps[0]).toHaveAttribute("aria-current", "step");

    // Focus stays inside the sheet, and its keys never reach the settings window behind it.
    const outerKeydown = vi.fn();
    document.body.addEventListener("keydown", outerKeydown);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(within(dialog).getByRole("button", { name: "关闭" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true });
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();
    document.body.removeEventListener("keydown", outerKeydown);
    expect(outerKeydown).not.toHaveBeenCalled();

    releasePlan(plan);
    expect(await within(dialog).findByText("预检完成")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("只读检查，未写入任何文件");
    expect(dialog).toHaveTextContent("Linux / x64");
    expect(dialog).toHaveTextContent("Rust 后台");
    expect(dialog).toHaveTextContent("Claude Code、Codex");
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.remoteProvisionApply, expect.anything());

    // Step 2: safe items are checked; whatever overwrites, conflicts or needs a second look is not.
    fireEvent.click(within(dialog).getByRole("button", { name: "下一步：查看差异" }));
    const box = (name: string): HTMLElement => within(dialog).getByRole("checkbox", { name });
    expect(box("开启知识库共享")).toBeChecked();
    expect(box("Claude Code · MCP 配置")).toBeChecked();
    expect(box("Codex · MCP 配置")).not.toBeChecked();
    expect(box("Skill · 查经验")).toBeChecked();
    expect(box("Skill · 提炼经验")).not.toBeChecked();
    expect(box("Skill · 交接文档")).not.toBeChecked();
    expect(box("Skill · 发版流程")).not.toBeChecked();
    expect(box("Skill · 团队笔记")).not.toBeChecked();
    expect(box("Skill · 团队笔记")).toBeDisabled();
    expect(within(dialog).queryByRole("checkbox", { name: "Skill · 工作总结" })).not.toBeInTheDocument();
    expect(box("Claude Code · CLAUDE.md")).toBeChecked();
    expect(box("Codex · AGENTS.md")).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "开始装配（4 项）" })).toBeEnabled();

    // A custom Skill shows its body the moment it is checked, and is not counted until that is confirmed.
    fireEvent.click(box("Skill · 发版流程"));
    expect(dialog).toHaveTextContent("Confirm CI is green on main.");
    expect(dialog).toHaveTextContent("它最初由远程主机「Build-Box」上的 Agent 提交");
    expect(within(dialog).getByRole("button", { name: "开始装配（4 项）" })).toBeDisabled();
    expect(dialog).toHaveTextContent("还有 1 个自定义 Skill 等你核对正文");
    fireEvent.click(box("我已核对「发版流程」的正文，确认分发到这台主机"));
    expect(within(dialog).getByRole("button", { name: "开始装配（5 项）" })).toBeEnabled();

    // A conflicting config can be taken on purpose; it is then sent as a forced item.
    fireEvent.click(box("Codex · MCP 配置"));
    expect(within(dialog).getByRole("button", { name: "开始装配（6 项）" })).toBeEnabled();

    // Remote CLI configs point at the relay: without it they wait, and come back when it is checked again.
    fireEvent.click(box("开启知识库共享"));
    expect(box("Claude Code · MCP 配置")).toBeDisabled();
    expect(dialog).toHaveTextContent("需要先开启知识库共享");
    expect(within(dialog).getByRole("button", { name: "开始装配（3 项）" })).toBeEnabled();
    fireEvent.click(box("开启知识库共享"));

    fireEvent.click(within(dialog).getByRole("button", { name: "开始装配（6 项）" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteProvisionApply, expect.objectContaining({
      hostId: "host-linux-1",
      expectedTargetKey: "10.0.0.12:22:alice",
      enableSharing: true,
      mcpClients: ["claude", "codex"],
      forceMcpClients: ["codex"],
      skillSlugs: ["kb-lookup", "custom-deploy"],
      confirmKbEntrySlugs: ["custom-deploy"],
      instructionClients: ["claude"],
    })));

    // Step 3: one receipt per item, each with what happened to it.
    expect(await within(dialog).findByText("已应用 4 项 · 跳过 1 项 · 失败 1 项")).toBeInTheDocument();
    expect(within(dialog).getByText("部分项目没有完成")).toBeInTheDocument();
    const receipts = within(within(dialog).getByRole("list", { name: "逐项回执" })).getAllByRole("listitem");
    expect(receipts.map((item) => item.textContent)).toEqual([
      "中继知识库共享已应用",
      "MCPClaude Code · MCP 配置已应用",
      "MCPCodex · MCP 配置config.toml 在执行期间被修改失败",
      "Skill查经验已应用",
      "Skill发版流程远端磁盘空间不足，已跳过已跳过",
      "指令Claude Code · CLAUDE.md已应用",
    ]);

    // Done closes the sheet over a page that already shows what the run left behind.
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("已连通")).toBeInTheDocument();
    const reads = (): number => invoke.mock.calls.filter(([channel]) => channel === hubChannels.status).length;
    expect(reads()).toBe(1);

    // Leaving after only the precheck changes nothing, but the page reads the host again.
    fireEvent.click(screen.getByRole("button", { name: "装配主机… · GPU-Dev-01" }));
    const again = screen.getByRole("dialog", { name: "装配主机 · GPU-Dev-01" });
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === hubChannels.remoteProvisionPlan)).toHaveLength(2));
    releasePlan(plan);
    await within(again).findByText("预检完成");
    fireEvent.keyDown(again, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(reads()).toBe(2));
    expect(invoke.mock.calls.filter(([channel]) => channel === hubChannels.remoteProvisionApply)).toHaveLength(1);
  });

  it("offers a retry when the precheck fails, and never lets a blocked instruction file be picked", async () => {
    let attempt = 0;
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({ remoteHosts: [remoteHost()] }),
      on: {
        [hubChannels.remoteProvisionPlan]: (): RemoteProvisionPlan | undefined => {
          attempt += 1;
          if (attempt === 1) return undefined;
          return {
            ok: true,
            hostId: "host-linux-1",
            hostName: "GPU-Dev-01",
            targetKey: "10.0.0.12:22:alice",
            connected: true,
            sharingEnabled: true,
            relayState: "connected",
            mcpTargets: remoteHost().mcpTargets,
            skills: [skill({ slug: "kb-lookup", state: "installed" })],
            instructions: [remoteInstruction("claude", "git_repo_blocked"), remoteInstruction("codex", "malformed_fence")],
            hasInstructionsContent: true,
          };
        },
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: "装配向导… · GPU-Dev-01" }));
    const dialog = screen.getByRole("dialog", { name: "装配主机 · GPU-Dev-01" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("没有完成预检");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    await within(dialog).findByText("预检完成");
    expect(invoke.mock.calls.filter(([channel]) => channel === hubChannels.remoteProvisionPlan)).toHaveLength(2);

    fireEvent.click(within(dialog).getByRole("button", { name: "下一步：查看差异" }));
    // Sharing is already on and the Skill is in sync: there is nothing to tick for either.
    expect(within(dialog).queryByRole("checkbox", { name: "开启知识库共享" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", { name: "Skill · 查经验" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: "Codex · MCP 配置" })).not.toBeChecked();
    for (const name of ["Claude Code · CLAUDE.md", "Codex · AGENTS.md"]) {
      expect(within(dialog).getByRole("checkbox", { name })).toBeDisabled();
      expect(within(dialog).getByRole("checkbox", { name })).not.toBeChecked();
    }
    expect(within(dialog).getByRole("button", { name: "开始装配（0 项）" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps every Phase 2C section, dialog and wizard step free of Chinese on the English page, whatever the hub sends", async () => {
    const onDisk = fence("aaaa", "- Reply in English", "- A line added by hand");
    const expected = fence("bbbb", "- Reply in English", "- Run the tests before committing");
    const host = remoteHost({
      relayState: "error",
      relayError: "中文远程错误文本",
      mcpTargets: remoteHost().mcpTargets.map((target) => (target.client === "codex" ? { ...target, existingSummary: "已有自定义 moshi MCP 条目", detail: "中文冲突诊断" } : target)),
      skills: remoteSkills().map((item) => (item.state === "modified" ? { ...item, detail: "远端摘要与回执不一致" } : item)),
      instructions: [remoteInstruction("claude", "installed"), remoteInstruction("codex", "malformed_fence", { detail: "第 14 行：缺少结束标记" })],
    });
    const plan: RemoteProvisionPlan = {
      ok: true,
      hostId: host.hostId,
      hostName: host.hostName,
      targetKey: host.targetKey,
      connected: true,
      probe: host.probe,
      sharingEnabled: false,
      relayState: "upgrade_required",
      mcpTargets: [{ ...host.mcpTargets[0]!, state: "not_installed" }, { ...host.mcpTargets[1]!, state: "other_profile", detectedProfile: "开发版配置" }],
      skills: host.skills ?? [],
      instructions: [remoteInstruction("claude", "not_installed"), remoteInstruction("codex", "drift", { detail: "受管块被手工修改" })],
      hasInstructionsContent: true,
    };
    const { invoke } = setupDistribution({
      language: "en",
      snapshot: makeSnapshot({
        localSocketReady: false,
        localSocketError: "中文底层错误不应混入英文界面",
        skills: makeSnapshot().skills.map((item) => (item.slug === "custom-deploy" ? { ...item, proposedBy: "本机托管 Agent (stdio)" } : item)),
        instructions: instructionsConfig({ common: "- Reply in English\n- Run the tests before committing", byClient: { codex: "- Prefer small patches" } }),
        localInstructions: [
          instruction({ targetId: "local:claude:default", client: "claude", state: "drift", detail: "受管块的校验值不一致" }),
          instruction({ targetId: "local:codex:default", client: "codex", state: "not_installed" }),
          instruction({ targetId: "local:claude:work", client: "claude", state: "git_repo_blocked", isDefaultAccount: false, accountId: "work", accountLabel: "Work Claude", filePath: "/Users/alice/work/.claude/CLAUDE.md", detail: "真实路径位于仓库内" }),
          instruction({ targetId: "local:codex:other", client: "codex", state: "other_profile", isDefaultAccount: false, accountId: "other", accountLabel: "Dev Codex", filePath: "/Users/alice/dev/.codex/AGENTS.md", detectedProfile: "开发版配置" }),
        ],
        remoteHosts: [host, buildBox()],
      }),
      on: {
        [hubChannels.instructionPreview]: (input, hub): InstructionPreviewResult => {
          const { targetId } = input as { targetId: string };
          if (targetId === "local:codex:default") return { ok: false, message: "读取预览失败：权限不足" };
          const target = hub.get().localInstructions?.find((item) => item.targetId === targetId);
          return { ok: true, target, existingManaged: onDisk, composedBody: expected, resultingPreview: `# My notes\n\n${expected}\n` };
        },
        [hubChannels.remoteProvisionPlan]: () => plan,
        [hubChannels.remoteProvisionApply]: (_input, hub): RemoteProvisionApplyResult => ({
          ok: false,
          message: "部分项目执行失败",
          items: [
            { category: "relay", id: "relay", label: "知识库中继", status: "applied", message: "已开启" },
            { category: "mcp", id: "claude", label: "Claude Code 的 MCP 配置", status: "failed", message: "写入远端配置失败" },
            { category: "skill", id: "kb-lookup", label: "查经验", status: "applied" },
            { category: "skill", id: "未知技能", label: "未知技能", status: "skipped", message: "找不到这个 Skill" },
            { category: "instruction", id: "claude", label: "全局指令", status: "applied" },
          ],
          snapshot: hub.get(),
        }),
      },
    });

    // Everything on the page across all three tabs, with disclosures open.
    expect(await screen.findByRole("table", { name: "Hosts at a glance" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Managed accounts \(2\)/u }));
    fireEvent.click(screen.getByRole("button", { name: "GPU-Dev-01" }));
    fireEvent.click(screen.getByRole("button", { name: /Advanced · Manual HTTP setup/u }));
    expect(screen.getByRole("table", { name: "Hosts at a glance" })).toHaveTextContent("Relay error");
    expect(screen.getByText("Remote Skills")).toBeInTheDocument();
    expectNoHan();

    // Check Skills tab (external + internal market) for zero Han characters.
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    expectNoHan();
    fireEvent.click(screen.getByRole("button", { name: /Internal market/u }));
    fireEvent.click(screen.getByRole("button", { name: "Knowledge lookup" }));
    expect(screen.getByText("KB skill")).toBeInTheDocument();
    expectNoHan();

    // Switch to Global instructions tab.
    fireEvent.click(screen.getByRole("tab", { name: /Global instructions/u }));
    const section = screen.getByRole("region", { name: "Global instructions" });
    fireEvent.change(within(section).getByRole("combobox", { name: "Scope" }), { target: { value: host.hostId } });
    fireEvent.click(within(section).getByRole("button", { name: "Managed account instruction files (2)" }));
    expect(within(section).getByRole("textbox", { name: "GPU-Dev-01 · All CLIs" })).toBeInTheDocument();
    expect(within(section).getByText("Malformed block")).toBeInTheDocument();
    expectNoHan();

    // A preview the hub refuses in Chinese is reported in the page's own words.
    fireEvent.click(within(section).getByRole("button", { name: "Preview · Codex" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent("Could not read the preview. Try again.");
    expectNoHan();

    // The drift comparison.
    fireEvent.click(await ready("Review drift… · Claude Code"));
    const drift = await screen.findByRole("dialog", { name: "Overwrite the edited managed block for Claude Code?" });
    expect(within(drift).getByRole("region", { name: "Current on disk" })).toHaveTextContent("- A line added by hand");
    expect(within(drift).getByRole("region", { name: "Expected" })).toHaveTextContent("- Run the tests before committing");
    expect(drift).toHaveTextContent("Show the whole file after writing");
    expectNoHan();
    fireEvent.click(within(drift).getByRole("button", { name: "Cancel" }));
    expect(invoke).not.toHaveBeenCalledWith(hubChannels.instructionApply, expect.anything());

    // Switch back to MCP tab for the remote host custom Skill sheet and wizard check.
    fireEvent.click(screen.getByRole("tab", { name: /MCP/u }));
    fireEvent.click(screen.getByRole("button", { name: "GPU-Dev-01" }));

    // The custom Skill sheet.
    fireEvent.click(await ready("Install · GPU-Dev-01 · Release workflow"));
    const review = screen.getByRole("alertdialog", { name: "Distribute the custom Skill “Release workflow” to GPU-Dev-01?" });
    expect(review).toHaveTextContent("Confirm CI is green on main.");
    expect(review).toHaveTextContent("It was first proposed by an Agent on remote host “Build-Box”.");
    expectNoHan();
    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));

    // The wizard, all three steps. In English the matrix and the host's own panel name the same action alike.
    expect(screen.getAllByRole("button", { name: "Provision… · GPU-Dev-01" })).toHaveLength(2);
    fireEvent.click(within(screen.getByRole("table", { name: "Hosts at a glance" })).getByRole("button", { name: "Provision… · GPU-Dev-01" }));
    const wizard = screen.getByRole("dialog", { name: "Provision host · GPU-Dev-01" });
    expect(wizard).toHaveTextContent("Read-only check, no files modified");
    await within(wizard).findByText("Precheck finished");
    expectNoHan();
    fireEvent.click(within(wizard).getByRole("button", { name: "Next: review changes" }));
    expect(within(wizard).getByRole("checkbox", { name: "Codex · MCP config" })).not.toBeChecked();
    expect(within(wizard).getByRole("checkbox", { name: "Codex · AGENTS.md" })).not.toBeChecked();
    fireEvent.click(within(wizard).getByRole("checkbox", { name: "Skill · Release workflow" }));
    expect(wizard).toHaveTextContent("Confirm CI is green on main.");
    expectNoHan();
    fireEvent.click(within(wizard).getByRole("checkbox", { name: "I reviewed the body of “Release workflow” and want it distributed to this host" }));
    fireEvent.click(within(wizard).getByRole("button", { name: "Provision (5 items)" }));
    expect(await within(wizard).findByText("3 applied · 1 skipped · 1 failed")).toBeInTheDocument();
    const receipts = within(within(wizard).getByRole("list", { name: "Receipts" })).getAllByRole("listitem");
    expect(receipts.map((item) => item.textContent)).toEqual([
      "RelayKnowledge sharingApplied",
      "MCPClaude Code · MCP configThis item did not finish. Check the host, then retry it on its own.Failed",
      "SkillKnowledge lookupApplied",
      "SkillSkillSkipped",
      "InstructionsClaude Code · CLAUDE.mdApplied",
    ]);
    expectNoHan();
    fireEvent.click(within(wizard).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expectNoHan();
  });

  it("masks Chinese kb-entry skill nameEn and detectedProfile in EN mode, and skips closed <details> on Tab inside ConfirmDialog", async () => {
    const base = makeSnapshot();
    const chineseSkill = {
      ...base.skills[0]!,
      slug: "custom-cn-skill",
      name: "中文自定义技能",
      nameEn: "中文自定义技能",
      description: "中文说明",
      descriptionEn: "中文说明",
      source: { kind: "kb-entry" as const, entryId: "skills/custom-cn-skill" },
      remoteSupported: true,
      state: "not_installed" as const,
      needsWritePermission: false,
    };
    const snapshot = makeSnapshot({
      mcpTargets: base.mcpTargets.map((item) =>
        item.targetId === "codex:default" ? { ...item, state: "other_profile" as const, detectedProfile: "开发配置" } : item,
      ),
      skills: [chineseSkill],
      instructions: { schemaVersion: 1, placement: "bottom", common: "- Verify tests", byClient: {}, byHost: {} },
      localInstructions: [
        {
          targetId: "local:claude:default",
          hostId: "local",
          client: "claude",
          isDefaultAccount: true,
          accountLabel: "系统默认",
          filePath: "/Users/alice/.claude/CLAUDE.md",
          fileExists: true,
          state: "drift",
        },
      ],
      remoteHosts: [
        {
          hostId: "host-cn",
          hostName: "Linux-EN",
          targetKey: "10.0.0.9:22:alice",
          connected: true,
          sessionKeeper: "tmux",
          enabled: true,
          grantEpoch: 1,
          policy: { allowWrite: false, allowCrossHostRaw: false },
          relayState: "connected",
          mcpTargets: [
            {
              targetId: "remote:host-cn:codex",
              client: "codex",
              isDefaultAccount: true,
              accountLabel: "Linux-EN",
              configPath: "/home/alice/.codex/config.toml",
              cliInstalled: true,
              state: "other_profile",
              detectedProfile: "远端开发版",
            },
          ],
          skills: [chineseSkill],
        },
      ],
    });

    setupHub({
      language: "en",
      snapshot,
      onInvoke: (channel) => {
        if (channel === hubChannels.status) return snapshot;
        if (channel === hubChannels.instructionPreview) {
          return {
            ok: true,
            target: snapshot.localInstructions![0],
            existingManaged: "- Edited",
            composedBody: "- Verify tests",
            resultingPreview: "Full file preview",
          };
        }
        return undefined;
      },
    });

    expect(await screen.findByRole("button", { name: "Linux-EN" })).toBeInTheDocument();
    // Single enabled remote host is already expanded: verify remote detectedProfile and custom skill fallback to slug
    expect(screen.getAllByText("custom-cn-skill").length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("button", { name: /Internal market/u }));
    expect(screen.getAllByText("custom-cn-skill").length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);

    // Verify Tab from closed <details><summary> lands on Cancel button rather than trapping on hidden <pre>
    fireEvent.click(screen.getByRole("tab", { name: /Global instructions/u }));
    fireEvent.click(screen.getByRole("button", { name: "Review drift… · Claude Code" }));
    const dialog = await screen.findByRole("dialog", { name: "Overwrite the edited managed block for Claude Code?" });
    const summary = dialog.querySelector("summary") as HTMLElement;
    expect(summary).toBeTruthy();
    summary.focus();
    expect(summary).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(document.body.textContent).not.toMatch(/\p{Script=Han}/u);
  });
});

describe("AgentAccessSettingsPage (Phase A & B: relay auto-heal UI, Antigravity, MCP diagnostics, Custom MCP catalog)", () => {
  it("distinguishes enabled-but-idle remote relay from disabled sharing, supports reconnect, refreshRemotes, and live MCP diagnostics", async () => {
    const idleEnabledHost = remoteHost({
      hostId: "host-187",
      hostName: "test-192.0.2.18",
      targetKey: "192.0.2.18:22:root",
      connected: true,
      enabled: true,
      relayState: "disabled",
    });

    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({ remoteHosts: [idleEnabledHost] }),
      on: {
        [hubChannels.remoteReconnect]: (_input, hub) =>
          hub.set({
            ...hub.get(),
            remoteHosts: hub.get().remoteHosts?.map((host) =>
              host.hostId === "host-187" ? { ...host, relayState: "connected" } : host,
            ),
          }),
        [hubChannels.mcpDiagnose]: () => ({
          ok: true,
          checkedAt: "2026-12-16T12:00:00Z",
          localSocketReady: true,
          localSocketPath: "/tmp/moshi-d-501/mcp-local.sock",
          hostedUrl: "http://127.0.0.1:45555/mcp",
          tools: [
            { name: "kb_index", description: "List knowledge base entries", writeAction: false },
            { name: "kb_propose_entry", description: "Propose a draft lesson", writeAction: true },
          ],
          remotes: [
            {
              hostId: "host-187",
              hostName: "test-192.0.2.18",
              enabled: true,
              connected: true,
              relayState: "connected",
              latencyMs: 18,
              toolCount: 6,
            },
          ],
        }),
      },
    });

    const matrix = await screen.findByRole("table", { name: "主机总览" });
    expect(within(matrix).getByText("已开启 · 待连中继")).toBeInTheDocument();
    expect(within(matrix).queryByText("未开启共享")).not.toBeInTheDocument();

    // Quick reconnect from HostOverviewMatrix invokes remoteReconnect
    fireEvent.click(within(matrix).getByRole("button", { name: "重连中继 · test-192.0.2.18" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteReconnect, { hostId: "host-187" }));
    expect(await within(matrix).findByText("中继已连通")).toBeInTheDocument();

    // Refresh button requests refreshRemotes: true
    fireEvent.click(await ready("刷新状态"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.status, { refreshRemotes: true }));

    // Live MCP diagnostics card displays tools and remote relay latency
    fireEvent.click(await ready("MCP 诊断"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.mcpDiagnose));
    expect(await screen.findByText("ELO MCP 实时诊断")).toBeInTheDocument();
    expect(screen.getByText("kb_index")).toBeInTheDocument();
    expect(screen.getByText("kb_propose_entry")).toBeInTheDocument();
    expect(screen.getByText("18 ms")).toBeInTheDocument();
    expect(screen.getByText("6 个工具")).toBeInTheDocument();
  });

  it("supports Antigravity (agy) across Host Overview 3/3 counts, local MCP, Skills placements, and Global Instructions tabs", async () => {
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        mcpTargets: [
          {
            targetId: "claude:default",
            client: "claude",
            isDefaultAccount: true,
            accountLabel: "系统默认",
            configPath: "/Users/alice/.claude.json",
            cliInstalled: true,
            state: "installed",
          },
          {
            targetId: "codex:default",
            client: "codex",
            isDefaultAccount: true,
            accountLabel: "系统默认",
            configPath: "/Users/alice/.codex/config.toml",
            cliInstalled: true,
            state: "installed",
          },
          {
            targetId: "agy:default",
            client: "agy",
            isDefaultAccount: true,
            accountLabel: "系统默认",
            configPath: "/Users/alice/.gemini/config/mcp_config.json",
            cliInstalled: true,
            state: "installed",
          },
        ],
        instructions: instructionsConfig({ common: "- Global rule" }),
        localInstructions: [
          instruction({ targetId: "local:claude:default", client: "claude", state: "installed" }),
          instruction({ targetId: "local:codex:default", client: "codex", state: "installed" }),
          instruction({
            targetId: "local:agy:default",
            client: "agy",
            state: "not_installed",
            filePath: "/Users/alice/.gemini/config/GEMINI.md",
          }),
        ],
      }),
      on: {
        [hubChannels.instructionsSave]: (input, hub) => {
          const req = input as InstructionsSaveRequest;
          return hub.set({
            ...hub.get(),
            instructions: instructionsConfig({
              placement: req.placement,
              common: req.common,
              byClient: req.byClient ?? {},
              byHost: req.byHost ?? {},
              ...(req.byHostClient ? { byHostClient: req.byHostClient } : {}),
            }),
          });
        },
      },
    });

    const matrix = await screen.findByRole("table", { name: "主机总览" });
    expect(within(matrix).getByText("3/3")).toBeInTheDocument();
    expect(within(matrix).getByText("2/3")).toBeInTheDocument();

    // Skill placement includes Antigravity symlink path (in Skills tab -> Internal market)
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("button", { name: /内部市场/u }));
    fireEvent.click(screen.getByRole("button", { name: "查经验" }));
    expect(screen.getByText(/~\/\.gemini\/config\/skills\/kb-lookup/u)).toBeInTheDocument();

    // Global Instructions includes Antigravity tab and GEMINI.md description (in Global instructions tab)
    fireEvent.click(screen.getByRole("tab", { name: /全局指令/u }));
    const section = screen.getByRole("region", { name: "全局指令" });
    expect(section).toHaveTextContent("~/.gemini/config/GEMINI.md");
    fireEvent.change(within(section).getByRole("combobox", { name: "作用域" }), { target: { value: "global" } });
    const cliGroup = within(section).getByRole("radiogroup", { name: "对象" });
    fireEvent.click(within(cliGroup).getByRole("radio", { name: "Antigravity" }));
    const agyEditor = within(section).getByRole("textbox", { name: "全局（所有主机） · Antigravity" });
    fireEvent.change(agyEditor, { target: { value: "- AGY specific rule" } });
    fireEvent.click(within(section).getByRole("button", { name: "保存配置" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.instructionsSave, {
      placement: "bottom",
      common: "- Global rule",
      byClient: { agy: "- AGY specific rule" },
      byHost: {},
    }));
  });

  it("manages third-party Custom MCP catalog: add with Keychain secrets, reject reserved moshi, sync, delete, and zero Han in EN", async () => {
    let catalog: CustomMcpCatalogSnapshot = {
      servers: [
        {
          id: "srv-existing",
          name: "playwright",
          displayName: "Playwright",
          description: "Browser automation",
          enabled: true,
          transport: "stdio" as const,
          command: "npx",
          args: ["-y", "@playwright/mcp"],
          secretEnvKeys: ["PW_TOKEN"],
          scope: "global" as const,
          clients: ["claude", "codex", "agy"] as const,
          toolPolicy: "read_only" as const,
          updatedAt: "2026-12-16T12:00:00Z",
        },
      ],
      targets: [
        {
          serverId: "srv-existing",
          hostId: "local",
          hostName: "本机 Mac",
          client: "agy" as const,
          configPath: "/Users/alice/.gemini/config/mcp_config.json",
          state: "conflict" as const,
          detail: "Existing unmanaged entry",
        },
      ],
    };

    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        remoteHosts: [remoteHost()],
        customMcpCatalog: catalog,
      }),
      on: {
        [hubChannels.customMcpSave]: (input) => {
          const req = input as { name: string; displayName?: string; transport: "stdio" | "http"; command?: string; secretEnvValues?: Record<string, string> };
          const nextServer = {
            id: "srv-new",
            name: req.name,
            displayName: req.displayName || req.name,
            enabled: true,
            transport: req.transport,
            command: req.command,
            secretEnvKeys: Object.keys(req.secretEnvValues ?? {}).filter((k) => Boolean(req.secretEnvValues?.[k])),
            scope: "global" as const,
            clients: ["claude", "codex", "agy"] as const,
            toolPolicy: "read_only" as const,
            updatedAt: "2026-12-16T12:05:00Z",
          };
          catalog = { ...catalog, servers: [...catalog.servers, nextServer] };
          return { ok: true, server: nextServer, catalog };
        },
        [hubChannels.customMcpSync]: () => {
          catalog = {
            ...catalog,
            targets: catalog.targets.map((t) => ({ ...t, state: "installed" as const })),
          };
          return { ok: true, catalog, syncedCount: 1, failedCount: 0 };
        },
        [hubChannels.customMcpDelete]: (input) => {
          const req = input as { id: string };
          catalog = {
            servers: catalog.servers.filter((s) => s.id !== req.id),
            targets: catalog.targets.filter((t) => t.serverId !== req.id),
          };
          return { ok: true, catalog };
        },
      },
    });

    const section = await screen.findByRole("region", { name: "第三方 MCP 服务" });
    expect(within(section).getByText("Playwright")).toBeInTheDocument();
    expect(within(section).getByText("1 个钥匙串密钥")).toBeInTheDocument();

    // Expand target list and force-overwrite conflict target (requires explicit scoped confirmation with client!)
    fireEvent.click(within(section).getByRole("button", { name: "Playwright" }));
    fireEvent.click(within(section).getByRole("button", { name: "强制覆盖 · playwright · 本机 Mac · Antigravity" }));
    const forceDialog = screen.getByRole("alertdialog", { name: "覆盖「本机 Mac」上 Antigravity 的「Playwright」配置？" });
    fireEvent.click(within(forceDialog).getByRole("button", { name: "确认覆盖" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.customMcpSync, {
      serverId: "srv-existing",
      hostId: "local",
      client: "agy",
      force: true,
    }));

    // Add MCP: rejects reserved name "moshi", then saves valid server with Keychain secret
    fireEvent.click(await ready("添加 MCP"));
    const modal = screen.getByRole("dialog", { name: "添加第三方 MCP 服务" });
    fireEvent.change(within(modal).getByPlaceholderText("context7"), { target: { value: "moshi" } });
    fireEvent.change(within(modal).getByPlaceholderText("npx"), { target: { value: "npx" } });
    fireEvent.click(within(modal).getByRole("button", { name: "保存" }));
    expect(within(modal).getByRole("alert")).toHaveTextContent(/moshi 为 ELO 内置保留名/u);

    fireEvent.change(within(modal).getByPlaceholderText("context7"), { target: { value: "context7" } });
    fireEvent.click(within(modal).getByRole("button", { name: "新增密钥项" }));
    fireEvent.change(within(modal).getByPlaceholderText("键名（例如 API_KEY 或 Authorization）"), { target: { value: "CONTEXT7_KEY" } });
    fireEvent.change(within(modal).getByPlaceholderText("密钥值（输入以新增或覆盖）"), { target: { value: "sk-secret-123" } });
    fireEvent.click(within(modal).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.customMcpSave, expect.objectContaining({
      name: "context7",
      transport: "stdio",
      command: "npx",
      secretEnvValues: { CONTEXT7_KEY: "sk-secret-123" },
      clients: ["claude", "codex", "agy"],
    })));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Delete server with uninstallTargets: true
    fireEvent.click(await ready("删除 · playwright"));
    const delDialog = screen.getByRole("alertdialog", { name: "删除第三方 MCP「Playwright」？" });
    fireEvent.click(within(delDialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.customMcpDelete, {
      id: "srv-existing",
      uninstallTargets: true,
    }));

    // Verify English mode has zero Han characters across Custom MCP section, modal, and diagnostics
    cleanup();
    setupDistribution({
      language: "en",
      snapshot: makeSnapshot({
        remoteHosts: [remoteHost({ enabled: true, relayState: "disabled" })],
        customMcpCatalog: {
          servers: [
            {
              id: "srv-en",
              name: "github",
              displayName: "GitHub MCP",
              enabled: true,
              transport: "http",
              url: "https://mcp.github.example/mcp",
              secretHeaderKeys: ["Authorization"],
              scope: "local",
              clients: ["claude", "codex", "agy"],
              toolPolicy: "approve_writes",
              updatedAt: "2026-12-16T12:00:00Z",
            },
          ],
          targets: [
            {
              serverId: "srv-en",
              hostId: "local",
              hostName: "This Mac",
              client: "agy",
              configPath: "/Users/alice/.gemini/config/mcp_config.json",
              state: "installed",
            },
          ],
        },
      }),
      on: {
        [hubChannels.mcpDiagnose]: () => ({
          ok: true,
          checkedAt: "2026-12-16T12:00:00Z",
          localSocketReady: true,
          localSocketPath: "/tmp/moshi-d-501/mcp-local.sock",
          tools: [{ name: "kb_index", description: "Read index" }],
          remotes: [],
        }),
      },
    });
    expect(await screen.findByText("Third-party MCP servers")).toBeInTheDocument();
    expect(screen.getAllByText("Enabled · Relay idle")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "MCP diagnostics" }));
    await screen.findByText("ELO MCP live diagnostics");
    fireEvent.click(screen.getByRole("button", { name: "Edit · github" }));
    expect(screen.getByRole("dialog", { name: "Edit MCP · GitHub MCP" })).toBeInTheDocument();
    expectNoHan();
  });

  it("runs the central Skills Hub workflow: scan all hosts, adopt Claude/Codex/AGY/remote skills, pull upstream & remote updates, distribute, and zero Han in EN", async () => {
    const managedUpstream = {
      originHostId: "local",
      originHostName: "本机 Mac",
      originClient: "claude-plugin" as const,
      originPath: "/Users/alice/.claude/plugins/cache/cc-skills-marketplace/finish-mr/1.4.1/skills/finish-mr",
      marketplace: "cc-skills-marketplace",
      pluginId: "finish-mr@cc-skills-marketplace",
      version: "1.4.1",
      upstreamUpdateAvailable: true,
      latestUpstreamVersion: "1.5.0",
    };
    const managedSkill: LocalSkillAssetStatus = {
      slug: "finish-mr",
      name: "Finish MR",
      nameEn: "Finish MR",
      description: "Automate MR review and merge.",
      descriptionEn: "Automate MR review and merge.",
      source: { kind: "managed", upstream: managedUpstream },
      requiresTools: [],
      remoteSupported: true,
      state: "installed",
      needsWritePermission: false,
      placements: [
        { agent: "canonical", path: "/Users/alice/.agents/skills/finish-mr", mode: "canonical", ok: true },
        { agent: "claude", path: "/Users/alice/.claude/skills/finish-mr", mode: "symlink", ok: true },
        { agent: "agy", path: "/Users/alice/.gemini/config/skills/finish-mr", mode: "symlink", ok: true },
      ],
      scope: "global",
      upstream: managedUpstream,
    };
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        skills: [managedSkill],
        remoteHosts: [
          remoteHost({
            hostId: "host-187",
            hostName: "test-187",
            skills: [{ ...managedSkill, state: "modified" }],
          }),
        ],
        discoveredSkills: [
          {
            candidateId: "host-187:codex:/root/.codex/skills/wechat-pub",
            slug: "wechat-pub",
            name: "WeChat Publisher",
            description: "Publish posts from Codex.",
            hostId: "host-187",
            hostName: "test-187",
            originClient: "codex",
            originPath: "/root/.codex/skills/wechat-pub",
            digest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
            previewSnippet: "# WeChat Publisher\nPublish markdown to WeChat.",
            files: ["SKILL.md", "scripts/publish.mjs"],
            excludedSensitiveFiles: [".env"],
            alreadyManaged: false,
          },
        ],
      }),
      on: {
        [hubChannels.skillsScan]: (_input, hub) => hub.set(hub.get()),
        [hubChannels.skillManagedCheckUpdates]: (_input, hub) => hub.set(hub.get()),
        [hubChannels.skillAdopt]: (_input, hub) => hub.set({ ...hub.get(), discoveredSkills: [] }),
        [hubChannels.skillManagedPull]: (_input, hub) => hub.set(hub.get()),
        [hubChannels.skillDistribute]: (_input, hub) => ({ ...hub.set(hub.get()), syncedCount: 2, failedCount: 0 }),
        [hubChannels.skillManagedUpdateConfig]: (_input, hub) => hub.set(hub.get()),
        [hubChannels.skillManagedDelete]: (_input, hub) => hub.set({ ...hub.get(), skills: [] }),
        [hubChannels.skillMarketplaceSave]: (input, hub) => {
          const req = input as { name: string; kind: "github" | "directory" | "skills.sh"; source: string; enabled: boolean };
          const next = { id: req.name, ...req };
          const list = [...(hub.get().skillMarketplaces ?? []), next];
          return { ...hub.set({ ...hub.get(), skillMarketplaces: list }), marketplace: next, marketplaces: list };
        },
      },
    });

    fireEvent.click(await screen.findByRole("tab", { name: /Skills/u }));
    expect(screen.getByRole("heading", { name: "Skills 市场" })).toBeInTheDocument();
    expect(screen.getByText("可更新 → v1.5.0")).toBeInTheDocument();
    expect(screen.getByText("WeChat Publisher")).toBeInTheDocument();
    // On 本机 Mac, WeChat Publisher (from test-187) is dimmed in the uninstalled section!
    expect(screen.getByText("WeChat Publisher").closest("li")).toHaveAttribute("data-dimmed", "true");

    // Scan hosts & check marketplace updates
    fireEvent.click(screen.getByRole("button", { name: "扫描主机" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillsScan, { includeRemotes: true }));
    fireEvent.click(await ready("检查市场更新"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillManagedCheckUpdates, { refreshMarketplaces: true }));

    // Add a custom local directory Marketplace via + 添加 Market modal
    fireEvent.click(await ready("+ 添加 Market"));
    const addMkDialog = screen.getByRole("dialog", { name: "添加本地 Skill Market" });
    fireEvent.change(within(addMkDialog).getByPlaceholderText("team-internal-skills"), { target: { value: "my-market" } });
    fireEvent.change(within(addMkDialog).getByPlaceholderText("~/github/my-skills"), { target: { value: "~/github/my-skills" } });
    fireEvent.click(within(addMkDialog).getByRole("button", { name: "添加市场" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillMarketplaceSave, {
      name: "my-market",
      kind: "directory",
      source: "~/github/my-skills",
      enabled: true,
    }));

    // Pull upstream marketplace update
    fireEvent.click(await ready("拉取新版 · Finish MR"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillManagedPull, { slug: "finish-mr", from: "upstream" }));

    // Click test-187 row in Host Overview -> Skills market switches to test-187 perspective!
    const matrix = screen.getByRole("table", { name: "主机总览" });
    const remoteRow = within(matrix).getAllByRole("row")[2]!;
    fireEvent.click(remoteRow);
    expect(remoteRow).toHaveAttribute("data-selected", "true");
    // Now WeChat Publisher is installed on test-187 (not dimmed!), and Finish MR is modified on test-187
    expect(screen.getByText("WeChat Publisher").closest("li")).not.toHaveAttribute("data-dimmed");
    fireEvent.click(await ready("拉回并同步其他主机 · Finish MR · test-187"));
    const pullDialog = screen.getByRole("alertdialog", { name: "从「test-187」拉取「Finish MR」到中心库？" });
    fireEvent.click(within(pullDialog).getByRole("button", { name: "确认拉回中心库" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillManagedPull, {
      slug: "finish-mr",
      from: "host-187",
      confirmRemote: true,
    }));

    // Adopt discovered Codex skill on test-187 into center hub with file inventory & safe defaults
    fireEvent.click(await ready("收入中心库 · wechat-pub"));
    const adoptDialog = screen.getByRole("dialog", { name: "安装并收录「WeChat Publisher」？" });
    expect(adoptDialog).toHaveTextContent("Publish markdown to WeChat.");
    expect(adoptDialog).toHaveTextContent("scripts/publish.mjs");
    expect(adoptDialog).toHaveTextContent(".env");
    fireEvent.click(within(adoptDialog).getByRole("button", { name: "确认收录" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillAdopt, expect.objectContaining({
      hostId: "host-187",
      originClient: "codex",
      slug: "wechat-pub",
      scope: "local",
      confirmRemote: true,
      syncAfterAdopt: false,
    })));

    // Distribute to all hosts & delete managed skill (defaults to uninstallTargets: false)
    fireEvent.click(await ready("同步到全部主机 · Finish MR"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillDistribute, { slug: "finish-mr" }));
    fireEvent.click(await ready("取消纳管 · Finish MR"));
    const delDialog = screen.getByRole("alertdialog", { name: "从中心库移除「Finish MR」？" });
    fireEvent.click(within(delDialog).getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillManagedDelete, {
      slug: "finish-mr",
      uninstallTargets: false,
    }));

    // Verify EN mode has zero Han across Skills Marketplace tab (even with Chinese discovered metadata!) + Adopt & Manage Markets modals
    cleanup();
    setupDistribution({
      language: "en",
      snapshot: makeSnapshot({
        skills: [managedSkill],
        skillMarketplaces: [
          { id: "cc-skills", name: "cc-skills", kind: "directory", source: "/Users/alice/cc-skills", enabled: true, discovered: true },
        ],
        remoteHosts: [remoteHost({ hostId: "host-187", hostName: "test-187", skills: [{ ...managedSkill, state: "modified" }] })],
        discoveredSkills: [
          {
            candidateId: "local:agy:/Users/alice/.gemini/config/skills/route",
            slug: "route",
            name: "中文路由插件",
            description: "这是一段中文描述，英文模式下不能泄漏。",
            hostId: "local",
            hostName: "This Mac",
            originClient: "agy-plugin",
            originPath: "/Users/alice/.gemini/config/plugins/agent-router/skills/route",
            digest: "1111222233334444111122223333444411112222333344441111222233334444",
            previewSnippet: "# 中文预览内容",
            files: ["SKILL.md"],
            alreadyManaged: false,
          },
        ],
      }),
    });
    fireEvent.click(await screen.findByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("button", { name: "Finish MR" }));
    expectNoHan();
    fireEvent.click(screen.getByRole("button", { name: "Adopt into hub · route" }));
    expect(screen.getByRole("dialog", { name: "Adopt “route” into the hub?" })).toBeInTheDocument();
    expectNoHan();
    fireEvent.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Cancel" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Markets (1)" }));
    expect(screen.getByRole("dialog", { name: "Manage Skill Markets" })).toBeInTheDocument();
    expectNoHan();
  });

  it("enforces review regression guards: instructions scope & draft preservation, secret reuse confirmation, disabledTools client check, remote upstream pull confirmation, remote unchecked view, and provisioning scope", async () => {
    const localOnlyManagedSkill: LocalSkillAssetStatus = {
      slug: "private-local-skill",
      name: "Private Local Skill",
      nameEn: "Private Local Skill",
      description: "Stays on this Mac only.",
      descriptionEn: "Stays on this Mac only.",
      source: {
        kind: "managed",
        upstream: {
          originHostId: "host-187",
          originHostName: "test-187",
          originClient: "codex",
          originPath: "/root/.codex/skills/private-local-skill",
          upstreamUpdateAvailable: true,
          latestUpstreamVersion: "2.0.0",
        },
      },
      requiresTools: [],
      remoteSupported: true,
      state: "installed",
      needsWritePermission: false,
      placements: [{ agent: "canonical", path: "/Users/alice/.agents/skills/private-local-skill", mode: "canonical", ok: true }],
      scope: "local",
    };

    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({
        instructions: instructionsConfig({ common: "- Global base" }),
        localInstructions: [instruction({ targetId: "local:claude:default", client: "claude", state: "installed" })],
        skills: [localOnlyManagedSkill],
        remoteHosts: [
          remoteHost({
            hostId: "host-187",
            hostName: "test-187",
            connected: true,
            // Intentionally undefined to verify explicit unchecked rendering without local path leakage.
            skills: undefined,
            instructions: [remoteInstruction("claude", "installed", { hostId: "host-187", targetId: "remote:host-187:claude" })],
          }),
        ],
        customMcpCatalog: {
          servers: [
            {
              id: "srv-http",
              name: "remote-api",
              displayName: "Remote API",
              enabled: true,
              transport: "http",
              url: "https://api-old.example.com/mcp?token=secret123",
              secretHeaderKeys: ["Authorization"],
              scope: "local",
              clients: ["claude", "codex"],
              toolPolicy: "full",
              updatedAt: "2026-12-17T00:00:00Z",
            },
          ],
          targets: [],
        },
      }),
      on: {
        [hubChannels.customMcpSave]: (_input, hub) => ({ ok: true, catalog: hub.get().customMcpCatalog! }),
        [hubChannels.skillManagedPull]: (_input, hub) => hub.set(hub.get()),
        [hubChannels.remoteProvisionPlan]: () => ({
          ok: true,
          hostId: "host-187",
          hostName: "test-187",
          targetKey: "10.0.0.187:22:root",
          connected: true,
          sharingEnabled: true,
          relayState: "connected",
          mcpTargets: [],
          skills: [{ ...localOnlyManagedSkill, state: "not_installed" }],
          instructions: [],
          hasInstructionsContent: false,
        }),
        [hubChannels.mcpDiagnose]: () => ({
          ok: false,
          checkedAt: "2026-12-17T00:00:00Z",
          localSocketReady: true,
          localSocketPath: "/tmp/moshi.sock",
          shimReady: false,
          shimError: "shim binary missing",
          tools: [],
          toolsError: "tool probe timed out",
          remotes: [
            {
              hostId: "host-187",
              hostName: "test-187",
              enabled: true,
              connected: true,
              relayState: "connected",
              error: "ping degraded",
            },
          ],
        }),
      },
    });

    // P1-02: Endpoint summary redacts query secrets.
    expect(await screen.findByText(/https:\/\/api-old\.example\.com\/mcp\?…/u)).toBeInTheDocument();
    expect(screen.queryByText(/secret123/u)).not.toBeInTheDocument();

    // P1-01 + P1-06: Editing HTTP origin with retained secret blocks until confirmReuseSecrets checked, and disabledTools + Claude is rejected.
    fireEvent.click(screen.getByRole("button", { name: "编辑 · remote-api" }));
    const editModal = screen.getByRole("dialog", { name: "编辑 MCP · Remote API" });
    fireEvent.change(within(editModal).getByPlaceholderText("https://mcp.example.com/mcp"), {
      target: { value: "https://api-new.example.com/mcp" },
    });
    fireEvent.click(within(editModal).getByRole("button", { name: "保存" }));
    expect(within(editModal).getByRole("alert")).toHaveTextContent(/复用已有密钥/u);
    fireEvent.click(within(editModal).getByRole("checkbox", { name: /目标地址或启动命令已变更/u }));
    fireEvent.change(within(editModal).getByPlaceholderText("例如：delete_repo, force_push"), { target: { value: "drop_db" } });
    fireEvent.click(within(editModal).getByRole("button", { name: "保存" }));
    expect(within(editModal).getByRole("alert")).toHaveTextContent(/Claude Code 不支持/u);
    fireEvent.click(within(editModal).getByRole("checkbox", { name: "Claude Code" }));
    fireEvent.click(within(editModal).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.customMcpSave, expect.objectContaining({
      id: "srv-http",
      url: "https://api-new.example.com/mcp",
      toolPolicy: "full",
      disabledTools: ["drop_db"],
      confirmReuseSecrets: true,
    })));

    // P2-14: Diagnostics displays shimError, toolsError, and remote error explicitly.
    fireEvent.click(await ready("MCP 诊断"));
    expect(await screen.findByText("shim binary missing")).toBeInTheDocument();
    expect(screen.getByText("tool probe timed out")).toBeInTheDocument();
    expect(screen.getByText("ping degraded")).toBeInTheDocument();

    // P2-04: Remote upstream pull opens confirmation dialog and sends from: "upstream", confirmRemote: true.
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(await ready("拉取新版 · Private Local Skill"));
    const upstreamDialog = screen.getByRole("alertdialog", { name: "从「test-187」拉取「Private Local Skill」到中心库？" });
    fireEvent.click(within(upstreamDialog).getByRole("button", { name: "确认拉回中心库" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.skillManagedPull, {
      slug: "private-local-skill",
      from: "upstream",
      confirmRemote: true,
    }));

    // P1-10 + P2-12: Select remote host test-187 -> Skills shows explicit "未检查" and NEVER leaks /Users/alice local path;
    // opening Instructions initializes to host-187 (NOT "global"), and switching tabs preserves unsaved drafts!
    const matrix = screen.getByRole("table", { name: "主机总览" });
    fireEvent.click(within(matrix).getAllByRole("row")[2]!);
    expect(screen.getByText(/尚未检查「test-187」/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Private Local Skill" }));
    expect(screen.queryByText(/\/Users\/alice\/\.agents/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /全局指令/u }));
    const instSection = await screen.findByRole("region", { name: "全局指令" });
    expect(within(instSection).getByRole("combobox", { name: "作用域" })).toHaveValue("host-187");
    const hostEditor = within(instSection).getByRole("textbox", { name: "test-187 · 通用" });
    fireEvent.change(hostEditor, { target: { value: "- Unsaved draft on 187" } });
    // Switch away to Skills and return -> draft MUST survive!
    fireEvent.click(screen.getByRole("tab", { name: /Skills/u }));
    fireEvent.click(screen.getByRole("tab", { name: /全局指令/u }));
    const instSectionAfter = await screen.findByRole("region", { name: "全局指令" });
    expect(within(instSectionAfter).getByRole("textbox", { name: "test-187 · 通用" })).toHaveValue("- Unsaved draft on 187");
    // Revert asks confirmation before discarding.
    fireEvent.click(within(instSectionAfter).getByRole("button", { name: "还原" }));
    const revertDialog = screen.getByRole("alertdialog", { name: "放弃未保存的指令修改？" });
    fireEvent.click(within(revertDialog).getByRole("button", { name: "放弃修改" }));
    expect(within(instSectionAfter).getByRole("textbox", { name: "test-187 · 通用" })).toHaveValue("");

    // P1-07: RemoteProvisionModal excludes local-only managed skill from provisioning items.
    fireEvent.click(within(matrix).getByRole("button", { name: /装配主机/u }));
    const provDialog = await screen.findByRole("dialog");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteProvisionPlan, { hostId: "host-187" }));
    expect(within(provDialog).queryByText("Private Local Skill")).not.toBeInTheDocument();
  });

  it("offers reconnect for an enabled host in upgrade_required and marks an enabled-but-errored relay actionable in RemoteProvisionModal", async () => {
    const host = remoteHost({
      hostId: "host-228",
      hostName: "228",
      targetKey: "192.0.2.24:22:root",
      enabled: true,
      connected: true,
      relayState: "upgrade_required",
    });
    const plan: RemoteProvisionPlan = {
      ok: true,
      hostId: host.hostId,
      hostName: host.hostName,
      targetKey: host.targetKey,
      connected: true,
      probe: host.probe,
      sharingEnabled: true,
      relayState: "error",
      mcpTargets: [],
      skills: [],
      instructions: [],
      hasInstructionsContent: false,
    };
    const { invoke } = setupDistribution({
      snapshot: makeSnapshot({ remoteHosts: [host] }),
      on: {
        [hubChannels.remoteReconnect]: (_input, hub) => patchHost(hub, (current) => ({ ...current, relayState: "connected" })),
        [hubChannels.remoteProvisionPlan]: () => plan,
      },
    });

    const matrix = await screen.findByRole("table", { name: "主机总览" });
    const reconnectBtn = within(matrix).getByRole("button", { name: "重连中继 · 228" });
    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteReconnect, { hostId: "host-228" }));

    fireEvent.click(within(matrix).getByRole("button", { name: "装配主机… · 228" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hubChannels.remoteProvisionPlan, { hostId: "host-228" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "下一步：查看差异" }));
    // Relay is enabled but in error state -> must be checked & actionable (not skipped as done).
    const relayCheckbox = within(dialog).getByRole("checkbox", { name: "开启知识库共享" });
    expect(relayCheckbox).toBeChecked();
  });
});

