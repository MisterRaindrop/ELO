// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uplinkChannels } from "../../../shared/uplink/channels";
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

  it("renders capabilities, linger warning, and allows switching route policy", async () => {
    const response: HostUplinkStatusResponse = {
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
          persistence: "systemd-no-linger",
          warnings: [],
        },
      },
    };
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
        binding: { ...response.binding!, routePolicy: policy },
        runtime: { ...response.runtime!, routePolicy: policy },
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
    expect(screen.getByRole("button", { name: "Enable relay backup" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/u);
  });
});
