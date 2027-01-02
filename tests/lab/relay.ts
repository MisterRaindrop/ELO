// The real Go relay, with a breakable link on each side of it.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { MobileRelayInput } from "../../src/shared/mobile-settings";
import { Link } from "./link";

const exec = promisify(execFile);

async function relayBinary(): Promise<string> {
  const binary = resolve(process.env.MOSHI_RELAY_LIVE_BINARY ?? ".lab/moshi-relay");
  if (!existsSync(binary)) {
    await mkdir(resolve(".lab"), { recursive: true });
    await exec("go", ["build", "-trimpath", "-o", binary, "."], { cwd: resolve("services/moshi-relay") });
  }
  return binary;
}

export class Relay {
  private constructor(
    private readonly child: ChildProcess,
    readonly log: string[],
    /** What the desktop app is told in its phone settings. */
    readonly settings: MobileRelayInput,
    readonly desktopLink: Link,
    readonly phoneLink: Link,
  ) {}

  static async open(root: string): Promise<Relay> {
    const serverId = "elo-lab-mac";
    const serverSecret = randomBytes(24).toString("hex");
    const directory = join(root, "relay");
    const tls = join(directory, "tls");
    await mkdir(directory, { recursive: true });
    const config = join(directory, "relay.yaml");
    await writeFile(
      config,
      JSON.stringify({
        listen_addr: "127.0.0.1:0",
        tls: { mode: "self-signed", public_ips: ["127.0.0.1"], cert_dir: tls, min_version: "1.3" },
        // A cut link makes both ends reconnect over and over; the default limit is for strangers.
        limits: { ip_rate_limit_per_min: 6_000 },
        servers: [
          {
            server_id: serverId,
            server_secret_hash: `sha256:${createHash("sha256").update(serverSecret).digest("hex")}`,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const log: string[] = [];
    const child = spawn(await relayBinary(), ["-config", config], { stdio: ["ignore", "ignore", "pipe"] });
    const port = await new Promise<number>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`The relay did not listen: ${log.join("\n")}`)), 10_000);
      child.once("exit", () => fail(new Error(`The relay exited: ${log.join("\n")}`)));
      createInterface({ input: child.stderr! }).on("line", (line) => {
        log.push(line);
        const listening = /listening on 127\.0\.0\.1:(\d+)$/u.exec(line)?.[1];
        if (!listening) return;
        clearTimeout(timer);
        done(Number(listening));
      });
    });
    const [desktopLink, phoneLink] = await Promise.all([Link.open(port), Link.open(port)]);
    const fingerprint = (await readFile(join(tls, "fingerprint.txt"), "utf8")).trim();
    return new Relay(
      child,
      log,
      { enabled: true, url: `wss://127.0.0.1:${desktopLink.port}/ws`, serverId, fingerprint, serverSecret },
      desktopLink,
      phoneLink,
    );
  }

  /** The same pairing, reached over the phone's own link. */
  forPhone(invitation: string): string {
    const url = new URL(invitation);
    const relay = new URL(url.searchParams.get("relay")!);
    relay.port = String(this.phoneLink.port);
    url.searchParams.set("relay", relay.href);
    return url.href;
  }

  async close(): Promise<void> {
    await Promise.all([this.desktopLink.close(), this.phoneLink.close()]);
    this.child.kill();
  }
}
