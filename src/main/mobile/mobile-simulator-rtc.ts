import { MAX_CANDIDATES, validateCandidate, validateDescription, type RtcCandidate, type RtcDescription } from "./mobile-simulator-rtc-validation";
import type { CaptureTarget } from "./mobile-simulator-ipc";
import type { TurnProvider } from "./mobile-simulator-turn";

type State = "negotiating" | "L1" | "L2" | "switching" | "L3" | "closed";
type Body = Record<string, unknown>;
type CandidateType = "host" | "srflx" | "prflx" | "relay";
type SelectedPair = {
  type: "connected"; local: CandidateType; remote: CandidateType;
  dtlsVersion: string; remoteFingerprint: string; localFingerprint: string;
};
export type RtcEvent = { generation: number } & (
  | SelectedPair
  | { type: "candidate"; candidate: RtcCandidate }
  | { type: "disconnected" | "stalled" | "securityError" | "closed" }
);

// Only the local capture peer may attest DTLS and the selected pair. It must
// start with input frozen, and acknowledge rtcClose only after releasing input,
// closing the peer and reinstating L3. No event crosses the workspace event bus.
export interface RtcPeer {
  request(type: "rtcOpen" | "rtcRestart" | "rtcAnswer" | "rtcIce" | "rtcClose" | "rtcActivate" | "rtcFreeze", body: Body): Promise<Body>;
}

export class RtcError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(status === 410 ? "RTC 会话已关闭" : status === 501 ? "此采集组件未提供 RTC 传输" : "RTC 信令无效或当前状态不允许此操作");
  }
}

const fields = new Map([
  ["open", ["preferredFPS", "preferredCodec"]],
  ["answer", ["sdpAnswer"]],
  ["restart", []],
  ["ice", ["candidate", "ufrag", "sdpMid", "sdpMLineIndex"]],
  ["poll", ["cursor"]],
  ["close", ["fallbackToL3"]],
]);
const cooldown = 15_000;
const stale = () => new RtcError(409, "rtc_stale_generation");
const invalid = () => new RtcError(400, "rtc_invalid_signal");

export class MobileSimulatorRTC {
  private phase: State = "L3";
  private generation = 0;
  private cursor = 0;
  private local?: RtcDescription;
  private remote?: RtcDescription;
  private previousRemote?: RtcDescription;
  private candidates: Array<{ cursor: number; value: RtcCandidate }> = [];
  private earlyCandidates: RtcCandidate[] = [];
  private wake?: () => void;
  private timeout?: NodeJS.Timeout;
  private upgrade?: NodeJS.Timeout;
  private upgradeAfter = 0;
  private fallingBack?: Promise<void>;
  private activating = false;
  private pendingPair?: SelectedPair & { generation: number };
  private answering = false;
  private preferredFPS = 60;
  private turnReserved = false;

  constructor(
    readonly simulatorID: string,
    readonly ownerDeviceId: string,
    readonly captureTarget: CaptureTarget,
    private peer: RtcPeer,
    private hooks: { terminate(): void; stopVideo(): void; isAuthorized(): boolean; turn?: TurnProvider },
  ) {}

  get state() { return this.phase; }
  get active() { return this.phase !== "closed" && this.phase !== "L3"; }
  allowsInput(channel: "L3" | "data", generation?: unknown) {
    if (generation !== undefined && generation !== this.generation) return false;
    return channel === "L3" ? this.phase === "L3"
      : generation === this.generation && (this.phase === "L1" || this.phase === "L2");
  }

  private changed(phase: State) {
    this.phase = phase;
    this.cursor++;
    this.wake?.();
  }

  private releaseTurn() {
    if (!this.turnReserved) return;
    this.turnReserved = false;
    void this.hooks.turn?.release(this.simulatorID).catch(() => {});
  }

  // Called by the owning simulator on helper exit, session close and revocation.
  dispose() {
    if (this.phase === "closed") return;
    clearTimeout(this.timeout);
    clearTimeout(this.upgrade);
    this.local = this.remote = this.previousRemote = undefined;
    this.pendingPair = undefined;
    this.candidates = [];
    this.earlyCandidates = [];
    this.changed("closed");
    this.releaseTurn();
  }

  private terminate() {
    if (this.phase === "closed") return;
    this.dispose();
    this.hooks.terminate();
  }

  private securityFailure(): never {
    this.terminate();
    throw new RtcError(410, "rtc_security_error");
  }

  private guard(generation: unknown) {
    if (this.phase === "closed" || !this.hooks.isAuthorized()) this.securityFailure();
    if (!generation || generation !== this.generation) throw stale();
  }

