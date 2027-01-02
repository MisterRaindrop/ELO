import type { Language } from "../../../shared/contracts";
import type { StaticSettingsPage } from "../forms/settings-catalog";

export type MenuLanguage = Language;
export type MenuZone = "edit" | "open" | "end";
type Names = Readonly<Record<Language, string>>;

const names = (zh: string, en: string): Names => ({ "zh-CN": zh, en });

interface CommandOptions {
  icon?: string;
  zone?: MenuZone;
  when?: string;
  on?: { flag: string; label: Names; full: Names; find: string };
  check?: string;
  /** M21 kit binding. A live override keeps unbound keys out of the current renderer. */
  key?: string;
  liveKey?: string | null;
  system?: true;
  danger?: true;
  trigger?: true;
  menuId?: "conversation" | "addMenu" | "viewMenu";
  items?: readonly [ChoiceId, ChoiceId, ChoiceId, ...ChoiceId[]];
}

export interface CommandDefinition extends CommandOptions {
  label: Names;
  full: Names;
  find: string;
}

function command(
  zh: string,
  en: string,
  find: string,
  options: CommandOptions & { full?: Names } = {},
): CommandDefinition {
  const label = names(zh, en);
  return { label, full: label, find, ...options };
}

const pin = (full: Names, unpin: Names, when?: string) =>
  command("固定", "Pin", "gd", {
    full,
    icon: "pin",
    zone: "edit",
    when,
    on: { flag: "pinned", label: names("取消固定", "Unpin"), full: unpin, find: "qxgd" },
  });

// Only leaf commands can be children. Choices also have their own permanent palette ids.
const choices = {
  "group.project": command("项目", "Project", "xm axmfz", { full: names("按项目分组", "Group by project") }),
  "group.status": command("状态", "Status", "zt aztfz", { full: names("按状态分组", "Group by status") }),
  "group.none": command("不分组", "None", "bfz", { full: names("取消列表分组", "Ungroup the list") }),
  "sort.recent": command("最近更新", "Recent activity", "zjgx", {
    full: names("按最近更新排序", "Sort by recent activity"),
  }),
  "sort.manual": command("手动排序", "Manual", "sdpx", { full: names("手动排列列表", "Sort manually") }),
  "sort.name": command("名称", "Name", "mc amcpx", { full: names("按名称排序", "Sort by name") }),
};
type ChoiceId = keyof typeof choices;

function page(zh: string, en: string, find: string, icon?: string) {
  return command(zh, en, find, { full: names(`设置 · ${zh}`, `Settings · ${en}`), icon });
}

// Preserve the page ids from settings-catalog. Less frequent pages remain searchable
// in the palette without making each one a permanent navigation item.
export const SETTINGS_COMMANDS = {
  "set.profile": page("个人资料", "Profile", "grzl"),
  "set.appearance": page("外观", "Appearance", "wg"),
  "set.chat": page("聊天", "Chat", "lt"),
  "set.sidebar": page("侧边栏", "Sidebar", "cbl"),
  "set.notifications": page("通知", "Notifications", "tz"),
  "set.shortcuts": page("快捷键", "Shortcuts", "kjj"),
  "set.agentLaunch": page("智能体启动", "Agent launch", "zntqd"),
  "set.providerAccounts": page("供应商账户", "Provider accounts", "gyszh"),
  "set.agents": page("智能体环境", "Agent environment", "znthj"),
  "set.bots": page("机器人", "Bots", "jqr"),
  "set.automation": page("自动化", "Automation", "zdh", "clock"),
  "set.plugins": page("插件", "Plugins", "cj", "grid"),
  "set.knowledge": page("知识库", "Knowledge base", "zsk"),
  "set.stats": page("用量", "Usage", "yl"),
  "set.hosts": page("主机", "Hosts", "zj ssh"),
  "set.phone": page("手机", "Phone", "sj"),
  "set.network": page("网络", "Network", "wl"),
  "set.updates": page("更新", "Updates", "gx"),
  "set.terminal": page("终端", "Terminal", "zd"),
  "set.codeEditor": page("代码编辑器", "Code editor", "dmbjq"),
  "set.git": page("Git", "Git", "git"),
  "set.worktrees": page("工作树", "Worktrees", "gzs"),
  "set.cleanup": page("孤立工作树", "Orphan worktrees", "glgzs"),
  "set.search": page("会话搜索", "Session search", "hhss"),
  "set.floatingWorkspace": page("浮动工作区", "Floating workspace", "fdgzq"),
} satisfies Partial<Record<`set.${StaticSettingsPage}`, CommandDefinition>>;

