import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import {
  agentHubChannels,
  type AgentHubClientId,
  type InstructionSyncState,
  type InstructionTargetStatus,
  type LocalMcpTargetStatus,
  type LocalSkillAssetStatus,
  type McpConfigInstallState,
  type RemoteHostRequest,
  type RemoteHostShareStatus,
  type RemoteProvisionApplyRequest,
  type RemoteProvisionApplyResult,
  type RemoteProvisionPlan,
  type RemoteProvisionReceiptItem,
} from "../../../shared/settings/agent-hub-channels";
import { AgentGlyph } from "../shell/icons";
import type { BotClient } from "./bot-client";
import { INSTRUCTION_TONE, instructionBlockedReason, instructionsCopy } from "./GlobalInstructionsSection";
import {
  CLIENT_LABEL,
  CustomSkillReview,
  MCP_TONE,
  RELAY_TONE,
  SKILL_TONE,
  StatusBadge,
  compactPath,
  formatTargetKey,
  isCustomSkill,
  readable,
  remotePlatform,
  remoteSharingCopy,
  remoteUnsupportedReason,
  skillDescription,
  skillDisplayName,
  type Tone,
} from "./RemoteMcpSharingSection";

const zh = {
  title: (host: string) => `装配主机 · ${host}`,
  close: "关闭",
  cancel: "取消",
  stepsLabel: "装配步骤",
  steps: ["环境预检", "差异预览与勾选", "执行与回执"],

  checking: (host: string) => `正在检查 ${host}…`,
  readOnly: "只读检查，未写入任何文件",
  checked: "预检完成",
  planFailed: "没有完成预检。确认主机的 SSH 在线后重试。",
  planOffline: "这台主机当前离线。连接 SSH 后再运行装配向导。",
  retry: "重试",
  factHost: "主机",
  factOs: "系统",
  factEngine: "远程后台",
  factClis: "已安装 CLI",
  factRelay: "知识库中继",
  engine: { rust: "Rust 后台", node: "Node 后台" },
  noCli: "未检测到 Claude Code、Codex 或 Antigravity",
  unsupported: "这台主机暂不支持远程知识库中继（仅支持 Linux / macOS x64 与 arm64）。",
  found: (mcp: number, skills: number, instructions: number) => `检查了 ${mcp} 个 CLI 配置、${skills} 个 Skill、${instructions} 个指令文件。`,
  next: "下一步：查看差异",

  pick: "勾选要执行的项目",
  intro: "下面是这台主机和本机期望状态之间的差异。只有勾选的项目会被执行；有冲突或需要你确认的项目默认不勾。",
  groupRelay: "知识库中继",
  relayItem: "开启知识库共享",
  relayHint: "经现有 SSH 通道把这台主机连到本机知识库，默认只读。",
  relayUpgrade: "会并行部署新版远程后台，不中断运行中的终端。",
  relayOn: "已开启",
  relayDuplicate: (other: string) => `另一条指向同一账号的主机「${other}」已开启共享，这里不能重复开启。`,
  groupMcp: "远端 CLI 的 MCP 配置",
  mcpItem: (cli: string) => `${cli} · MCP 配置`,
  mcpNeedsRelay: "需要先开启知识库共享：勾选上面的第一项。",
  mcpNone: "这台主机上没有检测到 Claude Code、Codex 或 Antigravity。",
  mcpForce: "勾选后会覆盖这个现有配置。",
  currentEntry: "当前配置",
  existingCustomFallback: "已有自定义 moshi MCP 条目",
  groupSkills: "远端 Skills",
  skillItem: (name: string) => `Skill · ${name}`,
  skillsNone: "暂无可以同步到远程主机的 Skill。",
  skillForce: "勾选后会覆盖远端手工改过的内容。",
  skillNeedsWrite: "这个 Skill 要用到写工具。这台主机还没有允许远程写入，装上后暂时用不了。",
  ack: (name: string) => `我已核对「${name}」的正文，确认分发到这台主机`,
  groupInstructions: "全局指令",
  instructionItem: (cli: string, file: string) => `${cli} · ${file}`,
  instructionsEmpty: "还没有保存任何全局指令内容。在页面的「全局指令」里填写并保存后，再同步到这台主机。",
  instructionsNone: "这台主机上没有可以同步的指令文件。",
  instructionForce: "勾选后会覆盖文件里现有的受管块。",
  upToDate: "已是最新",
  selected: (count: number) => `已选 ${count} 项`,
  nothing: "没有勾选任何项目",
  allSet: "这台主机已经和本机的期望一致，没有需要执行的项目。",
  ackPending: (count: number) => `还有 ${count} 个自定义 Skill 等你核对正文：确认或取消勾选后才能开始。`,
  back: "上一步",
  start: (count: number) => `开始装配（${count} 项）`,

  applying: (host: string, count: number) => `正在装配 ${host}（${count} 项）…`,
  applyingHint: "按顺序逐项执行，完成前请不要关闭这个窗口。",
  applyFailed: "装配没有完成。重新预检后再试。",
  doneAll: "装配完成",
  doneSome: "部分项目没有完成",
  summary: (applied: number, skipped: number, failed: number) => `已应用 ${applied} 项 · 跳过 ${skipped} 项 · 失败 ${failed} 项`,
  status: { applied: "已应用", skipped: "已跳过", failed: "失败" } satisfies Record<RemoteProvisionReceiptItem["status"], string>,
  category: { relay: "中继", mcp: "MCP", skill: "Skill", instruction: "指令" } satisfies Record<RemoteProvisionReceiptItem["category"], string>,
  receipts: "逐项回执",
  receiptRelay: "知识库共享",
  failedFallback: "这一项没有完成。检查主机后可以单独重试。",
  undoHint: "每一项都可以稍后在页面对应的区域单独撤回。",
  recheck: "重新预检",
  done: "完成",
};

