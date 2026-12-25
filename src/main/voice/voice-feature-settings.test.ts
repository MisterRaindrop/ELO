import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultVoiceFeatureSettings } from "../../shared/voice-settings";
import { VoiceFeatureSettingsStore } from "./voice-feature-settings";

describe("VoiceFeatureSettingsStore", () => {
  let directory: string;
  let store: VoiceFeatureSettingsStore;

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), "moshi-voice-feature-settings-"));
    store = new VoiceFeatureSettingsStore({ dataDirectory: directory });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("returns isolated default snapshots and leaves migration open on first read", async () => {
    const settings = await store.get();
    expect(settings).toEqual(defaultVoiceFeatureSettings);
    expect(settings.actionApprovalMode).toBe("auto-low-risk");
    settings.realtimeVoiceEnabled = false;
    settings.providerCrossSessionConsent.codex = true;
    expect(await store.get()).toEqual(defaultVoiceFeatureSettings);
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["read-only", "approve-each", "auto-low-risk", "full-auto"])(
    "preserves an explicit %s approval mode across restarts",
    async (actionApprovalMode) => {
      await store.set({ actionApprovalMode });
      const reopened = new VoiceFeatureSettingsStore({ dataDirectory: directory });
      expect((await reopened.get()).actionApprovalMode).toBe(actionApprovalMode);
    },
  );

  it("atomically replaces the file with private permissions and only then publishes changes", async () => {
    await store.set({ geminiLiveEnabled: false, writeActionsEnabled: false });
    const previous = await fs.readFile(store.filePath, "utf8");
    const changes = vi.fn();
    const rename = fs.rename;
    store.on("change", changes);
    const renameSpy = vi.spyOn(fs, "rename").mockImplementationOnce(async (source, target) => {
      expect(target).toBe(join(directory, "voice-feature-settings.json"));
      expect(dirname(String(source))).toBe(directory);
      expect(await fs.readFile(store.filePath, "utf8")).toBe(previous);
      expect(JSON.parse(await fs.readFile(source, "utf8"))).toMatchObject({
        version: 1,
        geminiLiveEnabled: false,
        writeActionsEnabled: true,
      });
      if (process.platform !== "win32") expect((await fs.stat(source)).mode & 0o777).toBe(0o600);
      expect(changes).not.toHaveBeenCalled();
      await rename(source, target);
    });

    const updated = await store.set({ writeActionsEnabled: true });
    expect(renameSpy).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledExactlyOnceWith(updated);
    if (process.platform !== "win32") expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(directory)).toEqual(["voice-feature-settings.json"]);
    expect(await new VoiceFeatureSettingsStore({ dataDirectory: directory }).get()).toEqual(updated);
  });

  it("serializes partial updates and merges per-provider grants and revocations", async () => {
    const first = store.set({ localRuntimeAutoStart: true, providerCrossSessionConsent: { codex: true } });
    const second = store.set({ nativeToolsWriteEnabled: true, providerCrossSessionConsent: { "gemini-live": true } });
    const third = store.set({ providerCrossSessionConsent: { codex: false } });
    const read = store.get();
    await Promise.all([first, second, third]);

    const settings = await read;
    expect(settings).toMatchObject({
      localRuntimeAutoStart: true,
      nativeToolsWriteEnabled: true,
      providerCrossSessionConsent: { codex: false, "gemini-live": true },
    });
    expect(await new VoiceFeatureSettingsStore({ dataDirectory: directory }).get()).toEqual(settings);
  });

  it("keeps the last saved state and continues the queue when replacement fails", async () => {
    await store.set({ nativeToolsWriteEnabled: true, writeActionsEnabled: false });
    const saved = await fs.readFile(store.filePath, "utf8");
    const changes = vi.fn();
    store.on("change", changes);
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("replace failed"));

    const failed = store.set({ writeActionsEnabled: true });
    const readAfterFailure = store.get();
    await expect(failed).rejects.toThrow("replace failed");
    expect((await readAfterFailure).writeActionsEnabled).toBe(false);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(saved);
    expect(await fs.readdir(directory)).toEqual(["voice-feature-settings.json"]);
    expect(changes).not.toHaveBeenCalled();

    const recovered = await store.set({ localRuntimeAutoStart: true });
    expect(recovered).toMatchObject({ nativeToolsWriteEnabled: true, localRuntimeAutoStart: true, writeActionsEnabled: false });
    expect(changes).toHaveBeenCalledExactlyOnceWith(recovered);
  });

  it.each(['{"version":1,', "[]", '{"version":0,"writeActionsEnabled":true}'])(
    "uses safe defaults for damaged data and recovers on the next write (%s)",
    async (contents) => {
      await fs.writeFile(store.filePath, contents);
      expect(await store.get()).toEqual(defaultVoiceFeatureSettings);
      expect(await store.migrateLegacyToggle(false)).toEqual(defaultVoiceFeatureSettings);
      expect(await fs.readFile(store.filePath, "utf8")).toBe(contents);

      const updated = await store.set({ realtimeVoiceEnabled: false });
      expect(await new VoiceFeatureSettingsStore({ dataDirectory: directory }).get()).toEqual(updated);
      expect(updated).toEqual({ ...defaultVoiceFeatureSettings, realtimeVoiceEnabled: false });
    },
  );

  it("recovers valid fields and leaves malformed saved opt-ins disabled", async () => {
    await fs.writeFile(store.filePath, JSON.stringify({
      version: 1,
      realtimeVoiceEnabled: false,
      nativeToolsWriteEnabled: "true",
      crossSessionReadEnabled: true,
      writeActionsEnabled: 1,
      providerCrossSessionConsent: { codex: "true", claude: false },
    }));
    expect(await store.get()).toEqual({
      ...defaultVoiceFeatureSettings,
      realtimeVoiceEnabled: false,
      crossSessionReadEnabled: true,
      providerCrossSessionConsent: { claude: false },
    });
    expect(await store.canUseCrossSessionRead("codex")).toBe(false);
  });

  it("propagates read errors and retries loading after a transient failure", async () => {
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    await expect(store.get()).rejects.toMatchObject({ code: "EACCES" });
    expect(await store.get()).toEqual(defaultVoiceFeatureSettings);
  });

  it("migrates only the first valid legacy seed across concurrent calls and restarts", async () => {
    const changes = vi.fn();
    store.on("change", changes);
    expect(await store.migrateLegacyToggle("false")).toEqual(defaultVoiceFeatureSettings);
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({ code: "ENOENT" });
    const [first, duplicate] = await Promise.all([store.migrateLegacyToggle(false), store.migrateLegacyToggle(true)]);

    expect(first).toEqual({ ...defaultVoiceFeatureSettings, realtimeVoiceEnabled: false });
    expect(duplicate).toEqual(first);
    expect(changes).toHaveBeenCalledExactlyOnceWith(first);
    const saved = await fs.readFile(store.filePath, "utf8");
    expect(JSON.parse(saved)).toMatchObject({ legacyToggleMigrated: true, realtimeVoiceEnabled: false });

    const reopened = new VoiceFeatureSettingsStore({ dataDirectory: directory });
    expect(await reopened.migrateLegacyToggle(true)).toEqual(first);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(saved);
  });

  it("keeps prior opt-ins and durably consumes a legacy seed equal to the default", async () => {
    await store.set({ nativeToolsWriteEnabled: true });
    const reopened = new VoiceFeatureSettingsStore({ dataDirectory: directory });
    const changes = vi.fn();
    reopened.on("change", changes);

    const settings = await reopened.migrateLegacyToggle(true);
    expect(settings).toMatchObject({ realtimeVoiceEnabled: true, nativeToolsWriteEnabled: true });
    expect(changes).not.toHaveBeenCalled();
    expect(await new VoiceFeatureSettingsStore({ dataDirectory: directory }).migrateLegacyToggle(false)).toEqual(settings);
  });

  it("protects an explicit realtime setting from a stale renderer seed", async () => {
    await store.set({ realtimeVoiceEnabled: true });
    const reopened = new VoiceFeatureSettingsStore({ dataDirectory: directory });
    expect(await reopened.migrateLegacyToggle(false)).toEqual(defaultVoiceFeatureSettings);
  });

  it("allows migration to retry after its write fails", async () => {
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("replace failed"));
    await expect(store.migrateLegacyToggle(false)).rejects.toThrow("replace failed");
    expect(await store.get()).toEqual(defaultVoiceFeatureSettings);
    expect(await fs.readdir(directory)).toEqual([]);
    expect((await store.migrateLegacyToggle(false)).realtimeVoiceEnabled).toBe(false);
  });

  it("requires realtime and local runtime opt-in before initializing the local stack", async () => {
    expect(await store.shouldInitializeLocalStack()).toBe(false);
    await store.set({ localRuntimeAutoStart: true });
    expect(await store.shouldInitializeLocalStack()).toBe(true);
    await store.set({ realtimeVoiceEnabled: false });
    expect(await store.shouldInitializeLocalStack()).toBe(false);
    expect((await store.get()).localRuntimeAutoStart).toBe(true);
  });

  it("probes on config only for the Codex default or an explicit Codex realtime provider", async () => {
    for (const provider of [undefined, "subscription", "codex-realtime"]) {
      expect(await store.shouldProbeCodexOnConfig(provider)).toBe(true);
    }
    for (const provider of ["api", "openai-live", "gemini-live", "local-livekit", "unknown", null]) {
      expect(await store.shouldProbeCodexOnConfig(provider)).toBe(false);
    }
    await store.migrateLegacyToggle(false);
    for (const provider of [undefined, "subscription", "codex-realtime"]) {
      expect(await store.shouldProbeCodexOnConfig(provider)).toBe(false);
    }
  });

  it("requires both realtime and Gemini rollout and honors the Gemini kill switch", async () => {
    expect(await store.canUseGeminiLive()).toBe(true);
    await store.set({ realtimeVoiceEnabled: false });
    expect(await store.canUseGeminiLive()).toBe(false);
    await store.set({ realtimeVoiceEnabled: true, geminiLiveEnabled: false });
    expect(await store.canUseGeminiLive()).toBe(false);
    await store.set({ geminiLiveEnabled: true });
    expect(await store.canUseGeminiLive()).toBe(true);
  });

  it("requires the cross-session switch and exact provider consent independently of realtime", async () => {
    await store.set({ realtimeVoiceEnabled: false, crossSessionReadEnabled: false, providerCrossSessionConsent: { codex: true, claude: false, ollama: false } });
    expect(await store.canUseCrossSessionRead("codex")).toBe(false);

    await store.set({ crossSessionReadEnabled: true });
    expect(await store.canUseCrossSessionRead("codex")).toBe(true);
    for (const provider of ["codex-realtime", "claude", "ollama", "__proto__"]) {
      expect(await store.canUseCrossSessionRead(provider)).toBe(false);
    }

    await store.set({ crossSessionReadEnabled: false });
    expect(await store.canUseCrossSessionRead("codex")).toBe(false);
    await store.set({ crossSessionReadEnabled: true, providerCrossSessionConsent: { codex: false } });
    expect(await store.canUseCrossSessionRead("codex")).toBe(false);
  });

  it("keeps write actions, approval mode, and native-tool write opt-ins independent", async () => {
    expect(await store.canUseWriteActions()).toBe(true);
    await store.set({ writeActionsEnabled: false });
    expect(await store.canUseWriteActions()).toBe(false);
    await store.set({ nativeToolsWriteEnabled: true, writeActionsEnabled: "true" });
    expect(await store.canUseWriteActions()).toBe(false);

    await store.set({ nativeToolsWriteEnabled: false, writeActionsEnabled: true, realtimeVoiceEnabled: false });
    expect(await store.canUseWriteActions()).toBe(true);
    expect((await store.get()).nativeToolsWriteEnabled).toBe(false);
    await store.set({ actionApprovalMode: "read-only" });
    expect(await store.canUseWriteActions()).toBe(false);
    await store.set({ actionApprovalMode: "full-auto" });
    expect(await store.canUseWriteActions()).toBe(true);
    await store.set({ writeActionsEnabled: false });
    expect(await store.canUseWriteActions()).toBe(false);
  });
});
