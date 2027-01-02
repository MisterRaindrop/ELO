// The real desktop app, in a throwaway profile, with the lab's hosts in its list.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { HostStore } from "../../src/main/hosts/host-store";
import { type AppSnapshot, ipcChannels, type StartSessionResult } from "../../src/shared/contracts";
import {
  mobileSettingsChannels,
  type MobileRelayInput,
  type MobileSettingsStatus,
} from "../../src/shared/mobile-settings";
import type { CreateStructuredChatInput, CreateStructuredChatResult } from "../../src/shared/structured-chat";
import { ElectronPlaywrightDriver } from "../harness/drivers/electron-playwright";
import { invokeMoshi } from "../harness/oracle";
import type { StandInModel } from "../harness/stand-in-model";
import { type Lab, type LabHost, until } from "./lab";

export class DesktopApp {
  private constructor(readonly driver: ElectronPlaywrightDriver) {}

  /** With a model, Claude Code can be used on this Mac, in `workspaces/shop`. */
  static async open(lab: Lab, model?: StandInModel): Promise<DesktopApp> {
    const driver = new ElectronPlaywrightDriver({
      trace: false,
      readySelector: 'button.sidebar-nav-item:has-text("工作区看板")',
      prepareProfile: async (root) => {
        const data = join(root, "userData");
        await mkdir(data, { recursive: true });
        await writeFile(join(data, "language.json"), JSON.stringify({ language: "zh-CN" }));
        // A test profile has no ssh of its own. This one only knows the lab's hosts and key.
        const client = join(root, "ssh-client");
        await writeFile(client, `#!/bin/sh\nexec '${lab.ssh}' "$@"\n`);
        await chmod(client, 0o700);
        const hosts = new HostStore(join(data, "hosts.json"));
        for (const host of lab.hosts) await hosts.save({ ...host.record, autoConnect: true });
        if (model) {
          const shop = join(root, "workspaces", "shop");
          await mkdir(shop, { recursive: true });
          await model.install(root, [shop]);
          const saved = new Date().toISOString();
          await hosts.save({
            id: "this-mac",
            displayName: "This Mac",
            address: "127.0.0.1",
            sshPort: 22,
            username: userInfo().username,
            authKind: "ssh-agent",
            preferredTransport: "ssh",
            sessionKeeper: "daemon",
            createdAt: saved,
            updatedAt: saved,
          });
        }
      },
    });
    await driver.launch();
    return new DesktopApp(driver);
  }

  // async: without a window this has to reject, not throw.
  async invoke<T>(channel: string, payload?: unknown): Promise<T> {
    return invokeMoshi<T>(this.driver.getPage(), channel, payload);
  }

  snapshot(): Promise<AppSnapshot> {
    return this.invoke<AppSnapshot>(ipcChannels.snapshotGet);
  }

  /** The new-session page's own call: a plain shell kept on the host. */
  async startShell(host: LabHost, name: string): Promise<string> {
    const result = await until(
      `a session on ${host.record.id}`,
      () => this.invoke<StartSessionResult>(ipcChannels.sessionStart, { hostId: host.record.id, name, agent: "shell" }),
      Boolean,
      120_000,
    );
    return result.startedSessionId;
  }

  /** The new-session page's own call: a chat with Claude Code on this Mac. Returns where it works. */
  async startAgent(prompt: string): Promise<{ chat: string; directory: string }> {
    const { hosts } = await this.snapshot();
    const hostId = hosts.find(({ host }) => host.id === "this-mac")!.host.id;
    const directory = join(this.driver.getIsolationRoot(), "workspaces", "shop");
    const input: CreateStructuredChatInput = { hostId, directory, agent: "claude", prompt };
    const { chat, sendError } = await this.invoke<CreateStructuredChatResult>(ipcChannels.structuredChatCreate, input);
    if (sendError) throw new Error(sendError);
    return { chat: chat.id, directory };
  }

  /** Saves the relay, opens the pairing window and presses its copy button, as a person would. */
  async pairingLink(relay: MobileRelayInput): Promise<string> {
    await this.invoke(mobileSettingsChannels.saveRelay, relay);
    await this.relayState("connected");
    const app = this.driver.getApplication();
    // Keep the link out of the clipboard of whoever is using this Mac.
    await app.evaluate(({ clipboard }) => {
      (globalThis as { labClipboard?: string }).labClipboard = "";
      clipboard.writeText = async (text: string) => {
        (globalThis as { labClipboard?: string }).labClipboard = text;
      };
    });
    const opened = app.waitForEvent("window");
    await this.invoke(mobileSettingsChannels.pair);
    const window = await opened;
    // The app cancels this navigation and copies instead; Playwright's own click would wait for it.
    await window.locator('a[href="moshi-pairing-copy://local"]').evaluate((link) => (link as HTMLElement).click());
    const link = await until(
      "the pairing link",
      () => app.evaluate(() => (globalThis as { labClipboard?: string }).labClipboard ?? ""),
      (text) => text.startsWith("moshi://pair?"),
      10_000,
    );
    await window.close();
    return link;
  }

  async relayState(state: MobileSettingsStatus["relay"]["state"]): Promise<void> {
    await until(
      `the relay to be ${state}`,
      () => this.invoke<MobileSettingsStatus>(mobileSettingsChannels.status),
      (status) => status.relay.state === state,
      30_000,
    );
  }

  /** Logs every change of the relay connection until stopped, so a phone failure shows its cause. */
  watchRelay(): () => void {
    const started = Date.now();
    let last = "";
    const timer = setInterval(() => {
      this.invoke<MobileSettingsStatus>(mobileSettingsChannels.status).then(
        ({ relay, devices }) => {
          const now = `${relay.state}${relay.error ? ` (${relay.error})` : ""}, ${devices.length} phones`;
          if (now !== last) console.log(`[lab] desktop relay +${Date.now() - started} ms: ${now}`);
          last = now;
        },
        // Between quitting and opening again there is no window to ask.
        () => undefined,
      );
    }, 250);
    return () => clearInterval(timer);
  }

  async close(failure = false): Promise<void> {
    await this.driver.stop({ failure });
  }
}
