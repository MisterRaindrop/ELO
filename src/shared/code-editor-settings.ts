export type InlineAiProvider = "deepseek" | "openai" | "gemini" | "claude" | "custom";

export const INLINE_AI_PROVIDERS: readonly InlineAiProvider[] = [
  "deepseek",
  "openai",
  "gemini",
  "claude",
  "custom",
] as const;

export interface InlineAiProviderMeta {
  id: InlineAiProvider;
  label: string;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: readonly string[];
  secretId: string;
  envVar: string;
}

export const INLINE_AI_PROVIDER_META: Record<InlineAiProvider, InlineAiProviderMeta> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    secretId: "deepseek",
    envVar: "DEEPSEEK_API_KEY",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    suggestedModels: ["gpt-4o-mini", "gpt-4o", "gpt-4.1", "o3-mini"],
    secretId: "openai",
    envVar: "OPENAI_API_KEY",
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
    secretId: "gemini",
    envVar: "GEMINI_API_KEY",
  },
  claude: {
    id: "claude",
    label: "Claude",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-5",
    suggestedModels: ["claude-sonnet-4-5", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"],
    secretId: "claude",
    envVar: "ANTHROPIC_API_KEY",
  },
  custom: {
    id: "custom",
    label: "OpenAI 兼容",
    defaultBaseUrl: "",
    defaultModel: "",
    suggestedModels: [],
    secretId: "openai-compatible",
    envVar: "OPENAI_COMPATIBLE_API_KEY",
  },
};

export type CodeShortcutAction =
  | "inlineAi"
  | "addToContext"
  | "quickOpen"
  | "goToSymbol"
  | "goToLine"
  | "findReferences"
  | "goToDefinition"
  | "navigateBack"
  | "navigateForward"
  | "nextDiff"
  | "prevDiff"
  | "toggleSidebar"
  | "closeTab"
  | "globalSearch"
  | "saveFile";

export const CODE_SHORTCUT_ACTIONS: readonly CodeShortcutAction[] = [
  "inlineAi",
  "addToContext",
  "quickOpen",
  "goToSymbol",
  "goToLine",
  "findReferences",
  "goToDefinition",
  "navigateBack",
  "navigateForward",
  "nextDiff",
  "prevDiff",
  "toggleSidebar",
  "closeTab",
  "globalSearch",
  "saveFile",
] as const;

export const CODE_SHORTCUT_LABELS: Record<
  CodeShortcutAction,
  { "zh-CN": string; en: string; hint?: { "zh-CN": string; en: string } }
> = {
  inlineAi: {
    "zh-CN": "Cursor 行级原位对话 / 编辑",
    en: "Inline AI chat & edit",
    hint: { "zh-CN": "在当前代码行下方直接展开对话与改代码面板", en: "Open inline AI chat/edit directly below the line" },
  },
  addToContext: {
    "zh-CN": "加入终端上下文胶囊",
    en: "Add selection to terminal context",
    hint: { "zh-CN": "收集多处代码片段并一键发给左侧终端 Agent", en: "Collect code snippets and send to the active terminal" },
  },
  quickOpen: { "zh-CN": "快速打开文件", en: "Quick Open file" },
  goToSymbol: { "zh-CN": "文件内符号跳转 (Outline)", en: "Go to symbol in file" },
  goToLine: { "zh-CN": "跳转到指定行", en: "Go to line" },
  findReferences: { "zh-CN": "查找所有引用", en: "Find all references" },
  goToDefinition: { "zh-CN": "跳转到定义", en: "Go to definition" },
  navigateBack: { "zh-CN": "代码跳转后退", en: "Navigate back" },
  navigateForward: { "zh-CN": "代码跳转前进", en: "Navigate forward" },
  nextDiff: { "zh-CN": "Diff 下一处变更", en: "Next diff hunk" },
  prevDiff: { "zh-CN": "Diff 上一处变更", en: "Previous diff hunk" },
  toggleSidebar: { "zh-CN": "展开 / 收起左侧抽屉", en: "Toggle file/Git sidebar" },
  closeTab: { "zh-CN": "关闭当前代码标签", en: "Close active file tab" },
  globalSearch: { "zh-CN": "全仓搜索", en: "Global search" },
  saveFile: { "zh-CN": "保存当前文件", en: "Save file" },
};

export type CodeKeyPreset = "personal" | "vscode";