type WizardCopy = typeof zh;

const en: WizardCopy = {
  title: (host) => `Provision host · ${host}`,
  close: "Close",
  cancel: "Cancel",
  stepsLabel: "Provisioning steps",
  steps: ["Precheck", "Review & select", "Run & receipts"],

  checking: (host) => `Checking ${host}…`,
  readOnly: "Read-only check, no files modified",
  checked: "Precheck finished",
  planFailed: "The precheck did not finish. Make sure the host is reachable over SSH, then try again.",
  planOffline: "This host is offline. Connect it over SSH, then run the wizard again.",
  retry: "Retry",
  factHost: "Host",
  factOs: "System",
  factEngine: "Remote daemon",
  factClis: "Installed CLIs",
  factRelay: "Knowledge relay",
  engine: { rust: "Rust daemon", node: "Node daemon" },
  noCli: "No Claude Code, Codex, or Antigravity found",
  unsupported: "Remote knowledge relay is not supported on this host (requires Linux or macOS on x64 or arm64).",
  found: (mcp, skills, instructions) => `Checked ${mcp} CLI ${mcp === 1 ? "config" : "configs"}, ${skills} ${skills === 1 ? "Skill" : "Skills"} and ${instructions} instruction ${instructions === 1 ? "file" : "files"}.`,
  next: "Next: review changes",

  pick: "Select what to run",
  intro: "These are the differences between this host and what this Mac expects. Only checked items run. Anything conflicting or needing your confirmation starts unchecked.",
  groupRelay: "Knowledge relay",
  relayItem: "Enable knowledge sharing",
  relayHint: "Connects this host to this Mac’s knowledge base over the existing SSH channel. Read-only by default.",
  relayUpgrade: "Deploys the new remote daemon alongside the old one without interrupting running terminals.",
  relayOn: "Enabled",
  relayDuplicate: (other) => `Another host record (“${other}”) targeting the same SSH account already has sharing enabled, so it cannot be enabled here too.`,
  groupMcp: "Remote CLI MCP configs",
  mcpItem: (cli) => `${cli} · MCP config`,
  mcpNeedsRelay: "Needs knowledge sharing first: check the first item above.",
  mcpNone: "No Claude Code, Codex, or Antigravity was found on this host.",
  mcpForce: "Checking this overwrites the existing entry.",
  currentEntry: "Current entry",
  existingCustomFallback: "Existing custom moshi entry",
  groupSkills: "Remote Skills",
  skillItem: (name) => `Skill · ${name}`,
  skillsNone: "No Skills can be synced to remote hosts yet.",
  skillForce: "Checking this overwrites what was edited on the server.",
  skillNeedsWrite: "This Skill uses write tools. Remote writes are not allowed on this host yet, so it will not be usable right away.",
  ack: (name) => `I reviewed the body of “${name}” and want it distributed to this host`,
  groupInstructions: "Global instructions",
  instructionItem: (cli, file) => `${cli} · ${file}`,
  instructionsEmpty: "No global instructions are saved yet. Write and save them under Global instructions on the page, then sync them to this host.",
  instructionsNone: "There are no instruction files to sync on this host.",
  instructionForce: "Checking this overwrites the managed block already in the file.",
  upToDate: "Up to date",
  selected: (count) => `${count} selected`,
  nothing: "Nothing is selected",
  allSet: "This host already matches what this Mac expects. There is nothing to run.",
  ackPending: (count) => `${count} custom ${count === 1 ? "Skill is" : "Skills are"} waiting for your review. Confirm or uncheck ${count === 1 ? "it" : "them"} to continue.`,
  back: "Back",
  start: (count) => `Provision (${count} ${count === 1 ? "item" : "items"})`,

  applying: (host, count) => `Provisioning ${host} (${count} ${count === 1 ? "item" : "items"})…`,
  applyingHint: "Items run one after another. Keep this window open until they finish.",
  applyFailed: "Provisioning did not finish. Run the precheck again, then retry.",
  doneAll: "Provisioning finished",
  doneSome: "Some items did not finish",
  summary: (applied, skipped, failed) => `${applied} applied · ${skipped} skipped · ${failed} failed`,
  status: { applied: "Applied", skipped: "Skipped", failed: "Failed" },
  category: { relay: "Relay", mcp: "MCP", skill: "Skill", instruction: "Instructions" },
  receipts: "Receipts",
  receiptRelay: "Knowledge sharing",
  failedFallback: "This item did not finish. Check the host, then retry it on its own.",
  undoHint: "Each item can be withdrawn later from its own area of the page.",
  recheck: "Run precheck again",
  done: "Done",
};

const copy: Record<Language, WizardCopy> = { "zh-CN": zh, en };

const RECEIPT_TONE: Record<RemoteProvisionReceiptItem["status"], Tone> = { applied: "ok", skipped: "off", failed: "error" };
const CATEGORIES: ReadonlyArray<RemoteProvisionReceiptItem["category"]> = ["relay", "mcp", "skill", "instruction"];
const INSTRUCTION_FILE: Record<AgentHubClientId, string> = { claude: "CLAUDE.md", codex: "AGENTS.md", agy: "GEMINI.md" };

