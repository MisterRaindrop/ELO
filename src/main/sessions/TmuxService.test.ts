import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { parseTmuxSessions, TmuxService } from "./TmuxService";
import { SessionNameTakenError } from "./session-backend";

const host: HostRecord = {
  id: "host-1",
  displayName: "host-b",
  address: "192.0.2.20",
  sshPort: 22,
  username: "root",
  authKind: "ssh-agent",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

describe("TmuxService", () => {
  it("sizes only Moshi's own client, and takes the window back on the session that client is on", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "moshi-client-sized\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.setClientSize(host, "conn-1", true)).resolves.toBe(true);
    const claim = String(run.mock.calls[0]?.[1]?.[2]);
    expect(claim).toContain("show-options -sv @moshi_client_conn_1");
    // tmux's current session is not necessarily the client's: it must come from the client's row.
    expect(claim).toContain(`s=$(tmux list-clients -F '#{client_name} #{session_id}' | awk -v c="$c" '$1 == c { print $2; exit }')`);
    expect(claim).toContain(`tmux switch-client -c "$c" -t "$s"`);
    expect(claim).not.toContain("display-message");
    await service.setClientSize(host, "conn-1", false);
    expect(String(run.mock.calls[1]?.[1]?.[2])).toMatch(/refresh-client -t "\$c" -f ignore-size && echo/u);
    run.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1 });
    await expect(service.setClientSize(host, "conn-1", true)).resolves.toBe(false);
    await expect(service.setClientSize(host, "bad;key", true)).rejects.toThrow();
  });
  it("captures only retained tmux pane history and rejects malformed targets", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "line one\nline two\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.captureHistory(host, "%12")).resolves.toBe("line one\nline two\n");
    expect(run.mock.calls[0]?.[1]).toEqual([
      "env", "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "tmux", "capture-pane", "-p", "-J", "-S", "-20000", "-E", "-", "-t", "%12",
    ]);
    await service.captureHistory(host, "work");
    expect(run.mock.calls[1]?.[1]).toContain("=work:");
    await expect(service.captureHistory(host, "bad\ntarget")).rejects.toThrow("tmux 会话目标");
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("detects Codex's full-screen transcript when tmux cannot forward mouse scrolling", async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: "codex\t1\t0\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "vim\t1\t1\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.needsPageWheel(host, "5")).resolves.toBe(true);
    await expect(service.needsPageWheel(host, "5")).resolves.toBe(false);
    expect(run.mock.calls[0]?.[1]).toEqual([
      "env", "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "tmux", "display-message", "-p", "-t", "5",
      "#{pane_current_command}\t#{alternate_on}\t#{mouse_any_flag}",
    ]);
    await expect(service.needsPageWheel(host, "bad\ntarget")).rejects.toThrow("tmux 会话目标");
  });
  it("resolves the active pane directory and its Git root without running shell text from the target", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ stdout: "/srv/project/src\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "/srv/project\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.currentProjectPath(host, "project-1")).resolves.toEqual({ cwd: "/srv/project/src", projectPath: "/srv/project" });
    expect(run.mock.calls[0]?.[1]).toEqual([
      "env", "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "tmux", "display-message", "-p", "-t", "=project-1:", "#{pane_current_path}",
    ]);
    expect(run.mock.calls[1]?.[1]).toEqual([
      "env", "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "git", "-C", "/srv/project/src", "rev-parse", "--show-toplevel",
    ]);
  });

  it("uses the pane directory outside Git and rejects missing or malformed tmux paths", async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: "/srv/plain\n", stderr: "", exitCode: 0 })
      .mockRejectedValueOnce(new Error("not a git repository"))
      .mockResolvedValueOnce({ stdout: "banner\n/srv/other\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.currentProjectPath(host, "plain")).resolves.toEqual({ cwd: "/srv/plain", projectPath: "/srv/plain" });
    await expect(service.currentProjectPath(host, "other")).rejects.toThrow("工作目录");
    await expect(service.currentProjectPath(host, "unsafe\nname")).rejects.toThrow("tmux 会话目标");
  });

  it("accepts / as a pane directory and as the Git root of a pane's subdirectory", async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ stdout: "/\n", stderr: "", exitCode: 0 })
      .mockRejectedValueOnce(new Error("not a git repository"))
      .mockResolvedValueOnce({ stdout: "/src\n", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "/\n", stderr: "", exitCode: 0 });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);
    await expect(service.currentProjectPath(host, "root")).resolves.toEqual({ cwd: "/", projectPath: "/" });
    await expect(service.currentProjectPath(host, "src")).resolves.toEqual({ cwd: "/src", projectPath: "/" });
  });

  it("lists real tmux sessions and hides legacy Hub helper sessions", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: [
        "1\t3\t1\t1787290000\t1787291000\t/",
        "2\t1\t0\t1787290100\t1787291100",
        "moshi-hub-1\t3\t1\t1787290200\t1787291200",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);

    const sessions = await service.list(host);

    expect(sessions.map((session) => session.name)).toEqual(["1", "2"]);
    expect(sessions[0]).toMatchObject({ windows: 3, attachedClients: 1, cwd: "/" });
  });

  it("creates a real tmux session and returns it", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: "feature-x\t1\t0\t1787290000\t1787290000\n",
        stderr: "",
        exitCode: 0,
      });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);

    const created = await service.create(host, {
      hostId: host.id,
      name: "feature-x",
      cwd: "/srv/project",
    });

    expect(run.mock.calls[1]?.[1]).toEqual(["test", "-d", "/srv/project"]);
    expect(run.mock.calls[2]?.[1]).toEqual([
      "env",
      "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "tmux",
      "new-session",
      "-d",
      "-s",
      "feature-x",
      "-c",
      "/srv/project",
    ]);
    expect(created.name).toBe("feature-x");
  });

  it("creates a tmux session whose name contains Unicode letters", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: "适配lxd\t1\t0\t1787290000\t1787290000\n",
        stderr: "",
        exitCode: 0,
      });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);

    const created = await service.create(host, {
      hostId: host.id,
      name: "适配lxd",
    });

    expect(run.mock.calls[1]?.[1]).toEqual([
      "env",
      "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "tmux",
      "new-session",
      "-d",
      "-s",
      "适配lxd",
    ]);
    expect(created.name).toBe("适配lxd");
  });

  it("rejects tmux target separators in a session name", async () => {
    const run = vi.fn();
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);

    await expect(service.create(host, {
      hostId: host.id,
      name: "unsafe:name",
    })).rejects.toThrow("Unicode letters, numbers, _ and -");
    expect(run).not.toHaveBeenCalled();
  });

  it("opens an existing same-name tmux session instead of creating a duplicate", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: "test\t1\t1\t1787290000\t1787290000\n",
      stderr: "",
      exitCode: 0,
    });
    const service = new TmuxService({ run } satisfies RemoteCommandRunner);

    const existing = await service.create(host, {
      hostId: host.id,
      name: "test",
      cwd: "/root",
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(existing.name).toBe("test");
  });

  it("refuses a taken name when creating exclusively, also one taken after its own list", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "test\t1\t1\t1787290000\t1787290000\n", stderr: "", exitCode: 0 });
    await expect(new TmuxService({ run } satisfies RemoteCommandRunner).create(host, { hostId: host.id, name: "test", exclusive: true }))
      .rejects.toBeInstanceOf(SessionNameTakenError);
    expect(run).toHaveBeenCalledTimes(1);
    const raced = vi.fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockRejectedValueOnce(new Error("Remote command failed: duplicate session: work"));
    await expect(new TmuxService({ run: raced } satisfies RemoteCommandRunner).create(host, { hostId: host.id, name: "work", exclusive: true }))
      .rejects.toBeInstanceOf(SessionNameTakenError);
  });
});

