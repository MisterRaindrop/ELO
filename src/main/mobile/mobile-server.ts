import {
  MobileTerminalReplay, TerminalReplayBudget, TERMINAL_RING_BYTES, TERMINAL_RELAY_POLL_BYTES,
  TERMINAL_DIRECT_FRAME_BYTES, TERMINAL_RELAY_FRAME_BYTES, jsonStringBytes, jsonCodePointBytes,
} from "./mobile-terminal-replay";
import { snapshotText } from "../terminal/daemon-pty";
import type { AuthorityScreen } from "../terminal/terminal-screen-source";
import { mirrorScrollback, TerminalMirrors } from "../terminal/terminal-mirror";
import { TerminalSessionEndedError } from "../terminal/TerminalSessionEndedError";
import { createHash, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:https";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { deflateRaw, gzip } from "node:zlib";
import { promisify } from "node:util";
import { ipcChannels, type CreateSessionResult, type HostRecord, type RemoteGitStatus, type StartSessionInput, type TerminalChunk, type TerminalExitReason, type TerminalShellEvent, type TmuxSessionInfo } from "../../shared/contracts";
import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import { isTerminalAgentId } from "../../shared/agent-catalog";
import {
  cloudAgentForProvider, cloudChannels, isValidCloudProjectId, parseCloudExecutionTarget, sessionCapabilities,
  type CloudExecutionTarget, type CloudProviderOrUnknown, type SessionCapabilities,
} from "../../shared/cloud-sessions";
import { dailyChatChannels, frameDailyChatAnswer } from "../../shared/daily-chat";
import { chatHostRequest, type ChatHostResults, type ChatHostRequest } from "../../chat-host/chat-host-protocol";
import type { StructuredChatSummary } from "../../shared/structured-chat";
import { DeliveryUnknownError } from "../structured-chat/connection";
import type { RemoteChatRouter } from "../structured-chat/remote-chat-router";
import { coreHostId } from "../../shared/execution-contracts";
import { isLocalHost, savedSessionNames } from "../../shared/session-keeper";
import { withMobileDailyChatSnapshotOptions } from "../daily-chat/daily-chat-service";
import { currentLocalUser } from "../local-user";
import { hostRoutedRunner, LocalCommandRunner } from "../remote/local-runner";
import type { TerminalInputGuard } from "../sessions/codex-cloud-auto-reconnect";
import { parseStartSessionInput, startNewSession, type NewSessionDependencies } from "../sessions/new-session";
import { MOBILE_PROTOCOL, mobileCommands, mobilePathWithin, mobileProjectScope, mobileReadCommands, publicResult, type mobileSnapshot, type ResolveMobileProject } from "./protocol";
import { FOLDER_BYTES, FOLDER_CONTENT_TYPE, FOLDER_WIRE_BYTES, packFolder, unpackFolder } from "./folder-bundle";
import type { PhoneTerminalScreen } from "../../shared/voice";
import { VOICE_IMPORT_BYTES, type MobileVoiceLibrary } from "./mobile-voice-library";
import type { MobileNotifications } from "./mobile-notifications";
import type { MobileSimulator } from "./mobile-simulator";
import { RtcError } from "./mobile-simulator-rtc";
import type { TurnProvider } from "./mobile-simulator-turn";
import type { MobilePreview } from "./mobile-preview";
import { MobileAgentHistory, mobileHistoryLauncher } from "./mobile-agent-history";
import { MobileArtifacts } from "./mobile-artifacts";
import { MobileCheckpoints } from "./mobile-checkpoints";
import { MobileEnvDoctor, mobileEnvDoctorBridgeCommand, type MobileEnvDoctorBridge } from "./mobile-env-doctor";
import { MOBILE_FILE_WRITE_BYTES, MobileFileConflictError, MobileFileEditor } from "./mobile-file-editor";
import { MobileFileSearch } from "./mobile-file-search";
import { MobileGitActions } from "./mobile-git-actions";
import { stageSessionImages } from "./mobile-session-images";
import { MobileGlobalSearch } from "./mobile-global-search";
import { guestRequestKind, handleGuestLinksRequest, MobileGuestLinksManager } from "./mobile-guest-links";
import { MobileHandoff, MobileThreadRequestError } from "./mobile-handoff";
import { MobileProjectScripts } from "./mobile-project-scripts";
import { canWriteMobileTerminal, mobileCloudReadOnlyMessage, mobileHostServices, type MobileHostServices, type MobileSessionChat } from "./mobile-session-chat";
import { MobileWorkspaceTools } from "./mobile-workspace-tools";
import { unchangedBotSnapshot } from "./mobile-bots";

import { copyMobilePermissions, devicePath, pairingPermissions, readMobileDevices, writeMobileFile, type MobileDevice as Device, type MobilePermissions, type MobileTransport, type RelayDevice } from "./mobile-persistence";
import { MuxHttpBridge, MuxStreamSocket } from "./relay/mux-stream-socket";
import type { RelayAllowlist, RelaySessionMetadata } from "./relay/relay-transport";
import type { RelayMuxStream, StreamMuxSession } from "./relay/stream-mux";

type Pairing = { hash: string; expiresAt: number; permissions: MobilePermissions };
type RelayPairing = Pairing & { accessHash: string; used: boolean };
type PairedDevice = Pick<Device, "id" | "name" | "expiresAt"> & MobilePermissions & { transport: MobileTransport };
type ProjectScope = ReturnType<typeof mobileProjectScope>;
export const mobileGuestLinkSecretsCommand = "internal:guest-link-provider-secrets";
const scopedSessionReads = new Set(["mobile:session-chat", "mobile:session-chat-prompt", "mobile:session-approval", "tmux:capture-history"]);
const scopedTaskCommands = new Set(["mobile:task-read", "mobile:task-edit", "mobile:task-create"]);
const scopedFileReads = new Set(["remote-file:read", "remote-directory:list"]);
const largeBodyCommands = new Set([
  "remote-file:write", "mobile:session-start", "remote-chat:create", "remote-chat:send", "daily-chat:send",
]);
export type MobileDirectEndpoint = { url: string; fingerprint: string; kind: "lan" | "tailscale" };
export type MobilePushEvent = { type: "workspace" | "bot" | "daily-chat" | "remote-chat"; chatId?: string; revision?: number; ts?: number };
export interface MobileTerminal {
  authorityScreen?(id: string): AuthorityScreen | undefined;
  open(input: { hostId: string; sessionId: string; columns: number; rows: number }): Promise<{ connectionId: string; transport: string }>;
  ready(id: string): void;
  write(id: string, data: string): void;
  resize(id: string, columns: number, rows: number): void;
  close(id: string): unknown;
  onData(listener: (event: TerminalChunk) => void): () => void;
  onExit(listener: (event: { connectionId: string; exitCode: number; reason?: TerminalExitReason }) => void): () => void;
}
const TERMINAL_RELAY_OPEN_BYTES = 48 * 1024;
const TERMINAL_DIRECT_OPEN_BYTES = 128 * 1024;
const TERMINAL_RELAY_RESET_BYTES = 64 * 1024;
const TERMINAL_FRAME_HEADER_BYTES = 14;
const TERMINAL_FRAME_TRUNCATED = 0x01;
const TERMINAL_FRAME_DEFLATE = 0x02;
const TERMINAL_FLUSH_MS = 4;
const TERMINAL_HEARTBEAT_MS = 20_000;
const MAX_TERMINALS_PER_DEVICE = 5;
const MAX_TRANSFERS_PER_DEVICE = 2;
const MAX_TRANSFERS_PER_HOST = 4;
const MAX_TRANSFERS = 8;
const TERMINAL_IDLE_MS = 600_000;
const MAX_EVENT_STREAMS_PER_DEVICE = 2;
const MAX_PENDING_GUEST_REQUESTS = 32;
enum TerminalFrameType { Data = 1, Reset, Exit, Heartbeat, GapError }
interface PendingTerminal {
  hostId: string;
  sessionId: string;
  cancelled: boolean;
  shared?: Promise<TerminalStream>;
}
type TerminalSubscriber = { schedule: () => void; end: () => void; destroy: () => void };
interface TerminalStream {
  authority?: AuthorityScreen;
  /** Keep cloud restrictions on an attachment even if it disappears from the workspace. */
  cloudProvider?: CloudProviderOrUnknown;
  /** First replay cursor of the latest incomplete reset, if any. */
  truncatedAt?: number;
  unsubscribeShell?: () => void;
  connectionId: string; transport: string; attachmentId: string; generation: string;
  attachable: boolean; columns: number; rows: number;
  owner: string; hostId: string; sessionId: string; replay: MobileTerminalReplay;
  touchedAt: number; exitCode?: number; wake?: () => void; subscriber?: TerminalSubscriber;
  screen?: { text: string; cursor: number; revision: number; receivedAt: number; atBottom: boolean };
}

function jsonStringTail(data: string, maxBytes: number): string {
  if (jsonStringBytes(data) <= maxBytes) return data;
  let start = data.length;
  let bytes = 2;
  while (start > 0) {
    let previous = start - 1;
    const last = data.charCodeAt(previous);
    const high = data.charCodeAt(previous - 1);
    if (last >= 0xdc00 && last <= 0xdfff && high >= 0xd800 && high <= 0xdbff) previous--;
    bytes += jsonCodePointBytes(data.codePointAt(previous)!);
    if (bytes > maxBytes) break;
    start = previous;
  }
  return data.slice(start);
}

function capTerminalOpenOutput<T extends { data: string }>(output: T, maxBytes: number): T & { truncated?: boolean } {
  const data = jsonStringTail(output.data, maxBytes);
  return data.length === output.data.length ? output : { ...output, data, truncated: true };
}

function terminalOutputAfter(stream: TerminalStream, cursor: number, maxBytes = Infinity, raw = false) {
  const output = stream.replay.after(cursor, maxBytes, raw);
  const truncated = stream.truncatedAt !== undefined && cursor < stream.truncatedAt && stream.truncatedAt <= output.cursor;
  return {
    ...output,
    ...(truncated && { truncated: true }),
    ...(output.cursor === stream.replay.seq && { exitCode: stream.exitCode }),
  };
}

const compressFrame = promisify(deflateRaw);
const compressJson = promisify(gzip);

export async function terminalFrame(type: TerminalFrameType, cursor: number, payload: Buffer = Buffer.alloc(0), flags = 0): Promise<Buffer> {
  if (payload.length >= 512) {
    const compressed = await compressFrame(payload, { level: 1 }).catch(() => payload);
    if (compressed.length < payload.length) {
      payload = compressed;
      flags |= TERMINAL_FRAME_DEFLATE;
    }
  }
  const frame = Buffer.allocUnsafe(TERMINAL_FRAME_HEADER_BYTES + payload.length);
  frame[0] = type;
  frame[1] = flags;
  frame.writeBigUInt64BE(BigInt(cursor), 2);
  frame.writeUInt32BE(payload.length, 10);
  payload.copy(frame, TERMINAL_FRAME_HEADER_BYTES);
  return frame;
}

export interface MobileServerOptions {
  dataDirectory: string; certificate?: string; privateKey?: string; address?: string; publicHost?: string; port?: number;
  lanAddress?: string; lanCertificate?: string; lanPrivateKey?: string; lanPort?: number;
  subscribeEvents?: (emit: (event: MobilePushEvent) => void) => () => void;
  relayFingerprint?: string;
  onRelayAllowlistChanged?: (snapshot: RelayAllowlist, requireConnection?: boolean) => Promise<void>;
  onRelayDisconnectDevice?: (reason: "revoked" | "shutdown", deviceId?: string) => void;
  name: string; version: string; snapshot(): unknown; commands: Map<string, (value: unknown, capabilities?: string[]) => unknown>;
  /** Opaque version of every input to the unscoped workspace projection. */
  workspaceSourceVersion?: () => string;
  /** Resolve desktop-configured project IDs to their authoritative host and root path. */
  resolveProject?: ResolveMobileProject;
  terminal: MobileTerminal; now?: () => number;
  terminalInput?: TerminalInputGuard;
  terminalActivity?: (sessionId: string, event: "open" | "close" | "output" | "input" | "bell") => void;
  /** How long one HTTP caller waits for a write that may still be running remotely. */
  requestWaitMs?: number;
  voiceLibrary?: MobileVoiceLibrary;
  notifications?: MobileNotifications;
  previews?: MobilePreview;
  simulators?: MobileSimulator;
  simulatorTurn?: TurnProvider;
  /** Shared checkpoint store owned by main so desktop and mobile never race on checkpoints.json. */
  checkpoints?: MobileCheckpoints;
  terminalDiscussion?: (source: { hostId: string; sessionId: string }, screen: () => PhoneTerminalScreen | undefined) => Promise<unknown>;
  terminalDiscussionOnce?: (source: { hostId: string; sessionId: string }, connectionID: string, operationKey: string, screen: () => PhoneTerminalScreen | undefined) => Promise<unknown>;
  files?: {
    supportsFolders?: boolean;
    upload(hostId: string, directory: string, localPath: string, signal?: AbortSignal): Promise<unknown>;
    download(hostId: string, remotePath: string, localPath: string, kind?: "directory", signal?: AbortSignal): Promise<{ name: string }>;
  };
}
type MobileChats = Pick<RemoteChatRouter, "list" | "models" | "create" | "remoteCommand" | "snapshot" | "loadEarlier" | "localDeliveryState" |
  "send" | "answer" | "interrupt" | "setOptions" | "setPermission" | "rename" | "archive" | "delete" | "recover">;

const chatMethods = ["list", "models", "snapshot", "create", "send", "answer", "stop", "options",
  "rename", "archive", "delete", "recover"] as const;

function mobileSummary({ accountId: _, turn: _turn, usageLimit: _limit, ...chat }: StructuredChatSummary) {
  return { archived: false, pinned: false, ...chat };
}

/** The registry is shared with MobileRuntime. The normal read-only, project
 * scope, write replay and publicResult gates still apply to every method. */
export function registerRemoteChatCommands(commands: MobileServerOptions["commands"], chats: MobileChats, options: {
  localHostId(): string | undefined;
  models(hostId: string, refresh: boolean): Promise<ChatHostResults["models"]>;
  renamed?(chatId: string, title: string): Promise<void>;
  changed?(): Promise<void>;
}) {
  async function run(request: Extract<ChatHostRequest, { method: typeof chatMethods[number] }>, hostId?: string) {
    const { method, params } = request;
    if (method === "list") {
      const list = await chats.list(params);
      return { chats: list.filter((row) => !hostId || row.hostId === hostId).map(mobileSummary) };
    }
    if (method === "models" || method === "create") {
      const target = hostId ?? options.localHostId();
      if (!target) throw new RequestError(400, "请选择主机");
      if (method === "models") return await chats.models(target, params.refresh) ?? options.models(target, params.refresh === true);
      const result = await chats.create({ ...params, directory: params.directory ?? params.cwd, hostId: target });
      return { ...result, chat: mobileSummary(result.chat) };
    }

    const { chatId } = params;
    const scoped = { ...params, hostId };
    if (method === "rename") {
      const chat = await chats.rename(scoped);
      await options.renamed?.(chatId, chat.title);
      return { chat: mobileSummary(chat) };
    }
    if (method === "archive") return { chat: mobileSummary(await chats.archive(scoped)) };
    if (method === "delete") {
      await chats.delete(scoped);
      return { ok: true, chatId };
    }
    const result = await chats.remoteCommand(method, scoped);
    if (result) return "chat" in result && result.chat ? { ...result, chat: mobileSummary(result.chat) } : result;
    const summary = async () => {
      const row = (await chats.list({ includeArchived: true, cached: true })).find((row) => row.id === chatId);
      if (!row) throw new RequestError(404, "找不到这段聊天");
      return mobileSummary(row);
    };
    switch (method) {
      case "snapshot": {
        const { beforeEventId, afterVersion, limit } = params;
        let page = await chats.snapshot({ chatId }, { waitForHistory: true }).catch((error) => {
          if (error instanceof Error && error.message.includes("Could not load chat history")) return chats.snapshot({ chatId });
          throw error;
        });
        if (!beforeEventId && afterVersion === page.version) return { unchanged: true, chatId, version: page.version };
        const cursor = () => beforeEventId ? page.snapshot.events.findIndex((row) => row.id === beforeEventId) : page.snapshot.events.length;
        while (beforeEventId && page.snapshot.hasEarlier && cursor() < (limit ?? 1)) {
          const version = page.version;
          await chats.loadEarlier({ chatId });
          page = await chats.snapshot({ chatId });
          if (version === page.version) break;
        }
        const end = cursor();
        if (end < 0) throw new RequestError(400, "聊天记录游标无效");
        const start = limit ? Math.max(0, end - limit) : 0;
        return { unchanged: false, chatId, version: page.version, chat: await summary(),
          snapshot: { ...page.snapshot, events: page.snapshot.events.slice(start, end), hasEarlier: start > 0 || page.snapshot.hasEarlier } };
      }
      case "send": {
        const clientMessageId = params.clientMessageId ?? randomUUID();
        const before = chats.localDeliveryState(chatId, clientMessageId);
        try {
          await chats.send({ ...params, clientMessageId });
        } catch (error) {
          if (!(error instanceof DeliveryUnknownError)) throw error;
          return { chat: await summary(), deliveryPending: true };
        }
        const after = chats.localDeliveryState(chatId, clientMessageId);
        return { chat: await summary(), ...(after.queuedId && after.queuedId !== before.queuedId ? { queued: true } : {}),
          ...(after.deliveryPending ? { deliveryPending: true } : {}) };
      }
      case "answer":
        try {
          await chats.answer({ chatId, promptId: params.promptId, ...("kind" in params.answer ? { structured: params.answer } : params.answer) });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("这个问题已经不在等回答了")) return { ok: true, alreadyResolved: true };
          throw error;
        }
        break;
      case "stop": await chats.interrupt(params); break;
      case "options": {
        const permission = params.permission !== undefined ? await chats.setPermission(params) : undefined;
        const selection = await chats.setOptions(params);
        const chat = await summary();
        return { ...selection, chat, permission: chat.permission ?? "default", permissionPendingRestart: permission?.applied === "next_restart" };
      }
      case "recover": await chats.recover(params); break;
    }
    return { ok: true, chat: await summary() };
  }

  for (const method of chatMethods) {
    const command = "remote-chat:" + method;
    commands.set(command, async (value) => {
      const params = object(value ?? {});
      const target = params.hostId ?? params.hostID;
      const parsed = chatHostRequest.safeParse({ id: "mobile", method, params });
      if (!parsed.success || parsed.data.method !== method) throw new RequestError(400, "聊天请求格式无效");
      const result = await run(parsed.data, target === undefined ? undefined : text(target, 200));
      if (!mobileReadCommands.has(command)) await options.changed?.();
      return result;
    });
  }
}

