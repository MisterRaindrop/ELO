import { codexEventLabel, codexHookEntries } from "./codex-hook-trust";
import { hookCommand, hookEvents, isMoshiHookCommand, type HookAgent } from "./hook-script";

type JsonObject = Record<string, unknown>;

export const MOSHI_ANTIGRAVITY_HOOK_KEY = "moshi-status";
const ANTIGRAVITY_GROUPED_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

/**
 * Adds Moshi's hook groups to a Claude `settings.json`, Codex `hooks.json`,
 * or Antigravity `~/.gemini/config/hooks.json`.
 * Existing groups (ccmux, orca-status, and anything else) are kept untouched and in place;
 * Moshi's group is appended per event so Codex trust entries keyed by array
 * index (`<event>:<group>:<hook>`) for earlier groups stay valid.
 */
export function addMoshiHooks(source: string | undefined, agent: HookAgent, home: string): string {
  const root = parseConfig(source);
  if (agent === "antigravity") {
    const entry = objectField(root, MOSHI_ANTIGRAVITY_HOOK_KEY);
    for (const event of hookEvents.antigravity) {
      const command = hookCommand(home, "antigravity", event);
      const list = Array.isArray(entry[event]) ? entry[event] as unknown[] : [];
      if (ANTIGRAVITY_GROUPED_EVENTS.has(event)) {
        if (list.some((group) => groupCommands(group).includes(command))) continue;
        const kept = withoutMoshi(list, "antigravity", event, home);
        kept.push({ matcher: "*", hooks: [{ type: "command", command, timeout: 5 }] });
        entry[event] = kept;
      } else {
        if (list.some((hook) => isObject(hook) && hook.command === command)) continue;
        const kept = withoutFlatMoshi(list, "antigravity", event, home);
        kept.push({ type: "command", command, timeout: 5 });
        entry[event] = kept;
      }
    }
    root[MOSHI_ANTIGRAVITY_HOOK_KEY] = entry;
    return `${JSON.stringify(root, null, 2)}\n`;
  }
  const hooks = objectField(root, "hooks");
  for (const event of hookEvents[agent]) {
    const command = hookCommand(home, agent, event);
    const groups = Array.isArray(hooks[event]) ? hooks[event] as unknown[] : [];
    const present = groups.some((group) => groupCommands(group).includes(command));
    if (present) continue;
    // Drop older command spellings from this home before appending.
    const kept = withoutMoshi(groups, agent, event, home);
    kept.push(agent === "claude"
      ? { matcher: "", hooks: [{ type: "command", command, timeout: 5 }] }
      : { hooks: [{ type: "command", command, timeoutSec: 2 }] });
    hooks[event] = kept;
  }
  root.hooks = hooks;
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** Removes only Moshi's hook commands, leaving every other hook and setting as it was. */
export function removeMoshiHooks(source: string | undefined, agent: HookAgent, home?: string): string | undefined {
  if (source === undefined) return undefined;
  const root = parseConfig(source);
  if (agent === "antigravity") {
    if (!isObject(root[MOSHI_ANTIGRAVITY_HOOK_KEY])) return source;
    const entry = root[MOSHI_ANTIGRAVITY_HOOK_KEY];
    let changed = false;
    for (const [event, list] of Object.entries(entry)) {
      if (!Array.isArray(list)) continue;
      const kept = ANTIGRAVITY_GROUPED_EVENTS.has(event)
        ? withoutMoshi(list, "antigravity", event, home)
        : withoutFlatMoshi(list, "antigravity", event, home);
      if (kept.length === list.length && kept.every((item, index) => item === list[index])) continue;
      changed = true;
      if (kept.length === 0) delete entry[event];
      else entry[event] = kept;
    }
    if (!changed) return source;
    const remainingKeys = Object.keys(entry).filter((key) => key !== "enabled");
    if (remainingKeys.length === 0) delete root[MOSHI_ANTIGRAVITY_HOOK_KEY];
    return `${JSON.stringify(root, null, 2)}\n`;
  }
  if (!isObject(root.hooks)) return source;
  const hooks = root.hooks;
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = withoutMoshi(groups, agent, event, home);
    if (kept.length === groups.length && kept.every((group, index) => group === groups[index])) continue;
    changed = true;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (!changed) return source;
  if (Object.keys(hooks).length === 0) delete root.hooks;
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** Events whose Moshi hook is present, in the order they were found. */
export function installedEvents(source: string | undefined, agent: HookAgent, home?: string): string[] {
  if (source === undefined) return [];
  let root: JsonObject;
  try {
    root = parseConfig(source);
  } catch {
    return [];
  }
  if (agent === "antigravity") {
    if (!isObject(root[MOSHI_ANTIGRAVITY_HOOK_KEY])) return [];
    const entry = root[MOSHI_ANTIGRAVITY_HOOK_KEY];
    return hookEvents.antigravity.filter((event) => {
      const list = entry[event];
      if (!Array.isArray(list)) return false;
      if (ANTIGRAVITY_GROUPED_EVENTS.has(event)) {
        return list.some((group) => groupCommands(group).some((command) => isMoshiHookCommand(command, "antigravity", event, home)));
      }
      return list.some((hook) => isObject(hook) && isMoshiHookCommand(hook.command, "antigravity", event, home));
    });
  }
  if (!isObject(root.hooks)) return [];
  const hooks = root.hooks;
  return hookEvents[agent].filter((event) => Array.isArray(hooks[event])
    && (hooks[event] as unknown[]).some((group) => groupCommands(group).some((command) => isMoshiHookCommand(command, agent, event, home))));
}

/**
 * Codex asks the user to review new hooks once and records the decision in
 * `config.toml` as `[hooks.state."<hooks.json>:<event>:<group>:<hook>"]`.
 * Returns Moshi events whose stored approval does not match the current handler content.
 */
export function untrustedCodexEvents(hooksJson: string | undefined, trust: Record<string, { trusted_hash?: string }> | undefined, hooksPath: string, hashes?: Map<string, string>, home?: string): string[] {
  try {
    const events = new Map(hookEvents.codex.map((event) => [codexEventLabel(event), event]));
    const missing = codexHookEntries(hooksJson, hooksPath, home)
      .filter((entry) => entry.own && trust?.[entry.key]?.trusted_hash !== (hashes?.get(entry.key) ?? entry.hash))
      .map((entry) => events.get(entry.key.split(":").at(-3)!)).filter((event): event is string => event !== undefined);
    return [...new Set(missing)];
  } catch { return []; }
}

function parseConfig(source: string | undefined): JsonObject {
  if (source === undefined || !source.trim()) return {};
  const parsed = JSON.parse(source) as unknown;
  if (!isObject(parsed)) throw new Error("配置文件不是 JSON 对象");
  return parsed;
}

function objectField(root: JsonObject, key: string): JsonObject {
  const value = root[key];
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`配置文件中的 ${key} 不是对象`);
  return value;
}

function withoutFlatMoshi(hooks: unknown[], agent: HookAgent, event: string, home?: string): unknown[] {
  return hooks.filter((hook) => !(isObject(hook) && isMoshiHookCommand(hook.command, agent, event, home)));
}

function withoutMoshi(groups: unknown[], agent: HookAgent, event: string, home?: string): unknown[] {
  const kept: unknown[] = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group);
      continue;
    }
    const hooks = group.hooks.filter((hook) => !(isObject(hook) && isMoshiHookCommand(hook.command, agent, event, home)));
    if (hooks.length === group.hooks.length) kept.push(group);
    else if (hooks.length > 0) kept.push({ ...group, hooks });
  }
  return kept;
}

function groupCommands(group: unknown): string[] {
  if (!isObject(group) || !Array.isArray(group.hooks)) return [];
  return group.hooks.map((hook) => isObject(hook) && typeof hook.command === "string" ? hook.command : "");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
