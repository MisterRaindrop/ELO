import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CHAT_HOST_VERSION, type ChatHostEvent, type ChatHostResults } from "../../chat-host/chat-host-protocol";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteProcessSpawner, SshRouteOwner } from "../providers/ccmux/ssh-runner";
import { JsonLineFramer, MAX_FRAME_BYTES } from "../structured-chat/json-lines";
import { targetSignature } from "./host-binding";

export interface ChatHostCapability {
  available: boolean;
  version?: string;
  nodeVersion?: string;
  reason?: string;
}

export interface ChatHostTransport {
  probeHost(host: HostRecord): Promise<ChatHostCapability>;
  call(hostId: string, method: string, params: unknown): Promise<unknown>;
  subscribe(hostId: string, onEvent: (event: ChatHostEvent) => void, onReconnect?: () => void): () => void;
  invalidate(hostId: string): void;
  close(): void;
}

// Non-interactive SSH on macOS usually omits Homebrew from PATH. Use the
// same lookup for deployment and the socket client.
export const remoteNodePath = `PATH="$PATH:$HOME/.local/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin"
export PATH`;

// Only this disposable socket client belongs to SSH. The daemon has a separate
// session and no inherited descriptors. Never unlink an apparently stale socket
// here: deciding who owns the listener is the daemon's job.
const bridge = String.raw`
const { connect } = require("node:net");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const home = process.env.HOME + "/.moshi/";
const entry = home + "bin/elo-chat-host.mjs";
const [major, minor] = process.versions.node.split(".").map(Number);
const fail = reason => process.stdout.write(JSON.stringify({ bridgeError: reason, nodeVersion: process.version }) + "\n", () => process.exit(1));
if (major < 22 || major === 22 && minor < 5) return fail("Node.js >= 22.5 required");
let started = false;
const deadline = Date.now() + 6000;
function attach() {
  const socket = connect(home + "chat-host/chat-host.sock");
  socket.once("error", error => {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code) || Date.now() >= deadline) return fail("Chat host socket unavailable");
    if (!started) {
      if (!existsSync(entry)) return fail("elo-chat-host.mjs is not installed");
      started = true;
      const needsFlag = (major === 22 && minor < 13) || (major === 23 && minor < 4);
      const args = needsFlag ? ["--experimental-sqlite", entry] : [entry];
      const daemon = spawn(process.execPath, args, { detached: true, stdio: "ignore", cwd: process.env.HOME });
      daemon.on("error", () => fail("Cannot start elo-chat-host"));
      daemon.unref();
    }
    setTimeout(attach, 100);
  });
  socket.once("connect", () => {
    socket.removeAllListeners("error");
    socket.on("error", () => process.exit(1));
    socket.on("close", () => process.exit());
    process.stdout.write(JSON.stringify({ bridgeReady: true, nodeVersion: process.version }) + "\n");
    process.stdin.pipe(socket).pipe(process.stdout);
  });
}
process.stdout.on("error", () => process.exit());
process.stdin.on("end", () => process.exit());
attach();
`;
const argv = ["sh", "-c", `${remoteNodePath}
command -v node >/dev/null 2>&1 || { echo '{"bridgeError":"Node.js >= 22.5 required"}'; exit 1; }
exec node -e "$1"`, "elo-chat-client", "(function(){\n" + bridge + "\n})()"];

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

class Channel {
  private readonly abort = new AbortController();
  private readonly pending = new Map<string, Pending>();
  private child?: ChildProcessWithoutNullStreams;
  private route?: SshRouteOwner;
  private readonly ready: Promise<void>;
  nodeVersion?: string;

  constructor(
    spawner: RemoteProcessSpawner, host: HostRecord, private readonly disconnected: () => void,
    private readonly event?: (frame: ChatHostEvent) => void,
  ) {
    const signal = this.abort.signal;
    this.ready = spawner.spawnStream(host, argv, {
      signal,
      onRoute: (owner) => {
        this.route = owner;
        owner.signal?.addEventListener("abort", () => this.end(), { once: true, signal });
        if (owner.signal?.aborted) this.end();
      },
    }).then((child) => {
      child.on("error", () => this.end());
      child.stdin.on("error", () => this.end());
      child.stdout.on("error", () => this.end());
      child.stderr.on("error", () => this.end()).resume();
      if (signal.aborted) { child.stdin.end(); return; }
      this.child = child;
      const lines = new JsonLineFramer((line) => {
        if (signal.aborted || line.kind === "malformed") return; // Login banners.
        if (line.kind === "oversized") return this.end(new Error("Chat host frame too large"));
        this.receive(line.value);
      });
      child.stdout.on("data", (chunk) => lines.push(chunk));
      child.stdout.once("end", () => { lines.end(); this.end(); });
      child.once("close", () => this.end());
    }).catch(() => this.end());
  }

