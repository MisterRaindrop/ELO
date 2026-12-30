import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { localTranscriptUnavailable, readAgentTranscript } from "./agent-transcript-reader";

const execute = promisify(execFile);
const sid = "765e20c8-286c-40a0-960f-6c062dd1cd91";
const unavailable = { available: false, reason: "云端会话无本地记录 / Cloud sessions do not have local transcript files" };

describe("local transcript eligibility", () => {
  it.each(["codex", "agy", "unknown"] as const)("returns unavailable before a host read for %s cloud metadata", (provider) => {
    expect(localTranscriptUnavailable({ cloud: { provider } })).toEqual(unavailable);
    expect(localTranscriptUnavailable({})).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("host transcript reader", () => {
  it.each([
    { agent: "codex", cli: "node /bin/codex.js", flag: "--cloud", resume: `resume --cloud ${sid}` },
    { agent: "antigravity", cli: "/bin/agy", flag: "--remote-agent", resume: `--remote-agent --conversation=${sid}` },
  ])("never associates $flag with a matching local record, cached hint or hook", async ({ agent, cli, flag, resume }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "elo-cloud-transcript-")));
    try {
      const path = agent === "codex"
        ? join(root, ".codex", "sessions", `rollout-test-${sid}.jsonl`)
        : join(root, ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "logs", "transcript_full.jsonl");
      await mkdir(dirname(path), { recursive: true });
      const record = { type: "session_meta", timestamp: new Date().toISOString(), payload: { id: sid, cwd: root } };
      await writeFile(path, JSON.stringify(record) + "\n");
      // Simulate two panes in the same directory, with one fresh local record.
      await mkdir(join(root, "proc/self/fd"), { recursive: true });
      for (const pid of ["101", "201"]) {
        await mkdir(join(root, "proc", pid));
        await symlink(root, join(root, "proc", pid, "cwd"));
      }
      await writeFile(join(root, "ps"), `#!/bin/sh
if [ "$1" = "-A" ]; then
  printf '%s\\n' "100 1 00:05 zsh" "101 100 00:05 $CLI $FLAGS" "200 1 00:05 zsh" "201 200 00:05 $CLI"
else
  printf '%s\\n' "00:05 $CLI $FLAGS"
fi
`, { mode: 0o700 });
      const read = async (flags: string, hint?: unknown, pane = "100") => {
        const { stdout } = await execute("python3", [
          "-I", "-B", "-c", readAgentTranscript, "pane-1", pane, JSON.stringify({ tail: 524288 }),
          ...(hint ? [JSON.stringify(hint)] : []),
        ], { env: {
          PATH: `${root}:${process.env.PATH}`, HOME: root, MOSHI_PROC_ROOT: join(root, "proc"), CLI: cli, FLAGS: flags,
        } });
        return JSON.parse(stdout);
      };

      const local = await read("");
      expect(local).toMatchObject({ available: true, agent, agentSessionID: sid, byProcess: true });
      expect(await read(flag)).toEqual(unavailable);
      expect(await read(flag, local.found)).toEqual(unavailable);
      expect(await read(resume)).toEqual(unavailable);
      expect(await read(flag, undefined, "200")).toMatchObject({ available: true, agent, agentSessionID: sid });

      await mkdir(join(root, ".moshi/state"), { recursive: true });
      await writeFile(join(root, ".moshi/state/pane-1.transcript.json"), JSON.stringify({
        panePid: 100, agent, payload: { session_id: sid, transcript_path: path },
      }));
      expect(await read("")).toMatchObject({ available: true, byProcess: false });
      expect(await read(flag)).toEqual(unavailable);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
