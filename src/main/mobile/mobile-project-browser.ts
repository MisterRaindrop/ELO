import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Language } from "../../shared/contracts";

const MAX_SCANNED = 10_000;
const MAX_FOLDERS = 500;

/** Local folder names only. No file contents, shell, SSH or directory mutations. */
export class MobileProjectBrowser {
  constructor(
    private readonly homeDirectory = homedir(),
    private readonly language?: Language | (() => Language),
  ) {}

  private resolveLanguage(requested?: unknown): Language | undefined {
    if (requested === "en" || requested === "zh-CN") return requested;
    return typeof this.language === "function" ? this.language() : this.language;
  }

  async list(value: unknown) {
    const defaultZh = this.resolveLanguage() === "zh-CN";
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(defaultZh ? "目录请求无效。" : "Invalid directory request.");
    }
    const input = value as { path?: unknown; showHidden?: unknown; language?: unknown };
    if (input.language !== undefined && input.language !== "en" && input.language !== "zh-CN") {
      throw new Error(defaultZh ? "语言参数无效。" : "Invalid language option.");
    }
    const activeLanguage = this.resolveLanguage(input.language);
    const zh = activeLanguage === "zh-CN";
    if (input.path !== undefined && typeof input.path !== "string") {
      throw new Error(zh ? "目录路径无效。" : "Invalid directory path.");
    }
    if (input.showHidden !== undefined && typeof input.showHidden !== "boolean") {
      throw new Error(zh ? "隐藏文件夹选项无效。" : "Invalid hidden folders option.");
    }
    const requested = (input.path as string | undefined) || this.homeDirectory;
    if (!isAbsolute(requested) || requested.length > 4096 || /[\u0000-\u001f\u007f]/u.test(requested)) {
      throw new Error(zh ? "请填写 Mac 上的绝对目录路径。" : "Please enter an absolute directory path on your Mac.");
    }
    try {
      const path = await realpath(requested);
      const entries: Array<{ name: string; path: string }> = [];
      let scanned = 0; let truncated = false;
      for await (const entry of await opendir(path)) {
        if (++scanned > MAX_SCANNED) { truncated = true; break; }
        // Do not follow child symlinks while enumerating. Explicit paths are
        // canonicalized above, matching project creation's path resolution.
        if (!entry.isDirectory() || (!input.showHidden && entry.name.startsWith("."))
          || /[\u0000-\u001f\u007f]/u.test(entry.name)) continue;
        if (entries.length === MAX_FOLDERS) { truncated = true; break; }
        const childPath = join(path, entry.name);
        if (childPath.length <= 4096) entries.push({ name: entry.name, path: childPath });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, activeLanguage, { numeric: true }));
      return { path, parentPath: dirname(path) === path ? null : dirname(path), entries, truncated };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new Error(zh ? "此文件夹已不存在或不是目录，请返回上级重新选择。" : "This folder no longer exists or is not a directory. Go back and choose another.");
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new Error(zh ? "ELO 暂时没有读取此文件夹的权限，请在 Mac 上检查权限。" : "ELO does not have permission to read this folder. Check permissions on your Mac.");
      }
      throw new Error(zh ? "暂时无法读取 Mac 文件夹，请重试。" : "Unable to read the Mac folder right now. Please try again.");
    }
  }
}
