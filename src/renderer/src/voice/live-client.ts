import { voiceChannels, type LocalVoiceReasoningEffort, type VoiceLiveAnswer, type VoiceMessage, type VoiceLiveEvent } from "../../../shared/voice";
import { activeLanguage } from "../locale";
import { SpeechOutput, type MouthPose } from "./speech-output";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

export type LiveStatus = "idle" | "connecting" | "listening" | "closing";
export interface TranscriptDelta {
  role: "user" | "assistant";
  delta: string;
  startMs: number;
  endMs: number;
  itemId?: string;
  text?: string;
}
interface LiveCallbacks {
  status(value: LiveStatus): void;
  transcript(value: TranscriptDelta): void;
  delegation(id: string): void;
  level(value: number): void;
  mouth?(value: MouthPose): void;
  warning?(message: string): void;
  previewAudio?(audio: Blob): void;
  turn?(running: boolean): void;
  error(message: string): void;
}

/** One instance per call; stopped instances can never acquire or retain a mic. */
export class LiveClient {
  readonly runId = crypto.randomUUID();
  private peer?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private microphone?: MediaStream;
  private previewSilence?: ConstantSourceNode;
  private audio?: HTMLAudioElement;
  private audioContext?: AudioContext;
  private output?: SpeechOutput;
  private preview?: { voice: string | null };
  private recorder?: MediaRecorder;
  private previewDeadline?: ReturnType<typeof setTimeout>;
  private previewTextSent = false;
  private previewCompleted = false;
  private previewHeardAt = 0;
  private previewLastSound = 0;
  private stopped = false;
  private cleaned = false;
  private started = false;
  private ending?: Promise<void>;
  private closed?: () => void;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private cancelIce?: () => void;
  readonly requestId = crypto.randomUUID();
  private seenEvents = new Set<string>();
  private pendingAppends = new Map<string, ReturnType<typeof setTimeout>>();
  private provider: "subscription" | "api" = "api";
  private removeEvents?: () => void;
  private startedAt = Date.now();
  private itemTimes = new Map<string, number>();
  private remoteApplied = false;

  constructor(private readonly callbacks: LiveCallbacks) {}

  get isSubscription(): boolean { return this.provider === "subscription"; }

  startPreview(voice: string | null): Promise<void> {
    this.preview = { voice };
    return this.start("", [], "subscription");
  }

