export interface ToolSummaryInput {
  tool?: string;
  command?: string;
  filePath?: string;
  pattern?: string;
  query?: string;
  url?: string;
  detail?: string;
}

type ShellWord = { value: string; start: number };

/** A display-only lexer: it never expands variables, substitutions, or executes shell text. */
function shellWords(text: string): ShellWord[] | undefined {
  const words: ShellWord[] = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/u.test(text[index]!)) { index++; continue; }
    const start = index;
    let value = "";
    let quote = "";
    while (index < text.length) {
      const char = text[index]!;
      if (!quote && /\s/u.test(char)) break;
      if (char === "\\" && quote !== "'") {
        const next = text[index + 1];
        if (next === undefined) return undefined;
        if (quote === '"' && !/[\$`"\\\n]/u.test(next)) value += "\\";
        if (next !== "\n") value += next;
        index += 2;
        continue;
      }
      if (char === "'" || char === '"') {
        if (!quote) { quote = char; index++; continue; }
        if (quote === char) { quote = ""; index++; continue; }
      }
      value += char;
      index++;
    }
    if (quote) return undefined;
    words.push({ value, start });
  }
  return words;
}

/** Removes shell argv wrappers without evaluating or unquoting the command's own arguments. */
export function unwrapShellCommand(raw: string): string {
  let command = raw.trim();
  for (let depth = 0; depth < 8; depth++) {
    const words = shellWords(command);
    if (!words || words.length < 3 || !/^(?:\/bin\/)?(?:zsh|bash|sh)$/u.test(words[0]!.value) || !/^-(?:lc|c)$/u.test(words[1]!.value)) break;
    const rest = command.slice(words[2]!.start).trim();
    command = words.length === 3 && /^(?:'|")/u.test(rest) ? words[2]!.value.trim() : rest;
  }
  return command;
}

const clip = (text: string): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};
const basename = (path: string): string => path.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || path;
const string = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

function detailInput(detail: string | undefined): Record<string, unknown> {
  if (!detail) return {};
  try {
    const parsed: unknown = JSON.parse(detail);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function commandInput(value: unknown): string | undefined {
  if (Array.isArray(value) && value.length && value.every((part) => typeof part === "string")) {
    // Shell argv stores the script as one argument; joining before unwrapping loses its quoting.
    if (/^(?:\/bin\/)?(?:zsh|bash|sh)$/u.test(value[0]) && /^-(?:lc|c)$/u.test(value[1] ?? "")) return value.slice(2).join(" ");
    return value.join(" ");
  }
  return string(value);
}

/** Concise UI text with the full input retained separately for expandable inspection. */
export function summarizeToolCall(input: ToolSummaryInput): { summary: string; rawDetail?: string } {
  const args = detailInput(input.detail);
  const tool = (input.tool ?? "").split(/__|\./u).pop()!.toLowerCase().replace(/[_-]/gu, "");
  const rawCommand = input.command ?? commandInput(args.command ?? args.cmd);
  const command = rawCommand ? unwrapShellCommand(rawCommand) : undefined;
  const filePath = input.filePath ?? string(args.filePath ?? args.file_path ?? args.path ?? args.notebook_path);
  const pattern = input.pattern ?? string(args.pattern);
  const query = input.query ?? string(args.query);
  const url = input.url ?? string(args.url);
  const rawDetail = command || input.detail?.trim() || filePath || pattern || query || url;
  const result = (summary: string) => ({ summary: clip(summary), ...(rawDetail ? { rawDetail } : {}) });
  const file = filePath ? basename(filePath) : "文件";
  if (["read", "readfile", "readtextfile"].includes(tool)) return result(`读取 ${file}`);
  if (["edit", "multiedit", "notebookedit", "filechange", "applypatch", "write", "writefile", "writetextfile"].includes(tool)) {
    const patch = string(args.patch ?? args.input) ?? input.detail ?? "";
    const patchFile = patch.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/mu)?.[1];
    return result(`编辑 ${filePath ? file : patchFile ? basename(patchFile) : "文件"}`);
  }
  if (["ls", "list", "listdirectory"].includes(tool)) return result("查看目录");
  if (tool === "glob") return result(pattern ? `查找文件 “${pattern}”` : "查找文件");
  if (["grep", "search"].includes(tool)) return result(pattern || query ? `搜索仓库 “${pattern ?? query}”` : "搜索仓库");
  if (["websearch", "searchquery"].includes(tool)) return result(query ? `搜索网页 “${query}”` : "搜索网页");
  if (["webfetch", "fetch"].includes(tool)) return result(url ? `获取 ${url}` : "获取网页");

  if (command) {
    const words = shellWords(command)?.map((word) => word.value);
    // Compound scripts retain their actual text so a single verb cannot hide later operations.
    if (words?.length && !/[\n;&|<>`]/u.test(command) && !command.includes("$(")) {
      const program = basename(words[0]!);
      const rest = words.slice(1);
      if (["cat", "head", "tail", "sed"].includes(program)) {
        const paths = rest.filter((word) => !word.startsWith("-"));
        const path = program === "cat" ? paths[0] : paths.at(-1);
        const editing = program === "sed" && rest.some((word) => /^-i|^--in-place(?:=|$)/u.test(word));
        if (path && (program !== "sed" || paths.length > 1)) return result(`${editing ? "编辑" : "读取"} ${basename(path)}${program === "cat" && paths.length > 1 ? ` 等 ${paths.length} 个文件` : ""}`);
      }
      if (["ls", "pwd", "tree"].includes(program) || program === "rg" && rest.includes("--files")) return result("查看目录");
      if (["rg", "grep"].includes(program)) {
        const valueFlags = new Set(["-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "--context", "-m", "--max-count", "--encoding", "--include", "--exclude"]);
        let search: string | undefined;
        for (let index = 0; index < rest.length; index++) {
          const word = rest[index]!;
          if (word === "-e" || word === "--regexp") { search = rest[index + 1]; break; }
          if (valueFlags.has(word)) { index++; continue; }
          if (word === "--") { search = rest[index + 1]; break; }
          if (!word.startsWith("-")) { search = word; break; }
        }
        if (search) return result(`搜索仓库 “${search}”`);
      }
      if ((program === "gh" && rest[0] === "api") || (program === "curl" && rest.some((word) => word.includes("api.github.com/")))) return result("查询 GitHub API");
    }
    return result(`运行 ${command}`);
  }
  const fallback = input.tool ? `调用 ${input.tool}` : "工具调用";
  return result(Object.keys(args).length ? fallback : input.detail || fallback);
}
