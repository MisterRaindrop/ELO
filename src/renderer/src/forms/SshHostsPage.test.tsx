// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord, HostSnapshot, Language, SessionProvider, SessionRecord } from "../../../shared/contracts";
import { hookChannels, type HostHookStatus } from "../../../shared/hook-contracts";
import { sshConfigChannels, type SshConfigRead } from "../../../shared/ssh-config";
import { defaultDisplaySettings } from "../display-settings";
import { SettingsWindow } from "./SettingsWindow";
import { SshHostsPage, draftFromSshConfig, savedHostFor, sshConfigEntryAddable, type SshHostsData } from "./SshHostsPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const host = (fields: Partial<HostRecord> & Pick<HostRecord, "id" | "displayName" | "address" | "username">): HostRecord => ({
  sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh",
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", ...fields,
});

const snapshot = (record: HostRecord, extra: Partial<HostSnapshot> = {}): HostSnapshot => ({ host: record, runtimeState: "online", sessions: [], ...extra });
const session = (provider: SessionProvider, id: string = provider): SessionRecord => ({ id, provider, hostId: "mac", remoteSessionId: id, runtimeState: "idle" });

const mac = host({ id: "mac", displayName: "本机", address: "localhost", username: "me", sessionKeeper: "daemon" });
const lab = host({ id: "lab", displayName: "host-a", address: "host-a.lab.example", username: "dev", authKind: "private-key", privateKeyPath: "/Users/me/.ssh/id_ed25519", preferredTransport: "mosh" });
const off = host({ id: "off", displayName: "test2", address: "test2.lab.example", username: "dev", autoConnect: false });

const config: SshConfigRead = {
  path: "~/.ssh/config",
  found: true,
  entries: [
    // Already saved as host-a (same address, port and user).
    { alias: "lab", hostName: "host-a.lab.example", user: "dev" },
    { alias: "bench-01", hostName: "bench-01.lab.example", user: "dev", identityFile: "/Users/me/.ssh/bench_key" },
    { alias: "gpu-box", hostName: "gpu-box.lab.example", port: 2200 },
    // A name the ssh runner refuses: offered, but not addable as it is.
    { alias: "odd+name", hostName: "10.0.0.7" },
  ],
  notes: [{ kind: "include-outside-home", detail: "/etc/ssh/ssh_config.d/*" }],
};

const healthyHooks: HostHookStatus = {
  hostId: "lab", scriptCurrent: true, tmuxSupported: true, installed: true,
  claude: { available: true, installedEvents: ["Stop"], complete: true, untrustedEvents: [] },
  codex: { available: true, installedEvents: [], complete: false, untrustedEvents: [] },
};

async function setup(overrides: Partial<SshHostsData> = {}, hosts: HostSnapshot[] = [snapshot(mac, { sessions: [session("moshi")] }), snapshot(lab, { sessions: [session("tmux"), session("ccmux")] }), snapshot(off, { runtimeState: "disconnected" })], language: Language = "zh-CN") {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === sshConfigChannels.read) return config;
    if (channel === hookChannels.status) return { ...healthyHooks, hostId: payload };
    if (channel === hookChannels.install) return { ...healthyHooks, hostId: payload, codex: { ...healthyHooks.codex, complete: true, installedEvents: ["Stop"] }, notes: ["Codex 下次启动时要信任钩子"] };
    return undefined;
  });
  const data: SshHostsData = {
    hosts,
    localUser: "me",
    onSave: vi.fn(async () => undefined),
    onDelete: vi.fn(),
    onConnect: vi.fn(async () => undefined),
    onDisconnect: vi.fn(async () => undefined),
    ...overrides,
  };
  const view = render(<SettingsWindow language={language} value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()} initialPage="hosts" hosts={data} invoke={invoke as never} />);
  await screen.findByRole("heading", { level: 1 });
  return { invoke, data, view };
}

const row = (name: string) => screen.getByRole("group", { name });

