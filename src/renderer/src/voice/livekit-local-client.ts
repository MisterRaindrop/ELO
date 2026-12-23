import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  type RemoteParticipant,
  type RemoteTrack,
  type TranscriptionSegment,
} from "livekit-client";

import {
  voiceChannels,
  type LocalLiveKitToken,
  type LocalVoiceRole,
} from "../../../shared/voice";
import type { DiscussionReply } from "../../../shared/spoken-reply";
import { activeLanguage } from "../locale";

const t = (zh: string, en: string): string => activeLanguage() === "en" ? en : zh;

export type LocalLiveKitState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

export interface LocalLiveKitReplyRequest {
  messages: Array<{ role: "user" | "assistant"; text: string }>;
}

export interface LocalLiveKitTranscript {
  id: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  startMs: number;
  endMs: number;
}

export interface SpeakerStatus {
  available: boolean;
  enrolled: boolean;
  enabled: boolean;
  enrolling: boolean;
  samples: number;
  requiredSamples: number;
  error?: string;
}

interface StartOptions {
  discussionId: string;
  voice: LocalVoiceRole;
  recognitionTerms?: string;
  recognitionModel?: string;
  autoCorrection?: boolean;
  ready?: Promise<void>;
  getVoice?(): LocalVoiceRole;
  onState(state: LocalLiveKitState): void;
  onTranscript(transcript: LocalLiveKitTranscript): void;
  onReply(request: LocalLiveKitReplyRequest, onSpeech?: (speech: string) => Promise<void>): Promise<DiscussionReply>;
  onCorrection(text: string): Promise<string>;
  onError(message: string): void;
}

function errorText(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return t("麦克风权限未开启。请在系统设置中允许 ELO 使用麦克风。", "Microphone permission is off. Allow ELO to use the microphone in System Settings.");
  }
  return error instanceof Error ? error.message : t("LiveKit 本地通话连接失败。", "Failed to connect to the local LiveKit call.");
}

function parseReplyRequest(payload: string): LocalLiveKitReplyRequest {
  const value = JSON.parse(payload) as Partial<LocalLiveKitReplyRequest>;
  if (!Array.isArray(value.messages)) throw new Error(t("LiveKit 回答请求无效。", "Invalid LiveKit reply request."));
  const messages = value.messages.slice(-24).flatMap((message) => {
    if (!message || (message.role !== "user" && message.role !== "assistant") || typeof message.text !== "string") return [];
    const text = message.text.trim();
    return text ? [{ role: message.role, text: text.slice(0, 4_000) }] : [];
  });
  if (!messages.length) throw new Error(t("LiveKit 没有收到可回答的语音文本。", "LiveKit did not receive any speech text to reply to."));
  return { messages };
}

export class LiveKitLocalClient {
  private room?: Room;
  private agentIdentity?: string;
  private stopped = false;
  private muted = false;
  private options?: StartOptions;
  private audioElements = new Set<HTMLMediaElement>();
  private generation = 0;

  get connected(): boolean {
    return this.room?.state === ConnectionState.Connected;
  }

