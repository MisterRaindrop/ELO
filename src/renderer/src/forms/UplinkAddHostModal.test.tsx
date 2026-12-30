// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type { UplinkCreateUpCommandResult, UplinkUpTicketSummary } from "../../../shared/uplink/contracts";
import { UplinkAddHostModal } from "./UplinkAddHostModal";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeTicket(overrides: Partial<UplinkUpTicketSummary> = {}): UplinkUpTicketSummary {
  return {
    ticketId: "tkt_01",
    tokenHash: "a".repeat(64),
    spaceId: "spc_home",
    relayUrl: "https://relay.example.com",
    autoSshKey: true,
    command: "curl -fsSL https://relay.example.com/dl/abc | sh",
    stage: "waiting-remote",
    createdAt: new Date().toISOString(),
    registrationExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

describe("UplinkAddHostModal", () => {
  it("generates an up command, copies it, and advances stages on poll until ready", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onHostReady = vi.fn();
    let pollCount = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [];
      if (channel === uplinkChannels.upCreateCommand) {
        const result: UplinkCreateUpCommandResult = {
          ticket: makeTicket(),
          relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1"],
        };
        return result;
      }
      if (channel === uplinkChannels.upPollTicket) {
        pollCount += 1;
        return makeTicket({
          stage: pollCount === 1 ? "verified" : "ready",
          hostname: "dev-gpu-01",
          uplinkHostId: "host_0123456789abcdef",
          localHostId: "host-local-1",
        });
      }
      return undefined;
    });

    render(
      <UplinkAddHostModal
        open
        language="zh-CN"
        onClose={vi.fn()}
        onHostReady={onHostReady}
        invoke={invoke as never}
        pollIntervalMs={60_000}
      />,
    );

    const generateButton = await screen.findByRole("button", { name: "生成一行接入命令" });
    expect(screen.getByRole("dialog", { name: "通过 up 命令添加 Linux / macOS 主机" })).toBeTruthy();
    expect(screen.getByText(/Linux \/ macOS 主机的终端.*远程登录/)).toBeTruthy();
    fireEvent.click(generateButton);

    const commandEl = await screen.findByTestId("uplink-up-command");
    expect(screen.getByText("在远端 Linux / macOS 终端执行以下命令：")).toBeTruthy();
    expect(commandEl.textContent).toContain("https://relay.example.com/dl/abc");

    fireEvent.click(screen.getByRole("button", { name: "复制命令" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
        text: "curl -fsSL https://relay.example.com/dl/abc | sh",
      }),
    );
    expect(writeText).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "立即检查状态" }));
    await screen.findByText(/dev-gpu-01/);

    fireEvent.click(screen.getByRole("button", { name: "立即检查状态" }));
    await waitFor(() => expect(onHostReady).toHaveBeenCalledWith("host-local-1"));
    expect(screen.getByText(/已就绪，可直接打开终端/)).toBeTruthy();
  });

  it("shows a clear warning when the relay lacks required 1.5A capabilities", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [];
      if (channel === uplinkChannels.upCreateCommand) {
        return {
          ticket: makeTicket(),
          relayCapabilities: [],
        } satisfies UplinkCreateUpCommandResult;
      }
      return undefined;
    });

    render(
      <UplinkAddHostModal
        open
        language="zh-CN"
        onClose={vi.fn()}
        invoke={invoke as never}
        pollIntervalMs={60_000}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "生成一行接入命令" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("artifacts_v1");
    expect(alert.textContent).toContain("by_token_v1");
    expect(alert.textContent).toContain("reattest_v1");
  });

  it("warns when only reattest_v1 is missing", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [];
      if (channel === uplinkChannels.upCreateCommand) {
        return { ticket: makeTicket(), relayCapabilities: ["artifacts_v1", "by_token_v1"] };
      }
    });
    render(<UplinkAddHostModal open language="en" onClose={vi.fn()} invoke={invoke as never} />);
    fireEvent.click(await screen.findByRole("button", { name: "Generate one-line command" }));
    expect((await screen.findByRole("alert")).textContent).toContain("(reattest_v1)");
  });

  it.each([false, true])("only checks SSH ready for verified login on a partial host (sshLogin=%s)", async (sshLogin) => {
    const pending = makeTicket({ stage: "verified", command: "", registrationExpiresAt: new Date(0).toISOString() });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [pending];
      if (channel === uplinkChannels.upPollTicket) {
        return makeTicket({
          ...pending, stage: "partial", localHostId: "host-local-1",
          capabilities: {
            checkedAt: pending.createdAt, controlOnline: true, sshLogin, remoteExec: sshLogin,
            interactiveTerminal: sshLogin, daemonSocketForward: false, previewForward: false,
            autopilotReverseForward: false, persistence: "launchd", warnings: [],
          },
        });
      }
    });
    render(<UplinkAddHostModal open language="en" onClose={vi.fn()} invoke={invoke as never} />);
    const check = await screen.findByRole("button", { name: "Check status now" });
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
    expect(screen.queryByTestId("uplink-up-command")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    fireEvent.click(check);
    await screen.findByText("Partially ready");
    const ssh = screen.getByText("SSH ready");
    expect(ssh.classList.contains("uplink-stage-chip--done")).toBe(sshLogin);
    expect(Boolean(ssh.querySelector("svg"))).toBe(sshLogin);
    expect(screen.queryByTestId("uplink-up-command")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
  });

  it("expires a waiting command while open, keeps discovery available and regenerates a new ticket", async () => {
    vi.useFakeTimers();
    const ticket = makeTicket({
      autoSshKey: false, withCore: false, registrationExpiresAt: new Date(Date.now() + 1_000).toISOString(),
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [ticket];
      if (channel === uplinkChannels.upCancelTicket) return { ok: true };
      if (channel === uplinkChannels.upCreateCommand) return {
        ticket: makeTicket({ ticketId: "tkt_02", command: "fresh command" }),
        relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1"],
      };
    });
    await act(async () => {
      render(<UplinkAddHostModal open language="en" onClose={vi.fn()} invoke={invoke as never} pollIntervalMs={60_000} />);
    });
    expect(screen.getByTestId("uplink-up-command").textContent).toBe(ticket.command);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByRole("alert").textContent).toContain("expired");
    expect(screen.queryByTestId("uplink-up-command")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    expect(screen.getByRole("button", { name: "Check status now" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Regenerate" })); });
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.upCancelTicket, { ticketId: ticket.ticketId });
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.upCreateCommand, { autoSshKey: false, withCore: false });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("uplink-up-command").textContent).toBe("fresh command");
  });

  it("resumes an existing pending ticket and allows cancelling it", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) {
        return [makeTicket({ stage: "discovered", hostname: "lab-02" })];
      }
      if (channel === uplinkChannels.upCancelTicket) return { ok: true };
      return undefined;
    });

    render(
      <UplinkAddHostModal
        open
        language="en"
        onClose={vi.fn()}
        invoke={invoke as never}
        pollIntervalMs={60_000}
      />,
    );

    await screen.findByTestId("uplink-up-command");
    expect(screen.getByRole("dialog", { name: "Add Linux / macOS host via up command" })).toBeTruthy();
    expect(screen.getByText(/terminal on your Linux or macOS host.*Remote Login/)).toBeTruthy();
    expect(screen.getByText("Run this command on your Linux or macOS host:")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel ticket" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(uplinkChannels.upCancelTicket, { ticketId: "tkt_01" }),
    );
    await screen.findByRole("button", { name: "Generate one-line command" });
  });

  it("copies the up command via native clipboard IPC even when browser clipboard is denied", async () => {
    const denied = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: denied },
      configurable: true,
    });
    const ticket = makeTicket();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.upListTickets) return [ticket];
      if (channel === ipcChannels.clipboardWriteText) return undefined;
      return undefined;
    });

    render(
      <UplinkAddHostModal
        open
        language="zh-CN"
        onClose={vi.fn()}
        invoke={invoke as never}
        pollIntervalMs={60_000}
      />,
    );

    await screen.findByTestId("uplink-up-command");
    fireEvent.click(screen.getByRole("button", { name: "复制命令" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: ticket.command }),
    );
    expect(await screen.findByRole("button", { name: "已复制命令" })).toBeTruthy();
    expect(denied).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
