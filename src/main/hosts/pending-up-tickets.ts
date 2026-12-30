import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { UplinkUpTicketSummary } from "../../shared/uplink/contracts";
import { normalizeRelayBaseUrl } from "../../shared/uplink/pairing-uri";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const port = z.int().min(1).max(65535);
const secret = z.string().regex(/^[\w-]{43}$/u).refine((s) => Buffer.from(s, "base64url").toString("base64url") === s);
const pending = z.object({
  summary: z.object({
    ticketId: z.uuid(), tokenHash: digest, spaceId: z.string(), relayUrl: z.string(),
    autoSshKey: z.boolean(), withCore: z.boolean().optional(), command: z.string(),
    stage: z.enum(["waiting-remote", "discovered", "verified", "relay-online", "ssh-ready", "failed"]),
    createdAt: z.iso.datetime(), registrationExpiresAt: z.iso.datetime(),
    uplinkHostId: z.string().optional(), localHostId: z.string().optional(),
    hostname: z.string().optional(), lastError: z.string().optional(),
  }) satisfies z.ZodType<UplinkUpTicketSummary>,
  clientId: z.string().min(1), fingerprint: digest.optional(), attestSecret: secret.optional(),
  initialClientPub: z.string(), initialSshPub: z.string().optional(), sshPort: port.optional(),
  ownerPub: z.string().optional(), rootEpoch: z.int().positive().optional(),
  bindingRevision: z.int().positive().optional(),
  restoreAutoConnect: z.boolean().optional(),
}).refine((t) => t.bindingRevision === undefined ? !!t.attestSecret : !!t.summary.localHostId);
export type PendingUpTicket = z.infer<typeof pending>;

async function atomicWrite(path: string, value: string) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, value, { flag: "wx", mode: 0o600, flush: true });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

// Only Main writes a profile. Serialize reads as well as the whole read-modify-rename.
// registrationExpiresAt limits *registration*, never discovery after sleep.
export class PendingUpTickets {
  private readonly path: string;
  private queue = Promise.resolve();

  constructor(private readonly directory: string) {
    this.path = join(directory, "pending-up-tickets.json");
  }

  private run<T>(fn: (tickets: PendingUpTicket[]) => T, write = false) {
    const result = this.queue.then(async () => {
      const data = await readFile(this.path, "utf8").catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return "[]";
      });
      let tickets: PendingUpTicket[];
      try {
        tickets = z.array(pending).parse(JSON.parse(data));
      } catch {
        // JSON syntax errors can echo the offending command or secret.
        throw new Error("Invalid pending-up-tickets.json");
      }
      const result = fn(tickets);
      if (write) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await atomicWrite(this.path, JSON.stringify(tickets) + "\n");
      }
      return result;
    });
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  list() { return this.run((tickets) => tickets); }

  save(ticket: PendingUpTicket, create = false) {
    return this.run((tickets) => {
      const index = tickets.findIndex((t) => t.summary.ticketId === ticket.summary.ticketId);
      // A delayed poll cannot resurrect a cancelled ticket.
      if (create !== (index === -1)) throw new Error("Duplicate or inactive Uplink ticket");
      tickets[create ? tickets.length : index] = pending.parse(ticket);
    }, true);
  }

  remove(ticketId: string) {
    return this.run((tickets) => {
      const index = tickets.findIndex((t) => t.summary.ticketId === ticketId);
      if (index === -1) throw new Error("Unknown Uplink ticket");
      return tickets.splice(index, 1)[0];
    }, true);
  }
}

export interface UpAttestation {
  spaceId: string;
  tokenHash: string;
  noisePubKey: string;
  initialClientPub: string;
  initialSshPub?: string;
  sshUser: string;
  sshLoopbackPort: number;
  sshHostKeys: readonly string[];
}

export function computeUpAttestationMac(attestSecret: string, input: UpAttestation): string {
  const mac = createHmac("sha256", Buffer.from(secret.parse(attestSecret), "base64url"));
  mac.update("elo-uplink-attest/v1\0");
  const u32 = (n: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(n);
    mac.update(bytes);
  };
  const lp = (bytes: Buffer) => {
    u32(bytes.length);
    mac.update(bytes);
  };
  for (const s of [input.spaceId, input.tokenHash, input.noisePubKey, input.initialClientPub,
    input.initialSshPub ?? "", input.sshUser]) lp(Buffer.from(s));
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(port.parse(input.sshLoopbackPort));
  mac.update(bytes);
  // Rust str ordering is lexicographic on UTF-8, not JS UTF-16 code units.
  const keys = input.sshHostKeys.map((key) => Buffer.from(key)).sort(Buffer.compare);
  u32(keys.length);
  for (const key of keys) lp(key);
  return mac.digest("hex");
}

export function verifyUpAttestationMac(attestSecret: string, input: UpAttestation, received: string): boolean {
  if (!digest.safeParse(received).success || !secret.safeParse(attestSecret).success) return false;
  const expected = computeUpAttestationMac(attestSecret, input);
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(received, "hex"));
}