async function registerMobileHostCommands(
  commands: MobileServerOptions["commands"], dataDirectory: string, now: () => number, directEndpoints: () => number,
  sharedCheckpoints?: MobileCheckpoints,
): Promise<MobileHostServices | undefined> {
  // Only the in-process chat handler recognizes this symbol. The phone can send JSON only.
  const readChat = commands.get("mobile:session-chat");
  const services = await readChat?.(mobileHostServices) as MobileHostServices | undefined;
  const cloudProjects = services?.cloudProjects;
  if (cloudProjects) {
    // Prefer the desktop handlers when the IPC registry already shares this store.
    if (!commands.has(cloudChannels.projectsList)) commands.set(cloudChannels.projectsList, () => cloudProjects.list());
    if (!commands.has(cloudChannels.projectsSave)) commands.set(cloudChannels.projectsSave, (value) => cloudProjects.save(value));
    if (!commands.has(cloudChannels.projectsDelete)) commands.set(cloudChannels.projectsDelete, async (value) => {
      const { id } = object(value);
      if (!isValidCloudProjectId(id)) throw new Error("无效的云端项目 ID / Invalid cloud project ID");
      return { removed: await cloudProjects.remove(id) };
    });
  }
  const threadInput = (sessionId: string) => {
    const host = services?.snapshot?.().hosts.find(({ sessions }) => sessions.some(({ id }) => id === sessionId))?.host;
    return host && { hostId: host.id, sessionId };
  };
  const readTranscriptStart = async (sessionId: string) => {
    const input = threadInput(sessionId);
    if (!readChat || !input) return undefined;
    try {
      const chat = await readChat(input) as Awaited<ReturnType<MobileSessionChat["read"]>> | undefined;
      if (chat?.available && "events" in chat) return { agent: chat.agent, identity: chat.identity, entries: chat.events };
    } catch {
      // A closed session or unreachable host has no usable transcript.
      return undefined;
    }
  };
  const readSessionTranscript = async (sessionId: string) => {
    if (!services?.readThreadTail) return readTranscriptStart(sessionId);
    const input = threadInput(sessionId);
    if (!input) return undefined;
    const chat = await services.readThreadTail(input);
    if (chat.available) return { agent: chat.agent, identity: chat.identity, entries: chat.events, start: chat.start };
  };
  const artifacts = new MobileArtifacts({ readSessionTranscript, dataDirectory, now });
  commands.set("mobile:artifacts-list", (value) => artifacts.listArtifacts(value));
  commands.set("mobile:notes-list", (value) => artifacts.listNotes(value));
  commands.set("mobile:notes-save", (value) => artifacts.saveNote(value));
  commands.set("mobile:notes-delete", (value) => artifacts.deleteNote(value));

  const doctorBridge = commands.get(mobileEnvDoctorBridgeCommand)?.(undefined) as MobileEnvDoctorBridge | undefined;
  const doctor = new MobileEnvDoctor({
    checkCliStatus: doctorBridge?.checkCliStatus,
    updateCliTool: doctorBridge?.updateCliTool,
    now,
    getBridgeHealth: async () => {
      const relayConnected = await doctorBridge?.getRelayConnected?.();
      const activeSessions = services?.snapshot?.().hosts.flatMap(({ sessions }) => sessions)
        .filter(({ runtimeState }) => runtimeState !== "disconnected" && runtimeState !== "unavailable").length;
      return { directEndpoints: directEndpoints(), relayConnected, activeSessions };
    },
  });
  commands.set("mobile:cli-status", () => doctor.cliStatus());
  if (doctorBridge?.updateCliTool) commands.set("mobile:cli-update", (value) => doctor.cliUpdate(value));
  commands.set("mobile:env-doctor", () => doctor.doctor());

  if (commands.has("mobile:agent-history") && commands.has("remote-git:worktrees")) return services;
  const hosts = () => services?.snapshot?.().hosts.map(({ host }) => host) ?? [];
  const findHost = (id: string) => hosts().find((host) => host.id === id);
  const git = new MobileGitActions(services?.runner, findHost);
  commands.set("remote-git:worktrees", (value) => git.worktrees(value));
  commands.set("remote-git:worktree-create", (value) => git.worktreeCreate(value));
  commands.set("remote-git:worktree-remove", (value) => git.worktreeRemove(value));
  commands.set("remote-git:issues", (value) => git.issues(value));
  commands.set("remote-git:pr-comments", (value) => git.prComments(value));

  if (!services?.snapshot || !services.runner || commands.has("mobile:agent-history")) return services;
  const { snapshot, runner, backends } = services;
  commands.set("remote-git:commit", (value) => git.commit(value));
  commands.set("remote-git:push", (value) => git.push(value));
  commands.set("remote-git:create-pr", (value) => git.createPr(value));
  commands.set("remote-git:branches", (value) => git.branches(value));
  commands.set("remote-git:checkout", (value) => git.checkout(value));
  commands.set("remote-git:stage", (value) => git.stage(value));
  commands.set("remote-git:discard", (value) => git.discard(value));
  commands.set("remote-git:pr-list", (value) => git.prList(value));
  commands.set("remote-git:pr-merge", (value) => git.prMerge(value));
  const search = new MobileFileSearch(runner, findHost);
  commands.set("remote-files:search", (value) => search.search(value));

  const localHost: HostRecord = {
    id: coreHostId, displayName: "This Mac", address: "127.0.0.1", sshPort: 22, username: "",
    authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  };
  const findFileHost = (id: string) => id === coreHostId ? localHost : findHost(id);
  const localUser = currentLocalUser();
  const checkpointRunner = hostRoutedRunner(runner, new LocalCommandRunner(), (host) => host === localHost || isLocalHost(host, localUser));
  const checkpoints = sharedCheckpoints ?? new MobileCheckpoints(checkpointRunner, findFileHost, dataDirectory, now);
  services.registerCheckpointCapture?.((value) => checkpoints.create(value));
  const files = new MobileFileEditor(runner, findFileHost, (hostId) => {
    const sessions = snapshot().hosts.find(({ host }) => host.id === hostId)?.sessions ?? [];
    return sessions.filter(({ runtimeState }) => runtimeState !== "disconnected" && runtimeState !== "unavailable")
      .flatMap(({ cwd, worktree }) => [cwd, worktree?.path].filter((path): path is string => !!path));
  });
  commands.set("mobile:checkpoint-create", (value) => checkpoints.create(value));
  commands.set("mobile:checkpoint-list", (value) => checkpoints.list(value));
  commands.set("mobile:checkpoint-diff", (value) => checkpoints.diff(value));
  commands.set("mobile:checkpoint-restore", (value) => checkpoints.restore(value));
  commands.set("remote-file:write", (value) => files.write(value));
  commands.set("mobile:session-image-thumb", (value) => files.imageThumb(value));
  const readFile = commands.get("remote-file:read");
  if (readFile) commands.set("remote-file:read", async (value) => {
    const result = await readFile(value) as { kind?: string; content?: string; size?: number } | undefined;
    if (result?.kind !== "text" || typeof result.content !== "string") return result;
    // Restore the leading BOM dropped by the UTF-8 decoder so a client hashing
    // the mobile text gets the same digest as a client using the supplied hash.
    const prefix = result.size === Buffer.byteLength(result.content) + 3 ? "\uFEFF" : "";
    const content = prefix + result.content;
    return { ...result, content, sha256: hash(content) };
  });

  const createTerminal = commands.get(ipcChannels.tmuxCreate), saveSession = commands.get(ipcChannels.sessionCreate);
  const saveLocalSession: NewSessionDependencies["sessions"]["create"] | undefined = saveSession && (async (host, input) => {
    // The public IPC handler completes the keeper handoff for ordinary local sessions.
    const result = await saveSession(input) as CreateSessionResult;
    const session = result.hosts.find((entry) => entry.host.id === host.id)?.sessions.find(({ id }) => id === result.createdSessionId);
    if (!session) throw new Error("The new agent session was not recorded in the workspace.");
    return session;
  });
  const startMobileSession = async (start: StartSessionInput, { label, images }: { label?: string; images?: unknown } = {}) => {
    // Cloud metadata and account identity must never pass through external session:create.
    const create = start.cloud ? services.createInternalSession : saveLocalSession ?? services.createInternalSession;
    if (!backends || !createTerminal || !create) throw new Error("Launching an agent session is unavailable.");
    if (start.cloud?.projectId && !services.cloudProjects) throw new Error("云端项目存储不可用 / Cloud project store unavailable");
    const hostEntry = snapshot().hosts.find(({ host }) => host.id === start.hostId);
    if (!hostEntry) throw new Error("Session host not found.");
    if (images != null) {
      start = await stageSessionImages(start, images, {
        host: hostEntry.host, local: isLocalHost(hostEntry.host, localUser), runner, directory: services.localImageDirectory,
      });
    }
    return startNewSession({
      backends: {
        listAllSessions: (host) => backends.listAllSessions(host),
        get: (id) => backends.get(id),
        createSession: async (_host, input) => await createTerminal(input) as TmuxSessionInfo,
      },
      sessions: { create: (host, input) => create(host, label === undefined ? input : { ...input, name: label }) },
      commands: runner,
      launchDefaults: services.launchDefaults,
      cloudProjects: services.cloudProjects,
      cloudPolicyStore: services.cloudPolicyStore,
      resolveLaunchAccount: services.resolveLaunchAccount,
      aiProxyEnv: services.aiProxyEnv,
      localImageDirectory: services.localImageDirectory,
    }, hostEntry.host, start, hostEntry.sessions.flatMap(savedSessionNames));
  };
  const inspectGit = commands.get(ipcChannels.remoteGitInspect);
  const threadSnapshot = () => {
    const { hosts } = snapshot();
    return {
      hosts: hosts.map(({ host }) => ({ id: host.id, name: host.displayName })),
      sessions: hosts.flatMap(({ sessions }) => sessions.map((session) => ({
        id: session.id, hostID: session.hostId, name: session.displayName ?? session.remoteSessionId,
        cloud: session.cloud,
        directory: session.cwd || session.worktree?.path, agentType: session.agentType, lastActivityAt: session.lastActivityAt,
      }))),
    };
  };
  const globalSearch = new MobileGlobalSearch({ snapshot: threadSnapshot, readSessionTranscript });
  const projectScripts = new MobileProjectScripts({ runner, findHost: findFileHost });
  const handoff = new MobileHandoff({
    snapshot: threadSnapshot,
    readSessionTranscript,
    readInitialRequest: async (sessionId, identity) => {
      const first = await readTranscriptStart(sessionId);
      if (first?.identity === identity) return first.entries.find(({ kind }) => kind === "user")?.text;
    },
    readGitContext: inspectGit && (async (hostId, directory) => {
      const status = await inspectGit({ hostId, directory }) as RemoteGitStatus;
      if (!status.repositoryPath) return undefined;
      return { branch: status.branch, changedFiles: status.changes.map(({ path }) => path) };
    }),
    createWorktree: ({ hostId, directory, branchName }) => git.worktreeCreate(
      { hostId, repoPath: directory, branchName }, { reuseExisting: true },
    ),
    createSession: async ({ hostId, directory, name, agentType, initialPrompt }) => {
      const agent = agentType ?? "codex";
      // The prompt is agent input. A shell session would run it as commands.
      if (!isTerminalAgentId(agent)) throw new Error("Unknown terminal agent.");
      const start = parseStartSessionInput({ hostId, directory, agent, prompt: initialPrompt });
      if (!start.directory) throw new Error("The session needs a working directory.");
      const outcome = await startMobileSession(start, { label: name });
      const launchError = outcome.launchError ?? (outcome.launch !== "sent" ? "The agent launch did not send the first message." : undefined);
      return { sessionId: outcome.session.id, ...(launchError ? { launchError } : {}) };
    },
  });
  commands.set("mobile:global-search", (value) => globalSearch.search(value));
  commands.set("mobile:thread-summary", (value) => handoff.summarizeThread(value));
  commands.set("mobile:project-scripts", (value) => projectScripts.list(value));

  const launch = backends && createTerminal && saveSession ? mobileHistoryLauncher(snapshot, backends, runner, createTerminal, saveSession) : undefined;
  const history = new MobileAgentHistory(hosts, launch);
  commands.set("mobile:agent-history", async (value) => {
    // A directory-wide history request has no target. Never substitute it for a cloud session's history.
    if (value && typeof value === "object" && "sessionId" in value && typeof value.sessionId === "string") {
      const session = snapshot().hosts.flatMap(({ sessions }) => sessions).find(({ id }) => id === value.sessionId);
      const capabilities = sessionCapabilities(session);
      if (!capabilities.canUseLocalTranscript) throw cloudReadOnly(capabilities);
    }
    return history.list(value);
  });
  if (launch) {
    commands.set("mobile:session-resume", (value) => history.start(value, "resume"));
    commands.set("mobile:session-fork", (value) => history.start(value, "fork"));
  }
  if (backends && createTerminal && (saveSession || services.createInternalSession)) {
    commands.set("mobile:session-start", async (value) => {
      const input = mobileCreationInput(value, "mobile:session-start");
      const { agent, cloud, worktreeBase } = input;
      let hostId = input.hostId;
      if (cloud && (hostId === undefined || hostId === "local")) {
        const local = hosts().find((host) => isLocalHost(host, localUser));
        if (!local) throw new Error("云端会话需要本机主机 / Local session host not found.");
        hostId = local.id;
      }
      const normalizedAgent = agent === undefined || (typeof agent === "string" && !agent.trim())
        ? (cloud ? cloudAgentForProvider(cloud.provider) : "shell")
        : typeof agent === "string" && agent.trim().toLowerCase() === "agy"
          ? "antigravity"
          : agent;
      // Translate the phone's worktree options before applying desktop validation.
      if (worktreeBase !== undefined && typeof worktreeBase !== "string") throw new Error("新建会话的 worktreeBase 无效");
      const start = parseStartSessionInput({
        ...input,
        hostId,
        agent: normalizedAgent,
        taskName: input.worktreeTask ?? input.taskName,
        branchName: input.worktreeBranch ?? input.branchName,
        baseRef: worktreeBase || input.baseRef,
      });
      if (isTerminalAgentId(start.agent)) {
        const selection = resolveLaunchSelection(start.agent, { model: start.model, effort: start.effort });
        if (!selection.ok) throw new Error(selection.error);
        start.model = selection.model;
        start.effort = selection.effort;
      }
      const outcome = await startMobileSession(start, { images: input.images });
      return {
        sessionId: outcome.session.id,
        hostId: start.hostId,
        directory: outcome.session.cwd ?? start.directory ?? "",
        launch: outcome.launch,
        ...(outcome.launchError ? { launchError: outcome.launchError } : {}),
        ...(outcome.worktree ? { worktree: outcome.worktree.outcome } : {}),
      };
    });
    commands.set("mobile:session-handoff", (value) => handoff.handoff(value));
    commands.set("mobile:issue-thread-launch", async (value) => {
      // Reject an invalid launch target before the issue handler can create a worktree.
      const { hostId } = object(value);
      if (typeof hostId === "string" && !findHost(hostId)) throw new Error("Session host not found.");
      return handoff.launchIssueThread(value);
    });
  }
  return services;
}

