import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { HookStateService } from "../hooks/HookStateService";
import { remotePathPreamble } from "../remote-environment";
import { probeSeatbeltAsync } from "../sandbox/SeatbeltSandbox";
import { SessionBackends } from "./SessionBackends";
import { TmuxAgentTerminal } from "./TmuxAgentTerminal";
import { TmuxBackend } from "./TmuxBackend";

vi.mock("../sandbox/SeatbeltSandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/SeatbeltSandbox")>(),
  probeSeatbeltAsync: vi.fn(),
}));

describe("tmux pane modes", () => {
  const host = { id: "host" } as HostRecord;
  const fields = ["%7", "work", 0, 0, 1, 1, "codex", "/repo", "idle", "codex", "Stop", 3, 0, "", 4242];

  it.each([0, 1])("reads pane_in_mode=%i without shifting the pane PID or hook detail", async (mode) => {
    const stdout = [
      "__MOSHI_PANES_BEGIN_V3__",
      [...fields, mode, "detail", "with tabs"].join("\t"),
      "__MOSHI_PANES_END_V3__",
    ].join("\n");
    const run = vi.fn(async () => ({ stdout, stderr: "", exitCode: 0 }));
    const terminal = new TmuxAgentTerminal({ run }, new HookStateService({ run }));
    const expected = { paneId: "%7", currentCommand: "codex", panePid: 4242, inCopyMode: mode === 1, detail: "detail with tabs" };
    expect(await terminal.panes(host)).toMatchObject([expected]);
    expect(run).toHaveBeenCalledWith(host, ["sh", "-c", expect.stringContaining("#{pane_pid}\t#{pane_in_mode}\t#{@moshi_children}\t#{@moshi_detail}")],
      expect.objectContaining({ retryableRead: true }));
    const tmux = new TmuxBackend({ run });
    const backends = new SessionBackends([tmux]);
    expect(backends.resolveTarget(await backends.panes(host), "%7", "tmux")).toMatchObject(expected);
    expect(tmux.cachedPanes(host.id)).toMatchObject([expected]);
    expect(await tmux.inputPane(host, "%7")).toMatchObject(expected);
  });

  it("keeps numeric detail text in older listings separate from copy mode", async () => {
    const stdout = ["__MOSHI_PANES_BEGIN_V2__", [...fields, "1", "detail"].join("\t"), "__MOSHI_PANES_END_V2__"].join("\n");
    const run = vi.fn(async () => ({ stdout, stderr: "", exitCode: 0 }));
    const [pane] = await new TmuxAgentTerminal({ run }, new HookStateService({ run })).panes(host);
    expect(pane).toMatchObject({ panePid: 4242, detail: "1 detail" });
    expect(pane.inCopyMode).toBeUndefined();
  });
});

