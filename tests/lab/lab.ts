// Several real machines on one desk: SSH hosts in containers, each behind a link that can be cut.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { HostRecord } from "../../src/shared/contracts";
import type { RemoteDaemonEngine } from "../../src/main/remote-daemon/remote-daemon-artifacts";
import { RemoteDaemonHosts } from "../../src/main/remote-daemon/remote-daemon-hosts";
import type { SshAskpassService } from "../../src/main/hosts/ssh-askpass";
import { KeychainSshRunner } from "../../src/main/remote";
import { DaemonBackend } from "../../src/main/sessions/DaemonBackend";
import { Link } from "./link";

const exec = promisify(execFile);
export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  done: (value: T) => unknown,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await read();
      if (done(value)) return value;
      last = value;
    } catch (error) {
      last = error instanceof Error ? error.message : error;
    }
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}. Last: ${String(JSON.stringify(last)).slice(0, 2_000)}`);
    await sleep(50);
  }
}

/** "mac" is a virtual Mac: a fresh clone of the image `npm run lab:mac` prepared. */
export type HostKind = "ubuntu" | "alma" | "alpine" | "mac";

/** The hosts to use: those in ELO_LAB_HOSTS, or else `usual`, as far as the test supports them. */
export function askedHosts(supported: HostKind[], usual: HostKind[]): HostKind[] {
  const asked = process.env.ELO_LAB_HOSTS?.split(",") ?? usual;
  return supported.filter((kind) => asked.includes(kind));
}

/** What a host runs on. */
interface Machine {
  username: string;
  run(script: string): Promise<string>;
  /** Where its sshd answers now; it can change on a restart. */
  port(): Promise<number>;
  restart(): Promise<void>;
}

export interface LabHost {
  kind: HostKind;
  link: Link;
  record: HostRecord;
  /** Runs on the host itself, never over the link, so a check does not depend on what it checks. */
  run(script: string): Promise<string>;
  /** Power off and on: every process ends, the disk stays. */
  reboot(): Promise<void>;
}

async function docker(...args: string[]): Promise<string> {
  return (await exec("docker", args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout.trim();
}

/** Prepared once by `npm run lab:mac`, then only ever cloned. */
const macImage = process.env.ELO_LAB_MAC_IMAGE ?? "elo-lab-mac";

async function limactl(...args: string[]): Promise<string> {
  return (await exec("limactl", args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout.trim();
}

const sshd = (forwarding: boolean) => `ssh-keygen -A >/dev/null; mkdir -p /run/sshd; rm -f /run/nologin
exec "$(command -v sshd)" -D -e -o PasswordAuthentication=no -o PermitRootLogin=no -o AllowTcpForwarding=${forwarding ? "yes" : "no"} -o AllowStreamLocalForwarding=${forwarding ? "yes" : "no"} -o MaxStartups=100`;

export class Lab {
  readonly hosts: LabHost[] = [];
  private readonly desktops: Desktop[] = [];
  private readonly macs: string[] = [];
  private constructor(
    readonly root: string,
    readonly name: string,
    private readonly forwarding: boolean,
  ) {}

  get ssh(): string {
    return join(this.root, "ssh");
  }

  get key(): string {
    return join(this.root, "key");
  }

  /** `forwarding: false` is a hardened sshd: no TCP and no unix-socket forwarding. */
  static async open(kinds: HostKind[], { forwarding = true } = {}): Promise<Lab> {
    // Short: it holds ControlMaster and forwarded daemon sockets (104-byte limit).
    const root = mkdtempSync("/tmp/elab-");
    const lab = new Lab(root, `elo-lab-${root.slice(-6).toLowerCase()}`, forwarding);
    try {
      await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", lab.key]);
      // The app accepts new host keys. Keep those of throwaway hosts out of the user's known_hosts.
      const config = join(root, "ssh_config");
      writeFileSync(
        config,
        `Host *\n  UserKnownHostsFile ${root}/known_hosts\n  GlobalKnownHostsFile /dev/null\n  IdentityAgent none\n  IdentitiesOnly yes\n`,
      );
      writeFileSync(lab.ssh, `#!/bin/sh\nexec /usr/bin/ssh -F '${config}' "$@"\n`);
      chmodSync(lab.ssh, 0o700);
      lab.hosts.push(...(await Promise.all(kinds.map((kind, index) => lab.addHost(kind, index)))));
      return lab;
    } catch (error) {
      await lab.close();
      throw error;
    }
  }

  private async container(kind: HostKind, name: string): Promise<Machine> {
    const image = `elo-lab-host:${kind}`;
    await docker("build", "-q", "--target", kind, "-t", image, resolve("tests/lab/hosts"));
    const label = `elo-lab=${this.name}`;
    const ssh = ["-p", "127.0.0.1::22", "--entrypoint", "/bin/bash"];
    await docker(
      "run",
      "-d",
      "--init",
      "--label",
      label,
      "--name",
      name,
      "--memory",
      "1g",
      ...ssh,
      image,
      "-c",
      sshd(this.forwarding),
    );
    return {
      username: "dev",
      run: (script) =>
        docker("exec", "-u", "dev", "-w", "/home/dev", "-e", "HOME=/home/dev", name, "/bin/bash", "-c", script),
      port: async () => Number((await docker("port", name, "22/tcp")).split(":").at(-1)),
      restart: async () => void (await docker("restart", "-t", "1", name)),
    };
  }

  private async virtualMac(name: string): Promise<Machine> {
    this.macs.push(name);
    await limactl("clone", "--tty=false", macImage, name);
    // Lima 2.1.1 opens the window of a virtual Mac on a random thread, and macOS kills it when that is
    // not the main one: about one start in five. A Mac without a display does not boot, so try again.
    const start = async (attempt = 1): Promise<void> => {
      try {
        await limactl("start", "--tty=false", name);
      } catch (error) {
        if (attempt === 5) throw error;
        console.log(`[lab] ${name}: start ${attempt} failed in Lima, trying again`);
        await limactl("stop", "--force", name).catch(() => undefined);
        await start(attempt + 1);
      }
    };
    await start();
    const status = async () =>
      JSON.parse(await limactl("list", "--format", "json", name)) as {
        sshLocalPort: number;
        config: { user: { name: string; home: string } };
      };
    const { config } = await status();
    return {
      username: config.user.name,
      run: (script) => limactl("shell", "--workdir", config.user.home, name, "/bin/bash", "-c", script),
      port: async () => (await status()).sshLocalPort,
      restart: async () => {
        // A tidy shutdown. After a power cut the last seconds of output are gone: the daemon
        // appends them without waiting for the disk.
        await limactl("stop", name);
        await start();
      },
    };
  }

  private async addHost(kind: HostKind, index: number): Promise<LabHost> {
    const name = `${this.name}-${index}-${kind}`;
    const machine = kind === "mac" ? await this.virtualMac(name) : await this.container(kind, name);
    const key = readFileSync(`${this.key}.pub`, "utf8").trim();
    await machine.run(
      `mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '\\n%s\\n' '${key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`,
    );
    const link = await Link.open(await machine.port());
    const record: HostRecord = {
      id: `${kind}-${index}`,
      displayName: `${kind} ${index}`,
      address: "127.0.0.1",
      sshPort: link.port,
      username: machine.username,
      authKind: "ssh-agent",
      privateKeyPath: this.key,
      preferredTransport: "ssh",
      sessionKeeper: "daemon",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    };
    const options = ["BatchMode=yes", "StrictHostKeyChecking=accept-new", "ConnectTimeout=3"].flatMap((o) => ["-o", o]);
    const target = [...options, "-p", String(link.port), "-i", this.key, `${machine.username}@127.0.0.1`, "echo up"];
    const answers = () =>
      until(
        `sshd on ${name}`,
        () => exec(this.ssh, target),
        ({ stdout }) => stdout.includes("up"),
        30_000,
      );
    await answers();
    return {
      kind,
      link,
      record,
      run: machine.run,
      reboot: async () => {
        link.break("cut");
        await machine.restart();
        link.retarget(await machine.port());
        link.heal();
        await answers();
      },
    };
  }

  /** A separate ELO desktop: its own profile, connections and sockets, through the app's own code. */
  desktop(engine: RemoteDaemonEngine, profile = "moshi-hub-lab"): Desktop {
    const dir = join(this.root, String(this.desktops.length));
    mkdirSync(dir, { mode: 0o700 });
    const desktop = new Desktop(this.ssh, dir, engine, profile);
    this.desktops.push(desktop);
    return desktop;
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.desktops.map((desktop) => desktop.close()));
    await Promise.allSettled(this.hosts.map((host) => host.link.close()));
    const left = (await docker("ps", "-aq", "--filter", `label=elo-lab=${this.name}`)).split("\n").filter(Boolean);
    if (left.length) await docker("rm", "-fv", ...left);
    await Promise.allSettled(this.macs.map((name) => limactl("delete", "--force", name)));
    rmSync(this.root, { recursive: true, force: true });
  }
}