class RequestError extends Error { constructor(readonly status: number, message: string, readonly code?: string) { super(message); } }
function mobileCreationInput(
  value: unknown, command: typeof ipcChannels.sessionCreate | "mobile:session-start",
): Record<string, unknown> & { cloud?: CloudExecutionTarget } {
  const input = object(value);
  if (Object.hasOwn(input, "accountId") || (command === ipcChannels.sessionCreate && Object.hasOwn(input, "cloud"))) {
    throw new RequestError(403, "会话账号由主机选择，session:create 不能指定云端目标。", "cloud_session_desktop_only");
  }
  // An explicit null must not turn a requested cloud launch into a local shell.
  if (Object.hasOwn(input, "cloud")) return { ...input, cloud: parseCloudExecutionTarget(input.cloud) };
  return input;
}
const cloudReadOnly = (capabilities: SessionCapabilities) =>
  new RequestError(403, mobileCloudReadOnlyMessage(capabilities), "cloud_session_read_only");
const projectForbidden = () => new RequestError(403, "此设备没有该项目的访问权限", "project_forbidden");
const readOnlyForbidden = () => new RequestError(403, "此设备只有读取权限", "device_read_only");
function projectRestricted(device: Device): boolean {
  return device.restrictProjects === true || device.allowedProjectIds !== undefined;
}
function restricted(device: Device): boolean {
  return device.accessMode === "read-only" || projectRestricted(device);
}
function supportsScopedCommand(command: string): boolean {
  return scopedSessionReads.has(command) || scopedTaskCommands.has(command) || scopedFileReads.has(command);
}
const terminalAttachmentExpired = () => new RequestError(404, "终端连接已结束，请重新打开会话", "terminal_attachment_expired");
const MAX_PENDING_WRITES = 128;
const DEFAULT_WRITE_WAIT_MS = 120_000;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

