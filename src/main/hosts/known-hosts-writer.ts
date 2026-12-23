import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isSyntheticUplinkAddress, isValidUplinkHostId, UPLINK_SYNTHETIC_HOST_SUFFIX } from "../../shared/uplink/contracts";

interface Target {
  uplinkHostId: string;
  sshPort: number;
  username: string;
  sshPath?: string;
  knownHostsPath?: string;
  directAddress?: string;
}

export function isDirectAddress(address: string) {
  return address.length <= 253 && !isSyntheticUplinkAddress(address) &&
    (Boolean(isIP(address)) || address.split(".").every((part) => /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/iu.test(part)));
}

function destination(target: Target) {
  const synthetic = syntheticAddress(target.uplinkHostId);
  if (target.directAddress === undefined) return synthetic;
  if (!isDirectAddress(target.directAddress)) throw new Error("Invalid direct SSH address");
  return target.directAddress;
}

export function syntheticAddress(id: string) {
  if (!isValidUplinkHostId(id)) throw new Error("Invalid Uplink host ID");
  return id + UPLINK_SYNTHETIC_HOST_SUFFIX;
}

export async function resolveKnownHostsPath(target: Target) {
  const { sshPath = "/usr/bin/ssh", sshPort, username, knownHostsPath } = target;
  if (knownHostsPath) return knownHostsPath;
  const host = destination(target);
  const config = await new Promise<string>((resolve) => {
    const child = execFile(sshPath, ["-G", "-p", String(sshPort), "-l", username, "--", host],
      { encoding: "utf8", timeout: 5000 }, (err, stdout) => resolve(err ? "" : stdout));
    child.stdin?.end();
  });
  // OpenSSH expands ~ and prints paths containing spaces without quotes.
  // Stop at the next absolute path, not the first space in the file name.
  const file = /^userknownhostsfile[ \t]+(?:"([^"\r\n]+)"|(.+?)(?=[ \t]+(?:\/|~\/|%d\/)|$))/imu.exec(config);
  const raw = file?.[1] ?? file?.[2];
  if (!raw) return join(homedir(), ".ssh", "known_hosts");
  const expanded = raw.replace(/^~\//u, () => homedir() + "/")
    .replace(/%[dhnpr%]/gu, (s) => {
      switch (s) {
        case "%d": return homedir();
        case "%p": return String(sshPort);
        case "%r": return username;
        case "%%": return "%";
        default: return host;
      }
    });
  if (!isAbsolute(expanded) || expanded === "/dev/null" || /%[a-z]|\$\{/iu.test(expanded)) {
    throw new Error("Unsupported SSH UserKnownHostsFile");
  }
  return expanded;
}

export function parseHostKey(line: string) {
  const parts = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\x00-\x1f\x7f]*)?$/u.exec(line);
  if (!parts) throw new Error("Invalid Uplink SSH host key");
  const [, type, key] = parts;
  const bytes = Buffer.from(key, "base64");
  let offset = 0;
  function field() {
    if (offset + 4 > bytes.length) throw new Error("Invalid Uplink SSH host key blob");
    const size = bytes.readUInt32BE(offset);
    offset += 4;
    if (!size || offset + size > bytes.length) throw new Error("Invalid Uplink SSH host key blob");
    const value = bytes.subarray(offset, offset + size);
    offset += size;
    return value;
  }
  if (bytes.toString("base64") !== key || field().toString() !== type) {
    throw new Error("Invalid Uplink SSH host key blob");
  }
  const first = field();
  let valid: boolean;
  if (type === "ssh-ed25519") valid = first.length === 32;
  else if (type === "ssh-rsa") {
    const modulus = field();
    valid = first.length <= 8 && first[0] < 128 && modulus.length >= 128 && modulus[0] < 128;
  } else {
    const point = field();
    const length = { nistp256: 65, nistp384: 97, nistp521: 133 }[first.toString()];
    valid = type === "ecdsa-sha2-" + first.toString() && point.length === length && point[0] === 4;
  }
  if (!valid || offset !== bytes.length) {
    throw new Error("Invalid Uplink SSH host key blob");
  }
  return type + " " + key;
}

function matchesHost(value: string, host: string) {
  if (value.toLowerCase() === host.toLowerCase()) return true;
  const hash = /^\|1\|([^|]+)\|([^|]+)$/u.exec(value);
  if (!hash) return false;
  const salt = Buffer.from(hash[1], "base64");
  return [host, host.toLowerCase()].some((name) => createHmac("sha1", salt).update(name).digest("base64") === hash[2]);
}

