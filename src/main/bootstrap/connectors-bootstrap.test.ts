import { describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { coreHostId } from "../../shared/execution-contracts";
import { resolveLocalCliHost } from "./connectors-bootstrap";

const loopback: HostRecord = {
  id: "local", displayName: "My computer", address: "localhost", sshPort: 22, username: "dev",
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};

describe("resolveLocalCliHost", () => {
  it("returns the saved host for the local user and default SSH port", async () => {
    const list = async () => [
      { ...loopback, id: "other-user", username: "guest" },
      { ...loopback, id: "forwarded-port", sshPort: 2222 },
      loopback,
    ];
    await expect(resolveLocalCliHost({ list }, "dev")).resolves.toBe(loopback);
  });

  it("supplies a loopback host for direct CLI calls without a saved host", async () => {
    const list = async () => [{ ...loopback, id: "remote", address: "192.0.2.1" }];
    await expect(resolveLocalCliHost({ list }, "dev")).resolves.toMatchObject({
      id: coreHostId, address: "127.0.0.1", sshPort: 22, username: "dev", authKind: "ssh-agent",
    });
  });
});