function keygen(args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile("/usr/bin/ssh-keygen", args, { timeout: 10_000, encoding: "utf8" }, (error, stdout) =>
      error ? reject(new Error("Cannot create or read the profile Uplink Ed25519 key")) : resolve(stdout.trim()));
    child.stdin?.end();
  });
}

export async function ensureUpSshKey(dataDirectory: string) {
  const dir = join(dataDirectory, "uplink-ssh");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const folder = await lstat(dir);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077)) {
    throw new Error("Unsafe Uplink SSH directory");
  }
  const privateKeyPath = join(dir, "id_ed25519");
  const info = await lstat(privateKeyPath).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    const tmp = await mkdtemp(join(dir, "new-"));
    try {
      const file = join(tmp, "key");
      await keygen(["-q", "-t", "ed25519", "-C", "", "-N", "", "-f", file]);
      // Publish once, without replacing a concurrent winner's identity.
      await link(file, privateKeyPath).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    return lstat(privateKeyPath);
  });
  if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error("Unsafe Uplink SSH private key");
  await chmod(privateKeyPath, 0o600);
  const [type, key] = (await keygen(["-y", "-P", "", "-f", privateKeyPath])).split(/\s+/u);
  if (type !== "ssh-ed25519" || !key) throw new Error("Expected an Ed25519 Uplink SSH key");
  const publicKey = type + " " + key;
  await atomicWrite(privateKeyPath + ".pub", publicKey + "\n");
  return { privateKeyPath, publicKey };
}

export interface UpTicket {
  v: 1;
  space_id: string;
  relay_url: string;
  join_token: string;
  attest_secret: string;
  initial_client_pub: string;
  initial_ssh_pub?: string;
  fingerprint?: string;
  auto_ssh_key: boolean;
  owner_pub?: string;
  root_epoch?: number;
}

export type UpOneLinerArchives = {
  x64?: string;
  arm64?: string;
  darwinX64?: string;
  darwinArm64?: string;
};

export function buildUpOneLiner(ticket: UpTicket, archives: UpOneLinerArchives,
  options: { customCaCertPath?: string; sshPort?: number; withCore?: boolean } = {}) {
  const relay = normalizeRelayBaseUrl(ticket.relay_url);
  if (!relay || relay !== ticket.relay_url) throw new Error("Invalid Uplink relay URL");
  const encoded = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const ca = options.customCaCertPath;
  if (ca && /[\0\r\n]/u.test(ca)) throw new Error("Invalid remote CA path");
  const curl = ticket.fingerprint ? "curl -fsSLk" : "curl -fsSL" + (ca ? " --cacert " + quote(ca) : "");
  const args = (options.withCore ? " --with-core" : "") +
    (options.sshPort === undefined ? "" : " --ssh-port " + port.parse(options.sshPort)) +
    (ca && !ticket.fingerprint ? " --ca-cert " + quote(ca) : "");
  const { darwinArm64, darwinX64, x64, arm64 } = archives;
  if ([darwinArm64, darwinX64, x64, arm64].every((hash) => hash === undefined)) {
    throw new Error("Missing Uplink archives");
  }
  const cases: string[] = [];
  if (darwinArm64 !== undefined) cases.push(`Darwin:arm64) h=${digest.parse(darwinArm64)};;`);
  if (darwinX64 !== undefined) cases.push(`Darwin:x86_64) h=${digest.parse(darwinX64)};;`);
  // Never let an unbundled Mac match a Linux architecture.
  cases.push('Darwin:*) echo "Unsupported or unbundled macOS target: Darwin/$(uname -m)" >&2; exit 1;;');
  if (x64 !== undefined) cases.push(`*:x86_64) h=${digest.parse(x64)};;`);
  if (arm64 !== undefined) cases.push(`*:aarch64|*:arm64) h=${digest.parse(arm64)};;`);
  cases.push('*) echo "Unsupported target: $(uname -s)/$(uname -m)" >&2; exit 1;;');
  const dispatch = `case "$(uname -s):$(uname -m)" in ${cases.join(" ")} esac`;
  // A subshell keeps the caller's working directory, traps and shell options intact.
  // Only run the executable from the checked archive in a new private directory.
  return `(${dispatch}; ` +
    `d=$(mktemp -d "$HOME/.uplink.XXXXXXXX") || exit 1; trap 'rm -rf "$d"' EXIT; ` +
    `${curl} ${quote(relay + "/dl/")}$h -o "$d/a" && ` +
    `(cd "$d" && echo "$h  a" | if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi && tar xzf a elo-uplink) && ` +
    `printf '%s\\n' '${encoded}' | "$d/elo-uplink" up --stdin${args} && ` +
    `case :$PATH: in *:"$HOME/.local/bin":*) ;; *) echo "$HOME/.moshi/uplink/current/elo-uplink";; esac)`;
}