  async signal(owner: string, action: string, body: Body, signal?: AbortSignal) {
    if (owner !== this.ownerDeviceId || body.simulatorID !== this.simulatorID ||
        (body.ownerDeviceId !== undefined && body.ownerDeviceId !== owner)) throw invalid();
    const accepted = fields.get(action);
    if (!accepted) throw new RtcError(404, "rtc_unknown_action");
    if (action !== "open") this.guard(body.generation);
    if (Object.keys(body).some((name) => !["simulatorID", "ownerDeviceId", "requestId", "generation", ...accepted].includes(name))) {
      if (action === "answer") this.securityFailure();
      throw invalid();
    }
    switch (action) {
      case "open":
        if (this.phase !== "L3" || Date.now() < this.upgradeAfter || body.generation !== undefined) throw stale();
        if (body.preferredFPS !== undefined && (typeof body.preferredFPS !== "number" || !Number.isInteger(body.preferredFPS)
            || body.preferredFPS < 1 || body.preferredFPS > 120)) throw invalid();
        if (body.preferredCodec !== undefined && body.preferredCodec !== "h264") throw invalid();
        this.preferredFPS = body.preferredFPS ?? 60;
        return this.offer(false);
      case "restart":
        if (!this.active || !this.local || this.phase === "switching" || this.answering) throw stale();
        return this.offer(true);
      case "answer": return this.answer(body.sdpAnswer);
      case "ice": return this.ice(body);
      case "poll": return this.poll(body.cursor, signal);
      case "close":
        if (body.fallbackToL3 === true) {
          await this.fallback();
          this.guard(body.generation);
        } else if (body.fallbackToL3 === false || body.fallbackToL3 === undefined) this.terminate();
        else throw invalid();
        return { closed: true, state: this.phase, generation: this.generation };
    }
  }

  private async offer(restart: boolean) {
    const generation = ++this.generation;
    clearTimeout(this.timeout);
    clearTimeout(this.upgrade);
    const previousLocal = this.local;
    this.previousRemote = restart ? this.remote ?? this.previousRemote : undefined;
    this.local = this.remote = undefined;
    this.candidates = [];
    this.earlyCandidates = [];
    this.cursor = 0;
    this.changed(restart ? "switching" : "negotiating");
    try {
      this.guard(generation);
      this.hooks.stopVideo();
      if (restart) await this.peer.request("rtcFreeze", { generation: generation - 1 });
      this.guard(generation);
      const turn = await this.hooks.turn?.issue(this.simulatorID, this.ownerDeviceId);
      if (turn) this.turnReserved = true;
      if (!this.active || this.fallingBack) { this.releaseTurn(); throw stale(); }
      this.guard(generation);
      const result = await this.peer.request(restart ? "rtcRestart" : "rtcOpen", {
        generation, simulatorID: this.simulatorID, captureTarget: this.captureTarget,
        preferredFPS: this.preferredFPS, preferredCodec: "h264", iceRestart: restart,
        iceServers: turn ? [turn.mac] : [], disableEncryption: false, minDtlsVersion: "1.2",
        tcpCandidates: false, inputEnabled: false,
      });
      this.guard(generation);
      if (!this.active || this.fallingBack) throw stale();
      const local = validateDescription(result.sdpOffer, true);
      if (restart && previousLocal && (previousLocal.fingerprint !== local.fingerprint || previousLocal.ufrag === local.ufrag)) {
        this.securityFailure();
      }
      this.local = local;
      for (const candidate of this.earlyCandidates) this.addLocal(candidate);
      this.earlyCandidates = [];
      this.timeout = setTimeout(() => { void this.fallback().catch(() => {}); }, 5_000).unref();
      return { simulatorID: this.simulatorID, generation, sdpOffer: result.sdpOffer, iceServers: turn ? [turn.iphone] : [] };
    } catch {
      // Neither peer diagnostics nor relay credentials belong in HTTP errors.
      if (generation === this.generation && this.active && !this.fallingBack) this.terminate();
      throw new RtcError(410, "rtc_closed");
    }
  }

  private async answer(sdpAnswer: unknown) {
    if (!this.local || this.remote || this.answering || !this.active || this.fallingBack) throw stale();
    const generation = this.generation;
    this.answering = true;
    try {
      const remote = validateDescription(sdpAnswer, false);
      if (this.previousRemote && (this.previousRemote.fingerprint !== remote.fingerprint || this.previousRemote.ufrag === remote.ufrag)) {
        this.securityFailure();
      }
      this.remote = remote;
      await this.peer.request("rtcAnswer", { generation, sdpAnswer, remoteFingerprint: remote.fingerprint });
      this.guard(generation);
      this.answering = false;
      this.applyPendingPair();
      return { ok: true, generation };
    } catch { return this.securityFailure(); }
  }

  private async ice(body: Body) {
    if (!this.remote || this.answering || !this.active || this.fallingBack) throw stale();
    const generation = this.generation;
    if (this.remote.candidateCount >= MAX_CANDIDATES) throw new RtcError(429, "rtc_candidate_limit");
    let candidate: RtcCandidate;
    try {
      if (body.ufrag !== undefined && body.ufrag !== this.remote.ufrag) throw invalid();
      candidate = validateCandidate(typeof body.candidate === "string" ? body : body.candidate, this.remote.ufrag);
    } catch { throw invalid(); }
    this.remote.candidateCount++;
    try { await this.peer.request("rtcIce", { generation, candidate }); }
    catch { throw invalid(); }
    this.guard(generation);
    return { ok: true, generation };
  }

