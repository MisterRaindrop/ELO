import type { Language } from "../../shared/contracts";
import type { BotConversationRecord } from "../../shared/bot-contracts";
import { MOSHI_KB_WRITE_TOOLS, MOSHI_MCP_READ_ONLY_TOOLS } from "../mcp/MoshiMcpServer";
import { MOSHI_MCP_NAME } from "../mcp/mcp-access";

/**
 * Hard read-only enforcement for Agent tools and shell commands.
 *
 * The policy is an allowlist: a command passes only when every part of it is a
 * known inspection command used without a mutating flag. Anything the parser
 * does not understand (command substitution, `;`/`&&` chains, heredocs, output
 * redirection, environment prefixes, unknown programs) is refused.
 */
export interface ReadOnlyVerdict {
  allowed: boolean;
  /** Why the command was refused; shown to the user and returned to the Agent. */
  reason?: string;
}

/** The composer's 只读 level: a direct chat at read-only, or a group without a lead or with a read-only lead. */
// Codex is only told "rejected" when a command is refused, so the note says up front what passes.
export const READ_ONLY_AGENT_NOTE = "（Moshi 只读模式：只能读取和检查。写文件、联网、安装依赖、修改 git 或容器状态的工具和命令会在执行前被拦截，不要尝试。"
  + "每次只运行一条简单的只读命令，如 ls、cat、head、tail、grep、rg、find、wc、git status / diff / log / show，"
  + "以及只读的 gh 命令（gh pr list / view / diff / checks、gh run list / view、gh issue list / view、gh repo view、gh api 的 GET 请求），可以用管道接 grep、head、sort、wc、jq；"
  + "不要写 if、for、&&、; 等 shell 脚本，也不要用 python、node、awk 等解释器，这些都会被拦截。"
  // Claude Code's Bash tool records its working directory in its own temp file after every command;
  // the read-only sandbox refuses that write, so each command ends with this line and exit code 1.
  + "命令输出末尾如果多出一行 `operation not permitted: …/cwd-…`、退出码为 1，那是沙箱拦下了工具自己的临时文件，命令本身的输出是完整的，按输出判断即可。）";

export function conversationIsReadOnly(conversation: Pick<BotConversationRecord, "kind" | "approvalLevel" | "leadBotId" | "leadLevel"> | undefined): boolean {
  if (!conversation) return true;
  if (conversation.kind === "direct") return conversation.approvalLevel === "readonly";
  return !conversation.leadBotId || conversation.leadLevel === "readonly";
}

const allow: ReadOnlyVerdict = { allowed: true };
const deny = (reason: string): ReadOnlyVerdict => ({ allowed: false, reason });

/** Claude Code tools that only read, ask, or plan. Everything else (Write, Edit, MCP tools, web access) is refused. */
const readOnlyTools = new Set([
  "Read", "Glob", "Grep", "LS", "NotebookRead", "TodoRead", "AskUserQuestion",
  "BashOutput", "TaskOutput", "ExitPlanMode", "EnterPlanMode", "ToolSearch",
]);

/** Decides one Claude Code tool call from its structured name and input. */
export function readOnlyToolVerdict(toolName: string, input: unknown, language?: Language): ReadOnlyVerdict {
  if (toolName === "Bash") {
    const command = input && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
    if (typeof command !== "string") return deny((language === "en" ? "The Bash call is missing a command." : "Bash 调用缺少命令"));
    if ((input as Record<string, unknown>).run_in_background === true) return deny((language === "en" ? "Read-only mode blocks background commands." : "只读模式不允许后台命令"));
    return readOnlyCommandVerdict(command, language);
  }
  if (readOnlyTools.has(toolName)) return allow;
  if (/^(?:Write|Edit|MultiEdit|NotebookEdit)$/u.test(toolName)) return deny((language === "en" ? `${toolName} modifies files.` : `${toolName} 会修改文件`));
  if (/^(?:WebFetch|WebSearch)$/u.test(toolName)) return deny((language === "en" ? `${toolName} accesses the network.` : `${toolName} 会访问网络`));
  const moshiPrefix = `mcp__${MOSHI_MCP_NAME}__`;
  if (toolName.startsWith(moshiPrefix)) {
    const shortName = toolName.slice(moshiPrefix.length);
    if (MOSHI_MCP_READ_ONLY_TOOLS.has(shortName)) return allow;
    if (MOSHI_KB_WRITE_TOOLS.has(shortName)) return deny((language === "en" ? `Read-only mode blocks writing to the knowledge base (${toolName}).` : `只读模式不允许写入知识库（${toolName}）`));
    if (/^memory_(?:save|remove)$/u.test(shortName)) return deny((language === "en" ? `Read-only mode blocks modifying the Bot's notebook (${toolName}).` : `只读模式不允许修改 Bot 记事本（${toolName}）`));
    if (/^schedule_(?:save|toggle|run_now)$/u.test(shortName)) return deny((language === "en" ? "Read-only mode blocks changing or triggering schedules." : "只读模式不允许修改或触发定时计划"));
    if (/^item_(?:add|set|comment|link)$/u.test(shortName)) return deny((language === "en" ? `Read-only mode blocks changes to items (${toolName}).` : `只读模式不允许修改事项（${toolName}）`));
  }
  if (toolName.startsWith("mcp__")) return deny((language === "en" ? `The side effects of MCP tool ${toolName} are unknown.` : `MCP 工具 ${toolName} 的副作用未知`));
  return deny((language === "en" ? `Unknown tool ${toolName}.` : `未知工具 ${toolName}`));
}

