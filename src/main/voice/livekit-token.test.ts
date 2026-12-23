import { EventEmitter } from "node:events";
import { get, type IncomingMessage, type RequestOptions } from "node:http";
import { TokenVerifier } from "livekit-server-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createLocalLiveKitToken, createManagedLiveKitConnection, probeLiveKit } from "./livekit-token";

vi.mock("node:http", { spy: true });

describe("probeLiveKit", () => {
  afterEach(() => vi.mocked(get).mockReset());

  it("checks the LiveKit endpoint with a restricted token and rejects listeners that accept any signature", async () => {
    const connection = createManagedLiveKitConnection();
    const verifier = new TokenVerifier(connection.apiKey, connection.apiSecret);
    let acceptAnySignature = false;
    const accepted = vi.fn();
    vi.mocked(get).mockImplementation(((url: URL, options: RequestOptions, reply: (res: IncomingMessage) => void) => {
      expect(url.href).toBe("http://127.0.0.1:7880/rtc/validate");
      expect(options.agent).toBe(false);
      const token = (options.headers as { authorization: string }).authorization.slice("Bearer ".length);
      void verifier.verify(token).then((claims) => {
        accepted(claims.video);
        reply({ statusCode: 200, resume: vi.fn() } as unknown as IncomingMessage);
      }, () => reply({ statusCode: acceptAnySignature ? 200 : 401, resume: vi.fn() } as unknown as IncomingMessage));
      return new EventEmitter();
    }) as typeof get);
    await expect(probeLiveKit(connection)).resolves.toBe(true);
    expect(accepted).toHaveBeenCalledExactlyOnceWith({
      room: "moshi-health", roomJoin: true, canPublish: false, canSubscribe: false, canPublishData: false,
    });
    acceptAnySignature = true;
    await expect(probeLiveKit(connection)).resolves.toBe(false);
  });
});

describe("createLocalLiveKitToken", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("requires a complete explicit credential pair when there is no managed connection", async () => {
    vi.stubEnv("LIVEKIT_URL", undefined);
    vi.stubEnv("LIVEKIT_API_KEY", undefined);
    vi.stubEnv("LIVEKIT_API_SECRET", undefined);
    const input = { discussionId: "test", voice: "vivian" } as const;
    await expect(createLocalLiveKitToken(input)).rejects.toThrow("请先部署本地语音");

    vi.stubEnv("LIVEKIT_URL", "wss://voice.example.test");
    vi.stubEnv("LIVEKIT_API_KEY", "external-test-key");
    await expect(createLocalLiveKitToken(input)).rejects.toThrow("请同时设置");

    vi.stubEnv("LIVEKIT_API_SECRET", "external-test-secret");
    const result = await createLocalLiveKitToken(input);
    expect(result.url).toBe("wss://voice.example.test");
    const decoded = await new TokenVerifier("external-test-key", "external-test-secret").verify(result.token);
    expect(decoded.video?.room).toBe(result.room);
  });

  it("routes the packaged test app to its own agent", async () => {
    const result = await createLocalLiveKitToken({ discussionId: "test", voice: "vivian" }, {
      apiKey: "test-key", apiSecret: "test-secret-that-is-long-enough-for-hs256", agentName: "moshi-local-voice-test",
    });
    const decoded = await new TokenVerifier("test-key", "test-secret-that-is-long-enough-for-hs256").verify(result.token);
    expect(decoded.roomConfig?.agents[0].agentName).toBe("moshi-local-voice-test");
  });
  it("scopes a local user to one room and dispatches the Moshi voice agent", async () => {
    const result = await createLocalLiveKitToken(
      { discussionId: "discussion/one", voice: "serena" },
      {
        apiKey: "test-key",
        apiSecret: "test-secret-that-is-long-enough-for-hs256",
        identity: "test-user",
        url: "ws://127.0.0.1:7880",
      },
    );
    const decoded = await new TokenVerifier(
      "test-key",
      "test-secret-that-is-long-enough-for-hs256",
    ).verify(result.token);

    expect(result).toMatchObject({ url: "ws://127.0.0.1:7880", identity: "test-user" });
    expect(result.room).toMatch(/^moshi-voice-discussion-one-[a-f0-9]{8}$/u);
    expect(decoded.video).toMatchObject({
      room: result.room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
    });
    expect(decoded.roomConfig?.agents[0]).toMatchObject({
      agentName: "moshi-local-voice",
      metadata: JSON.stringify({ discussionId: "discussion/one", voice: "serena", recognitionTerms: "", autoCorrection: true }),
    });
    const nextCall = await createLocalLiveKitToken(
      { discussionId: "discussion/one", voice: "serena" },
      { apiKey: "test-key", apiSecret: "test-secret-that-is-long-enough-for-hs256" },
    );
    expect(nextCall.room).not.toBe(result.room);
  });

  it("dispatches older voice selections as Vivian", async () => {
    const apiKey = "test-key";
    const apiSecret = "test-secret-that-is-long-enough-for-hs256";
    const result = await createLocalLiveKitToken({
      discussionId: "discussion",
      voice: "obsolete-preset" as "vivian",
    }, { apiKey, apiSecret });
    const decoded = await new TokenVerifier(apiKey, apiSecret).verify(result.token);
    expect(JSON.parse(decoded.roomConfig!.agents[0].metadata)).toMatchObject({ voice: "vivian" });
  });

  it("rejects missing voices", async () => {
    await expect(createLocalLiveKitToken({
      discussionId: "discussion",
      voice: "" as "vivian",
    })).rejects.toThrow("请选择有效音色");
  });

  it("passes bounded recognition terms to the local agent", async () => {
    const result = await createLocalLiveKitToken(
      { discussionId: "terms", voice: "vivian", recognitionTerms: "  SQLite, PostgreSQL  " },
      { apiKey: "test-key", apiSecret: "test-secret-that-is-long-enough-for-hs256" },
    );
    const decoded = await new TokenVerifier("test-key", "test-secret-that-is-long-enough-for-hs256").verify(result.token);
    expect(JSON.parse(decoded.roomConfig?.agents[0].metadata ?? "{}")).toMatchObject({ recognitionTerms: "SQLite, PostgreSQL" });
  });
  it("passes a selected local recognition model to the agent", async () => {
    const result = await createLocalLiveKitToken(
      { discussionId: "model", voice: "vivian", recognitionModel: "/tmp/whisper-mlx" },
      { apiKey: "test-key", apiSecret: "test-secret-that-is-long-enough-for-hs256" },
    );
    const decoded = await new TokenVerifier("test-key", "test-secret-that-is-long-enough-for-hs256").verify(result.token);
    expect(JSON.parse(decoded.roomConfig?.agents[0].metadata ?? "{}").recognitionModel).toBe("/tmp/whisper-mlx");
    await expect(createLocalLiveKitToken({
      discussionId: "invalid-model", voice: "vivian", recognitionModel: "not-a-repo",
    })).rejects.toThrow("识别模型须为本地绝对路径");
  });
  it("can disable final transcript correction for the next call", async () => {
    const result = await createLocalLiveKitToken(
      { discussionId: "uncorrected", voice: "vivian", autoCorrection: false },
      { apiKey: "test-key", apiSecret: "test-secret-that-is-long-enough-for-hs256" },
    );
    const decoded = await new TokenVerifier("test-key", "test-secret-that-is-long-enough-for-hs256").verify(result.token);
    expect(JSON.parse(decoded.roomConfig?.agents[0].metadata ?? "{}").autoCorrection).toBe(false);
  });
});