/**
 * How an item enters step 2. `ready` is safe and starts checked; `risky` replaces something or
 * needs a second look and starts unchecked; `done` needs nothing; `blocked` cannot be run at all.
 */
type Mode = "ready" | "risky" | "done" | "blocked";

function mcpMode(state: McpConfigInstallState): Mode {
  return state === "installed" ? "done"
    : state === "not_installed" || state === "outdated" ? "ready"
    : state === "conflict" || state === "other_profile" ? "risky"
    : "blocked";
}

function skillInHostScope(skill: LocalSkillAssetStatus, hostId: string): boolean {
  if (skill.source.kind !== "managed") return true;
  const scope = skill.scope ?? "global";
  if (scope === "global") return true;
  if (scope === "local") return false;
  return (skill.hostIds ?? []).includes(hostId);
}

function skillMode(skill: LocalSkillAssetStatus, hostId: string): Mode {
  if (skill.state === "installed") return "done";
  // A same-named folder Moshi did not install belongs to whoever put it there: there is no force past it.
  if (skill.state === "conflict") return "blocked";
  if (!skillInHostScope(skill, hostId)) return "blocked";
  return skill.state === "modified" || isCustomSkill(skill) || skill.needsWritePermission ? "risky" : "ready";
}

function instructionMode(state: InstructionSyncState, hasContent: boolean): Mode {
  if (state === "installed") return "done";
  if (!hasContent) return "blocked";
  return state === "not_installed" || state === "update_available" ? "ready"
    : state === "drift" || state === "other_profile" ? "risky"
    : "blocked";
}

function relayMode(plan: RemoteProvisionPlan): Mode {
  if (plan.sharingEnabled && plan.relayState === "connected") return "done";
  return plan.duplicateTargetHostName || plan.relayState === "unsupported" || plan.probe?.supported === false ? "blocked" : "ready";
}

const mcpKey = (target: LocalMcpTargetStatus): string => `mcp:${target.client}`;
const skillKey = (skill: LocalSkillAssetStatus): string => `skill:${skill.slug}`;
const instructionKey = (target: InstructionTargetStatus): string => `instruction:${target.client}`;

/** What is checked when step 2 opens: the safe items, and nothing that overwrites or needs a second look. */
function defaultSelection(plan: RemoteProvisionPlan): Record<string, boolean> {
  const picked: Record<string, boolean> = { relay: relayMode(plan) === "ready" };
  for (const target of plan.mcpTargets) picked[mcpKey(target)] = mcpMode(target.state) === "ready";
  for (const skill of plan.skills) {
    picked[skillKey(skill)] = skill.remoteSupported && skillInHostScope(skill, plan.hostId) && skillMode(skill, plan.hostId) === "ready";
  }
  for (const target of plan.instructions) picked[instructionKey(target)] = instructionMode(target.state, plan.hasInstructionsContent) === "ready";
  return picked;
}

/** An old main process or a bare test stub answers the plan channel with nothing usable. */
function asPlan(value: unknown): RemoteProvisionPlan | undefined {
  if (!value || typeof value !== "object") return undefined;
  const plan = value as Partial<RemoteProvisionPlan>;
  return Array.isArray(plan.mcpTargets) && Array.isArray(plan.skills) && Array.isArray(plan.instructions) ? (value as RemoteProvisionPlan) : undefined;
}

/** Chinese sentences close on their own full stop; English ones want a space between them. */
function sentences(language: Language, ...parts: string[]): string {
  return parts.join(language === "en" ? " " : "");
}

function fileName(path: string, fallback: string): string {
  return path.split(/[\\/]/u).pop() || fallback;
}

const FOCUSABLE = "button:not(:disabled), input:not(:disabled), summary, [tabindex='0']";

export interface RemoteProvisionModalProps {
  client: Pick<BotClient, "invoke">;
  language: Language;
  host: Pick<RemoteHostShareStatus, "hostId" | "hostName">;
  /** Every configured remote host, to put a name to a custom Skill's `remote:<hostId>` provenance. */
  hosts: ReadonlyArray<Pick<RemoteHostShareStatus, "hostId" | "hostName">>;
  /** Hands the page the snapshot a run left behind. Answers whether the page could use it. */
  onSnapshot(snapshot: unknown): boolean;
  /** `stale` is true when the host was inspected or changed and the page has not yet seen the result. */
  onClose(stale: boolean): void;
}

/**
 * New-host provisioning in three steps: a read-only precheck, a diff the user picks from, and a
 * receipt per item. Nothing is written before step 3, and only what was checked is written then.
 *
 * Focus stays inside while the sheet is up and returns to what opened it. Keys stop here: the
 * settings window behind must not act on Escape or its own shortcuts.
 */
