/*
 * The credit-based output delivery here follows Orca's PTY delivery layer
 * (stablyai/orca, src/main/ipc/pty/delivery: constants, accounting, producer flow control),
 * Copyright (c) Stably AI, MIT License. Its numbers are kept; the code is written for Moshi.
 */
import type { TerminalChunk } from "../../shared/contracts";
import { TerminalTextQueue } from "../../daemon/transport/terminal-text-queue";

/** Normal frames stay small. Pack sustained floods into fewer IPC sends. */
export const outputChunkChars = 16 * 1024;
const bulkChunkChars = 4 * outputChunkChars;
/** Bound pieces per connection per round, so one flood cannot hold the others up. */
const chunksPerRound = 2;
/** Sent but not yet drawn, per connection and over all of them. */
export const connectionInFlightChars = 512 * 1024;
export const totalInFlightChars = 8 * 1024 * 1024;
/** Extra room for a connection the user is typing into, so its echo is never stuck behind a flood. */
const interactiveConnectionReserveChars = 512 * 1024;
const interactiveTotalReserveChars = 256 * 1024;
/** Hard limits even when the PTY cannot be paused or a caller forces a flush. */
export const pendingHardLimitChars = 2 * 1024 * 1024;
const subscriberHardLimitChars = pendingHardLimitChars + connectionInFlightChars + interactiveConnectionReserveChars;
/** How long after a keystroke a connection counts as being typed into. */
const interactiveWindowMs = 1_000;
/** Waiting here past the high mark pauses the program's output at its source; below the low mark it goes on. */
export const producerHighWaterChars = 256 * 1024;
export const producerLowWaterChars = 32 * 1024;
const roundDelayMs = 2;
const continueDelayMs = 1;
const fastPathMaxChars = 512;
const fastPathCooldownMs = 4;
/** A view that went away never reports what it drew; after this long without a word, stop waiting for it. */
export const ackSilenceMs = 10_000;

export interface TerminalOutputScheduler {
  enqueue(chunk: TerminalChunk): void;
  /** Sends everything waiting for this connection now, credit or not (before a snapshot or its exit). */
  flushConnection(connectionId: string): void;
  addSubscriber(connectionId: string, subscriberId: number): void;
  removeSubscriber(connectionId: string, subscriberId: number): void;
  /** Track a recovery snapshot until it is drawn, just like a live write. */
  sendRecoverySnapshot(chunk: TerminalChunk, subscriberId: number, send: (chunk: TerminalChunk) => boolean): boolean;
  /** Copy the remaining delivery credit before retiring a connection. */
  outstanding(connectionId: string, subscriberId: number): TerminalChunk["ack"];
  /** The subscriber drew `chars` of what was sent in `epoch`. */
  ack(connectionId: string, subscriberId: number, chars: number, epoch: number): void;
  /** Someone typed into this connection. */
  noteInput(connectionId: string): void;
  /** Whatever was sent is no longer waited on: its view was taken down or redrawn from a snapshot. */
  writeOff(connectionId: string): void;
  close(connectionId: string): void;
  dispose(): void;
}

interface SubscriberCredit {
  outstanding: number;
  epoch: number;
  lastAckAt: number;
  gapAt?: number;
  settleGap?: () => void;
}

interface ConnectionState {
  connectionId: string;
  pending: TerminalTextQueue;
  subscribers: Map<number, SubscriberCredit>;
  outstanding: number;
  nextEpoch: number;
  lastInputAt: number;
  lastFastDispatchAt: number;
  fastDispatchPending: boolean;
  producerPaused: boolean;
}

function endsWithHighSurrogate(data: string): boolean {
  const last = data.charCodeAt(data.length - 1);
  return last >= 0xd800 && last <= 0xdbff;
}

