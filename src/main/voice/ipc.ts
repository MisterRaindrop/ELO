import { BrowserWindow, dialog, ipcMain, MessageChannelMain, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  localVoiceEventChannel,
  voiceChannels,
  voiceEventChannel,
  voiceProgressChannel,
  type LocalAgentTextRequest,
  type LocalVoiceImportRequest,
  type LocalVoiceEvent,
  type LocalVoicePrepareRequest,
  type LocalVoiceRunRequest,
  type VoiceLiveEvent,
  type VoiceChatRequest,
  type VoiceLiveRequest,
  type VoicePreviewRequest,
  type VoiceSource,
  type VoiceProgressEvent,
} from "../../shared/voice";
import { voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels, voiceRuntimeChannels, type VoiceFeatureSettings } from "../../shared/voice-settings";
import { parseVoiceCompanionFocus, parseVoiceCompanionWindowMode, voiceCompanionChannels } from "../../shared/voice-companion";
import { cleanMessages, type VoiceService } from "./voice-service";
import { readVoiceCharacter } from "./character-pack";
import { LocalVoiceBridge, type ClaudeApprovalRequest } from "./local-voice-bridge";
import { createLocalLiveKitToken } from "./livekit-token";
import { speakerDirectory, SpeakerProfileStore } from "./speaker-profile";
import type { LocalVoiceStackManager } from "./local-voice-stack";
import type { QwenRuntimeManager } from "./qwen-runtime-manager";
import type { ActionProposal } from "./action-broker";
import type { VoiceModule } from "./voice-module";
import type { VoiceCompanionWindowManager } from "./VoiceCompanionWindowManager";

interface VoiceIpcOptions {
  approveClaude?: (request: ClaudeApprovalRequest) => Promise<boolean>;
  localBridge?: LocalVoiceBridge;
  localVoiceAgentName?: string;
  qwenRuntime?: QwenRuntimeManager;
  localStack?: LocalVoiceStackManager;
  trustedSender?: (event: Electron.IpcMainEvent | IpcMainInvokeEvent) => boolean;
  trustedWindow?: (window: BrowserWindow) => boolean;
  voiceModule?: VoiceModule;
  companion?: VoiceCompanionWindowManager;
  featureSettings?: Pick<VoiceModule["featureSettings"], "get" | "set" | "migrateLegacyToggle" | "on" | "off">;
  runtimeInstaller?: Pick<NonNullable<VoiceModule["runtimeInstaller"]>, "status" | "install" | "rollback" | "uninstallRuntime" | "clearModelCaches">;
  runtimeResolver?: Pick<VoiceModule["runtimeResolver"], "resolve">;
  actionBroker?: Pick<VoiceModule["actionBroker"], "listProposals" | "decide" | "onChanged">;
  gemini?: VoiceModule["gemini"];
}

