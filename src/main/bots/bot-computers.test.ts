import { describe, expect, it, vi } from "vitest";
import type { AgentDetection } from "../../shared/agent-launch-defaults";
import type { BotRecord } from "../../shared/bot-contracts";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { CoreDatabase } from "../core/database";
import { serializeRemoteArgv } from "../providers/ccmux/ssh-runner";
import { BotComputers, BotComputerStore } from "./bot-computers";

const host = (id: string, patch: Partial<HostRecord> = {}): HostRecord => ({ id, displayName: id.toUpperCase(), address: `${id}.lan`, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "", ...patch });
const bot = (patch: Partial<BotRecord> = {}): BotRecord => ({ id: "b1", name: "小狐", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "", createdAt: "", updatedAt: "", ...patch });

function world(options: { bots?: BotRecord[]; detect?: (hostId: string) => AgentDetection } = {}) {
  const core = new CoreDatabase(":memory:");
  const store = new BotComputerStore(core);
  const hosts = [host("gpu"), host("build"), host("mac", { address: "127.0.0.1" })];
  const bots = options.bots ?? [bot()];
  const run = vi.fn(async (_host: HostRecord, _argv: readonly string[]) => ({ stdout: "/home/dev/.moshi/bot-workspaces/chat-1\n", stderr: "", exitCode: 0 }));
  const detect = vi.fn(async (hostId: string, _refresh?: boolean) => options.detect?.(hostId) ?? { hostId, installed: ["claude", "gemini"], checkedAt: "" } as AgentDetection);
  const computers = new BotComputers({
    store, bot: (id) => bots.find((entry) => entry.id === id), bots: () => bots, hosts: () => hosts,
    runsHere: (candidate) => candidate.address === "127.0.0.1",
    runner: { run }, detect,
    backends: () => [
      { id: "claude", label: "Claude", capabilities: { locations: ["local", "ssh"] } },
      { id: "gemini", label: "Gemini", capabilities: { locations: ["local", "ssh"] } },
      { id: "deepseek", label: "DeepSeek", capabilities: { locations: ["local"] } },
    ],
  });
  return { store, computers, run, detect, bots };
}

const temp = { kind: "temp" as const, hostId: coreHostId, path: "/Users/me/Moshi/工作区/chat" };
const project = (hostId: string) => ({ kind: "project" as const, hostId, path: "/srv/app" });

