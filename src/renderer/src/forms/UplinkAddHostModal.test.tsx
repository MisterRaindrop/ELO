// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uplinkChannels } from "../../../shared/uplink/channels";
import type { UplinkCreateUpCommandResult, UplinkUpTicketSummary } from "../../../shared/uplink/contracts";
import { UplinkAddHostModal } from "./UplinkAddHostModal";

afterEach(() => {
  cleanup();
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
    createdAt: "2026-12-17T06:00:00.000Z",
    registrationExpiresAt: "2026-12-17T06:10:00.000Z",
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
    fireEvent.click(generateButton);

    const commandEl = await screen.findByTestId("uplink-up-command");
    expect(commandEl.textContent).toContain("https://relay.example.com/dl/abc");

    fireEvent.click(screen.getByRole("button", { name: "复制命令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("curl -fsSL https://relay.example.com/dl/abc | sh"));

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
    fireEvent.click(screen.getByRole("button", { name: "Cancel ticket" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(uplinkChannels.upCancelTicket, { ticketId: "tkt_01" }),
    );
    await screen.findByRole("button", { name: "Generate one-line command" });
  });
});
