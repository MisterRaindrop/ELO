import { expect, it } from "vitest";
import type { RemoteGitStatus } from "../../../../shared/contracts";
import { popoutGitLabLogTarget, resolveGitLabLogSession } from "./gitlab-log-target";

const source = { hostId: "host-a", sessionId: "a", sessionName: "Alpha", directory: "/repo/src" };
const target = { hostId: source.hostId, sessionId: source.sessionId, sourceDirectory: source.directory, repositoryPath: "/repo" };
const session = { hostId: source.hostId, connectionId: "conn-a", directory: source.directory };
const status = (directory: string, repositoryPath: string): RemoteGitStatus =>
  ({ directory, repositoryPath, detached: false, changes: [], commits: [] });

it("requires the source directory's Git root when the editor shows its parent", () => {
  expect(popoutGitLabLogTarget(source, source.hostId, "/repo", status("/repo/other", "/repo"))).toBeUndefined();
  expect(popoutGitLabLogTarget(source, source.hostId, "/repo", status("/repo/src", "/repo/src"))).toBeUndefined();
  expect(popoutGitLabLogTarget(source, source.hostId, "/repo", status("/repo/src", "/repo"))).toEqual(target);
});

it("rechecks a changed Git root, directory or connection before pasting into the original session", () => {
  expect(() => resolveGitLabLogSession(target, session, status("/repo/src", "/repo/src"), "en")).toThrow();
  expect(() => resolveGitLabLogSession(target, { ...session, connectionId: undefined }, undefined, "en")).toThrow();
  expect(() => resolveGitLabLogSession(target, { ...session, directory: "/repo/ui" }, undefined, "en")).toThrow();
  expect(resolveGitLabLogSession(target, { ...session, directory: "/repo/ui" }, status("/repo/ui", "/repo"), "en")).toBe("a");
  // The focused session B can have replaced this host's current Git snapshot.
  expect(resolveGitLabLogSession(target, session, status("/other", "/other"), "en")).toBe("a");
});