  private addLocal(candidate: RtcCandidate) {
    if (!this.local) {
      if (this.earlyCandidates.length < MAX_CANDIDATES) this.earlyCandidates.push(candidate);
      return;
    }
    if (this.local.candidateCount >= MAX_CANDIDATES) return;
    try {
      const value = validateCandidate(candidate, this.local.ufrag, true);
      this.local.candidateCount++;
      this.candidates.push({ cursor: ++this.cursor, value });
      this.wake?.();
    } catch { /* Do not advertise an ineligible local interface. */ }
  }

  private async poll(cursor: unknown, signal?: AbortSignal) {
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.cursor) throw invalid();
    const generation = this.generation;
    if (cursor === this.cursor && this.active && !signal?.aborted) {
      if (this.wake) throw new RtcError(429, "rtc_poll_pending");
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", finish);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, 20_000).unref();
        this.wake = finish;
        signal?.addEventListener("abort", finish, { once: true });
      });
    }
    if (generation !== this.generation || signal?.aborted) throw stale();
    if (this.phase !== "closed") this.guard(generation);
    return { simulatorID: this.simulatorID, generation, cursor: this.cursor, state: this.phase,
      candidates: this.candidates.filter((item) => item.cursor > cursor).map((item) => item.value) };
  }

  onEvent(event: RtcEvent) {
    if (!event || event.generation !== this.generation || this.phase === "closed") return;
    if (!this.hooks.isAuthorized() || event.type === "securityError" || event.type === "closed" || "error" in event) return this.terminate();
    if (!this.active || this.fallingBack) return;
    if (event.type === "candidate") return this.addLocal(event.candidate);
    if (event.type === "disconnected" || event.type === "stalled") {
      void this.fallback().catch(() => {});
      return;
    }
    // SDP advertises a transport, not the negotiated DTLS version. Compare
    // both actual certificate fingerprints before opening the DataChannels.
    if (event.type !== "connected" || !this.remote || !this.local ||
        !["1.2", "1.3"].includes(event.dtlsVersion) ||
        event.remoteFingerprint?.toUpperCase() !== this.remote.fingerprint ||
        event.localFingerprint?.toUpperCase() !== this.local.fingerprint ||
        ![event.local, event.remote].every((type) => ["host", "srflx", "prflx", "relay"].includes(type))) {
      this.terminate();
      return;
    }
    const next = event.local === "relay" || event.remote === "relay" ? "L2" : "L1";
    clearTimeout(this.upgrade);
    if (this.answering || this.activating) { this.pendingPair = event; return; }
    if (next === this.phase) return;
    // Never defer a downgrade. Delay promotion until the direct route is stable.
    if (this.phase === "L2" && next === "L1" && Date.now() < this.upgradeAfter) {
      this.upgrade = setTimeout(() => this.onEvent(event), this.upgradeAfter - Date.now()).unref();
      return;
    }
    void this.activate(next);
  }

  private applyPendingPair() {
    const pair = this.pendingPair;
    this.pendingPair = undefined;
    if (pair) this.onEvent(pair);
  }

  private async activate(next: "L1" | "L2") {
    const generation = this.generation;
    const switchingPair = this.phase === "L1" || this.phase === "L2";
    this.activating = true;
    this.changed("switching");
    try {
      if (switchingPair) {
        await this.peer.request("rtcFreeze", { generation });
        this.guard(generation);
        if (this.fallingBack || !this.active) return;
      }
      await this.peer.request("rtcActivate", { generation, state: next,
        maxFPS: next === "L2" ? Math.min(30, this.preferredFPS) : this.preferredFPS,
        ...(next === "L2" && { maxBitrate: 2_500_000 }) });
      this.guard(generation);
      if (this.fallingBack || !this.active) return;
      clearTimeout(this.timeout);
      this.upgradeAfter = Date.now() + cooldown;
      this.changed(next);
    } catch { this.terminate(); }
    finally { this.activating = false; this.applyPendingPair(); }
  }

  private async fallback() {
    if (this.fallingBack) return this.fallingBack;
    if (this.phase === "L3") return;
    const generation = this.generation;
    this.guard(generation);
    clearTimeout(this.timeout);
    clearTimeout(this.upgrade);
    this.pendingPair = undefined;
    this.changed("switching");
    this.fallingBack = this.peer.request("rtcClose", { generation, fallbackToL3: true }).then(() => {
      this.guard(generation);
      this.local = this.remote = this.previousRemote = undefined;
      this.candidates = [];
      this.earlyCandidates = [];
      this.upgradeAfter = Date.now() + cooldown;
      this.releaseTurn();
      this.changed("L3");
    }).catch(() => this.securityFailure()).finally(() => { this.fallingBack = undefined; });
    return this.fallingBack;
  }
}