/** Decides one Codex command; it reports either an argv array or a shell string. */
export function readOnlyCodexCommandVerdict(command: unknown, platform = process.platform, language?: Language): ReadOnlyVerdict {
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    const argv = command as string[];
    // `bash -lc "<script>"` wraps the real command.
    if (argv.length === 3 && /^(?:\/bin\/|\/usr\/bin\/)?(?:bash|zsh|sh)$/u.test(argv[0]) && /^-l?c$/u.test(argv[1])) return readOnlyCommandVerdict(argv[2], language);
    if (!argv[0]?.trim()) return deny((language === "en" ? "Empty command." : "空命令"));
    if (argv.some((arg) => /[\u0000\r\n]/u.test(arg))) return deny((language === "en" ? "The command contains unrecognized control characters." : "命令包含无法识别的控制字符"));
    if (argv.join(" ").length > 4_000) return deny((language === "en" ? "The command is too long to verify as read-only." : "命令过长，无法确认只读"));
    // The OS receives argv directly, including native path separators and apostrophes.
    return segmentVerdict(argv, platform === "win32", language);
  }
  if (typeof command === "string") {
    // Codex 0.16x reports the whole line, e.g. `/bin/zsh -lc 'cat notes.txt'`; judge the wrapped script.
    const wrapped = command.trim().match(/^(?:\/bin\/|\/usr\/bin\/)?(?:bash|zsh|sh) -l?c (.+)$/su);
    const script = wrapped ? singleShellWord(wrapped[1]) : undefined;
    return readOnlyCommandVerdict(script ?? command, language);
  }
  return deny((language === "en" ? "Unrecognized command format." : "命令格式无法识别"));
}

/**
 * The value of `text` when it is exactly one shell word: either a single unquoted safe word
 * (no whitespace or shell metacharacters, e.g. `pwd` in `/bin/zsh -lc pwd`) or quoted pieces
 * ('…', "…" or adjacent pieces such as 'a'\''b'); undefined otherwise. Double quotes with `$`,
 * backquotes or backslashes are not unwrapped, so anything that would expand stays as written
 * and is judged (and refused) as the shell line.
 */