describe("parseTmuxSessions", () => {
  it("treats an empty tmux server as an empty list", () => {
    expect(parseTmuxSessions("\n")).toEqual([]);
  });

  it("ignores SSH login output outside the framed tmux session list", () => {
    expect(parseTmuxSessions([
      "Welcome to the development host",
      "__MOSHI_HUB_TMUX_LIST_BEGIN_V1__",
      "feature-x\t1\t0\t1787290000\t1787290000",
      "__MOSHI_HUB_TMUX_LIST_END_V1__",
      "Environment initialized",
    ].join("\n"))).toEqual([
      expect.objectContaining({
        name: "feature-x",
        windows: 1,
        attachedClients: 0,
      }),
    ]);
  });

  it("reads where each session works, and leaves out what is not a plain absolute path", () => {
    expect(parseTmuxSessions([
      "a\t1\t0\t1787290000\t1787290000\t/home/me/work",
      "b\t1\t0\t1787290000\t1787290000\t/home/me/odd\tname",
      "c\t1\t0\t1787290000\t1787290000\t",
      "d\t1\t0\t1787290000\t1787290000",
    ].join("\n")).map((session) => [session.name, session.cwd])).toEqual([
      ["a", "/home/me/work"],
      ["b", undefined],
      ["c", undefined],
      ["d", undefined],
    ]);
  });

  it("treats a framed empty tmux server as an empty list despite login output", () => {
    expect(parseTmuxSessions([
      "Welcome to the development host",
      "__MOSHI_HUB_TMUX_LIST_BEGIN_V1__",
      "__MOSHI_HUB_TMUX_LIST_END_V1__",
    ].join("\n"))).toEqual([]);
  });

  it("rejects an incomplete framed tmux session list", () => {
    expect(() => parseTmuxSessions([
      "__MOSHI_HUB_TMUX_LIST_BEGIN_V1__",
      "feature-x\t1\t0\t1787290000\t1787290000",
    ].join("\n"))).toThrow("incomplete session list");
  });
});

it("gives launch environment to tmux session creation instead of terminal input", async () => {
  const run = vi.fn().mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 }).mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 }).mockResolvedValueOnce({ stdout: "work\t1\t0\n", stderr: "", exitCode: 0 });
  await new TmuxService({ run }).create(host, { hostId: host.id, name: "work", launchEnv: { API_KEY: "private-api-key" } });
  expect(run.mock.calls[1][1]).toEqual(expect.arrayContaining(["-e", "MOSHI_AGENT_ENV_API_KEY=private-api-key"]));
});
