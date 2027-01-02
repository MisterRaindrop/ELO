import { describe, expect, it } from "vitest";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { attentionSessions, deriveProjects, formatDirectoryLabel, projectName, projectState, sessionAgent, sessionDirectory } from "./projects";

const base: Omit<SessionRecord, "id" | "remoteSessionId"> = { provider: "tmux", hostId: "h1", runtimeState: "idle" };
const session = (id: string, cwd: string | undefined, extra: Partial<SessionRecord> = {}): SessionRecord =>
  ({ ...base, id, remoteSessionId: id, ...(cwd ? { cwd } : {}), ...extra });
const hostSnapshot = (id: string, sessions: SessionRecord[], username = "dev"): HostSnapshot => ({
  host: { id, displayName: id, address: `${id}.test`, sshPort: 22, username, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions: sessions.map((entry) => ({ ...entry, hostId: id })),
});

describe("deriveProjects", () => {
  it("makes one project per directory on each host, in the host's session order, sessions without a directory last", () => {
    const projects = deriveProjects([
      hostSnapshot("a", [session("1", "/srv/app"), session("2", undefined), session("3", "/srv/lib/"), session("4", "/srv/app")]),
      hostSnapshot("b", [session("5", "/srv/app")]),
    ], []);
    expect(projects.map((project) => [project.host.id, project.directory, project.sessions.map((entry) => entry.id)])).toEqual([
      ["a", "/srv/app", ["1", "4"]],
      ["a", "/srv/lib", ["3"]],
      ["a", "", ["2"]],
      ["b", "/srv/app", ["5"]],
    ]);
    expect(projects[0].key).toBe("a\u0000/srv/app");
  });

  it("prefers where the shell said it is, and files sessions under the deepest added directory holding them", () => {
    const projects = deriveProjects(
      [hostSnapshot("a", [session("1", "/srv/app/src"), session("2", "/srv/app/lib/x"), session("3", "/srv/other")])],
      [{ hostId: "a", path: "/srv/app" }, { hostId: "a", path: "/srv/app/lib" }, { hostId: "a", path: "/srv/empty/" }, { hostId: "b", path: "/srv/other" }],
      { 3: { cwd: "/srv/app" } },
    );
    expect(projects.map((project) => [project.directory, project.added, project.sessions.map((entry) => entry.id)])).toEqual([
      ["/srv/app", true, ["1", "3"]],
      ["/srv/app/lib", true, ["2"]],
      ["/srv/empty", true, []],
    ]);
  });

  it("places sessions nothing else places where tmux or the daemon found their terminals", () => {
    // The test data that showed most sessions under 目录未知: tmux and daemon sessions without a
    // directory in their records, and plain shells that no backend lists.
    const hosts = [hostSnapshot("a", [
      session("11", undefined),
      session("claude-seltest", undefined, { agentType: "claude" }),
      session("11-1", undefined),
      session("moshi-img", undefined, { provider: "moshi", tmuxPane: "d0123456789" }),
      session("moshi-1", undefined, { provider: "shell" }),
      session("noted", undefined),
      session("recorded", "/srv/recorded"),
    ])];
    const found = {
      11: "/srv/app",
      "claude-seltest": "/srv/app/sel",
      "11-1": "/srv/lib/",
      "moshi-img": "/Users/dev/img",
      // What the shell said, then what the record says, come first.
      noted: "/srv/found",
      recorded: "/srv/found",
    };
    const projects = deriveProjects(hosts, [{ hostId: "a", path: "/srv/app" }], { noted: { cwd: "/srv/noted" } }, "hosts", found);
    expect(projects.map((project) => [project.directory, project.sessions.map((entry) => entry.id)])).toEqual([
      ["/srv/app", ["11", "claude-seltest"]],
      ["/srv/lib", ["11-1"]],
      ["/Users/dev/img", ["moshi-img"]],
      ["/srv/noted", ["noted"]],
      ["/srv/recorded", ["recorded"]],
      ["", ["moshi-1"]],
    ]);
    // Without the found directories they all fall back to 目录未知, as before.
    expect(deriveProjects(hosts, []).find((project) => project.directory === "")?.sessions.map((entry) => entry.id))
      .toEqual(["11", "claude-seltest", "11-1", "moshi-img", "moshi-1", "noted"]);
    expect(sessionDirectory(hosts[0].sessions[0], undefined, found)).toBe("/srv/app");
    // A blank note or record does not hide what was found.
    expect(sessionDirectory(session("blank", "  "), { blank: { cwd: "" } }, { blank: "/srv/found" })).toBe("/srv/found");
  });

  it("orders by latest activity when asked, keeping the host order among the quiet ones", () => {
    const projects = deriveProjects([hostSnapshot("a", [
      session("1", "/one"),
      session("2", "/two", { lastActivityAt: "2026-11-20T10:00:00Z" }),
      session("3", "/three", { lastActivityAt: "2026-11-20T11:00:00Z" }),
    ])], [], undefined, "recent");
    expect(projects.map((project) => project.directory)).toEqual(["/three", "/two", "/one"]);
  });
});

describe("project names and states", () => {
  it("names a project by its last directory, the user's home as ~, and an unknown one by the label given", () => {
    const host = hostSnapshot("a", [], "dev").host;
    expect(projectName({ host, directory: "/srv/example-repo" }, "?")).toBe("example-repo");
    expect(projectName({ host, directory: "/home/dev" }, "?")).toBe("~");
    expect(projectName({ host, directory: "/Users/dev" }, "?")).toBe("~");
    expect(projectName({ host, directory: "/" }, "?")).toBe("/");
    expect(projectName({ host, directory: "" }, "目录未知")).toBe("目录未知");
  });

  it("is orange when a session waits, green when one works or finished unseen, else idle", () => {
    expect(projectState({ sessions: [session("1", "/a", { runtimeState: "working" }), session("2", "/a", { runtimeState: "waiting" })] }, new Set())).toBe("waiting");
    expect(projectState({ sessions: [session("1", "/a", { runtimeState: "working" })] }, new Set())).toBe("active");
    expect(projectState({ sessions: [session("1", "/a")] }, new Set(["1"]))).toBe("active");
    expect(projectState({ sessions: [session("1", "/a")] }, new Set())).toBe("idle");
    expect(projectState({
      sessions: [],
      chats: [{
        id: "c1", hostId: "h1", cwd: "/a", agent: "antigravity", title: "bg", createdAt: "2026-12-01T00:00:00Z", status: "idle",
        runningSummary: { revision: 1, backgroundTaskCount: 1, subagentCount: 0, totalCount: 1 },
      }],
    }, new Set())).toBe("active");
    expect(projectState({
      sessions: [],
      chats: [{
        id: "c1", hostId: "h1", cwd: "/a", agent: "antigravity", title: "bg", createdAt: "2026-12-01T00:00:00Z", status: "idle",
        runningSummary: { revision: 2, backgroundTaskCount: 0, subagentCount: 0, totalCount: 1 },
      }],
    }, new Set())).toBe("idle");
  });

  it("lists what waits for the user: approvals first, then unseen results, then bells", () => {
    const hosts = [hostSnapshot("a", [
      session("bell", "/a"),
      session("done", "/a", { runtimeState: "completed" }),
      session("quiet", "/a"),
      session("ask", "/a", { runtimeState: "waiting" }),
    ])];
    expect(attentionSessions(hosts, new Set(["done"]), { bell: { bell: true } }).map((entry) => entry.id)).toEqual(["ask", "done", "bell"]);
  });

  it("tells Claude, Codex and plain terminals apart", () => {
    expect(sessionAgent(session("1", "/a", { agentType: "claude" }))).toBe("claude");
    expect(sessionAgent(session("1", "/a", { agentType: "Codex CLI" }))).toBe("codex");
    expect(sessionAgent(session("1", "/a", { agentType: "agy" }))).toBe("antigravity");
    expect(sessionAgent(session("1", "/a"))).toBe("terminal");
    // Another catalog Agent, as the new-session page recorded it; OpenClaude is not Claude.
    expect(sessionAgent(session("1", "/a", { agentType: "gemini" }))).toBe("gemini");
    expect(sessionAgent(session("1", "/a", { agentType: "openclaude" }))).toBe("openclaude");
  });
});


describe("formatDirectoryLabel", () => {
  const host = hostSnapshot("a", []).host;
  it("shows one, two or three segments and keeps home and unknown directory labels", () => {
    expect(formatDirectoryLabel("/repos/team-a/database/", host, 1)).toBe("database");
    expect(formatDirectoryLabel("/repos/team-a/database", host, 2)).toBe("team-a/database");
    expect(formatDirectoryLabel("/repos/team-a/database", host, 3)).toBe("repos/team-a/database");
    expect(formatDirectoryLabel("~/work/database", host, 2)).toBe("work/database");
    for (const depth of ["auto", 1, 2, 3] as const) {
      expect(formatDirectoryLabel("/home/dev", host, depth)).toBe("~");
      expect(formatDirectoryLabel("~", host, depth)).toBe("~");
      expect(formatDirectoryLabel("", host, depth, [], "Unknown")).toBe("Unknown");
      expect(formatDirectoryLabel("/", host, depth)).toBe("/");
    }
  });
  it("marks only a conventional home directory as home and keeps the filesystem root as /", () => {
    const rootHost = { ...host, username: "root" };
    expect(formatDirectoryLabel("/root/", rootHost)).toBe("~");
    expect(formatDirectoryLabel("/", rootHost)).toBe("/");
    expect(formatDirectoryLabel("/root/work", rootHost)).toBe("work");
    expect(formatDirectoryLabel("/srv/accounts/dev", host)).toBe("dev");
  });
  it("expands only basename collisions, including three-level and deeper collisions", () => {
    const dirs = ["/repos/team-a/database", "/repos/team-b/database", "/repos/library"];
    expect(formatDirectoryLabel(dirs[0], host, "auto", dirs)).toBe("team-a/database");
    expect(formatDirectoryLabel(dirs[1], host, "auto", dirs)).toBe("team-b/database");
    expect(formatDirectoryLabel(dirs[2], host, "auto", dirs)).toBe("library");
    expect(formatDirectoryLabel("/a/team/database", host, "auto", ["/a/team/database", "/b/team/database"])).toBe("a/team/database");
    expect(formatDirectoryLabel("/a/x/team/database", host, "auto", ["/a/x/team/database", "/b/x/team/database"])).toBe("/a/x/team/database");
  });
});
