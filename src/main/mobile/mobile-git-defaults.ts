import { normalizeGitActionsSettings, type GitActionsSettings, type GitDraftAgent } from "../../shared/git-actions";

export interface MobileGitDefaultsSnapshot {
  showAiActions: boolean;
  draftByDefault: boolean;
  aiAgent: string;
  availableAgents: string[];
}

export interface MobileGitDefaultsDeps {
  getSettings(): GitActionsSettings | Promise<GitActionsSettings>;
  updateSettings(change: (current: GitActionsSettings) => GitActionsSettings): Promise<GitActionsSettings>;
}

const availableAgents = ["claude", "codex"] as const satisfies readonly GitDraftAgent[];
type MobileGitAgent = (typeof availableAgents)[number];
type MobileGitDefaultsPatch = Partial<{
  showAiActions: boolean;
  draftByDefault: boolean;
  aiAgent: MobileGitAgent;
}>;

function isMobileGitAgent(value: unknown): value is MobileGitAgent {
  return availableAgents.some((agent) => agent === value);
}

function parsePatch(input: unknown): MobileGitDefaultsPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid Git defaults request.");
  }

  const patch: MobileGitDefaultsPatch = {};
  for (const [field, value] of Object.entries(input)) {
    switch (field) {
      case "showAiActions":
      case "draftByDefault":
        if (typeof value !== "boolean") throw new Error(`Invalid ${field}.`);
        patch[field] = value;
        break;
      case "aiAgent":
        if (!isMobileGitAgent(value)) throw new Error("Invalid aiAgent.");
        patch.aiAgent = value;
        break;
      default:
        throw new Error("Unknown field in Git defaults request.");
    }
  }
  return patch;
}

export function createMobileGitDefaultsHandlers(deps: MobileGitDefaultsDeps) {
  async function readSettings(): Promise<GitActionsSettings> {
    try {
      return normalizeGitActionsSettings(await deps.getSettings());
    } catch {
      throw new Error("Could not read Git defaults on the Mac.");
    }
  }

  function snapshot(settings: GitActionsSettings): MobileGitDefaultsSnapshot {
    return {
      showAiActions: settings.enabled,
      draftByDefault: settings.prCreationDefaults.draft,
      aiAgent: settings.actions.pullRequest.agent,
      availableAgents: [...availableAgents],
    };
  }

  async function get(): Promise<MobileGitDefaultsSnapshot> {
    return snapshot(await readSettings());
  }

  return {
    get,
    async save(input: unknown): Promise<MobileGitDefaultsSnapshot> {
      const { showAiActions, draftByDefault, aiAgent } = parsePatch(input);
      if (showAiActions === undefined && draftByDefault === undefined && aiAgent === undefined) return get();
      try {
        const saved = await deps.updateSettings((current) => ({
          ...current,
          enabled: showAiActions ?? current.enabled,
          prCreationDefaults: {
            ...current.prCreationDefaults,
            draft: draftByDefault ?? current.prCreationDefaults.draft,
          },
          actions: {
            ...current.actions,
            pullRequest: {
              ...current.actions.pullRequest,
              agent: aiAgent ?? current.actions.pullRequest.agent,
            },
          },
        }));
        return snapshot(saved);
      } catch {
        throw new Error("Could not save Git defaults on the Mac.");
      }
    },
  };
}
