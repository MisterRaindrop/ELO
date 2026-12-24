import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { defaultMcpTarget } from "./local-mcp-installer";
import { isIgnoredSkillPath } from "./skill-tree-filter";
import { preservedOwnership, receiptSchema, sameSource, type Receipt, type ReceiptEntry } from "./skill-receipt";
import type {
  LocalSkillAssetStatus, SkillPlacementStatus, SkillSyncState,
} from "../../shared/settings/agent-hub-channels";
import {
  computeSkillTreeDigest, isSkillSlug, isSkillTreePath, lstatIfPresent,
  managedSkillLimits, readSkillTree, type LocalSkillAsset, type SkillTree,
} from "./skill-catalog";
import { resolveMoshiPath } from "../moshi-home";

export interface LocalSkillInstallerOptions {
  homeDir?: string;
  pathEnv?: string;
  profile: string;
  writeEnabled?: boolean;
}

export interface LocalSkillActionResult {
  ok: boolean;
  message?: string;
  needsConfirmation?: boolean;
  confirmationReason?: "modified";
}

interface Placement {
  path: string;
  /** Located under its physical parent so a dotfile link cannot redirect a subsequent rename. */
  physicalPath?: string;
  info?: Stats;
  matchesManagedTree?: boolean;
}

interface Inspection {
  state: SkillSyncState;
  detail?: string;
  receipt?: ReceiptEntry;
  preexisting?: boolean;
  canonical: Placement;
  claude: Placement;
  agy: Placement;
  agyOk: boolean;
  canonicalOk: boolean;
  claudeOk: boolean;
}

interface Swap {
  placement: Placement;
  staging?: string;
}

export function inspectSkills(
  assets: readonly LocalSkillAsset[],
  options: LocalSkillInstallerOptions,
): Promise<LocalSkillAssetStatus[]> {
  return new LocalSkillInstaller(options).inspectSkills(assets);
}

export class LocalSkillInstaller {
  private readonly home: string;
  private readonly claudeRoot: string;
  private readonly agyRoot: string;
  private readonly receiptDirectory: string;

  constructor(private readonly options: LocalSkillInstallerOptions) {
    this.home = resolve(options.homeDir ?? homedir());
    this.agyRoot = join(this.home, ".gemini", "config", "skills");
    this.claudeRoot = join(this.home, ".claude", "skills");
    this.receiptDirectory = resolveMoshiPath(["hub-assets"], options.homeDir ? { homeDir: this.home } : {});
  }

  async inspectSkills(assets: readonly LocalSkillAsset[]): Promise<LocalSkillAssetStatus[]> {
    const receipt = await this.readReceipt(this.receiptDirectory).catch((error: unknown) => asError(error));
    const agyDetected = (await defaultMcpTarget("agy", this.options)).cliInstalled;
    return Promise.all(assets.map(async (asset) => {
      const status = {
        slug: asset.slug, name: asset.name, nameEn: asset.nameEn,
        description: asset.description, descriptionEn: asset.descriptionEn,
        source: asset.source, requiresTools: asset.requiresTools, remoteSupported: asset.remoteSupported,
        needsWritePermission: !!asset.requiresWrite && !this.options.writeEnabled,
        digest: asset.digest, scope: asset.scope, hostIds: asset.hostIds, upstream: asset.upstream,
        ...(asset.previewSnippet ? { previewSnippet: asset.previewSnippet } : {}),
        ...(asset.proposedBy ? { proposedBy: asset.proposedBy } : {}),
      };
      try {
        if (receipt instanceof Error) throw receipt;
        const inspection = await this.inspect(asset.slug, receipt, asset, agyDetected);
        const placements: SkillPlacementStatus[] = [
          { agent: "canonical", path: inspection.canonical.path, mode: "canonical", ok: inspection.canonicalOk },
          { agent: "claude", path: inspection.claude.path, mode: inspection.receipt?.placements.claude.mode ?? "symlink", ok: inspection.claudeOk },
        ];
        if (agyDetected || inspection.agy.info) placements.push({
          agent: "agy", path: inspection.agy.path, mode: inspection.receipt?.placements.agy?.mode ?? "symlink", ok: inspection.agyOk,
        });
        return {
          ...status, state: inspection.state, placements,
          ...(inspection.receipt ? { installedAt: inspection.receipt.installedAt } : {}),
          ...(inspection.detail ? { detail: inspection.detail } : {}),
        };
      } catch (error) {
        return { ...status, state: "conflict", detail: asError(error).message, placements: [] };
      }
    }));
  }

