// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { uplinkChannels } from "../../../shared/uplink/channels";
import { formatOobDevicePairingUri } from "../../../shared/uplink/pairing-uri";
import { encodeRecoveryKitCode } from "../../../shared/uplink/recovery-kit";
import { ConfirmSheetHost } from "../components/ConfirmSheet";
import { UplinkDevicesModal } from "./UplinkDevicesModal";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("UplinkDevicesModal", () => {
  it("initializes Primary Owner lazily, shows the first Recovery Kit, and supports OOB iPhone pairing", async () => {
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
      if (channel === uplinkChannels.rosterAppleKeychainStatus) {
        return { available: false, reason: "missing-entitlement", savedKits: [] };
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

    expect(await screen.findByText(/provisioning profile/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save to Apple iCloud Keychain" }) as HTMLButtonElement).disabled).toBe(true);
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

describe("Recovery Kit backup and restore", () => {
  const ownerStatus = {
    anchored: true, isPrimaryOwner: true, rosterVersion: 3, devices: [], hosts: [],
    ownerPubDigest: "1234567890abcdef", rootEpoch: 2, relayCapabilities: ["roster_v1", "oob_pair_v1"],
  };
  const summary = {
    spaceId: "spc_1", relayUrl: "https://relay.test:8443", rootEpoch: 2,
    ownerPubDigest: ownerStatus.ownerPubDigest, createdAt: "2026-12-28T00:00:00Z",
  };
  const bundle = { ...summary, v: 1, code: encodeRecoveryKitCode(new Uint8Array(32)), ownerPub: "pub" };
  const keychainStatus = { available: true, savedKits: [summary] };

  it("re-opens, saves without a renderer payload, and clears the displayed kit on close", async () => {
    let saved = false;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) return ownerStatus;
      if (channel === uplinkChannels.rosterExportRecoveryKit) return bundle;
      if (channel === uplinkChannels.rosterAppleKeychainStatus) {
        return saved ? keychainStatus : { available: true, savedKits: [{ ...summary, rootEpoch: 1 }] };
      }
      if (channel === uplinkChannels.rosterSaveRecoveryKitToAppleKeychain) {
        saved = true;
        return { ownerStatus: { ...ownerStatus, recoveryKitAcknowledged: true }, keychainStatus };
      }
      throw new Error("Unexpected channel");
    });
    const dialog = (open: boolean) => <UplinkDevicesModal open={open} language="zh-CN" onClose={vi.fn()} invoke={invoke as never} />;
    const { rerender } = render(dialog(true));
    const view = () => screen.findByRole("button", { name: "查看 / 备份 Recovery Kit" });
    fireEvent.click(await view());
    expect((await screen.findByTestId("recovery-kit-code")).textContent).toBe(bundle.code);
    const save = screen.getByRole("button", { name: "保存到苹果 iCloud 钥匙串" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(screen.queryByText("已保存到苹果钥匙串")).toBeNull();
    fireEvent.click(save);
    expect(await screen.findByText("已保存到苹果钥匙串")).toBeTruthy();
    expect(screen.getByText(/端到端加密/)).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.rosterSaveRecoveryKitToAppleKeychain);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(bundle.code);
    rerender(dialog(false));
    rerender(dialog(true));
    await view();
    expect(screen.queryByTestId("recovery-kit-code")).toBeNull();
    fireEvent.click(await view());
    expect(await screen.findByText("已保存到苹果钥匙串")).toBeTruthy();
    expect((screen.getByRole("button", { name: "保存到苹果 iCloud 钥匙串" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "隐藏" }));
    expect(screen.queryByTestId("recovery-kit-code")).toBeNull();
  });

  it("offers saved Spaces to a secondary Mac, confirms takeover, and sends only the selected ID and optional key", async () => {
    const onSpaceChanged = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) return { ...ownerStatus, isPrimaryOwner: false };
      if (channel === uplinkChannels.rosterAppleKeychainStatus) {
        return { available: true, savedKits: [summary, { ...summary, spaceId: "spc_2", relayUrl: "https://other.test" }] };
      }
      if (channel === uplinkChannels.rosterRecoverOwnerFromAppleKeychain) return { ownerStatus };
      throw new Error("Unexpected channel");
    });
    render(<>
      <UplinkDevicesModal open language="en" onClose={vi.fn()} invoke={invoke as never} onSpaceChanged={onSpaceChanged} />
      <ConfirmSheetHost language="en" />
    </>);
    await screen.findByText("Secondary (read-only)");
    expect(screen.queryByRole("button", { name: "View / Backup Recovery Kit" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Recovery Kit" }));
    const buttons = await screen.findAllByRole("button", { name: "Recover from Apple Keychain" });
    expect(buttons).toHaveLength(2);
    expect(screen.getByText("relay.test:8443")).toBeTruthy();
    expect(screen.getAllByText("Owner epoch 2 · 1234567890abcdef")).toHaveLength(2);
    expect(screen.getByPlaceholderText("ELO-RK1-XXXXX-...")).toBeTruthy();
    fireEvent.click(buttons[0]);
    expect((await screen.findByRole("alertdialog")).textContent).toMatch(/spc_1.*relay.test:8443.*revoke/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(invoke).not.toHaveBeenCalledWith(uplinkChannels.rosterRecoverOwnerFromAppleKeychain, expect.anything());
    fireEvent.change(screen.getAllByLabelText("Space key (only for enrollment)")[1], { target: { value: "new-mac" } });
    fireEvent.click(buttons[1]);
    expect((await screen.findByRole("alertdialog")).textContent).toMatch(/spc_2.*other.test.*revoke/);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(onSpaceChanged).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.rosterRecoverOwnerFromAppleKeychain, { spaceId: "spc_2", spaceKey: "new-mac" });
    expect(screen.getByRole("button", { name: "View / Backup Recovery Kit" })).toBeTruthy();
    expect(screen.queryByTestId("recovery-kit-code")).toBeNull();
  });

  it("keeps manual bundle recovery usable without Apple Keychain", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === uplinkChannels.rosterGetStatus) return { ...ownerStatus, isPrimaryOwner: false };
      if (channel === uplinkChannels.rosterAppleKeychainStatus) return { available: false, reason: "unsupported-platform", savedKits: [] };
      if (channel === uplinkChannels.rosterRecoverOwner) return { ownerStatus };
      throw new Error("Unexpected channel");
    });
    render(<UplinkDevicesModal open language="en" onClose={vi.fn()} invoke={invoke as never} />);
    await screen.findByText("Secondary (read-only)");
    fireEvent.click(screen.getByRole("tab", { name: "Recovery Kit" }));
    expect(screen.queryByRole("button", { name: "Recover from Apple Keychain" })).toBeNull();
    const recoveryCode = JSON.stringify(bundle);
    fireEvent.change(screen.getByPlaceholderText("ELO-RK1-XXXXX-..."), { target: { value: recoveryCode } });
    fireEvent.click(screen.getByRole("button", { name: "Verify Recovery Kit & Promote This Mac" }));
    await screen.findByRole("button", { name: "View / Backup Recovery Kit" });
    expect(invoke).toHaveBeenCalledWith(uplinkChannels.rosterRecoverOwner, { recoveryCode });
  });
});
