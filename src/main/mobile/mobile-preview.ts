import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { connect as connectTCP, isIPv6 } from "node:net";
import { dirname } from "node:path";
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import type { HostRecord } from "../../shared/contracts";
import { sameBoundTarget, type UplinkBoundTarget, type UplinkLease } from "../../shared/uplink/contracts";
import { askpassDisposerForEnvironment } from "../hosts/ssh-askpass";
import { uplinkForHost, type UplinkRouteResolver } from "../providers/ccmux/keychain-ssh-runner";

interface PreviewTarget {
  host: HostRecord;
  environment?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
  dispose?: () => Promise<void>;
}

function targetDisposer(target: PreviewTarget) {
  return target.dispose ?? askpassDisposerForEnvironment(target.env ?? target.environment);
}

function normalizeTargetHost(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.length > 253 || value.startsWith("-") || /[^A-Za-z0-9._:%\[\]-]/u.test(value)) {
    throw new Error("无效的预览目标主机");
  }
  const bracketed = value.startsWith("[") && value.endsWith("]");
  const name = bracketed ? value.slice(1, -1) : value;
  if ((bracketed || /[:%\[\]]/u.test(name)) && !isIPv6(name)) throw new Error("无效的预览目标主机");
  return ["localhost", "0.0.0.0"].includes(name.toLowerCase()) ? "127.0.0.1" : name;
}