export const ELO_COMMANDS = {
  // Keep existing palette ids, including punctuation, so saved recents survive the rollout.
  "daily-chat:new": command("新聊天", "New chat", "xlt xjdh", { icon: "plus", key: "⌘N" }),
  "session:new": command("新建会话", "New session", "xjhh", { icon: "plus" }),
  "app.palette": command("命令面板", "Command palette", "mlmb", { icon: "terminal", key: "⇧⌘P", liveKey: "⌘K" }),
  "app.back": command("后退", "Back", "ht", { icon: "arrow-left", key: "⌘[", when: "canGoBack" }),
  "app.forward": command("前进", "Forward", "qj", { icon: "arrow-right", key: "⌘]", when: "canGoForward" }),
  sidebar: command("侧边栏", "Sidebar", "cbl", {
    full: names("显示或隐藏侧栏", "Show or hide the sidebar"),
    icon: "sidebar",
    key: "⌘B",
    liveKey: null,
  }),
  "view.panel": command("右侧栏", "Right panel", "ycl", {
    full: names("显示或隐藏右侧栏", "Show or hide the right panel"),
    icon: "panel",
    key: "⌥⌘B",
    liveKey: null,
    when: "hasPanel",
  }),
  "view:board": command("工作区看板", "Workspace board", "gzqkb", { icon: "grid", key: "⇧⌘B" }),
  "view:terminal": command("终端", "Terminal", "zd", { icon: "terminal", key: "⌘J", liveKey: null }),
  "view:search": command("搜索", "Search", "ss dhss ssdh", {
    full: names("对话搜索", "Session search"),
    icon: "search",
    key: "⌘K",
    liveKey: "⇧⌘F",
  }),
  "view:autopilot": command("Autopilot IDE", "Autopilot IDE", "autopilot", { icon: "sparkles" }),
  "view:bots": command("Bot", "Bots", "bot", { icon: "chat", when: "botsEnabled" }),
  "view:voice": command("语音聊天", "Voice chat", "yylt", { icon: "mic", when: "voiceEnabled" }),
  "runtime-center": command("运行中心", "Runtime center", "yxzx", { icon: "clock", key: "⌥⌘R" }),
  settings: command("设置", "Settings", "sz dksz", {
    full: names("打开设置", "Open settings"),
    icon: "settings",
    key: "⌘,",
  }),
  "check-updates": command("检查更新", "Check updates", "jcgx", {
    full: names("检查更新", "Check for updates"),
    icon: "refresh",
  }),
  "cleanup:worktrees": command("清理工作树", "Clean worktrees", "qlgzs", {
    full: names("清理 worktree…", "Clean up worktrees…"),
    icon: "folder",
  }),
  "host:add": command("添加主机", "Add host", "tjzj", { icon: "plus" }),

  "chat.more": command("更多", "More", "gd", {
    full: names("当前对话菜单", "Conversation menu"),
    icon: "more",
    trigger: true,
    menuId: "conversation",
  }),
  "chat.rename": command("重命名", "Rename", "cmm", {
    full: names("重命名当前对话", "Rename conversation"),
    icon: "edit",
    zone: "edit",
    when: "!archived",
  }),
  "chat.pin": pin(
    names("固定当前对话", "Pin conversation"),
    names("取消固定当前对话", "Unpin conversation"),
    "!archived",
  ),
  "chat.read": command("标为已读", "Mark read", "bwyd", {
    full: names("把当前对话标为已读", "Mark conversation as read"),
    icon: "chat",
    zone: "edit",
    when: "!archived unread",
  }),
  "chat.terminal": command("打开终端", "Open terminal", "dkzd", {
    full: names("在终端继续当前对话", "Continue conversation in terminal"),
    icon: "terminal",
    zone: "open",
    when: "!archived canHandoff",
  }),
  "chat.copy-link": command("复制链接", "Copy link", "fzlj", {
    full: names("复制对话提示链接", "Copy conversation prompt link"),
    icon: "copy",
    zone: "open",
    when: "!archived hasLink",
  }),
  "chat.fork": command("分叉", "Fork", "fc", {
    full: names("从当前对话分叉", "Fork conversation"),
    icon: "branch",
    zone: "open",
    when: "!archived canFork",
  }),
  "chat.share": command("共享", "Share", "gx", {
    full: names("共享当前对话", "Share conversation"),
    icon: "link",
    zone: "open",
    when: "!archived canShare",
  }),
  "chat.stop": command("停止", "Stop", "tz", {
    full: names("停止当前对话", "Stop conversation"),
    icon: "stop",
    zone: "end",
    when: "running !archived",
  }),
  "chat.archive": command("归档", "Archive", "gd", {
    full: names("归档当前对话", "Archive conversation"),
    icon: "archive",
    zone: "end",
    when: "!archived archivable",
  }),
  "chat.restore": command("还原", "Restore", "hy", {
    full: names("还原已归档的对话", "Restore archived conversation"),
    icon: "refresh",
    zone: "end",
    when: "archived",
  }),
  "chat.delete": command("删除", "Delete", "sc", {
    full: names("删除当前对话", "Delete conversation"),
    icon: "trash",
    zone: "end",
    danger: true,
    on: {
      flag: "archived",
      label: names("永久删除", "Delete permanently"),
      full: names("永久删除已归档的对话", "Permanently delete archived conversation"),
      find: "yjsc",
    },
  }),

  "message.copy": command("复制", "Copy", "fz", {
    full: names("复制消息", "Copy message"),
    icon: "copy",
    zone: "open",
  }),
  "message.fork": command("从这里分叉", "Fork here", "czlfc", {
    full: names("从选中的消息分叉", "Fork from selected message"),
    icon: "branch",
    zone: "open",
    when: "canFork",
  }),
  "message.rewind": command("回退到这里", "Rewind here", "htdzl", {
    full: names("回退到选中的消息", "Rewind to selected message"),
    icon: "refresh",
    zone: "end",
    when: "mine canRewind",
  }),

  "project.new": command("新建会话", "New session", "xjhh", {
    full: names("在当前项目新建会话", "New session in project"),
    icon: "plus",
    zone: "edit",
  }),
  "project.rename": command("重命名", "Rename", "cmm", {
    full: names("重命名当前项目", "Rename project"),
    icon: "edit",
    zone: "edit",
    when: "canRename",
  }),
  "project.pin": pin(names("固定当前项目", "Pin project"), names("取消固定当前项目", "Unpin project")),
  "project.reveal": command("在访达中显示", "Reveal locally", "zfdzxs", {
    full: names("在访达中显示当前项目", "Reveal project in Finder"),
    icon: "folder",
    zone: "open",
    when: "local",
  }),
  "project.copy-path": command("复制路径", "Copy path", "fzlj", {
    full: names("复制项目路径", "Copy project path"),
    icon: "copy",
    zone: "open",
  }),
  "project.remove": command("移除", "Remove", "yc", {
    full: names("从列表移除当前项目", "Remove project from list"),
    icon: "x",
    zone: "end",
  }),

  "file.preview": command("打开", "Open", "dk", {
    full: names("打开选中的文件", "Open selected file"),
    icon: "file",
    zone: "open",
  }),
  "file.to-chat": command("添加到聊天", "Attach", "tjdlt", {
    full: names("把文件添加到聊天", "Attach selected file to chat"),
    icon: "chat",
    zone: "open",
    when: "canAttach",
  }),
  "file.download": command("下载", "Download", "xz", {
    full: names("下载选中的文件", "Download selected file"),
    icon: "download",
    zone: "open",
    when: "remote",
  }),
  "file.copy-path": command("复制路径", "Copy path", "fzlj", {
    full: names("复制文件路径", "Copy file path"),
    icon: "copy",
    zone: "open",
  }),
  "file.delete": command("删除", "Delete", "sc", {
    full: names("删除选中的文件", "Delete selected file"),
    icon: "trash",
    zone: "end",
    when: "canDelete",
    danger: true,
  }),

  "terminal.rename": command("重命名", "Rename", "cmm", {
    full: names("重命名终端", "Rename terminal"),
    icon: "edit",
    zone: "edit",
  }),
  "terminal.clear": command("清屏", "Clear", "qp", {
    full: names("清空终端屏幕", "Clear terminal"),
    icon: "refresh",
    zone: "edit",
  }),
  "terminal.find": command("查找", "Find", "cz", {
    full: names("在终端中查找", "Find in terminal"),
    icon: "search",
    key: "⌘F",
    zone: "open",
  }),
  "terminal.split": command("向右分屏", "Split right", "xyfp", {
    full: names("向右分屏打开终端", "Split terminal right"),
    icon: "split",
    key: "⌘D",
    zone: "open",
    when: "canSplitRight",
  }),
  "terminal.split-down": command("向下分屏", "Split down", "xxfp", {
    full: names("向下分屏打开终端", "Split terminal down"),
    icon: "split",
    key: "⇧⌘D",
    zone: "open",
    when: "canSplitDown",
  }),
  "terminal.close": command("关闭", "Close", "gb", {
    full: names("关闭终端", "Close terminal"),
    icon: "x",
    zone: "end",
  }),

  "tab.rename": command("重命名", "Rename", "cmm", {
    full: names("重命名标签页", "Rename tab"),
    icon: "edit",
    zone: "edit",
    when: "canRename",
  }),
  "tab.reload": command("重新加载", "Reload", "cxjz", {
    full: names("重新加载标签页", "Reload tab"),
    icon: "refresh",
    zone: "edit",
    when: "browser",
  }),
  "tab.duplicate": command("复制", "Duplicate", "fz", {
    full: names("复制当前标签页", "Duplicate tab"),
    icon: "copy",
    zone: "open",
    when: "browser",
  }),
  "tab.close": command("关闭", "Close", "gb", { full: names("关闭当前标签页", "Close tab"), icon: "x", zone: "end" }),
  "tab.close-others": command("关闭其他", "Close others", "gbqt", {
    full: names("关闭其他标签页", "Close other tabs"),
    icon: "x",
    zone: "end",
    when: "otherTabs",
  }),

  "text.cut": command("剪切", "Cut", "jq", { icon: "edit", key: "⌘X", system: true, when: "selection editable" }),
  "text.copy": command("复制", "Copy", "fz", {
    full: names("复制选中内容", "Copy selection"),
    icon: "copy",
    key: "⌘C",
    system: true,
    when: "selection",
  }),
  "text.paste": command("粘贴", "Paste", "zt", { icon: "clip", key: "⌘V", system: true, when: "editable" }),
  "text.all": command("全选", "Select all", "qx", { icon: "check", key: "⌘A", system: true }),

  "list.filter": command("显示方式", "View options", "xsfs", { icon: "sliders", trigger: true, menuId: "viewMenu" }),
  "list.group": command("分组方式", "Group by", "fzfs", {
    full: names("列表分组方式", "Group the list"),
    items: ["group.project", "group.status", "group.none"],
  }),
  "list.sort": command("排序方式", "Sort by", "pxfs", {
    full: names("列表排序方式", "Sort the list"),
    items: ["sort.recent", "sort.manual", "sort.name"],
  }),
  "list.archived": command("只看已归档", "Archived only", "zkygd", { check: "onlyArchived", when: "archivable" }),
  ...choices,

  "input.add": command("添加", "Add", "tj", {
    full: names("添加附件", "Add attachments"),
    icon: "plus",
    trigger: true,
    menuId: "addMenu",
  }),
  "input.file": command("文件或图片", "Files", "wjhtp tjwj", {
    full: names("添加文件或图片", "Attach files or images"),
    icon: "clip",
  }),
  "input.folder": command("文件夹", "Folder", "wjj tjwjj", {
    full: names("添加文件夹", "Attach folder"),
    icon: "folder",
  }),
  "input.model": command("模型", "Model", "mx qhmx", {
    full: names("切换模型", "Switch model"),
    icon: "sparkles",
    key: "⌘/",
    liveKey: null,
    when: "hasModels",
  }),
  "input.access": command("权限", "Permissions", "qx qhqx", {
    full: names("切换权限", "Change permissions"),
    icon: "shield",
    when: "hasPermissions",
  }),
  "input.voice": command("语音", "Voice", "yy yysr", {
    full: names("语音输入", "Voice input"),
    icon: "mic",
    when: "voiceEnabled",
  }),
  "input.send": command("发送", "Send", "fs", {
    full: names("发送消息", "Send message"),
    icon: "arrow-up",
    when: "canSend",
  }),
  ...SETTINGS_COMMANDS,
};