  async installSkill(asset: LocalSkillAsset, options: { force?: boolean } = {}): Promise<LocalSkillActionResult> {
    return this.mutate(async (receiptDirectory) => {
      const ledger = await this.readReceipt(receiptDirectory);
      const agyDetected = (await defaultMcpTarget("agy", this.options)).cliInstalled;
      let inspection = await this.inspect(asset.slug, ledger, asset, agyDetected);
      let rejection = this.rejectChange(inspection, options.force);
      if (rejection) return rejection;
      if (inspection.state === "installed" && !(inspection.preexisting && options.force)) return { ok: true };
      const files = snapshotFiles(asset);

      await mkdir(dirname(inspection.canonical.path), { recursive: true });
      await mkdir(this.claudeRoot, { recursive: true });
      const useAgy = agyDetected || !!inspection.receipt?.placements.agy;
      if (useAgy) await mkdir(this.agyRoot, { recursive: true });
      inspection = await this.inspect(asset.slug, ledger, asset, agyDetected);
      rejection = this.rejectChange(inspection, options.force);
      if (rejection) return rejection;
      const { canonical, claude, agy, preexisting } = inspection;
      if (!canonical.physicalPath || !claude.physicalPath || (useAgy && !agy.physicalPath)) throw new Error("Cannot resolve the skill placement folders");

      const profile = Object.hasOwn(ledger.profiles, this.options.profile) ? ledger.profiles[this.options.profile] : {};
      const save = (entry: ReceiptEntry) => this.writeReceipt(receiptDirectory, {
        schemaVersion: 1, profiles: { ...ledger.profiles, [this.options.profile]: { ...profile, [asset.slug]: entry } },
      });
      if (preexisting && !options.force) {
        // Record recognition only. Do not replace the user's tree, aliases or ignored files.
        const alias = async (placement: Placement): Promise<ReceiptEntry["placements"]["claude"]> =>
          placement.info?.isSymbolicLink()
            ? { mode: "symlink", path: placement.physicalPath!, linkTarget: await readlink(placement.path) }
            : { mode: "copy", path: placement.physicalPath! };
        await save({
          ownership: "preexisting", source: asset.source, contentDigest: asset.digest, installedAt: new Date().toISOString(),
          placements: { canonical: { mode: "canonical", path: canonical.physicalPath }, claude: await alias(claude), agy: useAgy ? await alias(agy) : undefined },
        });
        return { ok: true, message: "Preserved the existing skill. Force installation to transfer ownership." };
      }
      const id = randomUUID();
      const canonicalStaging = join(dirname(canonical.physicalPath), `.staging-${id}`);
      const agyStaging = useAgy && agy.physicalPath && join(dirname(agy.physicalPath), `.staging-${id}`);
      const claudeStaging = join(dirname(claude.physicalPath), `.staging-${id}`);
      try {
        await writeSkillTree(canonicalStaging, files);
        const claudeRecord = claude.matchesManagedTree
          ? { mode: "copy" as const, path: claude.physicalPath }
          : await this.stageAlias(claude.physicalPath, claudeStaging, canonical.path, asset.slug, files);
        const agyRecord = !agyStaging || !agy.physicalPath ? undefined : agy.matchesManagedTree
          ? { mode: "copy" as const, path: agy.physicalPath }
          : await this.stageAlias(agy.physicalPath, agyStaging, canonical.physicalPath, asset.slug, files, true);
        const entry: ReceiptEntry = {
          ownership: preexisting ? "adopted_with_consent" : inspection.receipt?.ownership ?? "created",
          source: asset.source, contentDigest: asset.digest, installedAt: new Date().toISOString(),
          placements: { canonical: { mode: "canonical", path: canonical.physicalPath }, claude: claudeRecord, agy: agyRecord },
        };
        const latest = await this.inspect(asset.slug, ledger, asset, agyDetected);
        const changedPlacement = (before: Placement, after: Placement) =>
          before.physicalPath !== after.physicalPath || before.matchesManagedTree !== after.matchesManagedTree ||
          before.info?.dev !== after.info?.dev || before.info?.ino !== after.info?.ino;
        if (latest.preexisting !== preexisting || changedPlacement(canonical, latest.canonical) ||
            changedPlacement(claude, latest.claude) || changedPlacement(agy, latest.agy)) {
          return { ok: false, message: "A skill destination changed while staging the installation" };
        }
        const changed = this.rejectChange(latest, options.force);
        if (changed) return changed;
        const swaps = [
          { placement: latest.canonical, staging: canonicalStaging },
          { placement: latest.claude, staging: claudeStaging },
          ...(agyStaging ? [{ placement: latest.agy, staging: agyStaging }] : []),
        ].filter(({ placement }) => !placement.matchesManagedTree);
        return await swapPlacements(swaps, async () => {
          if (await realpath(canonical.path) !== canonical.physicalPath ||
              (agyRecord && await realpath(agy.path) !== (agyRecord.mode === "symlink" ? canonical.physicalPath : agy.physicalPath)) ||
              await realpath(claude.path) !== (claudeRecord.mode === "symlink" ? canonical.physicalPath : claude.physicalPath)) {
            throw new Error("Skill placement does not resolve to the staged installation");
          }
          await save(entry);
        });
      } finally {
        await Promise.allSettled([removePath(canonicalStaging), removePath(claudeStaging), agyStaging && removePath(agyStaging)]);
      }
    });
  }

