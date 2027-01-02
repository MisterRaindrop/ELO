/*
 * A read-only Claude run loads none of Claude Code's settings files, so that a rule in them such as
 * `Bash(*)` cannot approve a write. People also keep their gateway's address and key in the `env` of
 * that same file. Those names alone are read here and handed to the run as environment variables.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";

/** Where requests go, how they sign in and what the gateway calls its models. None of these grants a permission. */
const CONNECTION_VARIABLE = /^(?:ANTHROPIC_[A-Z_]+|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_SKIP_(?:BEDROCK|VERTEX|FOUNDRY)_AUTH|AWS_(?:REGION|PROFILE|BEARER_TOKEN_BEDROCK)|CLOUD_ML_REGION)$/u;
const MAX_SETTINGS_BYTES = 1024 * 1024;
const REMOTE_READ_TIMEOUT_MS = 15_000;
/** Separates the file from whatever the remote login shell prints. */
const START = "\u001e";

/** The connection variables in the text of a Claude Code settings file. */
export function claudeConnectionEnv(settings: string | undefined): Record<string, string> {
  let env: unknown;
  try {
    env = (JSON.parse(settings ?? "") as { env?: unknown } | null)?.env;
  } catch {
    return {}; // Claude Code ignores a file it cannot parse, too.
  }
  if (!env || typeof env !== "object" || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env).flatMap(([name, value]) =>
    CONNECTION_VARIABLE.test(name) && ["string", "number", "boolean"].includes(typeof value) && !String(value).includes("\0")
      ? [[name, String(value)]] : []));
}

/** Reads the user's settings file, in the profile that `env` selects. A repository's own settings are not trusted with this. */
export async function localClaudeConnectionEnv(env: Record<string, string | undefined>): Promise<Record<string, string>> {
  const directory = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  return claudeConnectionEnv(await readFile(join(directory, "settings.json"), "utf8").catch(() => undefined));
}

/** The same file on a remote host. A host that cannot be reached is reported by the run itself. */
export async function remoteClaudeConnectionEnv(
  remote: RemoteProcessSpawner, host: HostRecord, signal?: AbortSignal,
): Promise<Record<string, string>> {
  const script = `printf '\\036'; exec cat -- "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" 2>/dev/null`;
  const child = await remote.spawnStream(host, ["bash", "-lc", script]).catch(() => undefined);
  if (!child) return {};
  const limit = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(REMOTE_READ_TIMEOUT_MS)]);
  const output = await new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (): void => { child.kill(); resolve(""); };
    if (limit.aborted) return stop();
    limit.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_SETTINGS_BYTES) stop();
    });
    child.once("error", stop);
    child.once("close", () => {
      limit.removeEventListener("abort", stop);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
  signal?.throwIfAborted();
  const start = output.indexOf(START);
  return claudeConnectionEnv(start < 0 ? undefined : output.slice(start + 1));
}
