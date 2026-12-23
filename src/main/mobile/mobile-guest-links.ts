import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { guestLinkPage } from "./mobile-guest-link-page";
import { createMobileTextRedactor } from "./mobile-credential-text";

const MAX_TTL_SECS = 24 * 60 * 60;
const MIN_TTL_SECS = 60;
// Retain expired digests briefly so guests can distinguish an expired link from an unknown token.
const EXPIRED_LINK_RETENTION_MS = MAX_TTL_SECS * 1000;
const VIEWER_LEASE_MS = 30_000;
const MAX_ACTIVE_LINKS = 100;
const MAX_INACTIVE_LINKS = 200;
const MAX_PENDING_MESSAGES = 32;
const MAX_REVIEWED_MESSAGES = 32;
const MAX_TEXT_CHARS = 8_000;
const MAX_ATTACHMENTS = 4;
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const MAX_PENDING_BYTES = 20 * 1024 * 1024;
const JSON_LIMIT = 1_000_000;
const controlCharacter = /\p{Cc}/u;
const chatAuthors = new Set(["user", "assistant", "bot"]);

export interface CreatedGuestLink {
  id: string;
  token: string;
  sharePath: string;
  /** Unix milliseconds. */
  expiresAt: number;
}

export interface ActiveGuestLink {
  id: string;
  threadId: string;
  /** Unix milliseconds, as used by the iOS active-link countdown. */
  createdAt: number;
  /** Unix milliseconds. */
  expiresAt: number;
  revoked: boolean;
  viewerConnected: boolean;
  pendingMessages: PendingGuestMessage[];
}

export interface GuestAttachmentMeta {
  name: string;
  sizeBytes: number;
  mimeType?: string;
}

export interface PendingGuestMessage {
  id: string;
  linkId: string;
  threadId: string;
  authorName?: string;
  text: string;
  attachments: GuestAttachmentMeta[];
  /** Unix milliseconds. */
  receivedAt: number;
  status: "pending" | "approved" | "dismissed";
}

interface GuestThreadMessage {
  id: string;
  author: string;
  text: string;
  createdAt: number | null;
}

export interface GuestThreadView {
  threadId: string;
  title: string;
  messages: GuestThreadMessage[];
  expiresAt: number;
  pendingCount: number;
}

interface GuestLinkRecord extends Omit<ActiveGuestLink, "viewerConnected"> {
  tokenHash: number[];
  transcriptIdentity?: string;
  lastViewedAt?: number;
}

interface GuestThreadSource {
  identity: string;
  title?: string;
  messages?: readonly unknown[];
}

type Awaitable<T> = T | Promise<T>;
type CheckAccess = () => void;

export interface MobileGuestLinksOptions {
  dataDirectory: string;
  /** Resolve just the requested thread, or return null if it no longer exists. */
  readThread(threadId: string): Awaitable<GuestThreadSource | null | undefined>;
  getProviderSecrets?(): Awaitable<readonly string[]>;
  /** Clock in Unix milliseconds. */
  now?(): number;
}

class GuestLinkError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const notFound = () => new GuestLinkError(404, "Guest link or message not found");
const unavailable = () => new GuestLinkError(503, "Guest link storage unavailable");
const invalid = (message: string) => new GuestLinkError(400, message);
const hashToken = (token: string) => createHash("sha256").update(token).digest();
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const activeAt = (link: GuestLinkRecord, now: number) => !link.revoked && link.expiresAt > now;
const pendingMessages = (link: GuestLinkRecord) => link.pendingMessages.filter(({ status }) => status === "pending");

function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !value.includes("\0");
}

function validateThreadId(threadId: unknown): asserts threadId is string {
  if (!validText(threadId, 255) || threadId.trim() !== threadId || controlCharacter.test(threadId)) {
    throw invalid("Invalid guest thread ID");
  }
}

function parseAttachment(value: unknown): GuestAttachmentMeta {
  if (!isRecord(value)) throw invalid("Invalid guest attachment metadata");
  const name = Object.hasOwn(value, "name") ? value.name : value.fileName;
  const sizeBytes = Object.hasOwn(value, "sizeBytes") ? value.sizeBytes : value.size;
  const mimeType = Object.hasOwn(value, "mimeType") ? value.mimeType : value.contentType;
  if (!validText(name, 255) || /[/\\]/u.test(name) || name === "." || name === ".." || controlCharacter.test(name)
      || typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0
      || (mimeType != null && (!validText(mimeType, 255) || controlCharacter.test(mimeType)))) {
    throw invalid("Invalid guest attachment metadata");
  }
  return { name, sizeBytes, ...(mimeType == null ? {} : { mimeType }) };
}

