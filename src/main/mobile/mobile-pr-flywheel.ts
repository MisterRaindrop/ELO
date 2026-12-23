import { z } from "zod";
import { hasUnsafeText } from "../../shared/bot-text-scan";
import { isAbsoluteGitPath } from "../workbench/git-path";
import type { PrWatchForge, PrWatchMode, PrWatchRecord } from "../../shared/pr-review";
import { createMobileTextRedactor } from "./mobile-credential-text";

export interface MobilePrWatchRecord {
  id: string;
  hostId: string;
  repositoryPath: string;
  prNumber: number | null;
  branch: string | null;
  forge: PrWatchForge;
  mode: PrWatchMode;
  enabled: boolean;
  lastStatus: string | null;
  lastCheckedAt: string | null;
  updatedAt: string;
}

export interface MobilePrDistillResult {
  ok: boolean;
  createdCount: number;
  titles: string[];
  message: string | null;
}

const nonBlank = (value: string) => value.trim().length > 0 && !hasUnsafeText(value);
const targetText = z.string().max(4096).refine(nonBlank);
const identifier = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/u);
const repositoryPath = targetText.refine((path) =>
  isAbsoluteGitPath(path) && !path.split(/[\\/]/u).includes(".."));
const prNumber = z.number().int().positive();
const upsertWatchInput = z.strictObject({
  hostId: identifier,
  repositoryPath,
  prNumber,
  branch: targetText,
  forge: z.enum(["github", "gitlab"]),
  mode: z.enum(["notify", "fill", "auto-send"]),
  enabled: z.boolean().optional(),
});
const removeWatchInput = z.strictObject({ id: identifier });
const setWatchEnabledInput = z.strictObject({ id: identifier, enabled: z.boolean() });
const writeWatchInput = z.union([upsertWatchInput, setWatchEnabledInput]);
const distillPrInput = z.strictObject({
  hostId: identifier.optional(),
  repositoryPath,
  prNumber,
  title: z.string().max(300).optional(),
  summary: z.string().max(4000).optional(),
});

type MaybePromise<T> = T | Promise<T>;
type Redact = ReturnType<typeof createMobileTextRedactor>;

export interface MobilePrFlywheelDependencies {
  listWatches(): MaybePromise<readonly PrWatchRecord[]>;
  /** Resolves the PR URL for this repository before calling PrWatchService.upsert. */
  upsertWatch(input: z.infer<typeof upsertWatchInput>): MaybePromise<PrWatchRecord>;
  setWatchEnabled(input: z.infer<typeof setWatchEnabledInput>): MaybePromise<PrWatchRecord>;
  removeWatch(id: string): MaybePromise<boolean | void>;
  /** Resolves the review context and summarizes the resulting knowledge drafts. */
  distillPr(input: z.infer<typeof distillPrInput>, redact: Redact): MaybePromise<MobilePrDistillResult>;
  getProviderSecrets?(): MaybePromise<readonly string[]>;
}

function publicWatch(watch: PrWatchRecord, redact: Redact): MobilePrWatchRecord {
  const { target } = watch;
  const lastStatus = watch.lastError ? "error" : watch.stoppedReason ?? watch.events.at(-1)?.kind;
  return {
    id: redact(watch.id),
    hostId: redact(target.hostId),
    repositoryPath: redact(target.repositoryPath),
    prNumber: target.prNumber ?? null,
    branch: target.branch === undefined ? null : redact(target.branch),
    forge: target.forge,
    mode: watch.mode,
    enabled: watch.active,
    lastStatus: lastStatus === undefined ? null : redact(lastStatus),
    lastCheckedAt: watch.lastPollAt === undefined ? null : redact(watch.lastPollAt),
    updatedAt: redact(watch.updatedAt),
  };
}

export function createMobilePrFlywheelHandlers(deps: MobilePrFlywheelDependencies) {
  const getRedactor = async () => createMobileTextRedactor(await deps.getProviderSecrets?.());

  async function listWatches(): Promise<{ watches: MobilePrWatchRecord[] }> {
    try {
      const redact = await getRedactor();
      const watches = await deps.listWatches();
      return { watches: watches.map((watch) => publicWatch(watch, redact)) };
    } catch {
      throw new Error("Could not list PR watches on the Mac.");
    }
  }

  async function upsertWatch(input: unknown): Promise<{ ok: true; watch: MobilePrWatchRecord }> {
    const request = writeWatchInput.safeParse(input);
    if (!request.success) throw new Error("Invalid PR watch request.");

    try {
      const redact = await getRedactor();
      const target = request.data;
      if (Object.values(target).some((value) => typeof value === "string" && redact(value) !== value)) {
        throw new Error("PR watch input contains credentials.");
      }
      const watch = "id" in target ? await deps.setWatchEnabled(target) : await deps.upsertWatch(target);
      return { ok: true, watch: publicWatch(watch, redact) };
    } catch {
      throw new Error("Could not save the PR watch on the Mac.");
    }
  }

  async function removeWatch(input: unknown): Promise<{ ok: true; id: string }> {
    const request = removeWatchInput.safeParse(input);
    if (!request.success) throw new Error("Invalid PR watch removal request.");
    const { id } = request.data;

    try {
      if ((await getRedactor())(id) !== id) throw new Error("Invalid PR watch ID.");
      await deps.removeWatch(id);
    } catch {
      throw new Error("Could not remove the PR watch on the Mac.");
    }
    return { ok: true, id };
  }

  async function distillPr(input: unknown): Promise<MobilePrDistillResult> {
    const request = distillPrInput.safeParse(input);
    if (!request.success) throw new Error("Invalid PR distillation request.");

    try {
      const redact = await getRedactor();
      const { hostId, repositoryPath, prNumber, title, summary } = request.data;
      if (redact(repositoryPath) !== repositoryPath || (hostId && redact(hostId) !== hostId)) {
        throw new Error("PR distillation target contains credentials.");
      }
      const { ok, createdCount, titles, message } = await deps.distillPr({
        hostId, repositoryPath, prNumber,
        title: title === undefined ? undefined : redact(title),
        summary: summary === undefined ? undefined : redact(summary.replace(/\r\n?/gu, "\n")),
      }, redact);
      return { ok, createdCount, titles: titles.map(redact), message: message === null ? null : redact(message) };
    } catch {
      return { ok: false, createdCount: 0, titles: [], message: "Could not distill the PR on the Mac." };
    }
  }

  return { listWatches, upsertWatch, removeWatch, distillPr };
}
