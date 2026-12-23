import type { Language } from "../../shared/contracts";
import type { ApprovalRisk } from "../../shared/execution-contracts";
import {
  readOnlyCommandVerdict,
  readOnlyToolVerdict,
  type ReadOnlyVerdict,
} from "../executions/read-only";
import { classifyRisk } from "../executions/risk";
import { parseEnvSplitString } from "../executions/shell-arguments";

import { localized } from "./language";

const allow: ReadOnlyVerdict = { allowed: true };
const deny = (reason: string): ReadOnlyVerdict => ({ allowed: false, reason });

/** Prompt guidance injected into Autopilot read-only / audit / cross-review sessions. */
export const AUTOPILOT_READ_ONLY_NOTE =
  "（ELO Autopilot 只读模式：只能读取、排查和汇报证据。写文件、联网修改、安装依赖、修改 git 或容器状态的工具和命令会在执行前被拦截，不要尝试。"
  + "每次只运行一条简单的只读命令，如 ls、cat、head、tail、grep、rg、find、wc、git status / diff / log / show，"
  + "只读的 gh 命令（gh pr list / view / diff / checks / status、gh run list / view、gh issue list / view / status、gh repo view、gh api 的 GET 请求），"
  + "只读的 glab 命令（glab mr list / view / diff / status、glab ci list / view / status / trace / get、glab issue list / view / status、glab repo view、glab release list / view、glab auth status、glab api 的 GET 请求），"
  + "以及只读的 moshi 命令（moshi status、moshi finding add、moshi ask、moshi verify、moshi browser open / inspect / screenshot、moshi worker spawn --read-only、moshi worker wait）；"
  + "可以用管道接 grep、head、tail、sort、wc、jq；不要写 if、for、&&、; 等 shell 脚本，也不要用 python、node、awk 等解释器，这些都会被拦截。"
  + "命令输出末尾如果多出一行 `operation not permitted: …/cwd-…`、退出码为 1，那是沙箱拦下了工具自己的临时文件，命令本身的输出是完整的，按输出判断即可。）";

export function autopilotReadOnlyNote(language?: Language): string {
  return localized(language, [
    "ELO Autopilot read-only mode permits inspection and reporting evidence. File writes, installs, and changes to network, Git, or container state are blocked.",
    "Run one simple read-only command at a time, such as ls, cat, grep, rg, find, or git status, diff, log, or show.",
    "Read-only gh, glab, and moshi subcommands are available. Use GET for API requests and pass --read-only when spawning a worker.",
    "Pipes to readers such as grep, head, tail, sort, wc, and jq are allowed. Shell scripts, command chaining, and interpreters are blocked.",
  ].join(" "), AUTOPILOT_READ_ONLY_NOTE);
}

const glabReads: Record<string, RegExp> = {
  mr: /^(?:list|view|diff|status)$/u,
  ci: /^(?:list|view|status|trace|get)$/u,
  issue: /^(?:list|view|status)$/u,
  repo: /^view$/u,
  release: /^(?:list|view)$/u,
  auth: /^status$/u,
};

function glabVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  const [command, subcommand] = args;
  if (!command) return deny(localized(language, "glab requires a subcommand", "glab 缺少子命令"));
  if (args.some((arg) => /^(?:-w|--web(?:=.*)?)$/u.test(arg))) {
    return deny(localized(language, "glab --web opens a browser", "glab --web 会打开浏览器"));
  }
  if (command === "api") {
    return glabApiVerdict(args.slice(1), language);
  }
  const reads = glabReads[command];
  if (!reads || !subcommand || !reads.test(subcommand)) {
    return deny(localized(language, `glab ${command} ${subcommand ?? ""} can modify GitLab or local state`, `glab ${command} ${subcommand ?? ""} 会修改 GitLab 或本机状态`).trim());
  }
  return allow;
}

function glabApiVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (
      /^(?:--form|--field|--raw-field|--input|--data)(?:=|$)/u.test(arg) ||
      /^-[ips]*[fFd]/u.test(arg)
    ) {
      return deny(localized(language, "glab api sends a write request when fields or a body are supplied", "glab api 带字段或请求体会发出写请求"));
    }
    if (arg === "-X" || arg === "--method" || /^-[ips]+X$/u.test(arg)) {
      const method = args[index + 1];
      if (!method || method.toUpperCase() !== "GET") {
        return deny(localized(language, `glab api ${method ?? ""} is not a read-only request`, `glab api ${method ?? ""} 不是只读请求`).trim());
      }
      index += 1;
      continue;
    }
    const inlineMethod = arg.match(/^(?:-[ips]*X=?|--method=)(.*)$/u)?.[1];
    if (inlineMethod !== undefined && inlineMethod.toUpperCase() !== "GET") {
      return deny(localized(language, `glab api ${inlineMethod || "(empty)"} is not a read-only request`, `glab api ${inlineMethod || "(空)"} 不是只读请求`));
    }
    if (/(?:^|\/)graphql(?:[/?#]|$)/iu.test(arg)) {
      return deny(localized(language, "glab api graphql can modify data", "glab api graphql 可能是写操作"));
    }
  }
  return allow;
}

const workerSpawnValueFlags = new Set([
  "--backend",
  "-b",
  "--prompt",
  "-p",
  "--model",
  "-m",
  "--effort",
  "--cwd",
]);

function moshiVerdict(args: string[], language?: Language): ReadOnlyVerdict {
  let index = 0;
  while (index < args.length && args[index] === "--json") {
    index += 1;
  }
  const [command, ...rest] = args.slice(index);
  if (!command) return deny(localized(language, "moshi requires a subcommand", "moshi 缺少子命令"));

  if (command === "status" || command === "ask") {
    return allow;
  }

  if (command === "finding") {
    if (rest[0] === "add") return allow;
    return deny(localized(language, `Read-only mode blocks moshi finding ${rest[0] ?? ""}`, `moshi finding ${rest[0] ?? ""} 在只读模式下不被允许`).trim());
  }

  if (command === "verify") {
    // Allow default Core verification, but validate any custom `--command` argument as read-only.
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--command" || arg === "-c") {
        const customCmd = rest[i + 1];
        if (!customCmd) return deny(localized(language, "moshi verify --command requires a command", "moshi verify --command 缺少命令"));
        const verdict = autopilotReadOnlyCommandVerdict(customCmd, language);
        if (!verdict.allowed) return verdict;
        i += 1;
      } else if (/^--command=/u.test(arg)) {
        const customCmd = arg.slice("--command=".length);
        const verdict = autopilotReadOnlyCommandVerdict(customCmd, language);
        if (!verdict.allowed) return verdict;
      }
    }
    return allow;
  }

  if (command === "browser") {
    const action = rest[0];
    if (action && /^(?:open|inspect|screenshot)$/u.test(action)) {
      return allow;
    }
    return deny(localized(language, `Read-only mode blocks moshi browser ${action ?? ""}`, `moshi browser ${action ?? ""} 在只读模式下不被允许`).trim());
  }

  if (command === "worker") {
    const action = rest[0];
    if (action === "wait") return allow;
    if (action === "spawn") {
      const spawnArgs = rest.slice(1);
      let hasReadOnlyFlag = false;
      for (let i = 0; i < spawnArgs.length; i += 1) {
        const arg = spawnArgs[i];
        if (workerSpawnValueFlags.has(arg)) {
          i += 1;
          continue;
        }
        if (arg === "--no-read-only" || arg === "--read-only=false") {
          return deny(localized(language, "moshi worker spawn requires --read-only in read-only mode", "只读模式下 moshi worker spawn 必须使用 --read-only"));
        }
        if (arg === "--read-only" || arg === "--read-only=true") {
          hasReadOnlyFlag = true;
        }
      }
      if (!hasReadOnlyFlag) {
        return deny(localized(language, "Pass --read-only explicitly to moshi worker spawn in read-only mode", "只读模式下 moshi worker spawn 必须显式指定 --read-only"));
      }
      return allow;
    }
    return deny(localized(language, `Read-only mode blocks moshi worker ${action ?? ""}`, `moshi worker ${action ?? ""} 在只读模式下不被允许`).trim());
  }

  return deny(localized(language, `Read-only mode blocks moshi ${command}`, `只读模式不允许 moshi ${command}`));
}

type Pipeline = { segments: string[][] } | { error: string };

