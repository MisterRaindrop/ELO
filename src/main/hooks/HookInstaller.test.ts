import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRUST_EDIT_SCRIPT, CODEX_HASH_LOOKUP_SCRIPT, codexHookEntries } from "./codex-hook-trust";
import { describe, expect, it } from "vitest";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { RemoteCommandOptions, RemoteCommandResult, RemoteCommandRunner } from "../remote";
import { HookInstaller } from "./HookInstaller";
import { HOOK_SCRIPT, HOOK_SCRIPT_VERSION } from "./hook-script";
import { applyPaneState, paneForTarget, parsePaneStates } from "./pane-state";

const host = { id: "h1" } as HostRecord;

/** Emulates the remote home directory the installer scripts operate on. */
class FakeHost implements RemoteCommandRunner {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>(["claude", "codex"]);
  script?: string;
  /** Version reported for the installed script (defaults to this Moshi's). */
  scriptVersion = HOOK_SCRIPT_VERSION;
  writes: string[] = [];
  tmux = "tmux 3.4";
  home = "/root";
  trustWriteFailure = false;
  /** Python 3.11+ is missing, as on a Mac with only Apple's Python or on Ubuntu 22.04. */
  withoutTomlParser = false;
  beforeTrustWrite?: () => void;
  rpcHash?: string;
  hooksPath?: string;