function parseGuestMessage(body: unknown, allowEmpty = false, stored = false): Pick<PendingGuestMessage, "authorName" | "text" | "attachments"> {
  if (!isRecord(body)) throw invalid("Invalid guest message");
  const { text, authorName, attachments: inputAttachments = [] } = body;
  if (typeof text !== "string" || text.length > MAX_TEXT_CHARS * 2 || [...text].length > MAX_TEXT_CHARS || text.includes("\0")) {
    throw invalid("Guest message text is invalid or exceeds 8,000 characters");
  }
  if (!Array.isArray(inputAttachments) || inputAttachments.length > MAX_ATTACHMENTS) {
    throw invalid("Guest messages accept up to 4 attachments");
  }
  if (!allowEmpty && !text.trim() && inputAttachments.length === 0) throw invalid("Guest message needs text or an attachment");
  if (authorName != null && (!validText(authorName, 200) || (!stored && controlCharacter.test(authorName)))) throw invalid("Invalid guest author name");
  return { text, ...(authorName == null ? {} : { authorName }), attachments: inputAttachments.map(parseAttachment) };
}

function attachmentBytes(attachments: GuestAttachmentMeta[]): number {
  return attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0);
}

function projectMessage(value: unknown, redact: (value: string) => string): GuestThreadMessage[] {
  if (!isRecord(value)) return [];
  const { id, author, text, createdAt } = value;
  if (typeof id !== "string" || typeof author !== "string" || !chatAuthors.has(author) || typeof text !== "string"
      || ["kind", "type"].some((key) => Object.hasOwn(value, key) && value[key] !== "text" && value[key] !== "message")) {
    return [];
  }
  return [{ id: redact(id), author, text: redact(text), createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : null }];
}

function loadLink(value: unknown): GuestLinkRecord {
  if (!isRecord(value)) throw unavailable();
  const { id, threadId, tokenHash, transcriptIdentity, createdAt, expiresAt, revoked, pendingMessages } = value;
  if (typeof id !== "string" || typeof threadId !== "string" || !Array.isArray(tokenHash) || tokenHash.length !== 32
      || (transcriptIdentity !== undefined && !validText(transcriptIdentity, 256))
      || !tokenHash.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
      || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)
      || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)
      || typeof revoked !== "boolean" || !Array.isArray(pendingMessages)) {
    throw unavailable();
  }
  const messages = pendingMessages.map((message): PendingGuestMessage => {
    if (!isRecord(message)) throw unavailable();
    const { id: messageId, linkId, threadId: messageThreadId, receivedAt, status } = message;
    if (typeof messageId !== "string" || linkId !== id || messageThreadId !== threadId
        || typeof receivedAt !== "number" || !Number.isSafeInteger(receivedAt)
        || (status !== "pending" && status !== "approved" && status !== "dismissed")) {
      throw unavailable();
    }
    // Dismissal clears attachments, so a previously attachment-only message may now be empty.
    const fields = parseGuestMessage(message, status === "dismissed", true);
    return { id: messageId, linkId, threadId, ...fields, receivedAt, status };
  });
  return { id, threadId, tokenHash, transcriptIdentity, createdAt, expiresAt, revoked, pendingMessages: messages };
}

function findToken(links: GuestLinkRecord[], token: string, now: number): GuestLinkRecord {
  if (token.length !== 43 || /[^A-Za-z0-9_-]/.test(token)) throw notFound();
  const digest = hashToken(token);
  let match: GuestLinkRecord | undefined;
  for (const link of links) {
    if (timingSafeEqual(digest, Buffer.from(link.tokenHash))) match = link;
  }
  if (!match || match.revoked) throw notFound();
  if (match.expiresAt <= now) throw new GuestLinkError(410, "Guest link expired");
  return match;
}