  async start(id: string, messages: VoiceMessage[], provider: "subscription" | "api" = "api", options?: { codexModel?: string; reasoningEffort?: LocalVoiceReasoningEffort }): Promise<void> {
    if (this.stopped || this.peer) return;
    this.provider = provider;
    this.startedAt = Date.now();
    if (this.isSubscription) this.removeEvents = window.moshi.onVoiceLive((event) => this.receiveSubscription(event));
    this.callbacks.status("connecting");
    try {
      this.audioContext = new AudioContext();
      await this.audioContext.resume();
      if (this.stopped) return;
      // A silent generated track negotiates the native voice protocol without acquiring a microphone.
      let microphone: MediaStream;
      if (this.preview) {
        const destination = this.audioContext.createMediaStreamDestination();
        const silence = this.audioContext.createConstantSource();
        silence.offset.value = 0;
        silence.connect(destination); silence.start();
        this.previewSilence = silence;
        // An unconnected destination emits no samples, so the realtime service never advances.
        microphone = destination.stream;
      } else microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (this.stopped) { microphone.getTracks().forEach((track) => track.stop()); return; }
      this.microphone = microphone;
      const peer = new RTCPeerConnection();
      this.peer = peer;
      this.audio = new Audio();
      this.audio.autoplay = true;
      this.audio.muted = true; // Web Audio owns the only audible path and its lip-sync delay.
      peer.ontrack = (event) => {
        if (this.stopped || !this.audio) return;
        const stream = new MediaStream([event.track]);
        this.audio.srcObject = stream;
        void this.audio.play().catch(() => {
          this.fail(t("声音无法播放，请结束后重新开始语音。", "Audio could not play. End the call and start voice again."));
        });
        this.analyseOutput(stream);
        if (this.preview && typeof MediaRecorder !== "undefined") {
          try {
            const chunks: Blob[] = [];
            const recorder = new MediaRecorder(stream);
            this.recorder = recorder;
            recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
            recorder.onstop = () => {
              if (this.previewCompleted && chunks.length) this.callbacks.previewAudio?.(new Blob(chunks, { type: recorder.mimeType }));
            };
            recorder.start();
          } catch { /* Live audition still works when recording is unavailable. */ }
        }
      };
      peer.onconnectionstatechange = () => {
        if (this.stopped) return;
        this.subscriptionReady();
        if (peer.connectionState === "failed") this.fail(t("语音连接中断，请重新开始。", "Voice connection dropped. Start again."));
        if (peer.connectionState === "disconnected") {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = setTimeout(() => this.fail(t("语音网络已断开。", "Voice network disconnected.")), 5_000);
        } else clearTimeout(this.disconnectTimer);
      };
      for (const track of microphone.getTracks()) {
        peer.addTrack(track, microphone);
        track.onended = () => { if (!this.stopped) this.fail(t("麦克风已断开。请检查设备后重试。", "Microphone disconnected. Check your device and try again.")); };
      }
      const channel = peer.createDataChannel("oai-events");
      this.channel = channel;
      channel.onmessage = (message) => { if (!this.isSubscription) this.receive(message.data); };
      channel.onerror = () => { if (!this.stopped) this.fail(t("语音消息连接发生错误。", "Voice message connection error.")); };
      channel.onclose = () => { if (!this.stopped) this.fail(t("语音连接已关闭。", "Voice connection closed.")); };
      const offer = await peer.createOffer();
      if (this.stopped) return;
      await peer.setLocalDescription(offer);
      await this.waitForIce(peer);
      if (this.stopped) return;
      const answer = await window.moshi.invoke<VoiceLiveAnswer>(this.preview ? voiceChannels.preview : voiceChannels.live,
        this.preview ? { requestId: this.requestId, sdp: peer.localDescription?.sdp, voice: this.preview.voice }
          : { id, requestId: this.requestId, sdp: peer.localDescription?.sdp, messages, provider, ...(provider === "subscription" ? options : {}) });
      if (this.stopped) return;
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      this.remoteApplied = true;
      if (this.isSubscription) this.subscriptionReady();
      if ((!this.started || (this.isSubscription && peer.connectionState !== "connected")) && !this.stopped) this.startupTimer = setTimeout(() => this.fail(t("等待语音服务就绪超时，请重试。", "Timed out waiting for voice service to become ready. Try again.")), 20_000);
    } catch (error) {
      if (!this.stopped) this.fail(error instanceof DOMException && error.name === "NotAllowedError"
        ? t("麦克风权限未开启。请在系统设置中允许 ELO 使用麦克风。", "Microphone permission is off. Allow ELO to use the microphone in System Settings.")
        : error instanceof Error ? error.message : t("无法开始语音。", "Could not start voice."));
    }
  }

  private receiveSubscription(event: VoiceLiveEvent): void {
    if (event.requestId !== this.requestId || this.cleaned) return;
    if (event.type === "closed") { this.closed?.(); this.cleanup(); return; }
    if (event.type === "error") { if (!this.stopped) this.fail(event.message); return; }
    if (this.stopped && event.type !== "transcript") return;
    if (event.type === "started") {
      this.started = true; this.subscriptionReady();
    }
    if (event.type === "turn-started" || event.type === "turn-completed") this.callbacks.turn?.(event.type === "turn-started");
    if (event.type === "transcript") {
      const startMs = this.itemTimes.get(event.itemId) ?? Date.now() - this.startedAt;
      this.itemTimes.set(event.itemId, startMs);
      this.callbacks.transcript({ role: event.role, delta: "", itemId: event.itemId, text: event.text, startMs, endMs: Date.now() - this.startedAt });
    }
  }