describe("a Bot's computer", () => {
  it("follows the workspace until one is picked, then works there: in the project when it is on that computer, else in its own workspace", () => {
    const t = world();
    const b = t.bots[0]!;
    expect(t.computers.place(b, temp)).toEqual({ hostId: coreHostId, own: false, label: "本机" });
    expect(t.computers.place(b, project("build"))).toEqual({ hostId: "build", own: false, label: "BUILD" });
    t.computers.set(b.id, "gpu");
    expect(t.computers.place(b, temp)).toEqual({ hostId: "gpu", own: true, label: "GPU", pinned: true });
    expect(t.computers.place(b, project("gpu"))).toEqual({ hostId: "gpu", own: false, label: "GPU", pinned: true });
    expect(t.computers.place(b, project("build"))).toEqual({ hostId: "gpu", own: true, label: "GPU", pinned: true });
    t.computers.set(b.id, coreHostId);
    expect(t.computers.place(b, temp)).toEqual({ hostId: coreHostId, own: false, label: "本机", pinned: true });
    expect(t.computers.place(b, project("build"))).toEqual({ hostId: coreHostId, own: true, label: "本机", pinned: true });
    t.computers.set(b.id, null);
    expect(t.computers.pinned(b.id)).toBeUndefined();
  });

  it("runs a host record that is this Mac here, never over ssh", () => {
    const t = world();
    t.computers.set("b1", "mac");
    expect(t.computers.place(t.bots[0]!, temp)).toEqual({ hostId: coreHostId, own: false, label: "本机", pinned: true });
    // A project on a host record that is this Mac runs here, in the project, not over ssh.
    expect(t.computers.place(t.bots[0]!, project("mac"))).toEqual({ hostId: coreHostId, own: false, label: "本机", pinned: true });
    t.computers.set("b1", coreHostId);
    expect(t.computers.place(t.bots[0]!, project("mac"))).toEqual({ hostId: coreHostId, own: false, label: "本机", pinned: true });
    // Unpinned Bots keep working as before.
    t.computers.set("b1", null);
    expect(t.computers.place(t.bots[0]!, project("mac"))).toEqual({ hostId: "mac", own: false, label: "MAC" });
  });

  it("checks the host again when work starts: removed or no longer allowed blocks instead of moving the work", () => {
    const allowed = bot({ hostIds: ["gpu"] });
    const t = world({ bots: [allowed] });
    expect(() => t.computers.set("b1", "build")).toThrow("不在 小狐 可以用的主机里");
    expect(() => t.computers.set("b1", "nowhere")).toThrow("找不到这台主机");
    expect(() => t.computers.set("missing", "gpu")).toThrow("Bot 不存在");
    t.computers.set("b1", "gpu");
    allowed.hostIds = ["build"];
    expect(t.computers.place(allowed, temp)).toEqual({ blocked: expect.stringContaining("不在它可以用的主机里") });
    t.store.set("b1", "gone");
    expect(t.computers.place(allowed, temp)).toEqual({ blocked: expect.stringContaining("已经不在主机列表里") });
  });

  it("refuses a host for an Agent that runs only on this Mac", () => {
    const t = world({ bots: [bot({ defaultAgent: "deepseek" })] });
    expect(() => t.computers.set("b1", "gpu")).toThrow("DeepSeek 只能在这台 Mac 上运行");
    t.computers.set("b1", "mac");
    expect(t.computers.pinned("b1")).toBe("mac");
  });

  it("lists this Mac and the hosts the Bot may use, ready ones first, each other with why", async () => {
    const t = world({
      bots: [bot({ defaultAgent: "gemini" })],
      detect: (hostId) => hostId === "build" ? { hostId, installed: ["claude"], checkedAt: "" } : hostId === "gpu" ? { hostId, installed: [], checkedAt: "", error: "ssh: connect timed out" } : { hostId, installed: ["gemini"], checkedAt: "" },
    });
    const choices = await t.computers.choices("b1", true);
    expect(choices.agentLabel).toBe("Gemini");
    expect(choices.current).toBeNull();
    expect(choices.rows.map((row) => [row.hostId, row.group, row.blocked ?? "", row.isThisMac ?? false])).toEqual([
      [coreHostId, "ready", "", false],
      ["mac", "ready", "", true],
      ["gpu", "unavailable", "offline", false],
      ["build", "unavailable", "not-installed", false],
    ]);
    expect(choices.rows.find((row) => row.hostId === "build")?.hint).toBe("BUILD 上没有装 Gemini");
    expect(t.detect).toHaveBeenCalledWith("gpu", true);
    expect(t.detect).not.toHaveBeenCalledWith("mac", expect.anything());
  });

  it("makes a Bot's own workspace on a host with the conversation as an argument, never in the script", async () => {
    const t = world();
    expect(await t.computers.remoteWorkspace("gpu", "chat-1")).toBe("/home/dev/.moshi/bot-workspaces/chat-1");
    const argv = t.run.mock.calls[0]![1];
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv[2]).not.toContain("chat-1");
    expect(argv.slice(3)).toEqual(["sh", "chat-1"]);
    // Every word is quoted for the remote shell.
    expect(serializeRemoteArgv(argv)).toContain("'chat-1'");
    await expect(t.computers.remoteWorkspace("gpu", "chat-1; rm -rf ~")).rejects.toThrow("无效的对话");
    t.run.mockResolvedValueOnce({ stdout: "/tmp/elsewhere\n", stderr: "", exitCode: 0 });
    await expect(t.computers.remoteWorkspace("gpu", "chat-1")).rejects.toThrow("没能在 GPU 上建临时工作区");
  });

  it("tells whether a host has an Agent only when the check could tell", async () => {
    const t = world({ detect: (hostId) => hostId === "gpu" ? { hostId, installed: [], checkedAt: "", error: "offline" } : { hostId, installed: ["gemini"], checkedAt: "" } });
    expect(await t.computers.installed("build", "gemini")).toBe(true);
    expect(await t.computers.installed("build", "kimi")).toBe(false);
    expect(await t.computers.installed("gpu", "gemini")).toBeUndefined();
    t.computers.set("b1", "gpu");
    expect(t.computers.pins()).toEqual([{ botId: "b1", hostId: "gpu", label: "GPU" }]);
  });
});

it("supplies English catalogue copy while preserving primary labels and user names", async () => {
  const t = world({ detect: (hostId) => ({ hostId, installed: [], checkedAt: "", error: "offline" }) });
  const choices = await t.computers.choices("b1");
  expect(choices).toMatchObject({ agentLabel: "自动（Claude Code、Codex）", agentLabelEn: "Auto (Claude Code, Codex)" });
  expect(choices.rows[0]).toMatchObject({ label: "本机", labelEn: "This Mac" });
  expect(choices.rows.find((row) => row.hostId === "mac")).toMatchObject({ label: "MAC", hintEn: "This Mac: commands run locally" });
  expect(choices.rows.find((row) => row.hostId === "gpu")).toMatchObject({ label: "GPU", hintEn: "Cannot reach GPU to check installed Agents" });
});