  async run(_host: HostRecord, argv: readonly string[], options: RemoteCommandOptions = {}): Promise<RemoteCommandResult> {
    const script = argv[2] ?? "";
    if (argv[4] === CODEX_HASH_LOOKUP_SCRIPT) return {
      stdout: JSON.stringify(this.rpcHash ? JSON.parse(options.stdin!).map((entry: { event: string; hook: { command: string } }) => ({key:`/scratch/hooks.json:${entry.event.replace(/([a-z])([A-Z])/gu,"$1_$2").toLowerCase()}:0:0`,command:entry.hook.command,currentHash:this.rpcHash})) : []), stderr: "", exitCode:0,
    };
    if (argv[4] === TRUST_EDIT_SCRIPT) {
      if (this.withoutTomlParser) return { stdout: JSON.stringify({ ok: false, reason: "parser-unavailable" }), stderr: "", exitCode: 0 };
      if (!JSON.parse(options.stdin!).inspect) this.beforeTrustWrite?.();
      if (this.trustWriteFailure && !JSON.parse(options.stdin!).inspect) return {stdout:JSON.stringify({ok:false,reason:"write-failed"}),stderr:"",exitCode:0};
      const root = mkdtempSync(join(tmpdir(), "moshi-installer-"));
      try {
        mkdirSync(join(root, ".codex"));
        const config = join(root, ".codex/config.toml");
        writeFileSync(config, this.files.get(".codex/config.toml") ?? "");
        const stdout = execFileSync("python3", ["-c", TRUST_EDIT_SCRIPT, root], { input: options.stdin, encoding: "utf8" });
        const result = JSON.parse(stdout);
        if (result.updated) {
          this.files.set(".codex/config.toml", readFileSync(config, "utf8"));
          this.writes.push(".codex/config.toml");
        }
        return { stdout, stderr: "", exitCode: 0 };
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
    if (script.includes("__MOSHI_HOOK_PROBE_BEGIN__")) {
      const lines = ["__MOSHI_HOOK_PROBE_BEGIN__", `home\t${this.home}`, `tmux\t${this.tmux}`];
      if (this.hooksPath) lines.push(`codex-path\t${this.hooksPath}`);
      for (const dir of this.dirs) lines.push(`dir\t${dir}`);
      if (this.script) lines.push(`script\t${this.scriptVersion}`);
      for (const [path, content] of this.files) lines.push(`file\t${path}\t${Buffer.from(content).toString("base64")}`);
      lines.push("__MOSHI_HOOK_PROBE_END__");
      return { stdout: `banner\n${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
    }
    if (script.includes("chmod 700")) {
      this.script = options.stdin;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (script.includes("moshi-backup")) {
      this.writes.push(argv[4]);
      this.files.set(argv[4], options.stdin ?? "");
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (script.includes("rm -f")) {
      this.script = undefined;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    throw new Error(`unexpected command ${script}`);
  }
}

describe("HookInstaller", () => {
  it.each(["install", "update"] as const)("keeps approval positions through a refused legacy migration and %s retry", async (operation) => {
    const remote = new FakeHost();
    remote.dirs.delete("claude");
    remote.script = HOOK_SCRIPT;
    const hooksPath = "/root/.codex/hooks.json";
    const originalHooks = JSON.stringify({ hooks: { Stop: [
      { hooks: [{ type: "command", command: "'/root/.moshi/hooks/moshi-hook' codex Stop", timeoutSec: 2 }] },
      { hooks: [{ type: "command", command: "user-command" }] },
    ] } });
    const [moshi, user] = codexHookEntries(originalHooks, hooksPath);
    const userBody = `trusted_hash = "${user.hash}"\nenabled = false # keep the user's choice\n`;
    const originalTrust = `[hooks.state.${JSON.stringify(moshi.key)}]\ntrusted_hash = "${moshi.hash}"\nenabled = false\n`
      + `[hooks.state.${JSON.stringify(user.key)}] # user approval\n${userBody}`;
    remote.files.set(".codex/hooks.json", originalHooks);
    remote.files.set(".codex/config.toml", originalTrust);
    const savedTrust = `# concurrent Codex save\n${originalTrust}`;
    remote.beforeTrustWrite = () => {
      remote.beforeTrustWrite = undefined;
      remote.files.set(".codex/config.toml", savedTrust);
    };

    const refused = await new HookInstaller(remote)[operation](host);
    expect(refused.codex.trustFailure).toBe("config-changed");
    expect(remote.files.get(".codex/hooks.json")).toBe(originalHooks);
    expect(remote.files.get(".codex/config.toml")).toBe(savedTrust);
    expect(remote.writes).not.toContain(".codex/hooks.json");
    if (operation === "update") expect(refused).toMatchObject({ updated: false });

    // A new installer models a restart: recovery must not depend on an in-memory mapping.
    remote.writes = [];
    const retried = await new HookInstaller(remote).update(host);
    expect(retried).toMatchObject({ updated: true, codex: { untrustedEvents: [], disabledEvents: ["Stop"] } });
    expect(retried.codex.trustFailure).toBeUndefined();
    expect(remote.writes).toEqual([".codex/config.toml", ".codex/hooks.json"]);
    const [movedUser, movedMoshi] = codexHookEntries(remote.files.get(".codex/hooks.json"), hooksPath);
    expect(movedUser).toMatchObject({ key: moshi.key, command: user.command, hash: user.hash, own: false });
    expect(movedMoshi).toMatchObject({ key: user.key, own: true });
    const trust = remote.files.get(".codex/config.toml")!;
    expect(trust).toContain(`[hooks.state.${JSON.stringify(movedUser.key)}] # user approval\n${userBody}`);
    expect(trust).toContain(`[hooks.state.${JSON.stringify(movedMoshi.key)}]\n# moshi-managed-hook-trust\ntrusted_hash = "${movedMoshi.hash}"\nenabled = false\n`);
  });

  it.each(["install", "update", "uninstall"] as const)("keeps installed hooks and inline approval positions intact on %s", async (operation) => {
    const remote = new FakeHost();
    const installer = new HookInstaller(remote);
    await installer.install(host);
    const original = remote.files.get(".codex/config.toml")!;
    const config = '[hooks]\nstate = { "/root/.codex/hooks.json:stop:0:0" = { trusted_hash = "sha256:keep", enabled = false } }\n';
    remote.files.set(".codex/config.toml", config);
    const hooks = remote.files.get(".codex/hooks.json");
    const script = remote.script;
    remote.writes = [];
    expect((await installer[operation](host)).codex.trustFailure).toBe("invalid-edit");
    expect(remote.files.get(".codex/hooks.json")).toBe(hooks);
    expect(remote.files.get(".codex/config.toml")).toBe(config);
    expect(remote.script).toBe(script);
    expect(remote.writes).toEqual([]);
    remote.files.set(".codex/config.toml", original);
    expect((await installer[operation](host)).codex.trustFailure).toBeUndefined();
  });
  it("refuses a fresh install before writing hooks when approvals use inline tables", async () => {
    const remote = new FakeHost();
    remote.files.set(".codex/config.toml", '[hooks]\nstate = { "user:stop:0:0" = { trusted_hash = "sha256:user", enabled = false } }\n');
    expect((await new HookInstaller(remote).install(host)).codex.trustFailure).toBe("invalid-edit");
    expect(remote.writes).toEqual([]);
    expect(remote.script).toBeUndefined();
  });
  it("installs the script and hooks for each agent, then removes only its own", async () => {
    const remote = new FakeHost();
    const ccmux = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "/root/.codex/hooks/ccmux-stop.sh" }] }] } });
    remote.files.set(".codex/hooks.json", ccmux);
    const installer = new HookInstaller(remote);

    expect((await installer.status(host)).installed).toBe(false);
    const installed = await installer.install(host);
    expect(remote.script).toBe(HOOK_SCRIPT);
    expect(installed).toMatchObject({ installed: true, scriptCurrent: true, claude: { complete: true }, codex: { complete: true } });
    expect(installed.claude.installedEvents).toEqual([
      "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "SessionEnd",
    ]);
    expect(installed.codex.untrustedEvents).toHaveLength(0);

    remote.writes = [];
    await installer.install(host);
    expect(remote.writes).toEqual([]);

    const removed = await installer.uninstall(host);
    expect(removed.installed).toBe(false);
    expect(JSON.parse(remote.files.get(".codex/hooks.json")!)).toEqual(JSON.parse(ccmux));
    expect(remote.script).toBeUndefined();
  });

  it("adds Claude subagent registrations to an existing install and preserves user handlers on uninstall", async () => {
    const remote = new FakeHost();
    remote.dirs.delete("codex");
    const installer = new HookInstaller(remote);
    await installer.install(host);
    const settings = JSON.parse(remote.files.get(".claude/settings.json")!);
    const existing = { matcher: "reviewer", hooks: [{ type: "command", command: "/root/log-child.sh" }] };
    settings.hooks.SubagentStart = [existing];
    delete settings.hooks.SubagentStop;
    remote.files.set(".claude/settings.json", JSON.stringify(settings));
    expect((await installer.status(host)).claude.complete).toBe(false);
    const updated = await installer.update(host);
    expect(updated).toMatchObject({ updated: true, scriptVersion: HOOK_SCRIPT_VERSION, scriptCurrent: true, claude: { complete: true } });
    expect(updated.claude.installedEvents).toEqual(expect.arrayContaining(["SubagentStart", "SubagentStop"]));
    expect(remote.script).toBe(HOOK_SCRIPT);
    expect(JSON.parse(remote.files.get(".claude/settings.json")!).hooks.SubagentStart[0]).toEqual(existing);
    expect((await installer.update(host)).updated).toBe(false);
    await installer.uninstall(host);
    expect(JSON.parse(remote.files.get(".claude/settings.json")!)).toEqual({ hooks: { SubagentStart: [existing] } });
  });

  it("repairs missing trust even when the script and hooks are current", async () => {
    const remote = new FakeHost();
    const installer = new HookInstaller(remote);
    await installer.install(host);
    remote.files.delete(".codex/config.toml");
    expect(await installer.update(host)).toMatchObject({ updated: true, codex: { untrustedEvents: [] } });
  });

  it("leaves the failure chip reason after invalid TOML and retries a corrected config", async () => {
    const remote = new FakeHost();
    remote.files.set(".codex/config.toml", 'broken = "unterminated');
    const installer = new HookInstaller(remote);
    expect((await installer.install(host)).codex).toMatchObject({ trustFailure: "invalid-config" });
    expect(remote.writes).not.toContain(".codex/config.toml");
    remote.files.set(".codex/config.toml", "");
    expect((await installer.update(host)).codex).toMatchObject({ untrustedEvents: [] });
  });

  it("keeps a write failure visible and retries it on the next update", async () => {
    const remote=new FakeHost(); remote.trustWriteFailure=true; const installer=new HookInstaller(remote);
    expect((await installer.install(host)).codex).toMatchObject({trustFailure:"write-failed"});
    remote.trustWriteFailure=false;
    expect((await installer.update(host)).codex.untrustedEvents).toEqual([]);
  });
  it("uses Codex's verified hash for its own hooks when discovery supports it", async () => {
    const remote=new FakeHost(); remote.rpcHash="sha256:"+"a".repeat(64);
    const installed=await new HookInstaller(remote).install(host);
    expect(remote.files.get(".codex/config.toml")).toContain(remote.rpcHash);
    expect(installed.codex.untrustedEvents).toEqual([]);
  });

  it("keeps installed hooks when trust cleanup fails so uninstall can safely retry", async () => {
    const remote=new FakeHost(); const installer=new HookInstaller(remote);await installer.install(host);
    const hooks=remote.files.get(".codex/hooks.json"); remote.trustWriteFailure=true;
    expect((await installer.uninstall(host)).codex).toMatchObject({trustFailure:"write-failed"});
    expect(remote.files.get(".codex/hooks.json")).toBe(hooks);expect(remote.script).toBeDefined();
    remote.trustWriteFailure=false;expect((await installer.uninstall(host)).installed).toBe(false);
  });

  it("uninstalls from a host that cannot parse Codex's approvals", async () => {
    const remote = new FakeHost();
    remote.withoutTomlParser = true;
    const later = { hooks: [{ type: "command", command: "/root/.codex/hooks/later.sh" }] };
    const installer = new HookInstaller(remote);
    await installer.install(host);
    const hooks = JSON.parse(remote.files.get(".codex/hooks.json")!);
    hooks.hooks.Stop.push(later);
    remote.files.set(".codex/hooks.json", JSON.stringify(hooks));
    // Approved by hand in Codex, the only way on such a host.
    const approvals = '[hooks.state."/root/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:moshi"\n';
    remote.files.set(".codex/config.toml", approvals);

    const removed = await installer.uninstall(host);

    expect(removed).toMatchObject({ installed: false, claude: { installedEvents: [] }, codex: { installedEvents: [] } });
    expect(JSON.parse(remote.files.get(".codex/hooks.json")!)).toEqual({ hooks: { Stop: [later] } });
    expect(remote.files.get(".codex/config.toml")).toBe(approvals);
    expect(remote.script).toBeUndefined();
  });

  it("can inspect a malformed Codex hooks file without throwing or exposing its contents", async () => {
    const remote=new FakeHost();remote.files.set(".codex/hooks.json","{malformed");
    expect((await new HookInstaller(remote).status(host)).codex.installedEvents).toEqual([]);
  });

  it("keys trust by the physical hooks directory for symlinked homes", async () => {
    const remote=new FakeHost();remote.hooksPath="/physical/codex/hooks.json";
    await new HookInstaller(remote).install(host);
    expect(remote.files.get(".codex/config.toml")).toContain("/physical/codex/hooks.json:stop:0:0");
  });

  it("asks to update an older script and never downgrades a newer one", async () => {
    const remote = new FakeHost();
    const installer = new HookInstaller(remote);
    await installer.install(host);
    remote.scriptVersion = HOOK_SCRIPT_VERSION - 1;
    expect(await installer.status(host)).toMatchObject({ installed: false, scriptCurrent: false, expectedScriptVersion: HOOK_SCRIPT_VERSION });
    remote.script = "#!/bin/sh\n# newer";
    remote.scriptVersion = HOOK_SCRIPT_VERSION + 1;
    expect(await installer.status(host)).toMatchObject({ installed: true, scriptCurrent: true });
    await installer.install(host);
    expect(remote.script).toBe("#!/bin/sh\n# newer");
  });

  it("updates an older script in place and adds events and detected agents on opted-in hosts", async () => {
    const remote = new FakeHost();
    const installer = new HookInstaller(remote);
    // Nothing installed yet: an update installs nothing.
    expect(await installer.update(host)).toMatchObject({ updated: false });
    expect(remote.script).toBeUndefined();
    expect(remote.writes).toEqual([]);

    // Claude hooks from an older Moshi, missing an event added since; Codex never installed.
    remote.dirs.delete("codex");
    await installer.install(host);
    remote.dirs.add("codex");
    remote.dirs.add("antigravity");
    const claude = JSON.parse(remote.files.get(".claude/settings.json")!);
    delete claude.hooks.PostToolUseFailure;
    remote.files.set(".claude/settings.json", JSON.stringify(claude));
    remote.script = "#!/bin/sh\n# Moshi Hub agent hook v10";
    remote.scriptVersion = 10;
    remote.writes = [];

    const updated = await installer.update(host);
    expect(updated.updated).toBe(true);
    expect(remote.script).toBe(HOOK_SCRIPT);
    expect(remote.writes).toEqual([".codex/config.toml", ".claude/settings.json", ".codex/hooks.json", ".gemini/config/hooks.json"]);
    expect(updated.claude.complete).toBe(true);
    expect(updated.codex.complete).toBe(true);
    expect(updated.antigravity?.complete).toBe(true);

    // Up to date: nothing to do.
    remote.scriptVersion = HOOK_SCRIPT_VERSION;
    remote.writes = [];
    expect(await installer.update(host)).toMatchObject({ updated: false });
    expect(remote.writes).toEqual([]);
  });

  it("never downgrades a newer script, and leaves a host whose tmux cannot run hooks alone", async () => {
    const remote = new FakeHost();
    const installer = new HookInstaller(remote);
    await installer.install(host);
    remote.script = "#!/bin/sh\n# newer";
    remote.scriptVersion = HOOK_SCRIPT_VERSION + 1;
    expect(await installer.update(host)).toMatchObject({ updated: false });
    expect(remote.script).toBe("#!/bin/sh\n# newer");

    remote.scriptVersion = HOOK_SCRIPT_VERSION - 1;
    remote.tmux = "tmux 2.7";
    expect(await installer.update(host)).toMatchObject({ updated: false });
    expect(remote.script).toBe("#!/bin/sh\n# newer");
  });

  it("refuses to install when a config file is not valid JSON, without touching the host", async () => {
    const remote = new FakeHost();
    remote.files.set(".claude/settings.json", "{ broken");
    await expect(new HookInstaller(remote).install(host)).rejects.toThrow("settings.json 无法解析，未做任何修改");
    expect(remote.script).toBeUndefined();
    expect(remote.writes).toEqual([]);
  });

  it("only touches agents that exist on the host", async () => {
    const remote = new FakeHost();
    remote.dirs.delete("claude");
    const status = await new HookInstaller(remote).install(host);
    expect(remote.writes).toEqual([".codex/hooks.json", ".codex/config.toml"]);
    expect(status.claude.available).toBe(false);
    remote.dirs.clear();
    await expect(new HookInstaller(remote).install(host)).rejects.toThrow("没有找到");
  });
});

