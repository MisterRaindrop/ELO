import { randomBytes, randomUUID } from "node:crypto";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from "livekit-server-sdk";

import type { LocalLiveKitToken, LocalLiveKitTokenRequest } from "../../shared/voice";
import type { Language } from "../../shared/contracts";
import { normalizeLocalVoiceId } from "./local-voice-bridge";

export const LOCAL_LIVEKIT_URL = "ws://127.0.0.1:7880";
const AGENT_NAME = "moshi-local-voice";

export interface LiveKitConnection {
  url: string;
  apiKey: string;
  apiSecret: string;
}

interface LiveKitTokenOptions extends Partial<LiveKitConnection> {
  identity?: string;
  agentName?: string;
  language?: Language;
}

export function createManagedLiveKitConnection(): LiveKitConnection {
  return {
    url: LOCAL_LIVEKIT_URL,
    apiKey: `moshi_${randomBytes(16).toString("hex")}`,
    apiSecret: randomBytes(32).toString("hex"),
  };
}

export function externalLiveKitConnection(env = process.env, language: Language = "zh-CN"): LiveKitConnection | undefined {
  const url = env.LIVEKIT_URL?.trim();
  const apiKey = env.LIVEKIT_API_KEY?.trim();
  const apiSecret = env.LIVEKIT_API_SECRET?.trim();
  if (!url && !apiKey && !apiSecret) return undefined;
  if (!apiKey || !apiSecret) throw new Error(language === "en" ? "Set both LIVEKIT_API_KEY and LIVEKIT_API_SECRET." : "请同时设置 LIVEKIT_API_KEY 和 LIVEKIT_API_SECRET。");
  const endpoint = new URL(url || LOCAL_LIVEKIT_URL);
  if (!["ws:", "wss:", "http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error(language === "en" ? "Invalid LIVEKIT_URL." : "LIVEKIT_URL 无效。");
  }
  return { url: url || LOCAL_LIVEKIT_URL, apiKey, apiSecret };
}

export function isLoopbackLiveKit(url: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
}

/** Check that LiveKit accepts our signing key and rejects a mismatched signature. */
export async function probeLiveKit(connection: LiveKitConnection): Promise<boolean> {
  const url = new URL(connection.url);
  url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  url.pathname = `${url.pathname.replace(/\/$/u, "")}/rtc/validate`;
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const status = (jwt: string): Promise<number | undefined> => new Promise((resolve) => {
    const request = get(url, {
      agent: false,
      signal: AbortSignal.timeout(800),
      headers: { authorization: `Bearer ${jwt}` },
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once("error", () => resolve(undefined));
  });
  const token = new AccessToken(connection.apiKey, connection.apiSecret, { identity: "moshi-health", ttl: "10s" });
  token.addGrant({ room: "moshi-health", roomJoin: true, canPublish: false, canSubscribe: false, canPublishData: false });
  const jwt = await token.toJwt();
  const wrongSignature = `${jwt.slice(0, jwt.lastIndexOf("."))}.${randomBytes(32).toString("base64url")}`;
  const [valid, invalid] = await Promise.all([status(jwt), status(wrongSignature)]);
  return valid === 200 && invalid === 401;
}

function roomName(discussionId: string): string {
  const safe = discussionId.replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 80);
  // A discussion persists across calls, but each call needs a fresh media room
  // and agent job. Rejoining an old room can leave the microphone without an agent.
  return `moshi-voice-${safe}-${randomUUID().slice(0, 8)}`;
}

export async function createLocalLiveKitToken(
  input: LocalLiveKitTokenRequest,
  options: LiveKitTokenOptions = {},
): Promise<LocalLiveKitToken> {
  const text = (zh: string, en: string) => options.language === "en" ? en : zh;
  const discussionId = typeof input?.discussionId === "string" ? input.discussionId.trim() : "";
  if (!discussionId || input.discussionId.length > 160) throw new Error(text("语音讨论编号无效。", "Invalid voice discussion ID."));
  if (typeof input?.voice !== "string" || !input.voice) throw new Error(text("请选择有效音色。", "Select a valid voice."));
  const selectedVoice = normalizeLocalVoiceId(input.voice);
  const recognitionTerms = typeof input?.recognitionTerms === "string"
    ? input.recognitionTerms.trim().slice(0, 240)
    : "";
  const recognitionModel = input?.recognitionModel?.trim();
  if (recognitionModel && (recognitionModel.length > 256 || /[\x00-\x1f\x7f]/u.test(recognitionModel)
    || !(recognitionModel.startsWith("/") || /^[\w.-]+\/[\w.-]+$/u.test(recognitionModel)))) {
    throw new Error(text("识别模型须为本地绝对路径或已缓存的 Hugging Face 模型 ID。", "Enter an absolute model path or a cached Hugging Face model ID."));
  }
  const autoCorrection = input?.autoCorrection !== false;
  const room = roomName(discussionId);
  const identity = options.identity ?? `moshi-user-${randomUUID()}`;
  if (Boolean(options.apiKey) !== Boolean(options.apiSecret)) throw new Error(text("LiveKit 凭据不完整。", "LiveKit credentials are incomplete."));
  const connection = options.apiKey && options.apiSecret
    ? { url: options.url ?? LOCAL_LIVEKIT_URL, apiKey: options.apiKey, apiSecret: options.apiSecret }
    : externalLiveKitConnection(process.env, options.language);
  if (!connection) throw new Error(text("请先部署本地语音，或配置外部 LiveKit 凭据。", "Set up local voice or configure external LiveKit credentials first."));
  const token = new AccessToken(
    connection.apiKey,
    connection.apiSecret,
    { identity, name: "ELO user", ttl: "2h" },
  );
  token.addGrant({
    room,
    roomJoin: true,
    canPublish: true,
    canPublishData: true,
    canSubscribe: true,
  });
  token.roomConfig = new RoomConfiguration({
    name: room,
    agents: [new RoomAgentDispatch({
      agentName: options.agentName ?? AGENT_NAME,
      metadata: JSON.stringify({ discussionId, voice: selectedVoice, recognitionTerms, ...(recognitionModel ? { recognitionModel } : {}), autoCorrection, language: options.language }),
    })],
  });
  return {
    url: connection.url,
    room,
    identity,
    token: await token.toJwt(),
  };
}