export const PERSONAL_CODE_SHORTCUTS: Record<CodeShortcutAction, string> = {
  inlineAi: "Meta+K",
  addToContext: "Meta+L",
  quickOpen: "Meta+P",
  goToSymbol: "Meta+Shift+O",
  goToLine: "Alt+L",
  findReferences: "Control+G",
  goToDefinition: "F12",
  navigateBack: "Meta+[",
  navigateForward: "Meta+]",
  nextDiff: "Alt+F5",
  prevDiff: "Alt+Shift+F5",
  toggleSidebar: "Meta+B",
  closeTab: "Meta+W",
  globalSearch: "Meta+Shift+F",
  saveFile: "Meta+S",
};

export const VSCODE_DEFAULT_SHORTCUTS: Record<CodeShortcutAction, string> = {
  inlineAi: "Meta+K",
  addToContext: "Meta+L",
  quickOpen: "Meta+P",
  goToSymbol: "Meta+Shift+O",
  goToLine: "Control+G",
  findReferences: "Shift+F12",
  goToDefinition: "F12",
  navigateBack: "Control+-",
  navigateForward: "Control+Shift+-",
  nextDiff: "Alt+F5",
  prevDiff: "Alt+Shift+F5",
  toggleSidebar: "Meta+B",
  closeTab: "Meta+W",
  globalSearch: "Meta+Shift+F",
  saveFile: "Meta+S",
};

export type InlineAiTransport = "api" | "agent";
export type InlineAiDefaultMode = "ask" | "edit";

export type LspLanguageId = "cpp" | "python" | "java" | "typescript" | "go" | "rust";

export const LSP_LANGUAGE_IDS: readonly LspLanguageId[] = [
  "cpp",
  "python",
  "java",
  "typescript",
  "go",
  "rust",
] as const;

export interface CodeEditorSettings {
  fontSize: number;
  tabSize: 2 | 4;
  autoSave: boolean;
  renderWhitespace: "none" | "selection" | "all";
  diffHideUnchanged: boolean;
  diffIgnoreTrimWhitespace: boolean;
  showInlineBlame: boolean;
  showGitGutter: boolean;
  todoTags: string[];
  pinnedSidebarViews: string[];
  keyPreset: CodeKeyPreset;
  shortcuts: Record<CodeShortcutAction, string>;
  inlineAiTransport: InlineAiTransport;
  inlineAiDefaultMode: InlineAiDefaultMode;
  inlineAiProvider: InlineAiProvider;
  inlineAiModels: Record<InlineAiProvider, string>;
  inlineAiBaseUrls: Record<InlineAiProvider, string>;
  lspEnabled: boolean;
  lspCustomPaths: Record<LspLanguageId, string>;
  lspCompileCommandsPath: string;
  voicePluginEnabled: boolean;
}

export const defaultCodeEditorSettings: CodeEditorSettings = {
  fontSize: 13,
  tabSize: 2,
  autoSave: true,
  renderWhitespace: "selection",
  diffHideUnchanged: true,
  diffIgnoreTrimWhitespace: false,
  showInlineBlame: true,
  showGitGutter: true,
  todoTags: ["TODO", "FIXME", "BUG", "HACK", "XXX"],
  pinnedSidebarViews: ["files", "search", "git", "plugins"],
  keyPreset: "personal",
  shortcuts: { ...PERSONAL_CODE_SHORTCUTS },
  inlineAiTransport: "api",
  inlineAiDefaultMode: "ask",
  inlineAiProvider: "deepseek",
  inlineAiModels: {
    deepseek: INLINE_AI_PROVIDER_META.deepseek.defaultModel,
    openai: INLINE_AI_PROVIDER_META.openai.defaultModel,
    gemini: INLINE_AI_PROVIDER_META.gemini.defaultModel,
    claude: INLINE_AI_PROVIDER_META.claude.defaultModel,
    custom: "",
  },
  inlineAiBaseUrls: {
    deepseek: INLINE_AI_PROVIDER_META.deepseek.defaultBaseUrl,
    openai: INLINE_AI_PROVIDER_META.openai.defaultBaseUrl,
    gemini: INLINE_AI_PROVIDER_META.gemini.defaultBaseUrl,
    claude: INLINE_AI_PROVIDER_META.claude.defaultBaseUrl,
    custom: "",
  },
  lspEnabled: true,
  lspCustomPaths: {
    cpp: "",
    python: "",
    java: "",
    typescript: "",
    go: "",
    rust: "",
  },
  lspCompileCommandsPath: "",
  voicePluginEnabled: true,
};

export const CODE_EDITOR_SETTINGS_STORAGE_KEY = "moshi-hub.code-editor-settings.v1";
const CODE_EDITOR_SETTINGS_EVENT = "moshi-hub:code-editor-settings-changed";

function isInlineAiProvider(value: unknown): value is InlineAiProvider {
  return typeof value === "string" && (INLINE_AI_PROVIDERS as readonly string[]).includes(value);
}

