import { describe, expect, it } from "vitest";

import type { HostRecord, SessionRecord } from "../../../shared/contracts";
import {
  CcmuxClient,
  CcmuxProtocolError,
  parseCcmuxSessions,
  type CcmuxDaemonTunnelFactory,
  type CreateCcmuxSessionInput,
} from "./ccmux-client";
import type {
  RemoteCommandOptions,
  RemoteCommandResult,
  RemoteCommandRunner,
} from "./ssh-runner";

const host: HostRecord = {
  id: "host-1",
  displayName: "Build server",
  address: "100.64.0.10",
  sshPort: 22,
  username: "developer",
  authKind: "private-key",
  privateKeyPath: "/Users/me/.ssh/id_ed25519",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

class RecordingRemoteRunner implements RemoteCommandRunner {
  calls: Array<{
    host: HostRecord;
    argv: readonly string[];
    options?: RemoteCommandOptions;
  }> = [];
  responses: RemoteCommandResult[] = [];
  error: Error | undefined;

  async run(
    target: HostRecord,
    argv: readonly string[],
    options?: RemoteCommandOptions,
  ): Promise<RemoteCommandResult> {
    this.calls.push({ host: target, argv: [...argv], options });
    if (this.error) throw this.error;
    const response = this.responses.shift();
    if (!response) throw new Error("Missing test response");
    return response;
  }
}

const commandResult = (stdout: string): RemoteCommandResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
});

const session: SessionRecord = {
  id: "ccmux:host-1:codex-session-1",
  provider: "ccmux",
  hostId: "host-1",
  remoteSessionId: "codex-session-1",
  runtimeState: "waiting",
  tmuxPane: "%9",
};

describe("ccmux JSON normalization", () => {
  it("normalizes current ccmux fields and status values", () => {
    const source = JSON.stringify([
      {
        id: "codex-session-1",
        agentType: "codex",
        cwd: "/repo/from-log",
        paneCwd: "/repo/current",
        status: "waiting",
        attentionType: "plan_approval",
        pendingTool: "apply_patch",
        tmuxPane: "%9",
        updatedAt: "2026-09-08T05:00:00.000Z",
        lastActivityAt: "2026-09-08T05:01:00.000Z",
        summary: "Reviewing storage changes",
      },
      {
        id: "claude-session-2",
        status: "crashed",
        attentionType: null,
        updatedAt: "not-a-date",
      },
    ]);

    expect(parseCcmuxSessions(source, host.id)).toEqual([
      {
        id: "ccmux:host-1:codex-session-1",
        provider: "ccmux",
        hostId: "host-1",
        remoteSessionId: "codex-session-1",
        agentType: "codex",
        cwd: "/repo/current",
        tmuxPane: "%9",
        runtimeState: "waiting",
        attentionType: "plan",
        pendingTool: "apply_patch",
        lastActivityAt: "2026-09-08T05:01:00.000Z",
        preview: "Reviewing storage changes",
      },
      {
        id: "ccmux:host-1:claude-session-2",
        provider: "ccmux",
        hostId: "host-1",
        remoteSessionId: "claude-session-2",
        runtimeState: "failed",
      },
    ]);
  });

  it("accepts the REST wrapper shape for forward compatibility", () => {
    expect(
      parseCcmuxSessions(
        JSON.stringify({ sessions: [{ id: "s1", status: "idle" }] }),
        host.id,
      ),
    ).toHaveLength(1);
  });

  it("rejects malformed JSON, missing ids, and duplicate sessions", () => {
    expect(() => parseCcmuxSessions("not-json", host.id)).toThrow(
      CcmuxProtocolError,
    );
    expect(() =>
      parseCcmuxSessions(JSON.stringify([{ status: "idle" }]), host.id),
    ).toThrow(/missing id/);
    expect(() =>
      parseCcmuxSessions(
        JSON.stringify([
          { id: "same", status: "idle" },
          { id: "same", status: "working" },
        ]),
        host.id,
      ),
    ).toThrow(/duplicate session/);
  });
});

