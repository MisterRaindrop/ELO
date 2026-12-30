import { app, BrowserWindow, clipboard, dialog, Menu, MenuItem } from "electron";
import type { Language } from "../../shared/contracts";
import { pairingQRCodePNG } from "./pairing-qr";
import { loadTrustedTailnetCertificate } from "./trusted-tailnet-certificate";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { networkInterfaces, hostname } from "node:os";
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash, createPublicKey, randomUUID, X509Certificate } from "node:crypto";
import { MobileServer, type MobileServerOptions } from "./mobile-server";
import { relayTurnProvider } from "./mobile-simulator-turn";
import type { MobilePersistedSettings, MobileRelaySettings, MobileSettingsStatus, RelayConnectionTest } from "../../shared/mobile-settings";
import { copyMobilePermissions, devicePath, readMobileDevices, writeMobileFile, type MobilePermissions } from "./mobile-persistence";
import { loadRelayIdentity, memoryMobileSecrets, relaySecretRef, type MobileSecretStore, type RelayIdentity } from "./relay/identity";
import { RelayTransport, testRelayConnection, validateRelaySettings } from "./relay/relay-transport";

const execute = promisify(execFile);
// Legacy Keychain entries contain one printable secret. New entries also bind it to its endpoint.
const boundSecretPrefix = "moshi-relay-v1 "; // gitleaks:allow
function relayBinding(relay: MobileRelaySettings | undefined, fallbackServerId: string): string {
  const tuple = [relay?.url ? new URL(relay.url).origin : "", relay?.fingerprint ?? "", relay?.serverId ?? fallbackServerId];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}
function certificateMatchesKey(certificate: X509Certificate, key: Buffer): boolean {
  try {
    const actual = createPublicKey(key).export({ format: "der", type: "spki" });
    const expected = certificate.publicKey.export({ format: "der", type: "spki" });
    return actual.equals(expected);
  } catch { return false; }
}
export function tailscaleAddress(): string | undefined {
  return Object.values(networkInterfaces()).flat().find((address) => {
    if (!address || address.family !== "IPv4") return false;
    const octets = address.address.split(".").map(Number);
    return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
  })?.address;
}

export function lanAddress(): string | undefined {
  const preferred = /^(?:en\d|en[opsx]|eth|wi[- ]?fi|wl)/iu;
  const interfaces = Object.entries(networkInterfaces())
    .sort(([a], [b]) => Number(preferred.test(b)) - Number(preferred.test(a)));
  for (const [, addresses] of interfaces) {
    const local = addresses?.find(({ address, family, internal }) => {
      if (family !== "IPv4" || internal) return false;
      const [first, second = 0] = address.split(".").map(Number);
      return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
    });
    if (local) return local.address;
  }
}