describe("设置 › SSH 主机", () => {
  it("lists each saved host with its status, target, keeper, transport, sessions and hook warnings", async () => {
    const { invoke } = await setup();
    expect(screen.getByRole("heading", { level: 1, name: "SSH 主机" })).toBeInTheDocument();
    expect(row("host-a")).toHaveTextContent("dev@host-a.lab.example:22 · id_ed25519");
    expect(within(row("host-a")).getByText("新会话：tmux")).toBeInTheDocument();
    expect(within(row("host-a")).getByText("mosh")).toBeInTheDocument();
    expect(within(row("host-a")).getByText("tmux 2")).toBeInTheDocument();
    expect(within(row("本机")).getByText("新会话：后台进程")).toBeInTheDocument();
    expect(row("本机")).toHaveTextContent("me@localhost:22");
    // Hook state is asked only of connected hosts.
    expect(await within(row("host-a")).findByText("Codex 钩子未装")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(hookChannels.status, "lab");
    expect(invoke).not.toHaveBeenCalledWith(hookChannels.status, "off");
    expect(row("test2").querySelector(".settings-dot--off")).not.toBeNull();
    expect(within(screen.getByRole("navigation", { name: "设置页面" })).getByRole("button", { name: /SSH 主机/ })).toHaveTextContent("3");
  });

  it.each([
    ["zh-CN", "新会话：后台进程", "新会话：tmux", "这台主机的新会话用这种方式保留，可在主机设置里修改。"],
    ["en", "New sessions: Background process", "New sessions: tmux", "How new sessions on this host are kept. Change it in the host's settings."],
  ] as const)("labels the new-session setting and explains it in %s, keeping legacy hosts on tmux", async (language, daemon, tmux, hint) => {
    await setup({}, undefined, language);
    const chip = within(row("本机")).getByText(daemon);
    expect(chip).toHaveClass("settings-chip--blue");
    expect(chip).toHaveAttribute("title", hint);
    const legacy = within(row("host-a")).getByText(tmux);
    expect(legacy).not.toHaveClass("settings-chip--blue");
    expect(legacy).toHaveAttribute("title", hint);
    expect(await within(row("host-a")).findByText(language === "en" ? "Codex hooks not installed" : "Codex 钩子未装")).toBeInTheDocument();
  });

  it.each([
    ["zh-CN", "后台进程 2 · tmux 2 · shell 1", "0 个会话"],
    ["en", "Background process 2 · tmux 2 · shell 1", "0 sessions"],
  ] as const)("counts each session's actual keeper in %s, including ccmux under tmux", async (language, counts, empty) => {
    const sessions = [session("moshi", "daemon-1"), session("moshi", "daemon-2"), session("tmux"), session("ccmux"), session("shell")];
    // The same records must give the same counts on either host setting, even offline.
    await setup({}, [snapshot(mac, { sessions }), snapshot(lab, { sessions, runtimeState: "offline" }), snapshot(off)], language);
    expect(within(row("本机")).getByText(counts)).toBeInTheDocument();
    expect(within(row("host-a")).getByText(counts)).toBeInTheDocument();
    expect(within(row("test2")).getByText(empty)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(language === "en" ? "Reading…" : "正在读取…")).toBeNull());
  });

  it("shows 13 tmux sessions and a plain shell on a daemon-configured host, omitting the empty daemon group", async () => {
    await setup({}, [snapshot(mac, { sessions: [...Array.from({ length: 13 }, (_, i) => session("tmux", `tmux-${i}`)), session("shell")] })]);
    expect(within(row("本机")).getByText("tmux 13 · shell 1")).toBeInTheDocument();
    expect(within(row("本机")).queryByText("14 个会话")).toBeNull();
    await waitFor(() => expect(screen.queryByText("正在读取…")).toBeNull());
  });

  it("offers the ~/.ssh/config entries not added yet and says what it did not read", async () => {
    await setup();
    const group = await screen.findByRole("region", { name: "来自 ~/.ssh/config" });
    expect(within(group).queryByRole("group", { name: "lab" })).toBeNull();
    expect(within(group).getByRole("group", { name: "bench-01" })).toHaveTextContent("dev@bench-01.lab.example:22 · bench_key");
    expect(within(group).getByRole("group", { name: "gpu-box" })).toHaveTextContent("me@gpu-box.lab.example:2200");
    const odd = within(group).getByRole("group", { name: "odd+name" });
    expect(odd).toHaveTextContent("请用「添加主机」手动填写");
    expect(within(odd).queryByRole("button")).toBeNull();
    expect(group).toHaveTextContent("· 3 · 还没添加");
    expect(within(group).getByText("没有读 Include /etc/ssh/ssh_config.d/*：只读主目录里的文件。")).toBeInTheDocument();
  });

  it("adds an entry through the editor, prefilled with private-key auth and the IdentityFile path, and saves with host:save", async () => {
    const { data } = await setup();
    fireEvent.click(await screen.findByRole("button", { name: "添加 bench-01" }));
    expect(document.querySelector(".settings-screen__crumb")).toHaveTextContent("设置/远程主机/SSH 主机/添加主机");
    expect(screen.getByLabelText("名称")).toHaveValue("bench-01");
    expect(screen.getByLabelText("地址")).toHaveValue("bench-01");
    expect(screen.getByLabelText("用户")).toHaveValue("dev");
    expect(screen.getByRole("radio", { name: "私钥" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("私钥路径")).toHaveValue("/Users/me/.ssh/bench_key");
    expect(screen.getByRole("radio", { name: "ssh" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /^tmux/u })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    await waitFor(() => expect(data.onSave).toHaveBeenCalledWith(expect.objectContaining({
      displayName: "bench-01", address: "bench-01", sshPort: 22, username: "dev", authKind: "private-key",
      privateKeyPath: "/Users/me/.ssh/bench_key", preferredTransport: "ssh", sessionKeeper: "tmux",
    }), undefined));
    // Saved: back to the list.
    expect(await screen.findByRole("heading", { level: 1, name: "SSH 主机" })).toBeInTheDocument();
  });

  it("keeps the editor open with the reason when the connection test fails", async () => {
    await setup({ onSave: vi.fn(async () => { throw new Error("Host connection timed out after 15 seconds"); }) });
    fireEvent.click(await screen.findByRole("button", { name: "添加主机" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("地址"), { target: { value: "10.0.0.9" } });
    fireEvent.change(screen.getByLabelText("用户"), { target: { value: "dev" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并测试" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("连接超时，请检查主机地址、SSH 端口和网络状态");
    expect(screen.getByLabelText("地址")).toHaveValue("10.0.0.9");
  });

  it("edits a host with every field, its live auto-connect switch and its hooks, and goes back on Escape", async () => {
    const { data, invoke } = await setup();
    fireEvent.click(within(row("host-a")).getByRole("button", { name: "host-a" }));
    expect(document.querySelector(".settings-screen__crumb")).toHaveTextContent("设置/远程主机/SSH 主机/host-a");
    expect(screen.getByLabelText("地址")).toHaveValue("host-a.lab.example");
    expect(screen.getByRole("radio", { name: "mosh" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /^后台进程/u })).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hookChannels.status, "lab"));
    expect(screen.getByRole("region", { name: "Agent 钩子" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "打开 ELO 时自动连接" }));
    await waitFor(() => expect(data.onDisconnect).toHaveBeenCalledWith(lab));

    fireEvent.click(screen.getByRole("radio", { name: /^后台进程/u }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "host-a 开发机" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(data.onSave).toHaveBeenCalledWith(expect.objectContaining({ displayName: "host-a 开发机", sessionKeeper: "daemon", authKind: "private-key" }), lab));

    fireEvent.click(within(row("host-a")).getByRole("button", { name: "host-a" }));
    fireEvent.keyDown(screen.getByLabelText("名称"), { key: "Escape" });
    expect(screen.getByRole("heading", { level: 1, name: "SSH 主机" })).toBeInTheDocument();
  });

  it("keeps what is typed in a host's editor when a background sync brings a new snapshot", async () => {
    const { view, data } = await setup();
    fireEvent.click(within(row("host-a")).getByRole("button", { name: "host-a" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "正在改的名字" } });
    const synced = data.hosts.map((entry) => ({ ...entry, host: { ...entry.host, autoConnect: entry.host.id === "lab" ? false : entry.host.autoConnect }, lastSyncedAt: "2026-11-20T09:00:00.000Z" }));
    view.rerender(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()} initialPage="hosts" hosts={{ ...data, hosts: synced }} invoke={vi.fn(async () => config) as never} />);
    expect(screen.getByLabelText("名称")).toHaveValue("正在改的名字");
    expect(screen.getByRole("switch", { name: "打开 ELO 时自动连接" })).not.toBeChecked();
    // Saved elsewhere: the form shows the saved record.
    const renamed = synced.map((entry) => entry.host.id === "lab" ? { ...entry, host: { ...entry.host, displayName: "host-a-新" } } : entry);
    view.rerender(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()} initialPage="hosts" hosts={{ ...data, hosts: renamed }} invoke={vi.fn(async () => config) as never} />);
    expect(screen.getByLabelText("名称")).toHaveValue("host-a-新");
  });

  it("tests, connects, installs hooks on and deletes a host from its ⋯ menu", async () => {
    const { data, invoke } = await setup({ onConnect: vi.fn(async (record: HostRecord) => { if (record.id === "lab") throw new Error("Error invoking remote method 'host:connect': Error: Permission denied (publickey)"); }) });
    const open = (name: string) => fireEvent.click(within(row(name)).getByRole("button", { name: `${name} 的操作` }));

    open("本机");
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["编辑", "测试连接", "安装钩子", "删除"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    expect(await within(row("本机")).findByText("连接正常")).toBeInTheDocument();

    open("host-a");
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    expect(await within(row("host-a")).findByRole("alert")).toHaveTextContent("Permission denied (publickey)");

    // A disconnected host offers 连接 instead of a test.
    open("test2");
    fireEvent.click(screen.getByRole("menuitem", { name: "连接" }));
    await waitFor(() => expect(data.onConnect).toHaveBeenCalledWith(off));

    open("host-a");
    fireEvent.click(screen.getByRole("menuitem", { name: "安装钩子" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(hookChannels.install, "lab"));
    expect(await within(row("host-a")).findByText(/钩子已安装.*Codex 下次启动时要信任钩子/u)).toBeInTheDocument();
    expect(within(row("host-a")).queryByText("Codex 钩子未装")).toBeNull();

    open("test2");
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(data.onDelete).toHaveBeenCalledWith(off);
  });

  it("updates old hooks from the 钩子要更新 chip in one click, and drops the chip when main updated them on connect", async () => {
    let listener: ((status: HostHookStatus) => void) | undefined;
    const bridge = { onHooksUpdated: vi.fn((next: (status: HostHookStatus) => void) => { listener = next; return () => { listener = undefined; }; }) };
    vi.stubGlobal("moshi", bridge);
    try {
      const old = (hostId: unknown): HostHookStatus => ({ ...healthyHooks, hostId: hostId as string, scriptVersion: 10, scriptCurrent: false, installed: false });
      const { invoke } = await setup();
      invoke.mockImplementation(async (channel: string, payload?: unknown) => {
        if (channel === sshConfigChannels.read) return config;
        if (channel === hookChannels.status) return old(payload);
        if (channel === hookChannels.update) return { ...healthyHooks, hostId: payload, scriptVersion: 13 };
        return undefined;
      });
      fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "重新检查钩子" }));
      const chip = await within(row("host-a")).findByRole("button", { name: "钩子要更新" });
      fireEvent.click(chip);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(hookChannels.update, "lab"));
      expect(await within(row("host-a")).findByText("钩子已更新。")).toBeInTheDocument();
      expect(within(row("host-a")).queryByRole("button", { name: "钩子要更新" })).toBeNull();
      // Clicking the chip neither opens the host nor installs hooks for agents without them.
      expect(screen.getByRole("heading", { level: 1, name: "SSH 主机" })).toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalledWith(hookChannels.install, expect.anything());

      // 本机 still has old hooks until main reports it updated them.
      expect(within(row("本机")).getByRole("button", { name: "钩子要更新" })).toBeInTheDocument();
      act(() => listener?.({ ...healthyHooks, hostId: "mac", scriptVersion: 13 }));
      expect(within(row("本机")).queryByRole("button", { name: "钩子要更新" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes a row menu on Escape without leaving the settings", async () => {
    const onClose = vi.fn();
    const { view, data } = await setup();
    view.rerender(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={onClose} initialPage="hosts" hosts={data} invoke={vi.fn(async () => config) as never} />);
    fireEvent.click(within(row("host-a")).getByRole("button", { name: "host-a 的操作" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "编辑" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("adds every addable entry after asking, through host:save, and says which could not be added", async () => {
    const onSave = vi.fn(async (value: { address: string }) => {
      if (value.address === "gpu-box") throw new Error("Host connection timed out after 15 seconds");
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await setup({ onSave: onSave as never });
    fireEvent.click(await screen.findByRole("button", { name: "全部添加" }));
    // odd+name is left out: saving it under its HostName would drop its other ssh options.
    expect(confirm).toHaveBeenCalledWith("添加 2 台主机？每台保存时会先连一次，连不上的不会加。");
    expect(await screen.findByText(/已添加 1 台；1 台没加上：gpu-box（Host connection timed out/u)).toBeInTheDocument();
    expect(onSave).toHaveBeenCalledTimes(2);
    // No User means this Mac's user; the alias is the address.
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ displayName: "gpu-box", address: "gpu-box", sshPort: 2200, username: "me", authKind: "ssh-agent" }));
    expect(onSave).not.toHaveBeenCalledWith(expect.objectContaining({ displayName: "odd+name" }));
  });

  it("filters both lists", async () => {
    await setup();
    await screen.findByRole("group", { name: "bench-01" });
    fireEvent.change(screen.getByRole("searchbox", { name: "筛选主机" }), { target: { value: "bench" } });
    expect(screen.queryByRole("group", { name: "host-a" })).toBeNull();
    expect(screen.getByText("没有匹配的主机。")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "bench-01" })).toBeInTheDocument();
  });

  it("says so when there is no ~/.ssh/config, and re-reads it on 同步", async () => {
    const { invoke } = await setup();
    await screen.findByRole("group", { name: "bench-01" });
    invoke.mockImplementation(async (channel: string) => channel === sshConfigChannels.read ? { path: "~/.ssh/config", found: false, entries: [], notes: [] } : undefined);
    fireEvent.click(screen.getByRole("button", { name: "同步 ~/.ssh/config" }));
    expect(await screen.findByText("没有 ~/.ssh/config。")).toBeInTheDocument();
    expect(invoke.mock.calls.filter(([channel]) => channel === sshConfigChannels.read)).toHaveLength(2);
  });
});

describe("ssh config entries", () => {
  it("become a host draft and are matched against saved hosts by target", () => {
    expect(draftFromSshConfig({ alias: "box", user: "dev", port: 2222, identityFile: "/Users/me/.ssh/k" }, "me")).toEqual({
      displayName: "box", address: "box", sshPort: 2222, username: "dev", authKind: "private-key", privateKeyPath: "/Users/me/.ssh/k", preferredTransport: "ssh",
    });
    expect(draftFromSshConfig({ alias: "box" }, undefined)).toMatchObject({ address: "box", sshPort: 22, username: "", authKind: "ssh-agent" });
    expect(savedHostFor({ alias: "lab", hostName: "host-a.LAB.example", user: "dev" }, [lab], "me")).toBe(lab);
    expect(savedHostFor({ alias: "lab", hostName: "host-a.lab.example", user: "root" }, [lab], "me")).toBeUndefined();
    expect(savedHostFor({ alias: "lab", hostName: "host-a.lab.example", user: "dev", port: 2222 }, [lab], "me")).toBeUndefined();
    // Saved under the line's other name.
    expect(savedHostFor({ alias: "lab-a", otherAliases: ["host-a.lab.example"], user: "dev" }, [lab], "me")).toBe(lab);
    // A jump host makes the alias another route than the saved direct address.
    expect(savedHostFor({ alias: "corp", hostName: "host-a.lab.example", user: "dev", routed: true }, [lab], "me")).toBeUndefined();
    expect(sshConfigEntryAddable({ alias: "corp_1.example" })).toBe(true);
    expect(sshConfigEntryAddable({ alias: "odd+name" })).toBe(false);
  });
});

it.each([
  ["zh-CN", "Codex 钩子待信任", "Codex 配置无法解析，未写入信任。"],
  ["en", "Codex hooks need trust", "Cannot parse the Codex configuration; trust was not written."],
] as const)("explains automatic-trust failure in %s", async (language, label, reason) => {
  const invoke = vi.fn(async (channel: string) => channel === hookChannels.status ? {
    ...healthyHooks, codex: { ...healthyHooks.codex, complete: true, untrustedEvents: ["Stop"], trustFailure: "invalid-config" },
  } : config);
  render(<SshHostsPage language={language} data={{ hosts: [snapshot(lab)], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() }} view={{ kind: "list" }} onView={vi.fn()} invoke={invoke as never} />);
  expect(await screen.findByText(label)).toHaveAttribute("title", reason);
});