describe("CcmuxClient commands", () => {
  it("uses ccmux show --json for the startup snapshot", async () => {
    const runner = new RecordingRemoteRunner();
    runner.responses.push(commandResult("[]"));

    await expect(new CcmuxClient(runner).snapshot(host)).resolves.toEqual([]);
    expect(runner.calls[0].argv).toEqual(["ccmux", "show", "--json"]);
  });

  it("spawns a detached session and resolves it from the next snapshot", async () => {
    const runner = new RecordingRemoteRunner();
    runner.responses.push(
      commandResult("Spawned codex in pane %9: codex --model gpt-5.6\n"),
      commandResult(
        JSON.stringify([
          {
            id: "codex-session-1",
            agentType: "codex",
            cwd: "/repo with spaces",
            status: "working",
            tmuxPane: "%9",
          },
        ]),
      ),
    );
    const input: CreateCcmuxSessionInput = {
      taskId: "task-1",
      hostId: host.id,
      agent: "codex",
      cwd: "/repo with spaces",
      model: "gpt-5.6",
      prompt: "Fix parser; don't run anything else",
    };

    await expect(
      new CcmuxClient(runner, { createPollAttempts: 1 }).create(host, input),
    ).resolves.toMatchObject({
      remoteSessionId: "codex-session-1",
      tmuxPane: "%9",
      taskId: "task-1",
    });
    expect(runner.calls[0].argv).toEqual([
      "ccmux",
      "spawn",
      "codex",
      "--cwd",
      "/repo with spaces",
      "--detach",
      "--model",
      "gpt-5.6",
      "--prompt",
      "Fix parser; don't run anything else",
    ]);
  });

  it("sends terminal text through stdin rather than a remote shell argument", async () => {
    const runner = new RecordingRemoteRunner();
    runner.responses.push(commandResult("Sent\n"));

    await new CcmuxClient(runner).send(
      host,
      session,
      "approve; $(not-a-command)\nnext line",
      false,
    );

    expect(runner.calls[0]).toMatchObject({
      argv: ["ccmux", "send", "codex-session-1", "--stdin", "--no-enter"],
      options: { stdin: "approve; $(not-a-command)\nnext line" },
    });
  });

  it("dismisses tracking without invoking the destructive kill command", async () => {
    const runner = new RecordingRemoteRunner();
    runner.responses.push(commandResult("Dismissed\n"));

    await new CcmuxClient(runner).dismiss(host, session);

    expect(runner.calls[0]?.argv).toEqual([
      "ccmux",
      "dismiss",
      "codex-session-1",
    ]);
    expect(runner.calls[0]?.argv).not.toContain("kill");
  });

  it("captures screen JSON with an explicit bounded line count", async () => {
    const runner = new RecordingRemoteRunner();
    runner.responses.push(
      commandResult(
        JSON.stringify({
          content: "line one\nline two",
          sessionId: "codex-session-1",
          paneId: "%9",
          lines: 2,
        }),
      ),
    );

    await expect(new CcmuxClient(runner).screen(host, session, 200)).resolves.toEqual({
      content: "line one\nline two",
      remoteSessionId: "codex-session-1",
      paneId: "%9",
      lines: 2,
    });
    expect(runner.calls[0].argv).toEqual([
      "ccmux",
      "screen",
      "codex-session-1",
      "--lines",
      "200",
      "--json",
    ]);
  });

  it("returns a safe probe failure without exposing command internals", async () => {
    const runner = new RecordingRemoteRunner();
    runner.error = new Error("ssh failed with a private prompt");

    await expect(new CcmuxClient(runner).probe(host)).resolves.toMatchObject({
      available: false,
      error: "Unable to reach ccmux on this host",
    });
  });

  it("delegates daemon port 2269 to the replaceable SSH tunnel boundary", async () => {
    const calls: Array<{ host: HostRecord; port: number }> = [];
    const tunnel = { baseUrl: "http://127.0.0.1:49152", close: async () => {} };
    const tunnelFactory: CcmuxDaemonTunnelFactory = {
      async open(target, port) {
        calls.push({ host: target, port });
        return tunnel;
      },
    };

    await expect(
      new CcmuxClient(new RecordingRemoteRunner(), { tunnelFactory }).openRealtimeTunnel(
        host,
      ),
    ).resolves.toBe(tunnel);
    expect(calls).toEqual([{ host, port: 2269 }]);
  });
});
