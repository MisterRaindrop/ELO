// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's reply posted back where it was asked (Orca's connector replies): when Moshi wakes a Bot for a
// comment on a PR or MR and the Bot's settings allow replies, the reply that very turn posted goes
// there — the message the supervisor hands back for that wake, never "the latest" one, so an answer to
// something else the user asked meanwhile can't be published. Nothing goes when the turn posted no
// plain reply, or when replies were turned off meanwhile. What goes out carries Moshi's mark, so the
// next read never takes it for a new comment, and is scrubbed of anything shaped like a credential.
import type { BotMessageRecord } from "../../shared/bot-contracts";
import type { ForgeSource } from "../../shared/bot-connectors";
import { redactSecrets } from "../workbench/git-actions/host-command";
import type { ConnectorStore } from "./ConnectorStore";
import { MOSHI_REPLY_MARKER } from "./forge-snapshot";
import type { ForgeReplyTarget } from "./forge-events-poller";

export interface ForgeRepliesOptions {
  store: ConnectorStore;
  bots: { appendMessage(input: { conversationId: string; sender: "system"; text: string }): unknown };
  /** Whether the Bot may post to this forge now (its setting and its Who can ask). */
  mayReply(botId: string, source: ForgeSource): boolean;
  post(source: ForgeSource, ref: string, botId: string, body: string): Promise<string | null>;
  log?: (message: string, error?: unknown) => void;
}

const SOURCE_NAME: Record<ForgeSource, string> = { github: "GitHub", gitlab: "GitLab" };

export class ForgeReplies {
  private readonly posting = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly options: ForgeRepliesOptions) {}

  start(): void {
    this.stopped = false;
  }

  /** After quit begins, a turn that ends posts nothing. */
  stop(): void {
    this.stopped = true;
  }

  /** Resolves once every post under way has ended. */
  async idle(): Promise<void> {
    while (this.posting.size) await Promise.allSettled([...this.posting]);
  }

  /**
   * What a wake for `target` hands the supervisor: it is called once, with the plain reply that wake's
   * own turn posted (null when it posted none), and posts exactly that message.
   */
  replyHandler(conversationId: string, botId: string, target: ForgeReplyTarget): (message: BotMessageRecord | null) => void {
    let done = false;
    return (message) => {
      if (done || this.stopped) return;
      done = true;
      const work = this.finish(conversationId, botId, target, message).catch((error: unknown) => this.options.log?.("发回回复失败", error));
      this.posting.add(work);
      void work.finally(() => this.posting.delete(work));
    };
  }

  private async finish(conversationId: string, botId: string, target: ForgeReplyTarget, message: BotMessageRecord | null): Promise<void> {
    if (!message || message.conversationId !== conversationId || message.sender !== "bot" || message.senderBotId !== botId || message.meta) return;
    const text = message.text.trim();
    if (!text || text === "（没有回复）") return;
    if (!this.options.mayReply(botId, target.source)) return;
    const body = `${redactSecrets(text)}\n\n${MOSHI_REPLY_MARKER}`;
    const { bots } = this.options;
    try {
      const id = await this.options.post(target.source, target.ref, botId, body);
      if (id) this.options.store.notePosted(target.source, target.ref, id);
      bots.appendMessage({ conversationId, sender: "system", text: `已把这条回复发到 ${SOURCE_NAME[target.source]} 的 ${target.place}。` });
    } catch (error) {
      bots.appendMessage({ conversationId, sender: "system", text: `没能把回复发到 ${target.place}：${error instanceof Error ? error.message : String(error)}` });
    }
  }
}
