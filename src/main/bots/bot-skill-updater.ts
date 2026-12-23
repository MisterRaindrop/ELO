import { join } from "node:path";
import type {
  BotSkillBackupAndUpdateInput, BotSkillIgnoreConflictInput, BotSkillUpdateConflict, BotSkillUpdateSnapshot,
} from "../../shared/bot-skill-updates";
import {
  BotSkillStore, SKILL_ORIGIN_FILE, SkillVersionConflict, assertOptionalRegularFile, isSkillName,
  lstatIfPresent, normalizeSkillText, readRegularFile, replaceSkillFileAtomically, sha256Bytes, sha256Text,
  writeSkillFileAtomically, type BotSkillOrigin,
} from "./bot-skills";
import { BOT_TEMPLATE_SKILL_TEXT } from "./bot-template-skills";

type Bot = { id: string; name: string; templateId?: string };
type BundledSkill = { text: string; sha256: string };
type SkillOnDisk = { bytes: Buffer; sha256: string; updatedAt: string; origin: BotSkillOrigin | null | undefined };
type SkillTarget = { bot: Bot; name: string; bundled: BundledSkill };

const SHA256 = /^[a-f0-9]{64}$/u;

// Normalized copies shipped through v0.15.0, before origin markers. Keep these
// hashes fixed when editing the currently bundled templates.
const LEGACY_NORMALIZED_HASHES: Readonly<Record<string, readonly string[]>> = {
  "bug-reproduction": ["11cbbe76bbdcdecce4f9ade8a8fa304ca393838fd589b45fcb1c10258c134539"],
  "ci-failure-triage": ["5c2f5b956acc0d08810f0a64d8a0f7bbe6460867be78f0853f377c18b1d57840"],
  "dependency-upgrade": ["6134f72c38dbc7b793afe541e87f7e1ef489012aaaea744018fc7a9c422a758b"],
  "feedback-themes": ["c855e1aa5b16a1a64099cb30ccea3ab62d00b60f40eb06153e0df999bdcbe7dc"],
  "incident-timeline": ["12abc7c72286097e83f4e9f11d2457b7ea1909f1a096eaa7f7c41f41c02ca196"],
  "issue-triage": ["0898a68f7b3b1e47d716f4dfb04e552ea6dc15135cb6206317de4665da755b31"],
  "pr-review-checklist": ["98385dbb9528db86da71e96d1e952383c476daec8a45217d416fc1335a458cc0"],
  "release-notes-style": ["e6f0d89a85b032cee866071cd06773613bfeabeb3d13982b49c132bb5c1962bb"],
  "release-readiness": ["d16427fc06852c001f165a19398894285803319e015fc03aadf89520b0038237"],
  "security-checklist": ["ab0fd19f63df00b53bf098ac0103127083d90751ed25740334c558de5ea48ab9"],
  "spec-format": ["8d465af418aa77341bc33665ca5880df10bb98e2289e0bd1fe5d707536925971"],
  "status-brief": ["fcd3065d57073afa7ef5dd90d77853ce91d35cfa7639a701973ee5d07c68ae5c"],
  "workspace-hygiene": ["fa3a225563221f0a21504fbc2947dca0cbe2992edfdcf00f68ec55ae793cc884"],
};

function readOrigin(path: string, name: string): SkillOnDisk["origin"] {
  assertOptionalRegularFile(path);
  if (!lstatIfPresent(path)) return undefined;
  const { bytes } = readRegularFile(path);
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<BotSkillOrigin> | null;
    if (value?.version === 1 && value.source === "bot-template" && value.skillId === name &&
        typeof value.appVersion === "string" && typeof value.updatedAt === "string" &&
        (value.writtenSha256 === undefined || (typeof value.writtenSha256 === "string" && SHA256.test(value.writtenSha256))) &&
        (value.ignoredBundledSha256 === undefined || (typeof value.ignoredBundledSha256 === "string" && SHA256.test(value.ignoredBundledSha256)))) {
      return value as BotSkillOrigin;
    }
  } catch { /* A malformed marker cannot establish provenance. */ }
  return null;
}

export class BotSkillUpdater {
  private readonly bundled = new Map<string, BundledSkill>();
  private readonly listeners = new Set<(snapshot: BotSkillUpdateSnapshot) => void>();
  private snapshot: BotSkillUpdateSnapshot = { autoUpdatedCount: 0, conflicts: [] };