/**
 * Splits a shell line into pipeline segments of unquoted words, failing closed on
 * any shell construct that could hide a write or a second command.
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
      if (end < 0) return { error: localized(language, "Unterminated quote", "引号不完整") };
      word += text.slice(index + 1, end);
      inWord = true;
      index = end;
      continue;
    }
    if (char === "\"") {
      let end = index + 1;
      let value = "";
      for (; end < text.length && text[end] !== "\""; end += 1) {
        if (text[end] === "\\" && end + 1 < text.length) {
          value += text[end + 1];
          end += 1;
          continue;
        }
        if (text[end] === "`" || (text[end] === "$" && text[end + 1] === "(")) {
          return { error: localized(language, "Read-only mode blocks command substitution", "只读模式不允许命令替换") };
        }
        value += text[end];
      }
      if (end >= text.length) return { error: localized(language, "Unterminated quote", "引号不完整") };
      word += value;
      inWord = true;
      index = end;
      continue;
    }
    if (char === "\\") {
      if (next === "\n") {
        index += 1;
        continue;
      }
      if (next !== undefined) {
        word += next;
        inWord = true;
        index += 1;
        continue;
      }
      return { error: localized(language, "Command ends with a backslash", "命令以反斜杠结尾") };
    }
    if (char === "`" || (char === "$" && next === "(")) {
      return { error: localized(language, "Read-only mode blocks command substitution", "只读模式不允许命令替换") };
    }
    if ((char === "<" || char === ">") && next === "(") {
      return { error: localized(language, "Read-only mode blocks process substitution", "只读模式不允许进程替换") };
    }
    if (char === "\n" || char === "\r" || char === ";") {
      return { error: localized(language, "Read-only mode blocks multiple commands", "只读模式不允许一次执行多条命令") };
    }
    if (char === "&") {
      if (next === "&") return { error: localized(language, "Read-only mode blocks && command chaining", "只读模式不允许用 && 串联命令") };
      if (next === ">") {
        const target = redirectTarget(text, index + 2);
        if (target.value !== "/dev/null") return { error: localized(language, "Read-only mode blocks redirects that write to files", "只读模式不允许重定向写文件") };
        push();
        index = target.end - 1;
        continue;
      }
      if (text[index - 1] === ">") continue;
      return { error: localized(language, "Read-only mode blocks background commands", "只读模式不允许后台运行命令") };
    }
    if (char === "|") {
      if (next === "|") return { error: localized(language, "Read-only mode blocks || command chaining", "只读模式不允许用 || 串联命令") };
      push();
      if (words.length === 0) return { error: localized(language, "A pipe requires commands on both sides", "管道两侧必须都有命令") };
      segments.push(words);
      words = [];
      continue;
    }
    if (char === ">") {
      const fd = inWord && /^\d$/u.test(word) ? word : undefined;
      if (inWord && !fd) push();
      if (fd) {
        word = "";
        inWord = false;
      }
      if (next === "&") {
        const target = text.slice(index + 2).match(/^\d+/u)?.[0];
        if (!target) return { error: localized(language, "Read-only mode blocks redirects that write to files", "只读模式不允许重定向写文件") };
        index += 1 + target.length;
        continue;
      }
      const target = redirectTarget(text, index + (next === ">" ? 2 : 1));
      if (target.value !== "/dev/null") return { error: localized(language, "Read-only mode blocks redirects that write to files", "只读模式不允许重定向写文件") };
      index = target.end - 1;
      continue;
    }
    if (char === "<") {
      if (next === "<") return { error: localized(language, "Read-only mode blocks heredocs", "只读模式不允许 heredoc") };
      push();
      const target = redirectTarget(text, index + 1);
      if (!target.value) return { error: localized(language, "Input redirection requires a file", "输入重定向缺少文件") };
      if (/^\/dev\/(?:tcp|udp)\//u.test(target.value)) {
        return { error: localized(language, "Read-only mode blocks network access through /dev/tcp or /dev/udp", "只读模式不允许通过 /dev/tcp 或 /dev/udp 访问网络") };
      }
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
  if (words.length === 0) {
    return segments.length ? { error: localized(language, "A pipe requires commands on both sides", "管道两侧必须都有命令") } : { error: localized(language, "Empty command", "空命令") };
  }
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

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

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

/**
 * Extended read-only command policy for Autopilot v0.9:
 * allows everything in `readOnlyCommandVerdict`, plus read-only `glab` and `moshi` CLI subcommands
 * (including safe pipelines combining them with standard readers like `jq`, `grep`, `head`, `tail`).
 */
