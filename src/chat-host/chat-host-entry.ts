import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ChatHostServer } from "./chat-host-server";

const help = `Usage: node elo-chat-host.mjs [options]
  --data-dir <path>  State directory (ELO_CHAT_HOST_DIR, default ~/.moshi/chat-host)
  --socket <path>    Unix socket (ELO_CHAT_HOST_SOCKET, default <data-dir>/chat-host.sock)
  --root <path>      Allow this absolute workspace root (repeatable)
  --help, -h         Print this help

Requires Node.js >= 22.5 with node:sqlite (use --experimental-sqlite before Node 22.13).
Reading existing Claude and Codex transcripts uses python3.
With --root, ~/.moshi/worktrees is also allowed. Idle stopping is disabled by default.`;

async function main() {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      socket: { type: "string" },
      root: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (values.root?.some((root) => !isAbsolute(root))) throw new Error("--root requires an absolute path");
  const dataDir = resolve(values["data-dir"] || process.env.ELO_CHAT_HOST_DIR || join(homedir(), ".moshi", "chat-host"));
  const socketPath = resolve(values.socket || process.env.ELO_CHAT_HOST_SOCKET || join(dataDir, "chat-host.sock"));
  // Restrict the socket during bind, then preserve the caller's umask for agent subprocesses.
  const mask = process.umask(0o077);
  const host = await ChatHostServer.open({ dataDir, socketPath, roots: values.root }).finally(() => process.umask(mask));
  const shutdown = () => { void host.close().catch(fail); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function fail(error: unknown) {
  console.error("[elo-chat-host]", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

void main().catch(fail);