export function createTerminalOutputScheduler(options: {
  /** False when this subscriber did not take the output. */
  send(chunk: TerminalChunk, subscriberId: number): boolean;
  setProducerPaused(connectionId: string, paused: boolean): void;
  onDataGap(connectionId: string, subscriberId: number, drained: Promise<void>): void;
  now?: () => number;
  batchWindowMs?: number;
}): TerminalOutputScheduler {
  const now = options.now ?? Date.now;
  const states = new Map<string, ConnectionState>();
  let inFlight = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let immediateRound = false;
  /** The timer set is only the silence check: everything waiting is out of credit. */
  let waitingOnAcks = false;
  let rotation = 0;

  const state = (connectionId: string): ConnectionState => {
    let current = states.get(connectionId);
    if (!current) {
      current = {
        connectionId, pending: new TerminalTextQueue(), subscribers: new Map(), outstanding: 0, nextEpoch: 0, lastInputAt: -Infinity,
        lastFastDispatchAt: -Infinity, fastDispatchPending: false, producerPaused: false,
      };
      states.set(connectionId, current);
    }
    return current;
  };

  const setProducer = (connectionId: string, current: ConnectionState, paused: boolean): void => {
    if (current.producerPaused === paused) return;
    current.producerPaused = paused;
    try {
      options.setProducerPaused(connectionId, paused);
    } catch { /* flow control must never stop delivery */ }
  };

  const settleProducer = (connectionId: string, current: ConnectionState): void => {
    if (!current.producerPaused && current.pending.length > producerHighWaterChars) setProducer(connectionId, current, true);
    else if (current.producerPaused && current.pending.length < producerLowWaterChars) setProducer(connectionId, current, false);
  };

  const interactive = (current: ConnectionState, at = now()): boolean => at - current.lastInputAt < interactiveWindowMs;

  const creditLimit = (current: ConnectionState): number =>
    connectionInFlightChars + (interactive(current) ? interactiveConnectionReserveChars : 0);

  const canSend = (current: ConnectionState): boolean =>
    current.outstanding < creditLimit(current) &&
    inFlight < totalInFlightChars + (interactive(current) ? interactiveTotalReserveChars : 0);

  const hasLiveSubscriber = (current: ConnectionState): boolean => {
    for (const subscriber of current.subscribers.values()) {
      if (!subscriber.settleGap) return true;
    }
    return false;
  };

  const updateCredit = (current: ConnectionState): boolean => {
    // All live subscribers see the same stream. The most outstanding (min acknowledged)
    // determines when to send more, including when a subscriber starts midway through a stream.
    let outstanding = 0;
    for (const subscriber of current.subscribers.values()) {
      if (!subscriber.settleGap) outstanding = Math.max(outstanding, subscriber.outstanding);
    }
    const released = current.outstanding - outstanding;
    inFlight -= released;
    current.outstanding = outstanding;
    return released > 0;
  };

  const markGap = (connectionId: string, subscriberId: number, subscriber: SubscriberCredit): void => {
    if (subscriber.settleGap) return;
    subscriber.gapAt = now();
    const promise = new Promise<void>((resolve) => { subscriber.settleGap = resolve; });
    if (subscriber.outstanding === 0) subscriber.settleGap!();
    options.onDataGap(connectionId, subscriberId, promise);
  };

  const sendPiece = (connectionId: string, current: ConnectionState, size: number): void => {
    const data = current.pending.take(size);
    for (const [subscriberId, subscriber] of current.subscribers) {
      if (subscriber.settleGap) continue;
      if (subscriber.outstanding > 0 && subscriber.outstanding + data.length > subscriberHardLimitChars) {
        markGap(connectionId, subscriberId, subscriber);
        continue;
      }
      if (!options.send({ connectionId, data, ack: { chars: data.length, epoch: subscriber.epoch } }, subscriberId)) continue;
      if (subscriber.outstanding === 0) subscriber.lastAckAt = now();
      subscriber.outstanding += data.length;
    }
    updateCredit(current);
  };

  const forget = (current: ConnectionState, subscriber: SubscriberCredit): void => {
    subscriber.outstanding = 0;
    subscriber.epoch = current.nextEpoch++;
  };

  const schedule = (delay: number, silenceCheck = false): void => {
    if (timer !== undefined) return;
    timer = setTimeout(round, delay);
    timer.unref?.();
    immediateRound = delay === 0 && !silenceCheck;
    waitingOnAcks = silenceCheck;
  };

  /** Run a round as soon as possible, replacing the next timer even if it is the silence check. */
  const roundNow = (): void => {
    if (timer !== undefined && immediateRound) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    schedule(0);
  };

  function sendRound(current: ConnectionState): boolean {
    const fastDispatch = current.fastDispatchPending;
    current.fastDispatchPending = false;
    let sent = false;
    for (let piece = 0; piece < chunksPerRound && current.pending.length > 0; piece += 1) {
      if (!canSend(current)) break;
      if (fastDispatch && piece === 0) current.lastFastDispatchAt = now();
      const bulk = current.pending.length >= 2 * bulkChunkChars
        && current.outstanding + bulkChunkChars <= creditLimit(current)
        && inFlight + bulkChunkChars <= totalInFlightChars;
      sendPiece(current.connectionId, current, bulk ? bulkChunkChars : outputChunkChars);
      sent = true;
    }
    settleProducer(current.connectionId, current);
    return sent;
  }

  function round(): void {
    timer = undefined;
    waitingOnAcks = false;
    const at = now();
    let nextSilenceAt = Infinity;
    const waiting: ConnectionState[] = [];
    for (const [connectionId, current] of states) {
      for (const [subscriberId, subscriber] of current.subscribers) {
        if (subscriber.outstanding === 0) continue;
        if (subscriber.gapAt === undefined && at - subscriber.lastAckAt >= ackSilenceMs) {
          markGap(connectionId, subscriberId, subscriber);
        }
        const deadline = (subscriber.gapAt ?? subscriber.lastAckAt) + ackSilenceMs;
        if (at >= deadline && subscriber.settleGap) {
          // A departed renderer can leave this epoch permanently unacknowledged.
          forget(current, subscriber);
          subscriber.settleGap();
        } else {
          nextSilenceAt = Math.min(nextSilenceAt, deadline);
        }
      }
      updateCredit(current);
      if (current.pending.length > 0) waiting.push(current);
    }
    // Connections being typed into first; the rest take turns leading.
    if (waiting.length > 0) rotation = (rotation + 1) % waiting.length;
    let sentAny = false;
    const background: ConnectionState[] = [];
    for (let i = 0; i < waiting.length; i++) {
      const current = waiting[(rotation + i) % waiting.length];
      if (interactive(current, at)) sentAny = sendRound(current) || sentAny;
      else background.push(current);
    }
    for (const current of background) sentAny = sendRound(current) || sentAny;
    if (sentAny && waiting.some((current) => current.pending.length > 0)) schedule(continueDelayMs);
    else if (inFlight > 0 || nextSilenceAt < Infinity) {
      schedule(Math.min(ackSilenceMs, Math.max(0, nextSilenceAt - now())), true);
    }
  }

  return {
    enqueue(chunk): void {
      if (chunk.data.length === 0) return;
      const { connectionId, data } = chunk;
      const current = state(connectionId);
      if (current.pending.length + data.length > pendingHardLimitChars) {
        // Drop the backlog for subscribers that are blocking this connection.
        // Send the retained prefix to the others before admitting newer bytes.
        for (const [subscriberId, subscriber] of current.subscribers) {
          if (data.length > pendingHardLimitChars || subscriber.outstanding >= creditLimit(current)) {
            markGap(connectionId, subscriberId, subscriber);
          }
        }
        updateCredit(current);
        if (!hasLiveSubscriber(current)) current.pending = new TerminalTextQueue();
        while (current.pending.length > 0 && current.pending.length + data.length > pendingHardLimitChars) {
          sendPiece(connectionId, current, outputChunkChars);
        }
        current.fastDispatchPending = false;
        settleProducer(connectionId, current);
        if (timer !== undefined) roundNow();
      }
      if (!hasLiveSubscriber(current)) return;
      const wasEmpty = current.pending.length === 0;
      current.pending.append(data);
      settleProducer(chunk.connectionId, current);
      // A trailing high surrogate keeps its ordinary batching window to join the next chunk.
      if (
        wasEmpty && !chunk.reset && chunk.data.length <= fastPathMaxChars && !endsWithHighSurrogate(chunk.data) &&
        process.env.MOSHI_DISABLE_FASTPATH !== "1" && interactive(current) && canSend(current) &&
        now() - current.lastFastDispatchAt >= fastPathCooldownMs
      ) {
        current.fastDispatchPending = true;
        roundNow();
        return;
      }
      if (waitingOnAcks && canSend(current)) {
        clearTimeout(timer);
        timer = undefined;
      }
      // Never delay the leading interactive tick above. Let a burst fill a
      // frame before waking Electron, but drain full frames promptly.
      schedule(current.pending.length >= outputChunkChars ? roundDelayMs : options.batchWindowMs ?? roundDelayMs);
    },
    flushConnection(connectionId): void {
      const current = states.get(connectionId);
      if (!current || current.pending.length === 0) return;
      current.fastDispatchPending = false;
      while (current.pending.length > 0) sendPiece(connectionId, current, Number.POSITIVE_INFINITY);
      settleProducer(connectionId, current);
      if (inFlight > 0) schedule(ackSilenceMs, true);
    },
    addSubscriber(connectionId, subscriberId): void {
      const current = state(connectionId);
      if (current.subscribers.has(subscriberId)) return;
      current.subscribers.set(subscriberId, { outstanding: 0, epoch: current.nextEpoch++, lastAckAt: now() });
    },
    removeSubscriber(connectionId, subscriberId): void {
      const current = states.get(connectionId);
      if (!current) return;
      current.subscribers.get(subscriberId)?.settleGap?.();
      if (!current.subscribers.delete(subscriberId)) return;
      if (updateCredit(current) && timer !== undefined) roundNow();
    },
    sendRecoverySnapshot(chunk, subscriberId, send): boolean {
      const current = state(chunk.connectionId);
      const previous = current.subscribers.get(subscriberId);
      if (previous?.settleGap && previous.outstanding !== 0) return false;
      // A reset supersedes earlier frames, but the reset itself must be ACKed
      // even for an empty screen. A late ACK cannot retire the new epoch.
      const outstanding = Math.max(1, Math.min(chunk.data.length, connectionInFlightChars));
      const subscriber = { outstanding, lastAckAt: now(), epoch: current.nextEpoch++ };
      if (!send({ ...chunk, ack: { chars: subscriber.outstanding, epoch: subscriber.epoch } })) return false;
      current.subscribers.set(subscriberId, subscriber);
      if (updateCredit(current) && waitingOnAcks) roundNow();
      if (inFlight > 0) schedule(ackSilenceMs, true);
      return true;
    },
    outstanding(connectionId, subscriberId) {
      const credit = states.get(connectionId)?.subscribers.get(subscriberId);
      return credit?.outstanding ? { chars: credit.outstanding, epoch: credit.epoch } : undefined;
    },
    ack(connectionId, subscriberId, chars, epoch): void {
      const current = states.get(connectionId);
      const subscriber = current?.subscribers.get(subscriberId);
      if (!current || !subscriber || epoch !== subscriber.epoch || !Number.isSafeInteger(chars) || chars <= 0 || subscriber.outstanding === 0) return;
      subscriber.outstanding -= Math.min(chars, subscriber.outstanding);
      subscriber.lastAckAt = now();
      if (subscriber.outstanding === 0) subscriber.settleGap?.();
      // An ACK for an earlier frame must not prematurely flush the next
      // batching window. Only a credit-blocked queue needs an immediate wake.
      if (updateCredit(current) && timer !== undefined && waitingOnAcks) roundNow();
    },
    noteInput(connectionId): void {
      const current = states.get(connectionId);
      if (current) current.lastInputAt = now();
    },
    writeOff(connectionId): void {
      const current = states.get(connectionId);
      if (!current) return;
      for (const subscriber of current.subscribers.values()) {
        if (!subscriber.settleGap) forget(current, subscriber);
      }
      const released = updateCredit(current);
      if (current.pending.length > 0 || (released && timer !== undefined)) roundNow();
    },
    close(connectionId): void {
      const current = states.get(connectionId);
      if (!current) return;
      for (const subscriber of current.subscribers.values()) subscriber.settleGap?.();
      inFlight -= current.outstanding;
      if (current.outstanding > 0 && timer !== undefined) roundNow();
      states.delete(connectionId);
    },
    dispose(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const [connectionId, current] of states) {
        for (const subscriber of current.subscribers.values()) subscriber.settleGap?.();
        setProducer(connectionId, current, false);
      }
      states.clear();
      inFlight = 0;
    },
  };
}
