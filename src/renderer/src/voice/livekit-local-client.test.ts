// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { voiceChannels } from "../../../shared/voice";

interface MockParticipant {
  identity: string;
  isAgent: boolean;
  attributes: Record<string, string>;
}

const sdk = vi.hoisted(() => ({
  rooms: [] as Array<{
    state: string;
    remoteParticipants: Map<string, MockParticipant>;
    on: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    registerRpcMethod: ReturnType<typeof vi.fn>;
    localParticipant: { performRpc: ReturnType<typeof vi.fn> };
  }>,
  connects: [] as Array<() => Promise<void>>,
}));

vi.mock("livekit-client", () => {
  const ConnectionState = { Disconnected: "disconnected", Connected: "connected" };
  class Room {
    state = ConnectionState.Disconnected;
    remoteParticipants = new Map<string, MockParticipant>([["agent", { isAgent: true, identity: "agent", attributes: { "moshi.asr.status": "ready" } }]]);
    localParticipant = {
      identity: "user",
      audioTrackPublications: new Map(),
      setMicrophoneEnabled: vi.fn(async () => undefined),
      performRpc: vi.fn(async () => JSON.stringify({ available: true, enrolled: false, enabled: false, enrolling: false, samples: 0, requiredSamples: 3 })),
    };
    on = vi.fn();
    off = vi.fn();
    registerRpcMethod = vi.fn();
    unregisterRpcMethod = vi.fn();
    startAudio = vi.fn(async () => undefined);
    connect = vi.fn(async () => {
      const next = sdk.connects.shift();
      if (next) await next();
      this.state = ConnectionState.Connected;
    });
    disconnect = vi.fn(async () => {
      this.state = ConnectionState.Disconnected;
    });
    constructor() { sdk.rooms.push(this); }
  }
  return {
    Room,
    ConnectionState,
    RoomEvent: {
      TrackSubscribed: "trackSubscribed",
      AudioPlaybackStatusChanged: "audioPlaybackChanged",
      TrackUnsubscribed: "trackUnsubscribed",
      TranscriptionReceived: "transcriptionReceived",
      ParticipantAttributesChanged: "participantAttributesChanged",
      Reconnecting: "reconnecting",
      SignalReconnecting: "signalReconnecting",
      Reconnected: "reconnected",
      Disconnected: "disconnected",
      ParticipantConnected: "participantConnected",
    },
    Track: { Kind: { Audio: "audio" } },
  };
});

import { LiveKitLocalClient } from "./livekit-local-client";

const replyPayload = JSON.stringify({ messages: [{ role: "user", text: "解释一下" }] });
const correctionPayload = JSON.stringify({ text: "DataFuse" });

function invokeRpc(room: (typeof sdk.rooms)[number], method: string, callerIdentity: string, payload: string): Promise<string> {
  const handler = room.registerRpcMethod.mock.calls.find(([name]) => name === method)![1];
  return handler({ callerIdentity, payload });
}

beforeEach(() => {
  sdk.rooms.length = 0;
  sdk.connects.length = 0;
  window.moshi = {
    invoke: vi.fn(async (channel: string) => {
      expect(channel).toBe(voiceChannels.localLiveKitToken);
      return { url: "ws://127.0.0.1:7880", room: "test", identity: "user", token: "token" };
    }),
  } as unknown as Window["moshi"];
});