  async uninstallSkill(slug: string, options: { force?: boolean; managedOnly?: boolean } = {}): Promise<LocalSkillActionResult> {
    return this.mutate(async (receiptDirectory) => {
      const ledger = await this.readReceipt(receiptDirectory);
      const inspection = await this.inspect(slug, ledger);
      if (options.managedOnly && inspection.receipt?.source.kind !== "managed") return { ok: true };
      if (inspection.receipt && preservedOwnership(inspection.receipt.source.kind, inspection.receipt.ownership)) {
        delete ledger.profiles[this.options.profile][slug];
        await this.writeReceipt(receiptDirectory, ledger);
        return { ok: true, message: "Preserved the original skill directory." };
      }
      if (inspection.state === "conflict") return { ok: false, message: inspection.detail };
      if (!inspection.receipt || !inspection.canonical.info?.isDirectory()) {
        return { ok: false, message: "The registered skill directory is missing" };
      }
      const rejection = this.rejectChange(inspection, options.force);
      if (rejection) return rejection;

      const profile = { ...ledger.profiles[this.options.profile] };
      delete profile[slug];
      const next: Receipt = { schemaVersion: 1, profiles: { ...ledger.profiles, [this.options.profile]: profile } };
      // Take the verified alias out first so it never points to a backed-up or removed path.
      const placements = [inspection.agy, inspection.claude, inspection.canonical].filter((placement) => placement.info);
      return swapPlacements(placements.map((placement) => ({ placement })), () => this.writeReceipt(receiptDirectory, next));
    });
  }

  async syncAllEligible(assets: readonly LocalSkillAsset[]): Promise<Array<LocalSkillActionResult & { slug: string }>> {
    const results: Array<LocalSkillActionResult & { slug: string }> = [];
    const states = await this.inspectSkills(assets);
    for (const [index, asset] of assets.entries()) {
      const { state } = states[index];
      if (state === "not_installed" || state === "update_available") {
        results.push({ slug: asset.slug, ...await this.installSkill(asset) });
      }
    }
    return results;
  }