export function RemoteProvisionModal({ client, language, host, hosts, onSnapshot, onClose }: RemoteProvisionModalProps): React.JSX.Element {
  const t = copy[language];
  const titleId = useId();
  const headingId = useId();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [plan, setPlan] = useState<RemoteProvisionPlan>();
  const [planError, setPlanError] = useState<string>();
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  /** Custom Skills whose body the user has confirmed reading, by slug. */
  const [acked, setAcked] = useState<Record<string, boolean>>({});
  const [applying, setApplying] = useState(false);
  const [sent, setSent] = useState(0);
  const [result, setResult] = useState<RemoteProvisionApplyResult>();
  const [applyError, setApplyError] = useState<string>();
  const body = useRef<HTMLDivElement>(null);
  const ticket = useRef(0);
  const stale = useRef(false);
  const hostId = host.hostId;

  const loadPlan = useCallback(async (): Promise<void> => {
    const mine = ++ticket.current;
    const words = copy[language];
    setStep(1);
    setPlan(undefined);
    setPlanError(undefined);
    setResult(undefined);
    setApplyError(undefined);
    let raw: unknown;
    try {
      const request: RemoteHostRequest = { hostId };
      raw = await client.invoke<unknown>(agentHubChannels.remoteProvisionPlan, request);
    } catch {
      raw = undefined;
    }
    if (ticket.current !== mine) return;
    // A refusal is read for its reason even when it carries no lists; anything else unusable is just a failure.
    const refusal = raw && typeof raw === "object" && (raw as Partial<RemoteProvisionPlan>).ok === false ? (raw as Partial<RemoteProvisionPlan>) : undefined;
    const answer = refusal ? undefined : asPlan(raw);
    if (refusal || answer) stale.current = true; // the hub looked at the host, whether or not the wizard can go on
    if (refusal) { setPlanError(readable(refusal.message, language) ?? (refusal.connected === false ? words.planOffline : words.planFailed)); return; }
    if (!answer) { setPlanError(words.planFailed); return; }
    if (!answer.connected) { setPlanError(words.planOffline); return; }
    setPlan(answer);
    setPicked(defaultSelection(answer));
    setAcked({});
  }, [client, hostId, language]);

  useEffect(() => {
    void loadPlan();
    return () => { ticket.current += 1; };
  }, [loadPlan]);

  useEffect(() => {
    const opener = document.activeElement;
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  // Each step, and each outcome within it, starts at its heading: that is what a screen reader should read first.
  const planning = step === 1 && !plan && !planError;
  const view = step === 1 ? (planning ? "checking" : plan ? "checked" : "plan-error")
    : step === 2 ? "pick"
    : applying ? "applying" : result ? "receipts" : "apply-error";
  useEffect(() => { body.current?.focus(); }, [view]);

  const close = (): void => { if (!applying) onClose(stale.current); };

  // ── step 2: what the plan offers and what is checked ──
  const relay = plan ? relayMode(plan) : "blocked";
  const relayChecked = relay === "ready" && picked.relay === true;
  // A remote CLI config points at the relay, so it is only written once sharing is, or is about to be, on.
  const mcpNeedsRelay = plan !== undefined && !plan.sharingEnabled && !relayChecked;
  const mcpItems = (plan?.mcpTargets ?? []).map((target) => {
    const mode = mcpMode(target.state);
    const open = mode === "ready" || mode === "risky";
    return { target, mode, checked: open && !mcpNeedsRelay && picked[mcpKey(target)] === true };
  });
  const skillItems = (plan?.skills ?? [])
    .filter((skill) => skill.remoteSupported && (plan ? skillInHostScope(skill, plan.hostId) : true))
    .map((skill) => {
      const mode = skillMode(skill, plan?.hostId ?? host.hostId);
      const checked = (mode === "ready" || mode === "risky") && picked[skillKey(skill)] === true;
      const custom = isCustomSkill(skill);
      // A custom Skill is only sent once its body has been read and confirmed, however it got checked.
      return { skill, mode, custom, checked, waiting: checked && custom && acked[skill.slug] !== true };
    });
  const instructionItems = (plan?.instructions ?? []).map((target) => {
    const mode = instructionMode(target.state, plan?.hasInstructionsContent ?? false);
    return { target, mode, checked: (mode === "ready" || mode === "risky") && picked[instructionKey(target)] === true };
  });
  const sendMcp = mcpItems.filter((item) => item.checked);
  const sendSkills = skillItems.filter((item) => item.checked && !item.waiting);
  const sendInstructions = instructionItems.filter((item) => item.checked);
  const waiting = skillItems.filter((item) => item.waiting).length;
  const count = (relayChecked ? 1 : 0) + sendMcp.length + sendSkills.length + sendInstructions.length;
  const allDone = relay === "done" && [...mcpItems, ...skillItems, ...instructionItems].every((item) => item.mode === "done");

  const toggle = (key: string, checked: boolean): void => setPicked((current) => ({ ...current, [key]: checked }));

  const start = async (): Promise<void> => {
    if (!plan || count === 0 || waiting > 0 || applying) return;
    const forceMcp = sendMcp.filter((item) => item.mode === "risky").map((item) => item.target.client);
    const forceSkills = sendSkills.filter((item) => item.skill.state === "modified").map((item) => item.skill.slug);
    const customSkills = sendSkills.filter((item) => item.custom).map((item) => item.skill.slug);
    const forceInstructions = sendInstructions.filter((item) => item.mode === "risky").map((item) => item.target.client);
    const expectedSkillDigests: Record<string, string> = {};
    for (const item of sendSkills) {
      if (item.skill.digest) expectedSkillDigests[item.skill.slug] = item.skill.digest;
    }
    const request: RemoteProvisionApplyRequest = {
      hostId: plan.hostId,
      expectedTargetKey: plan.targetKey,
      enableSharing: relayChecked,
      mcpClients: sendMcp.map((item) => item.target.client),
      ...(forceMcp.length ? { forceMcpClients: forceMcp } : {}),
      skillSlugs: sendSkills.map((item) => item.skill.slug),
      ...(forceSkills.length ? { forceSkillSlugs: forceSkills } : {}),
      ...(customSkills.length ? { confirmKbEntrySlugs: customSkills } : {}),
      ...(Object.keys(expectedSkillDigests).length ? { expectedSkillDigests } : {}),
      instructionClients: sendInstructions.map((item) => item.target.client),
      ...(forceInstructions.length ? { forceInstructionClients: forceInstructions } : {}),
    };
    const mine = ticket.current;
    setSent(count);
    setStep(3);
    setApplying(true);
    setResult(undefined);
    setApplyError(undefined);
    let answer: RemoteProvisionApplyResult | undefined;
    try {
      answer = await client.invoke<RemoteProvisionApplyResult | undefined>(agentHubChannels.remoteProvisionApply, request);
    } catch {
      answer = undefined;
    }
    if (ticket.current !== mine) return;
    // Whatever came back, the host may have changed: the page has to look again unless it gets the snapshot here.
    stale.current = true;
    const usable = answer && typeof answer === "object" ? answer : undefined;
    if (usable && onSnapshot(usable.snapshot)) stale.current = false;
    // Receipts are shown whenever there are any; with none, a refusal's own words are, or the page's.
    if (usable && Array.isArray(usable.items) && (usable.items.length > 0 || usable.ok)) setResult(usable);
    else setApplyError(readable(usable?.message, language) ?? t.applyFailed);
    setApplying(false);
  };

  const heading = view === "checking" ? t.checking(host.hostName)
    : view === "checked" ? t.checked
    : view === "plan-error" ? t.steps[0]
    : view === "pick" ? t.pick
    : view === "applying" ? t.applying(host.hostName, sent)
    : view === "apply-error" ? t.steps[2]
    : result?.items.some((item) => item.status === "failed") || result?.ok === false ? t.doneSome : t.doneAll;

  return (
    <div className="agent-access-settings__backdrop" role="presentation">
      <section
        className="agent-access-settings__wizard"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); close(); }
          if (event.key === "Tab") {
            event.preventDefault();
            const stops = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)]
              .filter((el) => {
                const closed = el.closest("details:not([open])");
                return !closed || (el.tagName === "SUMMARY" && el.parentElement === closed);
              });
            const at = stops.indexOf(document.activeElement as HTMLElement);
            const next = at < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
            stops[next]?.focus();
          }
        }}
      >
        <header className="agent-access-settings__wizard-head">
          <div className="agent-access-settings__wizard-title">
            <h2 id={titleId}>{t.title(host.hostName)}</h2>
            <button type="button" className="settings-icon-button" aria-label={t.close} disabled={applying} onClick={close}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
          <ol className="agent-access-settings__steps" aria-label={t.stepsLabel}>
            {t.steps.map((label, index) => {
              const number = index + 1;
              // The last step is also done once its receipts are in.
              const state = number < step || (number === 3 && view === "receipts") ? "done" : number === step ? "current" : "todo";
              return (
                <li key={label} data-state={state} aria-current={number === step ? "step" : undefined}>
                  <span className="agent-access-settings__step-mark" aria-hidden="true">{state === "done" ? <Tick /> : number}</span>
                  <span>{label}</span>
                </li>
              );
            })}
          </ol>
        </header>

        <div className="agent-access-settings__wizard-body" ref={body} role="group" tabIndex={-1} aria-labelledby={headingId}>
          <h3 id={headingId} className="agent-access-settings__wizard-heading" data-view={view}>
            {view === "checking" || view === "applying" ? <span className="agent-access-settings__spinner" aria-hidden="true" /> : null}
            {heading}
          </h3>

          {view === "checking" ? <p className="agent-access-settings__wizard-lead" role="status">{t.readOnly}</p> : null}

          {view === "plan-error" ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{planError}</p> : null}

          {view === "checked" && plan ? <Precheck plan={plan} t={t} language={language} /> : null}

          {view === "pick" && plan ? (
            <>
              <p className="agent-access-settings__wizard-lead">{allDone ? t.allSet : t.intro}</p>
              <PlanGroup title={t.groupRelay}>
                <PlanRow
                  mode={relay}
                  label={t.relayItem}
                  ariaLabel={t.relayItem}
                  checked={relayChecked}
                  onToggle={(checked) => toggle("relay", checked)}
                  badge={<StatusBadge tone={plan.sharingEnabled && plan.relayState === "disabled" ? "info" : (RELAY_TONE[plan.relayState] ?? "off")}>{plan.sharingEnabled && plan.relayState === "disabled" ? t.relayOn : remoteSharingCopy[language].relayState[plan.relayState] ?? plan.relayState}</StatusBadge>}
                  note={plan.duplicateTargetHostName ? { tone: "warn", text: t.relayDuplicate(plan.duplicateTargetHostName) }
                    : relay === "blocked" ? { tone: "off", text: remoteUnsupportedReason(plan.probe, language) ?? t.unsupported }
                    : plan.relayState === "upgrade_required" ? { tone: "warn", text: t.relayUpgrade }
                    : undefined}
                >
                  <p className="agent-access-settings__row-desc">{t.relayHint}</p>
                </PlanRow>
              </PlanGroup>

              <PlanGroup
                title={t.groupMcp}
                note={mcpNeedsRelay && relay === "ready" && mcpItems.some((item) => item.mode === "ready" || item.mode === "risky") ? t.mcpNeedsRelay : undefined}
                empty={mcpItems.length === 0 ? t.mcpNone : undefined}
              >
                {mcpItems.map(({ target, mode, checked }) => {
                  const words = remoteSharingCopy[language];
                  const summary = readable(target.existingSummary, language) ?? (target.state === "conflict" && target.existingSummary ? t.existingCustomFallback : undefined);
                  const profile = readable(target.detectedProfile, language);
                  const reason = target.state === "outdated" ? words.noteOutdated
                    : target.state === "other_profile" ? (profile ? words.noteOtherProfile(profile) : words.noteOtherProfileUnknown)
                    : target.state === "conflict" ? words.noteConflict
                    : target.state === "cli_missing" ? words.noteCliMissing(target.client)
                    : target.state === "parse_error" ? words.noteParseError
                    : undefined;
                  return (
                    <PlanRow
                      key={target.targetId}
                      mode={mode}
                      locked={mcpNeedsRelay}
                      lead={<AgentGlyph agent={target.client} size="sm" showTitle={false} />}
                      label={CLIENT_LABEL[target.client] ?? target.client}
                      ariaLabel={t.mcpItem(CLIENT_LABEL[target.client] ?? target.client)}
                      checked={checked}
                      onToggle={(value) => toggle(mcpKey(target), value)}
                      badge={<StatusBadge tone={MCP_TONE[target.state] ?? "off"}>{words.mcpState[target.state] ?? target.state}</StatusBadge>}
                      note={reason ? { tone: MCP_TONE[target.state] ?? "off", text: mode === "risky" ? sentences(language, reason, t.mcpForce) : reason } : undefined}
                    >
                      <span className="agent-access-settings__path" title={target.configPath}>{compactPath(target.configPath)}</span>
                      {mode === "risky" && summary ? <p className="agent-access-settings__row-entry"><span>{t.currentEntry}</span><code>{summary}</code></p> : null}
                    </PlanRow>
                  );
                })}
              </PlanGroup>

              <PlanGroup title={t.groupSkills} empty={skillItems.length === 0 ? t.skillsNone : undefined}>
                {skillItems.map(({ skill, mode, custom, checked }) => {
                  const words = remoteSharingCopy[language];
                  const name = skillDisplayName(skill, language);
                  const description = skillDescription(skill, language);
                  const reason = skill.state === "conflict" ? words.noteSkillConflict
                    : skill.state === "modified" ? sentences(language, words.noteSkillModified, t.skillForce)
                    : custom && mode !== "done" ? words.noteCustomSkill
                    : skill.needsWritePermission && mode !== "done" ? t.skillNeedsWrite
                    : undefined;
                  return (
                    <PlanRow
                      key={skill.slug}
                      mode={mode}
                      label={name}
                      ariaLabel={t.skillItem(name)}
                      checked={checked}
                      onToggle={(value) => {
                        toggle(skillKey(skill), value);
                        // Unchecking takes the confirmation back with it: checking again asks again.
                        if (!value) setAcked((current) => ({ ...current, [skill.slug]: false }));
                      }}
                      meta={(
                        <>
                          <code className="agent-access-settings__slug">{skill.slug}</code>
                          {custom ? <span className="settings-chip">{words.customSkill}</span> : null}
                          {skill.needsWritePermission ? <span className="settings-chip settings-chip--warn agent-access-settings__needs-write">{words.needsWrite}</span> : null}
                        </>
                      )}
                      badge={<StatusBadge tone={SKILL_TONE[skill.state] ?? "off"}>{words.skillState[skill.state] ?? skill.state}</StatusBadge>}
                      note={reason ? { tone: skill.state === "not_installed" || skill.state === "update_available" ? (custom ? "warn" : "off") : SKILL_TONE[skill.state] ?? "off", text: reason } : undefined}
                    >
                      {description ? <p className="agent-access-settings__row-desc">{description}</p> : null}
                      {checked && custom ? (
                        <div className="agent-access-settings__plan-review">
                          <CustomSkillReview skill={skill} hosts={hosts} language={language} />
                          <label className="agent-access-settings__plan-ack">
                            <input
                              type="checkbox"
                              checked={acked[skill.slug] === true}
                              onChange={(event) => { const value = event.currentTarget.checked; setAcked((current) => ({ ...current, [skill.slug]: value })); }}
                            />
                            <span>{t.ack(name)}</span>
                          </label>
                        </div>
                      ) : null}
                    </PlanRow>
                  );
                })}
              </PlanGroup>

              <PlanGroup
                title={t.groupInstructions}
                note={plan.hasInstructionsContent ? undefined : t.instructionsEmpty}
                empty={instructionItems.length === 0 ? t.instructionsNone : undefined}
              >
                {instructionItems.map(({ target, mode, checked }) => {
                  const words = instructionsCopy[language];
                  const cli = CLIENT_LABEL[target.client] ?? target.client;
                  const profile = readable(target.detectedProfile, language);
                  const reason = target.state === "drift" ? sentences(language, words.noteDrift, t.instructionForce)
                    : target.state === "other_profile" ? sentences(language, profile ? words.noteOtherProfile(profile) : words.noteOtherProfileUnknown, t.instructionForce)
                    : target.state === "malformed_fence" ? words.noteMalformed
                    : target.state === "git_repo_blocked" ? words.noteGitBlocked
                    : target.state === "update_available" ? words.noteUpdate
                    : target.state === "not_installed" && !target.fileExists && plan.hasInstructionsContent ? words.noteNewFile
                    : plan.hasInstructionsContent ? instructionBlockedReason(target.state, language) : undefined;
                  return (
                    <PlanRow
                      key={target.targetId}
                      mode={mode}
                      lead={<AgentGlyph agent={target.client} size="sm" showTitle={false} />}
                      label={cli}
                      ariaLabel={t.instructionItem(cli, fileName(target.filePath, INSTRUCTION_FILE[target.client] ?? target.client))}
                      checked={checked}
                      onToggle={(value) => toggle(instructionKey(target), value)}
                      badge={<StatusBadge tone={INSTRUCTION_TONE[target.state] ?? "off"}>{words.state[target.state] ?? target.state}</StatusBadge>}
                      note={reason ? { tone: INSTRUCTION_TONE[target.state] ?? "off", text: reason } : undefined}
                    >
                      <span className="agent-access-settings__path" title={target.filePath}>{compactPath(target.filePath)}</span>
                    </PlanRow>
                  );
                })}
              </PlanGroup>
            </>
          ) : null}

          {view === "applying" ? <p className="agent-access-settings__wizard-lead" role="status">{t.applyingHint}</p> : null}

          {view === "apply-error" ? <p className="agent-access-settings__notice" data-tone="error" role="alert">{applyError}</p> : null}

          {view === "receipts" && result ? <Receipts result={result} plan={plan} t={t} language={language} /> : null}
        </div>

        <footer className="agent-access-settings__wizard-foot">
          {view === "pick" ? (
            <p className="agent-access-settings__wizard-tally" data-tone={waiting ? "warn" : undefined} role="status">
              {waiting ? t.ackPending(waiting) : count ? t.selected(count) : t.nothing}
            </p>
          ) : null}
          <div className="agent-access-settings__confirm-actions">
            {view === "checking" ? <button type="button" className="settings-button" onClick={close}>{t.cancel}</button> : null}
            {view === "plan-error" ? (
              <>
                <button type="button" className="settings-button" onClick={close}>{t.close}</button>
                <button type="button" className="settings-button settings-button--primary" onClick={() => void loadPlan()}>{t.retry}</button>
              </>
            ) : null}
            {view === "checked" ? (
              <>
                <button type="button" className="settings-button" onClick={close}>{t.cancel}</button>
                <button type="button" className="settings-button settings-button--primary" onClick={() => setStep(2)}>{t.next}</button>
              </>
            ) : null}
            {view === "pick" ? (
              <>
                <button type="button" className="settings-button" onClick={() => setStep(1)}>{t.back}</button>
                <button
                  type="button"
                  className="settings-button settings-button--primary"
                  title={waiting ? t.ackPending(waiting) : count ? undefined : t.nothing}
                  disabled={count === 0 || waiting > 0}
                  onClick={() => void start()}
                >
                  {t.start(count)}
                </button>
              </>
            ) : null}
            {view === "apply-error" ? (
              <>
                <button type="button" className="settings-button" onClick={close}>{t.close}</button>
                <button type="button" className="settings-button settings-button--primary" onClick={() => void loadPlan()}>{t.recheck}</button>
              </>
            ) : null}
            {view === "receipts" ? <button type="button" className="settings-button settings-button--primary" onClick={close}>{t.done}</button> : null}
          </div>
        </footer>
      </section>
    </div>
  );
}

