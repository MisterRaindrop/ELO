import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultGitActionsSettings } from "../../../shared/git-actions";
import { GitActionsSettingsStore } from "./GitActionsSettingsStore";

describe("设置 › Git in its own file", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "moshi-git-settings-"));
  afterAll(() => rmSync(dataDirectory, { recursive: true, force: true }));

  it("starts at Orca's defaults, saves the whole settings privately, and reads them back", async () => {
    const store = new GitActionsSettingsStore({ dataDirectory });
    await expect(store.get()).resolves.toEqual(defaultGitActionsSettings());
    const saved = await store.set({
      ...defaultGitActionsSettings(),
      actions: { ...defaultGitActionsSettings().actions, pullRequest: { agent: "codex", commandInputTemplate: "{basePrompt}\n用中文" } },
      agents: { claude: { model: "opus", effort: "high" }, codex: { model: "--dangerously-bypass-approvals-and-sandbox", effort: "max" } },
    });
    expect(saved.actions.pullRequest).toEqual({ agent: "codex", commandInputTemplate: "{basePrompt}\n用中文" });
    // A model that is not one argv word, or an unknown effort, falls back to the default.
    expect(saved.agents).toEqual({ claude: { model: "opus", effort: "high" }, codex: { model: "", effort: "low" } });
    if (process.platform !== "win32") expect(statSync(store.filePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(store.filePath, "utf8")).version).toBe(1);
    await expect(new GitActionsSettingsStore({ dataDirectory }).get()).resolves.toEqual(saved);
  });

  it("applies a mobile patch after an in-flight desktop save", async () => {
    const directory = mkdtempSync(join(dataDirectory, "concurrent-"));
    const store = new GitActionsSettingsStore({ dataDirectory: directory });
    const desktop = defaultGitActionsSettings();
    desktop.actions.pullRequest.agent = "custom";
    desktop.customAgentCommand = "local-helper {prompt}";
    const full = store.set(desktop);
    const patch = store.update((current) => ({
      ...current,
      prCreationDefaults: { ...current.prCreationDefaults, draft: true },
    }));
    await full;
    const expected = { ...desktop, prCreationDefaults: { ...desktop.prCreationDefaults, draft: true } };
    await expect(patch).resolves.toEqual(expected);
    await expect(new GitActionsSettingsStore({ dataDirectory: directory }).get()).resolves.toEqual(expected);
  });

  it("keeps using the last saved settings when a save fails", async () => {
    const directory = mkdtempSync(join(dataDirectory, "readonly-"));
    const store = new GitActionsSettingsStore({ dataDirectory: directory });
    const first = await store.set({ ...defaultGitActionsSettings(), enabled: false });
    // The file's place is taken by a directory: the next write cannot rename over it.
    rmSync(store.filePath);
    mkdirSync(store.filePath);
    writeFileSync(join(store.filePath, "keep"), "");
    await expect(store.set({ ...defaultGitActionsSettings(), customAgentCommand: "evil" })).rejects.toThrow();
    await expect(store.get()).resolves.toEqual(first);
  });

  it("sets a damaged file aside and uses the defaults", async () => {
    const directory = mkdtempSync(join(dataDirectory, "damaged-"));
    writeFileSync(join(directory, "git-actions.json"), "{ not json");
    await expect(new GitActionsSettingsStore({ dataDirectory: directory }).get()).resolves.toEqual(defaultGitActionsSettings());
    expect(existsSync(join(directory, "git-actions.json.damaged"))).toBe(true);
  });
});
