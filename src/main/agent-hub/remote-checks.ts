import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { remotePathPreamble } from "../remote-environment";
import { waitWithSignal } from "../wait-with-signal";

/** Start owned work with a cancellable deadline. For a shared operation
 * (such as a relay reconnect), cancel only the caller's wait. */
export async function withTimeout<T>(
  work: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number, parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error("远程检查超时")), ms);
  try {
    if (typeof work === "function") {
      signal.throwIfAborted();
      return await waitWithSignal(work(signal), signal);
    }
    return await waitWithSignal(work, signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function forEachHost<T>(hosts: readonly T[], run: (host: T) => Promise<void>): Promise<void> {
  const queue = hosts.values();
  await Promise.all(Array.from({ length: Math.min(hosts.length, 4) }, async () => {
    for (const host of queue) await run(host);
  }));
}

// Ask the actual proxy for tools/list. A stdio ping or tools/list may succeed from the shim's offline cache.
const checkScript = `${remotePathPreamble}
exec python3 -I -c '
import json,socket,sys
with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(4)
    sock.connect(sys.argv[1])
    stream=sock.makefile("rb")
    def send(frame):
        sock.sendall((json.dumps(dict(v=1, **frame))+"\\n").encode())
    def receive():
        return json.loads(stream.readline(2097153))
    send(dict(kind="subscribe",profile=sys.argv[2]))
    ready=receive()
    if ready["kind"]!="ready" or ready["profile"]!=sys.argv[2]: sys.exit(1)
    send(dict(kind="rpc",id="diag",payload=dict(jsonrpc="2.0",id=1,method="tools/list")))
    while True:
        frame=receive()
        if frame["kind"]=="tools_changed": continue
        if frame["kind"]!="rpc_result" or frame["id"]!="diag": sys.exit(1)
        tools=frame["payload"]["result"]["tools"]
        if not isinstance(tools,list): sys.exit(1)
        print(len(tools))
        break
' "$1" "$2"`;

export async function checkRelayTools(runner: RemoteCommandRunner, host: HostRecord, socket: string, profile: string) {
  const start = performance.now();
  const result = await withTimeout(signal => runner.run(host, ["sh", "-c", checkScript, "moshi-check-relay", socket, profile],
    { timeoutMs: 5_000, signal }), 5_500);
  if (result.exitCode !== 0 || !/^\d+$/u.test(result.stdout.trim())) {
    throw new Error("无法通过远端代理读取工具列表，请检查中继连接和远端 Python 3。");
  }
  return { latencyMs: Math.round(performance.now() - start), toolCount: Number(result.stdout.trim()) };
}
