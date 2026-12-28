/*
 * Parking policy values follow Orca (https://github.com/stablyai/orca),
 * src/renderer/src/components/terminal-pane/parking/retention/terminal-hidden-view-parking.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

/** Keep the last two grids through a short Chat or editor visit. Output is
 * still parked immediately, so idle views spend no parser or IPC budget. */
export const parkDelayMs = 120_000;
/** At most this many hidden views stay up; past it, the one hidden longest ago goes at once. */
export const hiddenViewLimit = 2;

export interface ParkCandidate {
  sessionId: string;
  /** Only a live connection is parked: its output keeps going to the main process's mirror. */
  connected: boolean;
  active: boolean;
  parked: boolean;
  hiddenSince?: number;
}

/** Sessions whose views to take down now. */
export function sessionsToPark(
  candidates: readonly ParkCandidate[],
  now: number,
  options: { delayMs?: number; limit?: number } = {},
): string[] {
  const delayMs = options.delayMs ?? parkDelayMs;
  const limit = options.limit ?? hiddenViewLimit;
  const hidden = candidates.filter((candidate) =>
    candidate.connected && !candidate.active && !candidate.parked && candidate.hiddenSince !== undefined);
  if (hidden.length <= limit && hidden.every((candidate) => now - candidate.hiddenSince! < delayMs)) return [];
  hidden.sort((left, right) => left.hiddenSince! - right.hiddenSince!);
  // Both expiry and overflow select a prefix of the same oldest-first order.
  let count = Math.max(0, Math.trunc(hidden.length - limit));
  while (count < hidden.length && now - hidden[count].hiddenSince! >= delayMs) count++;
  return hidden.slice(0, count).map((candidate) => candidate.sessionId);
}