function singleShellWord(text: string): string | undefined {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(text)) return text;
  let value = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return undefined;
      value += text.slice(index + 1, end);
      index = end + 1;
    } else if (char === "\"") {
      const end = text.indexOf("\"", index + 1);
      if (end < 0) return undefined;
      const inner = text.slice(index + 1, end);
      if (/[$`\\]/u.test(inner)) return undefined;
      value += inner;
      index = end + 1;
    } else if (char === "\\" && text[index + 1] === "'") {
      value += "'";
      index += 2;
    } else {
      return undefined;
    }
  }
  return value;
}

/** Decides one shell command line. */
export function readOnlyCommandVerdict(command: string, language?: Language): ReadOnlyVerdict {
  const text = command.trim();
  if (!text) return deny((language === "en" ? "Empty command." : "空命令"));
  if (text.length > 4_000) return deny((language === "en" ? "The command is too long to verify as read-only." : "命令过长，无法确认只读"));
  const parsed = splitPipeline(text, language);
  if ("error" in parsed) return deny(parsed.error);
  for (const words of parsed.segments) {
    const verdict = segmentVerdict(words, false, language);
    if (!verdict.allowed) return verdict;
  }
  return allow;
}

type Pipeline = { segments: string[][] } | { error: string };

/**
 * `--format="%h %s"`, `-g='*.ts'`: an option's value may be quoted right after its `=`. The shell
 * hands the program one word, `--format=%h %s`, which is what the split below produces.
 */
function quotedOptionValue(wordSoFar: string): boolean {
  return /^--?[A-Za-z0-9][A-Za-z0-9_-]*=$/u.test(wordSoFar);
}

/**
 * Splits a command into pipeline segments of unquoted words. Fails on every
 * shell feature that can hide a write or a second command.
 */
function splitPipeline(text: string, language?: Language): Pipeline {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const push = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return { error: (language === "en" ? "Unclosed quote." : "引号不完整") };
      if ((inWord && !quotedOptionValue(word)) || (end + 1 < text.length && !/[\s|;&<>]/u.test(text[end + 1]))) return { error: (language === "en" ? "Read-only mode blocks concatenated shell words." : "只读模式不允许拼接 shell 单词") };
      word += text.slice(index + 1, end);
      inWord = true;
      index = end;
      continue;
    }
    if (char === "\"") {
      if (inWord && !quotedOptionValue(word)) return { error: (language === "en" ? "Read-only mode blocks concatenated shell words." : "只读模式不允许拼接 shell 单词") };
      let end = index + 1;
      let value = "";
      for (; end < text.length && text[end] !== "\""; end += 1) {
        if (text[end] === "\\" && end + 1 < text.length) { value += text[end + 1]; end += 1; continue; }
        if (text[end] === "`") return { error: (language === "en" ? "Read-only mode blocks shell expansion." : "只读模式不允许 shell 展开") };
        // In POSIX/Bash/zsh double quotes, `$` before `"`, `|`, `)`, or whitespace (e.g. regex anchor `"foo$"`)
        // is strictly literal and never triggers parameter/command expansion.
        if (text[end] === "$" && !(end + 1 < text.length && /^["|)\s]$/u.test(text[end + 1]))) return { error: (language === "en" ? "Read-only mode blocks shell expansion." : "只读模式不允许 shell 展开") };
        value += text[end];
      }
      if (end >= text.length) return { error: (language === "en" ? "Unclosed quote." : "引号不完整") };
      if (end + 1 < text.length && !/[\s|;&<>]/u.test(text[end + 1])) return { error: (language === "en" ? "Read-only mode blocks concatenated shell words." : "只读模式不允许拼接 shell 单词") };
      word += value;
      inWord = true;
      index = end;
      continue;
    }
    if (char === "\\") {
      if (next === "\n") { index += 1; continue; }
      if (next !== undefined) { word += next; inWord = true; index += 1; continue; }
      return { error: (language === "en" ? "The command ends with a backslash." : "命令以反斜杠结尾") };
    }
    if (char === "`" || char === "$" || char === "*" || char === "?" || char === "{" || char === "}") return { error: (language === "en" ? "Read-only mode blocks shell expansion." : "只读模式不允许 shell 展开") };
    if ((char === "<" || char === ">") && next === "(") return { error: (language === "en" ? "Read-only mode blocks process substitution." : "只读模式不允许进程替换") };
    if (char === "\n" || char === "\r" || char === ";") return { error: (language === "en" ? "Run one command at a time in read-only mode." : "只读模式不允许一次执行多条命令") };
    if (char === "&") {
      if (next === "&") return { error: (language === "en" ? "Read-only mode blocks command chains using &&." : "只读模式不允许用 && 串联命令") };
      if (next === ">") {
        const target = redirectTarget(text, index + 2);
        if (target.value !== "/dev/null") return { error: (language === "en" ? "Read-only mode blocks redirection that writes to a file." : "只读模式不允许重定向写文件") };
        push();
        index = target.end - 1;
        continue;
      }
      if (text[index - 1] === ">") continue; // handled with the redirection
      return { error: (language === "en" ? "Read-only mode blocks background commands." : "只读模式不允许后台运行命令") };
    }
    if (char === "|") {
      if (next === "|") return { error: (language === "en" ? "Read-only mode blocks command chains using ||." : "只读模式不允许用 || 串联命令") };
      push();
      if (words.length === 0) return { error: (language === "en" ? "A pipe needs a command on each side." : "管道两侧必须都有命令") };
      segments.push(words);
      words = [];
      continue;
    }
    if (char === ">") {
      // Only discarding output (`>/dev/null`, `2>/dev/null`, `2>&1`) is allowed.
      const fd = inWord && /^\d$/u.test(word) ? word : undefined;
      if (inWord && !fd) push();
      if (fd) { word = ""; inWord = false; }
      if (next === "&") {
        const target = text.slice(index + 2).match(/^\d+/u)?.[0];
        if (!target) return { error: (language === "en" ? "Read-only mode blocks redirection that writes to a file." : "只读模式不允许重定向写文件") };
        index += 1 + target.length;
        continue;
      }
      const target = redirectTarget(text, index + (next === ">" ? 2 : 1));
      if (target.value !== "/dev/null") return { error: (language === "en" ? "Read-only mode blocks redirection that writes to a file." : "只读模式不允许重定向写文件") };
      index = target.end - 1;
      continue;
    }
    if (char === "<") {
      if (next === "<") return { error: (language === "en" ? "Read-only mode blocks heredocs." : "只读模式不允许 heredoc") };
      push();
      // Reading a file as input is fine; the file name is not a command argument.
      const target = redirectTarget(text, index + 1);
      if (!target.value) return { error: (language === "en" ? "Input redirection is missing a file." : "输入重定向缺少文件") };
      if (/[$`*?{}]/u.test(text.slice(index + 1, target.end))) return { error: (language === "en" ? "Read-only mode blocks shell expansion." : "只读模式不允许 shell 展开") };
      if (/^\/dev\/(?:tcp|udp)\//u.test(target.value)) return { error: (language === "en" ? "Read-only mode blocks network access through /dev/tcp or /dev/udp." : "只读模式不允许通过 /dev/tcp 或 /dev/udp 访问网络") };
      index = target.end - 1;
      continue;
    }
    if (/\s/u.test(char)) {
      push();
      continue;
    }
    word += char;
    inWord = true;
  }
  push();
  if (words.length === 0) return segments.length ? { error: (language === "en" ? "A pipe needs a command on each side." : "管道两侧必须都有命令") } : { error: (language === "en" ? "Empty command." : "空命令") };
  segments.push(words);
  return { segments };
}

function redirectTarget(text: string, start: number): { value: string; end: number } {
  let index = start;
  while (index < text.length && /[ \t]/u.test(text[index])) index += 1;
  const begin = index;
  while (index < text.length && !/[\s|;&<>]/u.test(text[index])) index += 1;
  return { value: text.slice(begin, index).replace(/^['"]|['"]$/gu, ""), end: index };
}

/** Programs that only print information whatever their (non-output-file) arguments are. */
const plainReaders = new Set([
  "pwd", "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "ag", "echo", "printf", "true", "false",
  "file", "stat", "du", "df", "tree", "diff", "cmp", "cut", "tr", "jq", "basename", "dirname", "realpath", "readlink",
  "whoami", "id", "uname", "printenv", "ps", "which", "whereis", "nl", "column", "comm", "md5", "md5sum", "shasum",
  "sha256sum", "cksum", "strings", "od", "hexdump", "xxd", "test", "[", "cd", "date", "uptime", "locale", "lsof",
]);

function positionalFiles(args: string[]): string[] {
  let afterOptions = false;
  return args.filter((arg) => {
    if (arg === "--" && !afterOptions) { afterOptions = true; return false; }
    return afterOptions || arg === "-" || !arg.startsWith("-");
  });
}

function segmentVerdict(words: string[], windowsArgv = false, language?: Language): ReadOnlyVerdict {
  const [program, ...args] = words;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(program)) return deny((language === "en" ? "Read-only mode blocks environment variable assignments before a command." : "只读模式不允许在命令前设置环境变量"));
  // Executing a path named after a reader can run an arbitrary local script.
  if (/[/\\]/u.test(program) || (windowsArgv && program.includes(":"))) return deny((language === "en" ? "Read-only mode blocks programs at custom paths." : "只读模式不允许运行自定义路径中的程序"));
  const name = windowsArgv ? program.toLowerCase().replace(/^(git|rg|gh|glab|docker)\.exe$/u, "$1") : program;
  if (name === "sort") {
    if (windowsArgv && args.some((arg) => /^\/o/iu.test(arg))) return deny((language === "en" ? "sort /o writes to a file." : "sort /o 会写文件"));
    if (args.some((arg) => /^--o/u.test(arg) || /^-[^-]*o/u.test(arg))) return deny((language === "en" ? "sort -o writes to a file." : "sort -o 会写文件"));
    if (args.some((arg) => /^--compress/u.test(arg))) return deny((language === "en" ? "sort --compress-program runs an external program." : "sort --compress-program 会运行其他程序"));
    return allow;
  }
  if (name === "uniq") return positionalFiles(args).length > 1 ? deny((language === "en" ? "uniq writes to its second file argument." : "uniq 的第二个文件参数会被写入")) : allow;
  if (name === "date") return args.some((arg) => /^--set/u.test(arg) || /^-[^-]*s/u.test(arg)) ? deny((language === "en" ? "date -s changes the system clock." : "date -s 会修改系统时间")) : allow;
  if (name === "tree") return args.some((arg) => /^--out/u.test(arg) || /^-[^-]*o/u.test(arg)) ? deny((language === "en" ? "tree -o writes to a file." : "tree -o 会写文件")) : allow;
  if (name === "xxd") return positionalFiles(args).length > 1 ? deny((language === "en" ? "xxd writes to its second file argument." : "xxd 的第二个文件参数会被写入")) : allow;
  if (name === "file") return args.some((arg) => arg === "-C" || /^--compil/u.test(arg)) ? deny((language === "en" ? "file --compile writes a magic database." : "file --compile 会写 magic 数据库")) : allow;
  if (name === "rg") return args.some((arg) => /^(?:--pre|--hostname-bin)(?:=|$)/u.test(arg)) ? deny((language === "en" ? "This rg option runs an external program." : "rg 的这个选项会运行其他程序")) : allow;
  if (name === "lsof" || name === "ps") return allow;
  if (plainReaders.has(name)) return allow;
  if (name === "sed") return sedVerdict(args, language);
  if (name === "find") return findVerdict(args, language);
  if (name === "git") return gitVerdict(args, language);
  if (name === "gh") return ghVerdict(args, language);
  if (name === "glab") return glabVerdict(args, language);
  if (name === "docker") return dockerVerdict(args, language);
  if (name === "hostname") return args.length === 0 ? allow : deny((language === "en" ? "hostname with arguments changes the hostname." : "hostname 带参数会修改主机名"));
  if (name === "env") return args.length === 0 ? allow : deny((language === "en" ? "env with arguments can run another command." : "env 带参数会运行其他命令"));
  if (name === "command" || name === "type") return args[0] === "-v" || name === "type" ? allow : deny((language === "en" ? "command can run another command." : "command 会运行其他命令"));
  if (/^(?:ssh|scp|sftp|rsync|curl|wget|nc|ncat|telnet|ftp|http|https)$/u.test(name)) return deny((language === "en" ? `${name} accesses the network or writes local state, such as ~/.ssh/known_hosts.` : `${name} 会访问网络或写入本机状态（例如 ~/.ssh/known_hosts）`));
  if (/^(?:npm|pnpm|yarn|pip3?|uv|brew|apt(?:-get)?|yum|dnf|cargo|go|gem|composer|npx|pnpx|bunx|uvx|pipx)$/u.test(name)) return deny((language === "en" ? `${name} can install or modify dependencies.` : `${name} 可能安装或修改依赖`));
  if (/^(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|tee|dd|truncate|shred|unlink|install|patch|tar|zip|unzip|gzip|gunzip)$/u.test(name)) return deny((language === "en" ? `${name} modifies files.` : `${name} 会修改文件`));
  if (/^(?:vi|vim|nvim|nano|emacs|ed|ex|perl|python3?|ruby|node|bun|deno|awk|gawk|xargs|sh|bash|zsh|fish|eval|exec|sudo|su|osascript|open|kill|pkill|killall|make|kubectl|terraform|systemctl|launchctl|crontab)$/u.test(name)) {
    return deny((language === "en" ? `${name} can run arbitrary code or change state.` : `${name} 可能运行任意代码或修改状态`));
  }
  return deny((language === "en" ? `Read-only mode blocks unrecognized commands such as ${name}.` : `只读模式不认识命令 ${name}，默认拦截`));
}

function sedVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  // sed has nested commands and abbreviated long options. Only a simple addressed print
  // script is small enough to verify without interpreting sed's own grammar.
  if (args[0] !== "-n" || !/^(?:[0-9]+(?:,[0-9]+)?|\$)?p$/u.test(args[1] ?? "") || args.slice(2).some((arg) => arg.startsWith("-"))) {
    return deny((language === "en" ? "Read-only mode allows only simple sed -n print scripts." : "只读模式只允许 sed -n 的简单打印脚本"));
  }
  return allow;
}

function findVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  const allowed = /^-(?:name|iname|path|ipath|type|maxdepth|mindepth|newer|print|print0|a|and|o|or|not|L|H|P)$/u;
  const unknown = args.find((arg) => arg.startsWith("-") && !allowed.test(arg));
  return unknown ? deny((language === "en" ? `The side effects of find ${unknown} are unknown.` : `find ${unknown} 的副作用无法确认`)) : allow;
}

const gitReadSubcommands = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "shortlog", "cat-file",
  "grep", "rev-list", "merge-base", "name-rev", "show-ref", "for-each-ref", "whatchanged", "count-objects", "version", "help",
]);

function gitVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  let index = 0;
  // Global options that only choose where/how to read.
  while (index < args.length && args[index].startsWith("-")) {
    const option = args[index];
    if (option === "-C" || option === "--git-dir" || option === "--work-tree") { index += 2; continue; }
    if (/^--(?:no-pager|no-optional-locks|bare|literal-pathspecs|git-dir=.*|work-tree=.*)$/u.test(option) || option === "-P") { index += 1; continue; }
    return deny((language === "en" ? `git ${option} may change Git's behavior.` : `git ${option} 可能改变 git 的行为`));
  }
  const [subcommand, ...rest] = args.slice(index);
  if (!subcommand) return allow;
  if (rest.some((arg) => /^--(?:output|ext-diff)\b/u.test(arg) || arg === "--textconv")) return deny((language === "en" ? "This Git option can write files or run an external program." : "这个 git 选项会写文件或运行外部程序"));
  if (subcommand === "grep" && rest.some((arg) => arg.startsWith("-O") || arg.startsWith("--open-files-in-pager"))) return deny((language === "en" ? "This git grep option runs an external program." : "git grep 的此选项会运行外部程序"));
  if (subcommand === "help" && rest.some((arg) => arg === "-w" || arg === "--web" || arg === "-m" || arg === "--man")) return deny((language === "en" ? "This git help option starts an external program." : "git help 的此选项会启动外部程序"));
  if (gitReadSubcommands.has(subcommand)) return allow;
  const flagsOnly = (allowed: RegExp): boolean => rest.every((arg) => allowed.test(arg));
  if (subcommand === "branch") return flagsOnly(/^(?:-a|-r|-v|-vv|--all|--remotes|--list|--show-current|--verbose|--no-color|--color|--contains|--merged|--no-merged|-l)$/u) ? allow : deny((language === "en" ? "git branch with arguments can create or delete branches." : "git branch 带参数会创建或删除分支"));
  if (subcommand === "tag") return rest.length === 0 || rest[0] === "-l" || rest[0] === "--list" ? allow : deny((language === "en" ? "git tag with arguments can create or delete tags." : "git tag 带参数会创建或删除标签"));
  if (subcommand === "remote") return flagsOnly(/^(?:-v|--verbose)$/u) || rest[0] === "get-url" ? allow : deny((language === "en" ? "git remote with arguments can change remote settings or access the network." : "git remote 带参数会修改远程配置或联网"));
  if (subcommand === "config") return rest.some((arg) => /^(?:--get|--get-all|--get-regexp|--list|-l)$/u.test(arg)) ? allow : deny((language === "en" ? "git config can change configuration." : "git config 可能修改配置"));
  if (subcommand === "stash") return rest[0] === "list" || rest[0] === "show" ? allow : deny((language === "en" ? "git stash changes the working tree." : "git stash 会修改工作区"));
  if (subcommand === "worktree") return rest[0] === "list" ? allow : deny((language === "en" ? "git worktree can change the workspace." : "git worktree 会修改工作区"));
  if (subcommand === "reflog") return rest.length === 0 || rest[0] === "show" ? allow : deny((language === "en" ? "git reflog with arguments can delete entries." : "git reflog 带参数可能删除记录"));
  return deny((language === "en" ? `git ${subcommand} can change repository or local state, or access the network.` : `git ${subcommand} 可能修改仓库、联网或写入状态`));
}

/** Read-only GitHub CLI calls; anything that writes to GitHub, opens a browser or changes local state is refused. */
const ghReads: Record<string, RegExp> = {
  pr: /^(?:list|view|diff|checks|status)$/u,
  run: /^(?:list|view)$/u,
  issue: /^(?:list|view|status)$/u,
  repo: /^view$/u,
  release: /^(?:list|view)$/u,
  workflow: /^(?:list|view)$/u,
  search: /^(?:prs|issues|repos|code|commits)$/u,
  auth: /^status$/u,
};

function ghVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  const [command, subcommand, ...rest] = args;
  if (!command) return deny((language === "en" ? "gh is missing a subcommand." : "gh 缺少子命令"));
  if (args.some((arg) => /^(?:-w|--web)$/u.test(arg))) return deny((language === "en" ? "gh --web opens a browser." : "gh --web 会打开浏览器"));
  if (command === "api") return ghApiVerdict(args.slice(1), language);
  const reads = ghReads[command];
  if (!reads || !subcommand || !reads.test(subcommand)) return deny((language === "en" ? `gh ${command} ${subcommand ?? ""} changes GitHub or local state.` : `gh ${command} ${subcommand ?? ""} 会修改 GitHub 或本机状态`).replace(/\s+$/u, ""));
  if (command === "run" && rest.some((arg) => /^--(?:exit-status|watch)$/u.test(arg))) return deny((language === "en" ? "This gh run option may wait indefinitely." : "gh run 的这个选项会一直等待"));
  return allow;
}

const ghApiBoolFlags = new Set(["-i", "--include", "--paginate", "--slurp", "--silent", "--verbose"]);
const ghApiValueFlags = new Set(["-q", "--jq", "-t", "--template", "-p", "--preview", "--hostname", "--cache"]);

function ghApiVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  let explicitMethod: string | undefined;
  let hasFields = false;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--" && !afterDoubleDash) {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (/^--input(?:=|$)/u.test(arg)) return deny((language === "en" ? "gh api with a request body may make a write request." : "gh api 带请求体会发出写请求"));
      if (arg === "-H" || arg.startsWith("-H") || /^--header(?:=|$)/u.test(arg)) return deny((language === "en" ? "Custom gh api headers may override the HTTP method." : "gh api 的自定义请求头可能覆盖请求方法"));
      if (arg === "-X" || arg === "--method") {
        const value = args[index + 1];
        if (!value) return deny((language === "en" ? "gh api is missing an HTTP method." : "gh api 缺少请求方法"));
        if (value.toUpperCase() !== "GET") return deny((language === "en" ? `gh api ${value} is not a read-only request.` : `gh api ${value} 不是只读请求`));
        explicitMethod = "GET";
        index += 1;
        continue;
      }
      const inlineMethod = arg.match(/^(?:-X|--method=)(.+)$/u)?.[1];
      if (inlineMethod !== undefined) {
        if (inlineMethod.toUpperCase() !== "GET") return deny((language === "en" ? `gh api ${inlineMethod} is not a read-only request.` : `gh api ${inlineMethod} 不是只读请求`));
        explicitMethod = "GET";
        continue;
      }
      if (arg === "-F" || arg === "--field") {
        const value = args[index + 1];
        if (!value || !value.includes("=")) return deny((language === "en" ? "gh api is missing a valid field argument." : "gh api 缺少有效字段参数"));
        if (/=@/u.test(value)) return deny((language === "en" ? "Read-only mode blocks gh api -F from loading local files." : "gh api -F 读取本地文件不允许在只读模式使用"));
        hasFields = true;
        index += 1;
        continue;
      }
      const inlineTypedField = arg.match(/^(?:-F|--field=)(.+)$/u)?.[1];
      if (inlineTypedField !== undefined) {
        if (!inlineTypedField.includes("=")) return deny((language === "en" ? "gh api is missing a valid field argument." : "gh api 缺少有效字段参数"));
        if (/=@/u.test(inlineTypedField)) return deny((language === "en" ? "Read-only mode blocks gh api -F from loading local files." : "gh api -F 读取本地文件不允许在只读模式使用"));
        hasFields = true;
        continue;
      }
      if (arg === "-f" || arg === "--raw-field") {
        const value = args[index + 1];
        if (!value || !value.includes("=")) return deny((language === "en" ? "gh api is missing a valid field argument." : "gh api 缺少有效字段参数"));
        hasFields = true;
        index += 1;
        continue;
      }
      const inlineRawField = arg.match(/^(?:-f|--raw-field=)(.+)$/u)?.[1];
      if (inlineRawField !== undefined) {
        if (!inlineRawField.includes("=")) return deny((language === "en" ? "gh api is missing a valid field argument." : "gh api 缺少有效字段参数"));
        hasFields = true;
        continue;
      }
      if (ghApiBoolFlags.has(arg)) continue;
      if (ghApiValueFlags.has(arg)) {
        if (index + 1 >= args.length) return deny((language === "en" ? `gh api ${arg} is missing a value.` : `gh api ${arg} 缺少参数值`));
        index += 1;
        continue;
      }
      if (/^--(?:jq|template|preview|hostname|cache)=/u.test(arg)) continue;
      // Fail closed on any combined short flags (e.g. -iXPOST, -sftitle=x) or unknown flags.
      return deny((language === "en" ? `Read-only mode blocks gh api option ${arg}.` : `只读模式不允许 gh api 选项 ${arg}`));
    }
    if (/^graphql$/u.test(arg)) return deny((language === "en" ? "gh api graphql may write data." : "gh api graphql 可能是写操作"));
  }
  // Fields without an explicit `-X GET` switch `gh api` to POST; with `-X GET`, `gh api` sends them as query params.
  if (hasFields && explicitMethod !== "GET") return deny((language === "en" ? "gh api with fields or a body can make a write request." : "gh api 带字段或请求体会发出写请求"));
  return allow;
}

/** Read-only GitLab CLI calls; anything that writes to GitLab, opens a browser, exposes tokens, or changes local state is refused. */
const glabReads: Record<string, RegExp> = {
  mr: /^(?:list|view|diff|issues)$/u,
  ci: /^(?:status|list|view|get|trace)$/u,
  issue: /^(?:list|view)$/u,
  repo: /^(?:view|list)$/u,
  release: /^(?:list|view)$/u,
  auth: /^status$/u,
};

function hasShortFlag(arg: string, letter: string): boolean {
  return /^-[a-zA-Z]+$/u.test(arg) && arg.slice(1).includes(letter);
}

function glabVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  const [command, subcommand, ...rest] = args;
  if (!command) return deny((language === "en" ? "glab is missing a subcommand." : "glab 缺少子命令"));
  if (command === "--version" || command === "-v" || command === "version" || command === "help") return allow;
  if (args.some((arg) => /^--web(?:=|$)/u.test(arg) || hasShortFlag(arg, "w"))) {
    return deny((language === "en" ? "glab --web opens a browser." : "glab --web 会打开浏览器"));
  }
  if (args.some((arg) => /^--show-token(?:=|$)/u.test(arg) || hasShortFlag(arg, "t"))) {
    return deny((language === "en" ? "glab --show-token exposes credentials." : "glab --show-token 会暴露凭证"));
  }
  if (command === "api") return glabApiVerdict(args.slice(1), language);
  const reads = glabReads[command];
  if (!reads || !subcommand || !reads.test(subcommand)) return deny((language === "en" ? `glab ${command} ${subcommand ?? ""} changes GitLab or local state.` : `glab ${command} ${subcommand ?? ""} 会修改 GitLab 或本机状态`).replace(/\s+$/u, ""));
  if (command === "ci" && rest.some((arg) => /^--(?:live|watch)(?:=|$)/u.test(arg) || hasShortFlag(arg, "l"))) {
    return deny((language === "en" ? "This glab ci option may wait indefinitely." : "glab ci 的这个选项会一直等待"));
  }
  return allow;
}

