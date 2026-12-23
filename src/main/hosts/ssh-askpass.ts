import { once } from "node:events";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import type { HostRecord } from "../../shared/contracts";
import type { KeychainService } from "./keychain-service";

const helperName = "moshi-ephemeral-askpass";
type AuthHost = Pick<HostRecord, "authKind" | "authRef">;
type Dispose = () => Promise<void>;

// mobile-bootstrap still passes only the original environment object. Keep the
// disposer out of the enumerable SSH environment and out of process.env.
const legacyDisposers = new WeakMap<NodeJS.ProcessEnv, Dispose>();

export function askpassDisposerForEnvironment(env?: NodeJS.ProcessEnv): Dispose | undefined {
  return env && legacyDisposers.get(env);
}

function developmentHelper(): string {
  const node = process.execPath.replaceAll("'", "'\\''");
  return `#!/bin/sh
export ELECTRON_RUN_AS_NODE=1
exec '${node}' -e '
const socket = require("node:net").connect(process.env.MOSHI_EPHEMERAL_ASKPASS_SOCK);
socket.setTimeout(2000, () => socket.destroy(new Error()));
socket.on("error", () => { process.exitCode = 1; });
socket.pipe(process.stdout, { end: false });
socket.once("end", () => process.stdout.write("\\n"));
'
`;
}

export class SshAskpassService {
  constructor(
    private readonly keychain: Pick<KeychainService, "getSecret">,
    readonly helperPath: string,
    private readonly daemonPath?: string,
  ) {}

  async environmentForHost(host: AuthHost): Promise<Record<string, string>> {
    const { env, dispose } = await this.acquireForHost(host);
    legacyDisposers.set(env, dispose);
    return env;
  }

  async acquireForHost(
    host: AuthHost,
    { maxReads = 4, ttlMs = 45_000 }: { maxReads?: number; ttlMs?: number } = {},
  ): Promise<{ env: Record<string, string>; dispose: Dispose }> {
    if (!host.authRef || (host.authKind !== "password" && host.authKind !== "private-key")) {
      return { env: {}, dispose: async () => {} };
    }
    if (!Number.isSafeInteger(maxReads) || maxReads < 1 || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_147_483_647) {
      throw new RangeError("Invalid SSH askpass read limit or lifetime");
    }
    const secret = await this.keychain.getSecret(host.authRef);
    if (!secret) throw new Error("The saved SSH credential is missing from macOS Keychain");
    const daemon = await this.findDaemon();
    // The packaged binary lives on an executable volume. A development script
    // belongs in the user runtime bin directory, even on systems with /tmp noexec.
    const runtime = daemon ? tmpdir() : dirname(resolve(this.helperPath));
    if (!daemon) await mkdir(runtime, { recursive: true, mode: 0o700 });
    const prefix = "moshi-ap-";
    const fits = (dir: string) => Buffer.byteLength(join(dir, prefix + "XXXXXX", "sock")) < 104;
    const parent = fits(runtime) ? runtime : fits(tmpdir()) ? tmpdir() : "/tmp";
    const dir = await mkdtemp(join(parent, prefix));
    let helperDir = dir;
    const endpoint = join(dir, "sock");
    const bytes = Buffer.from(secret);
    const clients = new Set<Socket>();
    const server = createServer();
    let timer: NodeJS.Timeout | undefined;
    let cleanup: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      cleanup ??= (async () => {
        clearTimeout(timer);
        if (server.listening) server.close();
        for (const client of clients) client.destroy();
        bytes.fill(0);
        await Promise.all([...new Set([dir, helperDir])].map((path) => rm(path, { recursive: true, force: true })));
      })();
      return cleanup;
    };
    const release = () => { void dispose().catch(() => undefined); };
    try {
      if (!daemon && parent !== runtime) helperDir = await mkdtemp(join(runtime, prefix));
      const helper = join(helperDir, helperName);
      if (daemon) await symlink(resolve(daemon), helper);
      else await writeFile(helper, developmentHelper(), { mode: 0o700, flag: "wx" });

      let remaining = maxReads;
      server.on("connection", (client) => {
        if (cleanup || remaining === 0) return client.destroy();
        clients.add(client);
        client.on("error", () => client.destroy());
        client.once("close", () => {
          clients.delete(client);
          if (remaining === 0 && clients.size === 0) release();
        });
        // Count before writing so concurrent ProxyJump helpers cannot exceed the cap.
        if (--remaining === 0) server.close();
        client.setTimeout(2_000, () => client.destroy());
        client.end(bytes, () => client.destroy());
      });
      server.listen(endpoint);
      await once(server, "listening");
      server.on("error", release);
      server.unref();
      await chmod(endpoint, 0o600);
      timer = setTimeout(release, ttlMs);
      timer.unref();
      return {
        env: {
          DISPLAY: "moshi-hub:0",
          SSH_ASKPASS: helper,
          SSH_ASKPASS_REQUIRE: "force",
          MOSHI_EPHEMERAL_ASKPASS_SOCK: endpoint,
        },
        dispose,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  private async findDaemon(): Promise<string | undefined> {
    if (this.daemonPath) return this.daemonPath;
    if (["moshi-daemon", helperName].includes(basename(this.helperPath))) return this.helperPath;
    if (!process.resourcesPath) return;
    const bundled = join(process.resourcesPath, "bin", "moshi-daemon");
    return access(bundled, constants.X_OK).then(() => bundled, () => undefined);
  }
}