/** One manager owns guest-links.json, with operations serialized within that manager. */
export class MobileGuestLinksManager {
  private readonly path: string;
  private readonly now: () => number;
  private links?: GuestLinkRecord[];
  private operations: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MobileGuestLinksOptions) {
    this.path = join(options.dataDirectory, "guest-links.json");
    this.now = options.now ?? Date.now;
  }

  async createLink({ threadId, ttlSecs }: { threadId: string; ttlSecs?: number }, check?: CheckAccess): Promise<CreatedGuestLink> {
    validateThreadId(threadId);
    if (ttlSecs !== undefined && !Number.isSafeInteger(ttlSecs)) throw invalid("Invalid guest link TTL");
    const ttl = Math.max(MIN_TTL_SECS, Math.min(ttlSecs ?? MAX_TTL_SECS, MAX_TTL_SECS));
    const { identity } = await this.readThread(threadId);
    return this.withLinks(async (links, now) => {
      const activeOnOtherThreads = links.filter((link) => link.threadId !== threadId && activeAt(link, now));
      if (activeOnOtherThreads.length >= MAX_ACTIVE_LINKS) throw invalid("Too many active guest links");
      const token = randomBytes(32).toString("base64url");
      const id = randomUUID();
      const expiresAt = now + ttl * 1000;
      const inactive = links.filter((link) => !activeAt(link, now)).slice(-MAX_INACTIVE_LINKS + 1);
      const next = [...inactive, ...activeOnOtherThreads, ...links
        .filter((link) => link.threadId === threadId && activeAt(link, now))
        .map((link) => this.revoke(link))];
      next.push({ id, threadId, tokenHash: [...hashToken(token)], transcriptIdentity: identity, createdAt: now, expiresAt, revoked: false, pendingMessages: [] });
      await this.save(next, check);
      return { id, token, sharePath: `/guest/${token}`, expiresAt };
    });
  }

  listLinks(): Promise<ActiveGuestLink[]> {
    return this.withLinks((links, now) => links.filter((link) => activeAt(link, now)).map((link) => ({
      id: link.id,
      threadId: link.threadId,
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
      revoked: link.revoked,
      viewerConnected: link.lastViewedAt !== undefined && now - link.lastViewedAt < VIEWER_LEASE_MS,
      pendingMessages: structuredClone(pendingMessages(link)),
    })));
  }

  revokeLink(id: string, check?: CheckAccess): Promise<void> {
    return this.withLinks(async (links) => {
      check?.();
      const link = links.find((candidate) => candidate.id === id);
      if (!link) throw notFound();
      if (!link.revoked) await this.save(links.map((candidate) => candidate === link ? this.revoke(link) : candidate), check);
    });
  }

  async approveMessage(id: string, check?: CheckAccess): Promise<PendingGuestMessage & { transcriptIdentity: string }> {
    const link = await this.withLinks((links, now) => {
      check?.();
      const link = links.find((candidate) => activeAt(candidate, now) && candidate.pendingMessages.some((message) => message.id === id));
      if (!link) throw notFound();
      return link;
    });
    // Approval is only a review receipt. The client delivers it to this transcript.
    const thread = await this.readLinkedThread(link);
    const message = await this.reviewMessage(id, "approved", check);
    return { ...message, transcriptIdentity: thread.identity };
  }

  dismissMessage(id: string, check?: CheckAccess): Promise<PendingGuestMessage> {
    return this.reviewMessage(id, "dismissed", check);
  }

  getGuestThreadId(token: string): Promise<string> {
    return this.withLinks((links, now) => findToken(links, token, now).threadId);
  }

  async getGuestThread(token: string): Promise<GuestThreadView> {
    const target = await this.withLinks((links, now) => findToken(links, token, now));
    const thread = await this.readLinkedThread(target);
    const secrets = await this.options.getProviderSecrets?.();
    const redact = createMobileTextRedactor([token, ...(secrets ?? [])]);
    const title = redact(thread.title ?? "Conversation");
    const messages = (thread.messages ?? []).flatMap((message) => projectMessage(message, redact));
    return this.withLinks((links, now) => {
      // Revocation or expiry can happen while the transcript is being read.
      const link = findToken(links, token, now);
      link.lastViewedAt = now;
      return { threadId: redact(link.threadId), title, messages, expiresAt: link.expiresAt, pendingCount: pendingMessages(link).length };
    });
  }

  async submitGuestMessage(token: string, body: unknown, check?: CheckAccess): Promise<PendingGuestMessage> {
    const target = await this.withLinks((links, now) => findToken(links, token, now));
    await this.readLinkedThread(target);
    return this.withLinks(async (links, now) => {
      const link = findToken(links, token, now);
      const input = parseGuestMessage(body);
      const bytes = attachmentBytes(input.attachments);
      if (bytes > MAX_MESSAGE_BYTES) throw invalid("Guest message attachments exceed 10 MiB");
      const pending = pendingMessages(link);
      if (pending.length >= MAX_PENDING_MESSAGES) throw new GuestLinkError(429, "Too many pending guest messages");
      const pendingBytes = attachmentBytes(pending.flatMap((message) => message.attachments));
      if (pendingBytes + bytes > MAX_PENDING_BYTES) throw invalid("Pending guest attachments exceed 20 MiB");
      const message: PendingGuestMessage = {
        id: randomUUID(), linkId: link.id, threadId: link.threadId, ...input, receivedAt: now, status: "pending",
      };
      const updated = { ...link, pendingMessages: [...link.pendingMessages, message] };
      await this.save(links.map((candidate) => candidate === link ? updated : candidate), () => {
        check?.();
        findToken(links, token, this.now());
      });
      return structuredClone(message);
    });
  }

  private reviewMessage(id: string, status: "approved" | "dismissed", check?: CheckAccess): Promise<PendingGuestMessage> {
    return this.withLinks(async (links, now) => {
      check?.();
      for (const link of links) {
        if (!activeAt(link, now)) continue;
        const message = link.pendingMessages.find((candidate) => candidate.id === id);
        if (!message) continue;
        if (message.status !== "pending") throw new GuestLinkError(409, "Guest message has already been reviewed");
        const reviewed = { ...message, status, attachments: status === "dismissed" ? [] : message.attachments };
        const history = link.pendingMessages.filter((entry) => entry.status !== "pending").slice(-MAX_REVIEWED_MESSAGES + 1);
        const pending = pendingMessages(link).filter((entry) => entry !== message);
        const updated = { ...link, pendingMessages: [...history, reviewed, ...pending] };
        await this.save(links.map((candidate) => candidate === link ? updated : candidate), () => {
          check?.();
          if (!activeAt(link, this.now())) throw notFound();
        });
        return structuredClone(reviewed);
      }
      throw notFound();
    });
  }

  private async readThread(threadId: string): Promise<GuestThreadSource> {
    let thread: GuestThreadSource | null | undefined;
    try { thread = await this.options.readThread(threadId); } catch { throw unavailable(); }
    if (thread == null || !validText(thread.identity, 256)) throw notFound();
    return thread;
  }

  private async readLinkedThread(link: GuestLinkRecord): Promise<GuestThreadSource> {
    // Legacy links have no way to prove which Agent transcript was originally shared.
    if (!link.transcriptIdentity) throw notFound();
    const thread = await this.readThread(link.threadId);
    if (thread.identity !== link.transcriptIdentity) throw notFound();
    return thread;
  }

  private revoke(link: GuestLinkRecord): GuestLinkRecord {
    return { ...link, revoked: true, lastViewedAt: undefined, pendingMessages: [] };
  }

  private withLinks<T>(operation: (links: GuestLinkRecord[], now: number) => Awaitable<T>): Promise<T> {
    const result = this.operations.then(async () => {
      const links = this.links ??= await this.load();
      const now = this.now();
      const retained = links.filter((link) => now - link.expiresAt < EXPIRED_LINK_RETENTION_MS);
      const pruned = retained.map((link) => {
        if (activeAt(link, now) || (link.pendingMessages.length === 0 && link.lastViewedAt === undefined)) return link;
        return { ...link, lastViewedAt: undefined, pendingMessages: [] };
      });
      if (pruned.length !== links.length || pruned.some((link, index) => link !== links[index])) await this.save(pruned);
      return operation(pruned, now);
    });
    this.operations = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<GuestLinkRecord[]> {
    try {
      const data: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (!Array.isArray(data)) throw unavailable();
      return data.map(loadLink);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw unavailable();
    }
  }

  private async save(links: GuestLinkRecord[], check?: CheckAccess): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const file = await open(temporary, "wx", 0o600);
      try {
        const records = links.map(({ lastViewedAt: _lastViewedAt, ...record }) => record);
        await file.writeFile(JSON.stringify(records));
        await file.sync();
      } finally {
        await file.close();
      }
      check?.();
      await rename(temporary, this.path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error instanceof GuestLinkError ? error : unavailable();
    }
    this.links = links;
  }
}

