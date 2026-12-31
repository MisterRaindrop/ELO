// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type { UplinkServicePersistence } from "../../../shared/uplink/contracts";
import { HostUplinkPanel, type HostUplinkStatusResponse } from "./HostUplinkPanel";

afterEach(cleanup);

describe("HostUplinkPanel", () => {
  it("shows Space setup warning when relay space is not configured", async () => {
    const invoke = vi.fn(async (): Promise<HostUplinkStatusResponse> => ({ spaceConfigured: false }));
    render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText(/请先在设置中配置自建中继地址与 Space Key/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "一键开启中继备份" })).toBeNull();
  });

  it.each([[false, undefined, false], [true, "not-bound", false], [true, "target-changed", true]] as const)(
    "only warns for a previously bound changed target (%s, %s)", async (spaceConfigured, bindingInvalidReason, warning) => {
      const invoke = vi.fn(async () => ({ spaceConfigured, runtime: { bindingValid: false, bindingInvalidReason } }));
      render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);
      await screen.findByText(warning ? "目标已变更" : spaceConfigured ? "未开启" : "未配置中继空间");
      expect(Boolean(screen.queryByText(/旧中继绑定/))).toBe(warning);
    },
  );

  function activeHost(persistence: UplinkServicePersistence) {
    return {
      spaceConfigured: true,
      binding: {
        bindingId: "b1",
        bindingRevision: 1,
        localHostId: "h1",
        boundTarget: { address: "10.0.0.5", sshPort: 22, username: "dev" },
        relayUrl: "wss://relay.example.com",
        spaceId: "space_abc",
        uplinkHostId: "host_1234567890abcdef",
        noisePubKey: "pub",
        sshLoopbackPort: 22,
        routePolicy: "auto",
        enrolledAt: "2026-12-16T00:00:00Z",
      },
      runtime: {
        localHostId: "h1",
        routeStatus: "uplink-ready",
        activeRoute: "uplink",
        routePolicy: "auto",
        relayHostOnline: true,
        bindingValid: true,
        capabilities: {
          checkedAt: "2026-12-16T00:00:00Z",
          controlOnline: true,
          sshLogin: true,
          remoteExec: true,
          interactiveTerminal: true,
          daemonSocketForward: true,
          previewForward: false,
          autopilotReverseForward: false,
          persistence,
          warnings: [],
        },
      },
    } satisfies HostUplinkStatusResponse;
  }

  it.each([
    ["zh-CN", "同步 AI 总结模型到该主机（离线自动总结标题与进展）", "模型配置已同步", "已移除远端配置"],
    ["en", "Sync AI summary model to this host (offline auto-titles & summaries)", "Model settings synced", "Remote settings removed"],
  ] as const)("explains key export and shows live per-host sync and removal in %s", async (language, label, synced, removed) => {
    const data: HostUplinkStatusResponse = activeHost("launchd");
    const invoke = vi.fn(async (channel: string, input?: { enabled?: boolean }) => {
      if (channel === uplinkChannels.hostSetSummarySync) {
        data.binding!.summarySyncEnabled = input?.enabled;
        data.summarySyncStatus = input?.enabled ? "pending" : "removed";
        return;
      }
      if (channel === uplinkChannels.hostSummarySyncStatus) return "synced";
      return { ...data };
    });
    render(<HostUplinkPanel hostId="h1" language={language} invoke={invoke as never} />);
    const toggle = await screen.findByRole("switch", { name: label }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(/API (?:key|密钥)/u)).toBeTruthy();
    fireEvent.click(toggle);
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.hostSetSummarySync, { hostId: "h1", enabled: true });
    expect(await screen.findByText(synced, {}, { timeout: 3000 })).toBeTruthy();
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.hostSetSummarySync, { hostId: "h1", enabled: false });
    expect(await screen.findByText(removed)).toBeTruthy();
    expect(toggle.checked).toBe(false);
  });

  it.each([
    ["en", "Ready · Relay", "Ready · Direct", "Re-verify / Repair", "Direct LAN IP or hostname", "Attach Direct IP"],
    ["zh-CN", "就绪 · 中继", "就绪 · 直连", "重新校验 / 修复", "局域网直连 IP 或主机名", "绑定直连地址"],
  ] as const)("only offers relay routing until a direct address is attached in %s", async (language, relay, direct, repair, address, attach) => {
    const { binding, runtime } = activeHost("launchd");
    const idle = { ...runtime, activeRoute: "none" as const };
    const invoke = vi.fn(async (channel: string): Promise<HostUplinkStatusResponse> => {
      if (channel === uplinkChannels.hostAttachDirectAddress) return { spaceConfigured: true, binding, runtime: idle };
      return {
        spaceConfigured: true,
        binding: {
          ...binding, routePolicy: "uplink-only",
          boundTarget: { ...binding.boundTarget, address: "host_1234567890abcdef.uplink.elo.invalid" },
        },
        runtime: { ...idle, routePolicy: "uplink-only" },
      };
    });
    render(<HostUplinkPanel hostId="h1" language={language} invoke={invoke as never} />);
    expect(await screen.findByText(relay)).toBeTruthy();
    expect(screen.queryByText(direct)).toBeNull();
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(Array.from(select.options, (option) => option.value)).toEqual(["uplink-only"]);
    expect(screen.queryByRole("button", { name: repair })).toBeNull();
    expect(screen.getByRole("button", { name: language === "en" ? "Unbind this Mac" : "取消本机授权" })).toBeTruthy();
    expect(screen.getByRole("button", { name: language === "en" ? "Decommission host" : "彻底退役远端中继" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(address), { target: { value: binding.boundTarget.address } });
    fireEvent.click(screen.getByRole("button", { name: attach }));
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.hostAttachDirectAddress, {
      localHostId: "h1", address: binding.boundTarget.address, routePolicy: "auto",
    });
    expect(await screen.findByText(direct)).toBeTruthy();
    expect(select.disabled).toBe(false);
    expect(Array.from(select.options, (option) => option.value)).toEqual(["auto", "uplink-only", "ssh-only"]);
    expect(screen.getByRole("button", { name: repair })).toBeTruthy();
  });

  it.each(["launchd", "systemd-linger"] as const)("shows no persistence warning for %s", async (persistence) => {
    const invoke = vi.fn(async () => activeHost(persistence));
    const { container } = render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);

    await screen.findByRole("list", { name: "中继能力诊断" });
    expect(screen.getByText(/远端 Linux \/ macOS 主机/)).toBeTruthy();
    expect(container.querySelector(".uplink-callout--warn")).toBeNull();
  });

  it("deploys Core with the selected hook setting and announces socket status and remote roots", async () => {
    let finish!: (result: unknown) => void;
    const invoke = vi.fn(async (channel: string) => channel === uplinkChannels.hostDeployCore
      ? new Promise((resolve) => { finish = resolve; }) : activeHost("systemd-linger"));
    render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);
    const deploy = await screen.findByRole("button", { name: "一键部署 / 升级手机直连 Core" });
    const toggle = screen.getByRole("checkbox", { name: /Claude \/ Codex/ }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(deploy);
    expect(invoke).toHaveBeenLastCalledWith(uplinkChannels.hostDeployCore, { hostId: "h1", enableHooks: false });
    expect((deploy as HTMLButtonElement).disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("验证");
    finish({ ok: true, socketReady: true, hooksInstalled: false, coreVersion: "0.2.0", roots: ["/repo"] });
    expect(await screen.findByText("Core 0.2.0 · 套接字就绪 · 1 个根目录")).toBeTruthy();
    expect(screen.getByText("/repo")).toBeTruthy();
    expect(toggle.disabled).toBe(false);
  });

  it("shows a partial hook failure and clears it on host change", async () => {
    const invoke = vi.fn(async (channel: string, input: { hostId: string }) => {
      if (channel === uplinkChannels.hostDeployCore) {
        return { ok: false, coreVersion: "0.2.0", hooksInstalled: false, socketReady: true, roots: ["/repo"], error: "Bad settings" };
      }
      return input.hostId === "h1" ? activeHost("launchd") : { spaceConfigured: true };
    });
    const { rerender } = render(<HostUplinkPanel hostId="h1" language="en" invoke={invoke as never} />);
    fireEvent.click(await screen.findByRole("button", { name: "Deploy / upgrade mobile Core" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Bad settings");
    expect(screen.getByText(/Socket ready/)).toBeTruthy();
    rerender(<HostUplinkPanel hostId="h2" language="en" invoke={invoke as never} />);
    await screen.findByText("Not enabled");
    expect(screen.queryByText(/Socket ready|Bad settings|Deploy \/ upgrade mobile Core/u)).toBeNull();
  });

  it.each([
    ["zh-CN", /未检测到用户态 systemd 或 launchd 会话/],
    ["en", /No user systemd or launchd session detected/],
  ] as const)("explains ephemeral mode on both platforms in %s", async (language, warning) => {
    const invoke = vi.fn(async () => activeHost("ephemeral-nohup"));
    render(<HostUplinkPanel hostId="h1" language={language} invoke={invoke as never} />);
    expect(await screen.findByText(warning)).toBeTruthy();
  });

  it("renders capabilities, linger warning, and allows switching route policy", async () => {
    const response = activeHost("systemd-no-linger");
    let policy: "auto" | "uplink-only" = "auto";
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === uplinkChannels.hostSetPolicy) {
        policy = (payload as { routePolicy: "uplink-only" }).routePolicy;
        return undefined;
      }
      expect(channel).toBe(uplinkChannels.hostStatus);
      expect(payload).toEqual({ hostId: "h1" });
      return {
        ...response,
        binding: { ...response.binding, routePolicy: policy },
        runtime: { ...response.runtime, routePolicy: policy },
      };
    });

    render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText("运行中 · 中继")).toBeTruthy();
    expect(screen.getByText(/未开启 systemd Linger/)).toBeTruthy();
    expect(screen.getByText("✕ 网页预览与端口转发")).toBeTruthy();
    expect(screen.getByRole("button", { name: "彻底退役远端中继" }).className).toContain("button-danger");

    fireEvent.change(screen.getByLabelText("连接路由策略"), { target: { value: "uplink-only" } });
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.hostSetPolicy, { hostId: "h1", routePolicy: "uplink-only" });
    expect(await screen.findByText("运行中 · 中继")).toBeTruthy();
  });

  it("renders English copy cleanly with zero CJK characters", async () => {
    const invoke = vi.fn(async (): Promise<HostUplinkStatusResponse> => ({
      spaceConfigured: true,
      runtime: {
        localHostId: "h1",
        routeStatus: "offline",
        activeRoute: "none",
        routePolicy: "auto",
        relayHostOnline: false,
        identityConflict: true,
        bindingValid: true,
      },
    }));
    const { container } = render(<HostUplinkPanel hostId="h1" language="en" invoke={invoke as never} />);
    expect(await screen.findByText(/Host identity conflict detected/)).toBeTruthy();
    expect(screen.getByText(/remote Linux or macOS host/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable relay backup" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/u);
  });

  it("shows Offline instead of Active Uplink when activeRoute is uplink but relayHostOnline is false", async () => {
    const response = activeHost("launchd");
    const invoke = vi.fn(async (): Promise<HostUplinkStatusResponse> => ({
      ...response,
      runtime: { ...response.runtime, activeRoute: "uplink", relayHostOnline: false },
    }));
    render(<HostUplinkPanel hostId="h1" language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText("离线")).toBeTruthy();
    expect(screen.queryByText("运行中 · 中继")).toBeNull();
  });
});