describe("LiveKitLocalClient", () => {
  it("relays early speech to the matching agent before the final response", async () => {
    const client = new LiveKitLocalClient();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    await client.start({ discussionId: "early", voice: "vivian", onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(),
      onReply: async (_request, onSpeech) => {
        await onSpeech?.("先讲结论。");
        await pending;
        return { text: "完整文字", speech: "先讲结论。" };
      }, onCorrection: vi.fn(async (text) => text) });
    const room = sdk.rooms[0];
    const rpc = room.registerRpcMethod.mock.calls.find(([name]) => name === "moshi.generate_reply")![1];
    const result = rpc({ callerIdentity: "agent", payload: JSON.stringify({ replyId: "turn-1", messages: [{ role: "user", text: "解释" }] }) });
    await vi.waitFor(() => expect(room.localParticipant.performRpc).toHaveBeenCalledWith(expect.objectContaining({
      destinationIdentity: "agent", method: "moshi.reply_speech", payload: JSON.stringify({ replyId: "turn-1", speech: "先讲结论。", voice: "vivian" }),
    })));
    finish();
    expect(JSON.parse(await result).text).toBe("完整文字");
    await client.stop();
  });

  it("connects the room during voice warmup but waits before opening the microphone", async () => {
    const client = new LiveKitLocalClient();
    let warmed!: () => void;
    const ready = new Promise<void>((resolve) => { warmed = resolve; });
    const starting = client.start({ discussionId: "warm", voice: "vivian", ready, onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(),
      onReply: vi.fn(async () => ({ text: "回答" })), onCorrection: vi.fn(async (text) => text) });
    await vi.waitFor(() => expect(sdk.rooms[0]?.state).toBe("connected"));
    const microphone = (sdk.rooms[0].localParticipant as any).setMicrophoneEnabled;
    expect(microphone).not.toHaveBeenCalled();
    warmed();
    await starting;
    expect(microphone).toHaveBeenCalledOnce();
    await client.stop();
  });
  it("sends complete text and spoken text as separate fields to the voice agent", async () => {
    const client = new LiveKitLocalClient();
    await client.start({ discussionId: "spoken-reply", voice: "vivian", onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(),
      onReply: vi.fn(async () => ({ text: "## 完整说明", speech: "我先讲一下结论。" })), onCorrection: vi.fn(async (text) => text) });
    const rpc = sdk.rooms[0].registerRpcMethod.mock.calls.find(([method]) => method === "moshi.generate_reply")?.[1];
    expect(JSON.parse(await rpc({ callerIdentity: "agent", payload: replyPayload })))
      .toEqual({ text: "## 完整说明", speech: "我先讲一下结论。", voice: "vivian" });
    await client.stop();
  });

  it.each(["non-agent", "unknown", "second-agent"])("rejects both RPCs from %s before invoking callbacks", async (callerIdentity) => {
    const client = new LiveKitLocalClient();
    const onReply = vi.fn(async () => ({ text: "完整回答" }));
    const onCorrection = vi.fn(async () => "DataFusion");
    await client.start({ discussionId: "rpc-authorization", voice: "vivian", onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(), onReply, onCorrection });
    const room = sdk.rooms[0];
    room.remoteParticipants.set("non-agent", { identity: "non-agent", isAgent: false, attributes: { "lk.agent.state": "listening" } });
    room.remoteParticipants.set("second-agent", { identity: "second-agent", isAgent: true, attributes: { "moshi.asr.status": "ready" } });

    await expect(invokeRpc(room, "moshi.generate_reply", callerIdentity, replyPayload)).rejects.toThrow("当前语音 Agent");
    await expect(invokeRpc(room, "moshi.correct_transcript", callerIdentity, correctionPayload)).rejects.toThrow("当前语音 Agent");
    expect(onReply).not.toHaveBeenCalled();
    expect(onCorrection).not.toHaveBeenCalled();

    await expect(invokeRpc(room, "moshi.generate_reply", "agent", replyPayload)).resolves.toBe(JSON.stringify({ text: "完整回答", voice: "vivian" }));
    await expect(invokeRpc(room, "moshi.correct_transcript", "agent", correctionPayload)).resolves.toBe(JSON.stringify({ text: "DataFusion" }));
    expect(onReply).toHaveBeenCalledOnce();
    expect(onCorrection).toHaveBeenCalledExactlyOnceWith("DataFuse");
    await client.stop();
  });

  it("locks an agent from a valid RPC during warmup and rechecks its room membership", async () => {
    const client = new LiveKitLocalClient();
    const onReply = vi.fn(async () => ({ text: "完整回答" }));
    const onCorrection = vi.fn(async () => "DataFusion");
    const onState = vi.fn();
    let warmed!: () => void;
    const ready = new Promise<void>((resolve) => { warmed = resolve; });
    sdk.connects.push(async () => sdk.rooms[0].remoteParticipants.clear());
    const starting = client.start({ discussionId: "rpc-first-agent", voice: "vivian", ready, onState, onError: vi.fn(), onTranscript: vi.fn(), onReply, onCorrection });
    await vi.waitFor(() => expect(sdk.rooms[0].registerRpcMethod).toHaveBeenCalledTimes(2));
    const room = sdk.rooms[0];
    room.remoteParticipants.set("visitor", { identity: "visitor", isAgent: false, attributes: {} });
    await expect(invokeRpc(room, "moshi.correct_transcript", "visitor", correctionPayload)).rejects.toThrow("当前语音 Agent");
    expect(onCorrection).not.toHaveBeenCalled();

    const agent = { identity: "late-agent", isAgent: true, attributes: { "moshi.asr.status": "ready" } };
    room.remoteParticipants.set(agent.identity, agent);
    await expect(invokeRpc(room, "moshi.correct_transcript", agent.identity, correctionPayload)).resolves.toBe(JSON.stringify({ text: "DataFusion" }));
    room.remoteParticipants.set(agent.identity, { ...agent, isAgent: false });
    await expect(invokeRpc(room, "moshi.correct_transcript", agent.identity, correctionPayload)).rejects.toThrow("当前语音 Agent");
    expect(onCorrection).toHaveBeenCalledOnce();
    room.remoteParticipants.delete(agent.identity);
    room.remoteParticipants.set("second-agent", { identity: "second-agent", isAgent: true, attributes: {} });
    await expect(invokeRpc(room, "moshi.generate_reply", agent.identity, replyPayload)).rejects.toThrow("当前语音 Agent");
    await expect(invokeRpc(room, "moshi.generate_reply", "second-agent", replyPayload)).rejects.toThrow("当前语音 Agent");
    expect(onReply).not.toHaveBeenCalled();

    room.remoteParticipants.set(agent.identity, agent);
    warmed();
    await starting;
    expect(onState).toHaveBeenLastCalledWith("listening");
    await client.stop();
  });

  it("locks the agent that joins while waiting and resets the binding after signal reconnection", async () => {
    const client = new LiveKitLocalClient();
    const onReply = vi.fn(async () => ({ text: "完整回答" }));
    const onCorrection = vi.fn(async () => "DataFusion");
    sdk.connects.push(async () => sdk.rooms[0].remoteParticipants.clear());
    const starting = client.start({ discussionId: "rpc-reconnect", voice: "vivian", onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(), onReply, onCorrection });
    const roomEvent = (event: string) => sdk.rooms[0].on.mock.calls.filter(([name]) => name === event).map(([, handler]) => handler);
    await vi.waitFor(() => expect(roomEvent("participantConnected")).toHaveLength(2));
    const room = sdk.rooms[0];
    const agent = { identity: "joined-agent", isAgent: true, attributes: { "moshi.asr.status": "ready" } };
    room.remoteParticipants.set(agent.identity, agent);
    for (const handler of roomEvent("participantConnected")) handler(agent);
    await starting;

    room.state = "signalReconnecting";
    roomEvent("signalReconnecting")[0]();
    await expect(invokeRpc(room, "moshi.generate_reply", agent.identity, replyPayload)).rejects.toThrow("语音通话已结束");
    room.remoteParticipants.clear();
    const replacement = { ...agent, identity: "replacement-agent" };
    room.remoteParticipants.set(replacement.identity, replacement);
    room.remoteParticipants.set(agent.identity, agent);
    room.state = "connected";
    roomEvent("reconnected")[0]();

    await expect(invokeRpc(room, "moshi.generate_reply", agent.identity, replyPayload)).rejects.toThrow("当前语音 Agent");
    await expect(invokeRpc(room, "moshi.correct_transcript", agent.identity, correctionPayload)).rejects.toThrow("当前语音 Agent");
    expect(onReply).not.toHaveBeenCalled();
    expect(onCorrection).not.toHaveBeenCalled();
    await expect(invokeRpc(room, "moshi.generate_reply", replacement.identity, replyPayload)).resolves.toBeDefined();
    await expect(invokeRpc(room, "moshi.correct_transcript", replacement.identity, correctionPayload)).resolves.toBeDefined();
    await client.stop();
  });

  it("reports a blocked output device or failed local speech stream", async () => {
    const client = new LiveKitLocalClient();
    const onError = vi.fn();
    const onState = vi.fn();
    await client.start({ discussionId: "audio-status", voice: "vivian", onState, onError,
      onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection: vi.fn(async (text) => text) });
    const changed = sdk.rooms[0].on.mock.calls.find(([event]) => event === "participantAttributesChanged")?.[1];
    changed({ "moshi.tts.status": "generating" });
    expect(onState).toHaveBeenLastCalledWith("thinking");
    changed({ "moshi.tts.status": "playing" });
    expect(onState).toHaveBeenLastCalledWith("speaking");
    changed({ "moshi.tts.status": "error", "moshi.tts.error": "本轮没有生成任何语音帧" });
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("本轮没有生成任何语音帧"));
    const playback = sdk.rooms[0].on.mock.calls.find(([event]) => event === "audioPlaybackChanged")?.[1];
    playback(false);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("系统阻止播放"));
    await client.stop();
  });
  it("shows recognition model loading and reports a load failure", async () => {
    const client = new LiveKitLocalClient();
    const onState = vi.fn();
    const onError = vi.fn();
    await client.start({ discussionId: "custom-model", voice: "vivian", recognitionModel: "/models/whisper-mlx",
      onState, onError, onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection: vi.fn(async (text) => text) });
    expect(window.moshi.invoke).toHaveBeenCalledWith(voiceChannels.localLiveKitToken,
      expect.objectContaining({ recognitionModel: "/models/whisper-mlx" }));
    const changed = sdk.rooms[0].on.mock.calls.find(([event]) => event === "participantAttributesChanged")?.[1];
    changed({ "moshi.asr.status": "loading" });
    expect(onState).toHaveBeenLastCalledWith("connecting");
    changed({ "moshi.asr.status": "ready" });
    expect(onState).toHaveBeenLastCalledWith("listening");
    changed({ "moshi.asr.status": "error", "moshi.asr.error": "识别模型加载失败：文件不存在" });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("识别模型加载失败：文件不存在"));
    expect(client.connected).toBe(false);
    expect(onState).toHaveBeenLastCalledWith("error");
  });
  it("ends a dropped connection and waits for an explicit new start", async () => {
    const client = new LiveKitLocalClient();
    const onState = vi.fn();
    const onError = vi.fn();
    const options = { discussionId: "same-discussion", voice: "vivian" as const, onState, onError,
      onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection: vi.fn(async (text: string) => text) };
    await client.start(options);
    const firstRoom = sdk.rooms[0];
    const reconnecting = firstRoom.on.mock.calls.find(([event]) => event === "reconnecting")?.[1];
    expect(reconnecting).toBeTypeOf("function");
    reconnecting();
    await vi.waitFor(() => expect(onState).toHaveBeenLastCalledWith("error"));
    expect(firstRoom.disconnect).toHaveBeenCalledOnce();
    expect(client.connected).toBe(false);
    expect(onError).toHaveBeenCalledWith("LiveKit 连接中断，请点击语音按钮重新连接。");
    expect(sdk.rooms).toHaveLength(1);
    await expect(invokeRpc(firstRoom, "moshi.generate_reply", "agent", replyPayload)).rejects.toThrow("语音通话已结束");
    await expect(invokeRpc(firstRoom, "moshi.correct_transcript", "agent", correctionPayload)).rejects.toThrow("语音通话已结束");
    expect(options.onReply).not.toHaveBeenCalled();
    expect(options.onCorrection).not.toHaveBeenCalled();
    sdk.connects.push(async () => {
      const participants = sdk.rooms[1].remoteParticipants;
      participants.clear();
      participants.set("new-agent", { identity: "new-agent", isAgent: true, attributes: { "moshi.asr.status": "ready" } });
    });
    await client.start(options);
    expect(sdk.rooms).toHaveLength(2);
    expect(client.connected).toBe(true);
    await expect(invokeRpc(sdk.rooms[1], "moshi.generate_reply", "new-agent", replyPayload)).resolves.toBeDefined();
    await expect(invokeRpc(sdk.rooms[1], "moshi.correct_transcript", "new-agent", correctionPayload)).resolves.toBeDefined();
    await client.stop();
  });
  it("does not apply an old disconnect result to a newly started call", async () => {
    const client = new LiveKitLocalClient();
    const oldState = vi.fn();
    const oldError = vi.fn();
    const options = (onState: typeof oldState, onError: typeof oldError) => ({ discussionId: "same-discussion", voice: "vivian" as const,
      onState, onError, onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection: vi.fn(async (text: string) => text) });
    await client.start(options(oldState, oldError));
    let finishDisconnect!: () => void;
    sdk.rooms[0].disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => { finishDisconnect = resolve; }));
    const reconnecting = sdk.rooms[0].on.mock.calls.find(([event]) => event === "reconnecting")?.[1];
    reconnecting();
    await vi.waitFor(() => expect(finishDisconnect).toBeTypeOf("function"));
    const newState = vi.fn();
    await client.start(options(newState, vi.fn()));
    finishDisconnect();
    await Promise.resolve();
    await Promise.resolve();
    expect(newState).toHaveBeenLastCalledWith("listening");
    expect(oldState).not.toHaveBeenCalledWith("error");
    expect(client.connected).toBe(true);
    await client.stop();
  });

  it("interrupts the active agent speech through the room RPC", async () => {
    const client = new LiveKitLocalClient();
    await client.start({ discussionId: "same-discussion", voice: "vivian", onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection: vi.fn(async (text) => text) });
    await client.interrupt();
    expect(sdk.rooms[0].localParticipant.performRpc).toHaveBeenCalledWith({
      destinationIdentity: "agent", method: "moshi.interrupt", payload: "{}", responseTimeout: 5_000,
    });
    await client.stop();
  });
  it("keeps a new call connected when the previous connection finishes late", async () => {
    let releaseFirst: () => void = () => undefined;
    sdk.connects.push(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));
    const client = new LiveKitLocalClient();
    const oldState = vi.fn();
    const newState = vi.fn();
    const oldError = vi.fn();
    const startOptions = (onState: typeof oldState, onError: typeof oldError) => ({
      discussionId: "same-discussion",
      voice: "vivian" as const,
      onState,
      onError,
      onTranscript: vi.fn(),
      onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })),
      onCorrection: vi.fn(async (text: string) => text),
    });

    const oldCall = client.start(startOptions(oldState, oldError));
    await vi.waitFor(() => expect(sdk.rooms).toHaveLength(1));
    await client.stop();
    await client.start(startOptions(newState, vi.fn()));
    releaseFirst();
    await oldCall;

    expect(client.connected).toBe(true);
    expect(sdk.rooms[0].disconnect).toHaveBeenCalled();
    expect(newState).toHaveBeenCalledWith("listening");
    expect(oldState).not.toHaveBeenCalledWith("listening");
    expect(oldError).not.toHaveBeenCalled();
    await client.stop();
  });
  it("returns corrected text to the LiveKit agent before the final transcript", async () => {
    const client = new LiveKitLocalClient();
    const onCorrection = vi.fn(async () => "DataFusion 的向量化后端");
    await client.start({ discussionId: "correction", voice: "vivian", autoCorrection: true,
      onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection });
    const handler = sdk.rooms[0].registerRpcMethod.mock.calls.find(([method]) => method === "moshi.correct_transcript")?.[1];
    expect(handler).toBeTypeOf("function");
    expect(await handler({ callerIdentity: "agent", payload: JSON.stringify({ text: "DataFuse 的向量化后端" }) })).toBe(JSON.stringify({ text: "DataFusion 的向量化后端" }));
    expect(onCorrection).toHaveBeenCalledExactlyOnceWith("DataFuse 的向量化后端");
    await client.stop();
    await client.start({ discussionId: "uncorrected", voice: "vivian", autoCorrection: false,
      onState: vi.fn(), onError: vi.fn(), onTranscript: vi.fn(), onReply: vi.fn(async () => ({ text: "完整回答", speech: "口头回答" })), onCorrection });
    const disabled = sdk.rooms[1].registerRpcMethod.mock.calls.find(([method]) => method === "moshi.correct_transcript")?.[1];
    expect(await disabled({ callerIdentity: "agent", payload: JSON.stringify({ text: "DataFuse 的向量化后端" }) })).toBe(JSON.stringify({ text: "DataFuse 的向量化后端" }));
    expect(onCorrection).toHaveBeenCalledOnce();
    await client.stop();
  });
});
