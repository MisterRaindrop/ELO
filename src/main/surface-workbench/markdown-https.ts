import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import os from "node:os";

// Only unicast public destinations. Exclude special-use, translation and
// documentation prefixes as well as the addresses of the desktop itself.
const special = new BlockList();
for (const subnet of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [address, prefix] = subnet.split("/");
  special.addSubnet(address, Number(prefix), isIP(address) === 6 ? "ipv6" : "ipv4");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string, local: BlockList): boolean {
  const version = isIP(address);
  if (!version || address.includes("%") || (version === 6 && !globalV6.check(address, "ipv6"))) return false;
  const family = version === 6 ? "ipv6" : "ipv4";
  return !special.check(address, family) && !local.check(address, family);
}

async function resolvePublic(url: URL, signal: AbortSignal): Promise<string> {
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Expected credential-free HTTPS image URL");
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (/(\.|^)(localhost|local|internal)\.?$/iu.test(hostname)) throw new Error("Blocked image host");
  const literal = isIP(hostname);
  const addresses = literal ? [{ address: hostname }] : await dns.lookup(hostname, { all: true });
  signal.throwIfAborted();
  const local = new BlockList();
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const { address } of entries ?? []) {
      const ip = address.split("%")[0];
      local.addAddress(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
    }
  }
  if (!addresses.length || addresses.some(item => !publicAddress(item.address, local))) throw new Error("Blocked image address");
  return addresses[0].address;
}

function request(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // Keep the original hostname for TLS verification and Host, but never resolve
    // it a second time. Do not use the Electron session, cookies or a pooled socket.
    https.get(url, {
      agent: false, signal, family: isIP(address), rejectUnauthorized: true,
      lookup: (_host, _options, done) => done(null, address, isIP(address)),
      headers: { Accept: "image/*", "Accept-Encoding": "identity" },
    }, resolve).once("error", reject);
  });
}

async function download(url: URL, limit: number, signal: AbortSignal) {
  for (let hop = 0; hop <= 3; hop++) {
    const address = await resolvePublic(url, signal);
    const response = await request(url, address, signal);
    try {
      const { location, "content-type": contentType, "content-length": length, "content-encoding": encoding } = response.headers;
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && location) {
        url = new URL(location, url);
        continue;
      }
      if (response.statusCode !== 200 || !contentType || (encoding && encoding !== "identity")) {
        throw new Error("Invalid image response");
      }
      const mime = contentType.split(";")[0].trim().toLowerCase();
      if (!mime.startsWith("image/")) throw new Error("Invalid image MIME type");
      if (length && Number(length) > limit) throw new Error("Image too large");
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of response) {
        size += part.length;
        if (size > limit) throw new Error("Image too large");
        parts.push(part);
      }
      return { bytes: Buffer.concat(parts, size), mime, resolvedPath: url.href };
    } finally {
      response.destroy();
    }
  }
  throw new Error("Too many image redirects");
}

export async function readHttpsImage(src: string, limit: number, parent?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  signal.throwIfAborted();
  // dns.lookup itself is not cancellable. Bound the whole operation and recheck
  // the signal after lookup so a late answer cannot start a request.
  return new Promise<Awaited<ReturnType<typeof download>>>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void download(new URL(src), limit, signal).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
