// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uplinkChannels } from "../../../shared/uplink/channels";
import { UplinkSpaceSettingsCard, parseUplinkQuickImportLink } from "./UplinkSpaceSettingsCard";

afterEach(cleanup);

describe("UplinkSpaceSettingsCard", () => {
  it("parses elo-uplink:// quick-import links", () => {
    const parsed = parseUplinkQuickImportLink(
      "elo-uplink://?url=wss%3A%2F%2Frelay.example.com%2Fws&space=space_prod&key=sec123&fp=ABCDEF",
    );
    expect(parsed).toEqual({
      relayUrl: "wss://relay.example.com/ws",
      spaceId: "space_prod",
      spaceKey: "sec123",
      fingerprint: "abcdef",
    });
    expect(parseUplinkQuickImportLink("https://not-uplink")).toBeUndefined();
    const v1 = parseUplinkQuickImportLink(
      `elo-uplink://v1?url=https%3A%2F%2Frelay.example.com&space=spc_v1&key=0123456789abcdef&fp=${"a".repeat(64)}`,
    );
    expect(v1).toEqual({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_v1",
      spaceKey: "0123456789abcdef",
      fingerprint: "a".repeat(64),
    });
  });

  it("populates fields from quick import link and saves space settings", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === uplinkChannels.getSpace) return undefined;
      if (channel === uplinkChannels.saveSpace) {
        return { ...(payload as object), clientId: "cli_mac01" };
      }
      return { ok: true, latencyMs: 18 };
    });

    render(<UplinkSpaceSettingsCard language="zh-CN" invoke={invoke as never} />);
    const quickInput = await screen.findByPlaceholderText(/elo-uplink:\/\//);
    fireEvent.change(quickInput, {
      target: { value: "elo-uplink://?url=wss%3A%2F%2Frelay.example.com&space=space_demo&key=mykey" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存空间配置" }));
    expect(await screen.findByText("中继空间配置已保存。")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(
      uplinkChannels.saveSpace,
      expect.objectContaining({
        relayUrl: "wss://relay.example.com",
        spaceId: "space_demo",
        spaceKey: "mykey",
        enabled: true,
      }),
    );
  });

  it("keeps manual fields collapsed by default and toggles expand/collapse", async () => {
    const invoke = vi.fn(async () => undefined);
    render(<UplinkSpaceSettingsCard language="en" invoke={invoke as never} />);

    const toggle = await screen.findByRole("button", { name: /Manual \/ Edit fields/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByPlaceholderText("https://relay.example.com:8443")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByPlaceholderText("https://relay.example.com:8443")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Hide manual fields/i }));
    expect(screen.queryByPlaceholderText("https://relay.example.com:8443")).toBeNull();
  });

  it("shows inline feedback for invalid quick-import links and displays summary pills for valid links", async () => {
    const invoke = vi.fn(async () => undefined);
    render(<UplinkSpaceSettingsCard language="en" invoke={invoke as never} />);

    const quickInput = await screen.findByPlaceholderText(/elo-uplink:\/\//);
    fireEvent.change(quickInput, { target: { value: "https://not-a-valid-uplink-link" } });
    expect(quickInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/Unrecognized link/i);

    const fp = "a".repeat(64);
    fireEvent.change(quickInput, {
      target: {
        value: `elo-uplink://v1?url=https%3A%2F%2Frelay.example.com%3A8443&space=spc_lab&key=0123456789abcdef&fp=${fp}`,
      },
    });
    expect(quickInput.getAttribute("aria-invalid")).toBe("false");
    expect(screen.queryByText(/Unrecognized link/i)).toBeNull();

    const summary = screen.getByLabelText("Current relay summary");
    expect(summary.textContent).toContain("relay.example.com:8443");
    expect(summary.textContent).toContain("spc_lab");
    expect(summary.textContent).toContain("TLS pinned");
    expect(summary.textContent).toContain("Space Key loaded");
    expect(screen.getAllByRole("switch")).toHaveLength(2);
  });

  it("shows Disabled instead of Enrolled when an enrolled Space is disabled", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.getSpace) {
        return {
          relayUrl: "https://relay.example.com",
          spaceId: "space_demo",
          bypassSystemProxy: true,
          enabled: false,
          clientId: "cli_mac01",
        };
      }
      return undefined;
    });

    render(<UplinkSpaceSettingsCard language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText("已停用")).toBeTruthy();
    expect(screen.queryByText("已接入")).toBeNull();
  });
});