function Tick(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width={11} height={11} fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

/** What the read-only look found, before anything is offered. */
function Precheck({ plan, t, language }: { plan: RemoteProvisionPlan; t: WizardCopy; language: Language }): React.JSX.Element {
  const probe = plan.probe;
  const clis = probe
    ? [
        probe.claudeDetected ? CLIENT_LABEL.claude : undefined,
        probe.codexDetected ? CLIENT_LABEL.codex : undefined,
        probe.agyDetected ? CLIENT_LABEL.agy : undefined,
      ].filter(Boolean)
    : [];
  const unsupported = plan.relayState === "unsupported" || probe?.supported === false;
  const relayLabel = plan.sharingEnabled && plan.relayState === "disabled" ? t.relayOn : remoteSharingCopy[language].relayState[plan.relayState] ?? plan.relayState;
  const relayTone: Tone = plan.sharingEnabled && plan.relayState === "disabled" ? "info" : (RELAY_TONE[plan.relayState] ?? "off");
  return (
    <>
      <p className="agent-access-settings__wizard-lead">{t.readOnly}</p>
      <dl className="agent-access-settings__facts">
        <div><dt>{t.factHost}</dt><dd>{plan.hostName} <code title={plan.targetKey}>{formatTargetKey(plan.targetKey)}</code></dd></div>
        {probe ? <div><dt>{t.factOs}</dt><dd><code>{remotePlatform(probe)}</code></dd></div> : null}
        {probe?.daemonEngine ? <div><dt>{t.factEngine}</dt><dd>{t.engine[probe.daemonEngine] ?? probe.daemonEngine}</dd></div> : null}
        {probe ? <div><dt>{t.factClis}</dt><dd>{clis.length ? clis.join(language === "en" ? ", " : "、") : t.noCli}</dd></div> : null}
        <div><dt>{t.factRelay}</dt><dd><StatusBadge tone={relayTone}>{relayLabel}</StatusBadge></dd></div>
      </dl>
      {unsupported ? <p className="agent-access-settings__row-note" data-tone="warn">{remoteUnsupportedReason(probe, language) ?? t.unsupported}</p> : null}
      <p className="agent-access-settings__wizard-note">
        {t.found(plan.mcpTargets.length, plan.skills.filter((skill) => skill.remoteSupported).length, plan.instructions.length)}
      </p>
    </>
  );
}

function PlanGroup({ title, note, empty, children }: {
  title: string;
  /** Something about the whole group that the user has to know before ticking in it. */
  note?: string;
  /** Said in place of the list when the precheck found nothing of this kind. */
  empty?: string;
  children: ReactNode;
}): React.JSX.Element {
  const titleId = useId();
  return (
    <section className="agent-access-settings__plan-group" role="group" aria-labelledby={titleId}>
      <h4 id={titleId}>{title}</h4>
      {note ? <p className="agent-access-settings__row-note" data-tone="warn">{note}</p> : null}
      {empty ? <p className="agent-access-settings__row-note" data-tone="off">{empty}</p> : <ul className="agent-access-settings__plan-rows">{children}</ul>}
    </section>
  );
}

/** One thing the plan could do. Only `ready` and `risky` items carry a checkbox; the rest say why there is none to tick. */
function PlanRow({ mode, locked = false, lead, label, ariaLabel, meta, checked, onToggle, badge, note, children }: {
  mode: Mode;
  /** Open in itself, but waiting on another item of the plan. */
  locked?: boolean;
  lead?: ReactNode;
  label: string;
  ariaLabel: string;
  meta?: ReactNode;
  checked: boolean;
  onToggle(checked: boolean): void;
  badge: ReactNode;
  note?: { tone: Tone; text: string };
  children?: ReactNode;
}): React.JSX.Element {
  const inputId = useId();
  const noteId = useId();
  const open = mode === "ready" || mode === "risky";
  return (
    <li className="agent-access-settings__plan-row" data-mode={mode}>
      <span className="agent-access-settings__plan-check">
        {mode === "done" ? <Tick /> : (
          <input
            id={inputId}
            type="checkbox"
            aria-label={ariaLabel}
            aria-describedby={note ? noteId : undefined}
            checked={checked}
            disabled={!open || locked}
            onChange={(event) => onToggle(event.currentTarget.checked)}
          />
        )}
      </span>
      <div className="agent-access-settings__plan-main">
        {lead}
        <div className="agent-access-settings__plan-copy">
          {mode === "done" ? (
            <div className="agent-access-settings__plan-title"><strong>{label}</strong>{meta}</div>
          ) : (
            <label className="agent-access-settings__plan-title" htmlFor={inputId}><strong>{label}</strong>{meta}</label>
          )}
          {children}
          {note ? <p className="agent-access-settings__row-note" id={noteId} data-tone={note.tone}>{note.text}</p> : null}
        </div>
      </div>
      {badge}
    </li>
  );
}

/** A receipt's own label is the hub's, in the hub's language; the page names what it can recognise itself. */
function receiptLabel(item: RemoteProvisionReceiptItem, plan: RemoteProvisionPlan | undefined, t: WizardCopy, language: Language): string {
  if (item.category === "relay") return t.receiptRelay;
  const client = /claude/iu.test(item.id)
    ? "claude" as const
    : /codex/iu.test(item.id)
      ? "codex" as const
      : /(?:agy|antigravity)/iu.test(item.id)
        ? "agy" as const
        : undefined;
  if (item.category === "mcp" && client) return t.mcpItem(CLIENT_LABEL[client]);
  if (item.category === "instruction" && client) {
    const target = plan?.instructions.find((entry) => entry.client === client);
    return t.instructionItem(CLIENT_LABEL[client], target ? fileName(target.filePath, INSTRUCTION_FILE[client]) : INSTRUCTION_FILE[client]);
  }
  if (item.category === "skill") {
    const skill = plan?.skills.find((entry) => item.id === entry.slug || item.id.endsWith(`:${entry.slug}`));
    if (skill) return skillDisplayName(skill, language);
  }
  return readable(item.label, language) ?? readable(item.id, language) ?? t.category[item.category] ?? "";
}

function Receipts({ result, plan, t, language }: {
  result: RemoteProvisionApplyResult;
  plan: RemoteProvisionPlan | undefined;
  t: WizardCopy;
  language: Language;
}): React.JSX.Element {
  const tally = (status: RemoteProvisionReceiptItem["status"]): number => result.items.filter((item) => item.status === status).length;
  const overall = readable(result.message, language);
  const ordered = [
    ...CATEGORIES.flatMap((category) => result.items.filter((item) => item.category === category)),
    ...result.items.filter((item) => !CATEGORIES.includes(item.category)),
  ];
  return (
    <>
      <p className="agent-access-settings__wizard-lead">{t.summary(tally("applied"), tally("skipped"), tally("failed"))}</p>
      {overall && !result.ok ? <p className="agent-access-settings__notice" data-tone="error">{overall}</p> : null}
      <ul className="agent-access-settings__receipts" aria-label={t.receipts}>
        {ordered.map((item, index) => {
          const message = readable(item.message, language) ?? (item.status === "failed" ? t.failedFallback : undefined);
          return (
            <li key={`${item.category}:${item.id}:${index}`} data-status={item.status}>
              <span className="settings-chip agent-access-settings__receipt-kind">{t.category[item.category] ?? item.category}</span>
              <div className="agent-access-settings__receipt-main">
                <strong>{receiptLabel(item, plan, t, language)}</strong>
                {message ? <p className="agent-access-settings__row-note" data-tone={item.status === "failed" ? "error" : "off"}>{message}</p> : null}
              </div>
              <StatusBadge tone={RECEIPT_TONE[item.status] ?? "off"}>{t.status[item.status] ?? item.status}</StatusBadge>
            </li>
          );
        })}
      </ul>
      <p className="agent-access-settings__wizard-note">{t.undoHint}</p>
    </>
  );
}
