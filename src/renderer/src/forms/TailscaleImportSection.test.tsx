// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../../shared/contracts";
import type { TailscaleDiscoveryResult } from "../../../shared/uplink/contracts";
import { TailscaleImportSection, draftFromTailscalePeer } from "./TailscaleImportSection";

afterEach(cleanup);

const existingHost: HostRecord = {
  id: "h-existing",
  displayName: "Existing",
  address: "100.64.0.2",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("TailscaleImportSection", () => {
  it("filters out self and already-added peers and emits draft on import", async () => {
    const discovery: TailscaleDiscoveryResult = {
      available: true,
      backendState: "Running",
      peers: [
        { id: "self", hostName: "my-mac", dnsName: "my-mac.ts.net", tailscaleIps: ["100.64.0.1"], ipv4: "100.64.0.1", os: "macOS", online: true, isSelf: true, tags: [] },
        { id: "p1", hostName: "existing-box", dnsName: "existing.ts.net", tailscaleIps: ["100.64.0.2"], ipv4: "100.64.0.2", os: "linux", online: true, isSelf: false, tags: [] },
        { id: "p2", hostName: "gpu-dev", dnsName: "gpu-dev.tail123.ts.net", tailscaleIps: ["100.64.0.9"], ipv4: "100.64.0.9", os: "linux", online: true, isSelf: false, tags: ["tag:gpu"] },
      ],
    };
    const onAddDraft = vi.fn();
    render(
      <TailscaleImportSection
        hosts={[existingHost]}
        localUser="alice"
        language="zh-CN"
        onAddDraft={onAddDraft}
        invoke={vi.fn(async () => discovery) as never}
      />,
    );

    expect(await screen.findByText("gpu-dev")).toBeTruthy();
    expect(screen.queryByText("my-mac")).toBeNull();
    expect(screen.queryByText("existing-box")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "添加 gpu-dev" }));
    expect(onAddDraft).toHaveBeenCalledWith(draftFromTailscalePeer(discovery.peers[2]!, "alice"));
    expect(onAddDraft).toHaveBeenCalledWith({
      displayName: "gpu-dev",
      address: "gpu-dev.tail123.ts.net",
      sshPort: 22,
      username: "alice",
      authKind: "ssh-agent",
      preferredTransport: "ssh",
    });
  });

  it("shows unavailable state when tailscale is not running", async () => {
    render(
      <TailscaleImportSection
        hosts={[]}
        language="en"
        onAddDraft={vi.fn()}
        invoke={vi.fn(async () => ({ available: false, peers: [] })) as never}
      />,
    );
    expect(await screen.findByText(/No running Tailscale client detected/)).toBeTruthy();
  });
});