  request(method: string, params: unknown, timeout = 60_000): Promise<unknown> {
    if (this.abort.signal.aborted) return Promise.reject(new Error("Chat host disconnected"));
    const id = randomUUID();
    const wire = JSON.stringify({ id, method, params }) + "\n";
    if (Buffer.byteLength(wire) > MAX_FRAME_BYTES || this.pending.size >= 128) {
      return Promise.reject(new Error("Chat host request limit exceeded"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.route?.reportStall();
        this.end(new Error("Chat host timed out"));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      void this.ready.then(() => {
        if (this.pending.has(id)) this.child?.stdin.write(wire);
      }).catch(() => this.end());
    });
  }

  private receive(frame: Record<string, unknown>) {
    if (frame.bridgeReady || frame.bridgeError) {
      if (typeof frame.nodeVersion === "string") this.nodeVersion = frame.nodeVersion;
      if (typeof frame.bridgeError === "string") this.end(new Error(frame.bridgeError));
      return;
    }
    const pending = typeof frame.id === "string" && this.pending.get(frame.id);
    if (!pending) {
      const data = frame.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      if (frame.event === "chat.summary" ||
          (frame.event === "chat.patch" && "head" in data && data.head && typeof data.head === "object") ||
          (frame.event === "chat.prompt" && "prompt" in data && data.prompt) ||
          (frame.event === "chat.turn_end" && "lastTurn" in data && data.lastTurn)) this.event?.(frame as ChatHostEvent);
      return;
    }
    this.pending.delete(String(frame.id));
    clearTimeout(pending.timer);
    if (frame.ok !== true) {
      const error = frame.error;
      const message = error && typeof error === "object" && "message" in error ? error.message : error;
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      pending.reject(Object.assign(new Error(typeof message === "string" ? message : "Chat host request failed"), { code }));
    } else pending.resolve(frame.result);
  }

  end(error = new Error("Chat host disconnected")) {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.child?.stdin.end();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.disconnected();
  }
}

interface HostLink {
  host: HostRecord;
  rpc?: Channel;
  probe?: { expires: number; result: Promise<ChatHostCapability>; available?: boolean };
  subscriptions: Set<() => void>;
}

/** KeychainSshRunner resolves a new direct or Uplink lease on every spawn.
 * Only subscriptions reconnect automatically. Replaying a lost send/create
 * response could execute the user's message a second time. */
export class RemoteChatTransport implements ChatHostTransport {
  private readonly links = new Map<string, HostLink>();
  private closed = false;

  constructor(private readonly spawner: RemoteProcessSpawner, private readonly ttlMs = 30_000) {}

  probeHost(host: HostRecord): Promise<ChatHostCapability> {
    if (this.closed || host.id === "local") return Promise.resolve({ available: false });
    if (this.links.has(host.id) && targetSignature(this.links.get(host.id)!.host) !== targetSignature(host)) {
      this.invalidate(host.id);
    }
    const link: HostLink = this.links.get(host.id) ?? { host, subscriptions: new Set() };
    this.links.set(host.id, link);
    if (link.probe && link.probe.expires > Date.now()) return link.probe.result;
    const rpc = this.channel(link);
    const result = rpc.request("ping", {}, 12_000).then((response) => {
      const ping = response as ChatHostResults["ping"] | undefined;
      const available = ping?.version === CHAT_HOST_VERSION;
      return { available, version: ping?.version, nodeVersion: ping?.nodeVersion ?? rpc.nodeVersion,
        ...(!available ? { reason: "Unsupported elo-chat-host version" } : {}) };
    }, (error: Error) => ({ available: false, nodeVersion: rpc.nodeVersion, reason: error.message }));
    link.probe = { result, expires: Date.now() + this.ttlMs };
    void result.then(({ available }) => {
      if (link.probe?.result !== result) return;
      link.probe.available = available;
      if (available && link.rpc !== rpc) link.probe = undefined;
    });
    return result;
  }

  private channel(link: HostLink) {
    return link.rpc ??= new Channel(this.spawner, link.host, () => {
      link.rpc = undefined;
      if (link.probe?.available) link.probe = undefined;
    });
  }

  async call(hostId: string, method: string, params: unknown = {}): Promise<unknown> {
    const link = this.links.get(hostId);
    if (!link) throw new Error("Chat host disconnected");
    // Native compaction can wait for a turn to finish for three minutes after the initial RPC.
    return this.channel(link).request(method, params, method === "compact" ? 250_000 : undefined);
  }

  subscribe(hostId: string, onEvent: (event: ChatHostEvent) => void, onReconnect?: () => void) {
    const link = this.links.get(hostId);
    if (!link) throw new Error("Chat host disconnected");
    let channel: Channel | undefined;
    let retry: NodeJS.Timeout | undefined;
    let failures = 0;
    let reconnect = false;
    const open = () => {
      const stream = new Channel(this.spawner, link.host, () => {
        if (!link.subscriptions.has(stop)) return;
        reconnect = true;
        retry = setTimeout(open, Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)));
        retry.unref?.();
      }, onEvent);
      channel = stream;
      void stream.request("subscribe", {}, 15_000).then(() => {
        if (stream !== channel || !link.subscriptions.has(stop)) return;
        failures = 0;
        if (reconnect) {
          link.probe = undefined;
          onReconnect?.();
        }
      }).catch(() => stream.end());
    };
    const stop = () => {
      link.subscriptions.delete(stop);
      clearTimeout(retry);
      channel?.end();
    };
    link.subscriptions.add(stop);
    open();
    return stop;
  }

  invalidate(hostId: string) {
    const link = this.links.get(hostId);
    if (!link) return;
    this.links.delete(hostId);
    for (const stop of link.subscriptions) stop();
    link.rpc?.end();
  }

  close() {
    this.closed = true;
    for (const id of this.links.keys()) this.invalidate(id);
  }
}