export interface GuestLinksRequestContext {
  manager: MobileGuestLinksManager;
  isAuthenticatedDevice: boolean;
  isReadOnly: boolean;
  isDeviceActive?(): boolean;
  isServerActive?(): boolean;
  /** A relay pairing needs a separate browser-reachable HTTPS origin. */
  shareOrigin?: string | null;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^application\/(?:json|[^\s/]+\+json)$/.test(contentType)) throw new GuestLinkError(415, "Expected a JSON request");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > JSON_LIMIT) {
      req.resume();
      throw new GuestLinkError(413, "Guest link request exceeds the JSON size limit");
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (isRecord(body)) return body;
  } catch {
    throw invalid("Invalid JSON request");
  }
  throw invalid("Expected a JSON object");
}

function requireDevice(ctx: GuestLinksRequestContext, mutation: boolean): void {
  if (!ctx.isAuthenticatedDevice || ctx.isDeviceActive?.() === false) throw new GuestLinkError(401, "Device authorization expired or invalid");
  if (mutation && ctx.isReadOnly) throw new GuestLinkError(403, "Guest link management requires full control");
}

function pathSegment(value: string): string {
  try { return decodeURIComponent(value); } catch { throw notFound(); }
}

function guestRoute(url: string | undefined) {
  const path = url?.split("?", 1)[0] ?? "";
  const collection = path === "/v1/guest/links";
  const link = /^\/v1\/guest\/links\/([^/]+)$/u.exec(path);
  const review = /^\/v1\/guest\/messages\/([^/]+)\/(approve|dismiss)$/u.exec(path);
  const guest = !link && /^\/v1\/guest\/([^/]+)\/(thread|message)$/u.exec(path);
  const page = /^\/guest\/([^/]+)\/?$/u.exec(path);
  return { collection, link, review, guest, page };
}