  private async inspect(slug: string, ledger: Receipt, asset?: LocalSkillAsset, agyDetected = false): Promise<Inspection> {
    if (!isSkillSlug(slug)) throw new Error(`Invalid skill slug: ${slug}`);
    const [canonical, claude, agy] = await Promise.all([
      locate(join(this.home, ".agents", "skills", slug)),
      locate(join(this.claudeRoot, slug)),
      locate(join(this.agyRoot, slug)),
    ]);
    const owners = Object.entries(ledger.profiles).filter(([, entries]) => Object.hasOwn(entries, slug));
    const owner = owners[0];
    const owned = owner?.[0] === this.options.profile;
    const receipt = owned ? owner[1][slug] : undefined;
    const result = { canonical, claude, agy, agyOk: false, receipt, canonicalOk: false, claudeOk: false };
    const conflict = (detail: string): Inspection => ({ ...result, state: "conflict", detail });
    if (owners.length > 1) return conflict("Multiple profiles claim this skill in the receipt");
    if (canonical.physicalPath && canonical.physicalPath === claude.physicalPath) {
      return conflict("The canonical and Claude skill destinations resolve to the same path");
    }
    if (agy.physicalPath && (agy.physicalPath === canonical.physicalPath || agy.physicalPath === claude.physicalPath)) {
      return conflict("The Antigravity skill destination overlaps another placement");
    }
    if (receipt && asset && !sameSource(asset.source, receipt.source)) return conflict("This slug belongs to a different skill in the receipt");
    if (!receipt || preservedOwnership(receipt.source.kind, receipt.ownership)) {
      if (!receipt && owner) return conflict("This skill is managed by the " + owner[0] + " profile");
      if (asset?.source.kind === "managed" && (receipt || canonical.info || claude.info || agy.info)) {
        let matches = !!(canonical.info || claude.info || agy.info);
        for (const placement of [canonical, claude, agy]) {
          if (!placement.info) continue;
          if (placement !== canonical && placement.info.isSymbolicLink() && canonical.info?.isDirectory() &&
              await realpath(placement.path) === canonical.physicalPath) continue;
          if (!placement.info.isDirectory()) return conflict("Unsafe unmanaged skill placement");
          if (await placementDigest(placement, true) !== asset.digest) matches = false;
        }
        return { ...result, preexisting: true, canonicalOk: matches && !!canonical.info,
          claudeOk: matches && !!claude.info, agyOk: matches && !!agy.info,
          state: matches ? (receipt ? "installed" : "not_installed") : "modified",
          detail: "This skill belongs to the user. Force installation to transfer ownership." };
      }
      if (canonical.info || claude.info || agy.info) return conflict("A skill already exists outside Moshi's receipt");
      return { ...result, state: "not_installed" };
    }
    if ((canonical.physicalPath && canonical.physicalPath !== receipt.placements.canonical.path) ||
        (claude.physicalPath && claude.physicalPath !== receipt.placements.claude.path)) {
      return conflict("A skill destination no longer matches the receipt");
    }
    if (canonical.info && !canonical.info.isDirectory()) return conflict("The registered canonical path is no longer a regular directory");

    const verified = async (placement: Placement) => {
      const managed = receipt.source.kind === "managed";
      const digest = await placementDigest(placement, managed);
      placement.matchesManagedTree = managed && !!asset && digest === asset.digest;
      return digest === receipt.contentDigest || placement.matchesManagedTree;
    };
    result.canonicalOk = await verified(canonical);
    for (const client of ["claude", "agy"] as const) {
      const alias = result[client];
      const recorded = receipt.placements[client];
      if (!recorded && alias.info) return conflict("A skill already exists outside Moshi's receipt");
      if (!recorded) continue; // Older receipts predate Antigravity.
      if (alias.physicalPath && alias.physicalPath !== recorded.path) return conflict("A skill destination no longer matches the receipt");
      if (!alias.info) continue;
      if (recorded.mode === "symlink") {
        if (!alias.info.isSymbolicLink() || await readlink(recorded.path) !== recorded.linkTarget ||
            (canonical.info && await realpath(recorded.path) !== canonical.physicalPath)) {
          return conflict("Skill link no longer matches the receipt");
        }
        result[`${client}Ok`] = result.canonicalOk;
      } else {
        if (!alias.info.isDirectory()) return conflict("The registered copy is no longer a regular directory");
        result[`${client}Ok`] = await verified(alias);
      }
    }
    if (!result.canonicalOk || !result.claudeOk || (receipt.placements.agy && !result.agyOk)) {
      return { ...result, state: "modified", detail: "A registered skill placement has changed or is missing" };
    }
    return { ...result, state: (agyDetected && !receipt.placements.agy) || (asset && asset.digest !== receipt.contentDigest) ? "update_available" : "installed" };
  }

  private rejectChange(inspection: Inspection, force?: boolean): LocalSkillActionResult | undefined {
    if (inspection.state === "conflict") return { ok: false, message: inspection.detail };
    if (inspection.state === "modified" && !force) {
      return { ok: false, message: inspection.detail, needsConfirmation: true, confirmationReason: "modified" };
    }
  }

