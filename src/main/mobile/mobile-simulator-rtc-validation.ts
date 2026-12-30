import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export const MAX_CANDIDATES = 64;
const fingerprint = /^sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/iu;
const iceFragment = /^[a-zA-Z0-9+/]{4,256}$/u;

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("RTC 信令无效");
}

// Use prefixes from the live interface table, including after an ICE restart.
// Never pass hostnames, scoped addresses, v4-mapped v6 or tunnel addresses to ICE.
const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.64.0.0", 10],
  ["168.63.129.16", 32], ["192.0.0.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) reserved.addSubnet(address, prefix);
reserved.addSubnet("2001::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addAddress("fd00:ec2::254", "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const lan = new BlockList();
lan.addSubnet("10.0.0.0", 8);
lan.addSubnet("172.16.0.0", 12);
lan.addSubnet("192.168.0.0", 16);
lan.addSubnet("fc00::", 7, "ipv6");

function ipv4Number(address: string): number {
  return address.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
}

export function allowedCandidateAddress(address: string, local = false): boolean {
  const version = isIP(address);
  if (!version || address.includes("%")) return false;
  const family = version === 6 ? "ipv6" : "ipv4";
  if (reserved.check(address, family)) return false;
  if (version === 6 && !globalV6.check(address, family) && !/^f[cd]/iu.test(address)) return false;
  if (!lan.check(address, family)) return true;
  return Object.values(networkInterfaces()).flat().some((iface) => {
    if (!iface?.cidr || iface.internal || isIP(iface.address) !== version || !lan.check(iface.address, family)) return false;
    const prefix = Number(iface.cidr.split("/")[1]);
    const minPrefix = version === 6 ? 7 : iface.address.startsWith("10.") ? 8 : iface.address.startsWith("172.") ? 12 : 16;
    if (!Number.isInteger(prefix) || prefix < minPrefix || prefix > (version === 4 ? 32 : 128)) return false;
    const subnet = new BlockList();
    subnet.addSubnet(iface.address, prefix, family);
    if (!subnet.check(address, family)) return false;
    if (!local) {
      const self = new BlockList();
      self.addAddress(iface.address, family);
      if (self.check(address, family)) return false;
    }
    if (version === 4 && prefix <= 30) {
      const size = 2 ** (32 - prefix), offset = ipv4Number(address) % size;
      if (offset === 0 || offset === size - 1) return false;
    }
    return true;
  });
}

function port(value: string): boolean {
  return /^[1-9]\d{0,4}$/u.test(value) && Number(value) <= 65535;
}

export interface RtcCandidate {
  candidate: string;
  ufrag: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
}

export function validateCandidate(value: unknown, ufrag: string, local = false): RtcCandidate {
  check(value && typeof value === "object" && !Array.isArray(value));
  const { candidate, ufrag: supplied, usernameFragment, sdpMid, sdpMLineIndex } = value as Record<string, unknown>;
  check((supplied ?? usernameFragment) === ufrag && (usernameFragment === undefined || usernameFragment === ufrag));
  check(sdpMid === undefined || (typeof sdpMid === "string" && /^[a-zA-Z0-9_-]{1,32}$/u.test(sdpMid)));
  check(sdpMLineIndex === undefined || sdpMLineIndex === 0 || sdpMLineIndex === 1);
  check(typeof candidate === "string" && candidate.length <= 1024 && /^[ -~]+$/u.test(candidate));
  const line = candidate.replace(/^a=/u, "");
  const [foundation, component, protocol, priority, host, socketPort, typ, kind, ...extensions] = line.split(" ");
  check(/^candidate:[a-zA-Z0-9+/]{1,32}$/u.test(foundation) && component === "1" && protocol?.toLowerCase() === "udp");
  check(/^[1-9]\d{0,9}$/u.test(priority) && Number(priority) <= 0xffffffff && port(socketPort));
  check(typ === "typ" && ["host", "srflx", "prflx", "relay"].includes(kind) && allowedCandidateAddress(host, local));
  const seen = new Set<string>();
  for (let index = 0; index < extensions.length; index += 2) {
    const key = extensions[index], data = extensions[index + 1];
    check(!seen.has(key) && data);
    seen.add(key);
    if (key === "ufrag") check(data === ufrag);
    else if (key === "raddr") check(data === "0.0.0.0" || data === "::" || allowedCandidateAddress(data, local));
    else if (key === "rport") check(data === "0" || port(data));
    else check(["generation", "network-id", "network-cost"].includes(key) && /^\d{1,10}$/u.test(data));
  }
  return { candidate: line, ufrag, sdpMid, sdpMLineIndex };
}

export interface RtcDescription {
  fingerprint: string;
  ufrag: string;
  candidateCount: number;
}

interface Section {
  kind?: string;
  fingerprint?: string;
  ufrag?: string;
  password?: string;
  setup?: string;
  sctpPort?: string;
  candidates: string[];
}

// Require one bundled transport identity, whether the attributes are session-
// or media-level. Inline candidates must pass the same policy as trickle ICE.
export function validateDescription(sdp: unknown, offer: boolean): RtcDescription {
  check(typeof sdp === "string" && sdp.length <= 64 * 1024 && sdp.startsWith("v=0"));
  const lines = sdp.replace(/\r?\n$/u, "").split(/\r?\n/u);
  check(lines[0] === "v=0" && lines.length <= 1024);
  const session: Section = { candidates: [] };
  let section = session;
  const media: Section[] = [];
  for (const line of lines) {
    check(/^[a-z]=[!-~][ -~]*$/u.test(line) && !/(?:turns?|stuns?):|disableEncryption|^k=/iu.test(line));
    if (line.startsWith("m=")) {
      const [kind, number, protocol, ...payloads] = line.slice(2).split(" ");
      check(port(number) && media.length < 2 && !media.some((m) => m.kind === kind));
      if (kind === "video") {
        check(protocol === "UDP/TLS/RTP/SAVPF" && payloads.length && payloads.every((v) => /^\d{1,3}$/u.test(v) && Number(v) <= 127));
      } else {
        check(kind === "application" && protocol === "UDP/DTLS/SCTP" && payloads.length === 1 && payloads[0] === "webrtc-datachannel");
      }
      section = { kind, candidates: [] };
      media.push(section);
    } else if (line.startsWith("c=") || line.startsWith("a=rtcp:")) {
      const match = /^(?:c=|a=rtcp:\d+ )IN IP([46]) (\S+)$/u.exec(line);
      if (!match && /^a=rtcp:\d+$/u.test(line)) continue;
      check(match && isIP(match[2]) === Number(match[1]) &&
        (match[2] === "0.0.0.0" || match[2] === "::" || allowedCandidateAddress(match[2], offer)));
    } else if (line.startsWith("a=")) {
      const attr = /^a=([a-zA-Z0-9_-]+)(?::(.+))?$/u.exec(line);
      check(attr);
      const [, name, data] = attr;
      switch (name.toLowerCase()) {
        case "fingerprint": {
          const match = fingerprint.exec(data);
          check(match && !section.fingerprint);
          section.fingerprint = match[1].toUpperCase();
          break;
        }
        case "ice-ufrag":
          check(data && iceFragment.test(data) && !section.ufrag);
          section.ufrag = data;
          break;
        case "ice-pwd":
          check(/^[a-zA-Z0-9+/]{22,256}$/u.test(data) && !section.password);
          section.password = data;
          break;
        case "setup":
          check(!section.setup && (offer ? data === "actpass" : data === "active" || data === "passive"));
          section.setup = data;
          break;
        case "sctp-port":
          check(section.kind === "application" && port(data) && !section.sctpPort);
          section.sctpPort = data;
          break;
        case "candidate":
          check(section !== session);
          section.candidates.push(line);
          break;
        case "dtls": case "dtls-version":
          check(data === "1.2" || data === "1.3");
          break;
        case "crypto": case "key-mgmt": case "remote-candidates": case "ice-mismatch": case "connection":
          check(false);
      }
    }
  }
  check(media.length === 2 && media.some((m) => m.sctpPort));
  const identity = { ...session };
  let candidateCount = 0;
  for (const m of media) {
    for (const field of ["fingerprint", "ufrag", "password", "setup"] as const) {
      const value = m[field] ?? session[field];
      check(value && (!identity[field] || value === identity[field]));
      identity[field] = value;
    }
    for (const candidate of m.candidates) {
      check(++candidateCount <= MAX_CANDIDATES);
      validateCandidate({ candidate, ufrag: identity.ufrag }, identity.ufrag!, offer);
    }
  }
  return { fingerprint: identity.fingerprint!, ufrag: identity.ufrag!, candidateCount };
}