  async speakerControl(action: "status" | "enroll" | "cancel" | "enable" | "disable" | "delete"): Promise<SpeakerStatus> {
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) throw new Error(t("请先建立语音通话。", "Start a voice call first."));
    const agent = [...room.remoteParticipants.values()].find((participant) => participant.isAgent);
    if (!agent) throw new Error(t("本地语音 Agent 尚未连接。", "Local voice Agent is not connected yet."));
    return JSON.parse(await room.localParticipant.performRpc({
      destinationIdentity: agent.identity,
      method: "moshi.speaker_control",
      payload: JSON.stringify({ action }),
      responseTimeout: 10_000,
    })) as SpeakerStatus;
  }

  async start(options: StartOptions): Promise<void> {
    if (this.room) {
      if (this.room.state === ConnectionState.Connected) return;
      await this.stop();
    }
    const generation = ++this.generation;
    this.agentIdentity = undefined;
    this.options = options;
    this.stopped = false;
    options.onState("connecting");
    let credentials: LocalLiveKitToken;
    try {
      credentials = await window.moshi.invoke<LocalLiveKitToken>(voiceChannels.localLiveKitToken, {
        discussionId: options.discussionId,
        voice: options.voice,
        recognitionTerms: options.recognitionTerms,
        recognitionModel: options.recognitionModel,
        autoCorrection: options.autoCorrection,
      });
    } catch (error) {
      if (generation !== this.generation) return;
      await this.stop();
      options.onState("error");
      options.onError(errorText(error));
      throw error;
    }
    if (generation !== this.generation) return;
    const room = new Room();
    this.room = room;
    this.bind(room);
    try {
      await room.connect(credentials.url, credentials.token, {
        autoSubscribe: true,
        // This room is intentionally single-machine. An explicit empty list keeps
        // Chromium from injecting a public STUN fallback when the local server
        // returns no ICE helpers.
        rtcConfig: { iceServers: [] },
      });
      if (generation !== this.generation || this.room !== room) {
        await room.disconnect().catch(() => undefined);
        return;
      }
      this.lockAgent(room);
      const isCurrentSession = (): boolean =>
        generation === this.generation && this.room === room && room.state === ConnectionState.Connected;
      const requireAgentCaller = (callerIdentity: string): void => {
        if (!isCurrentSession()) throw new Error(t("语音通话已结束。", "The voice call has ended."));
        if (typeof callerIdentity !== "string" || !callerIdentity || !this.lockAgent(room, callerIdentity)) {
          throw new Error(t("LiveKit RPC 调用方不是当前语音 Agent。", "LiveKit RPC caller is not the active voice Agent."));
        }
      };
      room.registerRpcMethod("moshi.generate_reply", async ({ payload, callerIdentity }) => {
        requireAgentCaller(callerIdentity);
        const request = parseReplyRequest(payload);
        const { replyId } = JSON.parse(payload) as { replyId?: unknown };
        const onSpeech = typeof replyId === "string" && /^[\w-]{1,80}$/u.test(replyId) ? async (speech: string): Promise<void> => {
          if (!isCurrentSession() || this.agentIdentity !== callerIdentity) return;
          if (room.remoteParticipants.get(callerIdentity)?.isAgent !== true) return;
          await room.localParticipant.performRpc({
            destinationIdentity: callerIdentity, method: "moshi.reply_speech",
            payload: JSON.stringify({ replyId, speech, voice: options.getVoice?.() ?? options.voice }),
            responseTimeout: 2_000,
          });
        } : undefined;
        const reply = await options.onReply(request, onSpeech);
        if (generation !== this.generation || this.room !== room) throw new Error(t("语音通话已结束。", "The voice call has ended."));
        return JSON.stringify({ ...reply, voice: options.getVoice?.() ?? options.voice });
      });
      room.registerRpcMethod("moshi.correct_transcript", async ({ payload, callerIdentity }) => {
        requireAgentCaller(callerIdentity);
        const value = JSON.parse(payload) as { text?: unknown };
        const text = typeof value.text === "string" ? value.text.trim() : "";
        if (!text) throw new Error(t("待校对的语音文本无效。", "Invalid speech text for correction."));
        if (options.autoCorrection === false || text.length > 800) return JSON.stringify({ text });
        try { return JSON.stringify({ text: await options.onCorrection(text) }); }
        catch { return JSON.stringify({ text }); }
      });
      await room.startAudio();
      await options.ready;
      if (generation !== this.generation || this.room !== room) return;
      await room.localParticipant.setMicrophoneEnabled(true, {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      if (generation !== this.generation || this.room !== room) return;
      const agent = await this.waitForAgent(room);
      if (generation !== this.generation || this.room !== room) return;
      const asrStatus = agent.attributes?.["moshi.asr.status"];
      if (asrStatus === "error") throw new Error(agent.attributes?.["moshi.asr.error"] || t("识别模型加载失败。", "Failed to load the speech recognition model."));
      options.onState(asrStatus === "ready" ? "listening" : "connecting");
    } catch (error) {
      // An older connection may fail after a replacement call has begun.
      // Its failure must never disconnect the new room or overwrite its state.
      if (generation !== this.generation || this.room !== room) {
        await room.disconnect().catch(() => undefined);
        return;
      }
      await this.stop().catch(() => undefined);
      options.onState("error");
      options.onError(errorText(error));
      throw error;
    }
  }

  async setMuted(muted: boolean): Promise<void> {
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) throw new Error(t("LiveKit 麦克风尚未连接。", "LiveKit microphone is not connected yet."));
    this.muted = muted;
    await room.localParticipant.setMicrophoneEnabled(!muted, {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
  }

  async interrupt(): Promise<void> {
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    const agent = [...room.remoteParticipants.values()].find((participant) => participant.isAgent);
    if (!agent) return;
    await room.localParticipant.performRpc({
      destinationIdentity: agent.identity,
      method: "moshi.interrupt",
      payload: "{}",
      responseTimeout: 5_000,
    });
  }

  async stop(): Promise<void> {
    const room = this.room;
    const options = this.options;
    const generation = ++this.generation;
    this.stopped = true;
    this.room = undefined;
    this.agentIdentity = undefined;
    this.muted = false;
    this.options = undefined;
    if (!room) return;
    try { room.unregisterRpcMethod("moshi.generate_reply"); } catch { /* May not be registered during connection. */ }
    try { room.unregisterRpcMethod("moshi.correct_transcript"); } catch { /* May not be registered during connection. */ }
    for (const publication of room.localParticipant.audioTrackPublications.values()) {
      try { await publication.track?.stop(); } catch { /* Still disconnect the room. */ }
    }
    for (const element of this.audioElements) element.remove();
    this.audioElements.clear();
    try { await room.disconnect(); }
    finally { if (generation === this.generation) options?.onState("idle"); }
  }

  private bind(room: Room): void {
    room.on(RoomEvent.ParticipantConnected, (participant) => { this.lockAgent(room, participant.identity); });
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (this.room !== room) return;
      if (track.kind !== Track.Kind.Audio) return;
      const element = track.attach();
      element.autoplay = true;
      element.hidden = true;
      element.muted = false;
      element.volume = 1;
      document.body.appendChild(element);
      this.audioElements.add(element);
      void room.startAudio().then(() => element.play()).catch(() =>
        this.options?.onError(t("语音已生成，但系统阻止了播放。请检查输出设备和音量，再点击语音按钮重试。", "Speech was generated, but playback was blocked by the system. Check your output device and volume, then click the voice button to retry.")));
    });
    room.on(RoomEvent.AudioPlaybackStatusChanged, (allowed) => {
      if (this.room === room && !allowed) this.options?.onError(t("语音音轨已连接，但系统阻止播放。请检查输出设备和音量。", "Voice audio track connected, but playback was blocked by the system. Check your output device and volume."));
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => { if (this.room === room) this.detach(track); });
    room.on(RoomEvent.TranscriptionReceived, (segments, participant) => {
      if (this.room !== room) return;
      const role = participant?.identity === room.localParticipant.identity ? "user" : "assistant";
      for (const segment of segments) this.forwardTranscript(segment, role);
    });
    room.on(RoomEvent.ParticipantAttributesChanged, (changed) => {
      if (this.room !== room) return;
      if (changed["moshi.asr.status"] === "loading") this.options?.onState("connecting");
      else if (changed["moshi.asr.status"] === "ready") this.options?.onState("listening");
      else if (changed["moshi.asr.status"] === "error") {
        const options = this.options;
        const message = changed["moshi.asr.error"] || t("识别模型加载失败。", "Failed to load the speech recognition model.");
        void this.stop().finally(() => {
          options?.onState("error");
          options?.onError(message);
        });
        return;
      }
      if (changed["moshi.tts.status"] === "error") {
        this.options?.onError(t(`本地语音播放失败：${changed["moshi.tts.error"] || "没有收到语音音频。"}`, `Local voice playback failed: ${changed["moshi.tts.error"] || "no speech audio received."}`));
      }
      if (changed["moshi.tts.status"] === "generating") this.options?.onState("thinking");
      else if (changed["moshi.tts.status"] === "playing") this.options?.onState("speaking");
      const state = changed["lk.agent.state"];
      if (state === "initializing") this.options?.onState("connecting");
      else if (state === "listening") this.options?.onState("listening");
      else if (state === "thinking") this.options?.onState("thinking");
      else if (state === "speaking") this.options?.onState("speaking");
    });
    room.on(RoomEvent.Reconnecting, () => {
      if (this.room !== room) return;
      const options = this.options;
      const generation = this.generation;
      void this.stop().catch(() => undefined).finally(() => {
        if (this.generation !== generation + 1) return;
        options?.onState("error");
        options?.onError(t("LiveKit 连接中断，请点击语音按钮重新连接。", "LiveKit connection interrupted. Click the voice button to reconnect."));
      });
    });
    room.on(RoomEvent.SignalReconnecting, () => {
      if (this.room === room) this.agentIdentity = undefined;
    });
    room.on(RoomEvent.Reconnected, () => {
      if (this.room !== room) return;
      this.agentIdentity = undefined;
      this.lockAgent(room);
      this.options?.onState("listening");
    });
    room.on(RoomEvent.Disconnected, () => {
      if (this.room === room && !this.stopped) {
        this.agentIdentity = undefined;
        this.options?.onState("error");
        this.options?.onError(t("LiveKit 本地通话已断开，文字讨论仍可继续。", "Local LiveKit call disconnected. You can still continue in text."));
      }
    });
  }

  private lockAgent(room: Room, identity = this.agentIdentity): RemoteParticipant | undefined {
    if (this.room !== room || room.state !== ConnectionState.Connected) return;
    if (this.agentIdentity !== undefined && identity !== this.agentIdentity) return;
    const agent = identity === undefined
      ? [...room.remoteParticipants.values()].find((participant) => participant.isAgent === true)
      : room.remoteParticipants.get(identity);
    if (agent?.isAgent !== true || (identity !== undefined && agent.identity !== identity)) return;
    this.agentIdentity = agent.identity;
    return agent;
  }

  private async waitForAgent(room: Room): Promise<RemoteParticipant> {
    const agent = this.lockAgent(room);
    if (agent) return agent;
    if (room.state === ConnectionState.Disconnected) throw new Error(t("LiveKit 房间已断开。", "LiveKit room disconnected."));
    return new Promise<RemoteParticipant>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timeout);
        room.off(RoomEvent.ParticipantConnected, checkAgent);
        room.off(RoomEvent.Reconnected, checkAgent);
        room.off(RoomEvent.Disconnected, onDisconnected);
      };
      const checkAgent = (): void => {
        const connectedAgent = this.lockAgent(room);
        if (!connectedAgent) return;
        cleanup();
        resolve(connectedAgent);
      };
      const onDisconnected = (): void => {
        cleanup();
        reject(new Error(t("LiveKit 房间已断开。", "LiveKit room disconnected.")));
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(t("本地语音 Agent 未就绪，请检查 LiveKit Agent 是否仍在运行。", "Local voice Agent is not ready. Check that the LiveKit Agent is still running.")));
      }, 30_000);
      room.on(RoomEvent.ParticipantConnected, checkAgent);
      room.on(RoomEvent.Reconnected, checkAgent);
      room.on(RoomEvent.Disconnected, onDisconnected);
    });
  }

  private detach(track: RemoteTrack): void {
    for (const element of track.detach()) {
      this.audioElements.delete(element);
      element.remove();
    }
  }

  private forwardTranscript(segment: TranscriptionSegment, role: "user" | "assistant"): void {
    this.options?.onTranscript({
      id: segment.id,
      role,
      text: segment.text,
      final: segment.final,
      startMs: segment.startTime,
      endMs: segment.endTime,
    });
  }
}