export interface PreviewLease {
  id: string; owner: string; hostID: string; port: number; ipv6: boolean; touchedAt: number;
  targetHost?: string;
  target?: UplinkBoundTarget;
  binding?: Pick<UplinkLease, "bindingId" | "bindingRevision">;
}
interface Channel {
  lease: PreviewLease; socket: Duplex; chunks: { seq: number; data: Buffer }[];
  sequence: number; discarded: number; bytes: number; closed: boolean; wake?: () => void; polling: boolean;
  inputSequence: number; inputHash?: string; inputReceipt?: Promise<{ written: boolean }>;
  dispose?: () => Promise<void>;
}
export class MobilePreview {
  private leases = new Map<string, PreviewLease>();
  private channels = new Map<string, Channel>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private resolve: (hostID: string) => Promise<PreviewTarget>,
    private now = Date.now, private dial = previewConnection,
    private uplinkRouteResolver?: UplinkRouteResolver) {}
  async open(owner: string, input: Record<string, unknown>) {
    this.sweep();
    const port = input.port;
    if (typeof input.hostID !== "string" || typeof port !== "number" || !Number.isInteger(port) ||
        (port < 1024 && port !== 80 && port !== 443) || port > 65535 || port === 48847) {
      throw new Error("请选择主机，并输入 80、443 或 1024–65535 的网页服务端口");
    }
    if (input.ipv6 !== undefined && typeof input.ipv6 !== "boolean") throw new Error("无效的预览地址");
    const targetHost = normalizeTargetHost(input.targetHost);
    if ([...this.leases.values()].filter((l) => l.owner === owner).length >= 3) throw new Error("最多同时打开三个预览");
    const lease: PreviewLease = { id: randomUUID(), owner, hostID: input.hostID, port, ipv6: input.ipv6 === true, targetHost, touchedAt: this.now() };
    this.leases.set(lease.id, lease);
    try {
      const target = await this.resolve(input.hostID);
      // Opening only validates the host. Each channel acquires its own credentials.
      await targetDisposer(target)?.();
      if (this.leases.get(lease.id) !== lease) throw new Error("预览已关闭");
      const { username, address, sshPort } = target.host;
      lease.target = { username, address, sshPort };
    } catch (error) { this.removeLease(lease); throw error; }
    if (!this.timer) { this.timer = setInterval(() => this.sweep(), 10_000); this.timer.unref(); }
    return { leaseID: lease.id, port, ...(targetHost === undefined ? {} : { targetHost }) };
  }
  async connection(owner: string, input: Record<string, unknown>) {
    const lease = this.owned(owner, input.leaseID);
    const target = await this.resolve(lease.hostID);
    const dispose = targetDisposer(target);
    try {
      if (this.leases.get(lease.id) !== lease) throw new Error("预览已关闭");
      if (!lease.target || !sameBoundTarget(lease.target, target.host)) throw new Error("预览主机已变更，请重新打开");
      const uplink = uplinkForHost(target.host, await this.uplinkRouteResolver?.(target.host));
      if (uplink?.controlPath && uplink.controlPath !== "none") {
        await mkdir(dirname(uplink.controlPath), { mode: 0o700, recursive: true });
      }
      return this.attachChannel(lease, target, dispose, uplink);
    } catch (error) {
      await dispose?.();
      throw error;
    }
  }
  private attachChannel(lease: PreviewLease, target: PreviewTarget, dispose?: () => Promise<void>, uplink?: UplinkLease) {
    if (this.leases.get(lease.id) !== lease) throw new Error("预览已关闭");
    if (uplink) {
      const { bindingId, bindingRevision } = uplink;
      if (lease.binding && (lease.binding.bindingId !== bindingId || lease.binding.bindingRevision !== bindingRevision)) {
        throw new Error("预览主机已变更，请重新打开");
      }
      lease.binding = { bindingId, bindingRevision };
    }
    const channels = [...this.channels].filter(([, c]) => c.lease === lease);
    if (channels.filter(([, c]) => !c.closed).length >= 16) throw new Error("预览连接过多，请刷新页面");
    // Keep finished responses available for their final poll, but bound the
    // number of unread finished channels by evicting the oldest under pressure.
    if (channels.length >= 16) {
      const oldestClosed = channels.find(([, c]) => c.closed);
      if (oldestClosed) this.removeChannel(...oldestClosed);
    }
    const env = target.env ?? target.environment;
    const socket = this.dial(target.host, lease.port, uplink ? { ...env, ...uplink.sshEnvOverrides } : env,
      lease.ipv6, uplink, lease.targetHost);
    const id = randomUUID();
    const channel: Channel = { lease, socket, dispose, chunks: [], sequence: 0, discarded: 0, bytes: 0, closed: false, polling: false, inputSequence: 0 };
    this.channels.set(id, channel);
    socket.on("data", (data: Buffer) => {
      channel.chunks.push({ seq: ++channel.sequence, data: Buffer.from(data) }); channel.bytes += data.length;
      if (channel.bytes >= 2_000_000) socket.pause();
      if (channel.bytes > 4_000_000) { channel.closed = true; socket.destroy(); }
      channel.wake?.();
    });
    const finish = () => this.finishChannel(channel);
    socket.on("end", finish); socket.on("error", finish); socket.on("close", finish);
    return { channelID: id };
  }
  async write(owner: string, input: Record<string, unknown>) {
    const c = this.channel(owner, input.channelID);
    if (typeof input.data !== "string" || input.data.length > 200_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(input.data)) throw new Error("预览输入无效");
    const sequence = input.sequence, hash = createHash("sha256").update(input.data).digest("hex");
    if (sequence === c.inputSequence && c.inputHash === hash && c.inputReceipt) return c.inputReceipt;
    if (c.closed || !Number.isSafeInteger(sequence) || sequence !== c.inputSequence + 1) throw new Error("预览写入顺序无效");
    const data = Buffer.from(input.data, "base64");
    c.inputSequence = Number(sequence); c.inputHash = hash;
    c.inputReceipt = new Promise<{ written: boolean }>((resolve, reject) => c.socket.write(data, (error) => {
      if (error) { c.closed = true; c.socket.destroy(); reject(error); }
      else resolve({ written: true });
    }));
    return c.inputReceipt;
  }
  async poll(owner: string, input: Record<string, unknown>, signal?: AbortSignal) {
    const c = this.channel(owner, input.channelID), cursor = Number(input.cursor);
    if (!Number.isSafeInteger(cursor) || cursor < c.discarded || cursor > c.sequence) throw new Error("预览数据已过期，请刷新页面");
    if (c.polling) throw new Error("已有预览读取正在进行");
    c.polling = true;
    try {
      while (c.chunks.length && c.chunks[0].seq <= cursor) {
        const chunk = c.chunks.shift()!; c.bytes -= chunk.data.length; c.discarded = chunk.seq;
      }
      if (c.bytes < 1_000_000 && !c.closed) c.socket.resume();
      if (!c.chunks.length && !c.closed) await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); c.wake = undefined; signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, 15_000); c.wake = done;
        if (signal?.aborted) done();
        else signal?.addEventListener("abort", done, { once: true });
      });
      let bytes = 0; const selected: typeof c.chunks = [];
      for (const chunk of c.chunks) { selected.push(chunk); bytes += chunk.data.length; if (bytes >= 262_144) break; }
      const result = { cursor: selected.at(-1)?.seq ?? cursor, data: Buffer.concat(selected.map((x) => x.data)).toString("base64"),
        closed: c.closed && selected.length === c.chunks.length };
      if (result.closed) this.removeChannel(String(input.channelID), c);
      return result;
    } finally { c.polling = false; }
  }
  close(owner: string, input: Record<string, unknown>) {
    if (input.channelID) {
      const c = this.channel(owner, input.channelID); this.removeChannel(String(input.channelID), c);
    } else {
      const lease = this.owned(owner, input.leaseID); this.removeLease(lease);
    }
    return { closed: true };
  }
  keepalive(owner: string, input: Record<string, unknown>) { this.owned(owner, input.leaseID); return { active: true }; }
  revoke(owner?: string) { for (const l of this.leases.values()) if (!owner || l.owner === owner) this.removeLease(l); }
  closeHost(hostID: string) { for (const l of this.leases.values()) if (l.hostID === hostID) this.removeLease(l); }
  stop() { this.revoke(); clearInterval(this.timer); this.timer = undefined; }
  private owned(owner: string, id: unknown) {
    const lease = typeof id === "string" ? this.leases.get(id) : undefined;
    if (!lease || lease.owner !== owner || this.now() - lease.touchedAt > 120_000) throw new Error("预览授权已过期，请重新打开");
    lease.touchedAt = this.now(); return lease;
  }
  private channel(owner: string, id: unknown) {
    const c = typeof id === "string" ? this.channels.get(id) : undefined;
    if (!c) throw new Error("预览连接已关闭");
    this.owned(owner, c.lease.id); return c;
  }
  private sweep() { for (const l of this.leases.values()) if (this.now() - l.touchedAt > 120_000) this.removeLease(l); }
  private finishChannel(c: Channel) {
    c.closed = true;
    const dispose = c.dispose;
    c.dispose = undefined;
    if (dispose) void dispose().catch(() => undefined);
    c.wake?.();
  }
  private removeChannel(id: string, c: Channel) { this.finishChannel(c); c.socket.destroy(); this.channels.delete(id); }
  private removeLease(l: PreviewLease) {
    this.leases.delete(l.id);
    for (const [id, c] of this.channels) if (c.lease === l) this.removeChannel(id, c);
  }
}

