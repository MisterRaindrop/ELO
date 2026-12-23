import {
  prReviewChannels,
  type HumanEditedRange,
  type PrWatchUpsertInput,
  type ReviewGuideRequest,
} from "../../shared/pr-review";
import type { LineAttributionService, PrWatchService, ReviewGuideService } from "../pr-review";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface PrReviewIpcServices {
  attribution: Pick<
    LineAttributionService,
    "getRepoSnapshot" | "getFileAttribution" | "recordHumanEdit" | "clearFile"
  >;
  reviewGuide: Pick<ReviewGuideService, "generate" | "getLatest">;
  prWatch: Pick<PrWatchService, "list" | "upsert" | "remove" | "pollWatch">;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid PR review IPC request");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

function parseEditedRanges(value: unknown): HumanEditedRange[] {
  if (!Array.isArray(value)) throw new Error("Invalid editedRanges");
  return value.slice(0, 500).map((item) => {
    const rec = asObject(item);
    const startLine = rec.startLine;
    const endLine = rec.endLine;
    const lineDelta = rec.lineDelta;
    if (
      typeof startLine !== "number"
      || typeof endLine !== "number"
      || !Number.isSafeInteger(startLine)
      || !Number.isSafeInteger(endLine)
      || startLine < 1
      || endLine < startLine
    ) {
      throw new Error("Invalid line range");
    }
    return {
      startLine,
      endLine,
      ...(typeof lineDelta === "number" && Number.isSafeInteger(lineDelta) ? { lineDelta } : {}),
    };
  });
}

export function registerPrReviewIpc(handle: Handle, services: PrReviewIpcServices | undefined): void {
  if (!services) return;

  handle(prReviewChannels.attributionRepoGet, (_event, value) => {
    const input = asObject(value);
    return services.attribution.getRepoSnapshot(
      requireText(input.hostId, "hostId"),
      requireText(input.repositoryPath, "repositoryPath"),
    );
  });

  handle(prReviewChannels.attributionFileGet, (_event, value) => {
    const input = asObject(value);
    return services.attribution.getFileAttribution(
      requireText(input.hostId, "hostId"),
      requireText(input.repositoryPath, "repositoryPath"),
      requireText(input.relativePath, "relativePath"),
    );
  });

  handle(prReviewChannels.attributionRecordHuman, (_event, value) => {
    const input = asObject(value);
    return services.attribution.recordHumanEdit(
      requireText(input.hostId, "hostId"),
      requireText(input.repositoryPath, "repositoryPath"),
      requireText(input.relativePath, "relativePath"),
      parseEditedRanges(input.editedRanges),
    );
  });

  handle(prReviewChannels.attributionClearFile, (_event, value) => {
    const input = asObject(value);
    return services.attribution.clearFile(
      requireText(input.hostId, "hostId"),
      requireText(input.repositoryPath, "repositoryPath"),
      requireText(input.relativePath, "relativePath"),
    );
  });

  handle(prReviewChannels.reviewGuideGenerate, (_event, value) => {
    const input = asObject(value);
    const request: ReviewGuideRequest = {
      hostId: requireText(input.hostId, "hostId"),
      repositoryPath: requireText(input.repositoryPath, "repositoryPath"),
      ...(typeof input.baseRef === "string" && input.baseRef.trim() ? { baseRef: input.baseRef.trim() } : {}),
      ...(input.forceRefresh === true ? { forceRefresh: true } : {}),
    };
    return services.reviewGuide.generate(request);
  });

  handle(prReviewChannels.reviewGuideGet, (_event, value) => {
    const input = asObject(value);
    return services.reviewGuide.getLatest(
      requireText(input.hostId, "hostId"),
      requireText(input.repositoryPath, "repositoryPath"),
      typeof input.baseRef === "string" && input.baseRef.trim() ? input.baseRef.trim() : undefined,
    );
  });

  handle(prReviewChannels.prWatchList, (_event, value) => {
    if (!value || typeof value !== "object") return services.prWatch.list();
    const input = value as Record<string, unknown>;
    return services.prWatch.list({
      ...(typeof input.hostId === "string" && input.hostId.trim() ? { hostId: input.hostId.trim() } : {}),
      ...(typeof input.repositoryPath === "string" && input.repositoryPath.trim()
        ? { repositoryPath: input.repositoryPath.trim() }
        : {}),
    });
  });

  handle(prReviewChannels.prWatchUpsert, (_event, value) => {
    const input = asObject(value);
    const forge = input.forge === "gitlab" ? "gitlab" : "github";
    const upsertInput: PrWatchUpsertInput = {
      hostId: requireText(input.hostId, "hostId"),
      repositoryPath: requireText(input.repositoryPath, "repositoryPath"),
      forge,
      prUrl: requireText(input.prUrl, "prUrl"),
      ...(typeof input.prNumber === "number" && Number.isSafeInteger(input.prNumber) ? { prNumber: input.prNumber } : {}),
      ...(typeof input.prTitle === "string" ? { prTitle: input.prTitle } : {}),
      ...(typeof input.branch === "string" ? { branch: input.branch } : {}),
      ...(typeof input.sessionId === "string" && input.sessionId.trim() ? { sessionId: input.sessionId.trim() } : {}),
      ...(typeof input.chatId === "string" && input.chatId.trim() ? { chatId: input.chatId.trim() } : {}),
      ...(input.mode === "notify" || input.mode === "fill" || input.mode === "auto-send" ? { mode: input.mode } : {}),
      ...(Array.isArray(input.triggers) ? { triggers: input.triggers as PrWatchUpsertInput["triggers"] } : {}),
      ...(typeof input.pollIntervalMs === "number" && Number.isFinite(input.pollIntervalMs)
        ? { pollIntervalMs: input.pollIntervalMs }
        : {}),
      ...(typeof input.maxAutoRuns === "number" && Number.isFinite(input.maxAutoRuns)
        ? { maxAutoRuns: input.maxAutoRuns }
        : {}),
      ...(typeof input.cooldownMs === "number" && Number.isFinite(input.cooldownMs)
        ? { cooldownMs: input.cooldownMs }
        : {}),
      ...(typeof input.active === "boolean" ? { active: input.active } : {}),
    };
    return services.prWatch.upsert(upsertInput);
  });

  handle(prReviewChannels.prWatchRemove, (_event, value) => {
    const input = asObject(value);
    return { removed: services.prWatch.remove(requireText(input.watchId, "watchId")) };
  });

  handle(prReviewChannels.prWatchPollNow, (_event, value) => {
    const input = asObject(value);
    return services.prWatch.pollWatch(requireText(input.watchId, "watchId"));
  });
}
