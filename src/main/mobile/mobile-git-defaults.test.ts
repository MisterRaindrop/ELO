import { describe, expect, it, vi } from "vitest";
import { defaultGitActionsSettings, type GitActionsSettings } from "../../shared/git-actions";
import { createMobileGitDefaultsHandlers } from "./mobile-git-defaults";

const defaultSnapshot = {
  showAiActions: true,
  draftByDefault: false,
  aiAgent: "claude",
  availableAgents: ["claude", "codex"],
};

function fixture(initial = defaultGitActionsSettings()) {
  let settings = initial;
  const getSettings = vi.fn(async () => settings);
  const saveSettings = vi.fn(async (next: GitActionsSettings) => {
    settings = next;
  });
  let writing = Promise.resolve();
  const updateSettings = (change: (current: GitActionsSettings) => GitActionsSettings) => {
    const task = writing.then(async () => {
      const next = change(await getSettings());
      await saveSettings(next);
      return next;
    });
    writing = task.then(() => undefined, () => undefined);
    return task;
  };
  return { getSettings, saveSettings, handlers: createMobileGitDefaultsHandlers({ getSettings, updateSettings }) };
}

describe("mobile Git defaults", () => {
  it("returns the exact snapshot and reads the current desktop settings each time", async () => {
    const { getSettings, saveSettings, handlers } = fixture();
    expect(await handlers.get()).toEqual(defaultSnapshot);

    const desktop = defaultGitActionsSettings();
    desktop.enabled = false;
    desktop.prCreationDefaults.draft = true;
    desktop.actions.pullRequest.agent = "codex";
    getSettings.mockResolvedValueOnce(desktop);
    expect(await handlers.get()).toEqual({
      showAiActions: false,
      draftByDefault: true,
      aiAgent: "codex",
      availableAgents: ["claude", "codex"],
    });
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("uses desktop defaults for missing or invalid stored fields", async () => {
    const { getSettings, handlers } = fixture();
    const legacySettings: unknown = { enabled: "off", actions: { pullRequest: { agent: "unknown" } } };
    getSettings.mockResolvedValueOnce(legacySettings as GitActionsSettings);
    expect(await handlers.get()).toEqual(defaultSnapshot);
  });

  it("merges each partial update and accepts either built-in agent", async () => {
    const { handlers } = fixture();
    expect(await handlers.save({ showAiActions: false })).toEqual({ ...defaultSnapshot, showAiActions: false });
    expect(await handlers.save({ draftByDefault: true })).toEqual({ ...defaultSnapshot, showAiActions: false, draftByDefault: true });
    expect(await handlers.save({ aiAgent: "codex" })).toEqual({
      ...defaultSnapshot, showAiActions: false, draftByDefault: true, aiAgent: "codex",
    });
    expect(await handlers.save({ showAiActions: true, draftByDefault: false, aiAgent: "claude" })).toEqual(defaultSnapshot);
  });

  it("preserves custom recipes on flag saves and keeps all templates and commands on an agent save", async () => {
    const desktop = defaultGitActionsSettings();
    desktop.customAgentCommand = "/opt/bin/desktop-drafter --prompt {prompt}";
    desktop.actions = {
      commitMessage: { agent: "custom", commandInputTemplate: "Desktop commit\n{basePrompt}" },
      pullRequest: { agent: "custom", commandInputTemplate: "Desktop PR\n{basePrompt}" },
      fixChecks: { commandInputTemplate: "Fix checks\n{basePrompt}" },
      resolveComments: { commandInputTemplate: "Resolve comments\n{basePrompt}" },
    };
    desktop.agents.codex = { model: "custom-model", effort: "high" };
    desktop.prCreationDefaults = { draft: false, generateDetailsOnOpen: true, openAfterCreate: true };
    const original = structuredClone(desktop);
    const { handlers, saveSettings } = fixture(desktop);

    expect(await handlers.get()).toEqual({ ...defaultSnapshot, aiAgent: "custom" });
    const afterFlags = { ...original, enabled: false, prCreationDefaults: { ...original.prCreationDefaults, draft: true } };
    expect(await handlers.save({ showAiActions: false, draftByDefault: true })).toEqual({
      ...defaultSnapshot, showAiActions: false, draftByDefault: true, aiAgent: "custom",
    });
    expect(saveSettings).toHaveBeenLastCalledWith(afterFlags);

    expect(await handlers.save({ aiAgent: "codex" })).toMatchObject({ aiAgent: "codex" });
    expect(saveSettings).toHaveBeenLastCalledWith({
      ...afterFlags,
      actions: { ...afterFlags.actions, pullRequest: { ...afterFlags.actions.pullRequest, agent: "codex" } },
    });
    expect(desktop).toEqual(original);
  });

  it("returns the committed snapshot and treats an empty patch as a read", async () => {
    const { getSettings, saveSettings, handlers } = fixture();
    expect(await handlers.save({ showAiActions: false })).toEqual({ ...defaultSnapshot, showAiActions: false });
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(await handlers.save({})).toEqual({ ...defaultSnapshot, showAiActions: false });
    expect(saveSettings).toHaveBeenCalledTimes(1);
  });

  it("preserves both patches when saves overlap", async () => {
    const { handlers } = fixture();
    const [first, second] = await Promise.all([
      handlers.save({ showAiActions: false }),
      handlers.save({ draftByDefault: true, aiAgent: "codex" }),
    ]);
    expect(first).toEqual({ ...defaultSnapshot, showAiActions: false });
    expect(second).toEqual({ ...defaultSnapshot, showAiActions: false, draftByDefault: true, aiAgent: "codex" });
    expect(await handlers.get()).toEqual(second);
  });

  it.each([
    { input: null, message: "Invalid Git defaults request." },
    { input: [], message: "Invalid Git defaults request." },
    { input: "codex", message: "Invalid Git defaults request." },
    { input: { showAiActions: "false", draftByDefault: true }, message: "Invalid showAiActions." },
    { input: { showAiActions: undefined }, message: "Invalid showAiActions." },
    { input: { draftByDefault: 1 }, message: "Invalid draftByDefault." },
    { input: { draftByDefault: null }, message: "Invalid draftByDefault." },
    { input: { aiAgent: "custom" }, message: "Invalid aiAgent." },
    { input: { aiAgent: "gemini" }, message: "Invalid aiAgent." },
    { input: { aiAgent: " codex " }, message: "Invalid aiAgent." },
    { input: { aiAgent: ["claude"] }, message: "Invalid aiAgent." },
    { input: { aiAgent: "claude", customAgentCommand: "private command" }, message: "Unknown field in Git defaults request." },
  ])("rejects invalid patches before reading or writing (case $#)", async ({ input, message }) => {
    const { getSettings, saveSettings, handlers } = fixture();
    await expect(handlers.save(input)).rejects.toHaveProperty("message", message);
    expect(getSettings).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("sanitizes read errors and avoids writing if the current settings could not be loaded", async () => {
    const { getSettings, saveSettings, handlers } = fixture();
    getSettings.mockRejectedValue(new Error("Cannot read /private/profile/git-actions.json"));

    await expect(handlers.get()).rejects.toHaveProperty("message", "Could not read Git defaults on the Mac.");
    await expect(handlers.save({ draftByDefault: true })).rejects.toHaveProperty("message", "Could not save Git defaults on the Mac.");
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("sanitizes save errors and keeps processing saves after a failure", async () => {
    const { saveSettings, handlers } = fixture();
    saveSettings.mockRejectedValueOnce(new Error("Cannot write desktop command with token=private"));

    await expect(handlers.save({ showAiActions: false })).rejects.toHaveProperty("message", "Could not save Git defaults on the Mac.");
    expect(await handlers.save({ draftByDefault: true })).toEqual({ ...defaultSnapshot, draftByDefault: true });
  });
});