  constructor(private readonly deps: {
    store: BotSkillStore;
    listBots: () => Bot[];
    appVersion: string;
    templateTexts?: Readonly<Record<string, string>>;
    legacyNormalizedHashes?: Readonly<Record<string, readonly string[]>>;
    now?: () => Date;
    /** Optional test hook invoked right before swapping SKILL.md on disk. */
    beforeReplace?: (target: { botId: string; skillName: string }) => void;
  }) {
    for (const [name, raw] of Object.entries(deps.templateTexts ?? BOT_TEMPLATE_SKILL_TEXT)) {
      if (!isSkillName(name)) continue;
      const text = normalizeSkillText(name, raw);
      this.bundled.set(name, { text, sha256: sha256Text(text) });
    }
  }

  getState(): BotSkillUpdateSnapshot {
    return this.snapshot;
  }

  onChange(listener: (snapshot: BotSkillUpdateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  scan(): BotSkillUpdateSnapshot {
    const checkedAt = this.now();
    const conflicts: BotSkillUpdateConflict[] = [];
    let autoUpdatedCount = 0;
    for (const bot of this.deps.listBots()) {
      for (const name of this.deps.store.skillDirectoryNames(bot.id).sort()) {
        const bundled = this.bundled.get(name);
        if (!bundled) continue;
        const target = { bot, name, bundled };
        const disk = this.tryRead(target);
        if (!disk) continue;
        try {
          if (disk.sha256 === bundled.sha256) {
            if (disk.origin?.writtenSha256 !== bundled.sha256 || disk.origin.ignoredBundledSha256) {
              this.writeOrigin(target, disk.sha256, this.origin(target, checkedAt, bundled.sha256));
            }
            continue;
          }
          if (disk.origin?.ignoredBundledSha256 === bundled.sha256) continue;
          if (this.isUnmodified(target, disk)) {
            this.replaceSkill(target, disk.sha256);
            autoUpdatedCount += 1;
            this.writeOrigin(target, bundled.sha256, this.origin(target, checkedAt, bundled.sha256));
            continue;
          }
          conflicts.push(this.conflict(target, disk));
        } catch (error) {
          if (!(error instanceof SkillVersionConflict)) console.warn("Unable to reconcile bundled Bot skill", bot.id, name, error);
          const latest = this.tryRead(target);
          if (latest && latest.sha256 !== bundled.sha256 && latest.origin?.ignoredBundledSha256 !== bundled.sha256) {
            conflicts.push(this.conflict(target, latest));
          }
        }
      }
    }
    this.snapshot = { checkedAt, autoUpdatedCount, conflicts };
    for (const listener of this.listeners) listener(this.snapshot);
    return this.snapshot;
  }

  /** Re-evaluates conflicts for one Bot after an interactive edit, rename, or delete without auto-mutating skills. */
  refreshBot(botId: string): BotSkillUpdateSnapshot {
    const checkedAt = this.now();
    const conflicts = this.snapshot.conflicts.filter((conflict) => conflict.botId !== botId);
    const bot = this.deps.listBots().find((candidate) => candidate.id === botId);
    if (bot) {
      for (const name of this.deps.store.skillDirectoryNames(bot.id).sort()) {
        const bundled = this.bundled.get(name);
        if (!bundled) continue;
        const target = { bot, name, bundled };
        const disk = this.tryRead(target);
        if (!disk) continue;
        if (disk.sha256 === bundled.sha256) continue;
        if (disk.origin?.ignoredBundledSha256 === bundled.sha256) continue;
        if (this.isUnmodified(target, disk)) continue;
        conflicts.push(this.conflict(target, disk));
      }
    }
    this.snapshot = { ...this.snapshot, checkedAt, conflicts };
    for (const listener of this.listeners) listener(this.snapshot);
    return this.snapshot;
  }

  backupAndUpdate(input: BotSkillBackupAndUpdateInput): BotSkillUpdateSnapshot {
    const target = this.target(input.botId, input.skillName);
    const disk = this.read(target);
    if (disk.sha256 !== input.expectedCurrentSha256) throw new SkillVersionConflict();
    if (disk.sha256 === target.bundled.sha256) return this.scan();

    const updatedAt = this.now();
    const directory = this.directory(target);
    const backupName = `SKILL.md.bak.${updatedAt.replace(/:/gu, "-")}`;
    let backupPath = join(directory, backupName);
    for (let suffix = 1; lstatIfPresent(backupPath); suffix += 1) {
      backupPath = join(directory, `${backupName}.${suffix}`);
    }
    this.replaceSkill(target, disk.sha256, backupPath);
    this.writeOrigin(target, target.bundled.sha256, this.origin(target, updatedAt, target.bundled.sha256));
    return this.scan();
  }

  ignoreConflict(input: BotSkillIgnoreConflictInput): BotSkillUpdateSnapshot {
    const target = this.target(input.botId, input.skillName);
    if (target.bundled.sha256 !== input.bundledSha256) throw new Error("内置技能版本已变化，请刷新更新列表后再试");
    const disk = this.read(target);
    if (disk.sha256 !== target.bundled.sha256) {
      // Preserve the written baseline and leave legacy user bytes unclassified.
      const origin = disk.origin ?? this.origin(target, this.now());
      this.writeOrigin(target, disk.sha256, { ...origin, ignoredBundledSha256: input.bundledSha256 });
    }
    return this.scan();
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private target(botId: string, name: string): SkillTarget {
    const bot = this.deps.listBots().find((candidate) => candidate.id === botId);
    const bundled = this.bundled.get(name);
    if (!bot || !bundled) throw new Error("这个内置技能已经不在了");
    return { bot, name, bundled };
  }

  private directory({ bot, name }: SkillTarget): string {
    return this.deps.store.existingSkillDirectory(bot.id, name);
  }

  private read(target: SkillTarget): SkillOnDisk {
    const directory = this.directory(target);
    const { bytes, updatedAt } = readRegularFile(join(directory, "SKILL.md"));
    return { bytes, updatedAt, sha256: sha256Bytes(bytes), origin: readOrigin(join(directory, SKILL_ORIGIN_FILE), target.name) };
  }

  private tryRead(target: SkillTarget): SkillOnDisk | undefined {
    try { return this.read(target); } catch { return undefined; }
  }

  private verifyVersion(target: SkillTarget, expectedSha256: string): void {
    const directory = this.directory(target);
    const path = join(directory, "SKILL.md");
    assertOptionalRegularFile(join(directory, SKILL_ORIGIN_FILE));
    if (!lstatIfPresent(path) || sha256Bytes(readRegularFile(path).bytes) !== expectedSha256) throw new SkillVersionConflict();
  }

  private replaceSkill(target: SkillTarget, expectedSha256: string, backupPath?: string): void {
    replaceSkillFileAtomically(
      join(this.directory(target), "SKILL.md"),
      target.bundled.text,
      expectedSha256,
      () => this.verifyVersion(target, expectedSha256),
      {
        ...(backupPath ? { backupPath } : {}),
        ...(this.deps.beforeReplace
          ? { beforeSwap: () => this.deps.beforeReplace?.({ botId: target.bot.id, skillName: target.name }) }
          : {}),
      },
    );
  }

  private writeOrigin(target: SkillTarget, expectedSha256: string, origin: BotSkillOrigin): void {
    const path = join(this.directory(target), SKILL_ORIGIN_FILE);
    writeSkillFileAtomically(path, JSON.stringify(origin), () => this.verifyVersion(target, expectedSha256));
  }

  private origin(target: SkillTarget, updatedAt: string, writtenSha256?: string): BotSkillOrigin {
    return {
      version: 1, source: "bot-template", skillId: target.name, appVersion: this.deps.appVersion, updatedAt,
      ...(writtenSha256 === undefined ? {} : { writtenSha256 }),
    };
  }

  private isUnmodified({ name }: SkillTarget, disk: SkillOnDisk): boolean {
    if (disk.origin !== undefined) return disk.origin?.writtenSha256 === disk.sha256;
    const baselines = this.deps.legacyNormalizedHashes ?? LEGACY_NORMALIZED_HASHES;
    return Object.hasOwn(baselines, name) && baselines[name].includes(disk.sha256);
  }

  private conflict({ bot, name, bundled }: SkillTarget, disk: SkillOnDisk): BotSkillUpdateConflict {
    return {
      botId: bot.id, botName: bot.name, skillName: name, currentText: disk.bytes.toString("utf8"),
      currentSha256: disk.sha256, bundledText: bundled.text, bundledSha256: bundled.sha256, updatedAt: disk.updatedAt,
    };
  }
}
