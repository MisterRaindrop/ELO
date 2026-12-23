import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_MESSAGE_TEXT } from "../../shared/bot-contracts";
import { CoreDatabase } from "../core/database";
import { BotMessageQueue, type EnqueueBotMessageInput } from "./BotMessageQueue";

const databases: CoreDatabase[] = [];
const directories: string[] = [];
const submittedAt = "2026-11-30T10:00:00.000Z";

afterEach(() => {
  for (const core of databases.splice(0)) core.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function database(path = ":memory:"): CoreDatabase {
  const core = new CoreDatabase(path);
  databases.push(core);
  return core;
}

function diskPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "bot-message-queue-"));
  directories.push(directory);
  return join(directory, "core.sqlite");
}

function fixture(core = database()) {
  const queue = new BotMessageQueue(core, () => new Date(submittedAt));
  let sequence = 0;
  const add = (input: Partial<EnqueueBotMessageInput> = {}) => queue.enqueue({
    conversationId: "conversation-1",
    clientMessageId: `client-${++sequence}`,
    targetExecutionId: "execution-1",
    targetAgentId: "codex",
    text: "顺便检查一下超时逻辑",
    ...input,
  }).item;
  return { core, queue, add };
}

describe("BotMessageQueue", () => {
  it("initializes its schema idempotently and persists an independent tray with attachments and reply context", () => {
    const { core, queue, add } = fixture();
    const attachments = [{ kind: "file" as const, id: "notes", label: "说明", context: "原始上下文", taskIds: ["task-1"] }];
    const item = add({ attachments, replyToMessageId: "reply-1", text: "  保留格式\n及空白  " });
    attachments[0].context = "caller changed";
    expect(item).toMatchObject({
      clientMessageId: "client-1", conversationId: "conversation-1", targetExecutionId: "execution-1", targetAgentId: "codex",
      state: "queued", revision: 1, order: 1, submittedAt, text: "  保留格式\n及空白  ", replyToMessageId: "reply-1",
      attachments: [{ context: "原始上下文", taskIds: ["task-1"] }],
    });
    const second = new BotMessageQueue(core);
    expect(second.get(item.id)).toEqual(item);
    expect(queue.list("conversation-1")).toEqual([item]);
    expect(core.db.prepare("SELECT COUNT(*) AS count FROM messages").get()).toMatchObject({ count: 0 });
    expect(queue.list("other-conversation")).toEqual([]);
    expect(queue.get("missing")).toBeUndefined();
  });

  it("deduplicates retries by conversation and client id without rewriting edited content or consuming an order slot", () => {
    const { queue, add } = fixture();
    const first = add();
    const updated = queue.update({ id: first.id, expectedRevision: 1, text: "编辑后的内容" });
    const retry = queue.enqueue({
      conversationId: first.conversationId, clientMessageId: first.clientMessageId,
      targetExecutionId: "another-execution", targetAgentId: "claude", text: "原始重试",
    });
    expect(retry).toEqual({ item: updated, created: false });
    const next = add();
    expect(next.order).toBe(2);
    const other = add({ conversationId: "conversation-2", clientMessageId: first.clientMessageId });
    expect(other.id).not.toBe(first.id);
    expect(other.order).toBe(1);
    expect(queue.list(first.conversationId)).toEqual([updated, next]);
  });

  it("validates text on enqueue and edit, accepts the exact length limit and preserves a rejected edit", () => {
    const { queue, add } = fixture();
    for (const text of ["", " \n\t", "a".repeat(MAX_MESSAGE_TEXT + 1)]) expect(() => add({ text })).toThrow(/不能为空|不能超过/u);
    const item = add({ text: "a".repeat(MAX_MESSAGE_TEXT) });
    expect(item.order).toBe(1);
    for (const text of ["", " \n\t", "a".repeat(MAX_MESSAGE_TEXT + 1)]) {
      expect(() => queue.update({ id: item.id, expectedRevision: 1, text })).toThrow(/不能为空|不能超过/u);
      expect(queue.get(item.id)).toEqual(item);
    }
    expect(queue.update({ id: item.id, expectedRevision: 1, text: "b".repeat(MAX_MESSAGE_TEXT) }).revision).toBe(2);
  });

  it("checks edit revisions, including edits made while paused", () => {
    const { queue, add } = fixture();
    const item = add();
    const edited = queue.update({ id: item.id, expectedRevision: 1, text: "先检查重试" });
    expect(edited).toMatchObject({ revision: 2, text: "先检查重试", submittedAt });
    expect(() => queue.update({ id: item.id, expectedRevision: 1, text: "过期编辑" })).toThrow(/版本冲突/u);
    queue.pauseExecution(item.targetExecutionId, "执行失败");
    expect(() => queue.update({ id: item.id, expectedRevision: 2, text: "暂停前的编辑" })).toThrow(/版本冲突/u);
    expect(queue.update({ id: item.id, expectedRevision: 3, text: "暂停后编辑" })).toMatchObject({
      state: "paused", revision: 4, text: "暂停后编辑", pauseReason: "执行失败",
    });
  });

  it("cancels with optimistic concurrency, retains the idempotency key and never claims cancelled items", () => {
    const { queue, add } = fixture();
    const item = add();
    queue.update({ id: item.id, expectedRevision: 1, text: "新版" });
    expect(() => queue.cancel({ id: item.id, expectedRevision: 1 })).toThrow(/版本冲突/u);
    const cancelled = queue.cancel({ id: item.id, expectedRevision: 2 });
    expect(cancelled).toMatchObject({ state: "cancelled", revision: 3 });
    expect(queue.list(item.conversationId)).toEqual([]);
    expect(queue.claimNext(item.targetExecutionId)).toBeUndefined();
    expect(queue.cancel({ id: item.id, expectedRevision: 3 })).toEqual(cancelled);
    expect(add({ clientMessageId: item.clientMessageId })).toEqual(cancelled);
    expect(() => queue.update({ id: item.id, expectedRevision: 3, text: "不能复活" })).toThrow(/状态已变更/u);
    expect(() => queue.claimById({ id: item.id, expectedRevision: 3 })).toThrow(/状态已变更/u);
  });

  it("moves messages before another item or to the end, updates every affected revision and preserves enqueue order growth", () => {
    const { queue, add } = fixture();
    const first = add();
    const second = add();
    const third = add();
    const moved = queue.move({ id: third.id, beforeId: first.id, expectedRevision: 1 });
    expect(moved.map((item) => [item.id, item.order, item.revision])).toEqual([
      [third.id, 1, 2], [first.id, 2, 2], [second.id, 3, 2],
    ]);
    expect(() => queue.move({ id: first.id, beforeId: null, expectedRevision: 1 })).toThrow(/版本冲突/u);
    expect(() => queue.update({ id: second.id, expectedRevision: 1, text: "旧顺序的编辑" })).toThrow(/版本冲突/u);
    const tail = queue.move({ id: third.id, beforeId: null, expectedRevision: 2 });
    expect(tail.map((item) => item.id)).toEqual([first.id, second.id, third.id]);
    expect(queue.move({ id: third.id, expectedRevision: 3 })).toEqual(tail);
    expect(queue.move({ id: first.id, beforeId: first.id, expectedRevision: 3 })).toEqual(tail);
    expect(add().order).toBe(4);
    expect(queue.claimNext(first.targetExecutionId)?.id).toBe(first.id);
  });

  it("refuses cross-conversation, missing, cancelled and sending move anchors atomically", () => {
    const { queue, add } = fixture();
    const item = add();
    const other = add({ conversationId: "conversation-2" });
    const cancelled = add();
    queue.cancel({ id: cancelled.id, expectedRevision: 1 });
    const sending = add();
    queue.claimById({ id: sending.id, expectedRevision: 1 });
    const before = queue.list(item.conversationId);
    for (const beforeId of [other.id, "missing", "", cancelled.id, sending.id]) {
      expect(() => queue.move({ id: item.id, beforeId, expectedRevision: 1 })).toThrow(/同一对话|待发送/u);
      expect(queue.list(item.conversationId)).toEqual(before);
    }
  });

  it.each(["sending", "unconfirmed"] as const)("reorders paused items without crossing a message in the %s state", (state) => {
    const { queue, add } = fixture();
    const first = add();
    const fixed = add();
    const third = add();
    const fourth = add();
    queue.claimById({ id: fixed.id, expectedRevision: 1 });
    if (state === "unconfirmed") queue.markUnconfirmed(fixed.id, "结果未知");
    queue.pauseExecution(first.targetExecutionId, "断开连接");
    const before = queue.list(first.conversationId);
    expect(() => queue.move({ id: fixed.id, beforeId: first.id, expectedRevision: before[1].revision })).toThrow(/正在发送|状态已变更/u);
    expect(() => queue.move({ id: third.id, beforeId: fixed.id, expectedRevision: 2 })).toThrow(/待发送/u);
    expect(() => queue.move({ id: third.id, beforeId: first.id, expectedRevision: 2 })).toThrow(/跨过/u);
    expect(() => queue.move({ id: first.id, beforeId: null, expectedRevision: 2 })).toThrow(/跨过/u);
    expect(queue.list(first.conversationId)).toEqual(before);
    const moved = queue.move({ id: fourth.id, beforeId: third.id, expectedRevision: 2 });
    expect(moved).toEqual([
      before[0], before[1], { ...before[3], order: 3, revision: 3 }, { ...before[2], order: 4, revision: 3 },
    ]);
  });

  it("atomically claims the lowest order for the target execution and does not return it again", () => {
    const { queue, add } = fixture();
    const other = add({ targetExecutionId: "execution-other" });
    const first = add();
    const second = add();
    const third = add();
    queue.move({ id: third.id, beforeId: first.id, expectedRevision: 1 });
    for (const item of [third, first, second]) {
      expect(queue.claimNext(first.targetExecutionId)).toMatchObject({ id: item.id, state: "sending", revision: 3 });
      expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
      queue.markDelivered(item.id);
    }
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    expect(queue.get(other.id)).toEqual(other);
  });

  it("rolls back a nested claim with its transaction and keeps claims exclusive across database connections", () => {
    const path = diskPath();
    const { core, queue, add } = fixture(database(path));
    const first = add();
    const second = add();
    expect(() => core.transaction(() => {
      expect(queue.claimNext(first.targetExecutionId)?.id).toBe(first.id);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(queue.get(first.id)).toEqual(first);
    const competing = new BotMessageQueue(database(path));
    expect(competing.claimNext(first.targetExecutionId)?.id).toBe(first.id);
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    expect(() => queue.claimById({ id: second.id, expectedRevision: 1 })).toThrow(/正在发送/u);
    expect(queue.get(first.id)).toMatchObject({ state: "sending", revision: 2 });
    expect(queue.get(second.id)).toEqual(second);
    competing.markDelivered(first.id);
    expect(queue.claimNext(first.targetExecutionId)?.id).toBe(second.id);
    expect(competing.claimNext(first.targetExecutionId)).toBeUndefined();
  });

  it("blocks both claim paths only for the target of an explicit out-of-order send", () => {
    const { queue, add } = fixture();
    const first = add();
    const later = add({ conversationId: "conversation-2" });
    const other = add({ targetExecutionId: "execution-other" });
    queue.claimById({ id: later.id, expectedRevision: 1 });
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    expect(() => queue.claimById({ id: first.id, expectedRevision: 1 }, "en")).toThrow(/already being sent/u);
    expect(queue.get(first.id)).toEqual(first);
    expect(queue.claimNext(other.targetExecutionId)?.id).toBe(other.id);
    queue.markDelivered(later.id);
    expect(queue.claimNext(first.targetExecutionId)?.id).toBe(first.id);
  });

  it("blocks on a paused head until cancellation, then delivers queued followers in order", () => {
    const { queue, add } = fixture();
    const head = add();
    queue.pauseExecution(head.targetExecutionId, "断线");
    const first = add();
    const second = add();
    expect(queue.claimNext(head.targetExecutionId)).toBeUndefined();
    expect(queue.get(first.id)).toEqual(first);
    queue.cancel({ id: head.id, expectedRevision: 2 });
    expect(queue.claimNext(head.targetExecutionId)?.id).toBe(first.id);
    queue.markDelivered(first.id);
    expect(queue.claimNext(head.targetExecutionId)?.id).toBe(second.id);
  });

  it("uses insertion order for tied queue orders even when the earlier item is unconfirmed", () => {
    const { queue, add } = fixture();
    const head = add();
    const next = add({ conversationId: "conversation-2" });
    expect(next.order).toBe(head.order);
    queue.claimById({ id: head.id, expectedRevision: 1 });
    queue.markUnconfirmed(head.id, "结果未知");
    expect(queue.claimNext(head.targetExecutionId)).toBeUndefined();
    queue.markDelivered(head.id);
    expect(queue.claimNext(head.targetExecutionId)?.id).toBe(next.id);
  });

  it("rejects editing, cancellation, moving and a second claim once an item is sending", () => {
    const { queue, add } = fixture();
    const item = add();
    const sending = queue.claimById({ id: item.id, expectedRevision: 1 });
    expect(sending).toMatchObject({ state: "sending", revision: 2 });
    const input = { id: item.id, expectedRevision: 2 };
    for (const work of [
      () => queue.update({ ...input, text: "迟到的编辑" }), () => queue.cancel(input),
      () => queue.move(input), () => queue.claimById(input),
    ]) expect(work).toThrow(/正在发送/u);
    expect(queue.get(item.id)).toEqual(sending);
  });

  it("pauses only queued messages for the failed execution and resumes only paused items in the selected conversation", () => {
    const { queue, add } = fixture();
    const sending = add();
    queue.claimById({ id: sending.id, expectedRevision: 1 });
    const first = add();
    const second = add();
    const otherExecution = add({ targetExecutionId: "execution-other" });
    const otherConversation = add({ conversationId: "conversation-2", targetExecutionId: "execution-2" });
    expect(queue.pauseExecution(first.targetExecutionId, "当前一轮失败")).toBe(2);
    expect(queue.pauseExecution(first.targetExecutionId, "重复暂停")).toBe(0);
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    expect(queue.get(first.id)).toMatchObject({ state: "paused", revision: 2, pauseReason: "当前一轮失败" });
    expect(queue.get(second.id)).toMatchObject({ state: "paused", revision: 2 });
    expect(queue.get(otherExecution.id)).toEqual(otherExecution);
    queue.pauseExecution(otherConversation.targetExecutionId, "别的对话暂停");
    const unconfirmed = queue.markUnconfirmed(sending.id, "缺少回执")!;
    const resumed = queue.resumeConversation(first.conversationId);
    expect(resumed.map((item) => item.state)).toEqual(["unconfirmed", "queued", "queued", "queued"]);
    expect(queue.get(first.id)).toMatchObject({ revision: 3 });
    expect(queue.get(first.id)).not.toHaveProperty("pauseReason");
    expect(queue.get(otherConversation.id)).toMatchObject({ state: "paused", pauseReason: "别的对话暂停" });
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    queue.claimById({ id: unconfirmed.id, expectedRevision: unconfirmed.revision });
    expect(queue.claimNext(first.targetExecutionId)).toBeUndefined();
    queue.markDelivered(unconfirmed.id);
    expect(queue.claimNext(first.targetExecutionId)?.id).toBe(first.id);
    queue.markDelivered(first.id);
    expect(queue.claimNext(first.targetExecutionId)?.id).toBe(second.id);
    expect(queue.resumeConversation("missing")).toEqual([]);
  });

  it("never automatically retries an unconfirmed delivery, but allows a revision-checked explicit retry or cancellation", () => {
    const { queue, add } = fixture();
    const item = add();
    queue.claimById({ id: item.id, expectedRevision: 1 });
    const unconfirmed = queue.markUnconfirmed(item.id, "提供方未确认回执")!;
    expect(unconfirmed).toMatchObject({ state: "unconfirmed", revision: 3, pauseReason: "提供方未确认回执" });
    expect(queue.markUnconfirmed(item.id, "提供方未确认回执")).toEqual(unconfirmed);
    expect(queue.claimNext(item.targetExecutionId)).toBeUndefined();
    expect(queue.pauseExecution(item.targetExecutionId, "断线")).toBe(0);
    expect(queue.resumeConversation(item.conversationId)).toEqual([unconfirmed]);
    expect(() => queue.update({ id: item.id, expectedRevision: 3, text: "未知状态不可编辑" })).toThrow(/状态已变更/u);
    expect(() => queue.claimById({ id: item.id, expectedRevision: 2 })).toThrow(/版本冲突/u);
    const retry = queue.claimById({ id: item.id, expectedRevision: 3 });
    expect(retry).toMatchObject({ state: "sending", revision: 4 });
    expect(retry).not.toHaveProperty("pauseReason");
    queue.markUnconfirmed(item.id, "依然未知");
    expect(queue.cancel({ id: item.id, expectedRevision: 5 })).toMatchObject({ state: "cancelled", revision: 6 });
    expect(queue.markUnconfirmed(item.id, "迟到的错误")).toBeUndefined();
  });

  it("supports explicit send-now from a paused item and rejects a stale claim", () => {
    const { queue, add } = fixture();
    const item = add();
    queue.pauseExecution(item.targetExecutionId, "失败");
    expect(() => queue.claimById({ id: item.id, expectedRevision: 1 })).toThrow(/版本冲突/u);
    const claimed = queue.claimById({ id: item.id, expectedRevision: 2 });
    expect(claimed).toMatchObject({ state: "sending", revision: 3 });
    expect(claimed).not.toHaveProperty("pauseReason");
  });

  it("retains durable delivery tombstones, so retries and crash recovery cannot re-send acknowledged items", () => {
    const path = diskPath();
    const { core, queue, add } = fixture(database(path));
    const item = add();
    expect(() => queue.markDelivered(item.id)).toThrow(/尚未领取/u);
    queue.claimNext(item.targetExecutionId);
    queue.markDelivered(item.id);
    queue.markDelivered(item.id);
    expect(queue.get(item.id)).toBeUndefined();
    expect(queue.list(item.conversationId)).toEqual([]);
    expect(queue.markUnconfirmed(item.id, "迟到的错误")).toBeUndefined();
    core.close();
    const restarted = new BotMessageQueue(database(path));
    expect(restarted.recoverInterrupted()).toBe(0);
    const retry = restarted.enqueue({ ...item, text: "renderer retry" });
    expect(retry).toMatchObject({ created: false, item: { id: item.id, text: item.text } });
    expect(restarted.list(item.conversationId)).toEqual([]);
    expect(restarted.claimNext(item.targetExecutionId)).toBeUndefined();
    expect(() => restarted.claimById({ id: item.id, expectedRevision: retry.item.revision })).toThrow(/已投递/u);
    expect(restarted.enqueue({ ...item, clientMessageId: "new-client" }).item.order).toBe(2);
  });

  it("accepts a late provider acknowledgement for an unconfirmed item", () => {
    const { queue, add } = fixture();
    const item = add();
    queue.claimNext(item.targetExecutionId);
    queue.markUnconfirmed(item.id, "超时");
    queue.markDelivered(item.id);
    expect(queue.list(item.conversationId)).toEqual([]);
    expect(add({ clientMessageId: item.clientMessageId }).id).toBe(item.id);
  });

  it("recovers persisted sending items as unconfirmed exactly once without disturbing other states", () => {
    const path = diskPath();
    const { core, queue, add } = fixture(database(path));
    const sending = add();
    const queued = add();
    const paused = add({ targetExecutionId: "paused-execution" });
    queue.pauseExecution(paused.targetExecutionId, "断线");
    const cancelled = add();
    queue.cancel({ id: cancelled.id, expectedRevision: 1 });
    const unknown = add();
    queue.claimById({ id: unknown.id, expectedRevision: 1 });
    queue.markUnconfirmed(unknown.id, "已有未确认原因");
    queue.claimById({ id: sending.id, expectedRevision: 1 });
    core.close();
    const restarted = new BotMessageQueue(database(path));
    expect(restarted.recoverInterrupted()).toBe(1);
    expect(restarted.get(sending.id)).toMatchObject({
      state: "unconfirmed", revision: 3, pauseReason: "上次退出时投递结果未确认，请确认后再发送",
    });
    expect(restarted.recoverInterrupted()).toBe(0);
    expect(restarted.get(queued.id)).toEqual(queued);
    expect(restarted.get(paused.id)).toMatchObject({ state: "paused", revision: 2, pauseReason: "断线" });
    expect(restarted.get(unknown.id)).toMatchObject({ state: "unconfirmed", revision: 3, pauseReason: "已有未确认原因" });
    expect(restarted.list(queued.conversationId).map((item) => item.id)).toEqual([sending.id, queued.id, paused.id, unknown.id]);
    expect(restarted.claimNext(queued.targetExecutionId)).toBeUndefined();
    restarted.cancel({ id: sending.id, expectedRevision: 3 });
    expect(restarted.claimNext(queued.targetExecutionId)?.id).toBe(queued.id);
    restarted.markDelivered(queued.id);
    expect(restarted.claimNext(queued.targetExecutionId)).toBeUndefined();
  });

  it("handles missing ids without creating rows or resurrecting queued items as unconfirmed", () => {
    const { queue, add } = fixture();
    const input = { id: "missing", expectedRevision: 1 };
    for (const work of [
      () => queue.update({ ...input, text: "text" }), () => queue.cancel(input),
      () => queue.move(input), () => queue.claimById(input),
    ]) expect(work).toThrow(/不存在/u);
    expect(queue.markUnconfirmed("missing", "error")).toBeUndefined();
    expect(() => queue.markDelivered("missing")).not.toThrow();
    const queued = add();
    expect(queue.markUnconfirmed(queued.id, "未领取")).toBeUndefined();
    expect(queue.get(queued.id)).toEqual(queued);
  });
});
