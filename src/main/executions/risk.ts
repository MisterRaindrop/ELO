import type { ApprovalRisk } from "../../shared/execution-contracts";
import { parseEnvSplitString } from "./shell-arguments";

export const pathsOutside = (raw: string, cwd?: string, { allowTemp = true } = {}): boolean => {
  // The shell drops a backslash before any character but a space: `\/Users` is `/Users`.
  const command = raw.replace(/''|""/gu, "").replace(/\\([^\s])/gu, "$1");
  // The home directory: `~/x`, a bare `~`, `~user` (also redirected from, `<~/x`; a quoted `~` stays a `~`),
  // and `$HOME` or `${HOME}`, which the shell expands inside double quotes too.
  if (/(?:^|[\s=<>])~[\w.-]*(?:\/|$|[\s'";|&)<>])|(?:^|[\s=<>"'])\$\{?HOME\b/u.test(command)) return true;
  // Unknown parameter expansion can construct an absolute path after parsing.
  if (/(?:^|[\s=<>"'])\$\{[^}]+\}/u.test(command)) return true;
  // A relative path that climbs out (`../x`, `a/../../y`, `cd ..`) may leave the session directory.
  if (/(?:^|[\s=<>'"(:/])\.\.(?=\/|$|[\s'";|&)<>])/u.test(command)) return true;
  // Quoted paths may hold spaces (`"…/Application Support/…"`); they are read whole, then left out
  // of the unquoted scan so their pieces are not mistaken for paths.
  const quoted = [...command.matchAll(/"(\/[^"]*)"|'(\/[^']*)'/gu)].map((match) => match[1] ?? match[2]);
  const rest = command.replace(/"[^"]*"|'[^']*'/gu, " ").replace(/\\ /gu, "\u0000");
  const bare = rest.match(/(?:^|[\s=<>(])(\/[^\s;|&)]*)/gu)?.map((match) => match.replace(/^[\s=<>(]/u, "").replace(/\u0000/gu, " ")) ?? [];
  const root = cwd?.replace(/\/+$/u, "");
  return [...quoted, ...bare].some((path) => /(?:^|\/)\.\.(?:\/|$)/u.test(path) || !(path === "/dev/null" || (allowTemp && /^\/(?:private\/)?tmp\//u.test(path))
    || (root && root !== "" && (path === root || path.startsWith(`${root}/`)))));
};

/** The text of an ANSI-C quoted string (`$'…'`) as bash reads it; `start` is just past the opening quote. */
function ansiC(command: string, start: number): { text: string; end: number } {
  let text = "";
  let i = start;
  const digits = (pattern: RegExp, max: number): string => {
    let taken = "";
    while (taken.length < max && i < command.length && pattern.test(command[i])) taken += command[i++];
    return taken;
  };
  while (i < command.length && command[i] !== "'") {
    if (command[i] !== "\\" || i + 1 >= command.length) {
      text += command[i++];
      continue;
    }
    i += 1;
    const escape = command[i++];
    const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", "\"": "\"", "?": "?" };
    if (escape in simple) text += simple[escape];
    else if (/[0-7]/u.test(escape)) {
      i -= 1;
      text += String.fromCodePoint(Number.parseInt(digits(/[0-7]/u, 3), 8));
    } else if (escape === "x" || escape === "u" || escape === "U") {
      const hex = digits(/[0-9a-fA-F]/u, escape === "x" ? 2 : escape === "u" ? 4 : 8);
      const code = hex ? Number.parseInt(hex, 16) : Number.NaN;
      text += Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : `\\${escape}${hex}`;
    } else if (escape === "c" && i < command.length) {
      text += String.fromCharCode(command.charCodeAt(i++) & 0x1f);
    } else text += `\\${escape}`;
  }
  return { text, end: Math.min(i + 1, command.length) };
}

const gitOptionsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const packageOptionsWithValue = new Set(["-C", "-w", "--cwd", "--dir", "--prefix", "--registry", "--workspace", "--filter", "--userconfig"]);
const dockerOptionsWithValue = new Set(["-H", "-c", "-l", "--host", "--context", "--log-level", "--config", "--tlscacert", "--tlscert", "--tlskey"]);
const xargsOptionsWithValue = new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]);
const envOptionsWithValue = new Set(["-u", "-C", "--unset", "--chdir"]);
const sudoOptionsWithValue = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-T", "--user", "--group", "--chdir"]);
const ghOptionsWithValue = new Set(["-R", "--repo", "--hostname"]);
const niceOptionsWithValue = new Set(["-n", "--adjustment"]);
const timeoutOptionsWithValue = new Set(["-k", "-s", "--kill-after", "--signal"]);
const stdbufOptionsWithValue = new Set(["-i", "-o", "-e", "--input", "--output", "--error"]);
const findTestsWithValue = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-newer", "-regex", "-iregex"]);
const gitRemoteWrites = new Set(["add", "set-url", "set-head", "set-branches", "remove", "rm", "rename", "prune", "update"]);
const inspectionCommands = new Set(["cat", "echo", "printf", "grep", "egrep", "fgrep", "rg", "ls", "head", "tail", "wc", "find", "jq", "sed", "sort"]);
const releaseWords = /(?<![-\w])(?:prod|production|deploy|release)\b/iu;
const highPrograms = /^(?:curl|wget|ssh|scp|rsync|nc|telnet|ftp|sftp|http|httpie|WebFetch|WebSearch|web_search|fetch|npx|pnpx|bunx|uvx|pipx|rm|unlink|rmdir|shred|truncate|dd|mkfs|mv|sudo|chown)$/iu;
const packageManagers = /^(?:npm|pnpm|yarn|pip3?|uv|apt(?:-get)?|yum|dnf|brew|cargo|go|gem|composer)$/iu;
const maxDepth = 16;

function firstOperand(words: string[], start: number, takesValue?: ReadonlySet<string>): number {
  let i = start;
  for (; i < words.length && words[i].startsWith("-") && words[i] !== "-"; i += 1) {
    if (words[i] === "--") return i + 1;
    if (takesValue?.has(words[i])) i += 1;
  }
  return i;
}

function commandRisk(words: string[], quoted: ReadonlySet<number>, inspect: (script: string) => ApprovalRisk, start = 0, depth = 0): ApprovalRisk {
  if (depth >= maxDepth) return "hard_floor";
  while (/^[A-Za-z_]\w*=/.test(words[start] ?? "")) start += 1;
  const program = (words[start] ?? "").split("/").at(-1)?.toLowerCase();
  if (!program) return "low";
  const next = start + 1;
  const operand = (options?: ReadonlySet<string>) => firstOperand(words, next, options);
  const forwarded = (index: number) => commandRisk(words, quoted, inspect, index, depth + 1);

  switch (program) {
    case "if": case "then": case "elif": case "else": case "while": case "until": case "do": case "!":
    case "time": case "nohup": case "builtin": case "setsid":
      return forwarded(operand());
    case "exec": {
      let at = next;
      while (/^-[cla]/.test(words[at] ?? "")) at += /^-[cl]*a$/.test(words[at]) ? 2 : 1;
      return forwarded(firstOperand(words, at));
    }
    case "nice":
      return forwarded(operand(niceOptionsWithValue));
    case "timeout": case "gtimeout":
      return forwarded(operand(timeoutOptionsWithValue) + 1);
    case "stdbuf":
      return forwarded(operand(stdbufOptionsWithValue));
    case "command":
      return /^-[pvV]*[vV]/.test(words[next] ?? "") ? "low" : forwarded(operand());
    case "sudo": case "doas":
      return forwarded(operand(sudoOptionsWithValue)) === "hard_floor" ? "hard_floor" : "high";
    case "env": {
      let at = next;
      for (; at < words.length && words[at].startsWith("-"); at += 1) {
        const flag = words[at];
        if (flag === "--") return forwarded(at + 1);
        const split = /^(?:-[i0]*S|--split-string=)(.*)$/s.exec(flag);
        if (split || flag === "--split-string") {
          const attached = flag.startsWith("--split-string=") || Boolean(split?.[1]);
          const source = (attached ? split?.[1] : words[++at]) ?? "";
          const expanded = parseEnvSplitString(source);
          const tail = words.slice(at + 1);
          const literal = new Set([...quoted].filter((index) => index > at).map((index) => index - at + expanded.length));
          return commandRisk(["env", ...expanded, ...tail], literal, inspect, 0, depth + 1);
        }
        if (envOptionsWithValue.has(flag) || /^-[i0]+[uC]$/.test(flag)) at += 1;
      }
      return forwarded(at);
    }
    case "sh": case "bash": case "zsh": case "dash": case "ksh": case "fish": {
      let script = false;
      let at = next;
      for (; at < words.length && words[at].startsWith("-") && words[at] !== "-"; at += 1) {
        const flag = words[at];
        if (flag === "--") { at += 1; break; }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag) || (program === "fish" && flag === "--command")) script = true;
        if (program === "fish" && flag.startsWith("--command=")) return inspect(flag.slice("--command=".length));
        if (flag === "-o" || flag === "-O" || flag === "--rcfile" || flag === "--init-file") at += 1;
      }
      if (script) return inspect(words[at] ?? "");
      break;
    }
    case "eval":
      return inspect(words.slice(next).join(" "));
    case "xargs":
      return forwarded(operand(xargsOptionsWithValue));
    case "find": {
      let result: ApprovalRisk = "low";
      for (let i = next; i < words.length; i += 1) {
        if (findTestsWithValue.has(words[i])) { i += 1; continue; }
        if (words[i] === "-delete") result = "high";
        if (!/^-(?:exec|execdir|ok|okdir)$/.test(words[i])) continue;
        let end = i + 1;
        while (end < words.length && words[end] !== ";" && words[end] !== "+") end += 1;
        if (commandRisk(words.slice(i + 1, end), new Set(), inspect, 0, depth + 1) === "hard_floor") return "hard_floor";
        result = "high";
        i = end;
      }
      return result;
    }
    case "git": {
      const at = operand(gitOptionsWithValue);
      for (let i = next; i < at; i += 1) {
        const word = words[i];
        const config = gitOptionsWithValue.has(word) ? words[++i] : word.replace(/^(?:-c|--config(?:-env)?=)/, "");
        if ((word.startsWith("-c") || word.startsWith("--config")) && /^alias\.[^=]+=/i.test(config ?? "")) return "hard_floor";
      }
      const subcommand = words[at]?.toLowerCase();
      const args = words.slice(at + 1);
      const separator = args.indexOf("--");
      const flags = separator === -1 ? args : args.slice(0, separator);
      if (subcommand === "push" || subcommand === "merge") return "hard_floor";
      if ((subcommand === "branch" || subcommand === "tag") && flags.some((arg) => arg === "--delete" || /^-[^-]*[dD]/.test(arg))) return "hard_floor";
      if (["pull", "fetch", "clone", "submodule", "restore", "rebase"].includes(subcommand)) return "high";
      if (subcommand === "remote" && gitRemoteWrites.has(args[0])) return "high";
      if ((subcommand === "reset" && flags.includes("--hard")) || (subcommand === "clean" && flags.some((arg) => /^-[^-]*f/.test(arg)))
        || (subcommand === "checkout" && args[0] === "--") || (subcommand === "stash" && args[0] === "drop")) return "high";
      return "low";
    }
    case "gh": {
      const at = operand(ghOptionsWithValue);
      if (words[at] === "release" || (words[at] === "pr" && words[firstOperand(words, at + 1, ghOptionsWithValue)] === "merge")) return "hard_floor";
      if (words[at] === "api") {
        const args = words.slice(at + 1);
        const method = args.findIndex((arg) => arg === "-X" || arg === "--method");
        const writes = method >= 0 ? /^(?:PUT|POST|PATCH|DELETE)$/i.test(args[method + 1] ?? "")
          : args.some((arg) => /^(?:(?:-X|--method=)(?:PUT|POST|PATCH|DELETE)$|-(?:f|F)|--(?:raw-)?field(?:=|$)|--input(?:=|$))/i.test(arg));
        return writes && args.some((arg) => /\bpulls\/[^/]+\/merge(?:[?#]|$)/.test(arg)) ? "hard_floor" : "high";
      }
      break;
    }
    case "kubectl":
      return "hard_floor";
    case "docker": {
      const at = operand(dockerOptionsWithValue);
      if (words[at] === "push" || (words[at] === "image" && words[at + 1] === "push")) return "hard_floor";
      break;
    }
    case "terraform":
      if (["apply", "destroy"].includes(words[operand()])) return "hard_floor";
      break;
    case "npm": case "pnpm": case "yarn": case "cargo": case "twine": case "gem":
      if ((/^(?:npm|pnpm|yarn)$/.test(program) ? ["publish"] : ["publish", "upload", "push"]).includes(words[operand(packageOptionsWithValue)])) return "hard_floor";
      break;
    case "chmod":
      if (words.includes("-R")) return "high";
      break;
  }
  if (highPrograms.test(program) || (packageManagers.test(program) && /^(?:install|i|add|get|update|upgrade)$/.test(words[operand(packageOptionsWithValue)] ?? ""))) return "high";
  if (/^python[\d.]*$/.test(program) && words[next] === "-c" && /\b(?:urllib|requests|httpx|aiohttp|socket)\b/.test(words[next + 1] ?? "")) return "high";
  const hasRiskWord = (word: string, index: number) =>
    ((index === 0 || !quoted.has(start + index)) && releaseWords.test(word)) || word.includes("://");
  return !inspectionCommands.has(program) && words.slice(start).some(hasRiskWord) ? "high" : "low";
}

/** Inspect shell words after quote removal. A quoted argument is data unless its caller executes it. */
export function classifyRisk(command: string, cwd?: string): ApprovalRisk {
  // Bound cumulative work across shell scripts and substitutions. If the limit is exhausted the
  // uninspected tail could still contain a hard-floor action.
  let budget = 256 * 1024;
  const inspect = (script: string, depth: number): ApprovalRisk => {
    budget -= script.length;
    if (depth >= maxDepth || budget < 0) return "hard_floor";
    let i = 0;
    let risk: ApprovalRisk = "low";
    const raise = (next: ApprovalRisk): void => {
      if (risk === "low" || next === "hard_floor") risk = next;
    };
    const scan = (closing = "", nesting = 0): void => {
      if (depth + nesting >= maxDepth) { raise("hard_floor"); return; }
      let words: string[] = [];
      const quoted = new Set<number>();
      let word = "";
      let inWord = false;
      let hasQuotes = false;
      let redirect = false;
      const push = (): void => {
        if (inWord && !redirect) {
          if (hasQuotes) quoted.add(words.length);
          words.push(word);
        }
        if (inWord) redirect = false;
        word = "";
        inWord = false;
        hasQuotes = false;
      };
      const run = (): void => {
        push();
        if (words.length) raise(commandRisk(words, quoted, (body) => inspect(body, depth + nesting + 1)));
        words = [];
        quoted.clear();
        redirect = false;
      };
      const substitution = (end: string, skip: number): void => {
        i += skip;
        const start = i;
        scan(end, nesting + 1);
        if (pathsOutside(script.slice(start, i), cwd)) raise("high");
      };
      const doubleQuote = (): void => {
        i += 1;
        while (i < script.length && script[i] !== '"' && risk !== "hard_floor") {
          const ch = script[i];
          const next = script[i + 1];
          if (ch === "\\" && next && "\\`$\"\n".includes(next)) {
            if (next !== "\n") word += next;
            i += 2;
          } else if ((ch === "$" && next === "(") || ch === "`") {
            substitution(ch === "`" ? "`" : ")", ch === "`" ? 1 : 2);
            word += "$()";
          } else {
            word += ch;
            i += 1;
          }
        }
        i += 1;
      };
      while (i < script.length && risk !== "hard_floor") {
        const ch = script[i];
        const next = script[i + 1];
        if (ch === closing) { run(); i += 1; return; }
        if (ch === "'" || (ch === "$" && next === "'")) {
          hasQuotes = true;
          if (ch === "$") {
            const ansi = ansiC(script, i + 2);
            word += ansi.text;
            i = ansi.end;
          } else {
            const end = script.indexOf("'", i + 1);
            word += script.slice(i + 1, end === -1 ? script.length : end);
            i = end === -1 ? script.length : end + 1;
          }
          inWord = true;
        } else if (ch === '"' || (ch === "$" && next === '"')) {
          hasQuotes = true;
          if (ch === "$") i += 1;
          doubleQuote();
          inWord = true;
        } else if (ch === "\\" && next !== undefined) {
          if (next !== "\n") { word += next; inWord = true; }
          i += 2;
        } else if (ch === "`" || ((ch === "$" || ch === "<" || ch === ">") && next === "(")) {
          substitution(ch === "`" ? "`" : ")", ch === "`" ? 1 : 2);
          word += "$()";
          inWord = true;
        } else if (ch === "(") {
          run();
          i += 1;
          scan(")", nesting + 1);
        } else if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
          if (inWord && /^\d+$/.test(word)) { word = ""; inWord = false; }
          push();
          redirect = true;
          i += 1;
          while (i < script.length && "<>&|".includes(script[i])) i += 1;
        } else if (";|&\r\n)".includes(ch) || (!inWord && (ch === "{" || ch === "}") && (!next || /[\s;|&]/u.test(next)))) {
          run();
          i += 1;
        } else if (ch === " " || ch === "\t") {
          push();
          i += 1;
        } else if (ch === "#" && !inWord) {
          const eol = script.indexOf("\n", i);
          i = eol === -1 ? script.length : eol;
        } else {
          word += ch;
          inWord = true;
          i += 1;
        }
      }
      run();
    };
    scan();
    return risk === "low" && pathsOutside(script, cwd) ? "high" : risk;
  };
  return inspect(command, 0);
}
