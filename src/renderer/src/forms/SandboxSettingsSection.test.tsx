// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SandboxSettingsSection,
  type ProjectContractInspection,
  type SandboxCapabilities,
  type SandboxSettings,
} from "./SandboxSettingsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleCapabilities: SandboxCapabilities = {
  platform: "darwin",
  seatbelt: true,
  bubblewrap: false,
  devcontainer: true,
  defaultBackend: "seatbelt",
};

describe("SandboxSettingsSection", () => {
  it("reads and changes cloud consent independently of mode, network and contract settings", async () => {
    const settings = { mode: "off", networkAccess: "loopback", autoApplyProjectContract: true };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "sandbox:get") return settings;
      if (channel === "sandbox:set") return { ...settings, ...payload as Partial<SandboxSettings> };
      if (channel === "cloud-policy:get") return { allowCloudExecution: false, projectOverrides: { "/private": false } };
      if (channel === "cloud-policy:set") return payload;
    });
    render(<SandboxSettingsSection language="en" invoke={invoke as never} />);
    const mode = await screen.findByRole("radiogroup", { name: "Isolation mode" });
    const name = "Allow Cloud Sessions While Local OS Sandbox Is Enabled";
    expect(screen.queryByRole("switch", { name })).toBeNull();
    fireEvent.click(within(mode).getByRole("radio", { name: "Read-only" }));
    const toggle = await screen.findByRole("switch", { name });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(invoke).toHaveBeenCalledWith("cloud-policy:get");
    expect(screen.getByText(/vendor-hosted containers.*Seatbelt and bwrap/u)).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(invoke.mock.calls.filter(([channel]) => channel.endsWith(":set"))).toEqual([
      ["sandbox:set", { mode: "read-only" }],
      ["cloud-policy:set", { allowCloudExecution: true }],
      ["cloud-policy:set", { allowCloudExecution: false }],
    ]);
  });

  it("keeps the saved cloud policy on write failure and leaves OS sandbox settings available", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "sandbox:get") return { mode: "workspace-write", networkAccess: "none", autoApplyProjectContract: true };
      if (channel === "cloud-policy:get") return { allowCloudExecution: true };
      if (channel === "cloud-policy:set") throw new Error("Policy write failed");
    });
    render(<SandboxSettingsSection language="zh-CN" invoke={invoke as never} />);
    const toggle = await screen.findByRole("switch", { name: /允许在开启本机 OS 沙箱时启动云端会话/u });
    await waitFor(() => expect(toggle).toBeChecked());
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent("Policy write failed");
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(screen.getByRole("switch", { name: "自动应用 elo.yaml 项目契约" })).toBeEnabled();
    expect(invoke.mock.calls.some(([channel]) => channel === "sandbox:set")).toBe(false);
  });

  it("loads capabilities and sandbox settings, and updates mode, network, and contract toggle in English", async () => {
    let current: SandboxSettings = {
      mode: "read-only",
      networkAccess: "loopback",
      autoApplyProjectContract: true,
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "sandbox:get") return current;
      if (channel === "sandbox:capabilities") return sampleCapabilities;
      if (channel === "sandbox:set") {
        current = { ...current, ...(payload as Partial<SandboxSettings>) };
        return current;
      }
      return undefined;
    });

    render(<SandboxSettingsSection language="en" invoke={invoke as never} />);

    expect(await screen.findByText(/Seatbelt \(macOS\) · Available/u)).toBeInTheDocument();
    expect(screen.getByText(/Bubblewrap \(Linux\) · Unavailable/u)).toBeInTheDocument();
    expect(screen.getByText(/Development container · Available/u)).toBeInTheDocument();

    const modeGroup = screen.getByRole("radiogroup", { name: "Isolation mode" });
    expect(within(modeGroup).getByRole("radio", { name: "Read-only" })).toBeChecked();

    fireEvent.click(within(modeGroup).getByRole("radio", { name: "Workspace write" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("sandbox:set", { mode: "workspace-write" }));
    expect(within(modeGroup).getByRole("radio", { name: "Workspace write" })).toBeChecked();

    const networkGroup = screen.getByRole("radiogroup", { name: "Network access" });
    expect(within(networkGroup).getByRole("radio", { name: "Loopback only" })).toBeChecked();
    fireEvent.click(within(networkGroup).getByRole("radio", { name: "Blocked" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("sandbox:set", { networkAccess: "none" }));

    const autoApplySwitch = screen.getByRole("switch", { name: "Auto-apply elo.yaml project contract" });
    expect(autoApplySwitch).toBeChecked();
    fireEvent.click(autoApplySwitch);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("sandbox:set", { autoApplyProjectContract: false }));
    expect(autoApplySwitch).not.toBeChecked();
  });

  it("inspects valid, invalid, and missing elo.yaml project contracts in zh-CN", async () => {
    const responses: Record<string, ProjectContractInspection> = {
      "/repo/valid": {
        found: true,
        path: "/repo/valid/elo.yaml",
        valid: true,
        contract: {
          name: "elo-desktop",
          sandbox: { mode: "workspace-write", network: "loopback" },
          verify: { commands: ["npm test", "npx tsc --noEmit"] },
        },
      },
      "/repo/invalid": {
        found: true,
        path: "/repo/invalid/elo.yaml",
        valid: false,
        errors: ["sandbox.mode: invalid enum value"],
      },
      "/repo/missing": {
        found: false,
        path: "/repo/missing/elo.yaml",
        valid: false,
      },
    };

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "sandbox:get") {
        return { mode: "off", networkAccess: "full", autoApplyProjectContract: true };
      }
      if (channel === "sandbox:capabilities") return sampleCapabilities;
      if (channel === "projectContract:inspect") {
        const root = (payload as { workspaceRoot: string }).workspaceRoot;
        return responses[root];
      }
      return undefined;
    });

    render(<SandboxSettingsSection language="zh-CN" invoke={invoke as never} defaultWorkspaceRoot="/repo/valid" />);
    await screen.findByText(/Seatbelt（macOS） · 可用/u);

    const input = screen.getByRole("textbox", { name: "工作区路径" });
    expect(input).toHaveValue("/repo/valid");

    fireEvent.click(screen.getByRole("button", { name: "校验 elo.yaml" }));
    expect(await screen.findByText("elo.yaml 校验通过。")).toBeInTheDocument();
    expect(screen.getByText("elo-desktop")).toBeInTheDocument();
    expect(screen.getByText("mode=workspace-write · network=loopback")).toBeInTheDocument();
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("npx tsc --noEmit")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "/repo/invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "校验 elo.yaml" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("sandbox.mode: invalid enum value");

    fireEvent.change(input, { target: { value: "/repo/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "校验 elo.yaml" }));
    expect(await screen.findByText("在 /repo/missing/elo.yaml 未找到 elo.yaml。")).toBeInTheDocument();
  });

  it("defaults fallback networkAccess to loopback when sandbox:get fails while capabilities succeed", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "sandbox:get") throw new Error("ENOENT");
      if (channel === "sandbox:capabilities") return sampleCapabilities;
      return undefined;
    });

    render(<SandboxSettingsSection language="en" invoke={invoke as never} />);
    await screen.findByText(/Seatbelt \(macOS\) · Available/u);

    const networkGroup = screen.getByRole("radiogroup", { name: "Network access" });
    expect(within(networkGroup).getByRole("radio", { name: "Loopback only" })).toBeChecked();
  });

  it("rolls back optimistic UI state and keeps a clear error alert when sandbox:set rejects", async () => {
    const initial: SandboxSettings = {
      mode: "read-only",
      networkAccess: "loopback",
      autoApplyProjectContract: true,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "sandbox:get") return initial;
      if (channel === "sandbox:capabilities") return sampleCapabilities;
      if (channel === "sandbox:set") throw new Error("EACCES: read-only file system");
      return undefined;
    });

    render(<SandboxSettingsSection language="zh-CN" invoke={invoke as never} />);
    await screen.findByText(/Seatbelt（macOS） · 可用/u);

    const modeGroup = screen.getByRole("radiogroup", { name: "隔离模式" });
    expect(within(modeGroup).getByRole("radio", { name: "只读" })).toBeChecked();

    fireEvent.click(within(modeGroup).getByRole("radio", { name: "工作区可写" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("EACCES: read-only file system");
    expect(within(modeGroup).getByRole("radio", { name: "只读" })).toBeChecked();
    expect(within(modeGroup).getByRole("radio", { name: "工作区可写" })).not.toBeChecked();

    const networkGroup = screen.getByRole("radiogroup", { name: "网络访问" });
    fireEvent.click(within(networkGroup).getByRole("radio", { name: "允许访问" }));
    await waitFor(() => expect(within(networkGroup).getByRole("radio", { name: "仅本地回环" })).toBeChecked());
    expect(screen.getByRole("alert")).toHaveTextContent("EACCES: read-only file system");

    const autoApplySwitch = screen.getByRole("switch", { name: "自动应用 elo.yaml 项目契约" });
    expect(autoApplySwitch).toBeChecked();
    fireEvent.click(autoApplySwitch);
    await waitFor(() => expect(autoApplySwitch).toBeChecked());
    expect(screen.getByRole("alert")).toHaveTextContent("EACCES: read-only file system");
  });

  it("degrades gracefully when IPC handlers reject or bridge is absent", async () => {
    const rejectingInvoke = vi.fn(async () => {
      throw new Error("No handler registered for 'sandbox:get'");
    });
    const view = render(<SandboxSettingsSection language="en" invoke={rejectingInvoke as never} />);
    expect(await screen.findByText("Sandbox controls are unavailable in this environment.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    view.unmount();
    render(<SandboxSettingsSection language="zh-CN" />);
    expect(screen.getByText("当前环境暂不支持沙箱设置（后端未就绪）。")).toBeInTheDocument();
  });

  it("fetches sandbox settings and capabilities only once when falling back to window.moshi.invoke", async () => {
    const bridgeInvoke = vi.fn(async (channel: string) => {
      if (channel === "sandbox:get") {
        return { mode: "off", networkAccess: "loopback", autoApplyProjectContract: true };
      }
      if (channel === "sandbox:capabilities") return sampleCapabilities;
      return undefined;
    });
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(<SandboxSettingsSection language="zh-CN" />);
      expect(await screen.findByText(/Seatbelt（macOS） · 可用/u)).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === "sandbox:get")).toHaveLength(1);
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === "sandbox:capabilities")).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });
});
