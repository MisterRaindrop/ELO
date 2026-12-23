import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";

const directories: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(process.cwd(), ".floating-test-")); directories.push(root);
  const home = join(root, "home"); await mkdir(home);
  const approved = join(home, "approved"); await mkdir(approved);
  const picker = vi.fn(async () => approved);
  const store = new FloatingWorkspaceStore({ dataDirectory: root, home, pickDirectory: picker });
  return { root, home, approved, picker, store };
}
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("floating workspace main persistence and directory authority", () => {
  it("defaults fresh and existing empty settings to home without granting document access there", async () => {
    const { store, root, home, approved } = await fixture();
    expect(await store.resolveTerminalDirectory()).toBe(home);
    expect(await store.fileRoots()).toEqual({ extraRoots: [store.notesDirectory], exactRoots: [] });
    await store.pickDirectory();
    const reloaded = new FloatingWorkspaceStore({ dataDirectory: root, home });
    expect(await reloaded.resolveTerminalDirectory()).toBe(approved);
    await reloaded.updateSettings({ directory: "" });
    expect(await new FloatingWorkspaceStore({ dataDirectory: root, home }).resolveTerminalDirectory()).toBe(home);
    expect((await reloaded.fileRoots()).exactRoots).toEqual([]);
  });
  it("only the native picker grants trusted roots; renderer trust lists are ignored", async () => {
    const { store, approved, home } = await fixture();
    await store.updateSettings({ directory: approved, trustedDirectories: [approved], enabled: "yes", triggerLocation: "unsafe" });
    expect((await store.get()).settings).toEqual({ enabled: true, directory: "", triggerLocation: "floating-button" });
    expect(await store.resolveTerminalDirectory()).toBe(home);
    await store.pickDirectory();
    expect(await store.resolveTerminalDirectory()).toBe(approved);
    expect(await store.fileRoots()).toEqual({ extraRoots: [store.notesDirectory], exactRoots: [approved] });
    const persisted = await readFile(join(store.dataDirectory, "floating-workspace.json"), "utf8");
    expect(persisted).toContain(JSON.stringify(approved));
    expect((await store.get()).settings).not.toHaveProperty("trustedDirectories");
  });
  it("rejects trust repointing through symlinks and excludes directories above home", async () => {
    const { store, approved, root, home } = await fixture();
    await store.pickDirectory(); await rm(approved, { recursive: true }); await symlink(root, approved);
    expect(await store.resolveTerminalDirectory()).toBe(home);
    expect((await store.fileRoots()).exactRoots).toEqual([]);
  });
  it("saves Markdown only under the owned directory and restores tabs/layout across restart", async () => {
    const { store, root, home } = await fixture();
    const note = await store.createTab({ kind: "markdown" });
    const id = note.workspace.tabs[0].id;
    await store.writeNote(id, "# scratch\nHello");
    expect(await readFile(join(store.notesDirectory, `${id}.md`), "utf8")).toBe("# scratch\nHello");
    const reloaded = new FloatingWorkspaceStore({ dataDirectory: root, home });
    expect((await reloaded.get()).workspace).toEqual(note.workspace);
    expect(await reloaded.readNote(id)).toBe("# scratch\nHello");
    await expect(store.writeNote("../../escape", "bad")).rejects.toThrow();
    await expect(store.writeNote(id, "x".repeat(2_000_001))).rejects.toThrow();
  });
  it("imports a picked Markdown document and keeps it after its tab closes", async () => {
    const { root, home } = await fixture(); const input = join(home, "source.md"); await writeFile(input, "# imported");
    const store = new FloatingWorkspaceStore({ dataDirectory: root, home, pickDocument: async () => input });
    const opened = await store.openDocument(); const id = opened!.workspace.tabs[0].id;
    expect(await store.readNote(id)).toBe("# imported");
    await store.closeTab(id);
    expect((await store.listNotes()).some((note) => note.id === id)).toBe(true);
    await store.openNote(id);
    expect((await store.get()).workspace.tabs[0].id).toBe(id);
  });
  it("reads supported document assets only inside current file-access roots, never through escaping links", async () => {
    const { store, home, approved } = await fixture(); await store.pickDirectory();
    await writeFile(join(approved, "readme.md"), "# allowed"); await writeFile(join(home, "outside.md"), "private");
    await symlink(join(home, "outside.md"), join(approved, "escape.md"));
    expect(await store.readDocumentAsset(join(approved, "readme.md"))).toEqual({ mime: "text/markdown", data: "# allowed", encoding: "utf8" });
    await expect(store.readDocumentAsset(join(home, "outside.md"))).rejects.toThrow();
    await expect(store.readDocumentAsset(join(approved, "escape.md"))).rejects.toThrow();
  });
});
