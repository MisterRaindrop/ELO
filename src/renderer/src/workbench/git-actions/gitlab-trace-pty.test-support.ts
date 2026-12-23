import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { AppSnapshot } from "../../../../shared/contracts";
import type { GitLabLogTarget } from "../../../../shared/surface-workbench";
import { HookStateService } from "../../../../main/hooks/HookStateService";
import { MobileSessionChat } from "../../../../main/mobile/mobile-session-chat";
import { TmuxAgentTerminal } from "../../../../main/sessions/TmuxAgentTerminal";
import { LocalHostRunner, testHost, type Scratch } from "../../../../main/workbench/git-actions/git-actions-test-support";
import { resolveGitLabLogSession } from "../surfaces/gitlab-log-target";

const tmuxPath = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout?.trim();
const ccPath = spawnSync("sh", ["-c", "command -v cc"], { encoding: "utf8" }).stdout?.trim();
export const hasPtyFixture = Boolean(tmuxPath && ccPath);

/** Two detached panes on a private socket. Each raw-byte sink accepts bracketed paste and does
 * nothing else. No tmux configuration, user sockets, provider credentials or live agents are used. */
export async function captureGitLabPastes(scratch: Scratch, repo: string) {
  const socket = join(scratch.root, "trace-tmux");
  const receiver = join(scratch.bin, "codex-fixture");
  // The host checks the foreground executable name just before pasting. A tiny, local
  // receiver lets the real check run without starting a provider or reading credentials.
  execFileSync(ccPath!, ["-x", "c", "-o", receiver, "-"], { input: [
    "#include <unistd.h>",
    "int main(void) {",
    "  char buf[4096]; ssize_t count;",
    "  while ((count = read(0, buf, sizeof buf)) > 0) {",
    "    for (ssize_t pos = 0; pos < count;) {",
    "      ssize_t n = write(1, buf + pos, count - pos);",
    "      if (n <= 0) return 1;",
    "      pos += n;",
    "    }",
    "  }",
    "  return count != 0;",
    "}",
  ].join("\n") });
  const env = { ...scratch.env, TMUX_TMPDIR: scratch.root };
  const tmux = (...args: string[]) => execFileSync(tmuxPath!, ["-S", socket, "-f", "/dev/null", ...args], { env, encoding: "utf8" }).trim();
  const close = () => { tmux("kill-server"); };
  const sessions = ["source-a", "manual-b"];
  const capture = (id: string) => readFileSync(join(scratch.root, id + ".bytes"), "utf8");
  try {
    for (const id of sessions) {
      const script = 'stty raw -echo && printf "\\033[?2004h" && exec "$1" >"$2"';
      tmux("new-session", "-d", "-s", id, "-c", repo, "sh", "-c", script, "sh", receiver, join(scratch.root, id + ".bytes"));
    }
    await vi.waitFor(() => {
      for (const id of sessions) {
        expect(tmux("display-message", "-p", "-t", id, "#{pane_current_command}")).toBe("codex-fixture");
        expect(capture(id)).toBe("");
      }
    });
    // Production tmux commands consult TMUX. Use the same explicit socket as setup/cleanup.
    const runner = new LocalHostRunner({ ...env, TMUX: [socket, "0", "0"].join(",") });
    const terminal = new TmuxAgentTerminal(runner, new HookStateService(runner));
    const snapshot = {
      hosts: [{ host: testHost, sessions: sessions.map((id) => ({ id, remoteSessionId: id, hostId: testHost.id, provider: "tmux" })) }],
    } as unknown as AppSnapshot;
    const chat = new MobileSessionChat(() => snapshot, terminal, runner);
    return {
      capture, close,
      async fill(target: GitLabLogTarget, text: string) {
        const live = sessions.includes(target.sessionId)
          ? { hostId: testHost.id, directory: repo, connectionId: "test-" + target.sessionId } : undefined;
        const sessionId = resolveGitLabLogSession(target, live, undefined, "en");
        expect(await chat.paste({ hostId: testHost.id, sessionId, text })).toBe("sent");
      },
    };
  } catch (error) {
    spawnSync(tmuxPath!, ["-S", socket, "kill-server"], { env });
    throw error;
  }
}
