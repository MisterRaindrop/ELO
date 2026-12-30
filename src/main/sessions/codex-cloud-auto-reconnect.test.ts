import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CloudReconnectResult } from "../../shared/cloud-sessions";
import type { HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { TypeCommandResult } from "../executions/AgentTerminal";
import {
  CodexCloudAutoReconnect,
  inspectCodexCloudScreen,
  codexCloudExitThreadId,
  readCodexCloudAuthFingerprint,
  type TrackCloudWrite,
} from "./codex-cloud-auto-reconnect";
import type { SessionBackend } from "./session-backend";

const changed = "Your cloud sign-in changed or expired. Sign in again to access this conversation.";
const ended = "Cloud stream ended. Reopen the conversation to reconnect.";
const restore = "Cloud could not restore the reply stream for this conversation.";
const longReply = "• A long reply\n" + "  continuation line\n".repeat(29);
const placeholder = "\x1b[1m›\x1b[22m \x1b[2mAsk Codex to do anything\x1b[0m";
const disconnected = (message = changed, prompt = placeholder) =>
  `• Last reply\n\n\x1b[31m■ ${message}\x1b[39m\n\n──────────\n${prompt}\n──────────\n  ? for shortcuts\n`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Codex Cloud screen recognition", () => {
  it.each([
    [changed, "sign_in_changed"],
    [ended, "stream_ended"],
    [restore, "stream_ended"],
  ])("accepts the complete status %s at a dimmed composer", (message, reason) => {
    expect(inspectCodexCloudScreen(disconnected(message))).toBe(reason);
    expect(inspectCodexCloudScreen(message + "\n› ")).toBe(reason);
    expect(inspectCodexCloudScreen(disconnected(message, "› \x1b[90mSuggest a fix\x1b[0m"))).toBe(reason);
  });

  it("joins a wrapped error but preserves input styles", () => {
    expect(inspectCodexCloudScreen(disconnected(changed.replace("Sign in", "\n  Sign in"), "› "))).toBe(
      "sign_in_changed",
    );
    expect(inspectCodexCloudScreen(disconnected(restore.replace("reply stream", "reply\r\n  stream")))).toBe(
      "stream_ended",
    );
    expect(inspectCodexCloudScreen(disconnected(ended, "› \x1b[38;5;245mTry this\x1b[0m"))).toBe("stream_ended");
  });

  it("only considers the reply after an old disconnect", () => {
    expect(inspectCodexCloudScreen("■ " + ended + "\n• A later reply\n› ")).toBe("reply");
  });

  it("recognizes a multiline reply that quotes the stream error", () => {
    expect(inspectCodexCloudScreen("• Example:\n  " + ended + "\n› ")).toBe("reply");
  });

  it("accepts an earlier user turn above a complete composer box", () => {
    const screen = "• Older\n› question\n" + disconnected(ended).replace("Last reply", "Reply");
    expect(inspectCodexCloudScreen(screen)).toBe("stream_ended");
    const noReply = "› previous question\n\n" + disconnected(ended).replace("• Last reply\n\n", "");
    expect(inspectCodexCloudScreen(noReply)).toBe("stream_ended");
  });

  it.each([
    [changed, "sign_in_changed"],
    [ended, "stream_ended"],
    [restore, "stream_ended"],
  ])("recognizes %s above a matching composer box without a status footer", (message, reason) => {
    const screen = `■ ${message}\n──────────\n› \n──────────`;
    expect(inspectCodexCloudScreen(screen)).toBe(reason);
    expect(inspectCodexCloudScreen("› previous question\n• Reply\n" + screen)).toBe(reason);
  });

  it("distinguishes a long reply quoting a disconnect from a left-margin error banner", () => {
    expect(inspectCodexCloudScreen(longReply + "  ■ " + changed + "\n› ")).toBeUndefined();
    expect(inspectCodexCloudScreen(longReply + "  " + ended + "\n› ")).toBe("reply");
    expect(inspectCodexCloudScreen(longReply + "■ " + ended + "\n› ")).toBe("stream_ended");
  });

  it.each([" ■ " + changed, "  ■ " + ended, "  " + restore, ended])(
    "rejects a quoted error when the capture starts inside a reply (%s)",
    (quote) => {
      const clipped = "  continuation line\n".repeat(30);
      expect(inspectCodexCloudScreen(clipped + quote + "\n› ")).toBeUndefined();
    },
  );

  it("accepts bare errors only at the start of the first nonempty row", () => {
    const footer = "\n› \n─────\n  ? for shortcuts";
    expect(inspectCodexCloudScreen(" preceding text\n" + ended + footer)).toBeUndefined();
    expect(inspectCodexCloudScreen(" ■ " + ended + footer)).toBeUndefined();
    expect(inspectCodexCloudScreen("\n" + ended + footer)).toBe("stream_ended");
  });

  it.each(["›", "❯", ">"])("checks the exact %s line even without a space after its glyph", (glyph) => {
    const before = "› \x1b[2mEarlier placeholder\x1b[0m\n\n\x1b[0m\n";
    const screen = (input: string) => before + disconnected(changed, glyph + input);
    expect(inspectCodexCloudScreen(screen("draft"))).toBeUndefined();
    expect(inspectCodexCloudScreen(screen(""))).toBe("sign_in_changed");
    expect(inspectCodexCloudScreen(screen("\x1b[2mAsk Codex\x1b[0m"))).toBe("sign_in_changed");
    expect(inspectCodexCloudScreen(screen("\x1b[90mTry this\x1b[39m"))).toBe("sign_in_changed");
    expect(inspectCodexCloudScreen(screen("\x1b[38;5;245mTry this\x1b[0m"))).toBe("sign_in_changed");
  });

  it("ignores submitted turns above the border when capture trims the empty composer to a bare glyph", () => {
    const screen = (prompt: string) => "› previous question\n" + disconnected(changed, prompt);
    expect(inspectCodexCloudScreen(screen("›"))).toBe("sign_in_changed");
    expect(inspectCodexCloudScreen(screen("›draft"))).toBeUndefined();
  });

  it.each([
    "› unsent message",
    "› \x1b[1;36mtyped then styled\x1b[0m",
    "  \x1b[1m❯\x1b[0mdraft",
    "›\x1b[2mplaceholder\x1b[22mdraft",
    "❯ \x1b[90mhint\x1b[39mtyped",
    "> \x1b[38;5;243mhint\x1b[0m draft",
    "› \x1b[2m\x1b[0mdraft",
    "› \x1b[38;2;90;20;30mtruecolor draft\x1b[0m",
    "› draft\nsecond line",
    "› \n  second line only",
    "› [Pasted Content 20 chars]",
    "› /resume",
    "› " + changed,
  ])("protects an unsent draft %j", (draft) => {
    expect(inspectCodexCloudScreen(disconnected(changed, draft))).toBeUndefined();
  });

  it.each([
    "gpt-5 is returning an error",
    "  gpt-5 is returning an error",
    "gpt-5",
    "  gpt-6.3-astra high · 100% left · ~/repo",
    "  ─────\n  ? for shortcuts",
    "? for shortcuts\nplease check this",
    "? for shortcuts · please check this",
    "─────",
    "─────\n  ? for shortcuts\n  please check this",
    "─────\n  gpt-5 high · please check this",
    "─────\n  gpt-5 high · 100% left · ~/repo\nplease check this",
    "─────\n  gpt-6.3-astra high · 100% left · ~/My·Project",
    "─────\n  ? for shortcuts        /Users/me/My App/repo  please check this",
    "─────\n  ? for shortcuts        /Users/me/My App/repo\n  please check this",
    "─────\n  ? for shortcuts        My Project",
    "─────\n─────\n  ? for shortcuts",
  ])("protects a blank first line followed by a possible draft %j", (continuation) => {
    expect(inspectCodexCloudScreen(`■ ${changed}\n› \n${continuation}`)).toBeUndefined();
    expect(inspectCodexCloudScreen(disconnected(changed, `› \n${continuation}`))).toBeUndefined();
  });

  it.each([
    "─────\n  gpt-6.3-astra high · 100% left · ~/repo",
    "─────\n  gpt-6.3-astra high · 100% left · ~/My Project",
    "─────\n  ? for shortcuts",
    "─────\n  ? for shortcuts        ~",
    "─────\n  ? for shortcuts        /Users/me/My App/repo",
    "─────\n  ? for shortcuts\n  95% context left",
    "? for shortcuts · 95% context left",
    "gpt-5 · 50% left",
  ])("accepts a blank composer with a complete footer %j", (footer) => {
    expect(inspectCodexCloudScreen(`■ ${changed}\n› \n${footer}`)).toBe("sign_in_changed");
  });

  it.each([
    "• Working (12s • esc to interrupt)",
    "Thinking…",
    "Would you like to run this command?",
    "› 1. First\n  2. Second",
    "Enter to select · Esc to cancel",
    "Queued follow-up inputs",
  ])("refuses an active turn or interactive prompt %s", (prompt) => {
    expect(inspectCodexCloudScreen(prompt + "\n" + disconnected())).toBeUndefined();
  });

  it.each([
    "› " + changed + "\n› ",
    "› Please explain\n  this message\n  " + changed + "\n› ",
    "› Explain this error\n  ■ " + changed + "\n› ",
    "• " + ended + "\n› ",
    "• Example:\n  ■ " + restore + "\n› ",
    "This is a log: " + restore + "\n› ",
    "■ " + ended + " and more\n› ",
    "■ " + ended + "\n› a newer submission\n› ",
    "■ " + ended + "\n" + "older line\n".repeat(30) + "› ",
    "■ " + changed,
    "■ unrelated error\n› ",
    "■ " + changed + "\n› \n• recovered",
  ])("ignores prose, old output and incomplete screens %j", (screen) => {
    expect(inspectCodexCloudScreen(screen)).toBeUndefined();
  });
});