/** Dial the destination bound to the device's lease from the Mac or the selected SSH host. */
export function previewConnection(host: HostRecord, port: number, environment?: NodeJS.ProcessEnv, ipv6 = false,
  lease?: UplinkLease, targetHost?: string): Duplex {
  const uplink = uplinkForHost(host, lease);
  const resolvedTarget = normalizeTargetHost(targetHost) ?? (ipv6 ? "::1" : "127.0.0.1");
  if (!uplink && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.address) && (host.sshPort === 22 || host.sshPort === undefined)) {
    return connectTCP({ host: resolvedTarget, port });
  }
  if (!/^[A-Za-z0-9._:%[\]-]+$/u.test(host.address) || host.address.startsWith("-") ||
      !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/u.test(host.username) || !Number.isInteger(host.sshPort) || host.sshPort < 1 || host.sshPort > 65535) throw new Error("主机 SSH 配置无效");
  const args = [...(uplink?.sshPrefixArgs ?? []),
    ...(uplink && uplink.controlPath !== "none" ? ["-o", "ControlMaster=auto", "-o", "ControlPersist=300"] : []),
    ...(uplink ? ["-o", "Compression=yes"] : []),
    "-T", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "-o", "StrictHostKeyChecking=accept-new", "-p", String(host.sshPort)];
  if (host.privateKeyPath) args.push("-i", host.privateKeyPath);
  const formattedTarget = resolvedTarget.includes(":") ? `[${resolvedTarget}]` : resolvedTarget;
  args.push("-W", `${formattedTarget}:${port}`, "--", `${host.username}@${host.address}`);
  const child = spawn("/usr/bin/ssh", args, { env: { ...process.env, ...environment, ...uplink?.sshEnvOverrides }, stdio: ["pipe", "pipe", "ignore"] });
  const duplex = Duplex.from({ readable: child.stdout, writable: child.stdin });
  child.on("error", (error) => duplex.destroy(error));
  child.on("exit", () => duplex.destroy());
  duplex.on("close", () => child.kill());
  return duplex;
}
