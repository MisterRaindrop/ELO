// A Core with Bots, skills, memory and schedules, and the sharing handlers over it, for the sharing
// tests (main and window). Dialogs answer with paths the test sets; nothing touches the real home.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { HostRecord } from "../../../shared/contracts";
import { CoreDatabase } from "../../core/database";
import { BotScheduleStore } from "../../schedules/BotScheduleStore";
import { BotMemoryStore } from "../BotMemory";
import { BotRepository } from "../BotRepository";
import { createBotCore } from "../bot-core";
import { BotComputers, BotComputerStore } from "../bot-computers";
import { BotShareStore } from "./bot-share-store";
import { createBotSharing } from "./register-bot-share-ipc";

const roots: string[] = [];

export function cleanupSharingWorlds(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function host(id: string, patch: Partial<HostRecord> = {}): HostRecord {
  return { id, displayName: id, address: `${id}.lan`, sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "", ...patch };
}

type ComputerDeps = ConstructorParameters<typeof BotComputers>[0];

export function sharingWorld(options: { hosts?: HostRecord[]; backends?: ComputerDeps["backends"]; detect?: ComputerDeps["detect"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "moshi-sharing-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const core = new CoreDatabase(":memory:");
  const repository = new BotRepository(core);
  const memory = new BotMemoryStore(core);
  const botCore = createBotCore({ core, repository, memory, skillsRoot: join(root, "bot-skills") });
  const schedules = new BotScheduleStore(core);
  const shares = new BotShareStore(core);
  const hosts = options.hosts ?? [];
  const computers = new BotComputers({
    store: new BotComputerStore(core), bot: (id) => repository.getBot(id), bots: () => repository.snapshot().bots,
    hosts: () => hosts, runsHere: (candidate) => candidate.address === "127.0.0.1",
    ...(options.backends ? { backends: options.backends } : {}),
    ...(options.detect ? { detect: options.detect } : {}),
  });
  const dialogs = { save: vi.fn(async (_name: string) => undefined as string | undefined), openPackage: vi.fn(async () => undefined as string | undefined), openFolder: vi.fn(async () => undefined as string | undefined) };
  const sharing = createBotSharing({
    core: botCore, shares, schedules, hosts: () => hosts,
    agents: () => [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }],
    sourcesEnv: () => ({ home, env: {} }), dialogs, computers,
  });
  const call = async <T>(channel: string, input?: unknown): Promise<T> => await sharing.handlers[channel]!(input) as T;
  const makeBot = (name: string, patch: Record<string, unknown> = {}) => repository.createBot({ name, avatar: "owl", avatarKind: "animal", responsibility: `${name}的职责`, environment: "本机", ...patch });
  return { root, home, core, repository, memory, botCore, schedules, shares, computers, dialogs, sharing, call, makeBot, hosts };
}
