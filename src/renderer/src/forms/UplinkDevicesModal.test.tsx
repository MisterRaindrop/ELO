// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import { formatOobDevicePairingUri } from "../../../shared/uplink/pairing-uri";
import { encodeRecoveryKitCode } from "../../../shared/uplink/recovery-kit";
import { UplinkDevicesModal } from "./UplinkDevicesModal";

afterEach(cleanup);

describe("UplinkDevicesModal", () => {
  it("initializes Primary Owner lazily, shows Recovery Kit once, and supports OOB iPhone pairing", async () => {
    const code = encodeRecoveryKitCode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
    const pairUri = formatOobDevicePairingUri({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_1",
      enrollToken: "a".repeat(64),
      pairingSecret: "AAAAAAAAAAAAAAAAAAAAAA",
      ownerPub: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      rootEpoch: 1,
      deviceType: "ios",
    });

    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) {
        return {
          anchored: false,
          isPrimaryOwner: false,
          rosterVersion: 0,
          devices: [],
          hosts: [],
          relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1"],
        };
      }
      if (channel === uplinkChannels.rosterInitOwner) {
        return {
          ownerStatus: {
            anchored: true,
            isPrimaryOwner: true,
            ownerPub: "owner_pub",
            ownerPubDigest: "1234567890abcdef",
            rootEpoch: 1,
            ownerClientId: "cli_owner",
            rosterVersion: 1,
            devices: [
              {
                client_id: "cli_owner",
                grant_id: "grt_owner",
                name: "Primary Mac",
                device_type: "macos",
                client_pub: "pub_owner",
                allowed_targets: ["ssh", "core"],
                mobile_scope: "full-control",
              },
            ],
            hosts: [],
            relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1"],
          },
          recoveryKit: {
            v: 1,
            code,
            spaceId: "spc_1",
            relayUrl: "https://relay.example.com",
            rootEpoch: 1,
            ownerPub: "owner_pub",
            ownerPubDigest: "1234567890abcdef",
            createdAt: "2026-12-17T08:00:00Z",
          },
          migratedHostIds: ["host_1"],
          failedHostMigrations: [],
        };
      }
      if (channel === uplinkChannels.pairCreateSession) {
        return {
          sessionId: "sess_1",
          tokenHash: "b".repeat(64),
          deviceType: "ios",
          deviceName: "My iPhone",
          allowedTargets: ["core"],
          mobileScope: "full-control",
          pairingUri: pairUri,
          expiresAt: "2026-12-17T08:10:00Z",
          stage: "waiting-device",
        };
      }
      throw new Error(`Unexpected channel: ${channel}`);
    });

    render(<UplinkDevicesModal open language="en" onClose={vi.fn()} invoke={invoke as never} />);

    const initButton = await screen.findByRole("button", { name: /Initialize Multi-Device Owner/i });
    fireEvent.click(initButton);

    expect((await screen.findByTestId("recovery-kit-code")).textContent).toContain(code);

    const pairButton = screen.getByRole("button", { name: /Generate One-Time Pairing Link/i });
    fireEvent.click(pairButton);

    expect((await screen.findByTestId("oob-pairing-uri")).textContent).toContain("elo-uplink://pair/v1?");
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.pairCreateSession, {
      deviceType: "ios",
      allowedTargets: ["core"],
      mobileScope: "full-control",
    });
  });

  it("displays honest 5-state revocation report when revoking a secondary device", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) {
        return {
          anchored: true,
          isPrimaryOwner: true,
          ownerClientId: "cli_owner",
          rootEpoch: 1,
          rosterVersion: 2,
          devices: [
            {
              client_id: "cli_owner",
              grant_id: "grt_owner",
              name: "Primary Mac",
              device_type: "macos",
              client_pub: "pub_owner",
              allowed_targets: ["ssh", "core"],
              mobile_scope: "full-control",
            },
            {
              client_id: "cli_phone",
              grant_id: "grt_phone",
              name: "iPhone 16",
              device_type: "ios",
              client_pub: "pub_phone",
              allowed_targets: ["core"],
              mobile_scope: "full-control",
            },
          ],
          hosts: [],
          relayCapabilities: ["roster_v1", "oob_pair_v1"],
        };
      }
      if (channel === uplinkChannels.rosterRevokeDevice) {
        return {
          clientId: "cli_phone",
          grantId: "grt_phone",
          rosterVersion: 3,
          steps: {
            relayClientRevoked: "done",
            rosterPublished: "done",
            hostsAppliedRemoval: [{ hostId: "host_1", status: "done" }],
            uplinkTunnelsTerminated: "done",
            directLanSshBoundaryNote: "Direct LAN SSH sessions are outside Uplink's live-kill boundary.",
          },
        };
      }
      throw new Error(`Unexpected channel: ${channel}`);
    });

    render(<UplinkDevicesModal open language="en" onClose={vi.fn()} invoke={invoke as never} />);
    const revokeBtn = await screen.findByRole("button", { name: /^Revoke$/i });
    expect(revokeBtn.className).toContain("button-danger");
    fireEvent.click(revokeBtn);

    await waitFor(() => {
      expect(screen.getByText(/Revocation Report \(Roster v3\)/i)).toBeTruthy();
      expect(screen.getByText(/Direct LAN SSH sessions are outside Uplink's live-kill boundary/i)).toBeTruthy();
    });
    confirmSpy.mockRestore();
  });

  it("renders as a native dialog card, closes on Escape, and shows inline validation on Join/Recovery tabs", async () => {
    const onClose = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) {
        return {
          anchored: false,
          isPrimaryOwner: false,
          rosterVersion: 0,
          devices: [],
          hosts: [],
          relayCapabilities: ["roster_v1", "oob_pair_v1"],
        };
      }
      throw new Error(`Unexpected channel: ${channel}`);
    });

    render(<UplinkDevicesModal open language="en" onClose={onClose} invoke={invoke as never} />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("dialog-card");
    expect(dialog.className).toContain("dialog-card--wide");

    fireEvent.click(screen.getByRole("tab", { name: /Join with Link/i }));
    const joinTextarea = screen.getByPlaceholderText("elo-uplink://pair/v1?url=...");
    fireEvent.change(joinTextarea, { target: { value: "not-a-pairing-uri" } });
    expect(joinTextarea.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/Invalid pairing link/i);

    fireEvent.click(screen.getByRole("tab", { name: /Recovery Kit/i }));
    const rkInput = screen.getByPlaceholderText("ELO-RK1-XXXXX-...");
    fireEvent.change(rkInput, { target: { value: "BAD-CODE" } });
    expect(rkInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toMatch(/Invalid Recovery Kit format/i);

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("copies Recovery Kit and pairing URI via native clipboard IPC when browser clipboard is denied", async () => {
    const denied = vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: denied },
      configurable: true,
    });
    const code = encodeRecoveryKitCode(Uint8Array.from({ length: 32 }, (_, i) => i + 2));
    const pairUri = formatOobDevicePairingUri({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_1",
      enrollToken: "c".repeat(64),
      pairingSecret: "AAAAAAAAAAAAAAAAAAAAAA",
      ownerPub: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      rootEpoch: 1,
      deviceType: "ios",
    });

    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) {
        return {
          anchored: false,
          isPrimaryOwner: false,
          rosterVersion: 0,
          devices: [],
          hosts: [],
          relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1"],
        };
      }
      if (channel === uplinkChannels.rosterInitOwner) {
        return {
          ownerStatus: {
            anchored: true,
            isPrimaryOwner: true,
            ownerPub: "owner_pub",
            ownerPubDigest: "1234567890abcdef",
            rootEpoch: 1,
            ownerClientId: "cli_owner",
            rosterVersion: 1,
            devices: [],
            hosts: [],
            relayCapabilities: ["artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1"],
          },
          recoveryKit: {
            v: 1,
            code,
            spaceId: "spc_1",
            relayUrl: "https://relay.example.com",
            rootEpoch: 1,
            ownerPub: "owner_pub",
            ownerPubDigest: "1234567890abcdef",
            createdAt: "2026-12-17T08:00:00Z",
          },
          migratedHostIds: [],
          failedHostMigrations: [],
        };
      }
      if (channel === uplinkChannels.pairCreateSession) {
        return {
          sessionId: "sess_copy",
          tokenHash: "d".repeat(64),
          deviceType: "ios",
          deviceName: "My iPhone",
          allowedTargets: ["core"],
          mobileScope: "full-control",
          pairingUri: pairUri,
          expiresAt: "2026-12-17T08:10:00Z",
          stage: "waiting-device",
        };
      }
      if (channel === ipcChannels.clipboardWriteText) return undefined;
      throw new Error(`Unexpected channel: ${channel}`);
    });

    render(<UplinkDevicesModal open language="zh-CN" onClose={vi.fn()} invoke={invoke as never} />);
    fireEvent.click(await screen.findByRole("button", { name: "初始化多设备管理并生成 Recovery Kit" }));
    await screen.findByTestId("recovery-kit-code");

    fireEvent.click(screen.getByRole("button", { name: "复制完整 Recovery Kit" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: expect.stringContaining(code) }),
    );

    fireEvent.click(screen.getByRole("button", { name: /生成一次性配对链接/ }));
    await screen.findByTestId("oob-pairing-uri");
    fireEvent.click(screen.getByRole("button", { name: "复制配对链接" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: pairUri }),
    );
    expect(denied).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
