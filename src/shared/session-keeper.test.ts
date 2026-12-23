import { describe, expect, it } from "vitest";
import { daemonKeeperAvailable, hostSessionKeeper, isKeptSession, isLocalHost, proposedSessionKeeper } from "./session-keeper";

const mac = { address: "127.0.0.1", sshPort: 22, username: "me" };

describe("this Mac", () => {
  it("is a loopback address on ssh port 22 (or none) as the user Moshi runs as", () => {
    expect(isLocalHost(mac, "me")).toBe(true);
    expect(isLocalHost({ ...mac, address: " LOCALHOST " }, "me")).toBe(true);
    expect(isLocalHost({ ...mac, address: "::1" }, "me")).toBe(true);
    expect(isLocalHost({ address: "127.0.0.1", username: "me" }, "me")).toBe(true);
  });

  it("is not a port forward on a loopback address, another account, or an unknown user", () => {
    // A VM forwarded to 127.0.0.1:2222 is another machine.
    expect(isLocalHost({ ...mac, sshPort: 2222 }, "me")).toBe(false);
    expect(isLocalHost({ ...mac, username: "root" }, "me")).toBe(false);
    expect(isLocalHost({ ...mac, address: "192.0.2.10" }, "me")).toBe(false);
    expect(isLocalHost(mac, undefined)).toBe(false);
  });
});

describe("session keeper", () => {
  it("keeps tmux for a record without a choice, this Mac's included, and proposes the daemon only for a new Mac", () => {
    expect(hostSessionKeeper(mac, "me")).toBe("tmux");
    expect(hostSessionKeeper({ address: "192.0.2.10" }, "me")).toBe("tmux");
    expect(proposedSessionKeeper(mac, "me", true)).toBe("daemon");
    expect(proposedSessionKeeper(mac, "me", false)).toBe("tmux");
    expect(proposedSessionKeeper({ ...mac, sessionKeeper: "daemon" }, "me", false)).toBe("daemon");
    expect(proposedSessionKeeper({ ...mac, sessionKeeper: "tmux" }, "me", true)).toBe("tmux");
    expect(proposedSessionKeeper({ ...mac, sshPort: 2222 }, "me", true)).toBe("tmux");
  });

  it("keeps a saved choice on any host; the daemon may be chosen for remote hosts too", () => {
    expect(hostSessionKeeper({ ...mac, sessionKeeper: "tmux" }, "me")).toBe("tmux");
    expect(hostSessionKeeper({ ...mac, sessionKeeper: "daemon" }, "me")).toBe("daemon");
    expect(hostSessionKeeper({ address: "devbox", sessionKeeper: "daemon" }, "me")).toBe("daemon");
    expect(hostSessionKeeper({ ...mac, sshPort: 2222, sessionKeeper: "daemon" }, "me")).toBe("daemon");
    expect(daemonKeeperAvailable({ address: "devbox" }, "me")).toBe(true);
    expect(daemonKeeperAvailable(mac, "me")).toBe(true);
    // A new remote host still starts on tmux; an edited one keeps its choice.
    expect(proposedSessionKeeper({ address: "devbox" }, "me", true)).toBe("tmux");
    expect(proposedSessionKeeper({ address: "devbox", sessionKeeper: "daemon" }, "me", false)).toBe("daemon");
  });

  it("treats tmux and daemon sessions as kept, shells and ccmux not", () => {
    expect(isKeptSession({ provider: "tmux" })).toBe(true);
    expect(isKeptSession({ provider: "moshi" })).toBe(true);
    expect(isKeptSession({ provider: "shell" })).toBe(false);
    expect(isKeptSession({ provider: "ccmux" })).toBe(false);
  });
});
