import { describe, expect, it } from "vitest";
import {
  buildTerminalCommand,
  buildTmuxAttachCommand,
  quoteForPosixShell,
} from "./command";
import type { ResolvedTerminalTarget } from "./types";

function target(overrides: Partial<ResolvedTerminalTarget["host"]> = {}): ResolvedTerminalTarget {
  return {
    host: {
      id: "host-1",
      address: "dev.example.test",
      sshPort: 2222,
      username: "developer",
      authKind: "private-key",
      privateKeyPath: "/Users/me/.ssh/key with spaces",
      preferredTransport: "mosh",
      ...overrides,
    },
    session: {
      id: "session-1",
      provider: "ccmux",
      remoteSessionId: "ccmux-session",
      tmuxPane: "%7",
    },
  };
}

describe("buildTerminalCommand", () => {
  it("builds a Mosh argv without using a local shell", () => {
    const command = buildTerminalCommand(target());

    expect(command.executable).toBe("mosh");
    expect(command.transport).toBe("mosh");
    expect(command.args).toEqual([
      "--ssh='ssh' '-p' '2222' '-o' 'ConnectTimeout=10' '-o' 'ConnectionAttempts=1' '-o' 'StrictHostKeyChecking=accept-new' '-i' '/Users/me/.ssh/key with spaces'",
      "--server=env PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin mosh-server",
      "developer@dev.example.test",
      "--",
      "sh",
      "-lc",
      buildTmuxAttachCommand("%7"),
    ]);
  });

  it("builds SSH argv and keeps the remote target shell-quoted", () => {
    const value = target({ preferredTransport: "ssh", authKind: "ssh-agent" });
    value.session.tmuxPane = "work 'review'";

    expect(buildTerminalCommand(value)).toEqual({
      executable: "ssh",
      args: [
        "-tt",
        "-p",
        "2222",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ConnectionAttempts=1",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-l",
        "developer",
        "dev.example.test",
        buildTmuxAttachCommand("work 'review'"),
      ],
      transport: "ssh",
      tmuxTarget: "work 'review'",
    });
  });

  it("attaches the real tmux session without creating helper sessions", () => {
    const command = buildTmuxAttachCommand("%7");
    expect(command).toContain('attach-session -f active-pane -t "=$tmux_source"');
    expect(command).toContain("attach-session -f active-pane");
    expect(command).not.toContain("tmux new-session");
    expect(command).not.toContain("moshi-hub-");
  });

  it("forces exact matching for numeric tmux session names", () => {
    expect(buildTmuxAttachCommand("8")).toBe(
      "export PATH='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'; exec tmux attach-session -f active-pane -t '=8'",
    );
    expect(buildTmuxAttachCommand("1")).toBe(
      "export PATH='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'; exec tmux attach-session -f active-pane -t '=1'",
    );
  });

  it("opens a plain remote shell without attaching tmux", () => {
    const value = target({ preferredTransport: "ssh", authKind: "ssh-agent" });
    value.session.provider = "shell";
    value.session.cwd = "/srv/database";

    const command = buildTerminalCommand(value);
    expect(command.tmuxTarget).toBeUndefined();
    expect(command.args.at(-1)).toBe(
      `cd '/srv/database' && exec "\${SHELL:-/bin/sh}" -l`,
    );
    expect(command.args.join(" ")).not.toContain("tmux attach-session");
  });

  it("rejects values that could be parsed as local options or remote commands", () => {
    expect(() => buildTerminalCommand(target({ address: "-oProxyCommand=bad" }))).toThrow(
      "Invalid host address",
    );
    expect(() => buildTerminalCommand(target({ username: "dev;touch /tmp/bad" }))).toThrow(
      "Invalid SSH username",
    );
    expect(() => buildTerminalCommand(target({ address: "host.test;bad" }))).toThrow(
      "Invalid host address",
    );
  });

  it("requires the private key path only for private-key authentication", () => {
    expect(() => buildTerminalCommand(target({ privateKeyPath: undefined }))).toThrow(
      "private key path",
    );
    expect(() =>
      buildTerminalCommand(target({ authKind: "password", privateKeyPath: undefined }), "ssh"),
    ).not.toThrow();
  });
});

describe("quoteForPosixShell", () => {
  it("quotes embedded apostrophes", () => {
    expect(quoteForPosixShell("one'two")).toBe("'one'\"'\"'two'");
  });
});