function acceptsGzip(header?: string): boolean {
  return header?.split(",").some((entry) => {
    const match = /^gzip(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/iu.exec(entry.trim());
    return !!match && (match[1] === undefined || Number(match[1]) > 0);
  }) ?? false;
}

// Compare a freshly scoped projection with the last wire value. Projectors may reuse mutable
// records, omit optional fields or return new objects. The strong ETag also covers key order.
function matchesWorkspaceJson(current: unknown, wire: unknown): boolean {
  if (current === wire) return true;
  if (!current || !wire || typeof current !== "object" || typeof wire !== "object" || "toJSON" in current) return false;
  if (Array.isArray(current)) {
    if (!Array.isArray(wire) || current.length !== wire.length) return false;
    for (let i = 0; i < current.length; i++) if (!matchesWorkspaceJson(current[i], wire[i])) return false;
    return true;
  }
  if (Array.isArray(wire) || Object.getPrototypeOf(current) !== Object.prototype) return false;
  const keys = Object.keys(wire);
  let i = 0;
  for (const key of Object.keys(current)) {
    const value = (current as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (keys[i++] !== key || !matchesWorkspaceJson(value, (wire as Record<string, unknown>)[key])) return false;
  }
  return i === keys.length;
}

class EncodedWorkspace {
  readonly prefix: string;
  private readonly digest;
  private parsed?: { workspace?: unknown };
  private readonly json: string;

  constructor(readonly device: Device, workspace: unknown) {
    this.json = JSON.stringify({ workspace });
    this.prefix = this.json === "{}" ? "{" : this.json.slice(0, -1) + ",";
    this.digest = createHash("sha256").update(this.prefix);
  }

  matches(device: Device, workspace: unknown): boolean {
    if (device !== this.device) return false;
    this.parsed ??= JSON.parse(this.json);
    return matchesWorkspaceJson(workspace, this.parsed?.workspace);
  }

  etag(suffix: string): string {
    return `"${this.digest.copy().update(suffix).digest("hex").slice(0, 24)}"`;
  }
}
const secret = (): string => randomBytes(32).toString("base64url");
function requestFingerprint(body: Record<string, unknown>): string {
  // A resend can encode the same JSON object with a different key order.
  return hash(JSON.stringify(body, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  }));
}
function same(a: string, b: string): boolean { return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError(400, "请求格式无效");
  return input as Record<string, unknown>;
}
function text(input: unknown, limit = 256): string {
  if (typeof input !== "string" || !input.length || input.length > limit || input.includes("\0")) throw new RequestError(400, "字段无效");
  return input;
}
function dimension(input: unknown): number {
  if (!Number.isSafeInteger(input) || Number(input) < 2 || Number(input) > 500) throw new RequestError(400, "终端尺寸无效");
  return Number(input);
}

export class MobileServer {
  private server?: Server;
  private lanServer?: Server;
  private lanEndpoint?: MobileDirectEndpoint;
  private active = false;
  private failClosed = false;
  private readonly blockedStores = new Set<MobileTransport>();
  private readonly dirtyRevocations = new Set<MobileTransport>();
  private readonly dirtyPairRollbacks = new Set<MobileTransport>();
  private retryingPairRollbacks = false;
  private devicesLoaded = false;
  private devicesLoading?: Promise<void>;
  private devices: Device[] = [];
  private relayDevices: RelayDevice[] = [];
  private relayPairing?: RelayPairing;
  private bridge?: MuxHttpBridge;
  private readonly inFlight = new Map<ServerResponse, { req: IncomingMessage; device: Device }>();
  private readonly directSockets = new Map<IncomingMessage["socket"], string>();
  private readonly eventStreams = new Map<ServerResponse, Device>();
  private readonly pendingEvents = new Map<string, MobilePushEvent>();
  private eventFlush?: ReturnType<typeof setTimeout>;
  private eventKeepalive?: ReturnType<typeof setInterval>;
  private eventAuthorization?: ReturnType<typeof setInterval>;
  private readonly pendingPairs = new Set<Promise<void>>();
  private readonly pendingGuestRequests = new Set<Promise<boolean>>();
  private readonly pendingRelayDevices = new Set<RelayDevice>();
  private authEpoch = 0;
  private globalAttempts?: { count: number; at: number };
  private pairing?: Pairing;
  private readonly replayBudget = new TerminalReplayBudget();
  private hostServices?: MobileHostServices;
  private streams = new Map<string, TerminalStream>();
  private readonly terminalMirrors = new TerminalMirrors();
  private requests = new Map<string, { fingerprint: string; result: Promise<unknown>; completedAt?: number }>();
  private readonly opening = new Map<string, Set<PendingTerminal>>();
  private readonly transfers = new Map<AbortController, { deviceId: string; hostId?: string }>();
  private incomingBodies = new Map<IncomingMessage, string>();
  private attempts = new Map<string, { count: number; at: number }>();
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private unsubscribe: Array<() => void> = [];
  private writeQueue = Promise.resolve();
  private readonly now: () => number;
  private readonly guestLinks: MobileGuestLinksManager;
  private readonly fingerprint?: string;
  private readonly workspaceInstanceID = randomUUID();
  private workspaceRevision = 0;
  private encodedWorkspace?: EncodedWorkspace;
  private boundPort = 0;
  constructor(private options: MobileServerOptions) {
    this.now = options.now ?? Date.now;
    this.guestLinks = new MobileGuestLinksManager({
      dataDirectory: options.dataDirectory,
      now: this.now,
      readThread: async (threadId) => {
        const target = await this.guestChatTarget(threadId);
        if (!target) return;
        const chat = target.services.readThreadTail
          ? await target.services.readThreadTail(target.input).catch(() => undefined)
          : await this.readGuestChat(target.input);
        if (!chat?.available) return;
        return {
          identity: chat.identity,
          title: target.title,
          messages: chat.events.flatMap((event) => event.kind === "user" || event.kind === "assistant" ? [{
            id: event.id, author: event.kind, text: event.text,
            createdAt: "at" in event && typeof event.at === "string" ? Date.parse(event.at) : null,
          }] : []),
        };
      },
      getProviderSecrets: async () => {
        const readSecrets = options.commands.get(mobileGuestLinkSecretsCommand);
        return readSecrets ? await readSecrets(undefined) as readonly string[] : [];
      },
    });
    if (options.certificate) this.fingerprint = createHash("sha256").update(new X509Certificate(options.certificate).raw).digest("hex");
  }
  private async guestChatTarget(sessionId: string) {
    const services = await this.options.commands.get("mobile:session-chat")?.(mobileHostServices) as MobileHostServices | undefined;
    const host = services?.snapshot?.().hosts.find(({ sessions }) => sessions.some(({ id }) => id === sessionId));
    const session = host?.sessions.find(({ id }) => id === sessionId);
    if (!services || !host || !session) return;
    return { services, input: { hostId: host.host.id, sessionId }, title: session.displayName || session.remoteSessionId };
  }
  private async readGuestChat(input: { hostId: string; sessionId: string }) {
    try {
      const result = await this.options.commands.get("mobile:session-chat")?.(input) as Awaited<ReturnType<MobileSessionChat["read"]>> | undefined;
      if (result?.available && "events" in result) return result;
    } catch {
      // A session may close after it was found in the live workspace.
    }
  }
  private projectScope(device: Device): ProjectScope | undefined {
    if (!projectRestricted(device)) return undefined;
    return mobileProjectScope(this.options.snapshot(), device.allowedProjectIds ?? [], this.options.resolveProject);
  }
  private workspaceResponse(device: Device, advanceRevision = true) {
    // Capture and number synchronously at response time, after any command has
    // completed. HTTP completion order and command start order can both differ.
    const workspace = this.projectScope(device)?.workspace ?? this.options.snapshot();
    const revision = advanceRevision ? ++this.workspaceRevision : this.workspaceRevision;
    return { workspace, sync: { instanceID: this.workspaceInstanceID, revision } };
  }
  private commandWorkspace(device: Device, body: Record<string, unknown>) {
    // Opt-in only. Existing phones rely on a full workspace and monotonically
    // increasing sync stamp after every command, even a read.
    if (body.responseMode === "result-only") return {};
    if (body.responseMode !== "delta") return this.workspaceResponse(device);

    const scope = JSON.stringify([this.workspaceInstanceID, device.id, device.accessMode, device.allowedProjectIds]);
    const source = projectRestricted(device) ? undefined : this.options.workspaceSourceVersion?.();
    let workspace: unknown;
    let workspaceRevision: string;
    if (source !== undefined) {
      workspaceRevision = hash(JSON.stringify([scope, source]));
      if (body.knownWorkspaceRevision !== workspaceRevision) workspace = this.options.snapshot();
    } else {
      // Re-evaluate project bindings and permissions on every scoped request.
      workspace = this.projectScope(device)?.workspace ?? this.options.snapshot();
      if (!this.encodedWorkspace?.matches(device, workspace)) this.encodedWorkspace = new EncodedWorkspace(device, workspace);
      workspaceRevision = this.encodedWorkspace.etag(scope).slice(1, -1);
    }
    if (body.knownWorkspaceRevision === workspaceRevision) return { workspaceRevision, workspaceUnchanged: true };
    return { workspaceRevision, workspace, sync: { instanceID: this.workspaceInstanceID, revision: ++this.workspaceRevision } };
  }

  private capabilities(device?: Device): string[] {
    const readOnly = device?.accessMode === "read-only";
    const scoped = device !== undefined && projectRestricted(device);
    const limited = readOnly || scoped;
    return [
      "mobile:command-response-mode",
      ...[...mobileCommands].filter((name) => this.options.commands.has(name) &&
        (!readOnly || mobileReadCommands.has(name)) &&
        (!scoped || supportsScopedCommand(name))),
      // This flag extends session-start's input. It is not a separate callable command.
      ...(!limited && this.hostServices?.createInternalSession && this.options.commands.has("mobile:session-start")
        ? ["mobile:cloud-session-start"] : []),
      ...(!limited ? ["mobile:warm-terminal-pool", "mobile:terminal-resume", "mobile:terminal-stream"] : []),
      ...(!scoped ? ["mobile:events"] : []),
      ...(!scoped && this.directEndpoints().length ? ["mobile:direct-upgrade"] : []),
      ...(!limited && this.options.terminalDiscussion ? ["mobile:terminal-context"] : []),
      ...(!limited && this.options.terminalDiscussionOnce ? ["mobile:terminal-discussion-create"] : []),
      ...(this.options.files?.supportsFolders ? ["mobile:folder-transfer"] : []),
      ...(!limited && this.options.voiceLibrary ? ["mobile:voice-import"] : []),
      ...(!limited && this.options.previews ? ["mobile:preview"] : []),
      ...(!limited && this.options.simulators ? ["mobile:simulator-direct", "mobile:simulator-rtc"] : []),
      ...(!limited && this.options.simulators?.supportsMacWindows ? ["mobile:mac-window-direct"] : []),
      ...(this.options.relayFingerprint ? ["mobile:relay"] : []),
    ];
  }
  async start(): Promise<void> {
    if (this.active) return;
    if (this.failClosed) throw new Error("上次撤销未能保存，请重试撤销");
    this.hostServices = await registerMobileHostCommands(this.options.commands, this.options.dataDirectory, this.now, () => this.directEndpoints().length, this.options.checkpoints);
    const workspace = new MobileWorkspaceTools({
      hubVersion: this.options.version, now: this.now,
    });
    this.options.commands.set("remote-mcp:list", (value) => workspace.mcpList(value));
    this.options.commands.set("mobile:mcp-list", (value) => workspace.mcpList(value ?? {}));
    this.options.commands.set("remote-mcp:toggle", (value) => workspace.mcpToggle(value));
    this.options.commands.set("remote-preview:ports", (value) => workspace.previewPorts(value));
    this.options.commands.set("mobile:diagnostics", (value, capabilities = this.capabilities()) => workspace.diagnostics(value, capabilities));
    await this.loadDevices();
    // A new listener must not accept completions from requests on a stopped instance.
    this.devices = this.devices.map((device) => ({ ...device }));
    this.relayDevices = this.relayDevices.map((device) => ({ ...device }));
    await mkdir(this.options.dataDirectory, { recursive: true, mode: 0o700 });
    await rm(join(this.options.dataDirectory, "transfers"), { recursive: true, force: true });
    if (this.options.relayFingerprint) {
      const internalHttpServer = createHttpServer((req, res) => { void this.handle(req, res, "relay"); });
      internalHttpServer.maxHeadersCount = 30;
      internalHttpServer.keepAliveTimeout = 30_000;
      this.bridge = new MuxHttpBridge(internalHttpServer);
    }
    if (this.options.address && this.options.certificate && this.options.privateKey) {
      const server = this.server = createServer({ cert: this.options.certificate, key: this.options.privateKey, minVersion: "TLSv1.2", noDelay: true },
        (req, res) => { void this.handle(req, res, "tailscale"); });
      server.requestTimeout = 5 * 60_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 30_000;
      server.maxHeadersCount = 30;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(this.options.port ?? 48847, this.options.address, () => {
            server.removeListener("error", reject);
            const address = server.address();
            if (address && typeof address !== "string") this.boundPort = address.port;
            resolve();
          });
        });
      } catch (error) {
        this.server = undefined;
        if (!this.bridge) throw error;
        console.warn("Tailscale 手机端口不可用，正在使用自建中继");
      }
    }
    await this.startLan();
    this.active = true;
    this.unsubscribe = [
      this.terminalMirrors.onShellEvent((event) => this.shellEvent(event)),
      this.options.terminal.onData((chunk) => {
        const { connectionId, data, reset } = chunk;
        const stream = this.streams.get(connectionId);
        if (!stream) return;
        if (reset) this.bindTerminalScreen(stream);
        if (!stream.authority) this.terminalMirrors.write(connectionId, data, chunk);
        if (data && !reset) this.options.terminalActivity?.(stream.sessionId, "output");
        const text = reset ? "\x18\x1bc" + data : data;
        if (!text.length) return;
        if (reset) stream.truncatedAt = chunk.scrollbackTruncated || chunk.hasOlderHistory ? stream.replay.seq + 1 : undefined;
        stream.replay.append(text, !!reset);
        stream.wake?.();
        stream.subscriber?.schedule();
      }),
      this.options.terminal.onExit(({ connectionId, exitCode, reason }) => {
        const stream = this.streams.get(connectionId);
        if (!stream) return;
        // Only the link to the program broke. A phone that loses its stream opens the session again; one
        // that is told an exit code does not.
        if (reason !== undefined && reason !== "process-exit") { this.closeStream(connectionId); return; }
        stream.exitCode = exitCode;
        this.options.terminalInput?.clearPasteSource?.(stream.sessionId, `mobile:${stream.connectionId}`);
        stream.wake?.();
        stream.subscriber?.schedule();
      }),
    ];
    this.cleanupTimer = setInterval(() => this.cleanup(), 10_000);
    this.cleanupTimer.unref();
    const unsubscribeEvents = this.options.subscribeEvents?.((event) => this.queueEvent(event));
    if (unsubscribeEvents) this.unsubscribe.push(unsubscribeEvents);
    this.eventKeepalive = setInterval(() => this.broadcastEvent({ type: "ping", ts: this.now() }), 25_000).unref();
    this.eventAuthorization = setInterval(() => {
      for (const [res, device] of this.eventStreams) if (!this.isAuthorized(device)) this.closeEventStream(res);
    }, 1_000).unref();
  }
  private async startLan(): Promise<void> {
    const { lanAddress, lanCertificate, lanPrivateKey, lanPort } = this.options;
    if (!lanAddress || !lanCertificate || !lanPrivateKey) return;
    try {
      const fingerprint = createHash("sha256").update(new X509Certificate(lanCertificate).raw).digest("hex");
      const server = createServer({ cert: lanCertificate, key: lanPrivateKey, minVersion: "TLSv1.2", noDelay: true },
        (req, res) => { void this.handle(req, res, "tailscale"); });
      server.requestTimeout = 5 * 60_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 30_000;
      server.maxHeadersCount = 30;
      const port = await new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(lanPort ?? 0, lanAddress, () => {
          server.removeListener("error", reject);
          resolve((server.address() as { port: number }).port);
        });
      });
      this.lanServer = server;
      this.lanEndpoint = { url: `https://${lanAddress}:${port}`, fingerprint, kind: "lan" };
    } catch (error) {
      console.warn("局域网手机端口不可用", error);
    }
  }
  get httpsURL(): string | undefined {
    return this.server && this.boundPort ? `https://${this.options.publicHost ?? this.options.address}:${this.boundPort}` : undefined;
  }
  get boundTailscaleAddress(): string | undefined {
    return this.server && this.boundPort ? this.options.address : undefined;
  }
  get boundLanAddress(): string | undefined {
    return this.lanServer && this.lanEndpoint ? this.options.lanAddress : undefined;
  }
  get url(): string { return this.httpsURL ?? "https://moshi.local"; }
  directEndpoints(): MobileDirectEndpoint[] {
    if (!this.active) return [];
    const endpoints: MobileDirectEndpoint[] = [];
    if (this.lanEndpoint) endpoints.push({ ...this.lanEndpoint });
    const url = this.httpsURL;
    if (url && this.fingerprint) endpoints.push({ url, fingerprint: this.fingerprint, kind: "tailscale" });
    return endpoints;
  }
  get authorizationBlocked(): boolean { return this.failClosed || this.blockedStores.size > 0; }
  get hasUnpersistedRevocations(): boolean { return this.failClosed; }
  private isBlocked(transport: MobileTransport): boolean { return this.failClosed || this.blockedStores.has(transport); }
  isDeviceAuthorized(deviceId: string): boolean {
    // Existing out-of-request consumers deliver workspace-wide push data or authorize voice actions.
    return [...this.devices, ...this.relayDevices].some((device) =>
      device.id === deviceId && !restricted(device) && this.isAuthorized(device));
  }
  get connectedDevices(): number { return this.pairedDevices.length; }
  get pairedDevices(): PairedDevice[] {
    return this.listDevices(this.devices, "tailscale").concat(
      this.listDevices(this.relayDevices.filter((device) => !this.options.relayFingerprint || device.identityScope === this.options.relayFingerprint), "relay"));
  }
  private listDevices(devices: Device[], transport: MobileTransport): PairedDevice[] {
    return devices.filter((d) => d.expiresAt > this.now()).map((device) =>
      ({ id: device.id, name: device.name, expiresAt: device.expiresAt, transport, ...copyMobilePermissions(device) }));
  }
  attachRelaySession(session: StreamMuxSession, metadata: RelaySessionMetadata): void {
    const bridge = this.bridge;
    if (!this.active || this.isBlocked("relay") || !bridge) { session.close(); return; }
    const deviceId = metadata.deviceId;
    if (!deviceId || (deviceId !== "pairing" && !this.relayDevices.some((device) => device.id === deviceId && this.isAuthorized(device)))) {
      session.close();
      return;
    }
    session.on("stream", (stream: RelayMuxStream) => {
      bridge.attach(stream, metadata);
    });
  }
  relayAllowlist(): RelayAllowlist {
    if (this.isBlocked("relay")) return { devices: [] };
    const pairing = this.relayPairing;
    return {
      devices: this.relayDevices.filter((d) => d.identityScope === this.options.relayFingerprint && d.expiresAt > this.now() && !this.pendingRelayDevices.has(d))
        .map((d) => ({ deviceId: d.id, tokenHash: d.relayAccessHash, expiresAt: new Date(d.expiresAt).toISOString() })),
      ...(pairing && pairing.expiresAt > this.now() ? { pairing: { hash: pairing.accessHash, expiresAt: new Date(pairing.expiresAt).toISOString() } } : {}),
    };
  }
  closeHost(hostId: string): void {
    this.options.previews?.closeHost(hostId);
    for (const pending of this.opening.values()) {
      for (const entry of pending) if (entry.hostId === hostId) entry.cancelled = true;
    }
    for (const [controller, transfer] of this.transfers) if (transfer.hostId === hostId) controller.abort();
    for (const [id, stream] of this.streams) if (stream.hostId === hostId) this.closeStream(id);
  }
  createPairing(permissions: MobilePermissions = {}): string {
    const grant = pairingPermissions(permissions);
    if (!this.active || this.isBlocked("tailscale") || !this.httpsURL || !this.fingerprint) throw new Error("Tailscale 手机连接尚未就绪");
    const code = secret();
    this.pairing = { hash: hash(code), expiresAt: this.now() + 10 * 60_000, permissions: grant };
    const parameters = new URLSearchParams({ url: this.httpsURL, fingerprint: this.fingerprint, code });
    return `moshi://pair?${parameters}`;
  }
  async createRelayPairing(endpoint: { serverId: string; publicKeyB64Url: string; url: string; fingerprint?: string }, permissions: MobilePermissions = {}): Promise<string> {
    const grant = pairingPermissions(permissions);
    if (!this.active || this.isBlocked("relay") || !this.options.onRelayAllowlistChanged) throw new Error("中继尚未连接");
    const code = secret();
    const access = secret();
    const pairing = { hash: hash(code), accessHash: hash(access), expiresAt: this.now() + 10 * 60_000, used: false, permissions: grant };
    this.relayPairing = pairing;
    try {
      await this.syncRelay(true);
      if (!this.active || this.isBlocked("relay") || this.relayPairing !== pairing) throw new Error("配对信息已失效");
    } catch (error) {
      if (this.relayPairing === pairing) this.relayPairing = undefined;
      throw error;
    }
    const parameters = new URLSearchParams({ v: "2", id: endpoint.serverId, pk: endpoint.publicKeyB64Url, relay: endpoint.url, ra: access, code });
    if (endpoint.fingerprint) parameters.set("rf", endpoint.fingerprint);
    return `moshi://pair?${parameters}`;
  }
  private syncRelay(requireConnection = false): Promise<void> {
    return this.options.onRelayAllowlistChanged?.(this.relayAllowlist(), requireConnection) ?? Promise.resolve();
  }
  revokeAll(): Promise<void> { return this.revoke(); }
  revokeDevice(deviceId: string): Promise<void> { return this.revoke(deviceId); }
  private async revoke(deviceId?: string): Promise<void> {
    if (deviceId) await this.loadDevices();
    else await this.devicesLoading;
    ++this.authEpoch;
    const targets = (devices: Device[]) => devices.filter((device) => !deviceId || device.id === deviceId);
    const https = targets(this.devices);
    const relay = targets(this.relayDevices);
    const revoked = new Set([...https, ...relay].map(({ id }) => id));
    if (deviceId) revoked.add(deviceId);
    this.devices = this.devices.filter((d) => !revoked.has(d.id));
    this.relayDevices = this.relayDevices.filter((d) => !revoked.has(d.id));
    if (!deviceId) {
      this.devicesLoaded = true;
      this.pairing = undefined;
      this.relayPairing = undefined;
    }
    this.cancelResources("revoked", deviceId);
    if (!deviceId || https.length) this.dirtyRevocations.add("tailscale");
    if (!deviceId || relay.length) this.dirtyRevocations.add("relay");
    const saved = [...this.dirtyRevocations];
    try {
      await this.saveDevices(saved);
      for (const transport of saved) {
        this.dirtyRevocations.delete(transport);
        this.blockedStores.delete(transport);
      }
      this.failClosed = false;
    } catch {
      this.failClosed = true;
      this.cancelResources("revoked");
      await this.syncRelay().catch(() => undefined);
      throw new Error("无法保存手机授权撤销，手机连接已拒绝所有请求，请重试撤销");
    }
    const sync = this.syncRelay();
    try { await sync; } finally {
      try { await this.options.notifications?.revoke(deviceId); }
      catch { console.warn("手机访问已撤销，APNs 注册清理失败"); }
    }
  }
  private cancelResources(reason: "revoked" | "shutdown", deviceId?: string): void {
    const matches = (owner: string | undefined) => !deviceId || owner === deviceId;
    if (matches(this.encodedWorkspace?.device.id)) this.encodedWorkspace = undefined;
    this.closeEventStreams(deviceId);
    this.options.onRelayDisconnectDevice?.(reason, deviceId);
    for (const [request, owner] of this.incomingBodies) if (matches(owner)) request.destroy();
    for (const [controller, transfer] of this.transfers) if (matches(transfer.deviceId)) controller.abort();
    for (const [owner, pending] of this.opening) if (matches(owner)) {
      for (const entry of pending) entry.cancelled = true;
    }
    for (const [id, stream] of this.streams) if (matches(stream.owner)) this.closeStream(id);
    for (const [key] of this.requests) if (matches(key.slice(0, key.indexOf(":")))) this.requests.delete(key);
    const activeSockets = new Set<IncomingMessage["socket"]>();
    for (const [res, { req, device }] of this.inFlight) {
      activeSockets.add(req.socket);
      if (!matches(device.id) || res.destroyed) continue;
      if (reason === "revoked" && req.complete && !res.headersSent) {
        res.setHeader("Connection", "close");
        res.statusCode = 401;
        void this.reply(res, { error: "设备授权已失效，请重新配对" }, req).catch(() => res.destroy());
      } else res.destroy();
    }
    for (const [socket, owner] of this.directSockets) {
      if (matches(owner) && !activeSockets.has(socket)) socket.destroy();
    }
    this.options.previews?.revoke(deviceId);
    this.options.simulators?.revoke(deviceId);
  }
  async stop(): Promise<void> {
    this.active = false;
    ++this.authEpoch;
    this.options.previews?.stop();
    this.options.simulators?.stop();
    clearInterval(this.cleanupTimer);
    clearInterval(this.eventKeepalive);
    clearInterval(this.eventAuthorization);
    clearTimeout(this.eventFlush);
    this.eventFlush = undefined;
    this.pendingEvents.clear();
    this.cancelResources("shutdown");
    this.unsubscribe.forEach((off) => off()); this.unsubscribe = [];
    this.pairing = undefined;
    this.relayPairing = undefined;
    this.bridge?.close();
    this.bridge = undefined;
    const server = this.server; this.server = undefined;
    const lanServer = this.lanServer; this.lanServer = undefined;
    this.lanEndpoint = undefined;
    await Promise.all([server, lanServer].map((listener) => listener && new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections();
    })));
    await Promise.allSettled([...this.pendingPairs, ...this.pendingGuestRequests]);
    await this.writeQueue.catch(() => undefined);
  }
  private closeStream(id: string): void {
    const stream = this.streams.get(id);
    stream?.subscriber?.destroy();
    stream?.wake?.();
    if (stream) {
      this.options.terminalInput?.clearPasteSource?.(stream.sessionId, `mobile:${stream.connectionId}`);
      stream.unsubscribeShell?.();
      stream.replay.clear();
    }
    this.streams.delete(id);
    this.terminalMirrors.close(id);
    if (stream) this.options.terminalActivity?.(stream.sessionId, "close");
    this.options.terminal.close(id);
  }
  private loadDevices(): Promise<void> {
    if (this.devicesLoaded) return Promise.resolve();
    this.devicesLoading ??= Promise.allSettled([
      readMobileDevices(this.options.dataDirectory, "tailscale"),
      readMobileDevices(this.options.dataDirectory, "relay"),
    ]).then(([https, relay]) => {
      this.devices = https.status === "fulfilled" ? https.value : [];
      this.relayDevices = relay.status === "fulfilled" ? relay.value : [];
      if (https.status === "rejected") this.blockedStores.add("tailscale");
      if (relay.status === "rejected") this.blockedStores.add("relay");
      this.devicesLoaded = true;
    }).finally(() => { this.devicesLoading = undefined; });
    return this.devicesLoading;
  }
  private saveDevices(transports: MobileTransport[]): Promise<void> {
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => {
      for (const transport of transports) {
        const devices = transport === "relay" ? this.relayDevices : this.devices;
        await writeMobileFile(devicePath(this.options.dataDirectory, transport), JSON.stringify(devices));
        this.dirtyPairRollbacks.delete(transport);
      }
    });
    return this.writeQueue;
  }
  private cleanup(): void {
    if (this.dirtyPairRollbacks.size && !this.retryingPairRollbacks) {
      const pending = [...this.dirtyPairRollbacks].filter((transport) => !this.isBlocked(transport));
      if (pending.length) {
        this.retryingPairRollbacks = true;
        void this.saveDevices(pending).catch(() => undefined).finally(() => { this.retryingPairRollbacks = false; });
      }
    }
    for (const [id, stream] of this.streams) {
      if (!stream.wake && !stream.subscriber && this.now() - stream.touchedAt >= TERMINAL_IDLE_MS) this.closeStream(id);
    }
    for (const [key, record] of this.requests) if (record.completedAt !== undefined && this.now() - record.completedAt > 10 * 60_000) this.requests.delete(key);
    for (const [key, attempt] of this.attempts) if (this.now() - attempt.at > 60_000) this.attempts.delete(key);
  }
  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new RequestError(415, "需要 JSON 请求");
    // Quick edits can expand sixfold in JSON. The same ceiling fits eight compressed phone photos.
    const limit = req.url === "/v1/command" ? 6 * MOBILE_FILE_WRITE_BYTES + 32 * 1024 : 1_000_000;
    const chunks: Buffer[] = []; let size = 0;
    for await (const data of req) {
      size += data.length;
      if (size > limit) throw new RequestError(413, "请求过大");
      chunks.push(data);
    }
    let parsed: Record<string, unknown>;
    try { parsed = object(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
    catch { throw new RequestError(400, "请求格式无效"); }
    if (size > 1_000_000 && (typeof parsed.command !== "string" || !largeBodyCommands.has(parsed.command))) {
      throw new RequestError(413, "请求过大");
    }
    return parsed;
  }
  private authenticate(req: IncomingMessage, transport: MobileTransport): Device {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ") || authorization.length > 200) throw new RequestError(401, "请重新与 Mac 配对");
    const tokenHash = hash(authorization.slice(7));
    const now = this.now();
    const matches = (candidate: Device) => candidate.expiresAt > now && same(candidate.hash, tokenHash);
    const directDevice = transport !== "relay" && !this.isBlocked("tailscale") ? this.devices.find(matches) : undefined;
    const relayOwner = req.socket instanceof MuxStreamSocket ? req.socket.metadata?.deviceId : undefined;
    const device = directDevice ?? (this.options.relayFingerprint && !this.isBlocked("relay")
      ? this.relayDevices.find((candidate) => candidate.identityScope === this.options.relayFingerprint
        && (transport !== "relay" || relayOwner === candidate.id) && matches(candidate))
      : undefined);
    if (!device) throw new RequestError(401, "设备授权已失效，请重新配对");
    return device;
  }
  private ownedStream(id: string, device: Device): TerminalStream {
    this.requireActive(device);
    const stream = this.streams.get(id);
    if (!stream || stream.owner !== device.id) throw terminalAttachmentExpired();
    stream.touchedAt = this.now(); return stream;
  }
  private workspaceSession(hostId: string, sessionId: string) {
    const workspace = this.options.snapshot() as Partial<ReturnType<typeof mobileSnapshot>> | undefined;
    return workspace?.sessions?.find((session) => session.id === sessionId && session.hostID === hostId);
  }
  private terminalCapabilities(hostId: string, sessionId: string, attachedProvider?: CloudProviderOrUnknown) {
    // Use the live main-process record without rebuilding the phone's entire workspace on each key.
    let provider = attachedProvider;
    if (provider !== "unknown") {
      const snapshot = this.hostServices?.snapshot?.();
      const live = snapshot
        ? snapshot.hosts.find(({ host }) => host.id === hostId)?.sessions.find(({ id }) => id === sessionId)?.cloud?.provider
        : this.workspaceSession(hostId, sessionId)?.cloudProvider;
      provider = live ?? attachedProvider;
    }
    return sessionCapabilities(provider ? { cloud: { provider } } : undefined);
  }
  private writeTerminal(stream: TerminalStream, data: string): void {
    const { connectionId, hostId, sessionId } = stream;
    // Rejected input must not interrupt a probe.
    if (stream.exitCode !== undefined || this.streams.get(connectionId) !== stream) throw terminalAttachmentExpired();
    const capabilities = this.terminalCapabilities(hostId, sessionId, stream.cloudProvider);
    stream.cloudProvider = capabilities.cloudProvider;
    if (!canWriteMobileTerminal(capabilities, data)) throw cloudReadOnly(capabilities);
    const write = () => {
      this.options.terminal.write(connectionId, data);
      if (/[\r\n]/u.test(data)) this.options.terminalActivity?.(sessionId, "input");
    };
    if (this.options.terminalInput) this.options.terminalInput.writeForSession(sessionId, data, write, `mobile:${connectionId}`);
    else write();
  }
  private async scopedFilePath(scope: ProjectScope, hostId: unknown, path: unknown): Promise<string> {
    // This resolver runs on the Mac. An SSH host requires a scope-aware filesystem adapter.
    if (typeof path !== "string" || path.length > 4096 || path.trim() !== path ||
        !scope.workspace.hosts.some((host) => host.id === hostId && host.isLocal === true)) throw projectForbidden();
    const roots = scope.roots.filter((root) => root.hostId === hostId && mobilePathWithin(root.path, path));
    if (!roots.length) throw projectForbidden();
    const canonical = await realpath(path).catch(() => undefined);
    const canonicalRoots = await Promise.all(roots.map((root) => realpath(root.path).catch(() => undefined)));
    if (!canonical || canonical.trim() !== canonical ||
        !canonicalRoots.some((root) => root !== undefined && mobilePathWithin(root, canonical))) throw projectForbidden();
    return canonical;
  }
  private async scopedCommandInput(scope: ProjectScope, command: string, value: unknown): Promise<unknown> {
    if (!supportsScopedCommand(command)) throw projectForbidden();
    const input = object(value);
    const { sessions, tasks } = scope.workspace;
    if (scopedSessionReads.has(command)) {
      if (!sessions.some((session) => session.id === input.sessionId && session.hostID === input.hostId)) throw projectForbidden();
      return input;
    }
    if (scopedFileReads.has(command)) {
      return { ...input, path: await this.scopedFilePath(scope, input.hostId, input.path) };
    }
    if (command !== "mobile:task-create" && !tasks.some((task) => task.id === input.taskId)) throw projectForbidden();
    if (command !== "mobile:task-read") {
      // Both creation and edits must be attached to an authorized session after the change.
      const task = object(input.task);
      if (!sessions.some((session) => session.id === task.sessionId)) throw projectForbidden();
    }
    return input;
  }
  private openBinaryTerminalStream(req: IncomingMessage, res: ServerResponse, device: Device): void {
    const { searchParams } = new URL(req.url!, this.url);
    const id = text(searchParams.get("connectionID"));
    const stream = this.ownedStream(id, device);
    const rawCursor = searchParams.get("cursor");
    let cursor = Number(rawCursor);
    if (!rawCursor || !/^\d+$/u.test(rawCursor) || !Number.isSafeInteger(cursor) || cursor > stream.replay.seq) {
      throw new RequestError(400, "终端游标无效");
    }
    const relay = req.socket instanceof MuxStreamSocket;
    const maxBytes = relay ? TERMINAL_RELAY_FRAME_BYTES : TERMINAL_DIRECT_FRAME_BYTES;
    const resync = searchParams.get("resync") === "1";
    let heartbeatDue = cursor === stream.replay.seq;
    let flushing = false;
    let blocked = false;
    let flushTimer: NodeJS.Timeout | undefined;

    const onDrain = () => { blocked = false; void flush(); };
    const write = async (type: TerminalFrameType, payload?: Buffer, flags?: number) => {
      // One in-flight frame per stream. A replacement subscriber or revocation
      // can win while libuv compresses a large viewport.
      const frame = await terminalFrame(type, cursor, payload, flags);
      if (res.destroyed || res.writableEnded || stream.subscriber !== subscriber) return;
      this.requireActive(device);
      if (!res.write(frame)) {
        blocked = true;
        res.once("drain", onDrain);
      }
    };
    const flush = async () => {
      if (blocked || flushing || res.destroyed || res.writableEnded) return;
      flushing = true;
      try {
        this.requireActive(device);
        stream.touchedAt = this.now();
        while (!blocked && !res.destroyed && !res.writableEnded && stream.subscriber === subscriber) {
          if (cursor < stream.replay.discardedThrough) {
            // Capture the cursor at the mirror's parser barrier and check for
            // output that arrived during serialization on the next pass.
            const snapshotBudget = relay ? TERMINAL_RELAY_RESET_BYTES : TERMINAL_RING_BYTES;
            const snapshot = resync ? await this.mobileSnapshot(stream, snapshotBudget) : undefined;
            if (res.destroyed || res.writableEnded) return;
            this.requireActive(device);
            if (!snapshot) {
              await write(TerminalFrameType.GapError);
              res.end();
              return;
            }
            const { data } = snapshot;
            cursor = snapshot.cursor;
            // Keep the complete ANSI reset, including buffer modes and cursor
            // placement. StreamMux splits a dense viewport across bounded writes.
            await write(TerminalFrameType.Reset, Buffer.from(data, "utf8"), TERMINAL_FRAME_TRUNCATED);
          } else if (cursor < stream.replay.seq) {
            const output = terminalOutputAfter(stream, cursor, maxBytes, true);
            if (output.cursor === cursor) { res.destroy(); return; }
            cursor = output.cursor;
            await write(TerminalFrameType.Data, Buffer.from(output.data, "utf8"), output.truncated ? TERMINAL_FRAME_TRUNCATED : 0);
          } else {
            if (stream.exitCode !== undefined) {
              const payload = Buffer.allocUnsafe(4);
              payload.writeInt32BE(stream.exitCode);
              await write(TerminalFrameType.Exit, payload);
              res.end();
            } else if (heartbeatDue) {
              heartbeatDue = false;
              await write(TerminalFrameType.Heartbeat);
              if (cursor < stream.replay.seq || stream.exitCode !== undefined) continue;
            }
            return;
          }
        }
      } catch {
        res.destroy();
      } finally {
        flushing = false;
      }
    };

    const cleanup = () => {
      clearTimeout(flushTimer);
      clearInterval(heartbeat);
      clearInterval(authorization);
      res.off("drain", onDrain);
      res.off("finish", cleanup);
      res.off("close", cleanup);
      if (stream.subscriber === subscriber) stream.subscriber = undefined;
    };
    const subscriber: TerminalSubscriber = {
      schedule: () => {
        if (flushTimer || blocked || flushing || res.destroyed || res.writableEnded) return;
        flushTimer = setTimeout(() => { flushTimer = undefined; void flush(); }, TERMINAL_FLUSH_MS).unref();
      },
      end: () => { cleanup(); res.end(); },
      destroy: () => { cleanup(); res.destroy(); },
    };
    const heartbeat = setInterval(() => { heartbeatDue = true; void flush(); }, TERMINAL_HEARTBEAT_MS).unref();
    const authorization = setInterval(() => {
      try { this.requireActive(device); stream.touchedAt = this.now(); }
      catch { subscriber.destroy(); }
    }, 1_000).unref();
    res.once("finish", cleanup);
    res.once("close", cleanup);
    stream.subscriber?.end();
    stream.subscriber = subscriber;
    stream.wake?.();
    res.setHeader("Content-Type", "application/octet-stream");
    res.flushHeaders();
    void flush();
  }
  private resizeStream(stream: TerminalStream, columns: number, rows: number): void {
    this.options.terminal.resize(stream.connectionId, columns, rows);
    if (!stream.authority) this.terminalMirrors.resize(stream.connectionId, columns, rows);
    stream.columns = columns;
    stream.rows = rows;
  }
  private async openTerminal(device: Device, body: Record<string, unknown>) {
    const input = { hostId: text(body.hostID), sessionId: text(body.sessionID), columns: dimension(body.columns), rows: dimension(body.rows) };
    const attachmentId = body.attachmentId === undefined ? undefined : text(body.attachmentId, 128);
    const { generation, lastCursor } = body;
    if (generation !== undefined && (typeof generation !== "string" || generation.length > 128)) throw new RequestError(400, "字段无效");
    if (lastCursor !== undefined && (!Number.isSafeInteger(lastCursor) || Number(lastCursor) < 0)) throw new RequestError(400, "终端游标无效");

    // A retry identifies the same attachment by its target. Apply the caller's
    // grid after resolving the receipt, including while the first open is pending.
    const receipt = { requestId: body.requestId, route: "/v1/terminal/open", hostID: input.hostId, sessionID: input.sessionId };
    // Replaying an in-flight or successful open is safe. A failed attach has
    // no live stream to recover and must not poison subsequent retries.
    const result = this.once(device, receipt, () => this.attachTerminal(device, input, attachmentId), true);
    try {
      return { columns: input.columns, rows: input.rows, receipt: await result as Awaited<ReturnType<MobileServer["attachTerminal"]>> };
    } catch (error) {
      if (error instanceof TerminalSessionEndedError) throw new RequestError(404, error.message, "terminal_session_missing");
      throw error;
    }
  }
  private async attachTerminal(device: Device, input: Parameters<MobileTerminal["open"]>[0], attachmentId: string | undefined) {
    const pending = this.opening.get(device.id) ?? new Set<PendingTerminal>();
    let stream = [...this.streams.values()].find((candidate) => candidate.attachable && candidate.owner === device.id && candidate.exitCode === undefined
      && candidate.hostId === input.hostId && candidate.sessionId === input.sessionId);
    if (!stream) {
      const opening = [...pending].find((entry) => !entry.cancelled && entry.shared
        && entry.hostId === input.hostId && entry.sessionId === input.sessionId)?.shared;
      if (opening) stream = await opening;
    }

    const reused = stream !== undefined;
    if (!stream) {
      // The mobile workspace reports both tmux and daemon sessions as tmux.
      const session = this.workspaceSession(input.hostId, input.sessionId);
      const attachable = session?.kind === "tmux";
      const entry: PendingTerminal = { hostId: input.hostId, sessionId: input.sessionId, cancelled: false };
      pending.add(entry);
      this.opening.set(device.id, pending);
      try {
        const opening = this.openTerminalStream(device, input, { attachmentId, attachable, cloudProvider: session?.cloudProvider }, entry);
        if (attachable) entry.shared = opening;
        stream = await opening;
      } finally {
        pending.delete(entry);
        if (!pending.size) this.opening.delete(device.id);
      }
    }
    return { connectionId: stream.connectionId, transport: stream.transport, attachmentId: stream.attachmentId, generation: stream.generation, reused };
  }
  private async openTerminalStream(device: Device, input: Parameters<MobileTerminal["open"]>[0], attachment: { attachmentId?: string; attachable: boolean; cloudProvider?: CloudProviderOrUnknown }, entry: PendingTerminal): Promise<TerminalStream> {
    const pending = this.opening.get(device.id)!.size;
    const owned = [...this.streams.values()].filter((stream) => stream.owner === device.id);
    if (pending + owned.length > MAX_TERMINALS_PER_DEVICE) {
      const oldestIdle = owned.filter((stream) => !stream.wake && !stream.subscriber && (stream.hostId !== input.hostId || stream.sessionId !== input.sessionId))
        .sort((a, b) => a.touchedAt - b.touchedAt)[0];
      if (!oldestIdle) throw new RequestError(429, `最多同时打开 ${MAX_TERMINALS_PER_DEVICE} 个手机终端`);
      this.closeStream(oldestIdle.connectionId);
    }
    const result = await this.options.terminal.open(input);
    if (entry.cancelled || !this.isAuthorized(device)) {
      this.options.terminal.close(result.connectionId); throw new RequestError(401, "设备授权已失效，请重新配对");
    }
    const stream: TerminalStream = {
      ...result, ...input, owner: device.id, attachable: attachment.attachable, cloudProvider: attachment.cloudProvider,
      attachmentId: attachment.attachmentId ?? randomUUID(), generation: randomUUID(),
      replay: new MobileTerminalReplay(this.replayBudget, "identityScope" in device), touchedAt: this.now(),
    };
    this.streams.set(result.connectionId, stream);
    try {
      this.bindTerminalScreen(stream, true);
      this.options.terminalActivity?.(input.sessionId, "open");
      this.options.terminal.ready(result.connectionId);
    } catch (error) { this.closeStream(result.connectionId); throw error; }
    return stream;
  }
  private shellEvent(event: TerminalShellEvent): void {
    const stream = this.streams.get(event.connectionId);
    if (!stream) return;
    if (event.kind === "bell") {
      this.options.terminalActivity?.(stream.sessionId, "bell");
      void this.options.notifications?.notifyTerminal(stream.hostId, stream.sessionId, "bell");
    } else if (event.kind === "command-end" && (event.durationMs ?? 0) >= 10_000) {
      void this.options.notifications?.notifyTerminal(stream.hostId, stream.sessionId, "long-command");
    }
  }

  private bindTerminalScreen(stream: TerminalStream, opening = false): void {
    const { connectionId } = stream;
    const authority = this.options.terminal.authorityScreen?.(connectionId);
    if (!opening && authority === stream.authority) return;
    stream.unsubscribeShell?.();
    stream.authority = authority;
    stream.unsubscribeShell = undefined;
    if (authority) {
      this.terminalMirrors.close(connectionId);
      stream.unsubscribeShell = authority.onShellEvent((event) => this.shellEvent({ ...event, connectionId }));
    } else {
      this.terminalMirrors.open(connectionId, stream.columns, stream.rows, 250);
    }
  }

  private async mobileSnapshot(stream: TerminalStream, maxBytes: number, opening = false) {
    const { connectionId, authority } = stream;
    if (!authority) {
      const cursor = stream.replay.seq;
      const data = await this.terminalMirrors.mobileSnapshot(connectionId, maxBytes).catch(() => undefined);
      return data === undefined ? undefined : { cursor, data, truncated: stream.truncatedAt !== undefined };
    }
    // The daemon's attach marker, not the start or completion of the RPC,
    // identifies which mobile deltas are already present in the snapshot.
    for (const history of opening ? [mirrorScrollback, 250, 0] : [250, 0]) {
      let cursor: number | undefined;
      const result = await authority.captureViewport(false, () => { cursor = stream.replay.seq; }, history).catch(() => undefined);
      if (!result || cursor === undefined || stream.authority !== authority || this.streams.get(connectionId) !== stream) return;
      const data = snapshotText(result.snapshot);
      if (Buffer.byteLength(data) <= maxBytes) {
        const truncated = !!result.snapshot.scrollbackTruncated || result.snapshot.scrollbackLines > history;
        return { cursor, data, truncated };
      }
      if (history === 0) {
        // Only exceptionally dense screens need the mirror's bounded text fallback.
        const temporary = new TerminalMirrors();
        try {
          temporary.open(connectionId, result.snapshot.cols, result.snapshot.rows, 0);
          temporary.write(connectionId, data);
          const bounded = await temporary.mobileSnapshot(connectionId, maxBytes);
          if (bounded !== undefined) return { cursor, data: bounded, truncated: true };
        } finally { temporary.dispose(); }
      }
    }
  }

  private async terminalOpenSnapshot(stream: TerminalStream, device: Device) {
    const { connectionId } = stream;
    const snapshot = await this.mobileSnapshot(stream, TERMINAL_RING_BYTES, true);
    this.ownedStream(connectionId, device);
    if (snapshot) {
      const { cursor, data, truncated } = snapshot;
      return { cursor, data, reset: true, truncated, exitCode: cursor === stream.replay.seq ? stream.exitCode : undefined };
    }
    if (stream.replay.discardedThrough === 0) return { truncated: false, ...terminalOutputAfter(stream, 0), reset: true };
    throw new RequestError(409, "终端输出已更新，请重新连接", "terminal_output_gap");
  }
  private requireActive(device: Device): void {
    if (!this.isAuthorized(device)) throw new RequestError(401, "设备授权已失效，请重新配对");
  }
  private isAuthorized(device: Device): boolean {
    if (!this.active || device.expiresAt <= this.now()) return false;
    return "identityScope" in device
      ? !this.isBlocked("relay") && device.identityScope === this.options.relayFingerprint && this.relayDevices.includes(device as RelayDevice)
      : !this.isBlocked("tailscale") && this.devices.includes(device);
  }
  private openEventStream(res: ServerResponse, device: Device): void {
    this.requireActive(device);
    const owned = [...this.eventStreams].filter(([, owner]) => owner.id === device.id);
    if (owned.length >= MAX_EVENT_STREAMS_PER_DEVICE) this.closeEventStream(owned[0]![0]);
    this.eventStreams.set(res, device);
    res.once("close", () => this.eventStreams.delete(res));
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.flushHeaders();
    res.write(JSON.stringify({ type: "hello", ts: this.now() }) + "\n");
  }
  private closeEventStream(res: ServerResponse): void {
    this.eventStreams.delete(res);
    res.destroy();
  }
  private closeEventStreams(deviceId?: string): void {
    for (const [res, device] of this.eventStreams) if (!deviceId || device.id === deviceId) this.closeEventStream(res);
  }
  private queueEvent(event: MobilePushEvent): void {
    if (!this.active || !this.eventStreams.size) return;
    const key = (event.type === "daily-chat" || event.type === "remote-chat") && event.chatId ? `${event.type}:${event.chatId}` : event.type;
    this.pendingEvents.set(key, event);
    this.eventFlush ??= setTimeout(() => {
      this.eventFlush = undefined;
      for (const event of this.pendingEvents.values()) this.broadcastEvent(event);
      this.pendingEvents.clear();
    }, 50).unref();
  }
  private broadcastEvent(event: MobilePushEvent | { type: "ping"; ts: number }): void {
    const line = JSON.stringify(event) + "\n";
    for (const [res, device] of this.eventStreams) {
      // A stalled client can reconnect and fetch current snapshots.
      if (!this.isAuthorized(device) || !res.write(line)) this.closeEventStream(res);
    }
  }
  /** Incoming bodies can stop between chunks indefinitely. Authorization must
   * still end their receive phase, without waiting for another byte to arrive.
   * Once the body ends, existing dispatch/response checks govern the operation;
   * this does not cancel or roll back work already handed to a host/provider.
   */
  private watchIncomingBody(req: IncomingMessage, device: Device): () => void {
    this.requireActive(device);
    this.incomingBodies.set(req, device.id);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(expiry); this.incomingBodies.delete(req);
      req.removeListener("end", release); req.removeListener("close", release);
      req.removeListener("error", release);
    };
    const expiry = setInterval(() => {
      try { this.requireActive(device); }
      catch { req.destroy(); }
    }, 1_000);
    expiry.unref();
    req.once("end", release); req.once("close", release); req.once("error", release);
    return release;
  }
  private waitForWrite(result: Promise<unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([result, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RequestError(504, "操作仍在处理，请用相同操作编号重试", "operation_pending")),
        this.options.requestWaitMs ?? DEFAULT_WRITE_WAIT_MS);
    })]).finally(() => clearTimeout(timer));
  }
  private once(device: Device, body: Record<string, unknown>, run: () => Promise<unknown>, retryFailure = false): Promise<unknown> {
    const requestId = text(body.requestId, 100);
    const key = `${device.id}:${requestId}`; const fingerprint = requestFingerprint(body);
    const previous = this.requests.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new RequestError(409, "操作编号已用于其他请求");
      return this.waitForWrite(previous.result);
    }
    if (this.requests.size >= 10_000) {
      const now = this.now();
      for (const [existingKey, existingRecord] of this.requests) {
        if (existingRecord.completedAt !== undefined && now - existingRecord.completedAt > 10 * 60_000) {
          this.requests.delete(existingKey);
        }
      }
      if (this.requests.size >= 10_000) {
        let oldestKey: string | undefined;
        let oldestAt = Infinity;
        for (const [existingKey, existingRecord] of this.requests) {
          if (existingRecord.completedAt !== undefined && existingRecord.completedAt < oldestAt) {
            oldestAt = existingRecord.completedAt;
            oldestKey = existingKey;
          }
        }
        if (oldestKey !== undefined) this.requests.delete(oldestKey);
      }
    }
    if (this.requests.size >= 10_000 || [...this.requests.values()].filter((record) => record.completedAt === undefined).length >= MAX_PENDING_WRITES) {
      throw new RequestError(429, "操作过于频繁，请稍后重试");
    }
    this.requireActive(device);
    const result = run();
    const record: { fingerprint: string; result: Promise<unknown>; completedAt?: number } = { fingerprint, result };
    this.requests.set(key, record);
    // Never evict an unfinished write: the remote operation might still commit,
    // and a replay of its request ID must not execute it twice. The HTTP caller
    // times out independently while the bounded receipt waits for its real end.
    void result.then(() => { record.completedAt = this.now(); }, () => {
      record.completedAt = this.now();
      if (retryFailure && this.requests.get(key) === record) this.requests.delete(key);
    });
    return this.waitForWrite(result);
  }
  private async pairRequest(req: IncomingMessage, res: ServerResponse, transport: MobileTransport): Promise<void> {
    const metadata = req.socket instanceof MuxStreamSocket ? req.socket.metadata : undefined;
    const address = metadata?.connectionId ?? req.socket.remoteAddress ?? "unknown";
    const now = this.now();
    const withinWindow = (attempt?: { count: number; at: number }) => attempt && now - attempt.at < 60_000 ? attempt : { count: 0, at: now };
    const attempt = withinWindow(this.attempts.get(address));
    const global = withinWindow(this.globalAttempts);
    if (attempt.count >= 8 || global.count >= 12) throw new RequestError(429, "配对尝试过多，请稍后再试");
    this.attempts.set(address, { ...attempt, count: attempt.count + 1 });
    this.globalAttempts = { ...global, count: global.count + 1 };
    const epoch = this.authEpoch;
    const body = await this.body(req);
    const code = text(body.code, 100); const name = text(body.name, 80);
    const relay = transport === "relay";
    const pairing = relay ? this.relayPairing : this.pairing;
    if (epoch !== this.authEpoch || !this.active || this.isBlocked(transport) || !pairing || pairing.expiresAt <= this.now() ||
        ("used" in pairing && pairing.used) || !same(pairing.hash, hash(code)) ||
        (relay && metadata?.deviceId !== "pairing")) {
      throw new RequestError(401, "配对信息无效或已过期，请在 Mac 生成新的配对信息");
    }
    if ("used" in pairing) pairing.used = true;
    else this.pairing = undefined;
    const token = secret();
    const device = { id: randomUUID(), name, hash: hash(token), expiresAt: this.now() + 90 * 24 * 60 * 60_000, ...pairing.permissions };
    const access = relay ? secret() : undefined;
    const relayDevice = access && this.options.relayFingerprint
      ? { ...device, relayAccessHash: hash(access), identityScope: this.options.relayFingerprint } : undefined;
    if (relay && !relayDevice) throw new RequestError(503, "中继尚未连接");
    if (relayDevice) { this.pendingRelayDevices.add(relayDevice); this.relayDevices.push(relayDevice); }
    else this.devices.push(device);
    const clearPairing = () => {
      if (relay && this.relayPairing === pairing) {
        this.relayPairing = undefined;
        void this.syncRelay().catch(() => undefined);
      }
    };
    try {
      await this.saveDevices([transport]);
      if (relayDevice) { this.pendingRelayDevices.delete(relayDevice); await this.syncRelay(true); }
      if (epoch !== this.authEpoch || !this.isAuthorized(relayDevice ?? device) || res.destroyed) throw new RequestError(401, "配对信息已失效");
      res.once("finish", clearPairing);
      res.once("close", clearPairing);
      await this.reply(res, { token, deviceId: device.id, name: this.options.name, protocol: MOBILE_PROTOCOL, expiresAt: device.expiresAt / 1000,
        ...(relayDevice ? { relayAccessToken: access, macFingerprint: relayDevice.identityScope } : {}) }, req);
    } catch (error) {
      this.devices = this.devices.filter((d) => d !== device);
      this.relayDevices = this.relayDevices.filter((d) => d !== relayDevice);
      if (relayDevice) this.pendingRelayDevices.delete(relayDevice);
      clearPairing();
      try { await this.saveDevices([transport]); }
      catch {
        this.dirtyPairRollbacks.add(transport);
        console.warn("手机配对回滚未能保存，将重试清理");
      }
      throw error;
    }
  }
  private async handle(req: IncomingMessage, res: ServerResponse, transport: MobileTransport): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const reply = (value: unknown) => this.reply(res, value, req);
    let authenticatedDevice: Device | undefined;
    let releaseIncomingBody: (() => void) | undefined;
    try {
      const guest = guestRequestKind(req.url);
      // The browser viewer uses same-origin requests. Device APIs remain native-only.
      const origin = req.headers.origin;
      if (origin !== undefined && (guest !== "token" || origin !== `https://${req.headers.host}`)) {
        throw new RequestError(403, "仅允许已配对的原生客户端或同源访客页面");
      }
      const blocked = this.isBlocked(transport) && (transport === "relay" || !this.options.relayFingerprint || this.isBlocked("relay"));
      if (!this.active || blocked) throw new RequestError(503, "手机连接未就绪");
      if (transport === "relay" && (!(req.socket instanceof MuxStreamSocket) || !req.socket.metadata?.deviceId)) {
        throw new RequestError(401, "中继连接缺少设备授权");
      }
      if (req.method === "GET" && req.url === "/v1/health") return await reply({ protocol: MOBILE_PROTOCOL });
      if (req.method === "POST" && req.url === "/v1/pair") {
        if (this.isBlocked(transport)) throw new RequestError(503, "手机连接未就绪");
        const pairing = this.pairRequest(req, res, transport);
        this.pendingPairs.add(pairing);
        try { await pairing; } finally { this.pendingPairs.delete(pairing); }
        return;
      }
      const device = guest === "token" ? undefined : this.authenticate(req, transport);
      if (device) {
        authenticatedDevice = device;
        if (transport !== "relay") {
          const socket = req.socket;
          if (!this.directSockets.has(socket)) socket.once("close", () => this.directSockets.delete(socket));
          this.directSockets.set(socket, device.id);
        }
        if (req.method === "GET" && req.url === "/v1/events") {
          // The shared stream carries unscoped workspace and chat activity.
          if (projectRestricted(device)) throw projectForbidden();
          return this.openEventStream(res, device);
        }
        this.inFlight.set(res, { req, device });
        const release = () => { this.inFlight.delete(res); };
        res.once("finish", release);
        res.once("close", release);
      }
      if (guest) {
        // Link management uses the workspace-wide guest link store.
        if (device && projectRestricted(device)) throw projectForbidden();
        if (this.pendingGuestRequests.size >= MAX_PENDING_GUEST_REQUESTS) throw new RequestError(429, "访客请求过多，请稍后再试");
        if (device && req.method === "POST") releaseIncomingBody = this.watchIncomingBody(req, device);
        const request = handleGuestLinksRequest(req, res, {
          manager: this.guestLinks,
          isAuthenticatedDevice: device !== undefined,
          isReadOnly: device?.accessMode === "read-only",
          isDeviceActive: device && (() => this.isAuthorized(device)),
          isServerActive: () => this.active && !res.destroyed,
          shareOrigin: device && "identityScope" in device ? this.httpsURL ?? null : undefined,
        });
        this.pendingGuestRequests.add(request);
        try {
          if (await request) return;
        } finally { this.pendingGuestRequests.delete(request); }
        throw new RequestError(404, "接口不存在");
      }
      if (!device) throw new RequestError(401, "请重新与 Mac 配对");
      if (req.method === "POST" && req.url !== "/v1/command" && req.url !== "/v1/notifications/status") {
        if (device.accessMode === "read-only") throw readOnlyForbidden();
        if (projectRestricted(device) && req.url?.split("?", 1)[0] !== "/v1/files/upload") throw projectForbidden();
      }
      if (req.method === "GET" && (req.url === "/v1/terminal/stream" || req.url?.startsWith("/v1/terminal/stream?"))) {
        if (device.accessMode === "read-only") throw readOnlyForbidden();
        if (projectRestricted(device)) throw projectForbidden();
        return this.openBinaryTerminalStream(req, res, device);
      }
      if (req.method === "POST") releaseIncomingBody = this.watchIncomingBody(req, device);
      if (req.url === "/v1/voice/import" && req.method === "POST") return await this.importVoice(req, res, device);
      if (req.url?.startsWith("/v1/files/")) return await this.transfer(req, res, device);
      if (req.method === "GET" && (req.url === "/v1/simulator/stream" || req.url?.startsWith("/v1/simulator/stream?"))) {
        if (device.accessMode === "read-only") throw readOnlyForbidden();
        if (projectRestricted(device)) throw projectForbidden();
        const simulator = this.options.simulators;
        if (!simulator) throw new RequestError(404, "当前 Mac 不支持模拟器画面");
        if (req.socket instanceof MuxStreamSocket && req.socket.metadata?.kind !== "video") {
          throw new RequestError(400, "模拟器画面需要独立视频通道");
        }
        this.requireActive(device);
        const { searchParams } = new URL(req.url, this.url);
        const simulatorID = text(searchParams.get("simulatorID"));
        const codec = searchParams.get("codec") ?? "h264";
        if (codec !== "h264" && codec !== "mjpeg") throw new RequestError(400, "模拟器画面编码无效");
        simulator.stream(device.id, simulatorID, codec, res);
        const expiry = setInterval(() => {
          try { this.requireActive(device); }
          catch { res.destroy(); }
        }, 1_000);
        expiry.unref();
        res.once("close", () => clearInterval(expiry));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/snapshot") return await this.replySnapshot(req, res, device);
      if (req.method !== "POST") throw new RequestError(404, "接口不存在");
      const body = await this.body(req);
      this.requireActive(device);
      if (req.url?.startsWith("/v1/preview/") && this.options.previews) {
        const preview = this.options.previews;
        const result = req.url === "/v1/preview/open" ? await this.once(device, body, () => preview.open(device.id, body))
          : req.url === "/v1/preview/connect" ? await this.once(device, body, () => preview.connection(device.id, body))
          : req.url === "/v1/preview/write" ? await preview.write(device.id, body)
          : req.url === "/v1/preview/poll" ? await this.pollPreview(preview, device.id, body, res)
          : req.url === "/v1/preview/close" ? preview.close(device.id, body)
          : req.url === "/v1/preview/keepalive" ? preview.keepalive(device.id, body)
          : (() => { throw new RequestError(404, "预览接口不存在"); })();
        this.requireActive(device);
        return await reply(result);
      }
      if (req.url?.startsWith("/v1/simulator/") && this.options.simulators) {
        const simulator = this.options.simulators;
        let result: unknown;
        if (req.url.startsWith("/v1/simulator/rtc/")) {
          // Signalling is strictly point-to-point. Never use once() or queueEvent
          // here, even for a client that supplied a requestId.
          const abort = new AbortController();
          const cancel = () => abort.abort();
          res.once("close", cancel);
          try {
            result = await simulator.rtc(device.id, req.url.slice("/v1/simulator/rtc/".length), body, abort.signal);
          } finally { res.off("close", cancel); }
        } else if (req.url === "/v1/simulator/list") result = await simulator.list();
        else if (req.url === "/v1/simulator/inspect") result = await simulator.inspect(device.id, body);
        else if (req.url === "/v1/simulator/open") result = await this.once(device, body, () =>
          simulator.open(device.id, body, transport === "relay" ? "relay" : "default", {
            isAuthorized: () => this.isAuthorized(device) && !restricted(device),
            expiresAt: device.expiresAt, turn: this.options.simulatorTurn,
          }));
        else if (req.url === "/v1/simulator/keepalive") result = simulator.keepalive(device.id, body);
        else if (req.url === "/v1/simulator/close") result = simulator.close(device.id, body);
        else if (req.url === "/v1/simulator/input") result = typeof body.requestId === "string"
          ? await this.once(device, body, () => simulator.input(device.id, body)) : await simulator.input(device.id, body);
        else throw new Error("未知模拟器操作");
        this.requireActive(device); return await reply(result);
      }
      if (req.url === "/v1/notifications/status") {
        const status = restricted(device) ? undefined : this.options.notifications?.status();
        return await reply(status ?? { configured: false });
      }
      if (req.url === "/v1/notifications/register" && this.options.notifications) {
        const macFingerprint = "identityScope" in device ? device.identityScope : this.fingerprint;
        const result = await this.options.notifications.register(device.id, { ...body, macFingerprint });
        this.requireActive(device);
        return await reply(result);
      }
      if (req.url === "/v1/notifications/remove" && this.options.notifications) {
        await this.options.notifications.revoke(device.id);
        return await reply({ removed: true });
      }
      if (req.url === "/v1/command") {
        const command = text(body.command, 80);
        if (!mobileCommands.has(command)) throw new RequestError(404, "当前 Mac 版本不支持这项操作");
        if (device.accessMode === "read-only" && !mobileReadCommands.has(command)) throw readOnlyForbidden();
        const scope = this.projectScope(device);
        const scopedInput = scope ? await this.scopedCommandInput(scope, command, body.input) : body.input;
        const run = this.options.commands.get(command);
        if (!run) throw new RequestError(404, "当前 Mac 版本不支持这项操作");
        // Also cover pre-registered commands that don't use the built-in mobile launcher.
        const commandInput = command === ipcChannels.sessionCreate || command === "mobile:session-start"
          ? mobileCreationInput(scopedInput, command)
          : command === dailyChatChannels.answer ? frameDailyChatAnswer(scopedInput) : scopedInput;
        if (command === "mobile:session-upload-directory") {
          const { hostId, sessionId } = object(commandInput);
          if (typeof hostId === "string" && typeof sessionId === "string") {
            const capabilities = this.terminalCapabilities(hostId, sessionId);
            if (!capabilities.canPasteLocalImagePath) throw cloudReadOnly(capabilities);
          }
        }
        // Uploading Mac filesystem paths is never a mobile file-transfer API.
        // Durable creation keeps the request quota and concurrent coalescing,
        // but its store receipt makes failures safe to retry immediately.
        let result: unknown;
        if (command === "mobile:bot-create" || command === "mobile:task-create" || command === "mobile:discussion-create" || command === "mobile:discussion-create-project" || command === "mobile:discussion-queue-update" || command === "mobile:discussion-queue-add") {
          const input = object(commandInput); const operationId = text(input.operationId, 36);
          if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(operationId)) throw new RequestError(400, "操作编号无效");
          const payload = command === "mobile:bot-create" ? { draft: object(input.draft) }
            : command === "mobile:task-create" ? { task: object(input.task) }
            : command === "mobile:discussion-create-project" ? { projectPath: input.projectPath }
            : command === "mobile:discussion-queue-add" ? { id: input.id, text: input.text, backend: input.backend }
            : command === "mobile:discussion-queue-update" ? { id: input.id, itemId: input.itemId, revision: input.revision, action: input.action, ...(input.text !== undefined ? { text: input.text } : {}) }
            : { source: input.source };
          result = await this.once(device, body, async () => run({ ...payload, operationKey: hash(`${device.id}:${operationId.toLowerCase()}`) }), true);
        } else if (mobileReadCommands.has(command)) {
          this.requireActive(device);
          const read = () => command === "mobile:diagnostics" ? run(commandInput, this.capabilities(device)) : run(commandInput);
          result = command === dailyChatChannels.snapshot ? await withMobileDailyChatSnapshotOptions(commandInput, read) : await read();
          // Also support registries that still call the Bot snapshot handler without input.
          if (command === "mobile:bot-snapshot" && result && typeof result === "object" && "snapshotVersion" in result) {
            result = unchangedBotSnapshot(commandInput, result.snapshotVersion) ?? result;
          }
        } else result = await this.once(device, body, async () => run(commandInput));
        // A long-running command may outlive revocation or token expiry. Its
        // side effects cannot be undone here, but its data must stay on the Mac.
        this.requireActive(device);
        return await reply({ result: publicResult(result) ?? null, ...this.commandWorkspace(device, body) });
      }
      if (req.url === "/v1/terminal/open") {
        const { columns, rows, receipt: { reused, ...attachment } } = await this.openTerminal(device, body);
        const stream = this.ownedStream(attachment.connectionId, device);
        if (stream.generation !== attachment.generation) throw terminalAttachmentExpired();
        if (stream.columns !== columns || stream.rows !== rows) this.resizeStream(stream, columns, rows);
        const maxBytes = req.socket instanceof MuxStreamSocket ? TERMINAL_RELAY_OPEN_BYTES : TERMINAL_DIRECT_OPEN_BYTES;
        // Keep terminal output out of request receipts. The live stream holds the replay buffer and mirror.
        if (reused) {
          const { lastCursor } = body;
          if (body.generation === stream.generation && typeof lastCursor === "number"
            && lastCursor >= stream.replay.discardedThrough && lastCursor <= stream.replay.seq) {
            return await reply({ ...attachment, resumed: true,
              initialOutput: capTerminalOpenOutput({ truncated: false, ...terminalOutputAfter(stream, lastCursor), reset: false }, maxBytes),
            });
          }
          const initialOutput = await this.terminalOpenSnapshot(stream, device);
          return await reply({ ...attachment, resumed: false, initialOutput: capTerminalOpenOutput(initialOutput, maxBytes) });
        }
        if (body.initialOutput === 1 && stream.replay.discardedThrough === 0 && (stream.replay.seq > 0 || stream.exitCode !== undefined)) {
          return await reply({ ...attachment, resumed: false, initialOutput: capTerminalOpenOutput(terminalOutputAfter(stream, 0), maxBytes) });
        }
        return await reply({ ...attachment, resumed: false });
      }
      if (req.url === "/v1/terminal/discussion-create") {
        const create = this.options.terminalDiscussionOnce;
        if (!create) throw new RequestError(404, "请先更新 Mac 手机连接服务，再新建终端讨论。");
        const id = text(body.connectionID); const operationID = text(body.operationId, 36);
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(operationID)) throw new RequestError(400, "创建编号无效");
        const source = { hostId: text(body.hostID), sessionId: text(body.sessionID) };
        let original: TerminalStream | undefined;
        const result = await this.once(device, body, () => create(source, id, hash(`${device.id}:${operationID.toLowerCase()}`), () => {
          const stream = original ?? this.ownedStream(id, device);
          if (stream.hostId !== source.hostId || stream.sessionId !== source.sessionId) throw new RequestError(409, "原终端来源不匹配，不能替换关联会话。");
          original = stream;
          const screen = stream.screen;
          if (!screen) return undefined;
          return { text: screen.text, capturedAt: new Date(screen.receivedAt).toISOString(), available: this.isAuthorized(device)
            && this.streams.get(id) === stream
            && stream.exitCode === undefined && screen.atBottom && screen.cursor === stream.replay.seq && this.now() - screen.receivedAt < 5_000 };
        }), true);
        this.requireActive(device);
        return await reply({ result: publicResult(result), ...this.workspaceResponse(device) });
      }
      if (req.url?.startsWith("/v1/terminal/")) {
        const id = text(body.connectionID); const stream = this.ownedStream(id, device);
        switch (req.url) {
          case "/v1/terminal/screen": {
            if (!this.options.terminalDiscussion) throw new RequestError(404, "当前 Mac 不支持手机终端上下文");
            if (typeof body.text !== "string" || body.text.length > 16_000 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(body.text)
              || typeof body.atBottom !== "boolean" || !Number.isSafeInteger(body.cursor) || Number(body.cursor) < stream.replay.discardedThrough || Number(body.cursor) > stream.replay.seq
              || !Number.isSafeInteger(body.revision) || Number(body.revision) < 1) throw new RequestError(400, "终端屏幕格式无效");
            if (stream.exitCode !== undefined || (stream.screen && (Number(body.revision) <= stream.screen.revision || Number(body.cursor) < stream.screen.cursor))) throw new RequestError(409, "终端屏幕已过期");
            stream.screen = { text: body.text, atBottom: body.atBottom, cursor: Number(body.cursor), revision: Number(body.revision), receivedAt: this.now() };
            break;
          }
          case "/v1/terminal/discussion": {
            const create = this.options.terminalDiscussion;
            if (!create) throw new RequestError(404, "当前 Mac 不支持手机终端上下文");
            const screen = (): PhoneTerminalScreen | undefined => {
              const value = stream.screen;
              if (!value) return undefined;
              return { text: value.text, capturedAt: new Date(value.receivedAt).toISOString(),
                available: this.isAuthorized(device) && this.streams.get(id) === stream
                  && stream.exitCode === undefined && value.atBottom && value.cursor === stream.replay.seq && this.now() - value.receivedAt < 5_000 };
            };
            if (!screen()?.available) throw new RequestError(409, "请等待终端同步并滚动到最新输出后再新建讨论。");
            const result = await this.once(device, body, () => create({ hostId: stream.hostId, sessionId: stream.sessionId }, screen));
            this.requireActive(device);
            return await reply({ result: publicResult(result) });
          }
          case "/v1/terminal/poll": {
            const cursor = body.cursor;
            if (!Number.isSafeInteger(cursor) || Number(cursor) < 0 || Number(cursor) > stream.replay.seq) throw new RequestError(400, "终端游标无效");
            if (cursor === stream.replay.seq && stream.exitCode === undefined) {
              if (body.immediate === 1 || body.immediate === true) {
                return await reply({ cursor: stream.replay.seq, data: "", reset: false, truncated: false });
              }
              if (res.destroyed) return;
              await new Promise<void>((resolve) => {
                stream.wake?.();
                const finish = (): void => { clearTimeout(timer); res.removeListener("close", finish); if (stream.wake === finish) stream.wake = undefined; resolve(); };
                const timer = setTimeout(finish, 20_000); stream.wake = finish; res.once("close", finish);
              });
            }
            this.ownedStream(id, device);
            const relay = req.socket instanceof MuxStreamSocket;
            if (Number(cursor) < stream.replay.discardedThrough) {
              const supportsResync = body.resync === 1;
              if (supportsResync || cursor === 0) {
                const snapshot = await this.mobileSnapshot(stream, TERMINAL_RING_BYTES);
                this.ownedStream(id, device);
                if (snapshot) {
                  const { cursor: cut, data } = snapshot;
                  const prefix = supportsResync ? "" : "\x18\x1bc";
                  const tail = relay ? jsonStringTail(data, TERMINAL_RELAY_POLL_BYTES - (jsonStringBytes(prefix) - 2)) : data;
                  return await reply({
                    cursor: cut, data: prefix + tail,
                    reset: true, truncated: true, exitCode: cut === stream.replay.seq ? stream.exitCode : undefined,
                  });
                }
              }
              throw new RequestError(409, "终端输出已更新，请重新连接", "terminal_output_gap");
            }
            return await reply(terminalOutputAfter(stream, Number(cursor), relay ? TERMINAL_RELAY_POLL_BYTES : undefined));
          }
          case "/v1/terminal/write": {
            const { data } = body;
            if (typeof data !== "string" || !data.length || data.length > 64_000) throw new RequestError(400, "终端输入无效");
            await this.once(device, body, async () => this.writeTerminal(stream, data));
            break;
          }
          case "/v1/terminal/resize": {
            const columns = dimension(body.columns), rows = dimension(body.rows);
            this.resizeStream(stream, columns, rows);
            break;
          }
          case "/v1/terminal/close": this.closeStream(id); break;
          default: throw new RequestError(404, "接口不存在");
        }
        this.requireActive(device);
        return await reply({ ok: true });
      }
      throw new RequestError(404, "接口不存在");
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        // Late failures can contain paths or provider details as well. Report
        // only the authorization failure to a device that no longer has access.
        let failure = error;
        if (authenticatedDevice) {
          try { this.requireActive(authenticatedDevice); }
          catch (authorizationError) { failure = authorizationError; }
        }
        if (res.headersSent) { res.destroy(); return; }
        if (!req.complete) { res.setHeader("Connection", "close"); res.shouldKeepAlive = false; }
        res.statusCode = failure instanceof RequestError || failure instanceof MobileThreadRequestError || failure instanceof RtcError ? failure.status
          : failure instanceof MobileFileConflictError ? 409 : 400;
        await reply({ error: failure instanceof Error ? failure.message.slice(0, 500) : "操作失败",
          code: failure instanceof RequestError || failure instanceof MobileFileConflictError || failure instanceof MobileThreadRequestError || failure instanceof RtcError
            ? failure.code : undefined });
      }
    } finally { releaseIncomingBody?.(); }
  }
  private async replySnapshot(req: IncomingMessage, res: ServerResponse, device: Device): Promise<void> {
    const directEndpoints = projectRestricted(device) ? [] : this.directEndpoints();
    const { workspace, sync } = this.workspaceResponse(device, false);
    const envelope = {
      sync, name: this.options.name, version: this.options.version,
      protocol: MOBILE_PROTOCOL, capabilities: this.capabilities(device),
      ...(directEndpoints.length ? { directEndpoints } : {}),
    };
    // Always reapply permissions and project resolution before considering a match. Only the
    // workspace prefix is reusable. The small suffix includes the current global response stamp.
    if (!this.encodedWorkspace?.matches(device, workspace)) this.encodedWorkspace = new EncodedWorkspace(device, workspace);
    const encoded = this.encodedWorkspace;
    const validators = req.headers["if-none-match"];
    // A 304 leaves the current stamp intact. Every full workspace response advances it.
    if (validators && sync.revision > 0) {
      const etag = encoded.etag(JSON.stringify(envelope).slice(1));
      if (validators.split(",").some((tag) => tag.trim().replace(/^W\//u, "") === etag)) {
        res.statusCode = 304;
        res.setHeader("ETag", etag);
        res.setHeader("Vary", "Accept-Encoding");
        res.removeHeader("Content-Type");
        res.end();
        return;
      }
    }
    sync.revision = ++this.workspaceRevision;
    const suffix = JSON.stringify(envelope).slice(1);
    const body = Buffer.from(encoded.prefix + suffix, "utf8");
    res.setHeader("ETag", encoded.etag(suffix));
    await this.replyJson(req, res, body);
  }

  private async reply(res: ServerResponse, value: unknown, req: IncomingMessage): Promise<void> {
    if (res.destroyed || res.writableEnded) return;
    await this.replyJson(req, res, Buffer.from(JSON.stringify(value) ?? "", "utf8"));
  }

  private async replyJson(req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> {
    const path = req.url?.split("?", 1)[0];
    if (path !== "/v1/files/download" && path !== "/v1/simulator/stream" && path !== "/v1/terminal/stream") {
      res.setHeader("Vary", "Accept-Encoding");
      if (body.length >= 1024 && acceptsGzip(req.headers["accept-encoding"])) {
        const compressed = await compressJson(body, { level: 3 }).catch(() => body);
        if (res.destroyed || res.writableEnded) return;
        // Compression can outlast the request's authorization. Error replies
        // must still be able to report expiry to the client.
        const owner = this.inFlight.get(res);
        if (owner && res.statusCode < 400) this.requireActive(owner.device);
        if (compressed.length < body.length) {
          res.setHeader("Content-Encoding", "gzip");
          body = compressed;
        }
      }
    }
    res.setHeader("Content-Length", String(body.length));
    res.end(body);
  }
  private async pollPreview(preview: MobilePreview, deviceId: string, body: Record<string, unknown>, res: ServerResponse) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once("close", cancel);
    try { return await preview.poll(deviceId, body, controller.signal); }
    finally { res.off("close", cancel); }
  }
  // Reserve synchronously before any filesystem work, including scoped realpath.
  // Each token lives until its own cleanup, even if a client disconnects earlier.
  private reserveTransfer(deviceId: string, hostId?: string): AbortController {
    let owned = 0, onHost = 0;
    for (const transfer of this.transfers.values()) {
      if (transfer.deviceId === deviceId) owned++;
      if (hostId && transfer.hostId === hostId) onHost++;
    }
    if (owned >= MAX_TRANSFERS_PER_DEVICE || onHost >= MAX_TRANSFERS_PER_HOST || this.transfers.size >= MAX_TRANSFERS) {
      throw new RequestError(429, "请等待当前传输完成");
    }
    const controller = new AbortController();
    this.transfers.set(controller, { deviceId, hostId });
    return controller;
  }
  private async importVoice(req: IncomingMessage, res: ServerResponse, device: Device): Promise<void> {
    const library = this.options.voiceLibrary;
    if (!library) throw new RequestError(404, "当前 Mac 不支持手机导入音色");
    if (req.headers["content-type"] !== "audio/wav") throw new RequestError(415, "请选择 WAV 录音");
    const header = req.headers["x-moshi-voice"];
    if (typeof header !== "string" || header.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(header)) throw new RequestError(400, "音色信息无效");
    let metadata: Record<string, unknown>;
    try { metadata = object(JSON.parse(Buffer.from(header, "base64").toString("utf8"))); }
    catch { throw new RequestError(400, "音色信息无效"); }
    const label = text(metadata.label, 30); const sourceText = text(metadata.sourceText, 300); const requestId = text(metadata.requestId, 100);
    if (Number(req.headers["content-length"] ?? 0) > VOICE_IMPORT_BYTES) throw new RequestError(413, "录音不能超过 20 MB");
    const controller = this.reserveTransfer(device.id);
    try {
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) {
        this.requireActive(device); size += chunk.length;
        if (size > VOICE_IMPORT_BYTES) throw new RequestError(413, "录音不能超过 20 MB");
        chunks.push(chunk);
      }
      this.requireActive(device);
      const audio = Buffer.concat(chunks);
      const result = await this.once(device, { requestId, command: "mobile:voice-import", label, sourceText, audioHash: createHash("sha256").update(audio).digest("hex") }, async () => library.import(label, sourceText, audio));
      this.requireActive(device); await this.reply(res, result, req);
    } finally { this.transfers.delete(controller); }
  }
  private async transfer(req: IncomingMessage, res: ServerResponse, device: Device): Promise<void> {
    const files = this.options.files;
    if (!files) throw new RequestError(404, "当前 Mac 不支持文件传输");
    const url = new URL(req.url!, this.url);
    const upload = url.pathname === "/v1/files/upload" && req.method === "POST";
    const kind = url.searchParams.get("kind") ?? "file";
    if (kind !== "file" && kind !== "directory") throw new RequestError(400, "文件类型无效");
    const folder = kind === "directory";
    if (folder && !files.supportsFolders) throw new RequestError(404, "请更新 Mac 后使用文件夹传输");
    if (!upload && !(url.pathname === "/v1/files/download" && req.method === "GET")) throw new RequestError(404, "文件接口不存在");
    const hostId = text(url.searchParams.get("hostId"));
    const target = text(url.searchParams.get(upload ? "directory" : "path"), 4096);
    const name = upload ? text(url.searchParams.get("name"), 240) : "download";
    if (name === "." || name === ".." || /[\\/\u0000-\u001f]/u.test(name)) throw new RequestError(400, "文件名无效");
    const limit = folder ? FOLDER_WIRE_BYTES : FOLDER_BYTES;
    if (upload && Number(req.headers["content-length"]) > limit) throw new RequestError(413, "手机每次传输上限为 64 MB");
    const root = join(this.options.dataDirectory, "transfers");
    const controller = this.reserveTransfer(device.id, hostId);
    const { signal } = controller;
    const cancel = () => { if (!res.writableFinished) controller.abort(); };
    const interruptBody = () => { if (!req.complete) req.destroy(); };
    const check = () => { this.requireActive(device); signal.throwIfAborted(); };
    // Also cover SSH work and paused downloads, where no bytes may move for minutes.
    const expiry = setInterval(() => { if (!this.isAuthorized(device)) controller.abort(); }, 1_000).unref();
    res.once("close", cancel);
    signal.addEventListener("abort", interruptBody, { once: true });
    let temporary: string | undefined;
    try {
      if (res.destroyed) return;
      const scope = this.projectScope(device);
      const scopedTarget = scope && await this.scopedFilePath(scope, hostId, target);
      check();
      await mkdir(root, { recursive: true, mode: 0o700 });
      temporary = await mkdtemp(join(root, "transfer-"));
      const path = join(temporary, folder ? "body" : name);
      if (upload) {
        if (req.headers["content-type"] !== (folder ? FOLDER_CONTENT_TYPE : "application/octet-stream")) throw new RequestError(415, "需要正确的文件传输格式");
        const handle = await open(path, "wx", 0o600); let size = 0;
        try {
          for await (const chunk of req) {
            check(); size += chunk.length;
            if (size > limit) throw new RequestError(413, "手机每次传输上限为 64 MB");
            await handle.writeFile(chunk);
          }
        } finally { await handle.close(); }
        check();
        let source = path;
        if (folder) {
          const parent = join(temporary, "unpacked"); await mkdir(parent, { mode: 0o700 });
          source = join(parent, name); await unpackFolder(path, source, signal);
          check();
        }
        const currentScope = this.projectScope(device);
        const directory = currentScope ? await this.scopedFilePath(currentScope, hostId, target) : target;
        check();
        const result = await files.upload(hostId, directory, source, signal);
        check(); await this.reply(res, publicResult(result), req);
      } else {
        check();
        const remote = scopedTarget ?? target;
        const result = await files.download(hostId, remote, path, folder ? "directory" : undefined, signal);
        check();
        let source = path;
        if (folder) { source = join(temporary, "bundle"); await packFolder(path, source, signal); check(); }
        const info = await stat(source);
        check();
        if (!info.isFile() || info.size > limit) throw new RequestError(413, "手机单文件传输上限为 64 MB");
        res.setHeader("Content-Type", folder ? FOLDER_CONTENT_TYPE : "application/octet-stream");
        res.setHeader("Content-Length", info.size);
        res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}`);
        await this.sendDownload(source, device, res, signal);
      }
    } finally {
      clearInterval(expiry);
      res.off("close", cancel);
      signal.removeEventListener("abort", interruptBody);
      try { if (temporary) await rm(temporary, { recursive: true, force: true }); }
      finally { this.transfers.delete(controller); }
    }
  }
  private async sendDownload(path: string, device: Device, res: ServerResponse, signal: AbortSignal): Promise<void> {
    this.requireActive(device);
    // Recheck each chunk, and also while backpressure prevents further reads.
    // Bytes already delivered or buffered by the transport cannot be recalled.
    const guard = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        try { this.requireActive(device); callback(null, chunk); }
        catch (error) { callback(error as Error); }
      },
    });
    await pipeline(createReadStream(path), guard, res, { signal });
  }
}
