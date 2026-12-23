// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { addFloatingTab, closeFloatingTab, defaultFloatingSettings, emptyFloatingWorkspace, floatingId, normalizeFloatingWorkspace, type FloatingNote, type FloatingSettings, type FloatingSnapshot, type FloatingTabKind, type FloatingWorkspace } from "../../shared/floating-workspace";

interface StoredWorkspace { settings: FloatingSettings; trustedDirectories: string[]; workspace: FloatingWorkspace; noteTitles: Record<string, string> }
interface StoreOptions { dataDirectory: string; home: string; pickDirectory?: () => Promise<string | null>; pickDocument?: () => Promise<string | null> }
const MAX_NOTE_BYTES = 2_000_000;
export class FloatingWorkspaceStore {
  readonly dataDirectory: string;
  readonly notesDirectory: string;
  private readonly file: string;
  private state: StoredWorkspace = { settings: { ...defaultFloatingSettings }, trustedDirectories: [], workspace: emptyFloatingWorkspace(), noteTitles: {} };
  private loaded?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly noteWrites = new Map<string, Promise<void>>();
  constructor(private readonly options: StoreOptions) {
    this.dataDirectory = options.dataDirectory;
    this.notesDirectory = join(this.dataDirectory, "floating-workspace");
    this.file = join(this.dataDirectory, "floating-workspace.json");
  }
  private expand(input: string): string { return resolve(input === "~" ? this.options.home : input.startsWith("~/") ? join(this.options.home, input.slice(2)) : isAbsolute(input) ? input : join(this.options.home, input)); }
  private load(): Promise<void> {
    return this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<StoredWorkspace>;
        const settings = raw.settings;
        this.state = {
          workspace: normalizeFloatingWorkspace(raw.workspace),
          // Trust is approval-time spelling. Resolving links here would silently regrant access.
          trustedDirectories: [...new Set((Array.isArray(raw.trustedDirectories) ? raw.trustedDirectories : []).filter((v): v is string => typeof v === "string" && !!v.trim()).map((v) => this.expand(v.trim())))],
          settings: { enabled: typeof settings?.enabled === "boolean" ? settings.enabled : true, directory: typeof settings?.directory === "string" ? settings.directory.trim() : "", triggerLocation: settings?.triggerLocation === "status-bar" ? "status-bar" : "floating-button" },
          noteTitles: Object.fromEntries(Object.entries(raw.noteTitles ?? {}).filter(([id, title]) => floatingId(id) && typeof title === "string").map(([id, title]) => [id, title.slice(0, 200)])),
        };
      } catch { /* Missing or corrupt state starts with a usable empty workspace. */ }
    })();
  }
  private mutate<T>(change: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => { await this.load(); const value = await change(); await this.persist(); return value; });
    this.tail = result.catch(() => undefined); return result;
  }
  private async persist(): Promise<void> {
    await mkdir(this.dataDirectory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(this.state), { mode: 0o600, flag: "wx" }); await rename(temporary, this.file);
  }
  private snapshot(): FloatingSnapshot { return structuredClone({ settings: this.state.settings, workspace: this.state.workspace, notesDirectory: this.notesDirectory }); }
  async get(): Promise<FloatingSnapshot> { await this.tail; await this.load(); return this.snapshot(); }
  async updateSettings(input: unknown): Promise<FloatingSnapshot> {
    return this.mutate(async () => {
      const patch = input && typeof input === "object" ? input as Record<string, unknown> : {};
      if (typeof patch.enabled === "boolean") this.state.settings.enabled = patch.enabled;
      if (patch.triggerLocation === "floating-button" || patch.triggerLocation === "status-bar") this.state.settings.triggerLocation = patch.triggerLocation;
      if (typeof patch.directory === "string") {
        const text = patch.directory.trim(); const canonical = text ? await this.canonicalDirectory(this.expand(text)) : null;
        this.state.settings.directory = text === "~" ? "~" : canonical && this.state.trustedDirectories.includes(canonical) ? canonical : "";
      }
      return this.snapshot();
    });
  }
  private async canonicalDirectory(input: string): Promise<string | null> {
    try { if (!(await stat(input)).isDirectory()) return null; await access(input, constants.R_OK | constants.X_OK); return resolve(await realpath(input)); } catch { return null; }
  }
  private async aboveHome(input: string): Promise<boolean> {
    const homes = [resolve(this.options.home), await realpath(this.options.home).catch(() => this.options.home)];
    return homes.some((home) => { const rel = relative(input, home); return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); });
  }
  async pickDirectory(): Promise<FloatingSnapshot> {
    const chosen = await this.options.pickDirectory?.();
    if (!chosen) return this.get();
    return this.mutate(async () => {
      const canonical = await this.canonicalDirectory(this.expand(chosen));
      if (!canonical || await this.aboveHome(canonical)) throw new Error("Invalid floating workspace directory");
      this.state.trustedDirectories = [...new Set([...this.state.trustedDirectories, canonical])];
      this.state.settings.directory = canonical; return this.snapshot();
    });
  }
  async ensureNotesDirectory(): Promise<string> {
    await mkdir(this.notesDirectory, { recursive: true, mode: 0o700 });
    // Fail closed if the app-owned directory has been replaced with a link.
    const parent = await realpath(this.dataDirectory);
    if (resolve(await realpath(this.notesDirectory)) !== join(parent, "floating-workspace")) throw new Error("Invalid notes directory");
    return this.notesDirectory;
  }
  private async trustedDirectory(): Promise<string | null> {
    const value = this.state.settings.directory; if (!value) return null;
    const spelled = this.expand(value); const canonical = await this.canonicalDirectory(spelled);
    return canonical === spelled && this.state.trustedDirectories.includes(spelled) && !await this.aboveHome(spelled) ? spelled : null;
  }
  async resolveTerminalDirectory(): Promise<string> { await this.get(); return await this.trustedDirectory() ?? this.options.home; }
  async fileRoots(): Promise<{ extraRoots: string[]; exactRoots: string[] }> {
    await this.get(); const directory = await this.trustedDirectory();
    return { extraRoots: [this.notesDirectory], exactRoots: directory ? [directory] : [] };
  }
  async readDocumentAsset(input: string): Promise<{ mime: string; data: string; encoding: "utf8" | "base64" }> {
    if (typeof input !== "string" || input.length > 8192 || !isAbsolute(input)) throw new Error("Invalid document path");
    const roots = await this.fileRoots(); await this.ensureNotesDirectory();
    const target = await realpath(input);
    const allowed = await Promise.all([...roots.extraRoots, ...roots.exactRoots].map(async (root) => {
      const canonical = await realpath(root).catch(() => "");
      if (!canonical) return false;
      const rel = relative(canonical, target); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    }));
    if (!allowed.some(Boolean)) throw new Error("Document is outside floating workspace roots");
    const mime = ({ ".md": "text/markdown", ".markdown": "text/markdown", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" } as Record<string, string>)[extname(target).toLowerCase()];
    if (!mime) throw new Error("Unsupported document asset");
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const info = await handle.stat(); if (!info.isFile() || info.size > MAX_NOTE_BYTES) throw new Error("Document is too large"); const bytes = await handle.readFile(); const encoding = mime === "text/markdown" ? "utf8" : "base64"; return { mime, encoding, data: bytes.toString(encoding) }; } finally { await handle.close(); }
  }
  async saveWorkspace(input: unknown): Promise<FloatingSnapshot> {
    return this.mutate(async () => {
      const next = normalizeFloatingWorkspace(input);
      // Creation and closing have lifecycle side effects and their own handlers.
      if (next.tabs.length !== this.state.workspace.tabs.length || next.tabs.some((tab) => !this.state.workspace.tabs.some((old) => old.id === tab.id && old.kind === tab.kind && old.agent === tab.agent))) throw new Error("Invalid floating workspace tabs");
      this.state.workspace = next;
      for (const tab of next.tabs) if (tab.kind === "markdown") this.state.noteTitles[tab.id] = tab.title;
      return this.snapshot();
    });
  }
  async createTab(input: { kind: FloatingTabKind; agent?: "claude" | "codex" }): Promise<FloatingSnapshot> {
    return this.mutate(async () => {
      if (!input || !["terminal", "browser", "markdown"].includes(input.kind) || this.state.workspace.tabs.length >= 96 || (input.agent !== undefined && !["claude", "codex"].includes(input.agent))) throw new Error("Invalid floating tab");
      const id = randomUUID(); const title = input.agent ?? input.kind;
      if (input.kind === "markdown") { await this.ensureNotesDirectory(); await writeFile(join(this.notesDirectory, `${id}.md`), "", { mode: 0o600, flag: "wx" }); this.state.noteTitles[id] = title; }
      this.state.workspace = addFloatingTab(this.state.workspace, { id, kind: input.kind, title, ...(input.kind === "browser" ? { url: "about:blank" } : {}), ...(input.kind === "terminal" && input.agent ? { agent: input.agent } : {}) });
      return this.snapshot();
    });
  }
  async closeTab(id: string): Promise<FloatingSnapshot> { await this.noteWrites.get(id); return this.mutate(async () => { this.state.workspace = closeFloatingTab(this.state.workspace, id); return this.snapshot(); }); }
  private async notePath(id: string): Promise<string> { if (!floatingId(id)) throw new Error("Invalid note"); await this.ensureNotesDirectory(); return join(this.notesDirectory, `${id}.md`); }
  async readNote(id: string): Promise<string> {
    await this.noteWrites.get(id);
    const file = await open(await this.notePath(id), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const info = await file.stat(); if (!info.isFile() || info.size > MAX_NOTE_BYTES) throw new Error("Note is too large"); return await file.readFile("utf8"); } finally { await file.close(); }
  }
  async writeNote(id: string, text: string): Promise<void> {
    const result = (this.noteWrites.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await this.get();
      if (!this.state.workspace.tabs.some((t) => t.kind === "markdown" && t.id === id) || typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_NOTE_BYTES) throw new Error("Invalid note");
      const target = await this.notePath(id); const temporary = `${target}.${randomUUID()}.tmp`;
      await writeFile(temporary, text, { flag: "wx", mode: 0o600 }); await rename(temporary, target);
    });
    this.noteWrites.set(id, result);
    void result.then(() => { if (this.noteWrites.get(id) === result) this.noteWrites.delete(id); }, () => undefined);
    return result;
  }
  async listNotes(): Promise<FloatingNote[]> {
    await this.get(); await this.ensureNotesDirectory();
    return (await readdir(this.notesDirectory)).filter((file) => file.endsWith(".md") && floatingId(file.slice(0, -3))).map((file) => ({ id: file.slice(0, -3), title: this.state.noteTitles[file.slice(0, -3)] ?? file.slice(0, -3) }));
  }
  async openNote(id: string): Promise<FloatingSnapshot> {
    await this.readNote(id);
    return this.mutate(async () => { if (!this.state.workspace.tabs.some((t) => t.id === id)) this.state.workspace = addFloatingTab(this.state.workspace, { id, kind: "markdown", title: this.state.noteTitles[id] ?? "markdown" }); return this.snapshot(); });
  }
  async openDocument(): Promise<FloatingSnapshot | null> {
    const picked = await this.options.pickDocument?.(); if (!picked) return null;
    if (!/\.(md|markdown)$/iu.test(picked)) throw new Error("Invalid Markdown document");
    const info = await stat(picked); if (!info.isFile() || info.size > MAX_NOTE_BYTES) throw new Error("Note is too large");
    const text = await readFile(picked, "utf8");
    // Import into owned storage; opening a document does not grant its parent directory.
    return this.mutate(async () => {
      const id = randomUUID(); await this.ensureNotesDirectory(); await writeFile(join(this.notesDirectory, `${id}.md`), text, { mode: 0o600, flag: "wx" });
      const title = basename(picked); this.state.noteTitles[id] = title;
      this.state.workspace = addFloatingTab(this.state.workspace, { id, kind: "markdown", title }); return this.snapshot();
    });
  }
}