export function autopilotReadOnlyCommandVerdict(command: string, language?: Language): ReadOnlyVerdict {
  const text = command.trim();
  if (!text) return deny(localized(language, "Empty command", "空命令"));
  if (text.length > 4_000) return deny(localized(language, "Command is too long to verify as read-only", "命令过长，无法确认只读"));

  const parsed = splitPipeline(text, language);
  if ("error" in parsed) return deny(parsed.error);

  for (const words of parsed.segments) {
    const [program, ...args] = words;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(program)) {
      return deny(localized(language, "Read-only mode blocks environment assignments before commands", "只读模式不允许在命令前设置环境变量"));
    }
    const name = program.replace(/^.*\//u, "");
    if (name === "glab") {
      const verdict = glabVerdict(args, language);
      if (!verdict.allowed) return verdict;
      continue;
    }
    if (name === "moshi") {
      const verdict = moshiVerdict(args, language);
      if (!verdict.allowed) return verdict;
      continue;
    }
    const baseVerdict = readOnlyCommandVerdict(words.map(shellQuote).join(" "));
    if (!baseVerdict.allowed) {
      return language === "en" ? deny("This command is outside the read-only allowlist") : baseVerdict;
    }
  }

  return allow;
}

/** Autopilot read-only verdict for a Claude Code tool call. */
export function autopilotReadOnlyToolVerdict(toolName: string, input: unknown, language?: Language): ReadOnlyVerdict {
  if (toolName === "Bash") {
    const command =
      input && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
    if (typeof command !== "string") return deny(localized(language, "Bash requires a command", "Bash 调用缺少命令"));
    if ((input as Record<string, unknown>).run_in_background === true) {
      return deny(localized(language, "Read-only mode blocks background commands", "只读模式不允许后台命令"));
    }
    return autopilotReadOnlyCommandVerdict(command, language);
  }
  const verdict = readOnlyToolVerdict(toolName, input);
  return !verdict.allowed && language === "en" ? deny("This tool is outside the read-only allowlist") : verdict;
}

/** Autopilot read-only verdict for a Codex command (argv array or shell-wrapped line). */
export function autopilotReadOnlyCodexCommandVerdict(command: unknown, language?: Language): ReadOnlyVerdict {
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    const argv = command as string[];
    if (
      argv.length === 3 &&
      /^(?:\/bin\/|\/usr\/bin\/)?(?:bash|zsh|sh)$/u.test(argv[0]) &&
      /^-l?c$/u.test(argv[1])
    ) {
      return autopilotReadOnlyCommandVerdict(argv[2], language);
    }
    return autopilotReadOnlyCommandVerdict(argv.map(shellQuote).join(" "), language);
  }
  if (typeof command === "string") {
    const wrapped = command.trim().match(/^(?:\/bin\/|\/usr\/bin\/)?(?:bash|zsh|sh) -l?c (.+)$/su);
    const script = wrapped ? singleShellWord(wrapped[1]) : undefined;
    return autopilotReadOnlyCommandVerdict(script ?? command, language);
  }
  return deny(localized(language, "Unrecognized command format", "命令格式无法识别"));
}

function splitRiskCommandSegments(text: string, depth = 0): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;

  const pushWord = (): void => {
    if (inWord) {
      words.push(word);
      word = "";
      inWord = false;
    }
  };
  const pushSegment = (): void => {
    pushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) {
        word += text.slice(index + 1);
        inWord = true;
        break;
      }
      word += text.slice(index + 1, end);
      inWord = true;
      index = end;
      continue;
    }

    if (char === "\"") {
      let end = index + 1;
      let value = "";
      for (; end < text.length && text[end] !== "\""; end += 1) {
        if (text[end] === "\\" && end + 1 < text.length) {
          const escaped = text[end + 1];
          if (escaped === "\n") {
            end += 1;
            continue;
          }
          if (escaped === "$" || escaped === "`" || escaped === "\"" || escaped === "\\") {
            value += escaped;
            end += 1;
            continue;
          }
          value += "\\" + escaped;
          end += 1;
          continue;
        }
        value += text[end];
      }
      word += value;
      inWord = true;
      index = end;
      continue;
    }

    if (char === "\\") {
      if (next === "\n") {
        index += 1;
        continue;
      }
      if (next !== undefined) {
        word += next;
        inWord = true;
        index += 1;
        continue;
      }
      continue;
    }

    if (char === "\n" || char === "\r" || char === ";") {
      pushSegment();
      continue;
    }

    if (char === "|") {
      pushSegment();
      if (next === "|") index += 1;
      continue;
    }

    if (char === "&") {
      if (next === "&") {
        pushSegment();
        index += 1;
        continue;
      }
      if (next === ">" || text[index - 1] === ">") {
        pushWord();
        continue;
      }
      pushSegment();
      continue;
    }

    if (/\s/u.test(char)) {
      pushWord();
      continue;
    }

    word += char;
    inWord = true;
  }

  pushSegment();

  if (depth >= 4) {
    return segments;
  }

  const expanded: string[][] = [];
  for (const segment of segments) {
    expanded.push(segment);
    const unwrapped = stripShellWrapperPrefixes(segment);
    if (unwrapped.length === 0) continue;
    const prog = unwrapped[0].replace(/^.*\//u, "");
    const rest = unwrapped.slice(1);
    if ((prog === "sh" || prog === "bash" || prog === "zsh") && rest.length >= 2 && /^-[a-zA-Z]*c$/u.test(rest[0])) {
      expanded.push(...splitRiskCommandSegments(rest[1], depth + 1));
    } else if (prog === "eval" && rest.length >= 1) {
      expanded.push(...splitRiskCommandSegments(rest.join(" "), depth + 1));
    }
  }
  return expanded;
}