  private subscriptionReady(): void {
    if (this.isSubscription && this.started && this.remoteApplied && this.peer?.connectionState === "connected" && !this.stopped) {
      clearTimeout(this.startupTimer); this.callbacks.status("listening");
      if (this.preview && !this.previewTextSent) {
        this.previewTextSent = true;
        this.previewDeadline = setTimeout(() => this.fail(t("试听未完成，请点击重播再试。", "Voice preview did not finish. Try playing it again.")), 45_000);
        void this.sendText("").catch(() => this.fail(t("试听暂时不可用，请重试。", "Voice preview is temporarily unavailable. Try again.")));
      }
    }
  }

  async sendText(text: string, messages?: VoiceMessage[]): Promise<void> {
    if (!this.isSubscription || !this.started || !this.remoteApplied || this.peer?.connectionState !== "connected" || this.stopped) throw new Error(t("语音尚未就绪，请稍后重试。", "Voice is not ready yet. Try again shortly."));
    await window.moshi.invoke(voiceChannels.liveText, { requestId: this.requestId, text, ...(messages ? { messages } : {}) });
  }

  private waitForIce(peer: RTCPeerConnection): Promise<void> {
    if (peer.iceGatheringState === "complete" || this.stopped) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", changed);
        this.cancelIce = undefined;
        error ? reject(error) : resolve();
      };
      const changed = (): void => { if (peer.iceGatheringState === "complete") finish(); };
      const timer = setTimeout(() => finish(new Error(t("网络协商超时，请检查网络。", "Network negotiation timed out. Check your connection."))), 10_000);
      this.cancelIce = () => finish();
      peer.addEventListener("icegatheringstatechange", changed);
    });
  }

  private receive(raw: unknown): void {
    if (typeof raw !== "string") return;
    let event: Record<string, any>;
    try { event = JSON.parse(raw); } catch { return; }
    if (event.type === "session.closed") { this.closed?.(); this.cleanup(); return; }
    if (this.cleaned) return;
    if (this.stopped && event.type !== "session.input_transcript.delta" && event.type !== "session.output_transcript.delta") return;
    if (typeof event.event_id === "string") {
      if (this.seenEvents.has(event.event_id)) return;
      this.seenEvents.add(event.event_id);
      if (this.seenEvents.size > 5000) this.seenEvents.delete(this.seenEvents.values().next().value!);
    }
    switch (event.type) {
      case "session.started":
        this.started = true;
        clearTimeout(this.startupTimer);
        this.callbacks.status("listening");
        break;
      case "session.input_transcript.delta":
      case "session.output_transcript.delta":
        if (typeof event.delta === "string" && Number.isFinite(event.start_ms) && Number.isFinite(event.end_ms)) {
          this.callbacks.transcript({ role: event.type === "session.input_transcript.delta" ? "user" : "assistant", delta: event.delta, startMs: event.start_ms, endMs: event.end_ms });
        }
        break;
      case "session.delegation.created":
        if (event.delegation?.target === "client" && typeof event.delegation.id === "string") this.callbacks.delegation(event.delegation.id);
        break;
      case "session.commentary.appended":
      case "session.thinking.appended": {
        const timer = this.pendingAppends.get(event.client_event_id);
        clearTimeout(timer);
        this.pendingAppends.delete(event.client_event_id);
        break;
      }
      case "error":
      case "session.error":
        this.callbacks.error(t("语音服务报告错误，请结束后重试。已保存本地对话。", "The voice service reported an error. End the call and try again. Your local conversation is saved."));
        void this.stop();
    }
  }

  /** Conservative Unicode chunks keep each append comfortably below 500 tokens. */
  append(kind: "thinking" | "commentary", text: string, delegationId: string | null = null): boolean {
    if (this.isSubscription) return false; // Codex handles its own research and speech handoffs.
    if (!this.started || this.stopped || this.channel?.readyState !== "open") return false;
    const characters = Array.from(text);
    for (let index = 0; index < characters.length; index += 120) {
      const eventId = crypto.randomUUID();
      this.channel.send(JSON.stringify({ type: `session.${kind}.append`, event_id: eventId, delegation_id: delegationId, content: characters.slice(index, index + 120).join("") }));
      const timer = setTimeout(() => {
        this.pendingAppends.delete(eventId);
        if (!this.stopped) this.callbacks.error(t("一段文字尚未确认进入语音上下文，请以左侧记录为准。", "Some text was not confirmed in the voice context. Refer to the transcript on the left."));
      }, 25_000);
      this.pendingAppends.set(eventId, timer);
    }
    return true;
  }

  mute(muted: boolean): void { this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !muted; }); }

  stop(): Promise<void> {
    if (this.ending) return this.ending;
    if (this.cleaned) return Promise.resolve();
    this.stopped = true;
    this.output?.dispose(); this.output = undefined;
    if (this.recorder?.state === "recording") this.recorder.stop();
    clearTimeout(this.previewDeadline);
    this.microphone?.getAudioTracks().forEach((track) => { track.enabled = false; });
    this.callbacks.status("closing");
    void window.moshi.invoke(voiceChannels.cancel, { requestId: this.requestId }).catch(() => undefined);
    this.cancelIce?.();
    const channel = this.channel;
    this.ending = (async () => {
      if (this.isSubscription) {
        await window.moshi.invoke(voiceChannels.endLive, { requestId: this.requestId }).catch(() => {
          this.callbacks.error(t("语音已断开，服务端结束确认未到达。", "Voice disconnected before the server confirmed the call ended."));
        });
      } else if (this.started && channel?.readyState === "open") {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.callbacks.error(t("语音已断开，但服务端结束确认未到达，最终用量暂未确认。", "Voice disconnected before the server confirmed the call ended; final usage is not yet confirmed."));
            resolve();
          }, 3_000);
          this.closed = () => { clearTimeout(timer); resolve(); };
          try { channel.send(JSON.stringify({ type: "session.close" })); }
          catch { clearTimeout(timer); resolve(); }
        });
      }
      this.cleanup();
    })();
    return this.ending;
  }

  private analyseOutput(stream: MediaStream): void {
    const context = this.audioContext;
    if (!context || context.state === "closed") return;
    const source = context.createMediaStreamSource(stream);
    this.output?.dispose();
    this.output = new SpeechOutput(context, {
      mouth: this.callbacks.mouth, warning: this.callbacks.warning,
      level: (value) => {
        if (this.stopped) return;
        this.callbacks.level(value);
        if (!this.preview) return;
        const now = Date.now();
        if (value > .04) {
          if (!this.previewHeardAt) {
            this.previewHeardAt = now;
            clearTimeout(this.previewDeadline);
            this.previewDeadline = setTimeout(() => this.fail(t("试听未能正常结束，请重新选择音色。", "Voice preview did not end cleanly. Select a voice again.")), 15_000);
          }
          this.previewLastSound = now;
        }
        if (this.previewHeardAt && now - this.previewLastSound > 1_000) {
          this.previewCompleted = true; void this.stop();
        }
      },
    });
    void this.output.connect(source).catch(() => this.fail(t("声音播放未能启动，请重试。", "Audio playback failed to start. Try again.")));
  }

  private fail(message: string): void { this.callbacks.error(message); void this.stop(); }

  private cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    this.stopped = true;
    clearTimeout(this.startupTimer); clearTimeout(this.disconnectTimer);
    clearTimeout(this.previewDeadline);
    for (const timer of this.pendingAppends.values()) clearTimeout(timer);
    this.pendingAppends.clear();
    this.removeEvents?.(); this.removeEvents = undefined; this.itemTimes.clear();
    this.cancelIce?.();
    this.output?.dispose(); this.output = undefined;
    if (this.recorder?.state === "recording") this.recorder.stop();
    if (this.previewSilence) { this.previewSilence.stop(); this.previewSilence.disconnect(); this.previewSilence = undefined; }
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.channel?.close(); this.peer?.close();
    if (this.audio) { this.audio.pause(); this.audio.srcObject = null; }
    if (this.audioContext && this.audioContext.state !== "closed") void this.audioContext.close();
    this.callbacks.level(0);
    this.callbacks.status("idle");
  }
}