export class MobileRuntime {
  private server?: MobileServer;
  private starting?: Promise<MobileServer>;
  private activeTailscaleAddress?: string;
  private activeLanAddress?: string;
  private directRebindBackoffMs = 0;
  private nextDirectRebindAt = 0;
  private lastObservedDirectKey = "";
  private relayTransport?: RelayTransport;
  private relayConfig?: MobileRelaySettings;
  private relaySecret?: string;
  private relayError?: string;
  private cachedIdentity?: Promise<RelayIdentity>;
  private blockedServer?: MobileServer;
  private mutation: Promise<unknown> = Promise.resolve();
  private readonly secrets: MobileSecretStore;
  private readonly address: () => string | undefined;
  private readonly localAddress: () => string | undefined;
  private menu?: MenuItem;
  private enabled = false;
  private retry?: ReturnType<typeof setInterval>;
  private generation = 0;
  private stopping?: Promise<void>;
  private stopped = false;
  private pairingWindow?: BrowserWindow;
  private pairingExpires?: ReturnType<typeof setTimeout>;
  private currentLanguage: Language;
  constructor(private options: Pick<MobileServerOptions, "snapshot" | "workspaceSourceVersion" | "resolveProject" | "commands" | "terminal" | "terminalInput" | "terminalActivity" | "files" | "terminalDiscussion" | "terminalDiscussionOnce" | "voiceLibrary" | "previews" | "notifications" | "simulators" | "checkpoints" | "subscribeEvents"> & {
    dataDirectory: string; secrets?: MobileSecretStore; tailscaleAddress?: () => string | undefined; lanAddress?: () => string | undefined; port?: number; language?: Language;
  }) {
    this.secrets = options.secrets ?? memoryMobileSecrets();
    this.address = options.tailscaleAddress ?? tailscaleAddress;
    this.currentLanguage = options.language ?? "en";
    this.localAddress = options.lanAddress ?? (options.tailscaleAddress ? () => undefined : lanAddress);
  }
  private get directory(): string { return join(this.options.dataDirectory, "mobile"); }
  private t(en: string, zh: string): string { return this.currentLanguage === "zh-CN" ? zh : en; }
  private identity(createIfMissing = true): Promise<RelayIdentity> {
    this.cachedIdentity ??= loadRelayIdentity(this.directory, this.secrets, createIfMissing).catch((error) => {
      this.cachedIdentity = undefined;
      throw error;
    });
    return this.cachedIdentity;
  }
  private async persistSettings(enabled: boolean, relay = this.relayConfig): Promise<void> {
    const settings: MobilePersistedSettings = { enabled, ...(relay ? { relay } : {}) };
    await writeMobileFile(join(this.directory, "settings.json"), JSON.stringify(settings));
  }
  private mutate<T>(action: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(action, action);
    this.mutation = result;
    return result;
  }
  private buildPhoneMenuItem(): MenuItem {
    const en = this.currentLanguage === "en";
    return new MenuItem({
      id: "elo-phone-connection",
      label: en ? "Phone Connection" : "手机连接",
      submenu: [
        { label: en ? "Connect iPhone…" : "连接 iPhone…", click: () => this.showPairing() },
        {
          label: en ? "Connection Status…" : "连接状态…",
          click: () => void dialog.showMessageBox({
            type: "info",
            title: en ? "Phone Connection" : "手机连接",
            message: this.server
              ? (en ? `Active · ${this.server.connectedDevices} paired device(s)` : `已开启 · ${this.server.connectedDevices} 台已配对设备`)
              : (en ? "Phone connection is not enabled" : "尚未开启手机连接"),
            detail: this.server
              ? (en ? `Address: ${this.relayConfig?.enabled ? this.relayConfig.url : this.server.url}\nKeep this Mac running.` : `地址：${this.relayConfig?.enabled ? this.relayConfig.url : this.server.url}\nMac 需要保持运行。`)
              : (en ? "Select \"Connect iPhone…\" to generate a pairing code." : "点击“连接 iPhone”生成配对信息。"),
          }),
        },
        { label: en ? "Revoke All Phones…" : "撤销所有手机授权…", click: () => this.confirmRevoke().catch((error) => this.reportFailure(error)) },
        { label: en ? "Turn Off Phone Connection" : "关闭手机连接", click: () => this.disable().catch((error) => this.reportFailure(error)) },
      ],
    });
  }
  setLanguage(language: Language): void {
    this.currentLanguage = language;
    const currentMenu = Menu.getApplicationMenu();
    if (!currentMenu || !this.menu) return;
    const rebuilt = new Menu();
    for (const item of currentMenu.items) {
      rebuilt.append(item === this.menu || item.id === "elo-phone-connection" ? (this.menu = this.buildPhoneMenuItem()) : item);
    }
    Menu.setApplicationMenu(rebuilt);
  }
  async initialize(): Promise<void> {
    const menu = Menu.getApplicationMenu() ?? Menu.buildFromTemplate([{ label: app.name, submenu: [{ role: "quit" }] }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]);
    this.menu = this.buildPhoneMenuItem();
    menu.append(this.menu); Menu.setApplicationMenu(menu);
    try {
      const settings = JSON.parse(await readFile(join(this.options.dataDirectory, "mobile", "settings.json"), "utf8"));
      this.enabled = settings.enabled === true;
      if (settings.relay) {
        // Only metadata is accepted from the settings file.
        const { serverSecret: _discard, ...relay } = validateRelaySettings({ ...settings.relay, serverSecret: undefined });
        this.relayConfig = relay;
        if (!this.enabled) await this.loadStoredRelaySecret(false);
      }
      if (this.enabled) await this.start();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Mobile connection not started:", error instanceof Error ? error.message : "unknown error");
    }
    if (this.stopped) return;
    this.retry = setInterval(() => {
      this.retryEnabledConnection();
    }, 30_000);
    this.retry.unref();
  }
  private start(): Promise<MobileServer> {
    if (this.stopped) return Promise.reject(new Error(this.t("Phone connection service is stopped.", "手机连接服务已停止")));
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.blockedServer) return Promise.reject(new Error(this.t("The previous revocation could not be saved. Please try revoking again.", "上次撤销未能保存，请重试撤销")));
    if (this.server) return Promise.resolve(this.server);
    if (this.starting) return this.starting;
    this.starting = this.startOnce(this.generation).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async startOnce(generation: number): Promise<MobileServer> {
    const address = this.address();
    const relay = this.relayConfig?.enabled ? this.relayConfig : undefined;
    if (!address && !relay) throw new Error(this.t("Please turn on Tailscale or configure a self-hosted relay first.", "请先打开 Tailscale 或配置自建中继。"));
    if (relay && !this.relaySecret) await this.loadStoredRelaySecret();
    const directory = this.directory;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const identity = relay && this.relaySecret ? await this.identity() : undefined;
    let https: Pick<MobileServerOptions, "address" | "certificate" | "privateKey" | "publicHost"> = {};
    if (address) {
      try { https = await this.prepareHttps(address, directory); }
      catch (error) {
        if (!identity) throw error;
        console.warn("Tailscale 手机连接未开启，正在使用自建中继");
      }
    }
    if (!https.address && !identity) throw new Error(this.relayError ?? this.t("Please save the relay Server Secret in Keychain.", "请在钥匙串中保存中继 Server Secret"));
    let lan: Awaited<ReturnType<MobileRuntime["prepareLan"]>> | undefined;
    try {
      const localAddress = this.localAddress();
      if (localAddress) lan = await this.prepareLan(localAddress, directory);
    } catch (error) {
      console.warn("局域网手机连接证书不可用", error);
    }
    if (generation !== this.generation) throw new Error(this.t("Phone connection startup was cancelled.", "手机连接已取消开启"));
    let transport: RelayTransport | undefined;
    const relayConnection = identity && relay && this.relaySecret
      ? { ...relay, serverId: relay.serverId ?? identity.serverId, serverSecret: this.relaySecret } : undefined;
    const server = new MobileServer({ ...this.options, ...https, ...lan, lanAddress: lan?.lanAddress, lanPort: 0,
      dataDirectory: directory, name: hostname(), version: app.getVersion(),
      relayFingerprint: identity?.macFingerprint,
      simulatorTurn: relayConnection && relayTurnProvider(relayConnection),
      onRelayAllowlistChanged: (_snapshot, required) => transport?.syncAllowlist(required) ?? Promise.resolve(),
      onRelayDisconnectDevice: (reason, deviceId) => {
        if (deviceId) transport?.disconnectDevice(deviceId);
        else transport?.disconnectAll(reason === "revoked");
      },
    });
    if (identity && relayConnection) {
      transport = new RelayTransport(relayConnection,
        identity.privateKey, () => server.relayAllowlist(), (session, metadata) => server.attachRelaySession(session, metadata));
    }
    try {
      await server.start();
      if (generation !== this.generation) throw new Error(this.t("Phone connection startup was cancelled.", "手机连接已取消开启"));
      await this.persistSettings(true);
      if (generation !== this.generation) throw new Error(this.t("Phone connection startup was cancelled.", "手机连接已取消开启"));
      const boundTailscale = "boundTailscaleAddress" in server ? server.boundTailscaleAddress : https.address;
      const boundLan = "boundLanAddress" in server ? server.boundLanAddress : lan?.lanAddress;
      this.server = server;
      this.activeTailscaleAddress = boundTailscale;
      this.activeLanAddress = boundLan;
      const desiredTailscale = this.address();
      const desiredLan = this.localAddress();
      this.lastObservedDirectKey = `${desiredTailscale ?? ""}|${desiredLan ?? ""}`;
      const missingDirect = Boolean((desiredTailscale && desiredTailscale !== boundTailscale)
        || (desiredLan && desiredLan !== boundLan));
      if (missingDirect) {
        this.directRebindBackoffMs = this.directRebindBackoffMs > 0
          ? Math.min(this.directRebindBackoffMs * 2, 5 * 60_000)
          : 30_000;
        this.nextDirectRebindAt = Date.now() + this.directRebindBackoffMs;
      } else {
        this.directRebindBackoffMs = 0;
        this.nextDirectRebindAt = 0;
      }
      this.relayTransport = transport;
      transport?.start();
      this.enabled = true;
      return server;
    } catch (error) {
      transport?.stop();
      await server.stop();
      throw error;
    }
  }
  private async prepareLan(address: string, directory: string) {
    const keyPath = join(directory, "lan-server-key.pem");
    const certificatePath = join(directory, "lan-server-cert.pem");
    const readExisting = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const [certificate, privateKey] = await Promise.all([readExisting(certificatePath), readExisting(keyPath)]);
    let existing: X509Certificate | undefined;
    try { existing = new X509Certificate(certificate); }
    catch { /* A missing or damaged LAN certificate will be replaced. */ }
    if (existing?.checkIP(address) && Date.parse(existing.validTo) >= Date.now() + 24 * 60 * 60_000
      && certificateMatchesKey(existing, Buffer.from(privateKey))) {
      await chmod(keyPath, 0o600);
      return { lanAddress: address, lanCertificate: certificate, lanPrivateKey: privateKey };
    }

    const temporary = await mkdtemp(join(directory, ".lan-certificate-"));
    try {
      const config = join(temporary, "certificate.conf");
      const key = join(temporary, "key.pem");
      const cert = join(temporary, "cert.pem");
      await writeMobileFile(config, `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Hub LAN\n[v3]\nsubjectAltName=IP:${address}\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
      await execute("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365", "-keyout", key, "-out", cert, "-config", config], { timeout: 15_000 });
      const [lanCertificate, lanPrivateKey] = await Promise.all([readFile(cert, "utf8"), readFile(key, "utf8")]);
      const generated = new X509Certificate(lanCertificate);
      if (!generated.checkIP(address) || !certificateMatchesKey(generated, Buffer.from(lanPrivateKey))) throw new Error("局域网手机连接证书生成失败");
      await chmod(key, 0o600);
      await rename(key, keyPath);
      await rename(cert, certificatePath);
      return { lanAddress: address, lanCertificate, lanPrivateKey };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  private async prepareHttps(address: string, directory: string) {
    const keyPath = join(directory, "server-key.pem");
    const certificatePath = join(directory, "server-cert.pem");
    const identityPath = join(directory, "active-certificate-sha256.txt");
    const trusted = await loadTrustedTailnetCertificate(directory);
    const fingerprint = (certificate: string) => createHash("sha256").update(new X509Certificate(certificate).raw).digest("hex");

    let previousIdentity: string | undefined;
    try { previousIdentity = (await readFile(identityPath, "utf8")).trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let certificate = "";
    try { certificate = await readFile(certificatePath, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!previousIdentity && certificate) {
      try { previousIdentity = fingerprint(certificate); }
      catch { /* An unreadable legacy certificate will be replaced below. */ }
    }

    let privateKey: string;
    if (trusted) {
      certificate = trusted.certificate;
      privateKey = trusted.privateKey;
      if (previousIdentity && previousIdentity !== fingerprint(certificate)) await this.revokeHttpsIdentity(directory, previousIdentity);
    } else {
      let existingKey = "";
      try { existingKey = await readFile(keyPath, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const matches = () => {
        try {
          const parsed = new X509Certificate(certificate);
          return Boolean(parsed.checkIP(address)) && Date.parse(parsed.validTo) >= Date.now() + 24 * 60 * 60_000
            && certificateMatchesKey(parsed, Buffer.from(existingKey));
        } catch { return false; }
      };
      if (matches()) {
        privateKey = existingKey;
        if (previousIdentity && previousIdentity !== fingerprint(certificate)) await this.revokeHttpsIdentity(directory, previousIdentity);
      } else {
        const generated = await this.rotateLocalCertificate(directory, address, keyPath, certificatePath, previousIdentity);
        certificate = generated.certificate;
        privateKey = generated.privateKey;
      }
      await chmod(keyPath, 0o600);
    }
    await writeMobileFile(identityPath, `${fingerprint(certificate)}\n`);
    return { address, certificate, privateKey, publicHost: trusted?.publicHost };
  }
  private async rotateLocalCertificate(directory: string, address: string, keyPath: string, certificatePath: string, previousIdentity?: string) {
    const config = join(directory, "certificate.conf");
    const suffix = randomUUID();
    const temporaryKey = join(directory, `.server-key-${suffix}.pem`);
    const temporaryCertificate = join(directory, `.server-cert-${suffix}.pem`);
    await writeMobileFile(config, `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Hub\n[v3]\nsubjectAltName=IP:${address},IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
    try {
      await execute("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365", "-keyout", temporaryKey, "-out", temporaryCertificate, "-config", config], { timeout: 15_000 });
      const [certificate, privateKey] = await Promise.all([readFile(temporaryCertificate, "utf8"), readFile(temporaryKey, "utf8")]);
      const generated = new X509Certificate(certificate);
      if (!generated.checkIP(address) || !certificateMatchesKey(generated, Buffer.from(privateKey))) throw new Error(this.t("Failed to generate the phone connection certificate.", "手机连接证书生成失败。"));
      await chmod(temporaryKey, 0o600);
      // Persist v1 revocation before replacing either half of the key pair.
      await this.revokeHttpsIdentity(directory, previousIdentity);
      await rename(temporaryKey, keyPath);
      await rename(temporaryCertificate, certificatePath);
      return { certificate, privateKey };
    } finally {
      await Promise.all([temporaryKey, temporaryCertificate].map((path) => rm(path, { force: true })));
    }
  }
  private async revokeHttpsIdentity(directory: string, previousFingerprint?: string): Promise<void> {
    const destination = devicePath(directory, "tailscale");
    let ids: string[] = [];
    try {
      const data = JSON.parse(await readFile(destination, "utf8"));
      if (Array.isArray(data)) ids = data.flatMap((device) => typeof device?.id === "string" ? [device.id] : []);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await writeMobileFile(destination, "[]");
    try {
      if (previousFingerprint && this.options.notifications) await this.options.notifications.revokeFingerprint(previousFingerprint);
      else await Promise.all(ids.map((id) => this.options.notifications?.revoke(id)));
    } catch { console.warn("Tailscale 授权已轮换，APNs 注册清理失败"); }
  }
  /** What 设置 › 手机 shows: the same facts as 「连接状态…」, plus the paired phones' names. */
  async status(): Promise<MobileSettingsStatus> {
    const server = this.server;
    const identity = await this.cachedIdentity?.catch(() => undefined);
    const relay = this.relayConfig ?? { enabled: false, url: "" };
    const authorization = this.blockedServer ?? server;
    const stored = authorization ? [] : await Promise.allSettled([
      readMobileDevices(this.directory, "tailscale"),
      readMobileDevices(this.directory, "relay"),
    ]);
    const devices = authorization?.pairedDevices ?? stored.flatMap((result, index) =>
      (result.status === "fulfilled" ? result.value : []).filter((d) => d.expiresAt > Date.now())
      .map((device) => ({ id: device.id, name: device.name, expiresAt: device.expiresAt,
        transport: index === 0 ? "tailscale" as const : "relay" as const, ...copyMobilePermissions(device) })));
    const error = this.relayTransport?.error ?? this.relayError;
    return {
      available: !this.stopped,
      enabled: this.enabled,
      running: Boolean(server),
      tailscale: Boolean(this.address()),
      authorizationBlocked: Boolean(authorization?.authorizationBlocked) || stored.some((result) => result.status === "rejected"),
      ...(server?.httpsURL ? { url: server.httpsURL } : {}),
      devices: devices.map((d) => ({ ...d, expiresAt: new Date(d.expiresAt).toISOString() })),
      relay: { ...relay, serverId: relay.serverId ?? identity?.serverId ?? "", hasSecret: Boolean(this.relaySecret),
        state: this.relayTransport?.state ?? (relay.enabled && error ? "error" : "off"), ...(error ? { error } : {}) },
    };
  }
  private offlineServer(): MobileServer {
    return new MobileServer({ ...this.options, lanAddress: undefined, dataDirectory: this.directory, name: hostname(), version: app.getVersion() });
  }
  private async loadStoredRelaySecret(createIdentity = true): Promise<void> {
    const relay = this.relayConfig;
    try {
      const identity = await this.identity(createIdentity);
      const stored = await this.secrets.get(relaySecretRef(identity));
      if (relay !== this.relayConfig || this.relaySecret) return;
      const prefix = `${boundSecretPrefix}${relayBinding(relay, identity.serverId)} `;
      this.relaySecret = stored?.startsWith(boundSecretPrefix)
        ? (stored.startsWith(prefix) ? stored.slice(prefix.length) : undefined)
        : stored ?? undefined;
      this.relayError = relay?.enabled && !this.relaySecret ? "请填写中继 Server Secret" : undefined;
    } catch {
      if (relay === this.relayConfig && !this.relaySecret) this.relayError = "无法从钥匙串读取中继密钥";
    }
  }
  saveRelayConfig(input: unknown): Promise<void> {
    return this.mutate(async () => {
      const { serverSecret, ...relay } = validateRelaySettings(input);
      const identity = await this.identity();
      const ref = relaySecretRef(identity);
      const binding = relayBinding(relay, identity.serverId);
      const unchanged = binding === relayBinding(this.relayConfig, identity.serverId);
      if (unchanged && !serverSecret && !this.relaySecret && this.relayConfig?.url) await this.loadStoredRelaySecret();
      const next = serverSecret ?? (unchanged ? this.relaySecret : undefined);
      if (!next && (relay.enabled || (!unchanged && (relay.url || this.relayConfig?.url)))) throw new Error("请填写中继 Server Secret");
      const enabled = this.enabled || relay.enabled;
      const previous = serverSecret ? await this.secrets.get(ref) : undefined;
      await this.starting?.catch(() => undefined);
      if (serverSecret) await this.secrets.set(ref, `${boundSecretPrefix}${binding} ${serverSecret}`);
      try { await this.persistSettings(enabled, relay); }
      catch (error) {
        if (serverSecret) {
          if (previous) await this.secrets.set(ref, previous);
          else await this.secrets.delete(ref);
        }
        throw error;
      }
      // The secret binding covers the origin, but the WebSocket path matters
      // for connection reuse. Never switch paths or rotate a secret in place.
      const sameTransport = relay.enabled
        ? this.relayTransport && unchanged && relay.url === this.relayConfig?.url && next === this.relaySecret
        : !this.relayTransport;
      const keepRunning = this.server && sameTransport
        && this.address() === this.activeTailscaleAddress && this.localAddress() === this.activeLanAddress;
      const stopping = keepRunning ? undefined : this.halt(false);
      this.relayConfig = relay;
      this.relaySecret = next;
      this.relayError = undefined;
      await stopping;
      this.enabled = enabled;
      if (enabled && (this.address() || relay.enabled)) await this.start();
    });
  }
  async testRelayConfig(input: unknown): Promise<RelayConnectionTest> {
    try {
      if (!input || typeof input !== "object") throw new Error("自建中继设置无效");
      const config = validateRelaySettings({ ...input, enabled: true });
      await this.mutation.catch(() => undefined);
      const fallbackId = (await this.cachedIdentity?.catch(() => undefined))?.serverId ?? "";
      const serverId = config.serverId ?? fallbackId;
      const unchanged = relayBinding(config, fallbackId) === relayBinding(this.relayConfig, fallbackId);
      const serverSecret = config.serverSecret ?? (unchanged ? this.relaySecret : undefined);
      if (!serverSecret) return { ok: false, error: "请填写中继 Server Secret" };
      if (!serverId) return { ok: false, error: "请填写 Server ID" };
      return testRelayConnection({ ...config, serverId, serverSecret });
    } catch (error) {
      return { ok: false, error: error instanceof Error && error.message ? error.message : "请检查中继设置和钥匙串" };
    }
  }
  onSystemResume(): void {
    this.directRebindBackoffMs = 0;
    this.nextDirectRebindAt = 0;
    this.relayTransport?.wake();
    this.retryEnabledConnection();
  }
  onNetworkChanged(): void {
    if (this.stopped || !this.enabled) return;
    if (!this.server) {
      this.retryEnabledConnection();
      return;
    }
    const nextTailscale = this.address();
    const nextLan = this.localAddress();
    const observedKey = `${nextTailscale ?? ""}|${nextLan ?? ""}`;
    const interfaceChanged = observedKey !== this.lastObservedDirectKey;
    if (interfaceChanged) {
      this.lastObservedDirectKey = observedKey;
      this.directRebindBackoffMs = 0;
      this.nextDirectRebindAt = 0;
    }
    if (nextTailscale === this.activeTailscaleAddress && nextLan === this.activeLanAddress) {
      this.relayTransport?.wake(false);
      return;
    }
    if (!nextTailscale && !this.relayConfig?.enabled) return;
    if (!interfaceChanged && Date.now() < this.nextDirectRebindAt) {
      this.relayTransport?.wake(false);
      return;
    }
    this.rebindDirectListeners();
  }
  private rebindDirectListeners(): void {
    void this.mutate(async () => {
      if (this.stopped || !this.enabled || !this.server) return;
      const currentTailscale = this.address();
      const currentLan = this.localAddress();
      if (currentTailscale === this.activeTailscaleAddress && currentLan === this.activeLanAddress) return;
      if (!currentTailscale && !this.relayConfig?.enabled) return;
      await this.halt(false);
      this.enabled = true;
      await this.start();
    }).catch(() => undefined);
  }
  private retryEnabledConnection(): void {
    if (!this.enabled || this.starting || this.stopped) return;
    if (!this.server && (this.address() || this.relayConfig?.enabled)) {
      void this.start().catch(() => undefined);
    } else if (this.server && this.relayConfig?.enabled && !this.relaySecret) {
      void this.mutate(async () => {
        if (this.stopped || !this.enabled || !this.relayConfig?.enabled || this.relaySecret) return;
        await this.loadStoredRelaySecret();
        if (!this.relaySecret) return;
        await this.halt(false);
        this.enabled = true;
        await this.start();
      }).catch(() => undefined);
    } else if (this.server) {
      const desiredTailscale = this.address();
      const desiredLan = this.localAddress();
      const missingDirect = Boolean((desiredTailscale && desiredTailscale !== this.activeTailscaleAddress)
        || (desiredLan && desiredLan !== this.activeLanAddress));
      if (missingDirect && Date.now() >= this.nextDirectRebindAt) {
        this.rebindDirectListeners();
      }
    }
  }
  isDeviceAuthorized(deviceId: string): boolean { return this.server?.isDeviceAuthorized(deviceId) ?? false; }
  async createPairing(permissions?: MobilePermissions): Promise<string> {
    const server = await this.start();
    if (!this.relayConfig?.enabled) return server.createPairing(permissions);
    if (this.relayTransport?.state !== "connected") throw new Error(this.t("The self-hosted relay is not connected yet. Check its status in Mobile settings.", "自建中继尚未连接，请在手机设置中查看状态"));
    const identity = await this.identity();
    return server.createRelayPairing({ ...this.relayConfig, serverId: this.relayConfig.serverId ?? identity.serverId,
      publicKeyB64Url: identity.publicKeyB64Url }, permissions);
  }
  /** 「连接 iPhone…」: starts the service if needed and opens the one-time pairing window. */
  pair(permissions?: MobilePermissions): Promise<void> { return this.showPairing(permissions); }
  private async showPairing(permissions?: MobilePermissions): Promise<void> {
    try {
      const server = await this.start();
      if (this.stopped || this.server !== server) return;
      const link = await this.createPairing(permissions);
      // Generate locally: no pairing code is sent to a QR service or written to disk.
      const qr = `data:image/png;base64,${(await pairingQRCodePNG(link)).toString("base64")}`;
      if (this.stopped || this.server !== server) return;
      this.closePairingWindow();
      const en = this.currentLanguage !== "zh-CN";
      const htmlLang = en ? "en" : "zh-CN";
      const heading = en ? "Connect iPhone" : "连接 iPhone";
      const hint = en
        ? "Open “Connect Mac” in ELO on iPhone, then tap “Scan Mac QR Code”."
        : "在 iPhone 版 ELO 中打开“连接 Mac”，点“扫描 Mac 二维码”。";
      const qrAlt = en ? "One-time pairing QR code" : "一次性配对二维码";
      const copyLabel = en ? "Copy Pairing Info" : "复制配对信息";
      const foot = en
        ? `${this.relayConfig?.enabled ? "This pairing uses a self-hosted relay." : "Both Mac and iPhone must be connected to Tailscale."} The QR code is valid for 10 minutes and can only be used once. Close this window to stop showing it.`
        : `${this.relayConfig?.enabled ? "此配对使用自建中继。" : "Mac 和 iPhone 均需连接 Tailscale。"}二维码 10 分钟内有效，仅可使用一次。关闭窗口可停止显示。`;
      const html = `<!doctype html><html lang="${htmlLang}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:28px 24px;background:#f6f7fb;color:#17202c;font:15px -apple-system,BlinkMacSystemFont,sans-serif;text-align:center}h1{font-size:22px;margin:0 0 8px}.hint{color:#5b6472;line-height:1.5;margin:0 0 18px}.code{display:block;width:312px;height:312px;max-width:100%;margin:auto;padding:24px;background:white;border-radius:16px;box-shadow:0 8px 28px #17202c14;image-rendering:pixelated}.copy{display:inline-block;margin-top:18px;padding:11px 20px;border-radius:12px;background:#1967d2;color:white;text-decoration:none;font-weight:600}.foot{font-size:12px;line-height:1.5;color:#657080;margin:16px 0 0}</style></head><body><h1>${heading}</h1><p class="hint">${hint}</p><img class="code" alt="${qrAlt}" src="${qr}"><a class="copy" href="moshi-pairing-copy://local">${copyLabel}</a><p class="foot">${foot}</p></body></html>`;
      const window = new BrowserWindow({ width: 440, height: 650, minWidth: 440, minHeight: 650, maxWidth: 440, maxHeight: 650, resizable: false, autoHideMenuBar: true, title: heading, show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
      this.pairingWindow = window;
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        if (url === "moshi-pairing-copy://local" && this.pairingWindow === window && this.server === server) clipboard.writeText(link);
      });
      window.on("closed", () => { if (this.pairingWindow === window) this.closePairingWindow(); });
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (this.pairingWindow === window && !this.stopped && this.server === server) {
        window.show();
        this.pairingExpires = setTimeout(() => this.closePairingWindow(), 10 * 60_000);
        this.pairingExpires.unref();
      }
    } catch (error) {
      this.closePairingWindow();
      if (!this.stopped) await dialog.showMessageBox({
        type: "error",
        title: this.t("Unable to Start Phone Connection", "无法开启手机连接"),
        message: error instanceof Error ? error.message : this.t("Please try again later.", "请稍后重试"),
      });
    }
  }
  private closePairingWindow(): void {
    clearTimeout(this.pairingExpires);
    this.pairingExpires = undefined;
    const window = this.pairingWindow;
    this.pairingWindow = undefined;
    if (window && !window.isDestroyed()) window.close();
  }
  private async confirmRevoke(): Promise<void> {
    const en = this.currentLanguage !== "zh-CN";
    const choice = await dialog.showMessageBox({
      type: "question",
      title: en ? "Revoke Phone Access" : "撤销手机授权",
      message: en ? "Revoke access for all paired phones?" : "撤销所有已配对手机的访问权限？",
      detail: en
        ? "Phone terminal connections will disconnect, while remote tmux sessions keep running. You will need to pair again to reconnect."
        : "手机终端连接将断开，远端 tmux 会话继续运行。再次使用需要重新配对。",
      buttons: en ? ["Cancel", "Revoke"] : ["取消", "撤销"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response === 1) await this.revokeAll();
  }
  /** Revokes every paired phone at once; the caller has asked the user. */
  revokeAll(): Promise<void> { return this.revoke(); }
  revokeDevice(deviceId: string): Promise<void> {
    if (typeof deviceId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) return Promise.reject(new Error(this.t("Invalid device ID.", "设备 ID 无效")));
    return this.revoke(deviceId);
  }
  private revoke(deviceId?: string): Promise<void> {
    return this.mutate(async () => {
      await this.starting?.catch(() => undefined);
      const target = this.blockedServer ?? this.server ?? this.offlineServer();
      try {
        if (deviceId) await target.revokeDevice(deviceId);
        else await target.revokeAll();
      } finally { this.blockedServer = target.hasUnpersistedRevocations ? target : undefined; }
    });
  }
  /** 「关闭手机连接」: stops listening and stays off after a restart. */
  disable(): Promise<void> { return this.mutate(() => this.halt(true)); }
  private async reportFailure(error: unknown): Promise<void> {
    if (!this.stopped) await dialog.showMessageBox({
      type: "error",
      title: this.t("Phone Connection Action Failed", "手机连接操作失败"),
      message: error instanceof Error ? error.message : this.t("Please try again later.", "请稍后重试"),
    });
  }
  private halt(persistDisabled: boolean): Promise<void> {
    this.closePairingWindow();
    this.enabled = false;
    this.generation++;
    const previous = this.stopping;
    const starting = this.starting;
    const server = this.server; this.server = undefined;
    this.activeTailscaleAddress = undefined;
    this.activeLanAddress = undefined;
    if (persistDisabled) {
      this.directRebindBackoffMs = 0;
      this.nextDirectRebindAt = 0;
      this.lastObservedDirectKey = "";
    }
    this.relayTransport?.stop();
    this.relayTransport = undefined;
    const stopping = (async () => {
      await previous;
      await server?.stop();
      if (server?.hasUnpersistedRevocations) this.blockedServer = server;
      await starting?.catch(() => undefined);
      if (persistDisabled) await this.persistSettings(false);
    })().finally(() => { if (this.stopping === stopping) this.stopping = undefined; });
    this.stopping = stopping;
    return stopping;
  }
  async stop(): Promise<void> { this.stopped = true; clearInterval(this.retry); await this.mutation.catch(() => undefined); await this.halt(false); }
  closeHost(hostId: string): void { this.server?.closeHost(hostId); }
}