  private async stageAlias(
    destination: string, staging: string, canonical: string, slug: string, files: SkillTree, absolute = false,
  ): Promise<ReceiptEntry["placements"]["claude"]> {
    const linkedParent = absolute || (await lstatIfPresent(dirname(this.claudeRoot)))?.isSymbolicLink() ||
      (await lstatIfPresent(this.claudeRoot))?.isSymbolicLink();
    const target = linkedParent ? canonical : join("..", "..", ".agents", "skills", slug);
    try {
      await symlink(target, staging, "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
      await writeSkillTree(staging, files);
      return { mode: "copy", path: destination };
    }
    return { mode: "symlink", path: destination, linkTarget: await readlink(staging) };
  }

  private async readReceipt(directory: string): Promise<Receipt> {
    const path = join(directory, "skills-receipt.json");
    const info = await lstatIfPresent(path);
    if (!info) return { schemaVersion: 1, profiles: {} };
    if (!info.isFile()) throw new Error("The skill receipt is not a regular file");
    return receiptSchema.parse(JSON.parse(await readFile(path, "utf8")));
  }

  private async writeReceipt(directory: string, receipt: Receipt): Promise<void> {
    const temporary = join(directory, `.skills-receipt-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, join(directory, "skills-receipt.json"));
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async mutate(operation: (receiptDirectory: string) => Promise<LocalSkillActionResult>): Promise<LocalSkillActionResult> {
    try {
      await mkdir(this.receiptDirectory, { recursive: true, mode: 0o700 });
      const directory = await realpath(this.receiptDirectory);
      const lock = join(directory, "skills-receipt.lock");
      // Both profiles share physical placements and one receipt, so the lock spans the whole change.
      await acquireLock(lock);
      let result: LocalSkillActionResult;
      let cleanupFailure: string | undefined;
      try {
        result = await operation(directory);
      } finally {
        await rmdir(lock).catch((error: unknown) => { cleanupFailure = asError(error).message; });
      }
      if (!cleanupFailure) return result;
      const message = [result.message, `Could not release the skill receipt lock: ${cleanupFailure}`].filter(Boolean).join("\n");
      return { ...result, message };
    } catch (error) {
      return { ok: false, message: asError(error).message };
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function locate(path: string): Promise<Placement> {
  const parent = await realpath(dirname(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!parent) return { path };
  const physicalPath = join(parent, basename(path));
  return { path, physicalPath, info: await lstatIfPresent(physicalPath) };
}

async function placementDigest(placement: Placement, bounded = false): Promise<string | undefined> {
  if (!placement.info?.isDirectory() || !placement.physicalPath) return undefined;
  try {
    return computeSkillTreeDigest(await readSkillTree(placement.physicalPath, bounded ? managedSkillLimits : undefined));
  } catch {
    return undefined;
  }
}

function snapshotFiles(asset: LocalSkillAsset): SkillTree {
  const files: Record<string, Uint8Array> = Object.create(null);
  for (const [path, bytes] of Object.entries(asset.files)) {
    if (!isSkillTreePath(path)) throw new Error(`Invalid skill tree path: ${path}`);
    if (!isIgnoredSkillPath(path)) files[path] = Buffer.from(bytes);
  }
  if (!files["SKILL.md"] || computeSkillTreeDigest(files) !== asset.digest) {
    throw new Error("Skill files do not match the catalog digest or are missing SKILL.md");
  }
  return files;
}

async function writeSkillTree(directory: string, files: SkillTree): Promise<void> {
  await mkdir(directory, { mode: 0o700 });
  for (const [path, content] of Object.entries(files)) {
    const destination = join(directory, ...path.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content, { flag: "wx", mode: 0o600 });
  }
}

async function acquireLock(lock: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error("The local skill receipt is locked by another operation");
      await setTimeout(25);
    }
  }
}

function removePath(path: string): Promise<void> {
  // rm unlinks a symlink without traversing its target, including inside a directory tree.
  return rm(path, { recursive: true, force: true });
}

async function swapPlacements(swaps: readonly Swap[], commit: () => Promise<void>): Promise<LocalSkillActionResult> {
  const changes: Array<{ target: string; backup?: string; published?: boolean }> = [];
  try {
    for (const { placement, staging } of swaps) {
      const target = placement.physicalPath!;
      const current = await lstatIfPresent(target);
      if (current?.dev !== placement.info?.dev || current?.ino !== placement.info?.ino) {
        throw new Error(`Skill placement changed during the operation: ${placement.path}`);
      }
      const change: typeof changes[number] = { target };
      changes.push(change);
      if (current) {
        const backup = join(dirname(target), `.bak-${randomUUID()}`);
        await rename(target, backup);
        change.backup = backup;
      }
      if (staging) {
        await rename(staging, target);
        change.published = true;
      }
    }
    await commit();
  } catch (error) {
    const failures = [asError(error).message];
    for (const { target, backup, published } of changes.reverse()) {
      try {
        if (published) await removePath(target);
        if (backup) await rename(backup, target);
      } catch (rollbackError) {
        failures.push(`Rollback failed for ${backup ?? target}: ${asError(rollbackError).message}`);
      }
    }
    throw new Error(failures.join("\n"), { cause: error });
  }
  const cleanup = await Promise.allSettled(changes.flatMap(({ backup }) => backup ? [removePath(backup)] : []));
  const failed = cleanup.find((result) => result.status === "rejected");
  return failed ? { ok: true, message: `Skill updated, but a backup could not be removed: ${asError(failed.reason).message}` } : { ok: true };
}