export type CommandId = keyof typeof ELO_COMMANDS;

interface MenuDefinition {
  kind: "nav" | "bar" | "object" | "text" | "view" | "add" | "settings";
  object?: Names;
  groups: readonly (readonly CommandId[])[];
}

// M13: the row trigger references the same object menu as a context click. There
// is no second list of row actions to drift out of sync with the context menu.
export const ELO_MENUS = {
  sidebar: { kind: "nav", groups: [["daily-chat:new", "set.automation", "set.plugins"], ["settings"]] },
  topbarLeft: { kind: "bar", groups: [["sidebar", "app.back", "app.forward", "view:search"]] },
  topbarRight: { kind: "bar", groups: [["view.panel"]] },
  composer: {
    kind: "bar",
    groups: [
      ["input.add", "input.model"],
      ["input.access", "input.voice", "input.send"],
    ],
  },
  addMenu: { kind: "add", groups: [["input.file", "input.folder"]] },
  rowActions: { kind: "bar", groups: [["chat.more"]] },
  conversation: {
    kind: "object",
    object: names("对话", "Conversation"),
    groups: [
      ["chat.rename", "chat.pin", "chat.read"],
      ["chat.terminal", "chat.copy-link", "chat.fork", "chat.share"],
      ["chat.stop", "chat.archive", "chat.restore", "chat.delete"],
    ],
  },
  message: {
    kind: "object",
    object: names("消息", "Message"),
    groups: [["message.copy", "message.fork"], ["message.rewind"]],
  },
  project: {
    kind: "object",
    object: names("项目", "Project"),
    groups: [
      ["project.new", "project.rename", "project.pin"],
      ["project.reveal", "project.copy-path"],
      ["project.remove"],
    ],
  },
  file: {
    kind: "object",
    object: names("文件", "File"),
    groups: [["file.preview", "file.to-chat", "file.download", "file.copy-path"], ["file.delete"]],
  },
  terminal: {
    kind: "object",
    object: names("终端", "Terminal"),
    groups: [
      ["terminal.rename", "terminal.clear"],
      ["terminal.find", "terminal.split", "terminal.split-down"],
      ["terminal.close"],
    ],
  },
  tab: {
    kind: "object",
    object: names("标签页", "Tab"),
    groups: [["tab.rename", "tab.reload"], ["tab.duplicate"], ["tab.close", "tab.close-others"]],
  },
  text: { kind: "text", groups: [["text.cut", "text.copy", "text.paste", "text.all"]] },
  listHeader: { kind: "bar", groups: [["list.filter"]] },
  viewMenu: { kind: "view", groups: [["list.group", "list.sort", "list.archived"]] },
  settings: {
    kind: "settings",
    groups: [
      ["set.appearance", "set.sidebar", "set.notifications", "set.shortcuts"],
      ["set.agentLaunch", "set.providerAccounts", "set.bots"],
      ["set.terminal", "set.worktrees"],
      ["set.hosts", "set.phone", "set.updates"],
    ],
  },
} as const satisfies Record<string, MenuDefinition>;

