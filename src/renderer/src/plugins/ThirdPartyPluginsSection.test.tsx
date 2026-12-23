// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pluginInstallChannels,
  type InstalledThirdPartyPlugin,
  type PluginPermissionReview,
} from "../../../shared/plugins/plugin-install-channels";
import { ThirdPartyPluginsSection } from "./ThirdPartyPluginsSection";

const SHA256_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const SHA256_B = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

function makeReview(overrides: Partial<PluginPermissionReview> = {}): PluginPermissionReview {
  return {
    pluginKey: "acme.code-audit",
    name: "Acme Code Audit",
    version: "1.4.2",
    publisher: "acme",
    description: "Audits repository hygiene and exposes MCP tools.",
    sha256: SHA256_A,
    declaredCapabilities: [
      { kind: "remote:read", paths: ["~/projects/**"] },
      { kind: "mcp:provide" },
    ],
    riskSummary: [
      "Run plugin code as your desktop user with filesystem and network access.",
      "Read files on local or SSH hosts in the declared paths. Paths: ~/projects/**",
      "Expose MCP tools that agents can call.",
    ],
    alreadyInstalled: false,
    ...overrides,
  };
}

function makeInstalled(overrides: Partial<InstalledThirdPartyPlugin> = {}): InstalledThirdPartyPlugin {
  return {
    pluginKey: "acme.code-audit",
    name: "Acme Code Audit",
    version: "1.4.2",
    publisher: "acme",
    installDir: "/Users/dev/.elo/installed-plugins/acme.code-audit",
    source: { kind: "local-dir", path: "/Users/dev/plugins/acme-code-audit" },
    sha256: SHA256_A,
    enabled: true,
    consentedCapabilities: ["remote:read", "mcp:provide"],
    installedAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ThirdPartyPluginsSection", () => {
  it("runs inspect -> fail-closed consent dialog -> install -> toggle enabled -> review permissions -> uninstall flow", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const installedRecord = makeInstalled();
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === pluginInstallChannels.listInstalled) {
        return [];
      }
      if (channel === pluginInstallChannels.inspectSource) {
        expect(payload).toEqual({ kind: "local-dir", path: "/Users/dev/plugins/acme-code-audit" });
        return makeReview();
      }
      if (channel === pluginInstallChannels.install) {
        return installedRecord;
      }
      if (channel === pluginInstallChannels.setEnabled) {
        const req = payload as { pluginKey: string; enabled: boolean };
        return { ...installedRecord, enabled: req.enabled };
      }
      if (channel === pluginInstallChannels.updateConsent) {
        const req = payload as { pluginKey: string; capabilities: InstalledThirdPartyPlugin["consentedCapabilities"] };
        return { ...installedRecord, consentedCapabilities: req.capabilities };
      }
      if (channel === pluginInstallChannels.uninstall) {
        return undefined;
      }
      return undefined;
    });

    const onPickLocalDirectory = vi.fn(async () => "/Users/dev/plugins/acme-code-audit");

    render(
      <ThirdPartyPluginsSection
        language="en"
        invoke={invoke as never}
        onPickLocalDirectory={onPickLocalDirectory}
      />,
    );

    expect(await screen.findByText("No third-party plugins installed yet.")).toBeInTheDocument();

    // Browse local directory fills input
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Local folder path")).toHaveValue("/Users/dev/plugins/acme-code-audit"),
    );

    // Click Inspect -> opens PluginConsentDialog
    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
    const dialog = await screen.findByRole("dialog", { name: "Review Permissions & Install" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("Acme Code Audit")).toBeInTheDocument();
    expect(within(dialog).getByText("v1.4.2")).toBeInTheDocument();
    expect(within(dialog).getByText("acme.code-audit")).toBeInTheDocument();
    expect(within(dialog).getByText("acme")).toBeInTheDocument();
    expect(within(dialog).getByText("~/projects/**")).toBeInTheDocument();
    expect(within(dialog).getByText(/Run plugin code as your desktop user/u)).toBeInTheDocument();

    // Truncated + copyable SHA-256 hash
    const copyBtn = within(dialog).getByRole("button", { name: "Copy hash" });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SHA256_A));
    expect(await within(dialog).findByRole("button", { name: "Copied" })).toBeInTheDocument();

    // Fail-closed gating: Approve & Install starts disabled until EVERY required capability is checked
    const approveBtn = within(dialog).getByRole("button", { name: "Approve & Install" });
    expect(approveBtn).toBeDisabled();

    const remoteReadCheckbox = within(dialog).getByRole("checkbox", { name: /remote:read/u });
    const mcpProvideCheckbox = within(dialog).getByRole("checkbox", { name: /mcp:provide/u });
    expect(remoteReadCheckbox).not.toBeChecked();
    expect(mcpProvideCheckbox).not.toBeChecked();

    // Only one capability checked -> still disabled
    fireEvent.click(remoteReadCheckbox);
    expect(approveBtn).toBeDisabled();
    fireEvent.click(approveBtn);
    expect(invoke).not.toHaveBeenCalledWith(pluginInstallChannels.install, expect.anything());

    // All required capabilities checked -> enabled
    fireEvent.click(mcpProvideCheckbox);
    expect(approveBtn).toBeEnabled();

    // Install invokes plugin-install:install with sha256 & consentedCapabilities
    fireEvent.click(approveBtn);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(pluginInstallChannels.install, {
        source: { kind: "local-dir", path: "/Users/dev/plugins/acme-code-audit" },
        sha256: SHA256_A,
        consentedCapabilities: ["remote:read", "mcp:provide"],
      }),
    );

    // Dialog closes and installed plugin appears with source badge & sha256 pill
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("local-dir")).toBeInTheDocument();
    expect(screen.getByText(/sha256:a1b2c3d4e5f6/u)).toBeInTheDocument();
    expect(screen.getByText("2 capabilities")).toBeInTheDocument();

    // Toggle enabled -> invokes setEnabled
    const enableSwitch = screen.getByRole("switch", { name: "Enable third-party plugin Acme Code Audit" });
    expect(enableSwitch).toBeChecked();
    fireEvent.click(enableSwitch);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(pluginInstallChannels.setEnabled, {
        pluginKey: "acme.code-audit",
        enabled: false,
      }),
    );
    await waitFor(() => expect(enableSwitch).not.toBeChecked());

    // Review Permissions -> revoke one capability -> invokes updateConsent
    fireEvent.click(screen.getByRole("button", { name: "Review Permissions" }));
    const reviewDialog = await screen.findByRole("dialog", { name: "Review Permissions" });
    const reviewMcpCheckbox = within(reviewDialog).getByRole("checkbox", { name: /mcp:provide/u });
    expect(reviewMcpCheckbox).toBeChecked();
    fireEvent.click(reviewMcpCheckbox);
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Save Permissions" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(pluginInstallChannels.updateConsent, {
        pluginKey: "acme.code-audit",
        capabilities: ["remote:read"],
      }),
    );
    await waitFor(() => expect(screen.getByText("1 capability")).toBeInTheDocument());

    // Uninstall requires explicit confirmation before invoking uninstall
    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    expect(invoke).not.toHaveBeenCalledWith(pluginInstallChannels.uninstall, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Confirm Uninstall" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(pluginInstallChannels.uninstall, {
        pluginKey: "acme.code-audit",
      }),
    );
    expect(await screen.findByText("No third-party plugins installed yet.")).toBeInTheDocument();
  });

  it("supports Git URL mode with optional ref, validates schemes, and blocks already-installed plugins", async () => {
    const existing = makeInstalled({
      pluginKey: "org.git-plugin",
      name: "Git Plugin",
      publisher: "org",
      source: { kind: "git-url", url: "https://github.com/org/git-plugin.git", ref: "v2.0.0" },
      sha256: SHA256_B,
    });

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === pluginInstallChannels.listInstalled) {
        return [existing];
      }
      if (channel === pluginInstallChannels.inspectSource) {
        expect(payload).toEqual({
          kind: "git-url",
          url: "https://github.com/org/git-plugin.git",
          ref: "v2.0.0",
        });
        return makeReview({
          pluginKey: "org.git-plugin",
          name: "Git Plugin",
          publisher: "org",
          sha256: SHA256_B,
          declaredCapabilities: [{ kind: "hosts:read" }],
          alreadyInstalled: true,
        });
      }
      return undefined;
    });

    render(<ThirdPartyPluginsSection language="en" invoke={invoke as never} />);
    expect(await screen.findByText("git-url")).toBeInTheDocument();

    // Switch to Git URL tab
    fireEvent.click(screen.getByRole("tab", { name: "Git URL" }));

    // Invalid URL scheme rejected client-side
    fireEvent.change(screen.getByLabelText("Git URL"), {
      target: { value: "http://insecure.example/repo.git" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("https://, ssh://, or git@");
    expect(invoke).not.toHaveBeenCalledWith(pluginInstallChannels.inspectSource, expect.anything());

    // Valid Git URL + ref inspects properly and keeps install disabled when alreadyInstalled
    fireEvent.change(screen.getByLabelText("Git URL"), {
      target: { value: "https://github.com/org/git-plugin.git" },
    });
    fireEvent.change(screen.getByLabelText("Ref / branch / tag (optional)"), {
      target: { value: "v2.0.0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));

    const dialog = await screen.findByRole("dialog", { name: "Review Permissions & Install" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/already installed/u);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /hosts:read/u }));
    expect(within(dialog).getByRole("button", { name: "Approve & Install" })).toBeDisabled();
  });

  it("lists installed plugins only once when falling back to window.moshi.invoke", async () => {
    const bridgeInvoke = vi.fn(async (channel: string) => {
      if (channel === pluginInstallChannels.listInstalled) return [];
      return undefined;
    });
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(<ThirdPartyPluginsSection language="en" />);
      expect(await screen.findByText("No third-party plugins installed yet.")).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === pluginInstallChannels.listInstalled)).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });
});
