import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AutopilotApprovalRecord,
  AutopilotChangedEvent,
  AutopilotFinding,
  AutopilotProject,
  AutopilotRun,
  AutopilotSnapshot,
  CreateRunInput,
  DecisionGateRecord,
  ForgeInstanceConfig,
  InlineReviewComment,
  RunDiffSnapshot,
  RunWorktreeInfo,
  SubWorkerRecord,
} from "../../shared/autopilot-contracts";
import type { HostRecord, Language, TaskRecord } from "../../shared/contracts";
import type { ResourceHandle } from "../../shared/uplink/contracts";
import type { AgentBackendRegistry } from "../agents/agent-backend";
import { remoteExecArgv } from "../agents/remote-process";
import type { KeychainService } from "../hosts";
import { type HostBindingRegistry, mainHostBindings, targetSignature } from "../hosts/host-binding";
import type { RemoteCommandRunner } from "../remote";
import { MobileAutopilot } from "../mobile/mobile-autopilot";
import { AutopilotBrowserHost } from "./AutopilotBrowserHost";
import { AutopilotDatabase } from "./AutopilotDatabase";
import {
  AutopilotEngine,
  type AutopilotControlPort,
  type AutopilotForgePort,
  type AutopilotNotificationEvent,
  type AutopilotStorePort,
  type AutopilotWorktreePort,
} from "./AutopilotEngine";
import { AutopilotScheduler } from "./AutopilotScheduler";
import { AutopilotStore } from "./AutopilotStore";
import {
  agentCliEnv,
  ControlHttpError,
  ControlServer,
  sshReverseTunnelArgs,
} from "./ControlServer";
import { ForgeService, keychainRefForForge } from "./ForgeProvider";
import { localized, type AutopilotLanguageOptions } from "./language";
import { autopilotClassifyRisk, autopilotReadOnlyCommandVerdict } from "./read-only-policy";
import { AutopilotVerificationRunner, runCommandCheck } from "./VerificationRunner";
import { WorktreeRuntime } from "./WorktreeRuntime";

export type RemoteCliTarget = "linux-x64" | "linux-arm64" | "darwin-arm64" | "darwin-x64";

export const DEFAULT_REMOTE_CLI_CHUNK_BYTES = 256 * 1024;

const REMOTE_CLI_TARGETS: readonly RemoteCliTarget[] = [
  "linux-x64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-x64",
];

const REMOTE_CLI_PROBE_SCRIPT = [
  "umask 077",
  'bin="$HOME/.moshi/bin/elo"',
  'sha=""',
  'if [ -x "$bin" ] && [ -f "$bin" ] && [ ! -L "$bin" ]; then',
  '  if command -v sha256sum >/dev/null 2>&1; then sha=$(sha256sum "$bin" | cut -d\' \' -f1)',
  '  elif command -v shasum >/dev/null 2>&1; then sha=$(shasum -a 256 "$bin" | cut -d\' \' -f1)',
  '  elif command -v openssl >/dev/null 2>&1; then sha=$(openssl dgst -sha256 -r "$bin" | cut -d\' \' -f1)',
  "  fi",
  "fi",
  'printf \'OS=%s\\nARCH=%s\\nBIN=%s\\nSHA256=%s\\n\' "$(uname -s 2>/dev/null)" "$(uname -m 2>/dev/null)" "$bin" "$sha"',
].join("\n");

export function mapRemoteCliTarget(osName: string, machine: string): RemoteCliTarget | undefined {
  const os = osName.trim().toLowerCase();
  const arch = machine.trim().toLowerCase();
  if (os === "linux") {
    if (arch === "x86_64" || arch === "amd64") return "linux-x64";
    if (arch === "aarch64" || arch === "arm64") return "linux-arm64";
    return undefined;
  }
  if (os === "darwin") {
    if (arch === "arm64" || arch === "aarch64") return "darwin-arm64";
    if (arch === "x86_64") return "darwin-x64";
    return undefined;
  }
  return undefined;
}