const marker = " elo-uplink";

function lookupName(target: Target) {
  const address = destination(target);
  return target.sshPort === 22 ? address : `[${address}]:${target.sshPort}`;
}

async function checkedFile(file: string) {
  const stat = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || Number(stat.uid) !== process.getuid?.())) {
    throw new Error("Unsafe SSH known_hosts file");
  }
  return stat;
}

/** Migrate pre-roster 1.5A bindings using only entries pinned by the attestation writer. */
export async function readUplinkKnownHosts(target: Target): Promise<string[]> {
  const name = lookupName(target);
  const file = await resolveKnownHostsPath(target);
  if (!await checkedFile(file)) return [];
  const source = await readFile(file, "latin1");
  const keys = new Set<string>();
  for (const line of source.split(/\r?\n/u)) {
    const [names, type, key] = line.trim().split(/\s+/u);
    if (line.endsWith(marker) && names.split(",").some((s) => matchesHost(s, name))) {
      keys.add(parseHostKey(type + " " + key));
    }
  }
  return [...keys];
}
// Keep aliases, directives (especially @revoked), comments and unrelated bytes intact.
function replaceEntries(source: string, host: string, keys: string[], direct: boolean) {
  const kept = source.split(/(?<=\n)/u).map((line) => {
    const match = /^([ \t]*)([^#@\s]\S*)[ \t]+/u.exec(line);
    if (!match || (!keys.length && !line.trimEnd().endsWith(marker))) return line;
    const aliases = match[2].split(",");
    const names = aliases.filter((s) => !matchesHost(s, host));
    if (direct && names.length !== aliases.length && !line.trimEnd().endsWith(marker)) {
      const [, type, key] = line.trim().split(/\s+/u);
      if (!keys.includes(type + " " + key)) throw new Error("Conflicting direct SSH host key");
      return line;
    }
    return names.length ? match[1] + names.join(",") + line.slice(match[1].length + match[2].length) : "";
  }).join("");
  if (!keys.length) return kept;
  return kept + (kept && !kept.endsWith("\n") ? "\n" : "") +
    keys.map((key) => host + " " + key + marker + "\n").join("");
}

let writing = Promise.resolve();
async function update(target: Target, keys: string[], commit?: () => Promise<void>) {
  const { sshPort } = target;
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) throw new Error("Invalid SSH port");
  const host = lookupName(target);
  const file = await resolveKnownHostsPath(target);
  const before = await checkedFile(file);
  const source = before ? await readFile(file, "latin1") : "";
  const contents = replaceEntries(source, host, keys, target.directAddress !== undefined);
  if (source === contents && (!keys.length || (Number(before?.mode) & 0o777) === 0o600)) return commit?.();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, contents, { flag: "wx", mode: 0o600, flush: true, encoding: "latin1" });
    const current = await checkedFile(file);
    if (current?.ino !== before?.ino || current?.ctimeNs !== before?.ctimeNs) {
      throw new Error("SSH known_hosts changed during update");
    }
    await rename(tmp, file);
    if (commit) {
      // A duplicate HostRecord or stale binding must not leave a new LAN pin.
      // Never undo a concurrent external edit to the user's known_hosts.
      const installed = await checkedFile(file);
      try {
        await commit();
      } catch (error) {
        if (before) await writeFile(tmp, source, { flag: "wx", mode: 0o600, flush: true, encoding: "latin1" });
        const latest = await checkedFile(file);
        if (latest && latest.ino === installed?.ino && latest.ctimeNs === installed.ctimeNs) {
          if (before) await rename(tmp, file);
          else await rm(file);
        }
        throw error;
      }
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

function serialize(target: Target, keys: string[], commit?: () => Promise<void>) {
  const result = writing.then(() => update(target, keys, commit));
  writing = result.catch(() => {});
  return result;
}

/** Only call for keys authenticated by the ticket MAC or the pinned owner's roster signature. */
export async function writeVerifiedKnownHosts(target: Target, sshHostKeys: readonly string[], commit?: () => Promise<void>) {
  if (!sshHostKeys.length) throw new Error("No attested SSH host keys");
  return serialize(target, [...new Set(sshHostKeys.map(parseHostKey))], commit);
}

export function removeUplinkKnownHosts(target: Target) {
  return serialize(target, []);
}
