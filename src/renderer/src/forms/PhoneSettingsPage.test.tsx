// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileSettingsChannels, type MobileSettingsStatus } from "../../../shared/mobile-settings";
import { PhoneSettingsPage, type MobilePairingProjectOption, type MobilePairingScope } from "./PhoneSettingsPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeStatus(overrides: Partial<MobileSettingsStatus> = {}): MobileSettingsStatus {
  return {
    available: true,
    enabled: true,
    running: true,
    tailscale: true,
    authorizationBlocked: false,
    url: "https://mac.tailnet.example:48847",
    devices: [],
    relay: { enabled: false, url: "", serverId: "test-mac", hasSecret: false, state: "off" },
    ...overrides,
  };
}

const sampleProjects: readonly MobilePairingProjectOption[] = [
  { id: "proj-alpha", label: "Alpha API", path: "/workspace/alpha" },
  { id: "proj-beta", label: "Beta Web", path: "/workspace/beta" },
];

describe("PhoneSettingsPage mobile pairing permissions UI", () => {
  it("offers recovery in the main window and retries the status without changing pairing", async () => {
    const invoke = vi.fn().mockResolvedValueOnce(makeStatus({ available: false })).mockResolvedValue(makeStatus());
    render(<PhoneSettingsPage language="zh-CN" invoke={invoke} />);
    expect(await screen.findByText(/ELO 主窗口/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("配对权限范围")).toBeVisible();
    expect(invoke.mock.calls).toEqual([[mobileSettingsChannels.status], [mobileSettingsChannels.status]]);
  });

  it("renders English pairing scope controls, updates state, and passes least-privilege scope on pair", async () => {
    const status = makeStatus({
      devices: [
        {
          id: "dev-ro",
          transport: "tailscale",
          name: "QA iPhone",
          expiresAt: "2027-02-18T00:00:00.000Z",
          accessMode: "read-only",
          allowedProjectIds: ["proj-alpha"],
        } as MobileSettingsStatus["devices"][number],
      ],
    });
    const invoke = vi.fn(async (_channel: string, _payload?: unknown) => status);
    const onScopeChange = vi.fn<(scope: MobilePairingScope) => void>();

    render(
      <PhoneSettingsPage
        language="en"
        invoke={invoke as never}
        availableProjects={sampleProjects}
        onPairingScopeChange={onScopeChange}
      />,
    );

    expect(await screen.findByText("Pairing permissions")).toBeInTheDocument();
    const accessSelect = screen.getByLabelText("Access mode");
    expect(accessSelect).toHaveValue("full");
    expect(screen.getByText(/Full Access: The paired phone can view and control/)).toBeInTheDocument();

    // Paired device displays read-only and project-count chips
    expect(screen.getByText("QA iPhone")).toBeInTheDocument();
    expect(screen.getByText("1 project")).toBeInTheDocument();

    // Switch to Read-Only
    fireEvent.change(accessSelect, { target: { value: "read-only" } });
    expect(accessSelect).toHaveValue("read-only");
    expect(screen.getByText(/cannot send input or make changes/)).toBeInTheDocument();
    expect(onScopeChange).toHaveBeenLastCalledWith({ accessMode: "read-only" });

    // Enable project allowlist restriction (auto-selects first project)
    const restrictSwitch = screen.getByRole("switch", { name: "Restrict allowed projects" });
    fireEvent.click(restrictSwitch);
    expect(restrictSwitch).toBeChecked();
    expect(screen.getByText("Restricted to 1 selected project.")).toBeInTheDocument();
    expect(onScopeChange).toHaveBeenLastCalledWith({
      accessMode: "read-only",
      allowedProjectIds: ["proj-alpha"],
    });

    // Check second project
    const betaCheckbox = screen.getByRole("checkbox", { name: /Beta Web/ });
    fireEvent.click(betaCheckbox);
    expect(betaCheckbox).toBeChecked();
    expect(screen.getByText("Restricted to 2 selected projects.")).toBeInTheDocument();
    expect(onScopeChange).toHaveBeenLastCalledWith({
      accessMode: "read-only",
      allowedProjectIds: ["proj-alpha", "proj-beta"],
    });

    // Trigger pairing and verify scoped payload is sent
    fireEvent.click(screen.getByRole("button", { name: "Pair an iPhone…" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.pair, {
        accessMode: "read-only",
        restrictProjects: true,
        allowedProjectIds: ["proj-alpha", "proj-beta"],
      }),
    );

    // Unchecking all projects shows warning and disables Pair button
    fireEvent.click(screen.getByRole("checkbox", { name: /Alpha API/ }));
    fireEvent.click(betaCheckbox);
    expect(screen.getByRole("alert")).toHaveTextContent("Select at least one allowed project");
    expect(screen.getByRole("button", { name: "Pair an iPhone…" })).toBeDisabled();
  });

  it("renders Chinese (zh-CN) pairing scope controls, empty-projects hint, and updates state cleanly", async () => {
    const status = makeStatus({
      devices: [
        {
          id: "dev-full",
          transport: "relay",
          name: "个人 iPhone",
          expiresAt: "2027-02-18T00:00:00.000Z",
          accessMode: "read-only",
          allowedProjectIds: ["proj-alpha", "proj-beta"],
        } as MobileSettingsStatus["devices"][number],
      ],
    });
    const invoke = vi.fn(async (_channel: string, _payload?: unknown) => status);
    const onScopeChange = vi.fn<(scope: MobilePairingScope) => void>();

    render(
      <PhoneSettingsPage
        language="zh-CN"
        invoke={invoke as never}
        initialPairingScope={{ accessMode: "read-only" }}
        onPairingScopeChange={onScopeChange}
      />,
    );

    expect(await screen.findByText("配对权限范围")).toBeInTheDocument();
    const accessSelect = screen.getByLabelText("访问权限");
    expect(accessSelect).toHaveValue("read-only");
    expect(screen.getByText(/禁止发送输入或执行写入操作/)).toBeInTheDocument();
    expect(screen.getByText("2 个项目")).toBeInTheDocument();

    // Switch back to Full Access
    fireEvent.change(accessSelect, { target: { value: "full" } });
    expect(accessSelect).toHaveValue("full");
    expect(screen.getByText(/手机可查看并控制终端/)).toBeInTheDocument();
    expect(onScopeChange).toHaveBeenLastCalledWith({ accessMode: "full" });

    // Toggle project restriction with empty project list fails closed: shows alert and disables Pair button
    const restrictSwitch = screen.getByRole("switch", { name: "限制允许访问的项目" });
    fireEvent.click(restrictSwitch);
    expect(screen.getByRole("alert")).toHaveTextContent(/暂无可选项目/);
    const pairButton = screen.getByRole("button", { name: "连接 iPhone…" });
    expect(pairButton).toBeDisabled();
    fireEvent.click(pairButton);
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.pair, expect.anything());

    // Turning off project restriction re-enables pairing
    fireEvent.click(restrictSwitch);
    expect(pairButton).toBeEnabled();
    fireEvent.click(pairButton);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.pair, {
        accessMode: "full",
      }),
    );
  });

  it("fails closed in English when project restriction is enabled with zero available projects", async () => {
    const status = makeStatus();
    const invoke = vi.fn(async (_channel: string, _payload?: unknown) => status);

    render(
      <PhoneSettingsPage
        language="en"
        invoke={invoke as never}
        availableProjects={[]}
        initialPairingScope={{ accessMode: "read-only", allowedProjectIds: [] }}
      />,
    );

    expect(await screen.findByText("Pairing permissions")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Restrict allowed projects" })).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Open at least one project, or turn off “Restrict allowed projects” before pairing/,
    );
    const pairButton = screen.getByRole("button", { name: "Pair an iPhone…" });
    expect(pairButton).toBeDisabled();
    fireEvent.click(pairButton);
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.pair, expect.anything());
  });
});
