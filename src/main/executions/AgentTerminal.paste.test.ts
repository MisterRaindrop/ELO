import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { TmuxAgentTerminal } from "../sessions/TmuxAgentTerminal";

const has = (command: string, args: string[]): boolean => {
  try { execFileSync(command, args, { stdio: "ignore" }); return true; } catch { return false; }
};
const hasTools = has("tmux", ["-V"]) && has("cc", ["--version"]);

/**
 * Real tmux on a private server (its own TMUX_TMPDIR), so the user's sessions are never touched.
 * Stand-in Agents are a tiny compiled program that reads its input, under the names tmux reports
 * as the pane's command (macOS kills copied system binaries, and a symlink keeps the target's name).
 */
describe.skipIf(!hasTools)("filling text into a session's Agent (real tmux)", () => {
  let dir = "";
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, TMUX_TMPDIR: dir, TMUX: "" });
  const tmux = (...args: string[]): string => execFileSync("tmux", args, { env: env(), encoding: "utf8" });
  const runner: RemoteCommandRunner = {
    run: (_host, argv, options) => new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), { env: env() });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ stdout, stderr, exitCode: code ?? 1 } as never));
      child.stdin.on("error", () => undefined);
      child.stdin.end((options as { stdin?: string } | undefined)?.stdin ?? "");
    }),
  } as RemoteCommandRunner;
  const terminal = new TmuxAgentTerminal(runner, {} as never);
  const host = { id: "local" } as HostRecord;
  const screen = async (paneId: string): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return tmux("capture-pane", "-p", "-t", paneId);
  };
  const start = (name: string, ...command: string[]): string =>
    tmux("new-session", "-d", "-P", "-F", "#{pane_id}", "-s", name, "-x", "120", "-y", "30", ...command).trim();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "moshi-paste-"));
    writeFileSync(join(dir, "reader.c"), "#include <unistd.h>\nint main(void){char b[4096];while(read(0,b,sizeof b)>0){}return 0;}\n");
    for (const name of ["claude", "codex", "node"]) execFileSync("cc", ["-o", join(dir, name), join(dir, "reader.c")]);
    writeFileSync(join(dir, "inputrc"), "set enable-bracketed-paste off\n");
  });
  afterAll(() => {
    try { tmux("kill-server"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it("pastes without Enter into a pane running Claude Code or Codex", async () => {
    for (const agent of ["claude", "codex"]) {
      const paneId = start(`agent-${agent}`, join(dir, agent));
      await expect(terminal.pasteText(host, paneId, "first line\nsecond\x07 line")).resolves.toBe("sent");
      expect(await screen(paneId)).toContain("first line");
    }
  });

  it("refuses a shell, where each pasted line would run, and types nothing", async () => {
    const paneId = start("shell", "env", `INPUTRC=${join(dir, "inputrc")}`, "PS1=zz$ ", "bash", "--norc", "--noprofile");
    await expect(terminal.pasteText(host, paneId, "echo PASTE-RAN\necho PASTE-RAN")).resolves.toBe("not_agent");
    expect(await screen(paneId)).not.toContain("PASTE-RAN");
  });

  it("knows a node-run Agent by its process, not by hook state a killed Agent left behind", async () => {
    // Claude Code under node: the pane's command is "node", the script path names claude.
    const agent = start("node-agent", join(dir, "node"), join(dir, "claude-cli.js"));
    await expect(terminal.pasteText(host, agent, "node-run claude")).resolves.toBe("sent");
    expect(await screen(agent)).toContain("node-run claude");
    // A REPL after an Agent killed without its end hook: the hook still says idle claude.
    const repl = start("stale-hook", join(dir, "node"));
    tmux("set-option", "-p", "-t", repl, "@moshi_state", "idle");
    tmux("set-option", "-p", "-t", repl, "@moshi_agent", "claude");
    await expect(terminal.pasteText(host, repl, "line-one\nline-two")).resolves.toBe("not_agent");
    expect(await screen(repl)).not.toContain("line-one");
  });

  it("does not take a path that merely contains claude for an Agent", async () => {
    const paneId = start("path-only", join(dir, "node"), "/tmp/claude-501/notes.txt");
    await expect(terminal.pasteText(host, paneId, "x")).resolves.toBe("not_agent");
  });

  it("refuses while the pane is scrolled back", async () => {
    const paneId = start("copy-mode", join(dir, "claude"));
    tmux("copy-mode", "-t", paneId);
    await expect(terminal.pasteText(host, paneId, "scrolled")).resolves.toBe("copy_mode");
  });
});