const glabApiBoolFlags = new Set(["-i", "--include", "--paginate", "--silent", "--verbose"]);
const glabApiValueFlags = new Set(["--hostname", "-R", "--repo"]);

function glabApiVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  let explicitMethod: string | undefined;
  let hasFields = false;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--" && !afterDoubleDash) {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (/^--input(?:=|$)/u.test(arg)) return deny((language === "en" ? "glab api with a request body may make a write request." : "glab api 带请求体会发出写请求"));
      if (arg === "-H" || arg.startsWith("-H") || /^--header(?:=|$)/u.test(arg)) return deny((language === "en" ? "Custom glab api headers may override the HTTP method." : "glab api 的自定义请求头可能覆盖请求方法"));
      if (arg === "-X" || arg === "--method") {
        const value = args[index + 1];
        if (!value) return deny((language === "en" ? "glab api is missing an HTTP method." : "glab api 缺少请求方法"));
        if (value.toUpperCase() !== "GET") return deny((language === "en" ? `glab api ${value} is not a read-only request.` : `glab api ${value} 不是只读请求`));
        explicitMethod = "GET";
        index += 1;
        continue;
      }
      const inlineMethod = arg.match(/^(?:-X|--method=)(.+)$/u)?.[1];
      if (inlineMethod !== undefined) {
        if (inlineMethod.toUpperCase() !== "GET") return deny((language === "en" ? `glab api ${inlineMethod} is not a read-only request.` : `glab api ${inlineMethod} 不是只读请求`));
        explicitMethod = "GET";
        continue;
      }
      if (arg === "-F" || arg === "--field" || arg === "-f" || arg === "--raw-field") {
        const value = args[index + 1];
        if (!value || !value.includes("=")) return deny((language === "en" ? "glab api is missing a valid field argument." : "glab api 缺少有效字段参数"));
        if ((arg === "-F" || arg === "--field") && /=@/u.test(value)) return deny((language === "en" ? "Read-only mode blocks glab api -F from loading local files." : "glab api -F 读取本地文件不允许在只读模式使用"));
        hasFields = true;
        index += 1;
        continue;
      }
      const inlineField = arg.match(/^(?:-[Ff]|--(?:raw-)?field=)(.+)$/u)?.[1];
      if (inlineField !== undefined) {
        if (!inlineField.includes("=")) return deny((language === "en" ? "glab api is missing a valid field argument." : "glab api 缺少有效字段参数"));
        if (/^(?:-F|--field=)/u.test(arg) && /=@/u.test(inlineField)) return deny((language === "en" ? "Read-only mode blocks glab api -F from loading local files." : "glab api -F 读取本地文件不允许在只读模式使用"));
        hasFields = true;
        continue;
      }
      if (glabApiBoolFlags.has(arg)) continue;
      if (glabApiValueFlags.has(arg)) {
        if (index + 1 >= args.length) return deny((language === "en" ? `glab api ${arg} is missing a value.` : `glab api ${arg} 缺少参数值`));
        index += 1;
        continue;
      }
      if (/^--(?:hostname|repo)=/u.test(arg)) continue;
      return deny((language === "en" ? `Read-only mode blocks glab api option ${arg}.` : `只读模式不允许 glab api 选项 ${arg}`));
    }
    if (/^graphql$/u.test(arg)) return deny((language === "en" ? "glab api graphql may write data." : "glab api graphql 可能是写操作"));
  }
  if (hasFields && explicitMethod !== "GET") return deny((language === "en" ? "glab api with fields or a body can make a write request." : "glab api 带字段或请求体会发出写请求"));
  return allow;
}

function dockerVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  const [subcommand, ...rest] = args.filter((arg) => !/^--(?:context|host)=/u.test(arg));
  if (!subcommand) return deny((language === "en" ? "docker is missing a subcommand." : "docker 缺少子命令"));
  if (/^(?:ps|inspect|images|logs|version|info|top|port|diff|history)$/u.test(subcommand)) return allow;
  if (subcommand === "stats") return rest.includes("--no-stream") ? allow : deny((language === "en" ? "docker stats needs --no-stream to terminate." : "docker stats 不加 --no-stream 不会结束"));
  if (subcommand === "compose") {
    const read = /^(?:ps|config|ls|images|logs|top|version)$/u;
    const writes = /^(?:up|down|run|exec|build|pull|push|start|stop|restart|rm|kill|create|cp|events)$/u;
    return !rest.some((arg) => writes.test(arg)) && read.test(rest.find((arg) => !arg.startsWith("-")) ?? "")
      ? allow : deny((language === "en" ? "This docker compose subcommand changes container state." : "docker compose 的这个子命令会修改容器"));
  }
  if (/^(?:container|image|network|volume)$/u.test(subcommand)) return /^(?:ls|list|inspect|ps)$/u.test(rest[0] ?? "") ? allow : deny((language === "en" ? `docker ${subcommand} ${rest[0] ?? ""} changes container state.` : `docker ${subcommand} ${rest[0] ?? ""} 会修改容器状态`).trim());
  return deny((language === "en" ? `docker ${subcommand} changes containers, images, or networks.` : `docker ${subcommand} 会修改容器、镜像或网络`));
}

const readOnlyAgentNoteEn = [
  "Moshi read-only mode: You may only read and inspect. Writes, network access, dependency installation, and changes to Git or container state are blocked before execution.",
  "Use one simple read-only command at a time, such as ls, cat, head, tail, grep, rg, find, wc, git status, git diff, git log, or git show.",
  "Read-only gh commands include pr list/view/diff/checks, run list/view, issue list/view, repo view, and GET requests through gh api. You can pipe into grep, head, sort, wc, or jq.",
  "Avoid shell scripts, if, for, &&, and semicolon chains, as well as interpreters such as Python, Node.js, or awk.",
  "If Claude Code reports operation not permitted for a cwd temporary file and exits with 1, the command output may still be complete. Inspect the output.",
].join(" ");

export function readOnlyAgentNote(language?: Language): string {
  return language === "en" ? readOnlyAgentNoteEn : READ_ONLY_AGENT_NOTE;
}
