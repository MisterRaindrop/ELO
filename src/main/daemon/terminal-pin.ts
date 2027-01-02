import {
  verifiesTerminalIdentity, expectedTerminal,
  type DaemonIdentity, type ExpectedTerminal, type GuardedWriteExpect, type TerminalIdentity, type TerminalInfo,
} from "../../daemon/protocol/daemon-protocol";
import { DaemonRequestError, type DaemonClient } from "./daemon-client";

type Endpoint = { identity: DaemonIdentity; client: DaemonClient };

// Pre-lineage daemons can prove continuity only on this exact connection.
// clientId distinguishes two clients that both have connectionEpoch = 1.
type LegacyPin = Readonly<{
  id: string;
  pid: number;
  endpointIdentity: Readonly<Pick<DaemonIdentity, "pid" | "launchNonce" | "startedAtMs">>;
  clientId: string;
  connectionEpoch: number;
}>;
export type TerminalPin = Readonly<TerminalIdentity> | LegacyPin;

// Remote and pre-handover adapters may expose only the two-argument RPC interface.
export function pinArgs(pin?: TerminalPin): [] | [TerminalPin] {
  return pin ? [pin] : [];
}

export function hasLineage(pin: TerminalPin): pin is Readonly<TerminalIdentity> {
  return "lineageId" in pin;
}

export function identityOf({ id, pid, daemon, restoring }: TerminalInfo): TerminalIdentity | undefined {
  if (!daemon?.lineageId || !Number.isSafeInteger(daemon.generation) || daemon.generation < 0 ||
      !Number.isSafeInteger(pid) || (pid <= 1 && !(restoring && pid === 0))) return;
  return Object.freeze({ id, pid, lineageId: daemon.lineageId, generation: daemon.generation });
}

export function pinOf(endpoint: Endpoint, info: TerminalInfo): TerminalPin | undefined {
  if (!info?.id) return;
  const identity = identityOf(info);
  if (identity) return identity;
  if (info.daemon?.lineageId || verifiesTerminalIdentity(endpoint.identity) ||
      !Number.isSafeInteger(info.pid) || info.pid <= 1) return;
  const { pid, launchNonce, startedAtMs } = endpoint.identity;
  const { clientId, connectionEpoch } = endpoint.client;
  return Object.freeze({
    id: info.id, pid: info.pid, clientId, connectionEpoch,
    endpointIdentity: Object.freeze({ pid, launchNonce, startedAtMs }),
  });
}

export function sameTerminal(a?: TerminalPin, b?: TerminalPin): boolean {
  if (!a || !b || a.id !== b.id || a.pid !== b.pid) return false;
  if (hasLineage(a)) return hasLineage(b) && a.lineageId === b.lineageId && a.generation === b.generation;
  return !hasLineage(b) && a.clientId === b.clientId && a.connectionEpoch === b.connectionEpoch &&
    a.endpointIdentity.pid === b.endpointIdentity.pid && a.endpointIdentity.launchNonce === b.endpointIdentity.launchNonce &&
    a.endpointIdentity.startedAtMs === b.endpointIdentity.startedAtMs;
}

export function matchesPin(pin: TerminalPin, current?: TerminalPin): boolean {
  if (pin.pid === 0 && hasLineage(pin)) {
    return !!current && hasLineage(current) && pin.id === current.id &&
      pin.lineageId === current.lineageId && pin.generation === current.generation;
  }
  return sameTerminal(pin, current);
}

/** Views can learn a restore's PID in either order. Two published PIDs must match exactly. */
export function sameInputStream(a: TerminalPin, b?: TerminalPin): boolean {
  return !!b && (a.pid === 0 ? matchesPin(a, b) : matchesPin(b, a));
}

export function staleTerminal(): DaemonRequestError {
  return new DaemonRequestError("Terminal identity changed", "ESTALE");
}

export function requireMatch(pin: ExpectedTerminal, current?: TerminalPin): void {
  if (pin.expectedLineageId === undefined && pin.expectedGeneration === undefined && pin.expectedPid === undefined) return;
  if (!current || !hasLineage(current) || current.lineageId !== pin.expectedLineageId ||
      current.generation !== pin.expectedGeneration ||
      (pin.expectedPid !== undefined && current.pid !== pin.expectedPid)) throw staleTerminal();
}

/** Older Node hosts check the nested guard even without the general wire fields. */
export function guardedExpectation(expect: GuardedWriteExpect, pin?: TerminalPin): GuardedWriteExpect {
  if (expect.identity || !pin || !hasLineage(pin)) return expect;
  return { ...expect, identity: { lineageId: pin.lineageId, generation: pin.generation } };
}

/** Local pins never go on the wire. Only capable hosts receive the protocol fields. */
export function wirePin(endpoint: Endpoint, pin?: TerminalPin): ExpectedTerminal {
  if (!verifiesTerminalIdentity(endpoint.identity)) return {};
  if (!pin || !hasLineage(pin)) throw staleTerminal();
  return expectedTerminal(pin);
}

export function inputKey(pin: TerminalPin): string {
  return hasLineage(pin) ? JSON.stringify([pin.id, pin.lineageId, pin.generation, pin.pid])
    : JSON.stringify([pin.id, pin.clientId, pin.connectionEpoch, pin.pid]);
}
