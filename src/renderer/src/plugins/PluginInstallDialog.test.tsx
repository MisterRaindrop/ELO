// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginInstallDialog } from "./PluginInstallDialog";
import { PluginsSettingsPage } from "./PluginsSettingsPage";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginInstallDialog", () => {
  it("inspects manifest, enforces explicit capability consent, installs with approved capabilities, and closes on Escape", async () => {
    const onClose = vi.fn();
    const onInstalled = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "plugins:previewInstall") {
        expect(payload).toEqual({ sourcePath: "/tmp/acme-plugin" });
        return {
          ok: true,
          manifest: {
            id: "acme.linter",
            name: "Acme Linter",
            version: "1.2.0",
            description: "Checks code style",
            capabilities: [
              { kind: "hosts:read" },
              { kind: "mcp:provide", detail: "acme_lint" },
            ],
          },
        };
      }
      if (channel === "plugins:install") {
        return {
          ok: true,
          pluginId: "acme.linter",
          installDir: "/Users/me/.elo/plugins/acme.linter",
        };
      }
      return undefined;
    });

    render(
      <PluginInstallDialog
        open
        language="en"
        invoke={invoke as never}
        onClose={onClose}
        onInstalled={onInstalled}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Install third-party plugin" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const installBtn = screen.getByRole("button", { name: "Approve & install" });
    expect(installBtn).toBeDisabled();

    const pathInput = screen.getByLabelText("Plugin directory path");
    expect(pathInput).toHaveAttribute("placeholder", expect.stringMatching(/Plugin directory path/u));
    expect(pathInput.getAttribute("placeholder")).not.toMatch(/package|archive/iu);

    fireEvent.change(pathInput, {
      target: { value: "/tmp/acme-plugin" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inspect manifest & permissions" }));

    expect(await screen.findByText("Acme Linter")).toBeInTheDocument();
    expect(screen.getByText("v1.2.0")).toBeInTheDocument();
    expect(screen.getByText("acme_lint")).toBeInTheDocument();
    expect(screen.getByText(/every permission must be checked before installing/u)).toBeInTheDocument();

    // Still disabled until user checks explicit consent
    expect(installBtn).toBeDisabled();

    // Check consent first, then uncheck one required capability -> install button MUST be disabled
    fireEvent.click(screen.getByRole("checkbox", { name: /reviewed these requested permissions/u }));
    expect(installBtn).toBeEnabled();

    const hostsCapCheckbox = screen.getByRole("checkbox", { name: /hosts:read/u });
    expect(hostsCapCheckbox).toBeChecked();
    fireEvent.click(hostsCapCheckbox);
    expect(hostsCapCheckbox).not.toBeChecked();
    expect(installBtn).toBeDisabled();
    expect(screen.getByText(/Check all required permissions above before installing/u)).toBeInTheDocument();
    fireEvent.click(installBtn);
    expect(invoke).not.toHaveBeenCalledWith("plugins:install", expect.anything());

    // Re-checking the missing capability re-enables install and submits all declared capabilities
    fireEvent.click(hostsCapCheckbox);
    expect(hostsCapCheckbox).toBeChecked();
    expect(installBtn).toBeEnabled();

    fireEvent.click(installBtn);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("plugins:install", {
        sourcePath: "/tmp/acme-plugin",
        approvedCapabilities: ["hosts:read", "mcp:provide"],
      }),
    );
    expect(await screen.findByText(/Installed “acme\.linter” to \/Users\/me\/\.elo\/plugins\/acme\.linter/u)).toBeInTheDocument();
    expect(onInstalled).toHaveBeenCalledWith({
      pluginId: "acme.linter",
      installDir: "/Users/me/.elo/plugins/acme.linter",
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows preview failure in zh-CN and wires install/uninstall inside PluginsSettingsPage when enabled", async () => {
    const thirdPartyPlugin: PluginSummary = {
      key: "community.helper",
      id: "community.helper",
      name: "社区助手",
      version: "0.4.0",
      description: "第三方示例插件",
      enabled: true,
      workerState: "running",
      badge: 0,
      panels: [],
      commands: [],
      settings: [],
      settingValues: {},
      capabilities: ["mcp:provide"],
      remotePaths: [],
      schedules: [],
      mcpTools: [],
    };

    const onChange = vi.fn();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "plugins:previewInstall") {
        return { ok: false, error: "清单文件缺失" };
      }
      if (channel === "plugins:uninstall") {
        expect(payload).toEqual({ pluginId: "community.helper" });
        return { ok: true };
      }
      if (channel === "plugins:list") {
        return [];
      }
      return undefined;
    });

    render(
      <PluginsSettingsPage
        language="zh-CN"
        plugins={[thirdPartyPlugin]}
        hosts={[]}
        onChange={onChange}
        enableThirdPartyInstall
        invoke={invoke as never}
      />,
    );

    // Open third-party install dialog from toolbar
    fireEvent.click(screen.getByRole("button", { name: "安装第三方插件…" }));
    expect(screen.getByRole("dialog", { name: "安装第三方插件" })).toBeInTheDocument();

    const zhInput = screen.getByLabelText("插件目录路径");
    expect(zhInput).toHaveAttribute("placeholder", expect.stringContaining("插件目录路径"));
    expect(zhInput.getAttribute("placeholder")).not.toContain("插件包");

    fireEvent.change(zhInput, {
      target: { value: "/bad/path" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检查清单与权限" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("清单文件缺失");

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // Open third-party plugin detail view and uninstall
    fireEvent.click(screen.getByRole("button", { name: "查看 社区助手 详情" }));
    fireEvent.click(screen.getByRole("button", { name: "卸载插件" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("plugins:uninstall", { pluginId: "community.helper" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([]));
    expect(await screen.findByRole("status")).toHaveTextContent("已卸载插件：社区助手");
  });
});
