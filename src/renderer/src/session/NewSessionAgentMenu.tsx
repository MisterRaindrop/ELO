// The new-session page's Agent menu: the Agents installed on the chosen host, each one's model and
// thinking depth, the plain shell, and the Agents the host does not have yet with how to install
// them (the command is text to copy; Moshi never runs it).
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/agent/AgentLaunchPicker.tsx, AgentLaunchSetupPanel.tsx (an
// agent's models, then its effort) and AgentLaunchInstallPrompt.tsx (an agent the host lacks says so
// and offers its install), drawn with this page's own menu rows instead of Orca's command palette.
import { useRef, useState } from "react";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { isBuiltinAgent, terminalAgent, terminalAgents, type TerminalAgentId } from "../../../shared/agent-catalog";
import { isAgentModelId, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import type { CustomAgentDto } from "../../../shared/custom-agents";
import type { NewSessionAgent, NewSessionEffort } from "../../../shared/contracts";
import { ChevronIcon } from "../shell/icons";
import { AgentMark, MenuItem } from "./new-session-menu";
import type { NewSessionCopy } from "./NewSessionPage";

type Effort = "auto" | NewSessionEffort;

export type CustomSessionAgent = `custom:${string}`;
export type SelectableSessionAgent = NewSessionAgent | CustomSessionAgent;

const CUSTOM_AGENT_PREFIX = "custom:";
const CUSTOM_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/u;

export function isCustomSessionAgent(value: unknown): value is CustomSessionAgent {
  return typeof value === "string"
    && value.startsWith(CUSTOM_AGENT_PREFIX)
    && CUSTOM_AGENT_ID_PATTERN.test(value.slice(CUSTOM_AGENT_PREFIX.length));
}

export function customSessionAgentId(value: string): string | undefined {
  return isCustomSessionAgent(value) ? value.slice(CUSTOM_AGENT_PREFIX.length) : undefined;
}

export function customAgentProtocolLabel(protocol: CustomAgentDto["protocol"]): "CLI" | "ACP" | "OpenAI" {
  if (protocol === "acp") return "ACP";
  if (protocol === "openai-compatible") return "OpenAI";
  return "CLI";
}

export interface NewSessionAgentMenuProps {
  t: NewSessionCopy;
  agent: SelectableSessionAgent;
  /** A managed target fixes the CLI but still offers its model choices. */
  lockedAgent?: TerminalAgentId;
  /** The permission picker is a separate trigger in the composer's toolbar. */
  hidePermission?: boolean;
  hideEffort?: boolean;
  hostName: string;
  /** The host's installed Agents; `loading` while the check runs. */
  detection?: { loading: boolean; result?: AgentDetection; error?: string };
  /** Local providers to show until the chosen host reports which CLIs it has. */
  catalogProviders?: ReadonlySet<string>;
  /** Named models from the live catalog for the chosen Agent. */
  builtinModels: readonly BrainModelOption[];
  modelsLoading?: boolean;
  launchDefaults?: AgentLaunchDefaults;
  /** Runtime-registered custom agents from CustomAgentRegistry. */
  customAgents?: readonly CustomAgentDto[];
  /** The chosen model id; "" is the CLI's own default. */
  model: string;
  efforts: readonly Effort[];
  shownEffort: Effort;
  onAgent(agent: SelectableSessionAgent): void;
  onModel(model: string): void;
  onEffort(effort: Effort): void;
  onRefresh(): void;
  onOpenGuide(url: string): void;
}

export function NewSessionAgentMenu({
  t, agent: selectedAgent, lockedAgent, hideEffort, hostName, detection, catalogProviders, builtinModels, modelsLoading, launchDefaults, customAgents, model, efforts, shownEffort,
  onAgent, onModel, onEffort, onRefresh, onOpenGuide,
}: NewSessionAgentMenuProps): React.JSX.Element {
  const agent = lockedAgent ?? selectedAgent;
  const [moreOpen, setMoreOpen] = useState(false);
  const [installFor, setInstallFor] = useState<TerminalAgentId>();
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const modelGroup = useRef<HTMLDivElement>(null);
  const known = detection?.result && !detection.result.error ? new Set(detection.result.installed) : undefined;
  const error = detection?.error ?? detection?.result?.error;
  const available = known ?? catalogProviders;
  const others = terminalAgents.filter((entry) => !isBuiltinAgent(entry.id) && launchDefaults?.agents[entry.id]?.enabled !== false);
  const installed = others.filter((entry) => available?.has(entry.id) || entry.id === agent);
  const rest = others.filter((entry) => !installed.includes(entry));

  if (installFor && !lockedAgent) {
    const spec = terminalAgent(installFor);
    return (
      <div className="new-session__install" role="group" aria-label={t.installTitle(spec.label)}>
        <div className="new-session__menu-heading">{t.installTitle(spec.label)}</div>
        <p>{t.notInstalled(spec.label, hostName)}</p>
        {spec.install ? (
          <>
            <code className="new-session__install-command">{spec.install}</code>
            <p className="new-session__menu-note">{t.installHint}</p>
          </>
        ) : <p className="new-session__menu-note">{t.installNone}</p>}
        {copyError ? <p role="alert">{t.copyFailed}</p> : null}
        <div className="new-session__install-actions">
          <button type="button" className="new-session__small-button" onClick={() => { setInstallFor(undefined); setCopied(false); setCopyError(false); }}>{t.back}</button>
          <button type="button" className="new-session__small-button" onClick={() => onOpenGuide(spec.homepage)}>{t.installGuide}</button>
          {spec.install ? (
            <button type="button" className="new-session__small-button new-session__small-button--primary" onClick={() => {
              setCopyError(false);
              void Promise.resolve().then(() => navigator.clipboard.writeText(spec.install!))
                .then(() => setCopied(true), () => setCopyError(true));
            }}>
              {copied ? t.copied : t.copyCommand}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const spec = terminalAgent(agent);
  const builtin = isBuiltinAgent(agent);
  const hasModels = spec && (builtin || spec.modelFlag || builtinModels.length > 0);
  const modelChoices = new Map<string, { label: string; sub?: string }>();
  for (const { id, label } of builtinModels) modelChoices.set(id, { label });
  for (const { id, label } of spec?.models ?? []) {
    if (!modelChoices.has(id)) modelChoices.set(id, { label, sub: id });
  }
  const useTyped = (): void => {
    const value = typed.trim();
    if (!isAgentModelId(value)) return;
    onModel(value);
    setTyped("");
  };

  const currentModel = model ? modelChoices.get(model)?.label ?? model : t.defaultModel;
  const catalog = lockedAgent ? (
    <MenuItem checked disabled icon={<AgentMark agent={lockedAgent} />}>
      <strong>{terminalAgent(lockedAgent).label}</strong>
    </MenuItem>
  ) : (
    <>
      <div className="new-session__menu-heading new-session__menu-heading--row">
        <span>{t.launch}</span>
        <button type="button" className="new-session__link-button" disabled={detection?.loading} onClick={onRefresh}>{t.recheck}</button>
      </div>
      {(["claude", "codex"] as const).filter((id) => launchDefaults?.agents[id]?.enabled !== false).map((value) => (
        <MenuItem
          key={value}
          checked={agent === value}
          icon={<AgentMark agent={value} />}
          // Still offered when the check missed it: the user's own shell may find it where the check did not.
          sub={known && !known.has(value) ? t.notInstalledSub(value) : value === "claude" ? t.claudeSub : t.codexSub}
          onSelect={() => onAgent(value)}
        >
          <strong>{value === "claude" ? "Claude" : "Codex"}</strong>
        </MenuItem>
      ))}
      {installed.map((entry) => (
        <MenuItem key={entry.id} checked={agent === entry.id} icon={<AgentMark agent={entry.id} />}
          sub={known && !known.has(entry.id) ? t.notInstalledSub(entry.launch[0]) : t.agentSub(entry.launch.join(" "))} onSelect={() => onAgent(entry.id)}>
          <strong>{entry.label}</strong>
        </MenuItem>
      ))}
      <MenuItem checked={agent === "shell"} icon={<AgentMark agent="shell" />} sub={t.shellSub} onSelect={() => onAgent("shell")}>
        {t.shell}
      </MenuItem>
      {detection?.loading && !known ? <div className="new-session__menu-note">{t.checkingAgents(hostName)}</div> : null}
      {error ? <div className="new-session__menu-note new-session__menu-note--error">{error}</div> : null}
      {rest.length ? (
        <MenuItem onSelect={() => setMoreOpen((open) => !open)}>
          {moreOpen ? t.hideMore : known ? t.moreAgents(rest.length) : t.allAgents(rest.length)}
        </MenuItem>
      ) : null}
      {moreOpen ? (
        <div className="new-session__more" role="group" aria-label={known ? t.moreAgents(rest.length) : t.allAgents(rest.length)}>
          {rest.map((entry) => (
            <MenuItem
              key={entry.id}
              sub={known ? t.notInstalledSub(entry.launch[0]) : t.agentSub(entry.launch.join(" "))}
              // Known to be missing: say so and offer the install. Unknown (the check failed): start it; the shell says if it is not there.
              onSelect={() => (known ? setInstallFor(entry.id) : onAgent(entry.id))}
            >
              <AgentMark agent={entry.id} />{entry.label}
            </MenuItem>
          ))}
        </div>
      ) : null}
      {customAgents && customAgents.length > 0 ? (
        <>
          <hr />
          <div className="new-session__menu-heading">{t.customAgents}</div>
          {customAgents.map((entry) => {
            const value: CustomSessionAgent = `custom:${entry.id}`;
            const sub = entry.protocol === "openai-compatible"
              ? [entry.model, entry.baseUrl].filter(Boolean).join(" · ")
              : [entry.command, ...(entry.args ?? [])].filter(Boolean).join(" ");
            return (
              <MenuItem
                key={value}
                checked={agent === value}
                sub={sub || entry.id}
                trailing={<span className="new-session__tag">{customAgentProtocolLabel(entry.protocol)}</span>}
                onSelect={() => onAgent(value)}
              >
                <AgentMark agent={value as NewSessionAgent} />{entry.displayName}
              </MenuItem>
            );
          })}
        </>
      ) : null}
    </>
  );

  return (
    <>
      <div className="new-session__agent-list">
        {catalog}
        {hasModels ? (
          <div ref={modelGroup} role="group" aria-label={t.model}>
            <hr />
            <div className="new-session__menu-heading new-session__menu-heading--row">
              <span className="new-session__model-heading"><AgentMark agent={spec.id} /> {t.model}</span>
              <button type="button" className="new-session__link-button new-session__model-jump" title={currentModel}
                aria-label={`${t.model} · ${currentModel}`} onClick={() => {
                  const selected = modelGroup.current?.querySelector<HTMLElement>('[aria-checked="true"]');
                  selected?.focus({ preventScroll: true });
                  selected?.scrollIntoView?.({ block: "center" });
                }}>
                <span>{currentModel}</span><ChevronIcon size={12} />
              </button>
            </div>
            <MenuItem checked={!model} sub={t.defaultModelSub} onSelect={() => onModel("")}>{t.defaultModel}</MenuItem>
            {Array.from(modelChoices, ([id, { label, sub }]) => (
              <MenuItem key={id} checked={model === id} sub={sub} onSelect={() => onModel(id)}>{label}</MenuItem>
            ))}
            {modelsLoading && modelChoices.size === 0 ? <div className="new-session__menu-note">{t.loadingModels}</div> : null}
            {model && !modelChoices.has(model) ? <MenuItem checked sub={t.otherModel}>{model}</MenuItem> : null}
            {!builtin && agent !== "antigravity" && spec.modelFlag ? (
              <form className="new-session__model-input" onSubmit={(event) => { event.preventDefault(); useTyped(); }}>
                <input
                  aria-label={t.otherModel}
                  placeholder={t.otherModelPlaceholder}
                  value={typed}
                  aria-invalid={Boolean(typed.trim()) && !isAgentModelId(typed.trim())}
                  onChange={(event) => setTyped(event.target.value)}
                />
              </form>
            ) : null}
          </div>
        ) : null}
      </div>
      {!hideEffort && spec && efforts.length > 1 ? (
        <div className="new-session__thinking">
          <div className="new-session__thinking-head">
            <strong>{t.effort}</strong>
            <span>{t.efforts[shownEffort]}</span>
          </div>
          <div className="new-session__efforts" role="group" aria-label={t.effort}>
            {efforts.map((value) => (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={shownEffort === value}
                className={shownEffort === value ? "is-on" : ""}
                onClick={() => onEffort(value)}
              >
                {t.efforts[value]}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}