export function guestRequestKind(url: string | undefined): "owner" | "token" | undefined {
  const { collection, link, review, guest, page } = guestRoute(url);
  if (collection || link || review) return "owner";
  if (guest || page) return "token";
}

/** Returns false for paths owned by another dispatcher. Device auth comes from the caller. */
export async function handleGuestLinksRequest(req: IncomingMessage, res: ServerResponse, ctx: GuestLinksRequestContext): Promise<boolean> {
  const { collection, link, review, guest, page } = guestRoute(req.url);
  if (!collection && !link && !review && !guest && !page) return false;

  const { manager } = ctx;
  const method = req.method === "HEAD" ? "GET" : req.method;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  const checkServer = () => {
    if (ctx.isServerActive?.() === false) throw unavailable();
  };
  const checkOwner = () => {
    requireDevice(ctx, true);
    checkServer();
  };
  const reply = (status: number, body?: unknown) => {
    res.statusCode = status;
    if (body === undefined) return res.end();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
  };

  try {
    if (collection && method === "GET") {
      requireDevice(ctx, false);
      const links = await manager.listLinks();
      requireDevice(ctx, false);
      reply(200, links);
    } else if (collection && method === "POST") {
      checkOwner();
      const { threadId, ttlSecs } = await readJson(req);
      validateThreadId(threadId);
      if (ttlSecs !== undefined && typeof ttlSecs !== "number") throw invalid("Invalid guest link TTL");
      if (ctx.shareOrigin === null) throw new GuestLinkError(503, "Guest sharing requires a direct HTTPS address for this Mac.");
      const created = await manager.createLink({ threadId, ttlSecs }, checkOwner);
      checkOwner();
      reply(201, { ...created, sharePath: (ctx.shareOrigin ?? "") + created.sharePath });
    } else if (link && method === "DELETE") {
      checkOwner();
      await manager.revokeLink(pathSegment(link[1]), checkOwner);
      reply(204);
    } else if (review && method === "POST") {
      checkOwner();
      const id = pathSegment(review[1]);
      const message = await (review[2] === "approve" ? manager.approveMessage(id, checkOwner) : manager.dismissMessage(id, checkOwner));
      checkOwner();
      reply(200, message);
    } else if (page && method === "GET") {
      await manager.getGuestThreadId(pathSegment(page[1]));
      checkServer();
      const { html, contentSecurityPolicy } = guestLinkPage();
      res.setHeader("Content-Security-Policy", contentSecurityPolicy);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    } else if (guest && guest[2] === "thread" && method === "GET") {
      const thread = await manager.getGuestThread(pathSegment(guest[1]));
      checkServer();
      reply(200, thread);
    } else if (guest && guest[2] === "message" && method === "POST") {
      const token = pathSegment(guest[1]);
      await manager.getGuestThreadId(token);
      reply(202, await manager.submitGuestMessage(token, await readJson(req), checkServer));
    } else {
      const allow = collection ? "GET, HEAD, POST" : link ? "DELETE" : (page || (guest && guest[2] === "thread")) ? "GET, HEAD" : "POST";
      res.setHeader("Allow", allow);
      reply(405);
    }
  } catch (error) {
    if (res.destroyed || res.writableEnded) return true;
    if (!req.complete) {
      res.setHeader("Connection", "close");
      res.shouldKeepAlive = false;
    }
    const failure = error instanceof GuestLinkError ? error : unavailable();
    reply(failure.status, { error: failure.message });
  }
  return true;
}