describe("pane hook state overlay", () => {
  const listing = [
    "noise",
    "__MOSHI_PANES_BEGIN_V1__",
    "%1\ttest\t0\t0\t1\t1\tclaude\t/root/work\tworking\tclaude\tPreToolUse\t7\t1760000000\t\tnpm test",
    "%2\ttest2\t0\t0\t1\t1\tbash\t/root\t\t\t\t\t\t\t",
    "%3\tagents\t1\t0\t0\t0\tcodex\t/srv\twaiting_permission\tcodex\tPermissionRequest\t3\t1760000001\t3\tgit push\torigin",
    "__MOSHI_PANES_END_V1__",
  ].join("\n");
  const session = (target: string): SessionRecord => ({
    id: `s-${target}`, provider: "tmux", hostId: "h1", remoteSessionId: target, runtimeState: "ready",
  });

  it("maps hook state to session runtime state", () => {
    const panes = parsePaneStates(listing);
    expect(applyPaneState(session("test"), panes)).toMatchObject({
      runtimeState: "working", agentType: "claude", cwd: "/root/work", hookState: { paneId: "%1", state: "working", seq: 7 },
    });
    expect(applyPaneState(session("agents:1"), panes)).toMatchObject({
      runtimeState: "waiting", attentionType: "permission", pendingTool: "git push origin",
    });
    const plain = applyPaneState(session("test2"), panes);
    expect(plain.runtimeState).toBe("ready");
    expect(plain.hookState).toBeUndefined();
  });

  it("resolves an explicit pane id target to that pane", () => {
    const panes = parsePaneStates(listing);
    expect(paneForTarget(panes, "%3")?.sessionName).toBe("agents");
    expect(applyPaneState(session("%1"), panes)).toMatchObject({ hookState: { paneId: "%1" } });
    expect(paneForTarget(panes, "%9")).toBeUndefined();
  });
});