describe("tmux pane-targeted commands", () => {
  const host = { id: "host" } as HostRecord;

  function paneRunner(format: string, state: string, expectedWrites: string, normalScreen = "") {
    const stub = [
      "tmux() {",
      "  case \"$1\" in",
      "    display-message) [ \"$*\" = \"display-message -p -t %7 $PANE_FORMAT\" ] || return 1;",
      "      printf '%s\\n' \"$PANE_STATE\" ;;",
      "    capture-pane) [ \"${PANE_STATE%%|*}\" = 1 ] && [ \"$*\" = \"capture-pane -p -J -a -q -t %7\" ] || return 1;",
      "      printf '%s' \"$NORMAL_SCREEN\" ;;",
      "    load-buffer|paste-buffer|send-keys) printf '%s\\n' \"$*\" >&2 ;;",
      "    *) return 1 ;;",
      "  esac",
      "}",
      "",
    ].join("\n");
    return vi.fn(async (_host: HostRecord, [, , script, ...args]: string[]) => {
      const { stdout, stderr, status, error } = spawnSync("/bin/sh", ["-c", stub + script, ...args], {
        encoding: "utf8",
        env: { PANE_FORMAT: format, PANE_STATE: state, NORMAL_SCREEN: normalScreen },
      });
      if (status === null) throw error ?? new Error("tmux test script terminated");
      expect(stderr.trim().replace(/moshi-\d+/gu, "moshi-PID")).toBe(expectedWrites);
      return { stdout, stderr, exitCode: status };
    });
  }

  it.skipIf(process.platform === "win32").each([
    ["1|42", "codex resume earlier\n$ codex --cloud\n", "codex resume earlier\n$ codex --cloud\n"],
    ["1|0", "", ""],
    ["1|0", "  \n\t \n", ""],
    ["1|42", "", null],
    ["1|42", "  \n\t \n", null],
    ["0|0", "inline screen", undefined],
    ["0|42", "inline screen", undefined],
  ] as const)("checks the saved viewport and scrollback before trusting a normal screen (%s, %j)", async (state, screen, expected) => {
    const run = paneRunner("#{alternate_on}|#{history_size}", state, "", screen);
    const backend = new TmuxBackend({ run });
    await expect(backend.captureNormalScreen(host, "%7", { lines: 40 })).resolves.toBe(expected);
    expect(run).toHaveBeenCalledExactlyOnceWith(host, ["sh", "-c", expect.any(String), "sh", "%7"]);
  });

  it.skipIf(process.platform === "win32")("reports an unavailable baseline when a blank viewport hides pre-clear history", async () => {
    const run = paneRunner("#{alternate_on}|#{history_size}", "1|3", "", "\n\n\n");
    const normal = await new TmuxBackend({ run }).captureNormalScreen(host, "%7", { lines: 40 });
    expect(normal).toBeNull();
    await expect(run.mock.results[0].value).resolves.toMatchObject({ stdout: "MOSHI_UNAVAILABLE\n" });
  });

  it.each([
    [1, "MOSHI_ALT\npartial capture"],
    [0, ""],
    [0, "MOSHI_INLINE\nunexpected output"],
  ] as const)("treats a failed or unmarked normal-screen capture as unavailable (%i, %j)", async (exitCode, stdout) => {
    const run = vi.fn(async () => ({ stdout, stderr: "", exitCode }));
    await expect(new TmuxBackend({ run }).captureNormalScreen(host, "%7")).resolves.toBeNull();
  });

  it.skipIf(process.platform === "win32").each([
    ["0|0|zsh", "sent"],
    ["0|1|zsh", "busy"],
    ["0||zsh", "busy"],
    ["0|0|codex", "busy"],
    ["1|0|zsh", "copy_mode"],
    ["1|1|zsh", "copy_mode"],
  ])("checks %s on the host before pasting a command and sending Enter (%s)", async (state, result) => {
    const format = "#{pane_in_mode}|#{pane_synchronized}|#{pane_current_command}";
    const writes = ["load-buffer -b moshi-PID -", "paste-buffer -p -d -b moshi-PID -t %7", "send-keys -t %7 Enter"];
    const run = paneRunner(format, state, result === "sent" ? writes.join("\n") : "");
    const command = "codex --cloud resume thread-42";
    await expect(new TmuxBackend({ run }).typeCommand(host, "%7", command)).resolves.toBe(result);
    expect(run).toHaveBeenCalledExactlyOnceWith(host, ["sh", "-c", expect.any(String), "sh", "%7"], { stdin: command });
  });

  const tmuxClient = ["sh", "-c", `${remotePathPreamble}; exec "$@"`, "sh", "tmux"];
  const ifPane = ["if-shell", "-F", "-t", "%7"];
  const blocked = "if-shell -F -t %7 '#{==:#{pane_in_mode},1}' 'display-message -p MOSHI_COPY_MODE' 'display-message -p MOSHI_BUSY'";
  const eofFields = "#{pane_in_mode}|#{pane_synchronized}|#{pane_active}|#{window_active}|#{pane_current_command}";
  const eofArgs = (escaped: string) => [
    ...tmuxClient, ...ifPane, `#{==:${eofFields},0|0|1|1|${escaped}}`,
    "send-keys -t %7 C-d ; display-message -p MOSHI_SENT", blocked,
  ];

  // Evaluate the equality formats in the generated argv and trace only the selected branches.
  function keyRunner(initial: string, afterCancel = initial) {
    const writes: string[] = [];
    const run = vi.fn(async (_host: HostRecord, args: string[]) => {
      let state = initial;
      const matches = (condition: string) => {
        const match = /^#\{==:([^,]+),(.*)\}$/u.exec(condition);
        if (!match) throw new Error("Unexpected tmux condition");
        const values = state.split("|");
        const actual = match[1].split("|").map((field) => values[eofFields.split("|").indexOf(field)]).join("|");
        return actual === match[2].replace(/#([#},])/gu, "$1");
      };
      const separator = args.indexOf(";");
      if (separator !== -1 && matches(args[separator - 2])) {
        writes.push(args[separator - 1]);
        state = afterCancel;
      }
      const [condition, send, fallback] = args.slice(-3);
      const [, mode, , copy, , busy] = fallback.split("'");
      const commands = (matches(condition) ? send : matches(mode) ? copy : busy).split(" ; ");
      const marker = commands.pop()!.replace(/^display-message -p /u, "");
      writes.push(...commands);
      return { stdout: marker + "\n", stderr: "", exitCode: 0 };
    });
    return { run, writes };
  }

  it.each([
    ["0|0|1|1|codex", "sent"],
    ["0|0|1|1|zsh", "busy"],
    ["0|0|1|1|codex-helper", "busy"],
    ["0|0|0|1|codex", "busy"],
    ["0|0|1|0|codex", "busy"],
    ["0|1|1|1|codex", "busy"],
    ["0||1|1|codex", "busy"],
    ["0|0||1|codex", "busy"],
    ["0|0|1||codex", "busy"],
    ["1|0|1|1|codex", "copy_mode"],
    ["1|0|1|1|zsh", "copy_mode"],
    ["1|1|1|1|codex", "copy_mode"],
  ])("checks %s and sends C-d in one tmux server operation (%s)", async (state, result) => {
    const { run, writes } = keyRunner(state);
    await expect(new TmuxBackend({ run }).sendEof(host, "%7", "codex")).resolves.toBe(result);
    expect(run).toHaveBeenCalledExactlyOnceWith(host, eofArgs("codex"));
    expect(writes).toEqual(result === "sent" ? ["send-keys -t %7 C-d"] : []);
  });

  it("escapes the expected foreground only in the format operand and keeps it out of both command branches", async () => {
    const expected = "codex#{pane_id},} 'custom' ; display-message -p OTHER";
    const { run, writes } = keyRunner("0|0|1|1|" + expected);
    await expect(new TmuxBackend({ run }).sendEof(host, "%7", expected)).resolves.toBe("sent");
    expect(run).toHaveBeenCalledExactlyOnceWith(host, eofArgs("codex##{pane_id#}#,#} 'custom' ; display-message -p OTHER"));
    expect(writes).toEqual(["send-keys -t %7 C-d"]);
  });

  it.each([
    ["0|0", "0|0", "send-keys -t %7 C-c", "sent"],
    ["1|0", "0|0", "send-keys -t %7 -X cancel\nsend-keys -t %7 C-c", "sent"],
    ["1|0", "1|0", "send-keys -t %7 -X cancel", "copy_mode"],
    ["1|1", "1|1", "send-keys -t %7 -X cancel", "copy_mode"],
    ["1|1", "0|1", "send-keys -t %7 -X cancel", "failed"],
    ["1|0", "0|1", "send-keys -t %7 -X cancel", "failed"],
    ["0|1", "0|1", "", "failed"],
    ["0|", "0|", "", "failed"],
  ])("checks copy mode and synchronization on desktop cancel (%s to %s)", async (state, afterCancel, keys, result) => {
    const { run, writes } = keyRunner(state, afterCancel);
    const cancel = new TmuxBackend({ run }).sendCancel(host, "%7");
    if (result === "failed") await expect(cancel).rejects.toThrow("Failed to cancel tmux input");
    else await expect(cancel).resolves.toBe(result);
    expect(run).toHaveBeenCalledExactlyOnceWith(host, [
      ...tmuxClient, ...ifPane, "#{==:#{pane_in_mode},1}", "send-keys -t %7 -X cancel", ";",
      ...ifPane, "#{==:#{pane_in_mode}|#{pane_synchronized},0|0}",
      "send-keys -t %7 C-c ; display-message -p MOSHI_SENT", blocked,
    ]);
    expect(writes.join("\n")).toBe(keys);
  });

  it.each([
    [1, "MOSHI_SENT\n"],
    [0, ""],
    [0, "MOSHI_SENT\nMOSHI_BUSY\n"],
  ] as const)("rejects a failed client or missing acknowledgment (%i, %j)", async (exitCode, stdout) => {
    const run = vi.fn(async () => ({ stdout, stderr: "", exitCode }));
    const terminal = new TmuxAgentTerminal({ run }, {} as never);
    await expect(terminal.sendEof(host, "%7", "codex")).rejects.toThrow(
      exitCode ? "Failed to send tmux EOF" : "Missing tmux EOF acknowledgment",
    );
    await expect(terminal.sendCancel(host, "%7")).rejects.toThrow("Failed to cancel tmux input");
  });

  it.each(["", "  ", "\tcodex", "code\nx", "codex\x1b", "codex\x7f"])("rejects an invalid expected command %j", async (command) => {
    const run = vi.fn();
    const terminal = new TmuxAgentTerminal({ run }, {} as never);
    await expect(terminal.sendEof(host, "%7", command)).rejects.toThrow("Invalid expected tmux command");
    expect(run).not.toHaveBeenCalled();
  });

  it("requires exact pane IDs and propagates client failures", async () => {
    const run = vi.fn().mockRejectedValue(new Error("target disappeared"));
    const terminal = new TmuxAgentTerminal({ run }, {} as never);
    await expect(terminal.sendEof(host, "work", "codex")).rejects.toThrow("Invalid tmux pane id");
    await expect(terminal.sendCancel(host, "work")).rejects.toThrow("Invalid tmux pane id");
    expect(run).not.toHaveBeenCalled();
    await expect(terminal.sendEof(host, "%7", "codex")).rejects.toThrow("target disappeared");
    await expect(terminal.sendCancel(host, "%7")).rejects.toThrow("target disappeared");
  });
});

describe("tmux OS sandbox start", () => {
  const host = { id: "host" } as HostRecord;
  const sandboxSettingsStore = {
    get: async () => ({ mode: "read-only", networkAccess: "loopback", autoApplyProjectContract: false }) as const,
  };

  it("fails on a remote host before sending a command", async () => {
    const run = vi.fn();
    const terminal = new TmuxAgentTerminal({ run }, {} as never, { sandboxSettingsStore, isLocal: () => false });
    await expect(terminal.startAgent(host, "%7", "codex")).rejects.toThrow("Required OS sandbox is unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("pins the pane's workspace and sends the staged launcher instead of the CLI", async () => {
    vi.mocked(probeSeatbeltAsync).mockResolvedValueOnce(true);
    let script: string | undefined;
    const run = vi.fn(async (_host: HostRecord, args: string[]) => {
      if (args[2].includes("#{pane_current_path}")) return { stdout: `${process.cwd()}\n`, stderr: "", exitCode: 0 };
      script = args.at(-1)?.replace(/^\/bin\/sh /u, "");
      expect(script && readFileSync(script, "utf8")).toContain("/usr/bin/sandbox-exec");
      return { stdout: "MOSHI_BUSY\n", stderr: "", exitCode: 0 };
    });
    const terminal = new TmuxAgentTerminal({ run }, {} as never, { sandboxSettingsStore, isLocal: () => true });
    await expect(terminal.startAgent(host, "%7", "codex", "gpt-5")).resolves.toBe("busy");
    expect(run).toHaveBeenCalledTimes(2);
    expect(script && existsSync(script)).toBe(false);
  });
});