describe("plain shells with Moshi's prompt marks", () => {
  const shell = (cwd?: string): ResolvedTerminalTarget => ({
    ...target({ preferredTransport: "ssh" }),
    session: { id: "s", provider: "shell", remoteSessionId: "s", ...(cwd ? { cwd } : {}) },
  });

  it("starts the host's launcher when it is there, and the login shell as before when it is not", async () => {
    const { shellLauncherPath } = await import("./shell-integration");
    const remote = buildTerminalCommand(shell("/srv/app"), "ssh", { shellIntegration: true }).args.at(-1)!;
    expect(remote).toBe(`cd '/srv/app' && if [ -r "${shellLauncherPath}" ]; then exec sh "${shellLauncherPath}"; else exec "\${SHELL:-/bin/sh}" -l; fi`);
    expect(buildTerminalCommand(shell(), "ssh", { shellIntegration: true }).args.at(-1)).toContain(shellLauncherPath);
  });

  it("keeps the old command when the host could not take the integration", () => {
    expect(buildTerminalCommand(shell("/srv/app"), "ssh").args.at(-1)).toBe(`cd '/srv/app' && exec "\${SHELL:-/bin/sh}" -l`);
    expect(buildTerminalCommand(shell(), "ssh").args.at(-1)).toBe("dev.example.test");
  });
});

describe("attaching through the session backend", () => {
  const session = (provider: "tmux" | "ccmux" | "shell") => ({
    ...target({ preferredTransport: "ssh" }),
    session: { id: "s", provider, remoteSessionId: provider === "shell" ? "shell:x" : "work", ...(provider === "shell" ? {} : { tmuxPane: "%7" }) },
  });

  it("attaches tmux and ccmux sessions with the tmux backend's command and starts a shell otherwise", () => {
    expect(buildTerminalCommand(session("tmux"), "ssh", { tmuxClientKey: "c1" }).args.at(-1)).toBe(buildTmuxAttachCommand("%7", "c1"));
    expect(buildTerminalCommand(session("ccmux"), "ssh").args.at(-1)).toBe(buildTmuxAttachCommand("%7"));
    const shell = buildTerminalCommand(session("shell"), "ssh");
    expect(shell.tmuxTarget).toBeUndefined();
    expect(shell.args.at(-1)).toBe("dev.example.test");
  });
});

describe("terminal Uplink routing", () => {
  const lease = {
    leaseId: "terminal", localHostId: "host-1", bindingId: "b", bindingRevision: 1, profile: "dev",
    route: "uplink" as const, generation: 2, disableMosh: true, controlPath: "none",
    sshPrefixArgs: [
      "-o", "ProxyCommand='/bin/elo-uplink' proxy --socket '/tmp/u' --host 'host_0123456789abcdef' --deadline-ms 38000",
      "-o", "StrictHostKeyChecking=yes", "-o", "ControlPath=none", "-o", "ConnectTimeout=38",
    ],
    sshEnvOverrides: { SHELL: "/bin/sh" },
  };

  it.each(["ssh", "mosh"] as const)("keeps %s byte-for-byte on direct and pins all four Uplink options first", (transport) => {
    const input = target();
    const options = { tmuxClientKey: "left" };
    const direct = buildTerminalCommand(input, transport, options);
    expect(buildTerminalCommand(input, transport, {
      ...options, uplinkLease: { ...lease, route: "direct" },
    })).toStrictEqual(direct);
    const ssh = buildTerminalCommand(input, "ssh", options);
    const routed = buildTerminalCommand(input, transport, { ...options, uplinkLease: lease });
    expect(routed).toStrictEqual({
      ...ssh, args: [...lease.sshPrefixArgs, "-o", "Compression=yes", ...ssh.args], envOverrides: lease.sshEnvOverrides,
      ...(transport === "mosh" && { moshDowngraded: true }),
    });
    expect(routed.args.at(-1)).toBe(buildTmuxAttachCommand("%7", "left"));
    expect(routed.args.filter((arg) => arg.startsWith("ControlPath="))).toEqual(["ControlPath=none"]);
  });

  it("keeps shell integration and the original working directory even for a stale disableMosh flag", () => {
    const input = target();
    input.session = { id: "s", provider: "shell", remoteSessionId: "shell:x", cwd: "/some dir" };
    const options = { shellIntegration: true };
    const routed = buildTerminalCommand(input, "mosh", { ...options, uplinkLease: { ...lease, disableMosh: false } });
    expect(routed.executable).toBe("ssh");
    expect(routed.args.slice(8, 10)).toEqual(["-o", "Compression=yes"]);
    expect(routed.args.slice(10)).toEqual(buildTerminalCommand(input, "ssh", options).args);
    expect(routed.args.at(-1)).toContain("cd '/some dir'");
  });

  it("rejects a different host or an inherited direct master instead of silently using direct SSH", () => {
    expect(() => buildTerminalCommand(target({ id: "other" }), "mosh", { uplinkLease: lease })).toThrow(/lease/);
    const invalid = { ...lease, sshPrefixArgs: lease.sshPrefixArgs.map((s) => s.replace("none", "%C")) };
    expect(() => buildTerminalCommand(target(), "ssh", { uplinkLease: invalid })).toThrow(/lease/);
  });
});