/**
 * Iteratively strips leading shell wrapper prefixes (`KEY=VALUE`, `command`, `builtin`,
 * `exec`, `nohup`, `time`, `nice`, `env` with their flags) so risk classification sees
 * the actual target command underneath.
 */
function stripShellWrapperPrefixes(segment: readonly string[], depth = 0): readonly string[] {
  let index = 0;
  while (index < segment.length) {
    const token = segment[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
      continue;
    }
    const name = token.replace(/^.*\//u, "");
    if (name === "command") {
      index += 1;
      while (index < segment.length) {
        const opt = segment[index];
        if (opt === "--") {
          index += 1;
          break;
        }
        if (/^-[pvV]+$/u.test(opt)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === "builtin") {
      index += 1;
      if (index < segment.length && segment[index] === "--") {
        index += 1;
      }
      continue;
    }
    if (name === "exec") {
      index += 1;
      while (index < segment.length) {
        const opt = segment[index];
        if (opt === "--") {
          index += 1;
          break;
        }
        if (opt === "-a" || /^-[cl]+a$/u.test(opt)) {
          index += 2;
          continue;
        }
        if (/^-[cl]*a.+/u.test(opt) || /^-[cl]+$/u.test(opt)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === "nohup") {
      index += 1;
      if (index < segment.length && segment[index] === "--") {
        index += 1;
      }
      continue;
    }
    if (name === "time") {
      index += 1;
      while (index < segment.length) {
        const opt = segment[index];
        if (opt === "--") {
          index += 1;
          break;
        }
        if (opt === "-p") {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === "nice") {
      index += 1;
      while (index < segment.length) {
        const opt = segment[index];
        if (opt === "--") {
          index += 1;
          break;
        }
        if (opt === "-n" || opt === "--adjustment") {
          index += 2;
          continue;
        }
        if (/^-n.+/u.test(opt) || /^--adjustment=/u.test(opt) || /^--?\d+$/u.test(opt)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === "env") {
      index += 1;
      while (index < segment.length) {
        const opt = segment[index];
        if (opt === "--") {
          index += 1;
          break;
        }
        if (
          opt === "-i" ||
          opt === "-0" ||
          opt === "--ignore-environment" ||
          opt === "--null" ||
          /^-[i0]+$/u.test(opt)
        ) {
          index += 1;
          continue;
        }
        if (
          opt === "-S" ||
          opt === "--split-string" ||
          /^-[i0]*S$/u.test(opt)
        ) {
          const splitText = segment[index + 1];
          const tail = segment.slice(index + 2);
          if (splitText !== undefined && depth < 16) {
            const expanded = parseEnvSplitString(splitText);
            return stripShellWrapperPrefixes(["env", ...expanded, ...tail], depth + 1);
          }
          index += 1;
          continue;
        }
        if (/^--split-string=/u.test(opt) || /^-[i0]*S.+/u.test(opt)) {
          const splitText = opt.startsWith("--split-string=")
            ? opt.slice("--split-string=".length)
            : opt.slice(opt.indexOf("S") + 1);
          const tail = segment.slice(index + 1);
          if (depth < 16) {
            const expanded = parseEnvSplitString(splitText);
            return stripShellWrapperPrefixes(["env", ...expanded, ...tail], depth + 1);
          }
          index += 1;
          continue;
        }
        if (
          opt === "-u" ||
          opt === "--unset" ||
          opt === "-C" ||
          opt === "--chdir" ||
          /^-[i0]+[uC]$/u.test(opt)
        ) {
          index += 2;
          continue;
        }
        if (
          /^-[i0]*[uC].+/u.test(opt) ||
          /^--unset=/u.test(opt) ||
          /^--chdir=/u.test(opt) ||
          /^[A-Za-z_][A-Za-z0-9_]*=/u.test(opt)
        ) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return segment.slice(index);
}

const gitValueGlobalOptions = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

function skipGitGlobalOptions(args: readonly string[], startIndex: number): number {
  let index = startIndex;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") {
      return index + 1;
    }
    if (gitValueGlobalOptions.has(arg)) {
      index += 2;
      continue;
    }
    if (
      /^(?:--git-dir=|--work-tree=|--namespace=|--super-prefix=|--config-env=|--exec-path=|-C.+|-c.+)/u.test(arg) ||
      arg.startsWith("-")
    ) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function skipGlabGlobalOptions(args: readonly string[], startIndex: number): number {
  let index = startIndex;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "-R" || arg === "--repo" || arg === "-H" || arg === "--hostname") {
      index += 2;
      continue;
    }
    if (
      /^--repo=/u.test(arg) ||
      /^--hostname=/u.test(arg) ||
      /^-R.+/u.test(arg) ||
      /^-H.+/u.test(arg)
    ) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function classifySegmentRisk(segment: readonly string[]): "hard_floor" | "high" | undefined {
  const unwrapped = stripShellWrapperPrefixes(segment);
  if (unwrapped.length === 0) return undefined;

  const program = unwrapped[0].replace(/^.*\//u, "").toLowerCase();

  if (program === "glab") {
    const subIndex = skipGlabGlobalOptions(unwrapped, 1);
    const command = unwrapped[subIndex]?.toLowerCase();
    if (!command) return undefined;

    if (command === "api") {
      return "high";
    }

    const actionIndex = skipGlabGlobalOptions(unwrapped, subIndex + 1);
    const subcommand = unwrapped[actionIndex]?.toLowerCase();

    if (command === "mr" && subcommand === "merge") {
      return "hard_floor";
    }
    if (command === "release" && (subcommand === "create" || subcommand === "delete")) {
      return "hard_floor";
    }
    return undefined;
  }

  if (program === "git") {
    const subIndex = skipGitGlobalOptions(unwrapped, 1);
    const subcommand = unwrapped[subIndex]?.toLowerCase();
    if (subcommand === "push" || subcommand === "merge") {
      return "hard_floor";
    }
    return undefined;
  }

  if (program === "gh") {
    const subIndex = skipGlabGlobalOptions(unwrapped, 1);
    const command = unwrapped[subIndex]?.toLowerCase();
    if (!command) return undefined;
    if (command === "pr") {
      const actionIndex = skipGlabGlobalOptions(unwrapped, subIndex + 1);
      if (unwrapped[actionIndex]?.toLowerCase() === "merge") {
        return "hard_floor";
      }
    }
    if (command === "release") {
      return "hard_floor";
    }
    return undefined;
  }

  return undefined;
}

const PRODUCTION_DEPLOY_HARD_FLOOR: readonly RegExp[] = [
  /\b(?:deploy|release)\b[^|;&]*\b(?:prod|production)\b/iu,
  /\b(?:prod|production)\b[^|;&]*\b(?:deploy|release)\b/iu,
];

/**
 * Classifies command risk for Autopilot runs.
 * Wraps `classifyRisk` and adds wrapper-unwrapped argv/segment-aware hard-floor rules
 * (`git push|merge`, `gh pr merge|release`, `glab mr merge`, `glab release create|delete`,
 * and production deploy/release commands) and `glab api` high-risk classification.
 */
export function autopilotClassifyRisk(command: string, cwd?: string): ApprovalRisk {
  if (PRODUCTION_DEPLOY_HARD_FLOOR.some((pattern) => pattern.test(command))) {
    return "hard_floor";
  }
  const segments = splitRiskCommandSegments(command);
  let hasHighSegment = false;
  for (const segment of segments) {
    const segmentRisk = classifySegmentRisk(segment);
    if (segmentRisk === "hard_floor") {
      return "hard_floor";
    }
    if (segmentRisk === "high") {
      hasHighSegment = true;
    }
  }
  const base = classifyRisk(command, cwd);
  if (base === "hard_floor" || base === "high") {
    return base;
  }
  if (hasHighSegment) {
    return "high";
  }
  return base;
}
