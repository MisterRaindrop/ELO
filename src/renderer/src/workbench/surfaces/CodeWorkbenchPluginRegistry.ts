import type { CodeEditorSettings } from "../../../../shared/code-editor-settings";
import type { Language } from "../../../../shared/contracts";

type ToggleSetting = { [K in keyof CodeEditorSettings]: CodeEditorSettings[K] extends boolean ? K : never }[keyof CodeEditorSettings];

export interface CodeWorkbenchPlugin {
  id: string;
  name: Record<Language, string>;
  description: Record<Language, string>;
  kind: "tool" | "toggle" | "view";
  icon: string;
  defaultEnabled: boolean;
  settingKey?: ToggleSetting;
  openActionId?: string;
  badgeCount?: number;
}

export const BUILTIN_CODE_PLUGINS: readonly CodeWorkbenchPlugin[] = [
  {
    id: "git-graph", name: { "zh-CN": "Git 提交图", en: "Git Graph" },
    description: { "zh-CN": "查看分支历史并对比两次提交", en: "Browse branch history and compare commits" },
    kind: "tool", icon: "⑂", defaultEnabled: true, openActionId: "git-graph",
  },
  {
    id: "todo-tree", name: { "zh-CN": "待办事项", en: "TODO Tree" },
    description: { "zh-CN": "按文件浏览 TODO、FIXME 和 BUG 标记", en: "Browse TODO, FIXME and BUG comments by file" },
    kind: "view", icon: "☷", defaultEnabled: true, openActionId: "todo",
  },
  {
    id: "inline-blame", name: { "zh-CN": "行尾 Git Blame", en: "Inline Git Blame" },
    description: { "zh-CN": "在光标行尾显示提交作者与时间", en: "Show the commit author and age on the active line" },
    kind: "toggle", icon: "◷", defaultEnabled: true, settingKey: "showInlineBlame",
  },
  {
    id: "git-gutter", name: { "zh-CN": "Git 变更色条", en: "Git Gutter" },
    description: { "zh-CN": "在行号旁标出新增、修改和删除", en: "Mark added, modified and deleted lines in the gutter" },
    kind: "toggle", icon: "▏", defaultEnabled: true, settingKey: "showGitGutter",
  },
  {
    id: "lsp-diagnostics", name: { "zh-CN": "问题", en: "Problems" },
    description: { "zh-CN": "查看语言服务器报告的诊断并跳转到代码", en: "Review language server diagnostics and jump to their source" },
    kind: "view", icon: "⚠", defaultEnabled: true, openActionId: "problems", settingKey: "lspEnabled",
  },
  {
    id: "voice-input", name: { "zh-CN": "语音输入", en: "Voice Input" },
    description: { "zh-CN": "在编辑器中使用语音输入", en: "Use voice input in the editor" },
    kind: "toggle", icon: "♪", defaultEnabled: true, settingKey: "voicePluginEnabled",
  },
];

export class CodePluginRegistry {
  private readonly plugins = new Map<string, CodeWorkbenchPlugin>();

  constructor(initial: readonly CodeWorkbenchPlugin[] = BUILTIN_CODE_PLUGINS) {
    initial.forEach(plugin => this.register(plugin));
  }

  register(plugin: CodeWorkbenchPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  unregister(id: string): boolean {
    return this.plugins.delete(id);
  }

  list(): CodeWorkbenchPlugin[] {
    return Array.from(this.plugins.values());
  }

  get(id: string): CodeWorkbenchPlugin | undefined {
    return this.plugins.get(id);
  }
}
