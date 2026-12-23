import { useCallback, useEffect, useState } from "react";
import { gitActionChannels, type GitActionsSettings } from "../../../../shared/git-actions";

export type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

// Async so a refused call (a channel the bridge does not offer) arrives as a rejection the caller
// handles, never as a throw inside a React effect that takes the whole window down.
export const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);

/** The main process's message without Electron's "Error invoking remote method …" wrapper. */
export function invokeErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, "");
}

/** 设置 › Git announces a save in the window, so an open Git sidebar shows or hides its AI buttons at once. */
export const gitActionsSettingsChangedEvent = "moshi:git-actions-settings-changed";

export function announceGitActionsSettings(settings: GitActionsSettings): void {
  window.dispatchEvent(new CustomEvent<GitActionsSettings>(gitActionsSettingsChangedEvent, { detail: settings }));
}

/** 设置 › Git as the main process keeps it; null until read, or when it could not be read. */
export function useGitActionsSettings(invoke: Invoke, active = true): GitActionsSettings | null {
  const [settings, setSettings] = useState<GitActionsSettings | null>(null);
  const reload = useCallback(() => {
    void invoke<GitActionsSettings>(gitActionChannels.settingsGet).then((value) => setSettings(value ?? null), () => setSettings(null));
  }, [invoke]);
  useEffect(() => {
    if (!active) return;
    reload();
    const onChanged = (event: Event): void => setSettings((event as CustomEvent<GitActionsSettings>).detail);
    window.addEventListener(gitActionsSettingsChangedEvent, onChanged);
    return () => window.removeEventListener(gitActionsSettingsChangedEvent, onChanged);
  }, [active, reload]);
  return settings;
}

/** Commit messages being written, per host and repository: they survive turning to another sidebar and back. */
export const commitMessageDrafts = new Map<string, string>();
