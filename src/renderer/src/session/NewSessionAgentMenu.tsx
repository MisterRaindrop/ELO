// The new-session page's Agent menu: the Agents installed on the chosen host, each one's model and
// thinking depth, the plain shell, and the Agents the host does not have yet with how to install
// them (the command is text to copy; Moshi never runs it).
//
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/agent/AgentLaunchPicker.tsx, AgentLaunchSetupPanel.tsx (an
// agent's models, then its effort) and AgentLaunchInstallPrompt.tsx (an agent the host lacks says so
// and offers its install), drawn with this page's own menu rows instead of Orca's command palette.
import { useState } from "react";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { isBuiltinAgent, terminalAgent, terminalAgents, type TerminalAgentId } from "../../../shared/agent-catalog";
import { isAgentModelId, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import type { CustomAgentDto } from "../../../shared/custom-agents";
import type { NewSessionAgent, NewSessionEffort } from "../../../shared/contracts";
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
  hostName: string;
  /** The host's installed Agents; `loading` while the check runs. */
  detection?: { loading: boolean; result?: AgentDetection };
  /** Claude's or Codex's models from this Mac's CLI catalog (the chosen Agent's only). */
  builtinModels: readonly BrainModelOption[];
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
  t, agent, hostName, detection, builtinModels, launchDefaults, customAgents, model, efforts, shownEffort,
  onAgent, onModel, onEffort, onRefresh, onOpenGuide,
}: NewSessionAgentMenuProps): React.JSX.Element {
  const [moreOpen, setMoreOpen] = useState(false);
  const [installFor, setInstallFor] = useState<TerminalAgentId>();
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const known = detection?.result && !detection.result.error ? new Set(detection.result.installed) : undefined;
  // Claude Code and Codex stay listed as before; another Agent shows once the host is known to have it.
  const others = terminalAgents.filter((entry) => !isBuiltinAgent(entry.id) && launchDefaults?.agents[entry.id]?.enabled !== false);
  const installed = others.filter((entry) => known?.has(entry.id) || entry.id === agent);
  const rest = others.filter((entry) => !installed.includes(entry));

  if (installFor) {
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

  const spec = agent === "shell" ? undefined : terminalAgent(agent);
  const catalogModels = spec && !isBuiltinAgent(spec.id) && spec.modelFlag ? spec.models ?? [] : [];
  const customModel = spec && !isBuiltinAgent(spec.id) && model && !catalogModels.some((entry) => entry.id === model) ? model : undefined;
  const useTyped = (): void => {
    const value = typed.trim();
    if (!isAgentModelId(value)) return;
    onModel(value);
    setTyped("");
  };

  return (
    <>
      <div className="new-session__menu-heading new-session__menu-heading--row">
        <span>{t.launch}</span>
        <button type="button" className="new-session__link-button" disabled={detection?.loading} onClick={onRefresh}>{t.recheck}</button>
      </div>
      {(["claude", "codex"] as const).filter((id) => launchDefaults?.agents[id]?.enabled !== false).map((value) => (
        <MenuItem
          key={value}
          checked={agent === value}
          // Still offered when the check missed it: the user's own shell may find it where the check did not.
          sub={known && !known.has(value) ? t.notInstalledSub(value) : value === "claude" ? t.claudeSub : t.codexSub}
          onSelect={() => onAgent(value)}
        >
          <AgentMark agent={value} />{value === "claude" ? "Claude" : "Codex"}
        </MenuItem>
      ))}
      {installed.map((entry) => (
        <MenuItem key={entry.id} checked={agent === entry.id} sub={known && !known.has(entry.id) ? t.notInstalledSub(entry.launch[0]) : t.agentSub(entry.launch.join(" "))} onSelect={() => onAgent(entry.id)}>
          <AgentMark agent={entry.id} />{entry.label}
        </MenuItem>
      ))}
      <MenuItem checked={agent === "shell"} sub={t.shellSub} onSelect={() => onAgent("shell")}>
        <AgentMark agent="shell" />{t.shell}
      </MenuItem>
      {detection?.loading ? <div className="new-session__menu-note">{t.checkingAgents(hostName)}</div> : null}
      {detection?.result?.error ? <div className="new-session__menu-note new-session__menu-note--error">{detection.result.error}</div> : null}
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
      {spec && isBuiltinAgent(spec.id) ? (
        <>
          <hr />
          <div className="new-session__menu-heading">{t.model}</div>
          <MenuItem checked={!model} sub={t.defaultModelSub} onSelect={() => onModel("")}>{t.defaultModel}</MenuItem>
          {model && !builtinModels.some((option) => option.id === model) ? <MenuItem checked sub={t.otherModel}>{model}</MenuItem> : null}
          {builtinModels.map((option) => (
            <MenuItem key={option.id} checked={model === option.id} onSelect={() => onModel(option.id)}>{option.label}</MenuItem>
          ))}
        </>
      ) : null}
      {spec && !isBuiltinAgent(spec.id) && spec.modelFlag ? (
        <>
          <hr />
          <div className="new-session__menu-heading">{t.model}</div>
          <MenuItem checked={!model} sub={t.defaultModelSub} onSelect={() => onModel("")}>{t.defaultModel}</MenuItem>
          {catalogModels.map((option) => (
            <MenuItem key={option.id} checked={model === option.id} sub={option.id} onSelect={() => onModel(option.id)}>{option.label}</MenuItem>
          ))}
          {customModel ? <MenuItem checked sub={t.otherModel}>{customModel}</MenuItem> : null}
          <form className="new-session__model-input" onSubmit={(event) => { event.preventDefault(); useTyped(); }}>
            <input
              aria-label={t.otherModel}
              placeholder={t.otherModelPlaceholder}
              value={typed}
              aria-invalid={Boolean(typed.trim()) && !isAgentModelId(typed.trim())}
              onChange={(event) => setTyped(event.target.value)}
            />
          </form>
        </>
      ) : null}
      {spec && efforts.length > 1 ? (
        <>
          <hr />
          <div className="new-session__menu-heading">{t.effort}</div>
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
        </>
      ) : null}
    </>
  );
}