export class Desktop {
  readonly runner: KeychainSshRunner;
  readonly remote: RemoteDaemonHosts;
  readonly backend: DaemonBackend;
  readonly reconnects: string[] = [];
  private readonly deployed = new Set<string>();

  constructor(ssh: string, dir: string, engine: RemoteDaemonEngine, profile: string) {
    const askpass = { environmentForHost: async () => ({}) } as unknown as SshAskpassService;
    this.runner = new KeychainSshRunner(askpass, ssh, join(dir, "cm-%C"));
    this.remote = new RemoteDaemonHosts({
      transport: this.runner,
      artifactsDir: resolve(process.env.ELO_LAB_ARTIFACTS ?? "out/remote-daemon"),
      profile,
      localDir: dir,
      localUser: "nobody-here",
      engine,
      hasDaemonSessions: () => false,
      onChange: () => undefined,
      // Until then the app lists no sessions for the host, on purpose.
      onDeployed: (hostId) => this.deployed.add(hostId),
      onReconnected: (hostId) => this.reconnects.push(hostId),
      retryAfterMs: 1_000,
    });
    this.backend = new DaemonBackend({} as never, { remote: this.remote, localUser: "nobody-here" });
  }

  /** Deploys the daemon on first use, as the app does when a host is opened. */
  async ready(host: LabHost, timeoutMs = 120_000): Promise<void> {
    await until(
      `the daemon on ${host.record.id}`,
      async () => {
        await this.backend.listSessions(host.record);
        if (!this.deployed.has(host.record.id)) return false;
        await this.remote.client(host.record).listTerminals({ snapshot: true });
        return true;
      },
      Boolean,
      timeoutMs,
    );
  }

  async session(host: LabHost, name: string): Promise<string> {
    await this.backend.createSession(host.record, { hostId: host.record.id, name });
    return this.backend.terminalId(host.record, name);
  }

  async close(): Promise<void> {
    this.remote.closeAll();
    await this.runner.closeAll();
  }
}