export type MenuId = keyof typeof ELO_MENUS;
export type ObjectMenuId = { [K in MenuId]: (typeof ELO_MENUS)[K]["kind"] extends "object" ? K : never }[MenuId];

export const commandIds = Object.keys(ELO_COMMANDS) as CommandId[];

/** Localize without retaining a reference to renderer state or a command handler. */
export function commandLabels(id: CommandId, language: Language, flags: Readonly<Record<string, boolean>> = {}) {
  const command = ELO_COMMANDS[id];
  const active = command.on && flags[command.on.flag] ? command.on : command;
  return {
    label: active.label[language],
    full: active.full[language],
    find: active.find,
    key: command.liveKey === undefined ? command.key : (command.liveKey ?? undefined),
  };
}

/** The portable kit manifest describes the standard bindings, not the live overrides. */
export function toMenuKitAuditManifest(language: Language = "zh-CN") {
  const commands = Object.fromEntries(
    commandIds.map((id) => {
      const { label, full, on, liveKey, menuId, ...fields } = ELO_COMMANDS[id];
      return [
        id,
        {
          ...fields,
          label: label[language],
          full: full[language],
          ...(on && { on: { flag: on.flag, label: on.label[language] } }),
        },
      ] as const;
    }),
  );
  const menus = Object.fromEntries(
    Object.entries(ELO_MENUS).map(
      ([id, menu]) =>
        [
          id,
          {
            kind: menu.kind,
            ...("object" in menu && { object: menu.object[language] }),
            groups: menu.groups,
          },
        ] as const,
    ),
  );
  return { commands, menus };
}