export function normalizeCodeEditorSettings(raw: unknown): CodeEditorSettings {
  const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const preset: CodeKeyPreset = obj.keyPreset === "vscode" ? "vscode" : "personal";
  const baseShortcuts = preset === "vscode" ? VSCODE_DEFAULT_SHORTCUTS : PERSONAL_CODE_SHORTCUTS;
  const rawShortcuts =
    typeof obj.shortcuts === "object" && obj.shortcuts !== null
      ? (obj.shortcuts as Record<string, unknown>)
      : {};
  const shortcuts = { ...baseShortcuts };
  for (const action of CODE_SHORTCUT_ACTIONS) {
    if (typeof rawShortcuts[action] === "string" && rawShortcuts[action].trim()) {
      shortcuts[action] = rawShortcuts[action].trim();
    }
  }

  const rawModels =
    typeof obj.inlineAiModels === "object" && obj.inlineAiModels !== null
      ? (obj.inlineAiModels as Record<string, unknown>)
      : {};
  const rawUrls =
    typeof obj.inlineAiBaseUrls === "object" && obj.inlineAiBaseUrls !== null
      ? (obj.inlineAiBaseUrls as Record<string, unknown>)
      : {};
  const inlineAiModels = { ...defaultCodeEditorSettings.inlineAiModels };
  const inlineAiBaseUrls = { ...defaultCodeEditorSettings.inlineAiBaseUrls };
  for (const provider of INLINE_AI_PROVIDERS) {
    if (typeof rawModels[provider] === "string") {
      inlineAiModels[provider] = rawModels[provider].trim();
    }
    if (typeof rawUrls[provider] === "string") {
      inlineAiBaseUrls[provider] = rawUrls[provider].trim();
    }
  }

  const fontSize =
    typeof obj.fontSize === "number" && Number.isFinite(obj.fontSize)
      ? Math.max(11, Math.min(22, Math.round(obj.fontSize)))
      : defaultCodeEditorSettings.fontSize;
  const tabSize: 2 | 4 = obj.tabSize === 4 ? 4 : 2;
  const renderWhitespace =
    obj.renderWhitespace === "none" || obj.renderWhitespace === "all" || obj.renderWhitespace === "selection"
      ? obj.renderWhitespace
      : defaultCodeEditorSettings.renderWhitespace;
  const todoTags = Array.isArray(obj.todoTags)
    ? obj.todoTags.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((t) => t.trim())
    : defaultCodeEditorSettings.todoTags;
  const pinnedSidebarViews = Array.isArray(obj.pinnedSidebarViews)
    ? obj.pinnedSidebarViews.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : defaultCodeEditorSettings.pinnedSidebarViews;

  const rawLspPaths =
    typeof obj.lspCustomPaths === "object" && obj.lspCustomPaths !== null
      ? (obj.lspCustomPaths as Record<string, unknown>)
      : {};
  const lspCustomPaths = { ...defaultCodeEditorSettings.lspCustomPaths };
  for (const lang of LSP_LANGUAGE_IDS) {
    if (typeof rawLspPaths[lang] === "string") {
      lspCustomPaths[lang] = rawLspPaths[lang].trim();
    }
  }

  return {
    fontSize,
    tabSize,
    autoSave: typeof obj.autoSave === "boolean" ? obj.autoSave : defaultCodeEditorSettings.autoSave,
    renderWhitespace,
    diffHideUnchanged:
      typeof obj.diffHideUnchanged === "boolean"
        ? obj.diffHideUnchanged
        : defaultCodeEditorSettings.diffHideUnchanged,
    diffIgnoreTrimWhitespace:
      typeof obj.diffIgnoreTrimWhitespace === "boolean"
        ? obj.diffIgnoreTrimWhitespace
        : defaultCodeEditorSettings.diffIgnoreTrimWhitespace,
    showInlineBlame:
      typeof obj.showInlineBlame === "boolean"
        ? obj.showInlineBlame
        : defaultCodeEditorSettings.showInlineBlame,
    showGitGutter:
      typeof obj.showGitGutter === "boolean"
        ? obj.showGitGutter
        : defaultCodeEditorSettings.showGitGutter,
    todoTags: todoTags.length > 0 ? todoTags : [...defaultCodeEditorSettings.todoTags],
    pinnedSidebarViews:
      pinnedSidebarViews.length > 0 ? pinnedSidebarViews : [...defaultCodeEditorSettings.pinnedSidebarViews],
    keyPreset: preset,
    shortcuts,
    inlineAiTransport: obj.inlineAiTransport === "agent" ? "agent" : "api",
    inlineAiDefaultMode: obj.inlineAiDefaultMode === "edit" ? "edit" : "ask",
    inlineAiProvider: isInlineAiProvider(obj.inlineAiProvider)
      ? obj.inlineAiProvider
      : defaultCodeEditorSettings.inlineAiProvider,
    inlineAiModels,
    inlineAiBaseUrls,
    lspEnabled: typeof obj.lspEnabled === "boolean" ? obj.lspEnabled : defaultCodeEditorSettings.lspEnabled,
    lspCustomPaths,
    lspCompileCommandsPath:
      typeof obj.lspCompileCommandsPath === "string"
        ? obj.lspCompileCommandsPath.trim()
        : defaultCodeEditorSettings.lspCompileCommandsPath,
    voicePluginEnabled:
      typeof obj.voicePluginEnabled === "boolean"
        ? obj.voicePluginEnabled
        : defaultCodeEditorSettings.voicePluginEnabled,
  };
}