export function isNativeCliBinary(bytes: Buffer): boolean {
  if (bytes.length >= 4) {
    // ELF: 0x7f 'E' 'L' 'F'
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
    // Mach-O 64-bit / universal
    const magic = bytes.readUInt32BE(0);
    if (magic === 0xfeedfacf || magic === 0xcffaedfe || magic === 0xcafebabe || magic === 0xcafebabf) return true;
    // Windows PE: 'M' 'Z'
    if (bytes[0] === 0x4d && bytes[1] === 0x5a) return true;
  }
  const sampleLength = Math.min(bytes.length, 512);
  for (let i = 0; i < sampleLength; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function splitBase64Chunks(encoded: string, chunkBytes = DEFAULT_REMOTE_CLI_CHUNK_BYTES): string[] {
  const aligned = Math.max(4, Math.floor(chunkBytes / 4) * 4);
  if (encoded.length <= aligned) return [encoded];
  const chunks: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += aligned) {
    chunks.push(encoded.slice(offset, offset + aligned));
  }
  return chunks;
}

export interface AutopilotRuntimeOptions extends AutopilotLanguageOptions {
  dataDirectory: string;
  bindingRegistry?: HostBindingRegistry;
  keepWorktreeOnFailure?: boolean;
  cliPath: string;
  /** Optional directory containing prebuilt arch-matched static `elo` CLI binaries (e.g. `elo-linux-x64` or `linux-x64/elo`). */
  remoteCliBinDir?: string;
  /** Optional explicit mapping from remote target triple to local static `elo` CLI binary path. */
  remoteCliBinaries?: Partial<Record<RemoteCliTarget, string>>;
  /** Optional base64 chunk size in bytes for SSH binary transfer (default 256 KiB). */
  remoteCliChunkBytes?: number;
  skillPath: string;
  backends: AgentBackendRegistry;
  sshRunner: RemoteCommandRunner;
  keychain: Pick<KeychainService, "getSecret" | "setSecret" | "deleteSecret" | "referenceForAgent">;
  resolveHost(hostId: string): HostRecord | undefined;
  completeTask(taskId: string): Promise<void>;
  notify(event: AutopilotNotificationEvent): void;
  onSettingsChanged?(settings: ReturnType<AutopilotStore["getSettings"]>): void;
}

/**
 * Composition root for Moshi Autopilot IDE (v0.9).
 * Owns SQLite database, store, worktree runtime, GitHub/GitLab ForgeService,
 * ControlServer, BrowserHost, direct AutopilotEngine, 3-in-1 Scheduler, and MobileAutopilot.
 */
export class AutopilotRuntime {
  readonly db: AutopilotDatabase;
  readonly store: AutopilotStore;
  readonly worktrees: WorktreeRuntime;
  readonly forge: ForgeService;
  readonly verifier: AutopilotVerificationRunner;
  readonly browserHost: AutopilotBrowserHost;
  readonly controlServer: ControlServer;
  readonly engine: AutopilotEngine;
  readonly scheduler: AutopilotScheduler;
  readonly mobile: MobileAutopilot;

  private readonly getLanguage: () => Language | undefined;
  private readonly dataDirectory: string;
  private readonly cliPath: string;
  private readonly remoteCliBinDir?: string;
  private readonly remoteCliBinaries?: Partial<Record<RemoteCliTarget, string>>;
  private readonly remoteCliChunkBytes: number;
  private readonly skillPath: string;
  private readonly backends: AgentBackendRegistry;
  private readonly keychain: AutopilotRuntimeOptions["keychain"];
  private readonly resolveHost: (hostId: string) => HostRecord | undefined;
  private readonly sshRunner: RemoteCommandRunner;
  private readonly changeListeners = new Set<(event: AutopilotChangedEvent) => void>();
  private readonly bindingRegistry: HostBindingRegistry;
  private readonly unsubscribeBinding: () => void;
  private readonly bootstrappedRemoteHosts = new Map<string, {
    handle: Readonly<ResourceHandle>;
    path: Promise<string>;
  }>();
  private localLauncherPath?: string;

  constructor(options: AutopilotRuntimeOptions) {
    this.getLanguage = () => options.getLanguage?.() ?? options.language;
    this.dataDirectory = options.dataDirectory;
    this.cliPath = options.cliPath;
    this.remoteCliBinDir = options.remoteCliBinDir;
    this.remoteCliBinaries = options.remoteCliBinaries;
    this.remoteCliChunkBytes = options.remoteCliChunkBytes ?? DEFAULT_REMOTE_CLI_CHUNK_BYTES;
    this.skillPath = options.skillPath;
    this.backends = options.backends;
    this.keychain = options.keychain;
    this.resolveHost = options.resolveHost;
    this.sshRunner = options.sshRunner;

    this.db = new AutopilotDatabase(join(options.dataDirectory, "moshi-autopilot.sqlite"), this.language);
    this.store = new AutopilotStore(this.db);
    this.store.onChange((event) => this.emitChanged(event));

    this.worktrees = new WorktreeRuntime({
      worktreeRoot: join(options.dataDirectory, "autopilot-worktrees"),
      resolveHost: options.resolveHost,
      ssh: options.sshRunner,
      keepWorktreeOnFailure: options.keepWorktreeOnFailure,
    });
    this.forge = new ForgeService();
    this.verifier = new AutopilotVerificationRunner(options.backends, options.sshRunner);
    this.browserHost = new AutopilotBrowserHost();

    // Deferred reference so ControlServer handlers can call engine once constructed.
    let engineRef: AutopilotEngine | undefined;
    this.controlServer = new ControlServer({
      status: async (runId) => {
        const run = this.store.getRun(runId);
        const project = run ? this.store.getProject(run.projectId) : undefined;
        return {
          run,
          project: project ? { id: project.id, name: project.name, location: project.location, isolation: project.isolation } : undefined,
          subWorkers: this.store.listSubWorkers(runId),
          findingsCount: this.store.listFindings(runId).length,
        };
      },
      spawnWorker: async (runId, depth, req) => {
        if (!engineRef) throw new Error(this.copy("The Autopilot engine is not ready", "Autopilot 引擎尚未就绪"));
        return engineRef.spawnSubWorker(runId, depth, req);
      },
      waitWorker: async (_runId, workerId, timeoutMs) => {
        if (!engineRef) throw new Error(this.copy("The Autopilot engine is not ready", "Autopilot 引擎尚未就绪"));
        return engineRef.waitSubWorker(workerId, timeoutMs);
      },
      ask: async (runId, req) => {
        if (!engineRef) throw new Error(this.copy("The Autopilot engine is not ready", "Autopilot 引擎尚未就绪"));
        const answer = await engineRef.raiseDecisionGate(runId, req);
        const decisions = this.store.listDecisions(runId);
        const latest = decisions[decisions.length - 1];
        return { decisionId: latest?.id ?? "", answer };
      },
      verify: async (runId, commands, grantReadOnly) => {
        if (!engineRef) throw new ControlHttpError(503, this.copy("The Autopilot engine is not ready", "Autopilot 引擎尚未就绪"));
        const run = this.store.getRun(runId);
        if (!run) throw new ControlHttpError(404, this.copy(`Run not found: ${runId}`, `任务不存在：${runId}`));
        const project = this.store.getProject(run.projectId);
        if (!project) throw new ControlHttpError(404, this.copy(`Project not found: ${run.projectId}`, `项目不存在：${run.projectId}`));
        const cwd = run.worktree?.workPath ?? project.path;
        const effectiveReadOnly = Boolean(grantReadOnly) || run.readOnly;
        const cmds = commands && commands.length > 0 ? commands : (run.verifyCommands ?? project.verifyCommands);
        for (const cmd of cmds) {
          if (autopilotClassifyRisk(cmd, cwd) === "hard_floor") {
            throw new ControlHttpError(403, this.copy(`Verification cannot execute this high-risk command (${cmd})`, `硬底线拦截：不允许通过验证接口执行危险命令 (${cmd})`));
          }
          if (effectiveReadOnly) {
            const verdict = autopilotReadOnlyCommandVerdict(cmd, this.language);
            if (!verdict.allowed) {
              throw new ControlHttpError(403, this.copy(`Read-only mode blocks this verification command: ${verdict.reason ?? cmd}`, `只读模式禁止执行该验证命令：${verdict.reason ?? cmd}`));
            }
          }
        }
        return engineRef.runCliVerification(runId, commands, effectiveReadOnly);
      },
      addFinding: async (runId, req) => {
        const finding = this.store.addFinding({
          runId,
          severity: req.severity,
          title: req.title,
          ...(req.file ? { file: req.file } : {}),
          ...(req.line !== undefined ? { line: req.line } : {}),
          evidence: req.evidence,
          reproduced: req.reproduced ?? false,
        });
        this.store.appendEvent(runId, {
          kind: "turn",
          title: this.copy(`Finding [${finding.severity}]: ${finding.title}`, `发现问题 [${finding.severity}]：${finding.title}`),
          detail: finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}\n${finding.evidence}` : finding.evidence,
        });
        return finding;
      },
      browser: async (runId, req) => {
        if (req.action === "open" && req.url) {
          this.browserHost.setUrl(runId, req.url);
        }
        return this.browserHost.dispatchCommand({
          runId,
          action: req.action,
          ...(req.url ? { url: req.url } : {}),
        });
      },
    }, this.getLanguage);

    const storePort = this.createStorePort();
    const worktreePort = this.createWorktreePort();
    const forgePort = this.createForgePort();
    const controlPort = this.createControlPort();

    this.engine = new AutopilotEngine({
      store: storePort,
      getLanguage: this.getLanguage,
      backends: options.backends,
      worktrees: worktreePort,
      verifier: this.verifier,
      forge: forgePort,
      control: controlPort,
      browser: this.browserHost,
      hosts: {
        get: (hostId) => options.resolveHost(hostId),
        checkCodex: async (host, cwd, signal) => {
          const result = await options.sshRunner.run(host, remoteExecArgv(cwd, ["codex", "--version"]), { timeoutMs: 8_000, signal });
          if (result.exitCode === 0) return { ok: true };
          return {
            ok: false,
            reason: result.stderr.trim() || this.copy(
              `Could not start Codex CLI on ${host.displayName}.`,
              `无法在「${host.displayName}」启动 Codex CLI。`,
            ),
          };
        },
      },
      notifier: {
        notify: options.notify,
        onChanged: (event) => this.emitChanged(event),
      },
      tasks: { completeTask: options.completeTask },
    });
    engineRef = this.engine;

    this.scheduler = new AutopilotScheduler({
      listLoops: () => this.store.listLoops(),
      getProject: (projectId) => this.store.getProject(projectId),
      getForge: (forgeId) => this.store.getForge(forgeId),
      getForgeToken: (forgeId) => this.getForgeToken(forgeId),
      hasActiveLoopRun: (loopId) => this.store.activeRuns().some((run) => run.loopId === loopId),
      hasRecentFingerprint: (loopId, fingerprint) => this.store.hasRecentFingerprint(loopId, fingerprint),
      markLoopTriggered: (loopId, update) => {
        this.store.markLoopTriggered(
          loopId,
          update.fingerprint,
          update.error === null ? undefined : update.error,
        );
      },
      enqueueRun: (input) => this.engine.enqueue(input),
      runShellCheck: async (project, command) => {
        const check = await runCommandCheck(this.agentLocation(project), project.path, command, 60_000, options.sshRunner);
        return { exitCode: check.exitCode, output: check.output };
      },
      forge: this.forge,
      getLastLoopRunFinishedAt: (loopId) => {
        const finished = this.store.listRuns({ limit: 200 })
          .filter((run) => run.loopId === loopId && run.finishedAt)
          .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
        return finished[0]?.finishedAt;
      },
    });

    this.mobile = new MobileAutopilot(this.store, {
      pause: (runId) => this.engine.pause(runId),
      resume: (runId) => this.engine.resume(runId),
      cancel: (runId) => this.engine.cancel(runId),
      answerDecision: (decisionId, answer, by) => this.engine.answerDecision(decisionId, answer, by),
      decideApproval: (approvalId, approve, by) => this.engine.decideApproval(approvalId, approve ? "approved" : "denied", by),
    });

    this.bindingRegistry = options.bindingRegistry ?? mainHostBindings;
    this.unsubscribeBinding = this.bindingRegistry.onInvalidated((hostId) => this.invalidateHost(hostId));
    options.onSettingsChanged?.(this.store.getSettings());
  }

  get language(): Language | undefined {
    return this.getLanguage();
  }

  private copy(english: string, chinese: string): string {
    return localized(this.language, english, chinese);
  }

  async start(): Promise<void> {
    await this.controlServer.start();
    this.engine.start();
    this.scheduler.start();
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    this.unsubscribeBinding();
    this.bootstrappedRemoteHosts.clear();
    this.scheduler.stop();
    await this.engine.stop(timeoutMs);
    await this.controlServer.stop();
    this.browserHost.dispose();
    this.db.close();
  }

  onChange(listener: (event: AutopilotChangedEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  async snapshot(): Promise<AutopilotSnapshot> {
    const forges = await Promise.all(
      this.store.listForges().map(async (forge) => ({
        ...forge,
        hasToken: Boolean(await this.getForgeToken(forge.id)),
      })),
    );
    return {
      projects: this.store.listProjects(),
      forges,
      loops: this.store.listLoops(),
      runs: this.store.listRuns({ limit: 200 }),
      openDecisions: this.store.listOpenDecisions(),
      openApprovals: this.store.listOpenApprovals(),
      settings: this.store.getSettings(),
      backends: await this.backends.describe(),
      cliPath: this.ensureLocalCliLauncher(),
      skillPath: this.skillPath,
    };
  }

  async getForgeToken(forgeId: string): Promise<string | undefined> {
    const secret = await this.keychain.getSecret(keychainRefForForge(forgeId)).catch(() => null);
    return secret && secret.trim() ? secret.trim() : undefined;
  }

  async saveForgeToken(forgeId: string, token: string): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      await this.keychain.deleteSecret(keychainRefForForge(forgeId));
      return;
    }
    await this.keychain.setSecret(keychainRefForForge(forgeId), trimmed);
  }

  async deleteForgeToken(forgeId: string): Promise<void> {
    await this.keychain.deleteSecret(keychainRefForForge(forgeId)).catch(() => undefined);
  }

  async readRunDiff(runId: string): Promise<RunDiffSnapshot> {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(this.copy(`Run not found: ${runId}`, `任务不存在：${runId}`));
    const project = this.store.getProject(run.projectId);
    if (!project) throw new Error(this.copy(`Project not found: ${run.projectId}`, `项目不存在：${run.projectId}`));
    const worktree: RunWorktreeInfo = run.worktree ?? {
      mode: project.isolation,
      repoPath: project.path,
      workPath: project.path,
    };
    return this.worktrees.readDiff(project, worktree, undefined, runId);
  }

  dispatchKanbanTasks(
    projectId: string,
    tasks: readonly TaskRecord[],
    opts?: Pick<CreateRunInput, "kind" | "backend" | "model" | "effort" | "readOnly" | "verifyCommands" | "crossReviewEnabled">,
  ): AutopilotRun[] {
    return tasks.map((task) => {
      const checklistText = task.checklist.length > 0
        ? `\n${this.copy("Checklist:", "检查项：")}\n${task.checklist.map((item) => `- [${item.done ? "x" : " "}] ${item.title}`).join("\n")}`
        : "";
      const goal = [task.title, task.description ?? "", checklistText].filter(Boolean).join("\n\n").trim();
      return this.engine.enqueue({
        projectId,
        taskId: task.id,
        title: task.title,
        goal,
        kind: opts?.kind ?? "general",
        trigger: "manual",
        ...(opts?.backend ? { backend: opts.backend } : {}),
        ...(opts?.model ? { model: opts.model } : {}),
        ...(opts?.effort ? { effort: opts.effort } : {}),
        ...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
        ...(opts?.verifyCommands ? { verifyCommands: opts.verifyCommands } : {}),
        ...(opts?.crossReviewEnabled !== undefined ? { crossReviewEnabled: opts.crossReviewEnabled } : {}),
      });
    });
  }

  private emitChanged(event: AutopilotChangedEvent): void {
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private agentLocation(project: AutopilotProject) {
    if (project.location.kind === "local") return { kind: "local" as const };
    const host = this.resolveHost(project.location.hostId);
    if (!host) throw new Error(this.copy(`SSH host not found: ${project.location.hostId}`, `SSH 主机不存在：${project.location.hostId}`));
    return { kind: "ssh" as const, host };
  }

  private createStorePort(): AutopilotStorePort {
    const store = this.store;
    return {
      getSettings: () => store.getSettings(),
      getProject: (projectId) => store.getProject(projectId),
      listRuns: () => store.listRuns({ limit: 500 }),
      getRun: (runId) => store.getRun(runId),
      createRun: (run) => store.createRun(run),
      updateRun: (runId, patch) => {
        const updated = store.updateRun(runId, patch);
        if (!updated) throw new Error(this.copy(`Run not found: ${runId}`, `任务不存在：${runId}`));
        return updated;
      },
      appendEvent: (event) => {
        store.appendEvent(event.runId, {
          kind: event.kind,
          title: event.title,
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          at: event.at,
        });
      },
      listEvents: (runId) => store.listEvents(runId),
      listFindings: (runId) => store.listFindings(runId),
      addFinding: (finding: AutopilotFinding) => store.addFinding(finding),
      createDecision: (decision: DecisionGateRecord) => store.createDecision(decision),
      getDecision: (decisionId) => {
        const all = store.listOpenDecisions();
        const found = all.find((item) => item.id === decisionId);
        if (found) return found;
        for (const run of store.listRuns({ limit: 200 })) {
          const match = store.listDecisions(run.id).find((item) => item.id === decisionId);
          if (match) return match;
        }
        return undefined;
      },
      updateDecision: (decisionId, patch) => {
        if (patch.status === "answered" && patch.answer !== undefined) {
          const answered = store.answerDecision(decisionId, patch.answer, patch.answeredBy ?? "desktop");
          if (answered) return answered;
        }
        if (patch.status === "cancelled") {
          const cancelled = store.cancelDecision(decisionId);
          if (cancelled) return cancelled;
        }
        throw new Error(this.copy(`Decision gate not found or update unsupported: ${decisionId}`, `Decision Gate 不存在或不支持的更新：${decisionId}`));
      },
      listDecisions: (runId) => (runId ? store.listDecisions(runId) : store.listOpenDecisions()),
      createApproval: (approval: AutopilotApprovalRecord) => store.createApproval(approval),
      getApproval: (approvalId) => {
        const open = store.listOpenApprovals().find((item) => item.id === approvalId);
        if (open) return open;
        for (const run of store.listRuns({ limit: 200 })) {
          const match = store.listApprovals(run.id).find((item) => item.id === approvalId);
          if (match) return match;
        }
        return undefined;
      },
      updateApproval: (approvalId, patch) => {
        if (patch.status === "approved" || patch.status === "denied") {
          const decided = store.decideApproval(approvalId, patch.status, patch.decidedBy ?? "desktop");
          if (decided) return decided;
        }
        throw new Error(this.copy(`Approval not found or update unsupported: ${approvalId}`, `审批不存在或不支持的更新：${approvalId}`));
      },
      listApprovals: (runId) => (runId ? store.listApprovals(runId) : store.listOpenApprovals()),
      listComments: (runId) => store.listComments(runId),
      updateComment: (commentId, patch) => {
        for (const run of store.listRuns({ limit: 200 })) {
          const existing = store.listComments(run.id).find((c) => c.id === commentId);
          if (existing) {
            if (patch.status === "sent") {
              store.markCommentsSent(run.id, [commentId]);
            }
            return { ...existing, ...patch } satisfies InlineReviewComment;
          }
        }
        throw new Error(this.copy(`Comment not found: ${commentId}`, `批注不存在：${commentId}`));
      },
      createSubWorker: (worker: SubWorkerRecord) => store.createSubWorker(worker),
      getSubWorker: (workerId) => store.getSubWorker(workerId),
      updateSubWorker: (workerId, patch) => {
        const updated = store.updateSubWorker(workerId, patch);
        if (!updated) throw new Error(this.copy(`Sub-worker not found: ${workerId}`, `子 Worker 不存在：${workerId}`));
        return updated;
      },
      listSubWorkers: (parentRunId) => store.listSubWorkers(parentRunId),
      getForge: (forgeId) => store.getForge(forgeId),
    };
  }

  private createWorktreePort(): AutopilotWorktreePort {
    return {
      prepare: (project, runId, readOnly, checkpoint) => this.worktrees.prepare(project, runId, readOnly, checkpoint),
      rollback: (project, worktree) => this.worktrees.rollback(project, worktree),
      acquireLock: (projectId, runId) => this.worktrees.acquireLock(projectId, runId),
      releaseLock: (projectId, runId) => this.worktrees.releaseLock(projectId, runId),
      cleanup: (project, worktree) => this.worktrees.cleanWorktree(project, worktree, true),
      hasChanges: async (project, worktree) => {
        const diff = await this.worktrees.readDiff(project, worktree, 16_384);
        return diff.files.length > 0;
      },
      hasUncommittedChanges: (project, worktree) => this.worktrees.hasUncommittedChanges(project, worktree),
      commitAll: (project, worktree, message) => this.worktrees.commit(project, worktree, message),
      pushBranch: (project, worktree) => this.worktrees.pushBranch(project, worktree),
      mergeToBase: async (project, worktree, targetBranch) => {
        const result = await this.worktrees.mergeToBase(project, worktree, targetBranch);
        return { commitSha: result.commitSha, targetBranch: targetBranch ?? project.baseBranch ?? "main" };
      },
      getDiff: (project, worktree, runId) => this.worktrees.readDiff(project, worktree, undefined, runId),
    };
  }

  private createForgePort(): AutopilotForgePort {
    return {
      createPullRequest: async ({ project, forge, sourceBranch, targetBranch, title, body, cwd }) => {
        if (!project.forge) throw new Error(this.copy("Configure a GitHub or GitLab forge in the project settings first", "该项目未绑定 GitHub / GitLab Forge，请先在项目设置中配置"));
        const instance: ForgeInstanceConfig | undefined = forge ?? this.store.getForge(project.forge.forgeId);
        if (!instance) throw new Error(this.copy("The linked Git forge configuration no longer exists", "绑定的 Git Forge 配置已不存在"));
        const token = await this.getForgeToken(instance.id);
        return this.forge.createPullRequest(instance, project.forge.repoPath, {
          sourceBranch,
          targetBranch,
          title,
          body,
          cwd,
          ...(token ? { token } : {}),
        });
      },
    };
  }

  /**
   * Ensures an executable `0755` wrapper launcher exists on disk so local Agents can
   * invoke `$MOSHI_CLI_COMMAND` directly even when `moshi-cli.js` is `0644` or Electron-hosted.
   */
  private ensureLocalCliLauncher(): string {
    if (this.localLauncherPath && existsSync(this.localLauncherPath)) {
      return this.localLauncherPath;
    }
    const binDir = join(this.dataDirectory, "bin");
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const launcher = join(binDir, "moshi");
    const quote = (value: string): string => `'${value.replace(/'/gu, "'\\''")}'`;
    const nativeLocal = existsSync(this.cliPath) && isNativeCliBinary(readFileSync(this.cliPath));
    const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
    const runnerLine = nativeLocal
      ? `exec ${quote(this.cliPath)} "$@"`
      : isElectron
        ? `ELECTRON_RUN_AS_NODE=1 exec ${quote(process.execPath)} ${quote(this.cliPath)} "$@"`
        : `exec ${quote(process.execPath)} ${quote(this.cliPath)} "$@"`;
    writeFileSync(launcher, `#!/bin/sh\nset -eu\n${runnerLine}\n`, { mode: 0o755 });
    chmodSync(launcher, 0o755);
    this.localLauncherPath = launcher;
    return launcher;
  }

  private resolvePrebuiltRemoteCliBinary(target: RemoteCliTarget): string | undefined {
    const explicit = this.remoteCliBinaries?.[target];
    if (explicit && existsSync(explicit)) return explicit;
    const candidateDirs = [
      this.remoteCliBinDir,
      join(dirname(this.cliPath), "elo-cli"),
    ].filter((dir): dir is string => Boolean(dir));
    for (const dir of candidateDirs) {
      const flat = join(dir, `elo-${target}`);
      if (existsSync(flat)) return flat;
      const nested = join(dir, target, "elo");
      if (existsSync(nested)) return nested;
    }
    return undefined;
  }

  private hasAnyPrebuiltRemoteCliBinary(): boolean {
    return REMOTE_CLI_TARGETS.some((target) => this.resolvePrebuiltRemoteCliBinary(target) !== undefined);
  }

  private async probeRemoteCliHost(host: HostRecord): Promise<{
    os: string;
    arch: string;
    binPath: string;
    sha256: string;
  }> {
    const result = await this.sshRunner.run(host, ["bash", "-lc", REMOTE_CLI_PROBE_SCRIPT], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) {
      throw new Error(this.copy(
        `Failed to inspect remote host architecture on ${host.displayName}`,
        `无法检测远端主机 ${host.displayName} 的系统架构`,
      ));
    }
    const fields: Record<string, string> = {};
    for (const line of result.stdout.split(/\r?\n/u)) {
      const idx = line.indexOf("=");
      if (idx > 0) fields[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }
    return {
      os: fields.OS ?? "",
      arch: fields.ARCH ?? "",
      binPath: fields.BIN ?? "",
      sha256: fields.SHA256 ?? "",
    };
  }

  private async deployRemoteCliBinary(
    host: HostRecord,
    binaryPath: string,
    existing?: { binPath: string; sha256: string },
  ): Promise<string> {
    const bytes = readFileSync(binaryPath);
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
    if (existing && existing.sha256 === expectedSha256 && existing.binPath.startsWith("/")) {
      return existing.binPath;
    }

    const chunks = splitBase64Chunks(bytes.toString("base64"), this.remoteCliChunkBytes);
    const transferId = randomUUID().replace(/-/gu, "");
    const stageB64 = `"$HOME/.moshi/bin/.elo.${transferId}.b64"`;
    const stageBin = `"$HOME/.moshi/bin/.elo.${transferId}.bin"`;

    for (let index = 0; index < chunks.length - 1; index += 1) {
      const isFirst = index === 0;
      const chunkCmd = isFirst
        ? `umask 077; mkdir -p "$HOME/.moshi/bin" && cat > ${stageB64}`
        : `umask 077; cat >> ${stageB64}`;
      const chunkResult = await this.sshRunner.run(
        host,
        ["bash", "-lc", chunkCmd],
        { stdin: chunks[index], timeoutMs: 20_000 },
      );
      if (chunkResult.exitCode !== 0) {
        await this.sshRunner.run(host, ["bash", "-lc", `rm -f ${stageB64} ${stageBin}`], { timeoutMs: 5_000 }).catch(() => undefined);
        throw new Error(this.copy(
          `Failed to upload elo CLI binary chunk to ${host.displayName}`,
          `向远端主机 ${host.displayName} 上传 elo CLI 二进制分片失败`,
        ));
      }
    }

    const redirect = chunks.length === 1 ? ">" : ">>";
    const finalizeScript = [
      "umask 077",
      'mkdir -p "$HOME/.moshi/bin" || exit 1',
      `stage_b64=${stageB64}`,
      `stage_bin=${stageBin}`,
      'target="$HOME/.moshi/bin/elo"',
      'trap \'rm -f "$stage_b64" "$stage_bin"\' EXIT',
      `cat ${redirect} "$stage_b64" || exit 1`,
      '(base64 -d < "$stage_b64" > "$stage_bin" 2>/dev/null || base64 -D < "$stage_b64" > "$stage_bin" 2>/dev/null || openssl base64 -d -A < "$stage_b64" > "$stage_bin") || exit 1',
      'if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$stage_bin" | cut -d\' \' -f1)',
      'elif command -v shasum >/dev/null 2>&1; then actual=$(shasum -a 256 "$stage_bin" | cut -d\' \' -f1)',
      'elif command -v openssl >/dev/null 2>&1; then actual=$(openssl dgst -sha256 -r "$stage_bin" | cut -d\' \' -f1)',
      'else printf \'missing sha256 verifier\\n\' >&2; exit 1',
      "fi",
      `if [ "$actual" != "${expectedSha256}" ]; then printf 'sha256 mismatch: expected %s got %s\\n' "${expectedSha256}" "$actual" >&2; exit 1; fi`,
      'chmod 700 "$stage_bin" && mv -f "$stage_bin" "$target" && printf \'%s\' "$target"',
    ].join("\n");

    const finalResult = await this.sshRunner.run(
      host,
      ["bash", "-lc", finalizeScript],
      { stdin: chunks[chunks.length - 1], timeoutMs: 30_000 },
    );
    const remotePath = finalResult.stdout.trim();
    if (finalResult.exitCode !== 0 || !remotePath.startsWith("/")) {
      const detail = finalResult.stderr.trim();
      throw new Error(detail
        ? this.copy(
            `Failed to deploy the elo CLI binary to ${host.displayName}: ${detail}`,
            `远端主机 ${host.displayName} 部署 elo CLI 二进制失败：${detail}`,
          )
        : this.copy(
            `Failed to deploy the elo CLI binary to ${host.displayName}`,
            `远端主机 ${host.displayName} 部署 elo CLI 二进制失败`,
          ));
    }
    return remotePath;
  }

  private async deployRemoteLegacyJsCli(host: HostRecord): Promise<string> {
    if (!existsSync(this.cliPath)) {
      throw new Error(this.copy(`Local moshi-cli build not found: ${this.cliPath}`, `找不到本地 moshi-cli 构建产物：${this.cliPath}`));
    }
    const scriptBody = readFileSync(this.cliPath, "utf8");
    const remoteScript = scriptBody.startsWith("#!") ? scriptBody : `#!/usr/bin/env node\n${scriptBody}`;
    const result = await this.sshRunner.run(
      host,
      [
        "bash",
        "-lc",
        'umask 077; mkdir -p "$HOME/.moshi/bin" && cat > "$HOME/.moshi/bin/moshi.mjs" && printf \'#!/bin/sh\\nexec node "$HOME/.moshi/bin/moshi.mjs" "$@"\\n\' > "$HOME/.moshi/bin/moshi" && chmod 700 "$HOME/.moshi/bin/moshi" && printf "%s" "$HOME/.moshi/bin/moshi"',
      ],
      { stdin: remoteScript, timeoutMs: 20_000 },
    );
    const remotePath = result.stdout.trim();
    if (result.exitCode !== 0 || !remotePath.startsWith("/")) {
      throw new Error(this.copy(`Failed to deploy the moshi CLI to ${host.displayName}`, `远端主机 ${host.displayName} 部署 moshi CLI 失败`));
    }
    return remotePath;
  }

  invalidateHost(hostId: string): void {
    this.bootstrappedRemoteHosts.delete(hostId);
  }

  /**
   * Bootstraps the standalone CLI once per host binding so
   * SSH-hosted Agents can call `$MOSHI_CLI_COMMAND` over `-R` tunnel.
   * Prefers an arch-matched prebuilt static `elo` binary transferred via base64 chunks + SHA-256
   * verification, and falls back to the legacy JS `moshi-cli.js` when no matching binary is bundled.
   */
  private async ensureRemoteCliLauncher(host: HostRecord): Promise<string> {
    const { id } = host;
    const target = targetSignature(host);
    const currentTarget = (): boolean => {
      const live = this.resolveHost(id);
      return !!live && targetSignature(live) === target;
    };
    const changed = () => new Error(this.copy("SSH host changed during CLI setup", "CLI 部署期间 SSH 主机已变更"));
    if (!currentTarget()) throw changed();
    this.bindingRegistry.observeTarget(host);
    let entry = this.bootstrappedRemoteHosts.get(id);
    if (!entry || !this.bindingRegistry.isHandleCurrent(entry.handle)) {
      entry = {
        handle: this.bindingRegistry.createHandle(id, randomUUID()),
        path: this.deployRemoteCli({ ...host }),
      };
      this.bootstrappedRemoteHosts.set(id, entry);
    }
    try {
      const path = await entry.path;
      if (this.bootstrappedRemoteHosts.get(id) !== entry || !currentTarget() ||
          !this.bindingRegistry.isHandleCurrent(entry.handle)) throw changed();
      return path;
    } catch (error) {
      if (this.bootstrappedRemoteHosts.get(id) === entry) this.bootstrappedRemoteHosts.delete(id);
      throw error;
    }
  }

  private async deployRemoteCli(host: HostRecord): Promise<string> {
    let remotePath: string;
    if (this.hasAnyPrebuiltRemoteCliBinary()) {
      const probe = await this.probeRemoteCliHost(host);
      const target = mapRemoteCliTarget(probe.os, probe.arch);
      const binaryPath = target ? this.resolvePrebuiltRemoteCliBinary(target) : undefined;
      if (binaryPath) {
        remotePath = await this.deployRemoteCliBinary(host, binaryPath, probe);
      } else if (existsSync(this.cliPath) && !isNativeCliBinary(readFileSync(this.cliPath))) {
        remotePath = await this.deployRemoteLegacyJsCli(host);
      } else {
        throw new Error(this.copy(
          `No matching elo CLI binary for ${probe.os || "unknown"}/${probe.arch || "unknown"} on ${host.displayName}`,
          `远端主机 ${host.displayName} (${probe.os || "unknown"}/${probe.arch || "unknown"}) 缺少匹配的 elo CLI 二进制`,
        ));
      }
    } else if (existsSync(this.cliPath) && isNativeCliBinary(readFileSync(this.cliPath))) {
      remotePath = await this.deployRemoteCliBinary(host, this.cliPath);
    } else {
      remotePath = await this.deployRemoteLegacyJsCli(host);
    }

    return remotePath;
  }

  private createControlPort(): AutopilotControlPort {
    return {
      issueGrant: async (runId, depth, options) => {
        const run = this.store.getRun(runId);
        const effectiveReadOnly = options?.readOnly ?? (run?.readOnly ?? false);
        const grant = this.controlServer.issueGrant(runId, depth, effectiveReadOnly, options?.workerId);

        if (options?.location?.kind === "ssh") {
          const tunnel = sshReverseTunnelArgs(this.controlServer.port);
          const remoteCli = await this.ensureRemoteCliLauncher(options.location.host).catch((error) => {
            grant.revoke();
            throw error;
          });
          const extraEnv = agentCliEnv(grant, remoteCli, tunnel.remotePort);
          return {
            runId,
            token: grant.token,
            apiUrl: extraEnv.MOSHI_API_URL,
            depth,
            cliPath: remoteCli,
            skillPath: this.skillPath,
            extraEnv,
            sshExtraArgs: tunnel.args,
            revoke: () => grant.revoke(),
          };
        }

        const localCli = this.ensureLocalCliLauncher();
        const extraEnv = agentCliEnv(grant, localCli);
        return {
          runId,
          token: grant.token,
          apiUrl: grant.url,
          depth,
          cliPath: localCli,
          skillPath: this.skillPath,
          extraEnv,
          revoke: () => grant.revoke(),
        };
      },
      revokeGrant: (runId) => this.controlServer.revokeRun(runId),
      revokeWorker: (workerId) => this.controlServer.revokeWorker(workerId),
    };
  }
}