async function temporaryHome() {
  const home = await mkdtemp(join(tmpdir(), "elo-auto-reconnect-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  return home;
}

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (exp: unknown, suffix = "test") => `${encoded({ alg: "RS256" })}.${encoded({ exp })}.${suffix}`;
const auth = (access_token: string) => ({ auth_mode: "chatgpt", tokens: { access_token } });
const saveAuth = (home: string, contents: unknown) => writeFile(join(home, "auth.json"), JSON.stringify(contents));

describe("local ChatGPT auth", () => {
  const now = 1_800_000_000_000;
  const valid = jwt(now / 1000 + 61);

  it("exposes only an opaque fingerprint, stable across refresh metadata changes and unique per token", async () => {
    const home = await temporaryHome();
    const read = () => readCodexCloudAuthFingerprint(home, now);
    await saveAuth(home, auth(valid));
    const key = await read();
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(key).not.toContain(valid);
    await saveAuth(home, { ...auth(valid), last_refresh: "later" });
    expect(await read()).toBe(key);
    await saveAuth(home, { tokens: { access_token: valid, id_token: "legacy" } });
    expect(await read()).toBe(key);
    await saveAuth(home, auth(jwt(now / 1000 + 61, "rotated")));
    expect(await read()).not.toBe(key);
  });

  it("silently rejects missing, unreadable or malformed profiles", async () => {
    const home = await temporaryHome();
    expect(await readCodexCloudAuthFingerprint(home, now)).toBeUndefined();
    await writeFile(join(home, "auth.json"), "broken private data");
    expect(await readCodexCloudAuthFingerprint(home, now)).toBeUndefined();
    expect(await readCodexCloudAuthFingerprint(join(home, "auth.json"), now)).toBeUndefined();
    expect(await readCodexCloudAuthFingerprint("relative", now)).toBeUndefined();
  });

  it.each([
    null,
    {},
    { auth_mode: "chatgpt" },
    { auth_mode: "apikey", tokens: { access_token: valid, id_token: "ignored" } },
    { tokens: { access_token: valid }, OPENAI_API_KEY: "placeholder" },
    auth("opaque"),
    auth("bad.payload.invalid"),
    auth(valid + ".extra"),
    auth(jwt("9999999999")),
    auth("bad." + encoded({ exp: now / 1000 + 600 }) + ".test"),
    auth(jwt(undefined)),
    auth(jwt(now / 1000 - 1)),
    auth(jwt(now / 1000 + 60)),
  ])("refuses wrong modes, malformed JWTs and expired or nearly expired claims (#%#)", async (profile) => {
    const home = await temporaryHome();
    await saveAuth(home, profile);
    expect(await readCodexCloudAuthFingerprint(home, now)).toBeUndefined();
  });
});

describe("Codex exit summaries", () => {
  it.each([
    "codex --cloud resume thr-42",
    "codex resume --cloud thr-42",
    "codex resume thr-42",
    "To reconnect, run: codex --cloud resume thr-42",
    "To continue this session, run:\r\n  \x1b[36mcodex resume thr-42\x1b[39m",
    "To reconnect, run:\n  codex resume --cloud thr-42\nToken usage so far: total=2",
    "Session ID: thr-42",
    "Session ID: thr-42\nTo reconnect, run: codex --cloud resume thr-42",
    "Session ID: thr-42\n\nELO\n❯ ",
    "To reconnect, run:\n  codex --cloud resume thr-42\n\nELO\n❯ ",
  ])("reads %j", (summary) => {
    expect(codexCloudExitThreadId(summary + "\nuser@host % ")).toBe("thr-42");
  });

  it.each([
    "Session ID: thread-A",
    "Session ID: thread-A\n  \n",
    "codex resume thread-A",
    "To reconnect, run:\n  codex --cloud resume thread-A",
    "Session ID: thread-A\nTo reconnect, run: codex --cloud resume thread-A",
  ])("requires another nonempty row after the last exit hint in %j", (summary) => {
    expect(codexCloudExitThreadId(summary)).toBeUndefined();
    expect(codexCloudExitThreadId(summary + "\n$ ")).toBe("thread-A");
  });

  it.each([
    "",
    "codex resume --last",
    "codex resume --cloud",
    "codex resume abc;date",
    "codex resume abc && whoami",
    "codex resume " + "a".repeat(161),
    "codex --cloud resume bad/id",
    "codex --cloud resume ok --search",
    "› codex resume unrelated",
    "$ codex resume old",
    "• Try codex resume unrelated",
    "Session ID: --env",
    "codex resume one\ncodex resume two",
    "codex resume old\n" + "output\n".repeat(15),
  ])("rejects invalid, stale or ambiguous hints %j", (screen) => {
    expect(codexCloudExitThreadId(screen)).toBeUndefined();
  });

  it("ignores an unchanged hint but recognizes a second copy printed on exit", () => {
    const command = "codex --cloud resume thread-B";
    const before = command + "\n" + disconnected();
    expect(codexCloudExitThreadId(before + "\n$ ", before)).toBeUndefined();
    expect(codexCloudExitThreadId(before + "\n  \x1b[36m" + command + "\x1b[0m\n$ ", before)).toBe("thread-B");
    expect(codexCloudExitThreadId(before + "\nSession ID: remote-id\n$ ", before)).toBe("remote-id");
  });

  it("uses the retained transcript when the old command scrolls off and the composer is overwritten", () => {
    const command = "codex --cloud resume thread-B";
    const before = command + "\n" + disconnected();
    const retained = "• Last reply\n■ " + changed;
    expect(codexCloudExitThreadId(retained + "\n$ ", before)).toBeUndefined();
    expect(codexCloudExitThreadId(retained + "\n" + command + "\n$ ", before)).toBe("thread-B");
  });

  it("does not trim past a short inline banner and expose a pre-existing resume command", () => {
    const before = "• Last reply\n  run this command\ncodex resume thread-A\n■ " + ended + "\n› ";
    expect(codexCloudExitThreadId("• Last reply\ncodex resume thread-A\n$ ", before)).toBeUndefined();
  });

  it("ignores history revealed above the longest retained normal-screen match", () => {
    const normal = "$ \n$ codex --cloud\n";
    const restored = "$ \ncodex resume thread-A\n" + normal;
    expect(codexCloudExitThreadId(restored + "$ ", disconnected(), normal)).toBeUndefined();
    expect(codexCloudExitThreadId(restored + "Session ID: thread-B\n$ ", disconnected(), normal)).toBe("thread-B");
  });

  it.each(["codex resume old-thread", "Session ID: thread-B"])(
    "rejects a hint between equally strong shell prompt anchors (%s)",
    (hint) => {
      expect(codexCloudExitThreadId("$ \n" + hint + "\n$ ", disconnected(), "$ ")).toBeUndefined();
    },
  );

  it("accepts a fresh hint after a unique shell command anchor", () => {
    const command = "$ codex --cloud";
    expect(codexCloudExitThreadId(command + "\nSession ID: thread-B\n$ ", disconnected(), command)).toBe("thread-B");
  });

  it("accepts the same exit ID reported by every equally strong anchor", () => {
    const screen = "$ \ncodex resume thread-B\n$ \nSession ID: thread-B\nuser@host % ";
    expect(codexCloudExitThreadId(screen, disconnected(), "$ ")).toBe("thread-B");
  });

  it("requires a match at the start of at least one capture and tolerates only two overwritten normal rows", () => {
    const summary = "Session ID: thread-B\n$ ";
    expect(codexCloudExitThreadId("older\ncommon\n" + summary, disconnected(), "other\ncommon")).toBeUndefined();
    expect(codexCloudExitThreadId("common\n" + summary, disconnected(), "common\none\ntwo\nthree")).toBeUndefined();
    expect(codexCloudExitThreadId("common\n" + summary, disconnected(), "common\none\ntwo")).toBe("thread-B");
  });

  it("scans the full summary after a known empty screen even with a long shell prompt", () => {
    const summary = "To reconnect, run:\n  codex --cloud resume thread-B\n" + "shell output\n".repeat(15);
    expect(codexCloudExitThreadId(summary)).toBe("thread-B");
    expect(codexCloudExitThreadId(summary, disconnected(), "")).toBe("thread-B");
    expect(codexCloudExitThreadId(summary, disconnected())).toBeUndefined();
  });

  it.each(["Session ID: thread-B", "codex resume bad/id", "To reconnect, run:", "Session ID: thread-A\n-suffix"])(
    "rejects a recent ID when an earlier exit hint is conflicting or incomplete (%j)",
    (hint) => {
      const output = hint + "\n" + "shell output\n".repeat(15) + "Session ID: thread-A\n$ ";
      expect(codexCloudExitThreadId(output)).toBeUndefined();
    },
  );
});

const host: HostRecord = {
  id: "local",
  displayName: "Local",
  username: "me",
  address: "127.0.0.1",
  sshPort: 22,
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "",
  updatedAt: "",
};
const connection = { sessionId: "s1", hostId: host.id };

const terminalReplies = [
  "",
  "\x1b[I",
  "\x1b[O",
  "\x1b[12;34R",
  "\x1b[?12;34R",
  "\x1b[0n",
  "\x1b[?13n",
  "\x1b[?62;22c",
  "\x1b[>0;276;0c",
  "\x1b[=1;2c",
  "\x1b[?25;1$y",
  "\x1b[4;2$y",
  "\x1b[?3u",
  "\x1b[4;768;1024t",
  "\x1b[8;24;80t",
  "\x1b]11;rgb:0/0/0\x07",
  "\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
  "\x1bP>|XTerm(390)\x1b\\",
  "\x1b_Gi=1;OK\x1b\\",
  "\x1b^reply\x1b\\",
  "\x1bXreply\x1b\\",
  "\x1b[I\x1b[12;34R\x1b]11;rgb:0/0/0\x07\x1b[O",
];
const userInputPayloads = [
  "\x1b[<0;1;2M",
  "\x1b[<0;1;2m",
  "\x1b[M !!",
  "\x1b[12;34Rdraft",
  "\x1b]11;rgb:0/0/0\x07\r",
  "\x1b[0n\n",
  "\x1bP>|XTerm(390)\x1b\\\x03",
  "\x1b[<0;1;2Mtext",
  "\x1b[M !!text",
  "\x1b[Idraft\x1b[O",
  "\x1b]10;rgb:0/0/0",
  "\x1bP>|XTerm(390)",
  "\x1b[M!!",
  "\x1b[200~",
  "\x1b[A",
  "\x03",
];

async function setup({
  message = changed,
  executable,
  exitHintTimeoutMs = 0,
  tmux = false,
  ...timing
}: {
  message?: string;
  executable?: string;
  transitionTimeoutMs?: number;
  exitHintTimeoutMs?: number;
  shellPromptGraceMs?: number;
  shellPromptPollMs?: number;
  tmux?: boolean;
} = {}) {
  const codexHome = await temporaryHome();
  const token = jwt(Math.floor(Date.now() / 1000) + 3600);
  await saveAuth(codexHome, auth(token));
  const pane: PaneHookState = {
    paneId: "%1",
    currentCommand: "codex",
    sessionName: "session",
    currentPath: "/tmp",
    active: true,
    windowActive: true,
    windowIndex: 1,
    paneIndex: 1,
    seq: 0,
  };
  const state = {
    running: true,
    screen: disconnected(message),
    exitScreen: "To continue this session, run:\n  codex resume cloud-id\n$ ",
  };
  const capture = vi.fn(async () => (state.running ? state.screen : state.exitScreen));
  const captureNormalScreen = vi.fn(async (_signal?: AbortSignal): Promise<string | null | undefined> => "");
  const hasPendingInput = vi.fn(() => false);
  const foreground = vi.fn(async (): Promise<string | undefined> => (state.running ? "codex" : "/bin/zsh"));
  const panes = vi.fn(async () => [{ ...pane, currentCommand: state.running ? "codex" : "-bash" }]);
  const backend = {
    capture,
    panes,
    getForegroundCommand: foreground as typeof foreground | undefined,
    shellPromptReady: undefined as SessionBackend["shellPromptReady"],
  };
  const sendEof = vi.fn(async (_expectedCommand: string): Promise<TypeCommandResult> => {
    state.running = false;
    return "sent";
  });
  const sendCancel = vi.fn(async (_signal?: AbortSignal): Promise<"sent" | "copy_mode" | "replaced"> => "sent");
  const resume = vi.fn(
    async (
      _threadId: string,
      _signal: AbortSignal,
      _trackWrite?: TrackCloudWrite,
    ): Promise<CloudReconnectResult["launch"]> => {
      state.running = true;
      return "sent";
    },
  );
  const target = { host, backend, pane, sendCancel, executable };
  const resolve = vi.fn(async () => ({
    ...target,
    codexHome,
    resume,
    captureNormalScreen,
    hasPendingInput: tmux ? undefined : hasPendingInput,
    sendEof,
  }));
  const updateInputError = vi.fn();
  const auto = new CodexCloudAutoReconnect({ resolve, updateInputError }, { exitHintTimeoutMs, ...timing });
  auto.open("view", connection);
  onTestFinished(() => auto.dispose());
  const acceptShell = async (view = "view") => {
    const direct = vi.fn();
    updateInputError.mockClear();
    auto.writeDesktop(view, "\x03", direct, true);
    await vi.waitFor(() => expect(updateInputError).toHaveBeenCalledWith(view, undefined), { interval: 5 });
    expect(sendCancel).toHaveBeenCalledOnce();
    expect(direct).not.toHaveBeenCalled();
  };
  return {
    auto,
    target,
    acceptShell,
    resolve,
    pane,
    codexHome,
    token,
    state,
    backend,
    capture,
    captureNormalScreen,
    hasPendingInput,
    panes,
    foreground,
    sendEof,
    sendCancel,
    updateInputError,
    resume,
  };
}

async function blockedAtShell(tmux = false) {
  const context = await setup({ tmux });
  context.state.exitScreen = "$ ";
  await context.auto.focus("view");
  context.foreground.mockClear();
  return context;
}

function manualStartup(
  auto: CodexCloudAutoReconnect,
  target: Parameters<CodexCloudAutoReconnect["manualReconnectSent"]>[1],
) {
  const release = auto.claimManualReconnect("s1");
  if (!release) throw new Error("Manual reconnect unexpectedly busy");
  return auto.manualReconnectSent("s1", target).finally(release);
}

describe("focus-triggered Codex Cloud recovery", () => {
  it.each([
    "› unresolved draft\n■ " + changed + "\n›",
    "■ " + changed + "\n› \n─────",
    "■ " + changed + "\n──────────\n› \n─────",
    "■ " + changed + "\n  ─────\n› \n─────",
    "■ " + changed + "\n─────\n› \n  ─────",
    "■ " + changed + "\n──────────\n› \n─────\n──────────\n  ? for shortcuts",
    "──────────\n› \n■ " + changed + "\n──────────\n› \n──────────",
    "› my draft\n■ " + ended + "\n──────────\n›",
    "› my draft\n■ " + ended + "\n──────────\n›\n──────────",
    "› my draft\n  more text\n■ " + ended + "\n──────────\n›\n──────────",
    "› my draft\n■ " + ended + "\n──────────\n›\n? for shortcuts",
    "──────────\n› my draft\n■ " + ended + "\n──────────\n›\n──────────\n  ? for shortcuts",
    "› notes\n■ " + ended + "\n› ",
    "› notes\n  more\n■ " + ended + "\n› ",
    "──────────\n› notes\n■ " + ended + "\n› \n──────────\n  ? for shortcuts",
    "› notes\n• bullet\n■ " + ended + "\n› ",
    "\x1b[1m❯\x1b[0m notes\n" + "  more\n".repeat(26) + "■ " + changed + "\n› ",
    "> notes\n■ " + restore + "\n› ",
  ])("never sends EOF for a banner embedded in a multiline draft (%j)", async (screen) => {
    const { auto, state, sendEof, resume } = await setup();
    state.screen = screen;
    expect(inspectCodexCloudScreen(screen)).toBeUndefined();
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("checks foreground and input, sends one EOF and resumes the fresh exit ID after reaching a shell", async () => {
    const { auto, capture, pane, foreground, sendEof, resume } = await setup();
    foreground.mockResolvedValueOnce("/opt/bin/codex").mockResolvedValueOnce("codex").mockResolvedValueOnce(undefined);
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture).toHaveBeenCalledWith(host, pane.paneId, { escapes: true, lines: 40 });
    expect(foreground).toHaveBeenCalledTimes(5);
    expect(foreground).toHaveBeenCalledWith(pane.paneId, { fresh: true, host });
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("/opt/bin/codex");
    expect(sendEof.mock.invocationCallOrder[0]).toBeGreaterThan(capture.mock.invocationCallOrder[1]);
    expect(capture.mock.invocationCallOrder[2]).toBeGreaterThan(foreground.mock.invocationCallOrder[3]);
    expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
    expect(resume.mock.invocationCallOrder[0]).toBeGreaterThan(capture.mock.invocationCallOrder[2]);
    expect(foreground.mock.invocationCallOrder[4]).toBeGreaterThan(resume.mock.invocationCallOrder[0]);
  });

  it.each([
    ["$ ", undefined],
    ["Session ID: thread-B\n$ ", "thread-B"],
    ["codex resume thread-A\n$ ", "thread-A"],
  ] as const)("only considers rows appended to the saved normal screen on exit (%j)", async (output, expected) => {
    const { auto, state, captureNormalScreen, sendEof, resume } = await setup();
    const normal = "codex resume thread-A\n$ codex --cloud\n";
    captureNormalScreen.mockResolvedValue(normal);
    state.exitScreen = normal + output;
    await auto.focus("view");
    expect(captureNormalScreen).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(captureNormalScreen.mock.invocationCallOrder[0]).toBeLessThan(sendEof.mock.invocationCallOrder[0]);
    if (expected) {
      expect(resume).toHaveBeenCalledExactlyOnceWith(expected, expect.any(AbortSignal), expect.any(Function));
    } else {
      expect(resume).not.toHaveBeenCalled();
      expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
    }
  });

  it.each(["codex resume old-thread", "Session ID: thread-B"])(
    "stops polling and locks the shell when repeated prompts disagree about a fresh hint (%s)",
    async (hint) => {
      const { auto, state, capture, captureNormalScreen, sendEof, resume } = await setup({ exitHintTimeoutMs: 1_500 });
      captureNormalScreen.mockResolvedValue("$ ");
      state.exitScreen = "$ \n" + hint + "\n$ ";
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(capture).toHaveBeenCalledTimes(3);
      expect(resume).not.toHaveBeenCalled();
      expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
    },
  );

  it("keeps polling when all repeated prompts agree that no hint has appeared yet", async () => {
    const { auto, state, capture, captureNormalScreen, resume } = await setup({ exitHintTimeoutMs: 1_500 });
    captureNormalScreen.mockResolvedValue("$ ");
    const restored = "$ \nolder output\n$ ";
    const frames = [restored, restored + "\nSession ID: thread-B\nuser@host % "];
    capture.mockImplementation(async () => (state.running ? state.screen : (frames.shift() ?? "")));
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(4);
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
  });

  it.each([
    ["tmux", "unavailable", changed],
    ["tmux", "rejected", ended],
    ["daemon", "unavailable", ended],
    ["daemon", "rejected", changed],
  ] as const)(
    "skips %s EOF and preserves the retry budget when normal-screen capture is %s",
    async (transport, mode, message) => {
      const tmux = transport === "tmux";
      const { auto, state, captureNormalScreen, sendEof, resume } = await setup({ tmux, message });
      if (mode === "unavailable") captureNormalScreen.mockResolvedValueOnce(null);
      else captureNormalScreen.mockRejectedValueOnce(new Error("snapshot unavailable"));
      await auto.focus("view");
      expect(captureNormalScreen).toHaveBeenCalledOnce();
      expect(sendEof).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(state.running).toBe(true);
      const typed = vi.fn();
      auto.writeDesktop("view", "draft", typed, true);
      auto.writeForSession("s1", "phone", typed);
      expect(typed).toHaveBeenCalledTimes(2);

      const normal = "$ codex --cloud\n";
      captureNormalScreen.mockResolvedValue(normal);
      state.exitScreen = normal + state.exitScreen;
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
    },
  );

  it.each([
    ["tmux", changed],
    ["daemon", ended],
  ] as const)("skips a banner-only inline %s screen without spending the retry budget", async (transport, message) => {
    const tmux = transport === "tmux";
    const { auto, state, captureNormalScreen, sendEof, resume } = await setup({ tmux, message });
    state.screen = disconnected(message).replace("• Last reply\n\n", "");
    captureNormalScreen.mockResolvedValueOnce(undefined);
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(state.running).toBe(true);
    const typed = vi.fn();
    auto.writeDesktop("view", "draft", typed, true);
    auto.writeForSession("s1", "phone", typed);
    expect(typed).toHaveBeenCalledTimes(2);

    // The same banner over a known empty normal buffer needs no transcript anchor.
    captureNormalScreen.mockResolvedValue("");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
  });

  it.each(["absent", "lost"])("refuses unanchored exit history when the normal screen is %s", async (mode) => {
    const { auto, state, captureNormalScreen, sendEof, resume } = await setup();
    captureNormalScreen.mockResolvedValue(mode === "lost" ? "unrelated baseline\n" : undefined);
    state.exitScreen = "codex resume thread-A\n$ codex --cloud\n$ ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it("resumes inline Codex from a hint following retained transcript rows", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    captureNormalScreen.mockResolvedValue(undefined);
    state.screen = "codex resume thread-A\n" + disconnected();
    state.exitScreen = "• Last reply\n■ " + changed + "\nSession ID: thread-B\n$ ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
  });

  it("anchors above a wrapped inline banner and a tall composer erased on exit", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    captureNormalScreen.mockResolvedValue(undefined);
    const prefix = "• Last reply\n  run this command\ncodex resume thread-A\n";
    const ui = [
      "■ Your cloud sign-in changed or expired.",
      "  Sign in again to access this conversation.",
      "──────────",
      placeholder,
      "──────────",
      "  ? for shortcuts",
      "  gpt-6.3-astra high · 100% left · ~/repo",
    ].join("\n");
    state.screen = prefix + ui;
    // A match that stops inside the transcript cannot establish that the old command is fresh.
    expect(codexCloudExitThreadId("• Last reply\ncodex resume thread-A\n$ ", state.screen)).toBeUndefined();
    state.exitScreen = prefix + "Session ID: thread-B\n$ ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
  });

  it("waits for a delayed exit hint against the same saved screen while the shell remains in front", async () => {
    const { auto, state, capture, captureNormalScreen, foreground, sendEof, resume } = await setup({
      exitHintTimeoutMs: 1_500,
    });
    const normal = "codex resume earlier\n$ codex --cloud\n";
    captureNormalScreen.mockResolvedValue(normal);
    const frames = [state.screen, normal + "$ ", normal + "Session ID: cloud-id\n$ "];
    capture.mockImplementation(async () => (state.running ? state.screen : (frames.shift() ?? "")));
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(captureNormalScreen).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledTimes(5);
    expect(foreground).toHaveBeenCalledTimes(5);
    expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
    const typed = vi.fn();
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("waits for the shell prompt after a complete exit hint followed by shutdown output", async () => {
    const { auto, backend, pane, state, capture, resume } = await setup({ shellPromptPollMs: 1 });
    state.exitScreen = "Session ID: cloud-id\nClosing the connection...";
    const probe = vi.fn<NonNullable<SessionBackend["shellPromptReady"]>>()
      .mockResolvedValueOnce("waiting")
      .mockResolvedValueOnce("waiting")
      .mockResolvedValue("ready");
    backend.shellPromptReady = probe;
    await auto.focus("view");
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledWith(host, pane.paneId);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(probe.mock.invocationCallOrder[0]).toBeGreaterThan(capture.mock.invocationCallOrder[2]);
    expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
    expect(resume.mock.invocationCallOrder[0]).toBeGreaterThan(probe.mock.invocationCallOrder[2]);
  });

  it.each(["foreground change", "auth change", "probe failure"])(
    "keeps input locked on %s while waiting for the shell prompt",
    async (failure) => {
      const { auto, backend, codexHome, foreground, resume } = await setup({ shellPromptPollMs: 1 });
      const probe = vi.fn<NonNullable<SessionBackend["shellPromptReady"]>>()
        .mockImplementationOnce(async () => {
          if (failure === "probe failure") throw new Error("daemon unavailable");
          if (failure === "foreground change") foreground.mockResolvedValue("vim");
          if (failure === "auth change") await saveAuth(codexHome, auth(jwt(Math.floor(Date.now() / 1000) + 3600, "rotated")));
          return "waiting";
        })
        .mockResolvedValue("ready");
      backend.shellPromptReady = probe;
      await auto.focus("view");
      expect(probe).toHaveBeenCalledTimes(failure === "auth change" ? 2 : 1);
      expect(resume).not.toHaveBeenCalled();
      expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
    },
  );

  it.each(["waiting", "unsupported"] as const)(
    "requires two stable nonempty captures when the shell prompt probe reports %s",
    async (readiness) => {
      const { auto, backend, pane, state, capture, foreground, resume } = await setup({
        shellPromptGraceMs: 80, shellPromptPollMs: 1,
      });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const probe = vi.fn(async () => readiness);
      backend.shellPromptReady = probe;
      // Reach the grace deadline on the first foreground recheck after the exit hint.
      foreground.mockResolvedValueOnce("codex").mockResolvedValueOnce("zsh").mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 80);
        return "zsh";
      });
      const screens = [state.exitScreen, "", "", "Loading prompt...", "work $ ", "work $ "];
      capture.mockImplementation(async () => state.running ? state.screen : (screens.shift() ?? "work $ "));
      await auto.focus("view");
      expect(capture).toHaveBeenCalledTimes(8);
      expect(capture).toHaveBeenNthCalledWith(4, host, pane.paneId, { lines: 20 });
      const firstScreen = capture.mock.invocationCallOrder[3];
      const firstRecheck = foreground.mock.invocationCallOrder[2];
      if (readiness === "unsupported") {
        expect(probe).toHaveBeenCalledOnce();
        expect(firstScreen).toBeLessThan(firstRecheck);
      } else {
        expect(firstScreen).toBeGreaterThan(firstRecheck);
      }
      expect(resume).toHaveBeenCalledOnce();
      expect(resume.mock.invocationCallOrder[0]).toBeGreaterThan(capture.mock.invocationCallOrder[7]);
    },
  );

  it.each([
    ["Session ID: thread-A", "-longer", "thread-A-longer"],
    ["Session ID:", " thread-B", "thread-B"],
    ["To reconnect, run:", "\n  codex --cloud resume thread-42", "thread-42"],
    ["To reconnect, run: codex --cloud", " resume thread-42", "thread-42"],
    ["To reconnect, run:\n  codex --cloud resume thread-4", "2", "thread-42"],
    ["codex", " resume thread-B", "thread-B"],
    ["Session ID: thread-A\ncodex --cl", "oud resume thread-A", "thread-A"],
  ])("waits for the PTY to finish the last exit row %j before resuming", async (partial, rest, expected) => {
    const { auto, state, capture, resume } = await setup({ exitHintTimeoutMs: 1_500 });
    const frames = [partial, partial + rest + "\n$ "];
    capture.mockImplementation(async () => (state.running ? state.screen : (frames.shift() ?? "")));
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(4);
    expect(resume).toHaveBeenCalledExactlyOnceWith(expected, expect.any(AbortSignal), expect.any(Function));
  });

  it("keeps polling when repeated anchors show either no hint or an unfinished final row", async () => {
    const { auto, state, capture, captureNormalScreen, resume } = await setup({ exitHintTimeoutMs: 1_500 });
    captureNormalScreen.mockResolvedValue("Session ID: thread-A");
    const partial = "Session ID: thread-A\nSession ID: thread-A";
    const frames = [partial, partial + "-longer\n$ "];
    capture.mockImplementation(async () => (state.running ? state.screen : (frames.shift() ?? "")));
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(4);
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-A-longer", expect.any(AbortSignal), expect.any(Function));
  });

  it("keeps the shell locked when the last exit row stays unterminated until timeout", async () => {
    const { auto, state, capture, resume } = await setup({ exitHintTimeoutMs: 250 });
    state.exitScreen = "Session ID: thread-A";
    await auto.focus("view");
    expect(capture.mock.calls.length).toBeGreaterThan(3);
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it.each(["capture", "foreground"] as const)("bounds a stalled exit-hint %s by the hint deadline", async (stage) => {
    const exitHintTimeoutMs = 1_500;
    const { auto, state, capture, foreground, resume } = await setup({
      exitHintTimeoutMs,
      transitionTimeoutMs: 15_000,
    });
    vi.useFakeTimers();
    let finish!: (value: string) => void;
    const stall = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    let deadline!: number;
    capture.mockImplementation(async () => {
      if (state.running) return state.screen;
      deadline = Date.now() + exitHintTimeoutMs;
      return stage === "capture" ? stall() : "$ ";
    });
    if (stage === "foreground") {
      foreground.mockResolvedValueOnce("codex").mockResolvedValueOnce("zsh").mockImplementationOnce(stall);
    }

    const pending = auto.focus("view");
    await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce(), { interval: 5 });
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(auto.isRunning("s1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(auto.isRunning("s1")).toBe(false);
    await pending;
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");

    finish(stage === "capture" ? "Session ID: late\n$ " : "zsh");
    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(resume).not.toHaveBeenCalled();
  });

  it("stops before another foreground lookup when the hint deadline expires during the poll delay", async () => {
    const { auto, state, capture, foreground, resume } = await setup({ exitHintTimeoutMs: 40 });
    state.exitScreen = "$ ";
    await auto.focus("view");
    expect(foreground).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(resume).not.toHaveBeenCalled();
  });

  it.each([
    "To reconnect, run:\n$ ",
    "To reconnect, run:\ncodex --cloud resume\n$ ",
    "Session ID: thread-A\nSession ID: thread-B\n$ ",
    "Session ID: thread-A\nSession ID: thread-B\nTo reconnect, run:",
  ])("stops polling when completed rows contain malformed or conflicting exit hints (%j)", async (hint) => {
    const { auto, state, capture, resume } = await setup({ exitHintTimeoutMs: 1_500 });
    const frames = ["$ ", hint, "Session ID: saved\n$ "];
    capture.mockImplementation(async () => (state.running ? state.screen : (frames.shift() ?? "")));
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(4);
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it.each(["vim", undefined])("stops polling before another capture if the foreground becomes %s", async (command) => {
    const { auto, state, capture, foreground, resume } = await setup({ exitHintTimeoutMs: 1_500 });
    foreground.mockResolvedValueOnce("codex").mockResolvedValueOnce("/bin/zsh").mockResolvedValueOnce(command);
    state.exitScreen = "$ ";
    await auto.focus("view");
    expect(foreground).toHaveBeenCalledTimes(3);
    expect(capture).toHaveBeenCalledTimes(3);
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it("targets tmux EOF with the fresh command and keeps the shell locked if there is no exit hint", async () => {
    const { auto, backend, pane, panes, state, sendEof, resume } = await setup({ tmux: true });
    backend.getForegroundCommand = undefined;
    panes.mockResolvedValueOnce([{ ...pane, currentCommand: "/opt/bin/codex" }]);
    state.exitScreen = "$ ";
    await auto.focus("view");
    expect(panes).toHaveBeenCalledTimes(2);
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("/opt/bin/codex");
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it("resumes the active ID from a fresh two-line command after an in-pane switch", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    const normal = "Session ID: thread-A\n$ codex --cloud\n";
    captureNormalScreen.mockResolvedValue(normal);
    state.exitScreen = normal + "To reconnect, run:\n  codex --cloud resume thread-B\n$ ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
  });

  async function afterManualReconnect(startup: "unlocked" | "slow" | "timeout" | "Ctrl+C") {
    const context = await setup({ message: ended });
    const { auto, target, pane, state, foreground, sendEof, acceptShell } = context;
    if (startup !== "unlocked") {
      state.exitScreen = "Session ID: conflicting\nSession ID: ambiguous\n$ ";
      await auto.focus("view");
      expect(() => auto.writeDesktop("view", "input", vi.fn(), true)).toThrow("Ctrl+C");
      sendEof.mockClear();
      foreground.mockClear();
    }

    state.running = startup === "unlocked";
    state.exitScreen = "$ ";
    if (startup === "unlocked") {
      await manualStartup(auto, target);
      expect(foreground).toHaveBeenCalledExactlyOnceWith(pane.paneId, { fresh: true, host });
    } else {
      vi.useFakeTimers();
      const pending = manualStartup(auto, target);
      await vi.waitFor(() => expect(foreground).toHaveBeenCalledWith(pane.paneId, { fresh: true, host }));
      expect(() => auto.writeDesktop("view", "early", vi.fn(), true)).toThrow("reconnecting");
      if (startup === "slow") state.running = true;
      else await vi.advanceTimersByTimeAsync(4_500);
      await pending;
      vi.useRealTimers();
      if (startup === "Ctrl+C") await acceptShell();
      const typed = vi.fn();
      if (startup === "timeout") {
        expect(() => auto.writeDesktop("view", "late", typed, true)).toThrow("Ctrl+C");
      } else {
        auto.writeDesktop("view", "ready", typed, true);
        expect(typed).toHaveBeenCalledOnce();
      }
    }
    state.running = true;
    return context;
  }

  it.each([
    ["Session ID: thread-B", "thread-B"],
    ["To reconnect, run: codex --cloud resume thread-C", "thread-C"],
    ["Session ID: thread-A\nTo reconnect, run: codex --cloud resume thread-B", undefined],
    ["Session ID: thread-A\n-suffix", undefined],
    ["To reconnect, run:", undefined],
    ["", undefined],
  ] as const)(
    "requires a single fresh conversation ID from a surviving pane after a desktop restart (%j)",
    async (summary, expected) => {
      const { auto, resolve, sendEof, state, captureNormalScreen, resume } = await afterManualReconnect("unlocked");
      auto.dispose();
      // The terminal survives, but the new desktop has no record of the manual switch to thread-B.
      const restarted = new CodexCloudAutoReconnect({ resolve }, { exitHintTimeoutMs: 0 });
      onTestFinished(() => restarted.dispose());
      restarted.open("reattached", connection);
      const normal = "codex resume thread-A\n$ codex --cloud resume thread-B\n";
      captureNormalScreen.mockResolvedValue(normal);
      state.exitScreen = normal + summary + "\n$ ";
      await restarted.focus("reattached");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      const typed = vi.fn();
      if (expected) {
        expect(resume).toHaveBeenCalledExactlyOnceWith(expected, expect.any(AbortSignal), expect.any(Function));
        restarted.writeDesktop("reattached", "fresh", typed, true);
        expect(typed).toHaveBeenCalledOnce();
      } else {
        expect(resume).not.toHaveBeenCalled();
        expect(() => restarted.writeDesktop("reattached", "late\r", typed, true)).toThrow("Ctrl+C");
        expect(typed).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["unlocked", "slow", "timeout", "Ctrl+C"] as const)(
    "refuses a hintless exit after a manual reconnect (%s)",
    async (startup) => {
      const { auto, state, sendEof, resume } = await afterManualReconnect(startup);
      state.exitScreen = "$ ";
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).not.toHaveBeenCalled();
      expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
    },
  );

  it("ignores a manual command that was already in scrollback before the disconnect", async () => {
    const { auto, state, captureNormalScreen, sendEof, resume } = await afterManualReconnect("unlocked");
    captureNormalScreen.mockResolvedValue(undefined);
    state.screen = "codex --cloud resume thread-B\n" + state.screen;
    state.exitScreen = state.screen + "$ ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it.each([
    ["unlocked", "sent"],
    ["slow", "sent"],
    ["timeout", "sent"],
    ["Ctrl+C", "busy"],
  ] as const)(
    "requires a new exit hint for every recovery after a manual reconnect (%s, launch %s)",
    async (startup, launch) => {
      const { auto, state, resume, sendEof } = await afterManualReconnect(startup);
      state.exitScreen = "Session ID: thread-B\n$ ";
      if (launch === "busy") resume.mockResolvedValueOnce("busy");
      await auto.focus("view");
      expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));

      // The same pane can now host a different Codex process.
      state.running = true;
      state.screen = "codex --cloud resume thread-C\n" + disconnected(changed);
      state.exitScreen = "$ ";
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledOnce();
      expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
    },
  );

  it("resumes the newly identified thread after accepting the shell with Ctrl+C", async () => {
    const { auto, state, resume } = await afterManualReconnect("Ctrl+C");
    state.exitScreen = "Session ID: thread-C\n$ ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-C", expect.any(AbortSignal), expect.any(Function));
  });

  it.each(["%1", "%2"])("uses each process's own exit ID across thread switches in pane %s", async (firstPane) => {
    const { auto, pane, state, resume } = await afterManualReconnect("unlocked");
    pane.paneId = firstPane;
    state.exitScreen = "Session ID: thread-A\n$ ";
    await auto.focus("view");
    pane.paneId = "%1";
    state.screen = disconnected(changed);
    state.exitScreen = "Session ID: thread-B\n$ ";
    await auto.focus("view");
    expect(resume.mock.calls.map(([id]) => id)).toEqual(["thread-A", "thread-B"]);
  });

  it.each(["retained transcript", "alternate screen"])(
    "resumes the anchored ID even when shell output pushes it above the last 12 rows (%s)",
    async (screen) => {
      const { auto, state, captureNormalScreen, sendEof, resume } = await setup();
      const retained = screen === "retained transcript";
      const prefix = retained ? state.screen : "shell history";
      const normal = retained ? undefined : prefix;
      captureNormalScreen.mockResolvedValue(normal);
      state.exitScreen = prefix + "\nSession ID: thread-B\n" + "shell hook output\n".repeat(15) + "$ ";
      expect(codexCloudExitThreadId(state.exitScreen, state.screen, normal)).toBe("thread-B");
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
      const typed = vi.fn();
      auto.writeDesktop("view", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "To reconnect, run: codex --cloud resume\n  thread-B",
    "To reconnect, run: codex --cloud\n  resume thread-B",
    "To reconnect,\nrun: codex --cloud resume thread-B",
    "To continue this session,\nrun: codex resume thread-B",
    "Session ID:\n  thread-B",
    "To reconnect, run: codex --cloud resume thread-A\n-suffix",
    "Session ID: thread-A\n1234",
    "To continue this session, run:\n  codex resume thread-A\n  --search more",
    "To reconnect, run:",
    "To reconnect, run:\nSession ID: thread-A",
    "To continue this session, run:\n  codex resume --cloud",
    "run: codex resume thread-B",
    "session, run: codex resume thread-B",
    "codex --cloud\n  resume thread-B",
    "codex resume\n  thread-B",
    "codex\n  --cloud resume thread-B",
    "codex\n  resume thread-B",
    "codex resume bad/id",
    "Session ID: thread-A\ncodex --cloud resume bad/id",
    "codex --cloud resume thread-A --search",
  ])("keeps input blocked for incomplete exit hint %j", async (hint) => {
    const { auto, state, sendEof, resume } = await setup();
    state.exitScreen = hint + "\n$ ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).not.toHaveBeenCalled();
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "draft\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
  });

  it("ignores a two-line reconnect summary restored from the saved normal screen", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    const normal = "shell history\nTo reconnect, run:\ncodex resume thread-A\n";
    captureNormalScreen.mockResolvedValue(normal);
    state.exitScreen = normal + "$ ";
    await auto.focus("view");
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it("ignores an unchanged incomplete hint when the alternate screen closes", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    const normal = "shell history\ncodex --cloud\n";
    captureNormalScreen.mockResolvedValue(normal);
    state.exitScreen = normal + "Session ID: thread-A\n$ ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledExactlyOnceWith("thread-A", expect.any(AbortSignal), expect.any(Function));
  });

  it.each(["", "\nSession ID: thread-A"])(
    "accepts a newly repeated resume command only without a conflicting hint (%j)",
    async (suffix) => {
      const { auto, state, captureNormalScreen, sendEof, resume } = await setup();
      captureNormalScreen.mockResolvedValue(undefined);
      const command = "codex --cloud resume thread-B";
      state.screen = command + "\n" + disconnected();
      state.exitScreen = state.screen + "\n" + command + suffix + "\n$ ";
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      if (suffix) {
        expect(resume).not.toHaveBeenCalled();
        expect(() => auto.writeDesktop("view", "\r", vi.fn(), true)).toThrow("Ctrl+C");
      } else {
        expect(resume).toHaveBeenCalledExactlyOnceWith("thread-B", expect.any(AbortSignal), expect.any(Function));
      }
    },
  );

  it("keeps input locked if only a shell prompt follows the old hint", async () => {
    const { auto, state, captureNormalScreen, resume } = await setup();
    captureNormalScreen.mockResolvedValue(undefined);
    state.screen = "codex --cloud resume thread-B\n" + disconnected();
    state.exitScreen = state.screen + "\n$ ";
    await auto.focus("view");
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", vi.fn(), true)).toThrow("Ctrl+C");
  });

  it.each(["thread-A", "thread-B"])("rejects input when fresh exit hints conflict starting with %s", async (first) => {
    const { auto, state, sendEof, resume } = await setup();
    state.exitScreen = "Session ID: " + first + "\nTo reconnect, run: codex --cloud resume thread-C\n$ ";
    const typed = vi.fn();
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(() => auto.writeDesktop("view", "\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("never starts an empty session or guesses an unrelated history entry", async () => {
    const { auto, state, captureNormalScreen, codexHome, resume, sendEof } = await setup();
    await writeFile(join(codexHome, "history.jsonl"), JSON.stringify({ session_id: "local" }) + "\n");
    captureNormalScreen.mockResolvedValue("codex resume old-thread\n");
    state.exitScreen = "codex resume old-thread\n$ ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
  });

  it("leaves an expired sign-in visible", async () => {
    const { auto, codexHome, sendEof, resume } = await setup();
    await saveAuth(codexHome, auth(jwt(1)));
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("refuses a different foreground process, including one changed since the pane listing", async () => {
    const { auto, pane, foreground, capture, sendEof } = await setup();
    pane.currentCommand = "codex-helper";
    await auto.focus("view");
    expect(capture).not.toHaveBeenCalled();
    pane.currentCommand = "codex";
    foreground.mockResolvedValueOnce("zsh");
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
  });

  it("requires the configured executable at EOF and recognizes it again after automatic resume", async () => {
    const { auto, pane, foreground, sendEof, resume, state } = await setup({ executable: "/opt/bin/codex-custom" });
    pane.currentCommand = "codex-custom";
    foreground.mockResolvedValueOnce("claude")
      .mockImplementation(async () => (state.running ? "/opt/bin/codex-custom" : "zsh"));
    await auto.focus("view");
    expect(foreground).toHaveBeenCalledOnce();
    expect(sendEof).not.toHaveBeenCalled();

    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("/opt/bin/codex-custom");
    expect(resume).toHaveBeenCalledOnce();
    const write = vi.fn();
    auto.writeDesktop("view", "ready", write, true);
    expect(write).toHaveBeenCalledOnce();
  });

  it("unlocks a manual launch when the configured executable basename takes the foreground", async () => {
    const { auto, target, foreground } = await setup({ executable: "/opt/bin/codex-custom" });
    foreground.mockResolvedValue("codex-custom");
    await manualStartup(auto, target);
    const write = vi.fn();
    auto.writeForSession("s1", "ready", write);
    expect(write).toHaveBeenCalledOnce();
  });

  it.each(["refocus", "blocked input"])("recognizes a late custom executable on %s after automatic recovery", async (via) => {
    const { auto, pane, foreground, resume, state, updateInputError } = await setup({ executable: "/opt/bin/codex-custom" });
    pane.currentCommand = "codex-custom";
    foreground.mockImplementation(async () => (state.running ? "codex-custom" : "zsh"));
    resume.mockResolvedValueOnce("sent");
    vi.useFakeTimers();
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce(), { interval: 5 });
    await vi.advanceTimersByTimeAsync(4_500);
    await pending;
    expect(updateInputError).toHaveBeenLastCalledWith("view", expect.objectContaining({ message: expect.stringContaining("Ctrl+C") }));

    state.running = true;
    state.screen = "• Ready\n› ";
    const write = vi.fn();
    if (via === "refocus") await auto.focus("view");
    else {
      expect(() => auto.writeDesktop("view", "rejected", write, true)).toThrow("Ctrl+C");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
    auto.writeDesktop("view", "fresh", write, true);
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([
    ["/opt/bin/codex-custom", "vim"],
    ["/opt/bin/codex-custom", "claude"],
    ["/opt/bin/codex-custom", "codex-helper"],
    ["/bin/zsh", "zsh"],
  ])("never treats %s as approval to exit or unlock %s", async (executable, command) => {
    const { auto, target, pane, foreground, capture, sendEof } = await setup({ executable });
    pane.currentCommand = command;
    foreground.mockResolvedValue(command);
    await auto.focus("view");
    expect(capture).not.toHaveBeenCalled();
    expect(sendEof).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const launch = manualStartup(auto, target);
    await vi.advanceTimersByTimeAsync(4_500);
    await launch;
    await auto.focus("view");
    const write = vi.fn();
    expect(() => auto.writeForSession("s1", "blocked", write)).toThrow("Ctrl+C");
    await vi.advanceTimersByTimeAsync(0);
    expect(() => auto.writeForSession("s1", "still blocked", write)).toThrow("Ctrl+C");
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["probe start", "final foreground check"])(
    "skips queued daemon input at %s and checks the composer again after it drains",
    async (stage) => {
      const { auto, capture, foreground, hasPendingInput, state, sendEof, resume } = await setup();
      if (stage === "probe start") hasPendingInput.mockReturnValue(true);
      else {
        foreground.mockImplementationOnce(async () => {
          hasPendingInput.mockReturnValue(true);
          return "codex";
        });
      }
      await auto.focus("view");
      expect(capture).toHaveBeenCalledTimes(stage === "probe start" ? 0 : 2);
      expect(sendEof).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();

      hasPendingInput.mockReturnValue(false);
      state.screen = disconnected(changed, "› pasted draft");
      await auto.focus("view");
      expect(sendEof).not.toHaveBeenCalled();
      state.screen = disconnected();
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it.each(["active", "windowActive"] as const)("does not send EOF when tmux reports %s=false", async (flag) => {
    const { auto, pane, backend, sendEof } = await setup({ tmux: true });
    backend.getForegroundCommand = undefined;
    pane[flag] = false;
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
  });

  it.each(["active", "windowActive"] as const)(
    "tracks the original tmux pane when %s becomes false after EOF",
    async (flag) => {
      const { auto, backend, pane, panes, state, sendEof, capture, resume } = await setup({ tmux: true });
      backend.getForegroundCommand = undefined;
      const other = { ...pane, paneId: "%2", currentCommand: "vim" };
      sendEof.mockImplementationOnce(async () => {
        state.running = false;
        panes.mockImplementation(async () => [
          other,
          { ...pane, [flag]: false, currentCommand: state.running ? "codex" : "zsh" },
        ]);
        return "sent";
      });

      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(capture).toHaveBeenCalledTimes(3);
      expect(capture).toHaveBeenLastCalledWith(host, pane.paneId, { escapes: true, lines: 40 });
      expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
      const typed = vi.fn();
      auto.writeDesktop("view", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["initial", changed],
    ["fresh", changed],
    ["initial", ended],
    ["fresh", ended],
  ])("skips tmux copy mode at the %s check without spending an attempt for %s", async (check, message) => {
    const { auto, pane, panes, backend, capture, sendEof, resume } = await setup({ message, tmux: true });
    // Even if a command-only lookup is available, the mode must be read again.
    if (check === "initial") backend.getForegroundCommand = undefined;
    pane.inCopyMode = check === "initial";
    if (check === "fresh") panes.mockResolvedValueOnce([{ ...pane, inCopyMode: true }]);
    await auto.focus("view");
    expect(capture).toHaveBeenCalledTimes(check === "initial" ? 0 : 2);
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();

    pane.inCopyMode = false;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("observes the shell in tmux copy mode even when the resume write is refused", async () => {
    const { auto, backend, pane, panes, state, sendEof, resume } = await setup({ tmux: true });
    backend.getForegroundCommand = undefined;
    panes.mockResolvedValueOnce([pane]).mockResolvedValue([{ ...pane, inCopyMode: true, currentCommand: "zsh" }]);
    resume.mockResolvedValueOnce("copy_mode");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("Ctrl+C");

    // A later focus can confirm Codex even if the user switches panes during the fresh lookup.
    state.running = true;
    state.screen = "• Ready\n› ";
    panes.mockResolvedValue([{ ...pane, active: false }]);
    await auto.focus("view");
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(sendEof).toHaveBeenCalledOnce();
  });

  it.each([
    ["busy", changed],
    ["copy_mode", changed],
    ["busy", ended],
    ["copy_mode", ended],
  ] as const)("unlocks and retries immediately when tmux refuses EOF with %s for %s", async (result, message) => {
    const { auto, sendEof, resume } = await setup({ message, tmux: true });
    sendEof.mockResolvedValueOnce(result);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).not.toHaveBeenCalled();
    const typed = vi.fn();
    auto.writeDesktop("view", "input", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(["daemon", "tmux"])("keeps an uncertain %s EOF locked until the pane is replaced", async (transport) => {
    const tmux = transport === "tmux";
    const { auto, pane, panes, foreground, sendEof, sendCancel, resume, updateInputError } = await setup({ tmux });
    if (tmux) pane.inCopyMode = false;
    const lookup = tmux ? panes : foreground;
    sendEof.mockRejectedValueOnce(new Error("connection lost"));
    await auto.focus("view");
    expect(lookup).toHaveBeenCalledOnce();
    lookup.mockClear();
    const typed = vi.fn();
    await auto.focus("view");
    expect(() => auto.writeDesktop("view", "late\r", typed, true)).toThrow("Ctrl+C");
    expect(() => auto.writeForSession("s1", "phone", typed)).toThrow("Ctrl+C");
    await expect(auto.guardAction("s1", typed)).rejects.toThrow("Ctrl+C");
    expect(lookup).not.toHaveBeenCalled();
    expect(typed).not.toHaveBeenCalled();

    pane.paneId = "%2";
    pane.currentCommand = "vim";
    await auto.focus("view");
    expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(foreground).not.toHaveBeenCalled();
    expect(sendEof).toHaveBeenCalledOnce();
    expect(sendCancel).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(["shell", "eof"])(
    "keeps a %s lock on the original tmux pane when focus moves within the session",
    async (kind) => {
      const { auto, backend, pane, panes, state, capture, sendEof, sendCancel, updateInputError } = await setup({
        tmux: true,
      });
      backend.getForegroundCommand = undefined;
      state.exitScreen = "$ ";
      if (kind === "eof") sendEof.mockRejectedValueOnce(new Error("lost EOF acknowledgement"));
      await auto.focus("view");

      const original = { ...pane, active: false, currentCommand: kind === "shell" ? "zsh" : "codex" };
      pane.paneId = "%2";
      pane.paneIndex = 2;
      state.running = true;
      state.screen = "• Ready\n› ";
      panes.mockResolvedValue([pane, original]);
      capture.mockClear();
      const typed = vi.fn();
      await auto.focus("view");
      expect(() => auto.writeDesktop("view", "late\r", typed, true)).toThrow("Ctrl+C");
      expect(capture).not.toHaveBeenCalled();
      expect(sendEof).toHaveBeenCalledOnce();

      if (kind === "shell") original.currentCommand = "codex";
      else panes.mockResolvedValue([pane]);
      await auto.focus("view");
      expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
      auto.writeDesktop("view", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
      expect(sendCancel).not.toHaveBeenCalled();
    },
  );

  it("keeps the lock when a replacement pane lookup fails or loses focus", async () => {
    const { auto, pane, panes, capture } = await blockedAtShell(true);
    pane.paneId = "%2";
    capture.mockClear();
    panes.mockRejectedValueOnce(new Error("tmux unavailable")).mockReturnValueOnce(new Promise(() => {}));
    await auto.focus("view");
    expect(() => auto.writeForSession("s1", "late", vi.fn())).toThrow("Ctrl+C");
    const probe = auto.focus("view");
    await vi.waitFor(() => expect(panes).toHaveBeenCalledTimes(2), { interval: 5 });
    auto.blur("view");
    await probe;
    expect(() => auto.writeForSession("s1", "late", vi.fn())).toThrow("Ctrl+C");
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([
    ["tmux", "close", "sent"],
    ["tmux", "close", "busy"],
    ["tmux", "close", "copy_mode"],
    ["tmux", "close", "error"],
    ["tmux", "deadline", "sent"],
    ["tmux", "deadline", "busy"],
    ["daemon", "close", "sent"],
    ["daemon", "deadline", "sent"],
    ["daemon", "deadline", "busy"],
    ["daemon", "deadline", "error"],
  ] as const)("waits for %s EOF after %s and guards input according to %s", async (transport, event, result) => {
    const transitionTimeoutMs = 2_000;
    const { auto, state, foreground, sendEof, sendCancel, resume } = await setup({
      tmux: transport === "tmux",
      transitionTimeoutMs,
    });
    auto.open("mirror", connection);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    sendEof.mockImplementationOnce(async () => {
      await gate;
      if (result === "error") throw new Error("lost acknowledgement");
      if (result === "sent") state.running = false;
      return result;
    });
    if (event === "deadline") vi.useFakeTimers();
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(sendEof).toHaveBeenCalledOnce(), { interval: 5 });
    if (event === "close") auto.close("view");
    else await vi.advanceTimersByTimeAsync(transitionTimeoutMs);
    const typed = vi.fn();
    expect(auto.isRunning("s1")).toBe(true);
    expect(auto.preemptProbe("s1")).toBe(false);
    expect(foreground).toHaveBeenCalledOnce();
    expect(() => auto.writeForSession("s1", "phone", typed)).toThrow("reconnecting");
    expect(() => auto.writeDesktop("mirror", "\x03", typed, true)).toThrow("reconnecting");
    expect(sendCancel).not.toHaveBeenCalled();
    expect(typed).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(auto.isRunning("s1")).toBe(false);
    if (event === "close" && result === "sent") {
      expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
      await auto.focus("mirror");
      expect(sendEof).toHaveBeenCalledOnce();
    } else {
      expect(resume).not.toHaveBeenCalled();
    }
    if (result === "error" || (event === "deadline" && result === "sent")) {
      await auto.focus("mirror");
      expect(() => auto.writeDesktop("mirror", "late\r", typed, true)).toThrow("Ctrl+C");
      expect(typed).not.toHaveBeenCalled();
    } else {
      auto.writeDesktop("mirror", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["tmux", changed],
    ["tmux", ended],
    ["daemon", changed],
    ["daemon", ended],
  ])("counts a %s EOF acknowledged after the handoff deadline for %s", async (transport, message) => {
    const { auto, sendEof, resume, acceptShell } = await setup({ tmux: transport === "tmux", message });
    auto.open("mirror", connection);
    vi.useFakeTimers();
    let acknowledge!: (result: TypeCommandResult) => void;
    sendEof.mockReturnValueOnce(
      new Promise((resolve) => {
        acknowledge = resolve;
      }),
    );
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(sendEof).toHaveBeenCalledOnce(), { interval: 5 });
    auto.close("view");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(auto.isRunning("s1")).toBe(true);
    expect(() => auto.writeForSession("s1", "early", vi.fn())).toThrow("reconnecting");
    let now = Date.now();
    vi.useRealTimers();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    acknowledge("sent");
    await pending;
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("mirror", "late", vi.fn(), true)).toThrow("Ctrl+C");
    await acceptShell("mirror");

    // The cooldown starts at acknowledgement. The sign-in limit lasts for the entire fingerprint.
    now += 59_999;
    await auto.focus("mirror");
    expect(sendEof).toHaveBeenCalledOnce();
    now++;
    for (let attempt = 0; attempt < 3; attempt++) {
      await auto.focus("mirror");
      now += 60_000;
    }
    expect(sendEof).toHaveBeenCalledTimes(message === ended ? 3 : 1);
    expect(resume).toHaveBeenCalledTimes(message === ended ? 2 : 0);
  });

  it.each([changed, ended])(
    "ignores a late tmux EOF acknowledgement after forgetting a session for %s",
    async (message) => {
      const { auto, state, sendEof, resume } = await setup({ tmux: true, message });
      let acknowledge!: (result: TypeCommandResult) => void;
      sendEof.mockReturnValueOnce(
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      );
      const pending = auto.focus("view");
      await vi.waitFor(() => expect(sendEof).toHaveBeenCalledOnce(), { interval: 5 });
      auto.forgetSession("s1");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(auto.isRunning("s1")).toBe(true);
      expect(auto.claimManualReconnect("s1")).toBeUndefined();
      expect(() => auto.writeForSession("s1", "early", vi.fn())).toThrow("reconnecting");
      state.running = false;
      acknowledge("sent");
      await pending;
      expect(auto.isRunning("s1")).toBe(false);
      expect(resume).not.toHaveBeenCalled();

      const typed = vi.fn();
      auto.writeForSession("s1", "fresh", typed);
      expect(typed).toHaveBeenCalledOnce();
      state.running = true;
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it.each([
    disconnected(changed, "› draft"),
    disconnected(changed, "❯draft"),
    disconnected(changed, "›\x1b[2mHint\x1b[0mdraft"),
    "Working (3s)\n" + disconnected(),
    "Would you like to run this command?\n" + disconnected(),
    "• Recovered\n› ",
  ])("rechecks the composer immediately before exiting (#%#)", async (now) => {
    const { auto, capture, sendEof, resume } = await setup();
    capture.mockResolvedValueOnce(disconnected()).mockResolvedValueOnce(now);
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("skips EOF if the prompt changes between captures even when the reply text matches", async () => {
    const { auto, capture, sendEof } = await setup();
    capture
      .mockResolvedValueOnce("› First question\n" + disconnected(ended))
      .mockResolvedValueOnce("› Second question\n" + disconnected(ended));
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();
  });

  it("waits through wrappers after EOF before reading the exit hint and resuming at the shell", async () => {
    const { auto, foreground, capture, sendEof, resume } = await setup();
    foreground
      .mockResolvedValueOnce("codex")
      .mockResolvedValueOnce("node")
      .mockResolvedValueOnce("mise")
      .mockResolvedValueOnce("/bin/zsh");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture.mock.invocationCallOrder[2]).toBeGreaterThan(foreground.mock.invocationCallOrder[3]);
    expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
    expect(resume.mock.invocationCallOrder[0]).toBeGreaterThan(capture.mock.invocationCallOrder[2]);
    const typed = vi.fn();
    auto.writeDesktop("view", "ready", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("keeps input locked when vim stays in front until the shell deadline", async () => {
    const { auto, foreground, capture, sendEof, resume } = await setup();
    vi.useFakeTimers();
    foreground.mockResolvedValueOnce("codex").mockResolvedValue("vim");
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(foreground.mock.calls.length).toBeGreaterThanOrEqual(2));
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("reconnecting");
    await vi.advanceTimersByTimeAsync(4_500);
    await pending;
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(capture).toHaveBeenCalledTimes(2);
    expect(resume).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "late\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
  });

  it("bounds the wait even when a foreground query never returns", async () => {
    const { auto, foreground, sendEof, resume } = await setup();
    vi.useFakeTimers();
    foreground.mockResolvedValueOnce("codex").mockImplementation(() => new Promise(() => {}));
    const pending = auto.focus("view");
    // node:timers/promises may still use real time. Start the hung probe before firing the deadline.
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(4500);
    await pending;
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "suffix\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    expect(sendEof).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(["exit capture", "exit foreground check", "shell prompt probe", "shell prompt capture", "resume"] as const)(
    "releases the session at the EOF deadline when %s stalls",
    async (stage) => {
      const transitionTimeoutMs = 2_000;
      const { auto, state, backend, capture, foreground, sendEof, resume, acceptShell } = await setup({
        transitionTimeoutMs,
        exitHintTimeoutMs: 5_000,
      });
      const stall = vi.fn(() => new Promise<never>(() => {}));
      if (stage === "exit capture") capture.mockImplementation(async () => (state.running ? state.screen : stall()));
      if (stage === "exit foreground check") {
        state.exitScreen = "$ ";
        foreground.mockResolvedValueOnce("codex").mockResolvedValueOnce("zsh").mockImplementationOnce(stall);
      }
      if (stage === "shell prompt probe") backend.shellPromptReady = stall;
      if (stage === "shell prompt capture") {
        backend.shellPromptReady = async () => {
          capture.mockImplementationOnce(stall);
          return "unsupported";
        };
      }
      if (stage === "resume") resume.mockImplementationOnce(stall);

      vi.useFakeTimers();
      const typed = vi.fn();
      let deadline!: number;
      sendEof.mockImplementationOnce(async () => {
        state.running = false;
        deadline = Date.now() + transitionTimeoutMs;
        return "sent";
      });
      const pending = auto.focus("view");
      await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce(), { interval: 5 });
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      const paste = vi.fn(async () => "sent");
      expect(() => auto.writeDesktop("view", "\r", typed, true)).toThrow("reconnecting");
      await expect(auto.guardAction("s1", paste)).rejects.toThrow("reconnecting");
      await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
      expect(auto.preemptProbe("s1")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(paste).not.toHaveBeenCalled();
      expect(auto.isRunning("s1")).toBe(false);
      expect(auto.preemptProbe("s1")).toBe(true);
      if (stage === "resume") expect(resume.mock.calls[0][1].aborted).toBe(true);
      else expect(resume).not.toHaveBeenCalled();
      expect(() => auto.writeDesktop("view", "suffix\r", typed, true)).toThrow("Ctrl+C");
      expect(typed).not.toHaveBeenCalled();
      await acceptShell();
      auto.writeDesktop("view", "new", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    },
  );

  it.each(["close", "deadline", "forgetSession", "dispose"] as const)(
    "protects an active resume write across %s",
    async (event) => {
      const transitionTimeoutMs = 2_000;
      const { auto, state, resume, acceptShell } = await setup({ transitionTimeoutMs });
      auto.open("mirror", connection);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const typeCommand = vi.fn(async () => {
        await gate;
        if (event === "deadline") throw new Error("write failed");
        state.running = true;
        return "sent" as const;
      });
      resume.mockImplementationOnce((_id, _signal, trackWrite) =>
        trackWrite ? trackWrite(typeCommand) : typeCommand(),
      );
      vi.useFakeTimers();
      const pending = auto.focus("view");
      await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce(), { interval: 5 });
      if (event === "close") auto.close("view");
      if (event === "forgetSession") auto.forgetSession("s1");
      await vi.advanceTimersByTimeAsync(event === "deadline" ? transitionTimeoutMs : 0);
      vi.useRealTimers();

      const signal = resume.mock.calls[0][1];
      expect(signal.aborted).toBe(event === "deadline" || event === "forgetSession");
      expect(auto.isRunning("s1")).toBe(true);
      expect(auto.preemptProbe("s1")).toBe(false);
      const typed = vi.fn();
      const paste = vi.fn(async () => "sent");
      expect(() => auto.writeDesktop("mirror", "\x03", typed, true)).toThrow("reconnecting");
      expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("reconnecting");
      await expect(auto.guardAction("s1", paste)).rejects.toThrow("reconnecting");
      expect(typed).not.toHaveBeenCalled();
      expect(paste).not.toHaveBeenCalled();

      if (event === "dispose") {
        auto.dispose();
        await pending;
        expect(signal.aborted).toBe(true);
        expect(auto.isRunning("s1")).toBe(false);
        release();
        return;
      }
      release();
      await pending;
      expect(auto.isRunning("s1")).toBe(false);
      expect(auto.preemptProbe("s1")).toBe(true);
      if (event === "deadline") {
        expect(() => auto.writeDesktop("mirror", "suffix\r", typed, true)).toThrow("Ctrl+C");
        await acceptShell("mirror");
      }
      auto.writeDesktop("mirror", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    },
  );

  it.each(["Ctrl+C", "manual reconnect"])("keeps a delayed EOF locked across refocus until %s", async (unlock) => {
    const { auto, state, foreground, sendEof, resume, target, acceptShell } = await setup();
    vi.useFakeTimers();
    // The daemon accepted EOF, but the original Codex process still owns the terminal.
    sendEof.mockResolvedValueOnce("sent");
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledTimes(2));
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "old", typed, true)).toThrow("reconnecting");
    await vi.advanceTimersByTimeAsync(4_500);
    await pending;
    vi.useRealTimers();
    expect(auto.isRunning("s1")).toBe(false);
    expect(() => auto.writeDesktop("view", "draft", typed, true)).toThrow("Ctrl+C");

    await auto.focus("view");
    expect(() => auto.writeDesktop("view", "\r", typed, true)).toThrow("Ctrl+C");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).not.toHaveBeenCalled();

    // EOF finally reaches Codex. No trailing input should reach the exposed shell.
    state.running = false;
    expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("Ctrl+C");
    await expect(auto.guardAction("s1", typed)).rejects.toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    if (unlock === "Ctrl+C") {
      await acceptShell();
    } else {
      const startup = manualStartup(auto, target);
      expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("reconnecting");
      state.running = true;
      await startup;
    }
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("rejects the input that triggers confirmation after a refused launch from a known shell", async () => {
    const { auto, state, resume, updateInputError } = await setup();
    resume.mockImplementationOnce(async () => {
      state.running = true;
      state.screen = "• A reply\n› ";
      return "busy";
    });
    await auto.focus("view");
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("Ctrl+C");
    await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined), { interval: 5 });
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it.each([changed, ended])(
    "retries immediately without locking or spending an attempt when daemon EOF is busy for %s",
    async (message) => {
      const { auto, sendEof, resume } = await setup({ message });
      sendEof.mockResolvedValueOnce("busy");
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).not.toHaveBeenCalled();
      const typed = vi.fn();
      auto.writeDesktop("view", "next", typed, true);
      expect(typed).toHaveBeenCalledOnce();

      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(2);
      expect(sendEof).toHaveBeenLastCalledWith("codex");
      expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(2);

      if (message === ended) {
        // The refused EOF must leave all three stream attempts available.
        const now = Date.now();
        const clock = vi.spyOn(Date, "now");
        for (const elapsed of [60_000, 120_000, 180_000]) {
          clock.mockReturnValue(now + elapsed);
          await auto.focus("view");
        }
        expect(resume).toHaveBeenCalledTimes(3);
      }
    },
  );

  it("deduplicates concurrent focus events across views of one session", async () => {
    const { auto, resolve, sendEof, resume } = await setup();
    auto.open("mirror", connection);
    await Promise.all([auto.focus("view"), auto.focus("mirror"), auto.focus("view")]);
    expect(resolve).toHaveBeenCalledOnce();
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("cancels only the owning view's probe on blur and lets another view probe immediately", async () => {
    const { auto, captureNormalScreen, sendEof, resume } = await setup();
    auto.open("mirror", connection);
    captureNormalScreen.mockImplementationOnce(() => new Promise(() => {}));
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(captureNormalScreen).toHaveBeenCalledOnce());
    const signal = captureNormalScreen.mock.calls[0][0];
    auto.blur("mirror");
    expect(signal?.aborted).toBe(false);
    expect(auto.isRunning(connection.sessionId)).toBe(true);
    auto.blur("view");
    expect(signal?.aborted).toBe(true);
    expect(auto.isRunning(connection.sessionId)).toBe(false);
    const next = auto.focus("mirror");
    await pending;
    expect(auto.isRunning(connection.sessionId)).toBe(true);
    await next;
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("keeps the handoff running if the owner blurs as EOF is sent", async () => {
    const { auto, state, sendEof, resume } = await setup();
    sendEof.mockImplementationOnce(async () => {
      state.running = false;
      auto.blur("view");
      return "sent";
    });
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
    expect(resume.mock.calls[0][1].aborted).toBe(false);
    const typed = vi.fn();
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("preempts a stalled lookup without letting its cleanup unlock a newer focus probe", async () => {
    const { auto, resolve, sendEof, resume } = await setup();
    resolve.mockImplementation(() => new Promise(() => {}));
    const first = auto.focus("view");
    expect(auto.preemptProbe(connection.sessionId)).toBe(true);
    expect(auto.isRunning(connection.sessionId)).toBe(false);
    const second = auto.focus("view");
    await first;
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(auto.isRunning(connection.sessionId)).toBe(true);
    expect(auto.preemptProbe(connection.sessionId)).toBe(true);
    await second;
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("lets a manual reconnect preempt the last screen capture before EOF", async () => {
    const { auto, capture, sendEof, resume } = await setup();
    let finishCapture!: (screen: string) => void;
    capture.mockResolvedValueOnce(disconnected()).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCapture = resolve;
      }),
    );
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
    const release = auto.claimManualReconnect(connection.sessionId);
    expect(release).toBeDefined();
    finishCapture(disconnected());
    await pending;
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    release?.();
  });

  it.each([
    ["\x1b[200~draft", " continues"],
    ["\x1b[200", "~draft"],
  ])("defers manual reconnect during a paste beginning with %j and lets it finish", async (start, rest) => {
    const { auto, updateInputError } = await setup();
    const write = vi.fn();
    auto.writeDesktop("view", start, write, true);
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    auto.writeDesktop("view", rest, write, true);
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    expect(updateInputError).not.toHaveBeenCalled();
    auto.writeDesktop("view", "\x1b[201~", write, true);
    expect(write).toHaveBeenCalledTimes(3);
    const release = auto.claimManualReconnect("s1");
    expect(release).toBeDefined();
    release?.();
  });

  it.each([
    ["\x1b[200~draft", 10_000],
    ["\x1b[200", 1_000],
  ] as const)("allows manual reconnect when a mobile paste starting with %j expires", async (start, timeout) => {
    const { auto } = await setup();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    auto.writeForSession("s1", start, vi.fn());
    clock.mockReturnValue(now + timeout - 1);
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    clock.mockReturnValue(now + timeout);
    const release = auto.claimManualReconnect("s1");
    expect(release).toBeDefined();
    release?.();
  });

  it("allows manual reconnect after the pasting view closes and after a standalone Escape", async () => {
    const { auto } = await setup();
    auto.open("mirror", connection);
    auto.writeDesktop("view", "\x1b[200~draft", vi.fn(), true);
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    auto.close("view");
    auto.writeDesktop("mirror", "\x1b", vi.fn(), true);
    const release = auto.claimManualReconnect("s1");
    expect(release).toBeDefined();
    release?.();
  });

  it("blocks input throughout a manual claim but suppresses replies only during the command write", async () => {
    const { auto, updateInputError } = await setup();
    const write = vi.fn();
    const action = vi.fn(async () => "sent");
    const reply = vi.fn();
    const answerQueries = () => {
      for (const data of terminalReplies) {
        auto.writeDesktop("view", data, reply, true);
        auto.writeForSession("s1", data, reply);
      }
    };
    const release = auto.claimManualReconnect("s1")!;
    expect(updateInputError).toHaveBeenCalledExactlyOnceWith(
      "view",
      expect.objectContaining({ message: expect.stringContaining("reconnecting") }),
    );
    for (const data of ["draft", "\x03", "\x1b[<0;1;2M", "\x1b[M !!"]) {
      expect(() => auto.writeDesktop("view", data, write, true)).toThrow("reconnecting");
    }
    expect(() => auto.writeForSession("s1", "phone\r", write)).toThrow("reconnecting");
    await expect(auto.guardAction("s1", action)).rejects.toThrow("reconnecting");
    answerQueries();
    expect(reply).toHaveBeenCalledTimes(terminalReplies.length * 2);
    reply.mockClear();

    const endWrite = auto.beginManualWrite("s1");
    answerQueries();
    expect(reply).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "\x03", write, true)).toThrow("reconnecting");
    endWrite();
    answerQueries();
    expect(reply).toHaveBeenCalledTimes(terminalReplies.length * 2);
    expect(() => auto.writeForSession("s1", "late", write)).toThrow("reconnecting");
    expect(write).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();

    release();
    expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
    auto.writeDesktop("view", "draft", write, true);
    auto.writeForSession("s1", "phone\r", write);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(auto.guardAction("s1", action)).resolves.toBe("sent");
  });

  it("keeps a newer manual write protected from stale cleanup and refuses claims after disposal", async () => {
    const { auto } = await setup();
    const first = auto.claimManualReconnect("s1")!;
    const endFirst = auto.beginManualWrite("s1");
    endFirst();
    first();
    const second = auto.claimManualReconnect("s1")!;
    const endSecond = auto.beginManualWrite("s1");
    endFirst();
    first();
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    const reply = vi.fn();
    auto.writeForSession("s1", "\x1b[12;34R", reply);
    expect(reply).not.toHaveBeenCalled();
    endSecond();
    second();
    auto.dispose();
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
  });

  it.each([
    ["daemon", "refocus"],
    ["tmux", "refocus"],
    ["daemon", "Ctrl+C"],
    ["tmux", "Ctrl+C"],
  ])("keeps an uncertain manual %s write locked until %s", async (transport, unlock) => {
    const tmux = transport === "tmux";
    const { auto, pane, state, sendCancel, updateInputError, target } = await setup({ tmux });
    state.running = false;
    if (tmux) pane.inCopyMode = false;
    const release = auto.claimManualReconnect("s1")!;
    const endWrite = auto.beginManualWrite("s1");
    auto.manualReconnectUncertain("s1", { paneId: pane.paneId, sendCancel, target });
    endWrite();
    const typed = vi.fn();
    auto.writeForSession("s1", "\x1b[12;34R", typed);
    expect(() => auto.writeDesktop("view", "\x03", typed, true)).toThrow("reconnecting");
    release();

    expect(updateInputError).toHaveBeenLastCalledWith(
      "view",
      expect.objectContaining({ message: expect.stringContaining("Ctrl+C") }),
    );
    auto.writeDesktop("view", "\x1b[I", typed, true);
    auto.writeForSession("s1", "\x1b[?3u", typed);
    expect(() => auto.writeDesktop("view", "suffix\r", typed, true)).toThrow("Ctrl+C");
    expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("Ctrl+C");
    await expect(auto.guardAction("s1", typed)).rejects.toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    expect(sendCancel).not.toHaveBeenCalled();

    const cancel = vi.fn();
    if (unlock === "refocus") {
      await auto.focus("view");
      expect(() => auto.writeForSession("s1", "still at shell", typed)).toThrow("Ctrl+C");
      state.running = true;
      state.screen = "• Ready\n› ";
      await auto.focus("view");
    } else {
      auto.writeDesktop("view", "\x03", cancel, true);
      await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined));
    }
    expect(sendCancel).toHaveBeenCalledTimes(unlock === "Ctrl+C" ? 1 : 0);
    expect(cancel).not.toHaveBeenCalled();
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("flags only a different live pane holding the session's input lock", async () => {
    const { auto } = await blockedAtShell(true);
    const livePanes = [{ paneId: "%1" }, { paneId: "%2" }];
    expect(auto.hasOtherLiveLockedPane("s1", "%2", livePanes)).toBe(true);
    expect(auto.hasOtherLiveLockedPane("s1", "%1", livePanes)).toBe(false);
    expect(auto.hasOtherLiveLockedPane("s1", "%2", [{ paneId: "%2" }])).toBe(false);
    expect(auto.hasOtherLiveLockedPane("s2", "%2", livePanes)).toBe(false);
  });

  it.each(["live", "lookup failed"])(
    "keeps the original lock after a manual launch in another pane (%s)",
    async (status) => {
      const { auto, target, pane, panes, foreground, acceptShell } = await blockedAtShell(true);
      const other = { ...pane, paneId: "%2", currentCommand: "codex" };
      const cancelOther = vi.fn(async () => "sent" as const);
      if (status === "live") panes.mockResolvedValueOnce([other, { ...pane, active: false, currentCommand: "zsh" }]);
      else panes.mockRejectedValueOnce(new Error("tmux unavailable"));
      foreground.mockResolvedValue("codex");

      await manualStartup(auto, { ...target, pane: other, sendCancel: cancelOther });
      expect(panes).toHaveBeenCalledExactlyOnceWith(host, expect.any(AbortSignal));
      expect(foreground).not.toHaveBeenCalled();
      expect(() => auto.writeForSession("s1", "late\r", vi.fn())).toThrow("Ctrl+C");
      await acceptShell();
      expect(cancelOther).not.toHaveBeenCalled();
    },
  );

  it("aborts the manual pane check if the original lock is removed", async () => {
    const { auto, target, pane, panes, foreground } = await blockedAtShell(true);
    panes.mockReturnValueOnce(new Promise(() => {}));
    const pending = manualStartup(auto, { ...target, pane: { ...pane, paneId: "%2" } });
    expect(panes).toHaveBeenCalledOnce();
    auto.forgetSession("s1");
    await pending;
    expect(foreground).not.toHaveBeenCalled();
    const typed = vi.fn();
    auto.writeForSession("s1", "fresh", typed);
    expect(typed).toHaveBeenCalledOnce();
  });

  it.each([
    ["%1", undefined, "latest"],
    ["%2", undefined, "original"],
    ["%2", ["%1", "%2"], "original"],
    ["%2", ["%2"], "latest"],
  ] as const)(
    "after an uncertain write to %s with panes %j, keeps the %s cancel callback",
    async (paneId, ids, expected) => {
      const { auto, sendCancel, updateInputError } = await blockedAtShell(true);
      const release = auto.claimManualReconnect("s1")!;
      const endWrite = auto.beginManualWrite("s1");
      const latest = vi.fn(async () => "sent" as const);
      const livePanes = ids?.map((id) => ({ paneId: id }));
      auto.manualReconnectUncertain("s1", { paneId, sendCancel: latest, livePanes });
      endWrite();
      release();
      const direct = vi.fn();
      expect(() => auto.writeForSession("s1", "late\r", direct)).toThrow("Ctrl+C");
      auto.writeDesktop("view", "\x03", direct, true);
      await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined));
      expect(latest).toHaveBeenCalledTimes(expected === "latest" ? 1 : 0);
      expect(sendCancel).toHaveBeenCalledTimes(expected === "original" ? 1 : 0);
      expect(direct).not.toHaveBeenCalled();
    },
  );

  it("keeps normal screen capture cancellable by input before EOF", async () => {
    const { auto, captureNormalScreen, sendEof, resume } = await setup();
    captureNormalScreen.mockImplementationOnce(() => new Promise(() => {}));
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(captureNormalScreen).toHaveBeenCalledOnce());
    const typed = vi.fn();
    auto.writeDesktop("view", "typing", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(captureNormalScreen.mock.calls[0][0]?.aborted).toBe(true);
    await pending;
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("passes complete terminal replies through without cancelling a read-only probe", async () => {
    const { auto, sendEof, resume } = await setup();
    const desktop = vi.fn();
    const mobile = vi.fn();
    const probe = auto.focus("view");
    for (const data of terminalReplies) {
      auto.writeDesktop("view", data, desktop, true);
      auto.writeForSession("s1", data, mobile);
    }
    expect(desktop).toHaveBeenCalledTimes(terminalReplies.length);
    expect(mobile).toHaveBeenCalledTimes(terminalReplies.length);
    await probe;
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(userInputPayloads)("cancels a read-only probe for user input or an incomplete reply %j", async (data) => {
    const { auto, sendEof, resume } = await setup();
    const typed = vi.fn();
    const probe = auto.focus("view");
    auto.writeDesktop("view", data, typed, true);
    expect(typed).toHaveBeenCalledOnce();
    await probe;
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("refuses manual preemption from the EOF write through the resume command", async () => {
    const { auto, state, sendEof, resume } = await setup();
    const claims: boolean[] = [];
    sendEof.mockImplementationOnce(async () => {
      claims.push(auto.preemptProbe(connection.sessionId));
      state.running = false;
      return "sent";
    });
    resume.mockImplementationOnce(async () => {
      claims.push(auto.preemptProbe(connection.sessionId));
      state.running = true;
      return "sent";
    });
    await auto.focus("view");
    expect(claims).toEqual([false, false]);
    expect(auto.preemptProbe(connection.sessionId)).toBe(true);
  });

  it("allows one sign-in attempt per session and fingerprint even after closing and reopening", async () => {
    const { auto, token, codexHome, sendEof } = await setup();
    await auto.focus("view");
    auto.close("view");
    auto.open("view", connection);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    await saveAuth(codexHome, auth(jwt(Math.floor(Date.now() / 1000) + 7200, "rotated")));
    await auto.focus("view");
    await saveAuth(codexHome, auth(token));
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(2);
    auto.open("other", { ...connection, sessionId: "s2" });
    await auto.focus("other");
    expect(sendEof).toHaveBeenCalledTimes(3);
  });

  it.each([changed, ended])(
    "retains retry history across view close and releases it on session removal for %s",
    async (message) => {
      const { auto, resume } = await setup({ message });
      await auto.focus("view");
      auto.close("view");
      auto.open("reopened", connection);
      await auto.focus("reopened");
      expect(resume).toHaveBeenCalledOnce();

      auto.forgetSession("s1");
      await auto.focus("reopened");
      expect(resume).toHaveBeenCalledTimes(2);
    },
  );

  it("drops an abandoned desktop paste on close and counts Enter from a reopened view", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    await auto.focus("view");
    auto.writeDesktop("view", "\x1b[200~draft", vi.fn(), true);
    auto.close("view");
    auto.open("reopened", connection);
    auto.writeDesktop("reopened", "\r", vi.fn(), true);
    state.screen = disconnected(ended).replace("Last reply", "Answer after reopening");
    await auto.focus("reopened");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it.each(["mirror", "mobile"])("keeps the %s paste when another view closes until session removal", async (source) => {
    const { auto, resolve, resume } = await setup();
    auto.open("mirror", connection);
    if (source === "mirror") auto.writeDesktop("mirror", "\x1b[200~draft", vi.fn(), true);
    else auto.writeForSession("s1", "\x1b[200~draft", vi.fn());
    auto.close("view");
    auto.forgetSession("s2");
    await auto.focus("mirror");
    expect(resolve).not.toHaveBeenCalled();

    auto.forgetSession("s1");
    await auto.focus("mirror");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("keeps a mirror's Enter inside the shared paste without transferring ownership", async () => {
    const { auto, state, resolve, resume } = await setup({ message: ended });
    await auto.focus("view");
    auto.open("mirror", connection);
    auto.writeDesktop("view", "\x1b[200~draft", vi.fn(), true);
    auto.writeDesktop("mirror", "\r", vi.fn(), true);
    auto.close("view");

    state.screen = disconnected(ended).replace("Last reply", "Redrawn answer");
    await auto.focus("mirror");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledOnce();
    auto.writeDesktop("mirror", "\r", vi.fn(), true);
    state.screen = disconnected(ended).replace("Last reply", "New turn");
    await auto.focus("mirror");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("keeps split paste markers local to their source", async () => {
    const { auto, resolve, resume } = await setup();
    auto.open("mirror", connection);
    auto.writeDesktop("view", "\x1b[20", vi.fn(), true);
    auto.writeDesktop("mirror", "0~draft", vi.fn(), true);
    await auto.focus("mirror");
    expect(resolve).not.toHaveBeenCalled();
    auto.close("view");
    await auto.focus("mirror");
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(["owner closes", "mirror terminates", "inactivity"])(
    "keeps a shared paste guarded as the mirror continues it until %s",
    async (end) => {
      const { auto, resolve, resume } = await setup();
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      auto.open("mirror", connection);
      const write = (view: string, data: string) => auto.writeDesktop(view, data, vi.fn(), true);
      write("view", "\x1b[200~hello");
      for (let i = 0; i < 3; i++) {
        now += 6_000;
        await auto.focus("mirror");
        expect(auto.claimManualReconnect("s1")).toBeUndefined();
        write("mirror", "world");
      }
      expect(resolve).not.toHaveBeenCalled();

      if (end === "owner closes") {
        auto.close("view");
      } else if (end === "mirror terminates") {
        write("mirror", "\x1b[201");
        write("view", "~"); // The opener's view cannot complete the mirror's escape sequence.
        expect(auto.claimManualReconnect("s1")).toBeUndefined();
        write("mirror", "~");
      } else {
        now += 9_999;
        expect(auto.claimManualReconnect("s1")).toBeUndefined();
        now++;
      }
      const release = auto.claimManualReconnect("s1");
      expect(release).toBeDefined();
      release?.();
      await auto.focus("mirror");
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it("transfers paste ownership only when the mirror closes and reopens the paste in one write", async () => {
    const { auto, resolve, resume } = await setup();
    auto.open("mirror", connection);
    auto.writeDesktop("view", "\x1b[200~hello", vi.fn(), true);
    auto.writeDesktop("mirror", "\x1b[201~\x1b[200~", vi.fn(), true);
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    auto.close("mirror");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("clears a removed session's shell lock without sending Ctrl+C", async () => {
    const { auto, updateInputError, sendCancel } = await blockedAtShell(true);
    auto.close("view");
    auto.open("reopened", connection);
    const typed = vi.fn();
    expect(() => auto.writeDesktop("reopened", "blocked", typed, true)).toThrow("Ctrl+C");

    auto.forgetSession("s1");
    expect(updateInputError).toHaveBeenLastCalledWith("reopened", undefined);
    auto.writeDesktop("reopened", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(sendCancel).not.toHaveBeenCalled();
  });

  it("enforces a one-minute cooldown and three consecutive stream attempts for either stream error", async () => {
    const { auto, state, sendEof } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await auto.focus("view");
    now += 59_999;
    state.screen = disconnected(restore).replace("Last reply", "Last rep\n  ly");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    now++;
    await auto.focus("view");
    now += 60_000;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);
    now += 60_000;
    state.screen = disconnected(ended, "› draft");
    await auto.focus("view");
    state.screen = disconnected(ended);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);
    auto.writeDesktop("view", "\r", vi.fn(), true);
    state.screen = "• Completed a new turn\n› ";
    await auto.focus("view");
    state.screen = disconnected(restore);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(4);
  });

  it("keeps the cooldown and retry limit when refocus reveals unseen history without a submission", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const refocus = (screen: string) => {
      state.screen = screen;
      return auto.focus("view");
    };
    await refocus(disconnected(ended));
    now += 59_999;
    await refocus("• Earlier answer\n› ");
    await refocus(disconnected(ended));
    expect(resume).toHaveBeenCalledOnce();

    now++;
    await refocus(disconnected(ended));
    now += 60_000;
    await refocus(disconnected(ended));
    expect(resume).toHaveBeenCalledTimes(3);
    now += 60_000;
    await refocus("• Oldest answer\n• Another historical reply\n› ");
    await refocus(disconnected(ended));
    expect(resume).toHaveBeenCalledTimes(3);

    // All replies revealed by scrolling stay known when the next turn is submitted.
    auto.writeDesktop("view", "\r", vi.fn(), true);
    await refocus("• Oldest answer\n› ");
    await refocus(disconnected(ended));
    expect(resume).toHaveBeenCalledTimes(3);
    await refocus("• Completed a new turn\n› ");
    await refocus("■ " + ended + "\n› ");
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("recovers across successive turns when focus only sees disconnects", async () => {
    const { auto, state, sendEof, resume } = await setup({ message: ended });
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const typed = vi.fn();
    const submit = [
      () => auto.writeDesktop("view", "\r", typed, true),
      () => auto.writeForSession("s1", "next question\n", typed),
      () => auto.guardAction("s1", async () => "sent", { submitted: (result) => result === "sent" }),
      () => auto.guardAction("s1", async () => true, { submitted: (sent) => sent }),
      () =>
        auto.guardAction("s1", async () => ({ status: "sent", submitted: true }), { submitted: (r) => r.submitted }),
    ];
    await auto.focus("view");
    for (const [index, send] of submit.entries()) {
      await send();
      state.screen =
        "› question\n" + disconnected(index % 2 ? ended : restore).replace("Last reply", "Answer " + index);
      await auto.focus("view");
      expect(resume).toHaveBeenCalledTimes(index + 2);
    }
    expect(typed).toHaveBeenCalledTimes(2);

    // A submission can only count once, and an older turn stays known after a reset.
    state.screen = disconnected(ended).replace("Last reply", "Another redraw");
    await auto.focus("view");
    auto.writeDesktop("view", "\r", typed, true);
    state.screen = disconnected(ended);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(submit.length + 1);
  });

  it("keeps the cooldown and exhausted retries for successful fills and pastes without submission", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fillAndRefocus = async (reply: string) => {
      await auto.guardAction("s1", async () => true);
      await auto.guardAction("s1", async () => "sent");
      await auto.guardAction("s1", async () => undefined);
      await auto.guardAction("s1", async () => ({ status: "sent" }), { submitted: () => false });
      state.screen = disconnected(ended).replace("Last reply", reply);
      await auto.focus("view");
    };
    await auto.focus("view");
    await fillAndRefocus("Redrawn answer");
    expect(resume).toHaveBeenCalledOnce();
    for (let retry = 0; retry < 2; retry++) {
      now += 60_000;
      await auto.focus("view");
    }
    now += 60_000;
    await fillAndRefocus("Other history");
    expect(resume).toHaveBeenCalledTimes(3);

    await auto.guardAction("s1", async () => true, { submitted: (sent) => sent });
    state.screen = disconnected(ended).replace("Last reply", "Newly submitted turn");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["a multiline paste", ["\x1b[200~line1\nline2\r\n\x1b[201~"]],
    ["a chunked paste", ["\x1b[200~", "line1\r\nline2", "\x1b[201~"]],
    ["a split paste opener", ["\x1b[20", "0~line1\n\x1b[201~"]],
    ["an escaped carriage return", ["\x1b\r"]],
    ["a split escaped newline", ["\x1b", "\n"]],
  ] as const)("preserves the cooldown and retry limit after clearing %s", async (_, chunks) => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const typed = vi.fn();
    const clearAndRefocus = async (history: string) => {
      for (const chunk of chunks) auto.writeDesktop("view", chunk, typed, true);
      auto.writeDesktop("view", "\x15", typed, true);
      state.screen = "• " + history + "\n› ";
      await auto.focus("view");
      state.screen = disconnected(ended);
      await auto.focus("view");
    };
    await auto.focus("view");
    await clearAndRefocus("Earlier answer");
    expect(resume).toHaveBeenCalledOnce();
    for (let retry = 0; retry < 2; retry++) {
      now += 60_000;
      await auto.focus("view");
    }
    now += 60_000;
    await clearAndRefocus("Older history");
    expect(resume).toHaveBeenCalledTimes(3);
    expect(typed).toHaveBeenCalledTimes(2 * (chunks.length + 1));
  });

  it.each([
    ["alongside the paste terminator", ["\x1b[201~\r"]],
    ["after a split paste terminator", ["\x1b[201", "~", "\r"]],
  ] as const)("counts Enter %s as a submission", async (_, chunks) => {
    const { auto, state, resume } = await setup({ message: ended });
    await auto.focus("view");
    const typed = vi.fn();
    auto.writeForSession("s1", "\x1b[200~line1\nline2", typed);
    for (const chunk of chunks) auto.writeForSession("s1", chunk, typed);
    state.screen = disconnected(ended).replace("Last reply", "Answer to pasted question");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("ends all views' shared paste on a successful terminator from the same session", async () => {
    const { auto, state, resolve, resume } = await setup({ message: ended });
    await auto.focus("view");
    auto.open("mirror", connection);
    const typed = vi.fn();
    auto.writeDesktop("view", "\x1b[200~", typed, true);
    auto.writeDesktop("mirror", "\x1b[200~", typed, true);
    auto.writeForSession("other", "\x1b[201~", typed);
    expect(() =>
      auto.writeForSession("s1", "\x1b[201~", () => {
        throw new Error("write refused");
      }),
    ).toThrow("write refused");
    await auto.focus("view");
    expect(resolve).toHaveBeenCalledOnce();
    auto.writeForSession("s1", "\r\x1b[201~", typed);
    state.screen = disconnected(ended).replace("Last reply", "Earlier answer");
    await auto.focus("view");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(["desktop", "mobile"])("expires a stalled %s paste ten seconds after its last chunk", async (source) => {
    const { auto, resolve, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    auto.open("mirror", connection);
    const chunk = (data: string) => {
      if (source === "desktop") auto.writeDesktop("view", data, vi.fn(), true);
      else auto.writeForSession("s1", data, vi.fn());
    };
    chunk("\x1b[200~draft");
    now += 5_000;
    await auto.focus("mirror");
    chunk("more text");
    now += 9_999;
    auto.writeDesktop("mirror", "\x1b[12;34R", vi.fn(), true); // Terminal reports are not paste chunks.
    await auto.focus("mirror");
    expect(resolve).not.toHaveBeenCalled();
    now++;
    await auto.focus("mirror");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("counts Enter after an abandoned mobile paste expires between writes", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await auto.focus("view");
    auto.writeForSession("s1", "\x1b[200~draft", vi.fn());
    now += 10_000;
    auto.writeForSession("s1", "\r", vi.fn());
    state.screen = disconnected(ended).replace("Last reply", "Answer after the abandoned paste");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it.each(["\x1b[200~", "\x1b[200~draft\n"])("defers EOF while a bracketed paste is paused after %j", async (start) => {
    const { auto, resolve, state, sendEof, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const typed = vi.fn();
    auto.writeDesktop("view", start, typed, true);
    now += 5_000;
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    expect(sendEof).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();

    auto.writeDesktop("view", "rest of draft", typed, true);
    auto.writeDesktop("view", "\x1b[201~", typed, true);
    expect(typed).toHaveBeenCalledTimes(3);
    state.screen = disconnected(changed, "› pasted draft");
    await auto.focus("view");
    expect(sendEof).not.toHaveBeenCalled();

    state.screen = disconnected();
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("expires Alt+[ after one second without requiring another write", async () => {
    const { auto, resolve, sendEof, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    auto.writeDesktop("view", "\x1b[", vi.fn(), true);
    await auto.focus("view");
    now += 999;
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    now++;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each([
    ["\x1b", "\r"],
    ["\x1b[", "\r"],
    ["\x1b[20", "0~draft\r"],
  ])("counts Enter after the escape prefix %j expires between writes", async (prefix, next) => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await auto.focus("view");
    auto.writeForSession("s1", prefix, vi.fn());
    now += 1_000;
    auto.writeForSession("s1", next, vi.fn());
    state.screen = disconnected(ended).replace("Last reply", "Answer to the new turn");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("drops a stale partial terminator without closing a confirmed paste", async () => {
    const { auto, resolve, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    auto.writeForSession("s1", "\x1b[200~draft\x1b[201", vi.fn());
    now += 1_000;
    auto.writeForSession("s1", "~", vi.fn());
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    auto.writeForSession("s1", "\x1b[201~", vi.fn());
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(["\x1b[", "\x1b[2", "\x1b[20", "\x1b[200"])(
    "defers focus recovery during a split paste opener %j",
    async (start) => {
      const { auto, resolve, sendEof, resume } = await setup();
      const typed = vi.fn();
      auto.writeDesktop("view", start, typed, true);
      await auto.focus("view");
      expect(resolve).not.toHaveBeenCalled();
      expect(sendEof).not.toHaveBeenCalled();

      const rest = "\x1b[200~draft\nline2\x1b[201~".slice(start.length);
      auto.writeDesktop("view", rest, typed, true);
      expect(typed).toHaveBeenCalledTimes(2);
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it.each(["\x1b[20", "\x1b[200~"])(
    "rechecks a paste from another view immediately before EOF after %j",
    async (start) => {
      const { auto, hasPendingInput, sendEof, resume } = await setup();
      const typed = vi.fn();
      hasPendingInput.mockReturnValueOnce(false).mockImplementationOnce(() => {
        auto.writeForSession("s1", start, typed);
        return false;
      });
      await auto.focus("view");
      expect(sendEof).not.toHaveBeenCalled();
      auto.writeForSession("s1", "\x1b[200~draft\x1b[201".slice(start.length), typed);
      await auto.focus("view");
      expect(sendEof).not.toHaveBeenCalled();
      auto.writeForSession("s1", "~", typed);
      expect(typed).toHaveBeenCalledTimes(3);
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
      expect(resume).toHaveBeenCalledOnce();
    },
  );

  it("clears an open paste only after desktop Ctrl+C is delivered", async () => {
    const { auto, resolve, sendEof, resume } = await setup({ tmux: true });
    const typed = vi.fn();
    auto.writeDesktop("view", "\x1b[200~draft\n", typed, true);
    expect(() =>
      auto.writeDesktop(
        "view",
        "\x03",
        () => {
          throw new Error("write refused");
        },
        true,
      ),
    ).toThrow("write refused");
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    expect(sendEof).not.toHaveBeenCalled();
    auto.writeDesktop("view", "\x03", typed, true);
    expect(typed).toHaveBeenCalledTimes(2);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
  });

  it("allows recovery after standalone Escape and forgets it when Codex restarts", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    auto.writeDesktop("view", "\x1b", vi.fn(), true);
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
    auto.writeDesktop("view", "\r", vi.fn(), true);
    state.screen = disconnected(ended).replace("Last reply", "Answer in the new process");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["different prompts", "› Is it ready?\n• Yes", "› Run tests\n• Yes, the tests passed"],
    ["no visible prompts", "• Yes", "• Yes, the tests passed"],
    ["an earlier complete bullet", "› Run tests\n• Yes\n• Starting now", "› Run tests\n• Yes, the tests passed"],
    ["identical answers to different prompts", "› Is it ready?\n• Yes", "› Did the tests pass?\n• Yes"],
  ])("resets exhausted retries after a submitted turn with %s", async (_scenario, previous, current) => {
    const { auto, state, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    state.screen = disconnected(ended).replace("• Last reply", previous);
    for (let attempt = 0; attempt < 3; attempt++) {
      await auto.focus("view");
      now += 60_000;
    }
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);

    auto.writeDesktop("view", "\r", vi.fn(), true);
    state.screen = current + "\n› ";
    await auto.focus("view");
    state.screen = "■ " + ended + "\n› ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("requires a distinct reply after Enter to reset the cooldown and exhausted retry budget", async () => {
    const { auto, state, sendEof } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const failure = "› Explain this\n" + disconnected(ended);
    state.screen = failure;
    const submitAndRefocus = async (reply: string) => {
      auto.writeDesktop("view", "\r", vi.fn(), true);
      state.screen = failure.replace("Last reply", reply);
      await auto.focus("view");
    };
    await auto.focus("view");
    const redraws = ["Last reply", "Last", "Last reply\n  continuation"];
    now += 59_999;
    for (const reply of redraws) await submitAndRefocus(reply);
    expect(sendEof).toHaveBeenCalledOnce();
    now++;
    await auto.focus("view");
    now += 60_000;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);
    now += 60_000;
    for (const reply of redraws) await submitAndRefocus(reply);
    expect(sendEof).toHaveBeenCalledTimes(3);

    await submitAndRefocus("Completed a new turn");
    expect(sendEof).toHaveBeenCalledTimes(4);
    for (let retry = 0; retry < 3; retry++) {
      now += 60_000;
      await auto.focus("view");
    }
    expect(sendEof).toHaveBeenCalledTimes(6);
  });

  it("ignores unsent drafts, terminal reports, other sessions and unsuccessful writes when checking for a new turn", async () => {
    const { auto, state, sendEof } = await setup({ message: ended });
    await auto.focus("view");
    const typed = vi.fn();
    auto.writeDesktop("view", "draft", typed, true);
    auto.writeDesktop("view", "\x1b[I", typed, true);
    auto.writeDesktop("view", "\x1b[M !!", typed, true);
    auto.writeForSession("s1", "\x1b[<0;4;2M", typed);
    auto.writeForSession("other", "\n", typed);
    const fail = () => {
      throw new Error("write refused");
    };
    expect(() => auto.writeForSession("s1", "\r", fail)).toThrow("write refused");
    await expect(auto.guardAction("s1", async () => fail())).rejects.toThrow("write refused");
    for (const result of [false, "busy", "copy_mode", "not_agent", { status: "sent", submitted: false }]) {
      await expect(auto.guardAction("s1", async () => result)).resolves.toBe(result);
    }
    state.screen = disconnected(restore).replace("Last reply", "Different history");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
  });

  it("does not count blocked input or accepting the shell with Ctrl+C as a submission", async () => {
    const { auto, state, sendEof, acceptShell } = await setup({ message: ended });
    state.exitScreen = "$ ";
    await auto.focus("view");
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "draft\r", typed, true)).toThrow("Ctrl+C");
    await expect(auto.guardAction("s1", typed)).rejects.toThrow("Ctrl+C");
    await acceptShell();
    expect(typed).not.toHaveBeenCalled();
    state.running = true;
    state.screen = disconnected(ended).replace("Last reply", "Different history");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
  });

  describe.each(["Welcome to Codex", "› First question"])("a fresh conversation showing %s", (intro) => {
    it.each([
      [1, "reply"],
      [1, "stream_ended"],
      [3, "reply"],
      [3, "stream_ended"],
    ] as const)("resets a streak of %i when the first answer appears on a %s screen", async (attempts, screen) => {
      const { auto, state, resume } = await setup();
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const clipped = "■ " + ended + "\n› ";
      state.screen = disconnected(ended).replace("• Last reply", intro);
      for (let attempt = 0; attempt < attempts; attempt++) {
        await auto.focus("view");
        // Later redraws can hide the welcome banner or prompt without invalidating the baseline.
        state.screen = clipped;
        if (attempts === 3) now += 60_000;
      }
      await auto.focus("view");
      expect(resume).toHaveBeenCalledTimes(attempts);

      auto.writeDesktop("view", "Try again\r", vi.fn(), true);
      const answer = "› Try again\n• First answer";
      if (screen === "reply") {
        state.screen = answer + "\n› ";
        await auto.focus("view");
        expect(resume).toHaveBeenCalledTimes(attempts);
        state.screen = clipped;
      } else {
        state.screen = disconnected(ended).replace("• Last reply", answer);
      }
      await auto.focus("view");
      expect(resume).toHaveBeenCalledTimes(attempts + 1);
    });
  });

  it.each(["", "  tail of a clipped reply\n"])("keeps the cooldown when history reappears after %j", async (prefix) => {
    const { auto, state, sendEof, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const clipped = "■ " + ended + "\n› ";
    state.screen = prefix + clipped;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();

    auto.writeForSession("s1", "\r", vi.fn());
    state.screen = "• Previous answer\n" + clipped;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    now += 59_999;
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledOnce();
    now++;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it.each(["stream error", "reply"])(
    "preserves the cooldown and exhausted retries when a clipped answer expands on a %s screen",
    async (screen) => {
      const { auto, state, sendEof } = await setup();
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const partial = "› Explain this\n• First part";
      const expanded = partial + "\n  second part";
      const disconnect = (answer: string) => {
        state.screen = disconnected(ended).replace("• Last reply", answer);
        return auto.focus("view");
      };
      const redraw = async (answer: string) => {
        if (screen === "reply") {
          state.screen = answer + "\n› ";
          await auto.focus("view");
        }
        await disconnect(answer);
      };

      await disconnect(partial);
      now += 59_999;
      auto.writeForSession("s1", "\r", vi.fn());
      await redraw(expanded);
      expect(sendEof).toHaveBeenCalledOnce();
      now++;
      await disconnect(partial);
      now += 60_000;
      await disconnect(partial);
      expect(sendEof).toHaveBeenCalledTimes(3);
      now += 60_000;
      auto.writeForSession("s1", "\r", vi.fn());
      await redraw(expanded + "\n  more output");
      await redraw("› Explain this\n• First");
      expect(sendEof).toHaveBeenCalledTimes(3);

      state.screen = "• Completed a new turn\n› ";
      await auto.focus("view");
      await disconnect("");
      expect(sendEof).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["", "  tail of a clipped reply\n"])(
    "never reaches across a user prompt for a reply when the latest bullet is missing (%j)",
    async (continuation) => {
      const { auto, state, sendEof } = await setup({ message: ended });
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const failure = "■ " + ended + "\n──────────\n›\n──────────\n  ? for shortcuts";
      await auto.focus("view");
      state.screen = "• Earlier answer\n› New question\n" + continuation + failure;
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledOnce();

      for (let attempt = 0; attempt < 2; attempt++) {
        now += 60_000;
        await auto.focus("view");
      }
      expect(sendEof).toHaveBeenCalledTimes(3);
      now += 60_000;
      state.screen = "• Even earlier answer\n› New question\n" + continuation + failure;
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps the cooldown and attempt limit when a redraw leaves only an older visible bullet", async () => {
    const { auto, state, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const failure = "■ " + ended + "\n› ";
    const both = "• Older bullet\n• Latest bullet\n" + failure;
    state.screen = both;
    await auto.focus("view");
    state.screen = "• Older bullet\n" + failure;
    now += 59_999;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
    now++;
    await auto.focus("view");
    now += 60_000;
    state.screen = both;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);

    now += 60_000;
    state.screen = "• Older bu\n  llet\n› ";
    await auto.focus("view");
    state.screen = "• Older bullet\n" + failure;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);
  });

  it("cannot reset stream retries by alternating between different replies above a disconnect", async () => {
    const { auto, state, resume } = await setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const disconnect = (answer: string) => {
      state.screen = "• " + answer + "\n■ " + ended + "\n› ";
      return auto.focus("view");
    };
    await disconnect("History one");
    await disconnect("History two");
    expect(resume).toHaveBeenCalledOnce();
    await disconnect("History one");
    await disconnect("History two");
    expect(resume).toHaveBeenCalledOnce();

    for (const answer of ["History one", "History two", "History one", "History two"]) {
      now += 60_000;
      await disconnect(answer);
    }
    expect(resume).toHaveBeenCalledTimes(3);
    await disconnect("New answer");
    expect(resume).toHaveBeenCalledTimes(3);
  });

  it.each(["reply", "stream error"])(
    "keeps exhausted retries blocked when clipped history returns on a %s screen",
    async (screen) => {
      const { auto, state, sendEof, resume } = await setup();
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const clipped = "■ " + ended + "\n› ";
      state.screen = clipped;
      for (let attempt = 0; attempt < 3; attempt++) {
        await auto.focus("view");
        now += 60_000;
      }
      expect(resume).toHaveBeenCalledTimes(3);

      state.screen =
        "• Older answer\n› Question\n" +
        (screen === "reply" ? "• Previous answer\n› " : disconnected(ended).replace("Last reply", "Previous answer"));
      await auto.focus("view");
      state.screen = "• Older answer\n" + clipped;
      await auto.focus("view");
      state.screen = clipped;
      await auto.focus("view");
      expect(sendEof).toHaveBeenCalledTimes(3);

      auto.writeForSession("s1", "\r", vi.fn());
      state.screen = "• New answer\n› ";
      await auto.focus("view");
      state.screen = clipped;
      await auto.focus("view");
      expect(resume).toHaveBeenCalledTimes(4);
    },
  );

  it("resets exhausted retries on a wrapped reply even when the next stream error has no visible history", async () => {
    const { auto, state, sendEof, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (let attempt = 0; attempt < 3; attempt++) {
      await auto.focus("view");
      now += 60_000;
    }
    // Reflowing the same answer is not a new turn.
    auto.writeDesktop("view", "\r", vi.fn(), true);
    state.screen = "• Last\n  reply\n› ";
    await auto.focus("view");
    state.screen = "• La\n  st re\n  ply\n› ";
    await auto.focus("view");
    const clipped = "■ " + ended + "\n› ";
    state.screen = clipped;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);

    state.screen = "• Wrapped reply\n  second line\n› ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);
    state.screen = clipped;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("recognizes a submitted turn whose long reply starts above the bottom 25 rows", async () => {
    const { auto, state, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    state.screen = longReply + "■ " + ended + "\n› ";
    for (let attempt = 0; attempt < 3; attempt++) {
      await auto.focus("view");
      now += 60_000;
    }
    expect(resume).toHaveBeenCalledTimes(3);

    state.screen = state.screen.replace("A long reply", "A new reply");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);

    auto.writeDesktop("view", "\r", vi.fn(), true);
    state.screen = longReply.replace("A long reply", "A completed turn") + "› ";
    await auto.focus("view");
    state.screen = "■ " + ended + "\n› ";
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("keeps exhausted retries blocked across rendering and text changes above the error banner", async () => {
    const { auto, state, sendEof, resume } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (let attempt = 0; attempt < 3; attempt++) {
      await auto.focus("view");
      now += 60_000;
    }
    expect(resume).toHaveBeenCalledTimes(3);

    // A redraw may change wrapping, styling, earlier history or the disconnect wording.
    state.screen = "• Last reply\n› ";
    await auto.focus("view");
    state.screen = disconnected(ended).replace("Last reply", "Last reply\n  42% context left");
    await auto.focus("view");
    state.screen = disconnected(ended).replace("Last reply", "Last reply\n› A different question");
    await auto.focus("view");
    state.screen =
      "• Older answer\n› prompt\n" + disconnected(restore).replace("Last reply", "\x1b[1mLast\x1b[0m\n  reply");
    await auto.focus("view");
    state.screen = "› new user input\n  • quoted bullet\n■ " + ended + "\n› ";
    await auto.focus("view");
    state.screen = "■ " + ended + "\n› ";
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);

    state.screen = disconnected(ended).replace("Last reply", "Another answer");
    await auto.focus("view");
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);
    now += 60_000;
    await auto.focus("view");
    expect(resume).toHaveBeenCalledTimes(3);
  });

  it("does not forget the last answer when the resume screen temporarily omits history", async () => {
    const { auto, state, sendEof } = await setup({ message: ended });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await auto.focus("view");
    now += 60_000;
    state.screen = "■ " + ended + "\n› ";
    await auto.focus("view");
    auto.writeForSession("s1", "\r", vi.fn());
    state.screen = "• Last reply\n› ";
    await auto.focus("view");
    state.screen = disconnected(ended);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(2);
    state.screen = "• A completed turn\n› ";
    await auto.focus("view");
    state.screen = disconnected(ended);
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledTimes(3);
  });

  it("blocks even a synchronous write from another view inside the EOF call", async () => {
    const { auto, state, sendEof, resume } = await setup();
    auto.open("mirror", connection);
    const typed = vi.fn();
    const attempt = vi.fn(() => auto.writeDesktop("mirror", "prompt\r", typed, true));
    sendEof.mockImplementationOnce(async () => {
      state.running = false;
      expect(attempt).toThrow("reconnecting");
      return "sent";
    });
    await auto.focus("view");
    expect(attempt).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    expect(typed).not.toHaveBeenCalled();
  });

  it.each(["shell", "exit hint", "launch", "startup"] as const)(
    "keeps input guarded across owner close during %s and accepts fresh input once Codex returns",
    async (stage) => {
      const { auto, capture, foreground, resume, state } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const wait = vi.fn(() => gate);
      if (stage === "shell") {
        foreground.mockResolvedValueOnce("codex").mockImplementationOnce(async () => {
          await wait();
          return "zsh";
        });
      } else if (stage === "exit hint") {
        capture.mockImplementation(async () => {
          if (state.running) return state.screen;
          await wait();
          return state.exitScreen;
        });
      } else if (stage === "launch") {
        resume.mockImplementationOnce(async () => {
          await wait();
          state.running = true;
          return "sent";
        });
      } else {
        foreground
          .mockResolvedValueOnce("codex")
          .mockResolvedValueOnce("zsh")
          .mockImplementationOnce(async () => {
            await wait();
            return "/opt/bin/codex";
          });
      }
      const pending = auto.focus("view");
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce(), { interval: 5 });
      const desktop = vi.fn();
      const mobile = vi.fn();
      const paste = vi.fn(async () => "busy");
      const send = vi.fn(async () => false);
      expect(auto.preemptProbe("s1")).toBe(false);
      for (const report of terminalReplies) {
        auto.writeDesktop("view", report, desktop, true);
        auto.writeForSession("s1", report, mobile);
      }
      const replies = stage === "startup" ? terminalReplies.length : 0;
      expect(desktop).toHaveBeenCalledTimes(replies);
      expect(mobile).toHaveBeenCalledTimes(replies);
      desktop.mockClear();
      mobile.mockClear();
      await expect(auto.guardAction("s1", paste)).rejects.toThrow("reconnecting");
      await expect(auto.guardAction("s1", send)).rejects.toThrow("reconnecting");
      for (const data of [...userInputPayloads, "\x04", "draft", "\x1b[201~", "\r"]) {
        expect(() => auto.writeDesktop("view", data, desktop, true)).toThrow("reconnecting");
      }
      expect(() => auto.writeForSession("s1", "phone\r", mobile)).toThrow("reconnecting");
      auto.close("view");
      auto.open("reopened", connection);
      await auto.focus("reopened");
      expect(() => auto.writeDesktop("reopened", "early", desktop, true)).toThrow("reconnecting");
      expect(() => auto.writeForSession("s1", "early", mobile)).toThrow("reconnecting");
      expect(auto.isRunning("s1")).toBe(true);
      release();
      await pending;
      expect(auto.isRunning("s1")).toBe(false);
      expect(resume).toHaveBeenCalledExactlyOnceWith("cloud-id", expect.any(AbortSignal), expect.any(Function));
      expect(resume.mock.calls[0][1].aborted).toBe(false);
      expect(desktop).not.toHaveBeenCalled();
      expect(mobile).not.toHaveBeenCalled();
      expect(paste).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      auto.writeDesktop("reopened", "new", desktop, true);
      auto.writeForSession("s1", "new", mobile);
      expect(desktop).toHaveBeenCalledOnce();
      expect(mobile).toHaveBeenCalledOnce();
      await expect(auto.guardAction("s1", paste)).resolves.toBe("busy");
      await expect(auto.guardAction("s1", send)).resolves.toBe(false);
      expect(paste).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each(["automatic", "manual"])("waits through launcher processes during %s reconnect", async (mode) => {
    const { auto, target, foreground } = await setup();
    const launcher = vi
      .fn(async () => "node")
      .mockResolvedValueOnce("env")
      .mockResolvedValueOnce("mise");
    if (mode === "automatic") foreground.mockResolvedValueOnce("codex").mockResolvedValueOnce("zsh");
    foreground.mockImplementation(launcher);
    const pending = mode === "automatic" ? auto.focus("view") : manualStartup(auto, target);
    await vi.waitFor(() => expect(launcher.mock.calls.length).toBeGreaterThanOrEqual(3));

    const reply = vi.fn();
    auto.writeDesktop("view", "\x1b[12;34R", reply, true);
    auto.writeForSession("s1", "\x1b]11;rgb:0/0/0\x07", reply);
    expect(reply).toHaveBeenCalledTimes(2);
    const typed = vi.fn();
    for (const data of ["draft", "\x03", "\x1b[<0;1;2M", "\x1b[12;34Rdraft"]) {
      expect(() => auto.writeDesktop("view", data, typed, true)).toThrow("reconnecting");
    }
    expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("reconnecting");
    await expect(auto.guardAction("s1", typed)).rejects.toThrow("reconnecting");
    expect(typed).not.toHaveBeenCalled();

    launcher.mockResolvedValue("/opt/bin/codex");
    await pending;
    auto.writeDesktop("view", "ready", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it.each([
    ["automatic", "daemon"],
    ["automatic", "tmux"],
    ["manual", "daemon"],
    ["manual", "tmux"],
  ])("rechecks once per input burst after a slow %s %s launch without refocusing", async (mode, transport) => {
    const tmux = transport === "tmux";
    const { auto, target, pane, panes, foreground, state, resume, sendCancel, updateInputError, capture } =
      await setup({ tmux });
    if (tmux) pane.inCopyMode = false;
    const lookup = tmux ? panes : foreground;
    state.running = mode === "automatic";
    resume.mockResolvedValueOnce("sent"); // Enter was delivered, but the shell is still in front.
    vi.useFakeTimers();
    const startup = mode === "automatic" ? auto.focus("view") : manualStartup(auto, target);
    if (mode === "automatic") await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce(), { interval: 5 });
    await vi.advanceTimersByTimeAsync(4_500);
    await startup;
    lookup.mockClear();
    capture.mockClear();
    updateInputError.mockClear();

    const rejected = vi.fn();
    expect(() => auto.writeForSession("s1", "phone\r", rejected)).toThrow("Ctrl+C");
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).toHaveBeenCalledOnce();
    expect(updateInputError).not.toHaveBeenCalled();

    state.running = true;
    lookup.mockClear();
    const action = auto.guardAction("s1", rejected);
    expect(lookup).toHaveBeenCalledOnce();
    expect(() => auto.writeDesktop("view", "draft", rejected, true)).toThrow("Ctrl+C");
    expect(() => auto.writeForSession("s1", "\r", rejected)).toThrow("Ctrl+C");
    await expect(action).rejects.toThrow("Ctrl+C");
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).toHaveBeenCalledOnce();
    expect(updateInputError).toHaveBeenCalledExactlyOnceWith("view", undefined);
    expect(capture).not.toHaveBeenCalled();
    expect(sendCancel).not.toHaveBeenCalled();
    expect(rejected).not.toHaveBeenCalled();
    const fresh = vi.fn();
    auto.writeDesktop("view", "fresh", fresh, true);
    expect(fresh).toHaveBeenCalledOnce();
  });

  it("keeps the lock after a failed input recheck and retries on the next write", async () => {
    const { auto, foreground, updateInputError } = await blockedAtShell();
    foreground.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue("codex");
    const write = vi.fn();
    expect(() => auto.writeDesktop("view", "draft", write, true)).toThrow("Ctrl+C");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(() => auto.writeForSession("s1", "phone", write)).toThrow("Ctrl+C");
    await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined), { interval: 5 });
    expect(foreground).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
  });

  it("blocks late input if the shell stays in front through the startup deadline", async () => {
    const { auto, foreground, resume } = await setup();
    const startup = vi.fn(async () => "/bin/zsh");
    vi.useFakeTimers();
    resume.mockImplementationOnce(async () => {
      foreground.mockImplementation(startup);
      return "sent";
    });
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(startup).toHaveBeenCalled());
    const typed = vi.fn();
    const reply = vi.fn();
    auto.writeForSession("s1", "\x1b[?3u", reply);
    expect(reply).toHaveBeenCalledOnce();
    expect(() => auto.writeDesktop("view", "question\r", typed, true)).toThrow("reconnecting");
    await vi.advanceTimersByTimeAsync(4_500);
    await pending;
    auto.writeForSession("s1", "\x1b[?3u", reply);
    expect(reply).toHaveBeenCalledOnce();
    expect(() => auto.writeDesktop("view", "suffix\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    expect(auto.isRunning(connection.sessionId)).toBe(false);
  });

  it.each(["other process", "close", "dispose"] as const)(
    "keeps mobile input blocked on %s during startup",
    async (event) => {
      const { auto, foreground, resume } = await setup();
      const startup = vi.fn(async () => (event === "other process" ? "vim" : new Promise<string>(() => {})));
      const typed = vi.fn();
      resume.mockImplementationOnce(async () => {
        foreground.mockImplementation(startup);
        return "sent";
      });
      if (event !== "dispose") vi.useFakeTimers();
      const pending = auto.focus("view");
      await vi.waitFor(() => expect(startup).toHaveBeenCalled());
      expect(() => auto.writeForSession("s1", "early", typed)).toThrow("reconnecting");
      if (event === "close") auto.close("view");
      if (event === "dispose") auto.dispose();
      else await vi.advanceTimersByTimeAsync(4_500);
      await pending;
      if (event !== "other process") expect(startup).toHaveBeenCalledOnce();
      expect(() => auto.writeForSession("s1", "question\r", typed)).toThrow(event === "dispose" ? "closed" : "Ctrl+C");
      expect(typed).not.toHaveBeenCalled();
    },
  );

  it.each([
    "missing",
    "conflicting hints",
    "auth change",
    "sign-out",
    "busy",
    "copy_mode",
    "unavailable",
    "failed",
    "throw",
  ] as const)("keeps all session input blocked on %s after EOF", async (failure) => {
    const { auto, state, sendEof, resume, codexHome, capture } = await setup();
    if (failure === "missing") state.exitScreen = "$ ";
    else if (failure === "conflicting hints") state.exitScreen = "Session ID: thread-A\ncodex resume thread-B\n$ ";
    else if (failure === "auth change" || failure === "sign-out") {
      capture.mockImplementation(async () => {
        if (state.running) return state.screen;
        if (failure === "sign-out") await rm(join(codexHome, "auth.json"));
        else await saveAuth(codexHome, auth(jwt(Math.floor(Date.now() / 1000) + 3600, "new")));
        return state.exitScreen;
      });
    } else if (failure === "throw") resume.mockRejectedValueOnce(new Error("backend failed"));
    else resume.mockResolvedValueOnce(failure);

    const typed = vi.fn();
    const paste = vi.fn(async () => "sent");
    await auto.focus("view");
    expect(sendEof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("Ctrl+C");
    expect(capture).toHaveResolvedWith(state.exitScreen);
    expect(resume).toHaveBeenCalledTimes(
      ["missing", "conflicting hints", "auth change", "sign-out"].includes(failure) ? 0 : 1,
    );
    expect(() => auto.writeDesktop("view", "suffix", typed, true)).toThrow("Ctrl+C");
    expect(() => auto.writeDesktop("view", "\r", typed, true)).toThrow("Reconnect");
    await expect(auto.guardAction(connection.sessionId, paste)).rejects.toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  });

  it.each(["daemon", "tmux"])("confirms Codex before releasing a standalone %s manual reconnect", async (transport) => {
    const tmux = transport === "tmux";
    const { auto, target, pane, state, foreground, panes, sendCancel } = await setup({ tmux });
    state.running = false;
    if (tmux) pane.inCopyMode = false;
    const typed = vi.fn();
    const pending = manualStartup(auto, target);
    await vi.waitFor(() => expect(tmux ? panes : foreground).toHaveBeenCalled());
    expect(() => auto.writeDesktop("view", "\x03", typed, true)).toThrow("reconnecting");
    expect(() => auto.writeForSession("s1", "early\r", typed)).toThrow("reconnecting");
    expect(sendCancel).not.toHaveBeenCalled();
    state.running = true;
    await pending;
    auto.writeDesktop("view", "ready", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it.each(["daemon", "tmux"])(
    "keeps a timed-out standalone %s launch locked until Codex appears on refocus",
    async (transport) => {
      const tmux = transport === "tmux";
      const { auto, state, target, pane, sendCancel, updateInputError } = await setup({ tmux });
      state.running = false;
      if (tmux) pane.inCopyMode = false;
      vi.useFakeTimers();
      const startup = manualStartup(auto, target);
      await vi.advanceTimersByTimeAsync(4_500);
      await startup;
      vi.useRealTimers();
      const typed = vi.fn();
      expect(() => auto.writeForSession("s1", "late\r", typed)).toThrow("Ctrl+C");
      await auto.focus("view");
      expect(() => auto.writeDesktop("view", "still at shell\r", typed, true)).toThrow("Ctrl+C");
      state.running = true;
      state.screen = "• Ready\n› ";
      await auto.focus("view");
      expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
      auto.writeDesktop("view", "ready", typed, true);
      expect(typed).toHaveBeenCalledOnce();
      expect(sendCancel).not.toHaveBeenCalled();
    },
  );

  it("updates the targeted cancel callback for a failed manual relaunch on the same pane", async () => {
    const { auto, backend, pane, foreground, sendCancel, updateInputError } = await blockedAtShell(true);
    const cancel = vi.fn(async () => "sent" as const);
    foreground.mockResolvedValue("vim");
    vi.useFakeTimers();
    const pending = manualStartup(auto, { host, backend, pane, sendCancel: cancel });
    await vi.waitFor(() => expect(foreground).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(4_500);
    await pending;
    vi.useRealTimers();
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "late", typed, true)).toThrow("Ctrl+C");
    auto.writeDesktop("view", "\x03", typed, true);
    await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined));
    expect(cancel).toHaveBeenCalledOnce();
    expect(sendCancel).not.toHaveBeenCalled();
    expect(typed).not.toHaveBeenCalled();
  });

  it("keeps the shell locked until a fresh manual startup check sees Codex in the target pane", async () => {
    const { auto, target, pane, foreground, state } = await blockedAtShell();
    const typed = vi.fn();
    const pending = manualStartup(auto, target);
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledWith(pane.paneId, { fresh: true, host }));
    expect(() => auto.writeDesktop("view", "early\r", typed, true)).toThrow("reconnecting");
    state.running = true;
    await pending;
    expect(typed).not.toHaveBeenCalled();
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("allows focus to verify a slow manual relaunch after an uncertain EOF", async () => {
    const { auto, target, state, foreground, sendEof, updateInputError } = await setup({ tmux: true });
    sendEof.mockRejectedValueOnce(new Error("lost EOF acknowledgement"));
    await auto.focus("view");
    const typed = vi.fn();
    expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("Ctrl+C");

    state.running = false;
    foreground.mockClear();
    vi.useFakeTimers();
    const startup = manualStartup(auto, target);
    await vi.waitFor(() => expect(foreground).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(4_500);
    await startup;
    vi.useRealTimers();

    await auto.focus("view");
    expect(() => auto.writeDesktop("view", "still at shell\r", typed, true)).toThrow("Ctrl+C");
    state.running = true;
    state.screen = "• Ready\n› ";
    await auto.focus("view");
    expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(sendEof).toHaveBeenCalledOnce();
  });

  it.each(["daemon", "tmux"])(
    "blocks %s cancellation throughout manual launch and startup until timeout",
    async (transport) => {
      const { auto, target, foreground, resolve, sendCancel, acceptShell } = await blockedAtShell(transport === "tmux");
      resolve.mockClear();
      const typed = vi.fn();
      const send = vi.fn(async () => "sent");
      const checkBlocked = async () => {
        expect(() => auto.writeDesktop("view", "\x03", typed, true)).toThrow("reconnecting");
        expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("reconnecting");
        await expect(auto.guardAction("s1", send)).rejects.toThrow("reconnecting");
        expect(auto.claimManualReconnect("s1")).toBeUndefined();
        await auto.focus("view");
        expect(resolve).not.toHaveBeenCalled();
        expect(sendCancel).not.toHaveBeenCalled();
        expect(typed).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      };
      const release = auto.claimManualReconnect("s1")!;
      const desktopReply = vi.fn();
      const mobileReply = vi.fn();
      const checkReplies = (expected: number) => {
        auto.writeDesktop("view", "\x1b[12;34R", desktopReply, true);
        auto.writeForSession("s1", "\x1b[?3u", mobileReply);
        expect(desktopReply).toHaveBeenCalledTimes(expected);
        expect(mobileReply).toHaveBeenCalledTimes(expected);
      };
      checkReplies(0);
      await checkBlocked();
      vi.useFakeTimers();
      const pending = auto.manualReconnectSent("s1", target).finally(release);
      await vi.waitFor(() => expect(foreground).toHaveBeenCalled());
      checkReplies(1);
      await checkBlocked();
      await vi.advanceTimersByTimeAsync(4_500);
      await pending;
      vi.useRealTimers();
      checkReplies(1);
      expect(() => auto.writeDesktop("view", "draft\r", typed, true)).toThrow("Ctrl+C");
      expect(() => auto.writeForSession("s1", "phone\r", typed)).toThrow("Ctrl+C");
      await expect(auto.guardAction("s1", send)).rejects.toThrow("Ctrl+C");
      expect(typed).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      await acceptShell();
      expect(typed).not.toHaveBeenCalled();
      await expect(auto.guardAction("s1", send)).resolves.toBe("sent");
    },
  );

  it("cancels a stalled manual foreground check on dispose", async () => {
    const { auto, target, foreground } = await blockedAtShell();
    foreground.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    const pending = manualStartup(auto, target);
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledOnce());
    const typed = vi.fn();
    auto.dispose();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(() => auto.writeForSession("s1", "phone", typed)).toThrow("closed");
  });

  it.each([
    ["tmux", "copy_mode"],
    ["tmux", "error"],
    ["daemon", "error"],
  ] as const)("keeps the %s lock on %s until a later targeted Ctrl+C succeeds", async (transport, result) => {
    const { auto, sendCancel, resolve, updateInputError } = await blockedAtShell(transport === "tmux");
    auto.open("mirror", connection);
    const clientWrite = vi.fn();
    const cancel = () => auto.writeDesktop("mirror", "\x03", clientWrite, true);
    if (result === "error") sendCancel.mockRejectedValueOnce(new Error("cancel not confirmed"));
    else sendCancel.mockResolvedValueOnce(result);
    cancel();
    await vi.waitFor(() => expect(auto.preemptProbe("s1")).toBe(true));
    expect(sendCancel).toHaveBeenCalledOnce();
    expect(() => auto.writeForSession("s1", "phone\r", clientWrite)).toThrow("Ctrl+C");
    expect(() => auto.writeDesktop("view", "late\r", clientWrite, true)).toThrow("Ctrl+C");

    let finish!: () => void;
    sendCancel.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve("sent");
        }),
    );
    resolve.mockClear();
    updateInputError.mockClear();
    cancel();
    cancel();
    expect(sendCancel).toHaveBeenCalledTimes(2);
    expect(auto.preemptProbe("s1")).toBe(false);
    await auto.focus("view");
    expect(resolve).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("view", "early\r", clientWrite, true)).toThrow("Ctrl+C");
    await expect(auto.guardAction("s1", clientWrite)).rejects.toThrow("Ctrl+C");
    expect(clientWrite).not.toHaveBeenCalled();
    expect(updateInputError).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(updateInputError).toHaveBeenCalledWith("mirror", undefined));
    expect(auto.preemptProbe("s1")).toBe(true);
    auto.writeDesktop("view", "fresh", clientWrite, true);
    expect(clientWrite).toHaveBeenCalledOnce();
  });

  it("releases the tmux lock without client input when cancellation finds the pane was replaced", async () => {
    const { auto, sendCancel, updateInputError } = await blockedAtShell(true);
    const write = vi.fn();
    sendCancel.mockResolvedValueOnce("replaced");
    auto.writeDesktop("view", "\x03", write, true);
    await vi.waitFor(() => expect(updateInputError).toHaveBeenLastCalledWith("view", undefined));
    expect(sendCancel).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    auto.writeDesktop("view", "fresh", write, true);
    expect(write).toHaveBeenCalledOnce();
  });

  it("preempts a pending focus check when tmux cancellation starts", async () => {
    const { auto, target, foreground, sendCancel, state } = await blockedAtShell(true);
    let confirm!: (command: string) => void;
    foreground.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          confirm = resolve;
        }),
    );
    const probe = auto.focus("view");
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledOnce());

    let finish!: () => void;
    const pending = new Promise<"copy_mode">((resolve) => {
      finish = () => resolve("copy_mode");
    });
    sendCancel.mockReturnValueOnce(pending);
    const typed = vi.fn();
    auto.writeDesktop("view", "\x03", typed, true);
    confirm("codex");
    await probe;
    expect(() => auto.writeDesktop("view", "early", typed, true)).toThrow("Ctrl+C");
    finish();
    await pending;
    expect(() => auto.writeDesktop("view", "still locked", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();

    // A new manual reconnect can run its own startup check after copy mode exits.
    expect(auto.preemptProbe("s1")).toBe(true);
    state.running = true;
    await manualStartup(auto, target);
    auto.writeDesktop("view", "fresh", typed, true);
    expect(typed).toHaveBeenCalledOnce();
  });

  it("ignores a late tmux cancel acknowledgement after disposal", async () => {
    const { auto, sendCancel, updateInputError } = await blockedAtShell(true);
    let finish!: () => void;
    const pending = new Promise<"sent">((resolve) => {
      finish = () => resolve("sent");
    });
    sendCancel.mockReturnValueOnce(pending);
    updateInputError.mockClear();
    auto.writeDesktop("view", "\x03", vi.fn(), true);
    expect(sendCancel).toHaveBeenCalledOnce();
    const [signal] = sendCancel.mock.calls[0];
    expect(signal?.aborted).toBe(false);
    auto.dispose();
    expect(signal?.aborted).toBe(true);
    finish();
    await pending;
    expect(updateInputError).not.toHaveBeenCalled();
  });

  it("keeps the lock across views until a standalone desktop Ctrl+C is delivered", async () => {
    const { auto, sendCancel, acceptShell } = await blockedAtShell();
    auto.close("view");
    auto.open("reopened", connection);
    auto.open("mirror", connection);
    auto.open("unrelated", { ...connection, sessionId: "s2" });
    const typed = vi.fn();
    for (const report of terminalReplies) {
      auto.writeDesktop("reopened", report, typed, true);
      auto.writeForSession("s1", report, typed);
    }
    for (const data of userInputPayloads) {
      expect(() => auto.writeForSession("s1", data, typed)).toThrow("Ctrl+C");
    }
    expect(() => auto.writeDesktop("reopened", "\x03", typed, false)).toThrow("Ctrl+C");
    expect(() => auto.writeDesktop("reopened", "\x03more", typed, true)).toThrow("Ctrl+C");
    expect(sendCancel).not.toHaveBeenCalled();
    expect(() => auto.writeDesktop("reopened", "\r", typed, true)).toThrow("Ctrl+C");
    expect(typed).not.toHaveBeenCalled();
    auto.writeDesktop("unrelated", "ok", typed, true);
    await acceptShell("mirror");
    auto.writeDesktop("reopened", "ok", typed, true);
    expect(typed).toHaveBeenCalledTimes(2);
  });

  it.each(["focus", "manual reconnect"])(
    "replaces the old shell lock on %s once the original tmux pane is gone",
    async (event) => {
      const { auto, target, pane, panes, state, foreground, sendCancel, updateInputError } = await blockedAtShell(true);
      const typed = vi.fn();
      expect(() => auto.writeDesktop("view", "blocked", typed, true)).toThrow("Ctrl+C");
      expect(foreground).toHaveBeenCalledExactlyOnceWith("%1", { fresh: true, host });
      foreground.mockClear();
      pane.paneId = "%2";
      pane.currentCommand = "zsh";
      if (event === "focus") {
        await auto.focus("view");
        expect(foreground).not.toHaveBeenCalled();
      } else {
        const pending = manualStartup(auto, target);
        await vi.waitFor(() => expect(foreground).toHaveBeenCalledWith("%2", { fresh: true, host }));
        expect(() => auto.writeDesktop("view", "\x03", typed, true)).toThrow("reconnecting");
        state.running = true;
        await pending;
      }
      expect(panes).toHaveBeenCalledExactlyOnceWith(host, expect.any(AbortSignal));
      expect(sendCancel).not.toHaveBeenCalled();
      expect(updateInputError).toHaveBeenLastCalledWith("view", undefined);
      auto.writeDesktop("view", "fresh", typed, true);
      expect(typed).toHaveBeenCalledOnce();
    },
  );

  it("unlocks on focus only after checking a fresh Codex foreground, even on a healthy screen", async () => {
    const { auto, state, pane, sendEof, foreground } = await blockedAtShell();
    const typed = vi.fn();
    // The cached listing still says Codex, but the shell owns the foreground.
    await auto.focus("view");
    expect(() => auto.writeDesktop("view", "\r", typed, true)).toThrow("Ctrl+C");
    pane.currentCommand = "zsh";
    state.running = true;
    state.screen = "• A reply\n› ";
    await auto.focus("view");
    expect(foreground).toHaveBeenLastCalledWith(pane.paneId, { fresh: true, host });
    auto.writeDesktop("view", "new message", typed, true);
    expect(typed).toHaveBeenCalledOnce();
    expect(sendEof).toHaveBeenCalledOnce();
  });

  it("cancels the probe and defers automatic and manual reconnects until all guarded actions settle", async () => {
    const { auto, resolve, capture, sendEof, state } = await setup();
    capture.mockImplementationOnce(() => new Promise(() => {}));
    const probe = auto.focus("view");
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = vi.fn(async () => {
      await gate;
      return "sent";
    });
    const action = auto.guardAction("s1", first);
    expect(first).toHaveBeenCalledOnce();
    await probe;
    const failed = auto.guardAction("s1", async () => {
      throw new Error("write refused");
    });
    await expect(failed).rejects.toThrow("write refused");
    expect(auto.claimManualReconnect("s1")).toBeUndefined();
    await auto.focus("view");
    expect(resolve).toHaveBeenCalledOnce();
    expect(sendEof).not.toHaveBeenCalled();
    state.screen = "› draft";
    release();
    await expect(action).resolves.toBe("sent");
    const releaseManual = auto.claimManualReconnect("s1");
    expect(releaseManual).toBeDefined();
    releaseManual?.();
    await auto.focus("view");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(sendEof).not.toHaveBeenCalled();
  });

  it.each(["forgetSession", "dispose"] as const)("aborts the shell wait on %s", async (action) => {
    const { auto, foreground, sendEof, resume } = await setup();
    foreground.mockResolvedValueOnce("codex").mockReturnValueOnce(new Promise(() => {}));
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(foreground).toHaveBeenCalledTimes(2), { interval: 5 });
    if (action === "forgetSession") auto.forgetSession("s1");
    else auto.dispose();
    await pending;
    expect(sendEof).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
  });

  it("cancels pending work on input from another view of the session", async () => {
    const { auto, capture, sendEof } = await setup();
    auto.open("mirror", connection);
    const typed = vi.fn();
    capture.mockImplementationOnce(async () => {
      auto.writeDesktop("mirror", "x", typed, true);
      return disconnected();
    });
    await auto.focus("view");
    expect(typed).toHaveBeenCalledOnce();
    expect(sendEof).not.toHaveBeenCalled();
  });

  it("releases the session on close even when a screen capture is stuck", async () => {
    const { auto, capture, sendEof } = await setup();
    capture.mockImplementationOnce(() => new Promise(() => {}));
    const pending = auto.focus("view");
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    auto.close("view");
    expect(auto.isRunning(connection.sessionId)).toBe(false);
    await pending;
    await auto.focus("view");
    expect(capture).toHaveBeenCalledOnce();
    expect(sendEof).not.toHaveBeenCalled();
  });

  it("silently handles failed probes and releases the session lock", async () => {
    const { auto, resolve, resume } = await setup();
    resolve.mockRejectedValueOnce(new Error("private backend failure"));
    await expect(auto.focus("view")).resolves.toBeUndefined();
    await auto.focus("view");
    expect(resume).toHaveBeenCalledOnce();
  });
});