export function loadCodeEditorSettings(): CodeEditorSettings {
  try {
    const raw = globalThis.window?.localStorage?.getItem(CODE_EDITOR_SETTINGS_STORAGE_KEY);
    if (!raw) return normalizeCodeEditorSettings({});
    return normalizeCodeEditorSettings(JSON.parse(raw));
  } catch {
    return normalizeCodeEditorSettings({});
  }
}

export function saveCodeEditorSettings(next: CodeEditorSettings): CodeEditorSettings {
  const normalized = normalizeCodeEditorSettings(next);
  try {
    globalThis.window?.localStorage?.setItem(
      CODE_EDITOR_SETTINGS_STORAGE_KEY,
      JSON.stringify(normalized),
    );
    globalThis.window?.dispatchEvent(
      new CustomEvent(CODE_EDITOR_SETTINGS_EVENT, { detail: normalized }),
    );
  } catch {
    // ignore storage errors in restricted environments
  }
  return normalized;
}

export function subscribeCodeEditorSettings(
  listener: (settings: CodeEditorSettings) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onCustom = (event: Event): void => {
    const detail = (event as CustomEvent<CodeEditorSettings>).detail;
    listener(detail ?? loadCodeEditorSettings());
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key === CODE_EDITOR_SETTINGS_STORAGE_KEY) {
      listener(loadCodeEditorSettings());
    }
  };
  window.addEventListener(CODE_EDITOR_SETTINGS_EVENT, onCustom);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CODE_EDITOR_SETTINGS_EVENT, onCustom);
    window.removeEventListener("storage", onStorage);
  };
}

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift"]);

function canonicalEventKey(event: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  // On macOS, Alt+<letter> produces special unicode chars (e.g. Alt+L => ¬); fall back to event.code!
  if (event.code.startsWith("Key") && event.code.length === 4) {
    return event.code.slice(3).toUpperCase();
  }
  if (event.code.startsWith("Digit") && event.code.length === 6) {
    return event.code.slice(5);
  }
  if (event.code === "BracketLeft") return "[";
  if (event.code === "BracketRight") return "]";
  if (event.code === "Minus") return "-";
  if (event.code === "Equal") return "=";
  if (event.code === "Backslash") return "\\";
  if (event.code === "Slash") return "/";
  if (/^F\d{1,2}$/u.test(event.key)) return event.key;
  if (event.key.length === 1) return event.key.toUpperCase();
  return event.key;
}

export function shortcutFromKeyboardEvent(event: KeyboardEvent): string | null {
  const key = canonicalEventKey(event);
  if (!key) return null;
  const parts: string[] = [];
  if (event.metaKey) parts.push("Meta");
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (parts.length === 0 && !/^F\d{1,2}$/u.test(key)) return null;
  parts.push(key);
  return parts.join("+");
}

export function matchesCodeShortcut(event: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const parsed = combo.split("+").map((p) => p.trim()).filter(Boolean);
  if (parsed.length === 0) return false;
  const needMeta = parsed.includes("Meta");
  const needCtrl = parsed.includes("Control");
  const needAlt = parsed.includes("Alt");
  const needShift = parsed.includes("Shift");
  const targetKey = parsed[parsed.length - 1];
  const actualKey = canonicalEventKey(event);
  if (!actualKey) return false;
  return (
    event.metaKey === needMeta &&
    event.ctrlKey === needCtrl &&
    event.altKey === needAlt &&
    event.shiftKey === needShift &&
    actualKey.toUpperCase() === targetKey.toUpperCase()
  );
}

export function formatShortcutCombo(combo: string): string {
  if (!combo) return "";
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return "";
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  let out = "";
  if (mods.has("Control")) out += "⌃";
  if (mods.has("Alt")) out += "⌥";
  if (mods.has("Shift")) out += "⇧";
  if (mods.has("Meta")) out += "⌘";
  return `${out}${key}`;
}