describe("HookInstaller safety", () => {
  it("refuses hosts whose tmux is too old for pane options", async () => {
    const remote = new FakeHost();
    remote.tmux = "tmux 2.7";
    await expect(new HookInstaller(remote).install(host)).rejects.toThrow("tmux 3.0");
    expect(remote.writes).toEqual([]);
    expect((await new HookInstaller(remote).status(host)).tmuxSupported).toBe(false);
  });

  it("counts hooks as installed on a daemon host without tmux, but still asks for tmux where tmux keeps sessions", async () => {
    const remote = new FakeHost();
    remote.tmux = "";
    const local = { id: "local", address: "127.0.0.1", sshPort: 22, username: "me", sessionKeeper: "daemon" } as HostRecord;
    const installer = new HookInstaller(remote, { localUser: "me" });
    const installed = await installer.install(local);
    expect(installed).toMatchObject({ installed: true, tmuxSupported: false });
    // This Mac's record from before the setting existed keeps tmux, and so needs it, as before.
    const { sessionKeeper: _keeper, ...legacy } = local;
    expect((await installer.status(legacy as HostRecord)).installed).toBe(false);
    await expect(installer.install(legacy as HostRecord)).rejects.toThrow("tmux 3.0");
    // The same Mac set to keep sessions in tmux needs tmux again.
    const tmuxLocal = { ...local, sessionKeeper: "tmux" } as HostRecord;
    expect((await installer.status(tmuxLocal)).installed).toBe(false);
    await expect(installer.install(tmuxLocal)).rejects.toThrow("tmux 3.0");
    // A remote host keeping its sessions in its own daemon needs no tmux either.
    const remoteHost = { id: "r", address: "10.0.0.2", sessionKeeper: "daemon" } as HostRecord;
    expect((await installer.status(remoteHost)).installed).toBe(true);
    expect((await installer.status({ ...remoteHost, sessionKeeper: "tmux" })).installed).toBe(false);
  });

  it("quotes a home directory with spaces in hook commands", async () => {
    const remote = new FakeHost();
    remote.home = "/Users/my user";
    await new HookInstaller(remote).install(host);
    const command = JSON.parse(remote.files.get(".codex/hooks.json")!).hooks.Stop[0].hooks[0].command;
    expect(command).toBe("'/Users/my user/.moshi/hooks/moshi-hook' codex Stop");
    expect((await new HookInstaller(remote).status(host)).codex.complete).toBe(true);
  });

  it("preserves trust when uninstalling shifts Codex hooks added after Moshi's", async () => {
    const remote = new FakeHost();
    await new HookInstaller(remote).install(host);
    const config = JSON.parse(remote.files.get(".codex/hooks.json")!);
    config.hooks.Stop.push({ hooks: [{ type: "command", command: "/root/.codex/hooks/later.sh" }] });
    remote.files.set(".codex/hooks.json", JSON.stringify(config));
    const status = await new HookInstaller(remote).uninstall(host);
    expect(status.notes).toBeUndefined();
  });

  it("installs, reports, and uninstalls Antigravity hooks without disturbing Orca hooks", async () => {
    const remote = new FakeHost();
    remote.dirs.clear();
    remote.dirs.add("antigravity");
    const orcaConfig = JSON.stringify({ "orca-status": { Stop: [{ type: "command", command: "/bin/sh orca" }] } });
    remote.files.set(".gemini/config/hooks.json", orcaConfig);

    const installer = new HookInstaller(remote);
    const installed = await installer.install(host);
    expect(installed.installed).toBe(true);
    expect(installed.antigravity).toMatchObject({ available: true, complete: true, enabled: true, untrustedEvents: [] });
    expect(installed.antigravity?.installedEvents).toEqual([
      "SessionStart",
      "PreInvocation",
      "PostInvocation",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ]);

    const written = JSON.parse(remote.files.get(".gemini/config/hooks.json")!);
    expect(written["orca-status"]).toEqual(JSON.parse(orcaConfig)["orca-status"]);
    expect(written["moshi-status"]).toBeDefined();

    // Respects enabled: false set by the user on the moshi-status block.
    written["moshi-status"].enabled = false;
    remote.files.set(".gemini/config/hooks.json", JSON.stringify(written));
    expect((await installer.status(host)).antigravity?.enabled).toBe(false);

    const uninstalled = await installer.uninstall(host);
    expect(uninstalled.antigravity?.installedEvents).toEqual([]);
    expect(JSON.parse(remote.files.get(".gemini/config/hooks.json")!)).toEqual(JSON.parse(orcaConfig));
  });
});