export function registerVoiceIpc(service: VoiceService, dataDirectory: string, options: VoiceIpcOptions = {}): () => void {
  const { voiceModule, companion } = options;
  const featureSettings = options.featureSettings ?? voiceModule?.featureSettings;
  const installer = options.runtimeInstaller ?? voiceModule?.runtimeInstaller;
  const runtimeResolver = options.runtimeResolver ?? voiceModule?.runtimeResolver;
  const actionBroker = options.actionBroker ?? voiceModule?.actionBroker;
  const gemini = options.gemini ?? voiceModule?.gemini;
  const isTrusted = (event: Electron.IpcMainEvent | IpcMainInvokeEvent): boolean =>
    !!BrowserWindow.fromWebContents(event.sender) && !!event.senderFrame && event.senderFrame === event.sender.mainFrame
    && (options.trustedSender?.(event) ?? true);
  const broadcast = (channel: string, payload: unknown): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed() && (options.trustedWindow?.(window) ?? true)) {
        try { window.webContents.send(channel, payload); }
        catch (error) { if (!window.isDestroyed()) console.error("语音设置事件发送失败", error); }
      }
    }
  };
  const settingsChanged = (settings: VoiceFeatureSettings) => broadcast(voiceFeatureChannels.changed, settings);
  const proposalsChanged = (proposals: ActionProposal[]) => {
    companion?.setPendingApprovalCount(proposals.length);
    broadcast(voiceActionChannels.changed, proposals);
  };
  featureSettings?.on("change", settingsChanged);
  const stopProposals = actionBroker?.onChanged(proposalsChanged);

  const queueOwners = new Set<number>();
  const owners = new Map<string, WebContents>();
  const localOwners = new Map<string, WebContents>();
  const localRunIds = new Map<string, symbol>();
  /** A live/preview request or local run watches its window's "destroyed" only while it lasts,
   * so a window that stays open does not collect one listener per request. */
  const unwatch = new Map<string, () => void>();
  const watchDestroyed = (key: string, sender: WebContents, onDestroyed: () => void): void => {
    const listener = (): void => { unwatch.delete(key); onDestroyed(); };
    sender.once("destroyed", listener);
    unwatch.set(key, () => { unwatch.delete(key); sender.removeListener("destroyed", listener); });
  };
  const language = () => service.language ?? "zh-CN";
  const text = (zh: string, en: string) => language() === "en" ? en : zh;
  const local = options.localBridge ?? voiceModule?.localBridge ?? new LocalVoiceBridge({ approveClaude: options.approveClaude, language });
  const managedQwen = (): QwenRuntimeManager => {
    const qwenRuntime = options.qwenRuntime ?? voiceModule?.qwenRuntime;
    if (!qwenRuntime) throw new Error(text("Qwen 本地语音服务管理不可用。", "Qwen voice management is unavailable."));
    return qwenRuntime;
  };
  const withLocalVoice = <T>(operation: () => Promise<T>): Promise<T> => {
    const stack = options.localStack ?? voiceModule?.localStack;
    return stack ? service.useLocalVoice(stack, operation) : operation();
  };
  const managedStack = (): LocalVoiceStackManager => {
    const localStack = options.localStack ?? voiceModule?.localStack;
    if (!localStack) throw new Error(text("本地语音部署不可用。", "Local voice setup is unavailable."));
    return localStack;
  };
  // This profile's own data directory (the release build's is ~/Library/Application Support/moshi-hub,
  // as before); a development build no longer shares the release build's voiceprint.
  const speakerProfile = new SpeakerProfileStore(speakerDirectory(dataDirectory));
  const progressOwners = new Map<string, WebContents>();
  const forwardProgress = (event: VoiceProgressEvent): void => {
    const owner = progressOwners.get(event.requestId);
    if (owner && !owner.isDestroyed()) owner.send(voiceProgressChannel, event);
  };
  service.on("progress", forwardProgress);
  local.on("progress", forwardProgress);
  const forward = (event: VoiceLiveEvent): void => {
    const owner = owners.get(event.requestId);
    if (owner && !owner.isDestroyed()) owner.send(voiceEventChannel, event);
    if (event.type === "closed" || event.type === "error") {
      owners.delete(event.requestId);
      unwatch.get(`live:${event.requestId}`)?.();
    }
  };
  service.on("live", forward);
  const releaseLocal = (id: string): void => {
    localOwners.delete(id);
    localRunIds.delete(id);
    unwatch.get(`local:${id}`)?.();
  };
  const forwardLocal = (event: LocalVoiceEvent): void => {
    const owner = localOwners.get(event.requestId);
    if (owner && !owner.isDestroyed()) owner.send(localVoiceEventChannel, event);
    if (["done", "cancelled", "error"].includes(event.type)) releaseLocal(event.requestId);
  };
  local.on("event", forwardLocal);
  const handlers: Record<string, (payload: any, sender: WebContents, event: IpcMainInvokeEvent) => unknown> = {
    [voiceChannels.config]: (payload) => service.config(payload?.provider),
    [voiceChannels.character]: () => readVoiceCharacter(dataDirectory),
    [voiceChannels.setProvider]: (payload) => service.setProvider(payload?.provider),
    [voiceChannels.setVoice]: (payload) => service.setVoice(payload?.voice, payload?.provider),
    [voiceChannels.login]: async () => { await shell.openExternal(await service.login()); },
    [voiceChannels.endLive]: async (payload) => {
      try { await service.endLive(payload?.requestId); }
      finally {
        owners.delete(payload?.requestId);
        unwatch.get(`live:${payload?.requestId}`)?.();
      }
    },
    [voiceChannels.liveText]: (payload) => service.liveText(payload?.requestId, payload?.text, payload?.messages),
    [voiceChannels.saveKey]: (payload) => service.saveKey(payload?.key),
    [voiceChannels.deleteKey]: () => service.deleteKey(),
    [voiceChannels.list]: () => service.list(),
    [voiceChannels.codexModels]: (payload) => service.codexModels(typeof payload?.id === "string" ? payload.id : undefined),
    [voiceChannels.create]: (payload: { source?: VoiceSource } | undefined) => service.create(payload?.source),
    [voiceChannels.refreshContext]: (payload) => service.refreshContext(payload?.id, payload?.source),
    [voiceChannels.openDocuments]: (payload) => service.setOpenDocuments(payload?.id, payload?.documents),
    [voiceChannels.save]: (payload) => {
      if (!payload?.base) throw new Error("讨论保存基线缺失，请重新打开讨论。");
      return service.save(payload.id, payload.messages, payload.draft, payload.queue, payload.base);
    },
    [voiceChannels.queueClaim]: (payload, sender) => {
      if (!queueOwners.has(sender.id)) {
        queueOwners.add(sender.id);
        sender.once("destroyed", () => {
          queueOwners.delete(sender.id);
          for (const [requestId, owner] of progressOwners) if (owner === sender) {
            service.cancel(requestId);
            void local.cancel(requestId).catch(() => undefined);
          }
          void service.releaseQueueOwner(`desktop:${sender.id}`).catch(() => undefined);
        });
      }
      return service.claimQueuedMessage(payload?.id, payload?.expected, `desktop:${sender.id}`);
    },
    [voiceChannels.queueFinish]: async (payload, sender) => {
      const discussion = await service.finishQueuedMessage(payload?.token, `desktop:${sender.id}`, payload?.outcome);
      if (discussion?.id) voiceModule?.nudgeQueue(discussion.id);
      return discussion;
    },
    [voiceChannels.queueRetryResult]: async (payload) => {
      const discussion = await service.retryQueuedResult(payload?.id);
      if (discussion?.id) voiceModule?.nudgeQueue(discussion.id);
      return discussion;
    },
    [voiceChannels.delete]: (payload) => service.delete(payload?.id),
    [voiceChannels.clear]: () => service.clear(),
    [voiceChannels.chat]: (payload: VoiceChatRequest) => service.chat(payload),
    [voiceChannels.live]: (payload: VoiceLiveRequest) => service.live(payload),
    [voiceChannels.preview]: (payload: VoicePreviewRequest) => service.preview(payload),
    [voiceChannels.cancel]: (payload) => service.cancel(payload?.requestId),
    [voiceChannels.chooseProject]: async () => {
      const result = await dialog.showOpenDialog({ title: text("选择要讨论的项目", "Select a project to discuss"), properties: ["openDirectory"] });
      return result.canceled || !result.filePaths[0] ? null : service.create(undefined, result.filePaths[0]);
    },
    [voiceChannels.localHealth]: () => local.health(),
    [voiceChannels.qwenRuntimeStatus]: () => managedQwen().status(),
    [voiceChannels.qwenRuntimeMode]: (payload) => managedQwen().selectMode(payload?.mode),
    [voiceChannels.qwenRuntimePort]: (payload) => managedQwen().setPort(payload?.mode, payload?.port),
    [voiceChannels.qwenRuntimeInstall]: () => managedQwen().install(),
    [voiceChannels.qwenRuntimeCancel]: () => { managedQwen().cancelInstall(); return managedQwen().status(); },
    [voiceChannels.qwenRuntimeRestart]: () => managedQwen().restart(),
    [voiceChannels.localStackStatus]: () => managedStack().status(),
    [voiceChannels.localStackInstall]: (payload) => managedStack().install(payload?.includeModel),
    [voiceChannels.localStackCancel]: () => { managedStack().cancelInstall(); return managedStack().status(); },
    [voiceChannels.localVoices]: async (payload) => {
      const voices = await local.voices();
      // The existing sidebar renders the presets itself and uses this response for its imports group.
      return payload?.includePresets === true ? voices : voices.filter(({ id }) => id.startsWith("custom_"));
    },
    [voiceChannels.localImportVoice]: async (payload: LocalVoiceImportRequest) => {
      if (typeof payload?.label !== "string" || typeof payload?.sourceText !== "string") throw new Error(text("请填写音色名称和录音文字。", "Enter a voice name and the recording transcript."));
      const choice = await dialog.showOpenDialog({ title: text("选择自定义音色录音", "Select a custom voice recording"), properties: ["openFile"], filters: [{ name: text("WAV 录音", "WAV recording"), extensions: ["wav"] }] });
      const path = choice.filePaths[0];
      if (choice.canceled || !path) return null;
      if ((await stat(path)).size > 20 * 1024 * 1024) throw new Error(text("录音不能超过 20 MB。", "Recordings must be 20 MB or smaller."));
      return withLocalVoice(async () => local.importVoice(payload.label, payload.sourceText, await readFile(path)));
    },
    [voiceChannels.localPrepare]: (payload: LocalVoicePrepareRequest) => withLocalVoice(() => local.prepare(payload)),
    [voiceChannels.localCancel]: async (payload) => {
      const id = payload?.requestId;
      const runId = typeof id === "string" ? localRunIds.get(id) : undefined;
      const result = await local.cancel(id);
      if (runId && localRunIds.get(id) === runId) releaseLocal(id);
      return result;
    },
    [voiceChannels.localAgentText]: async (payload: LocalAgentTextRequest) => {
      const projectPath = typeof payload?.discussionId === "string" && payload.backend === "claude" && payload.kind === "chat"
        ? await service.ensureLocalProject(payload.discussionId, cleanMessages(payload.messages)) : payload.projectPath;
      const result = await local.agentText({ ...payload, projectPath, context: projectPath ? { ...payload.context, mode: "work", projectPath } : payload.context });
      return { ...result, projectPath };
    },
    [voiceChannels.localAgentWarmup]: (payload) => local.warmupOllama(payload),
    [voiceChannels.localLiveKitToken]: async (payload) => {
      // A deployed local voice starts LiveKit and the recognition agent on the first call.
      const connection = await (options.localStack ?? voiceModule?.localStack)?.ensureCall(language());
      return createLocalLiveKitToken(payload, { ...connection, agentName: options.localVoiceAgentName, language: language() });
    },
    [voiceChannels.localSpeakerStatus]: () => speakerProfile.status(),
    [voiceChannels.localSpeakerControl]: (payload) => {
      if (!["enable", "disable", "delete"].includes(payload?.action)) throw new Error(text("无效的声纹操作。", "Invalid speaker profile action."));
      return speakerProfile.control(payload.action);
    },
  };
  if (featureSettings) Object.assign(handlers, {
    [voiceFeatureChannels.get]: () => featureSettings.get(),
    [voiceFeatureChannels.set]: (payload: unknown) => featureSettings.set(payload),
    [voiceFeatureChannels.migrateLegacyToggle]: (payload: unknown) => featureSettings.migrateLegacyToggle(payload),
  });
  if (runtimeResolver || installer) {
    const operate = async <T>(run: (runtime: NonNullable<typeof installer>, signal?: AbortSignal) => Promise<T>): Promise<T> => {
      await voiceModule?.runtimeReady;
      const readyInstaller = installer ?? voiceModule?.runtimeInstaller;
      if (!readyInstaller) throw new Error("此版本缺少受信任的语音运行时发布清单。");
      try { return await run(readyInstaller, voiceModule?.signal); }
      finally { await voiceModule?.refreshRuntimeStatus().catch(() => undefined); }
    };
    Object.assign(handlers, {
      [voiceRuntimeChannels.status]: async () => voiceModule?.refreshRuntimeStatus() ?? installer?.status() ?? (await runtimeResolver!.resolve()).status,
      [voiceRuntimeChannels.install]: (payload: { preferMirror?: unknown } | undefined) => operate((runtime, signal) =>
        runtime.install({ signal, ...(typeof payload?.preferMirror === "boolean" && { preferMirror: payload.preferMirror }) })),
      [voiceRuntimeChannels.importPackage]: async (payload: { localPath?: unknown } | undefined) => {
        // The runtime panel can also supply the path from its own file picker.
        let localPath = typeof payload?.localPath === "string" ? payload.localPath : undefined;
        if (!localPath) {
          const result = await dialog.showOpenDialog({ title: "选择语音运行时安装包", properties: ["openFile"],
            filters: [{ name: "语音运行时安装包 (.tar.gz, .dmg)", extensions: ["gz", "dmg"] }],
          });
          if (result.canceled || !result.filePaths[0]) return null;
          localPath = result.filePaths[0];
        }
        if (!isAbsolute(localPath) || !/\.(?:tar\.gz|dmg)$/iu.test(localPath)) throw new Error("请选择 .tar.gz 或 .dmg 语音运行时安装包。");
        return operate((runtime, signal) => runtime.install({ localPath, signal }));
      },
      [voiceRuntimeChannels.rollback]: () => operate((runtime, signal) => runtime.rollback(signal)),
      [voiceRuntimeChannels.uninstall]: () => operate((runtime, signal) => runtime.uninstallRuntime(signal)),
      [voiceRuntimeChannels.clearModelCaches]: () => operate((runtime, signal) => runtime.clearModelCaches(signal)),
    });
  }
  if (actionBroker) Object.assign(handlers, {
    [voiceActionChannels.listProposals]: () => actionBroker.listProposals(),
    [voiceActionChannels.approve]: (payload: unknown) => actionBroker.decide(payload, true),
    [voiceActionChannels.decline]: (payload: unknown) => actionBroker.decide(payload, false),
  });
  if (companion) Object.assign(handlers, {
    [voiceCompanionChannels.getState]: () => companion.getState(),
    [voiceCompanionChannels.open]: (payload: { mode?: unknown; startCall?: unknown } | undefined) => companion.open({
      mode: parseVoiceCompanionWindowMode(payload?.mode),
      startCall: payload?.startCall === true,
    }),
    [voiceCompanionChannels.close]: () => companion.close(),
    [voiceCompanionChannels.toggle]: () => companion.toggle(),
    [voiceCompanionChannels.setMode]: (payload: { mode?: unknown } | undefined) => {
      const mode = parseVoiceCompanionWindowMode(payload?.mode);
      if (!mode) throw new Error(text("无效的悬浮窗模式。", "Invalid companion window mode."));
      return companion.setMode(mode);
    },
    [voiceCompanionChannels.setAlwaysOnTop]: (payload: { alwaysOnTop?: unknown } | undefined) =>
      companion.setAlwaysOnTop(payload?.alwaysOnTop !== false),
    [voiceCompanionChannels.setCallActive]: (payload: { active?: unknown } | undefined) =>
      companion.setCallActive(payload?.active === true),
    [voiceCompanionChannels.updateFocus]: (payload: unknown) => companion.setFocus(parseVoiceCompanionFocus(payload)),
    [voiceCompanionChannels.openSettings]: () => { companion.requestOpenSettings(); return { ok: true }; },
  });
  if (gemini) Object.assign(handlers, {
    [voiceGeminiChannels.start]: async (payload: { discussionId?: unknown; id?: unknown } | undefined, sender: WebContents, event: IpcMainInvokeEvent) => {
      const { port1, port2 } = new MessageChannelMain();
      let sessionId: string | undefined;
      const frame = event.senderFrame;
      const stillTrusted = () => !sender.isDestroyed() && frame === sender.mainFrame && isTrusted(event);
      const transfer = (id: string) => {
        if (!stillTrusted()) throw new Error("Voice IPC is unavailable to this frame");
        sender.postMessage(voiceGeminiChannels.port, { sessionId: id }, [port2]);
        sessionId = id;
      };
      try {
        const session = await gemini.start(sender, port1, payload?.discussionId ?? payload?.id, (liveEvent) => {
          if (stillTrusted()) sender.send(voiceGeminiChannels.event, liveEvent);
        }, transfer);
        return session;
      } catch (error) {
        if (sessionId) gemini.stop(sender.id, sessionId);
        port1.close();
        port2.close();
        throw error;
      }
    },
    [voiceGeminiChannels.stop]: (payload: { sessionId?: unknown } | undefined, sender: WebContents) => gemini.stop(sender.id, payload?.sessionId),
    [voiceGeminiChannels.sendText]: (payload: { sessionId?: unknown; text?: unknown } | undefined, sender: WebContents) =>
      gemini.sendText(sender.id, payload?.sessionId, payload?.text),
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, payload: any) => {
      // Only the app's top-level renderer has access to credentials/project reads.
      if (!isTrusted(event)) {
        throw new Error("Voice IPC is unavailable to this frame");
      }
      if (voiceModule?.runtimeReady && (channel.startsWith("voice:local-") || channel.startsWith("voice:qwen-") || channel === voiceGeminiChannels.start)) {
        await voiceModule.runtimeReady;
        if (voiceModule.signal.aborted || event.sender.isDestroyed() || !isTrusted(event)) throw new Error("Voice IPC is unavailable to this frame");
      }
      if (channel === voiceChannels.live || channel === voiceChannels.preview) {
        if (typeof payload?.requestId !== "string" || owners.has(payload.requestId)) throw new Error("语音连接编号无效。");
        owners.set(payload.requestId, event.sender);
        const requestId = payload.requestId;
        watchDestroyed(`live:${requestId}`, event.sender, () => { owners.delete(requestId); void service.endLive(requestId).catch(() => undefined); });
      }
      const tracksProgress = channel === voiceChannels.chat || channel === voiceChannels.localAgentText;
      if (tracksProgress && typeof payload?.requestId === "string") progressOwners.set(payload.requestId, event.sender);
      try { return await handler(payload, event.sender, event); }
      catch (error) {
        if (channel === voiceChannels.live || channel === voiceChannels.preview) {
          owners.delete(payload?.requestId);
          unwatch.get(`live:${payload?.requestId}`)?.();
        }
        throw error;
      } finally {
        if (tracksProgress) progressOwners.delete(payload?.requestId);
      }
    });
  }
  const startLocalRun = (event: Electron.IpcMainEvent, payload: LocalVoiceRunRequest): void => {
    if (!isTrusted(event)) return;
    const id = payload?.requestId;
    if (typeof id !== "string" || !id || localOwners.has(id)) {
      event.sender.send(localVoiceEventChannel, { requestId: typeof id === "string" ? id : "invalid", type: "error", message: "本地语音请求编号无效。" } satisfies LocalVoiceEvent);
      return;
    }
    localOwners.set(id, event.sender);
    const runId = Symbol(id);
    localRunIds.set(id, runId);
    watchDestroyed(`local:${id}`, event.sender, () => {
      if (localRunIds.get(id) !== runId) return;
      releaseLocal(id);
      void local.cancel(id).catch(() => undefined);
    });
    const run = async () => {
      if (voiceModule?.runtimeReady) {
        await voiceModule.runtimeReady;
        if (voiceModule.signal.aborted || localRunIds.get(id) !== runId || event.sender.isDestroyed() || !isTrusted(event)) return;
      }
      await withLocalVoice(async () => {
        if (localRunIds.get(id) === runId && !event.sender.isDestroyed()) await local.run(payload);
      });
    };
    void run().catch((error) => {
      // Runtime failures are emitted by LocalVoiceBridge. Validation failures
      // happen before it owns the request, so surface those here.
      if (localRunIds.get(id) !== runId) return;
      const owner = localOwners.get(id);
      if (owner && !owner.isDestroyed()) {
        owner.send(localVoiceEventChannel, {
          requestId: id,
          type: "error",
          message: error instanceof Error ? error.message : "本地语音失败。",
        } satisfies LocalVoiceEvent);
      }
    }).finally(() => { if (localRunIds.get(id) === runId) releaseLocal(id); });
  };
  const handleCompanionMoveBy = (event: Electron.IpcMainEvent, payload: { dx?: unknown; dy?: unknown } | undefined): void => {
    if (!companion || !isTrusted(event)) return;
    const dx = typeof payload?.dx === "number" ? payload.dx : Number.NaN;
    const dy = typeof payload?.dy === "number" ? payload.dy : Number.NaN;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    companion.moveBy(dx, dy);
  };
  ipcMain.on(voiceChannels.localRun, startLocalRun);
  if (companion) ipcMain.on(voiceCompanionChannels.moveBy, handleCompanionMoveBy);
  return () => {
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    ipcMain.removeListener(voiceChannels.localRun, startLocalRun);
    if (companion) ipcMain.removeListener(voiceCompanionChannels.moveBy, handleCompanionMoveBy);
    service.off("live", forward); service.off("progress", forwardProgress); owners.clear(); progressOwners.clear();
    local.off("progress", forwardProgress);
    local.off("event", forwardLocal); localOwners.clear(); localRunIds.clear();
    for (const stopWatching of [...unwatch.values()]) stopWatching();
    featureSettings?.off("change", settingsChanged);
    stopProposals?.();
    if (!voiceModule) {
      local.dispose();
      options.qwenRuntime?.dispose();
      options.localStack?.dispose();
      service.dispose();
    }
  };
}
