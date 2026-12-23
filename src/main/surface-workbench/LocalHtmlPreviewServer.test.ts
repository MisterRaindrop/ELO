import { afterEach, describe, expect, it, vi } from "vitest";
import realFs, * as fs from "node:fs/promises";
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request, Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostRecord } from "../../shared/contracts";
import { RemoteFileService } from "../workbench/RemoteFileService";
import { HTML_PREVIEW_ASSET_LIMIT, LocalHtmlPreviewServer } from "./LocalHtmlPreviewServer";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, realpath: vi.fn(original.realpath) };
});

const roots: string[] = [];
const servers: LocalHtmlPreviewServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fs.realpath).mockImplementation(realFs.realpath);
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "moshi-preview-")); roots.push(root);
  const directory = join(root, "site"); await mkdir(join(directory, "assets"), { recursive: true });
  await writeFile(join(directory, "页面.html"), '<link rel="stylesheet" href="assets/style.css"><h1>你好</h1>');
  await writeFile(join(directory, "assets/style.css"), "h1 { color: red; }");
  await writeFile(join(root, "secret.txt"), "private");
  await symlink(join(root, "secret.txt"), join(directory, "escape.txt"));
  await symlink(root, join(directory, "escape-dir"));
  const server = new LocalHtmlPreviewServer(); servers.push(server);
  return { root, directory, server };
}

function getRaw(url: string, path: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((accept, reject) => {
    const req = request(url, { path, headers }, (res) => { res.resume(); res.on("end", () => accept(res.statusCode!)); });
    req.on("error", reject); req.end();
  });
}

describe("loopback HTML previews", () => {
  it("serves UTF-8 HTML and live relative assets with correct types, without caching", async () => {
    const { directory, server } = await fixture();
    const preview = await server.register(join(directory, "页面.html"));
    expect(preview.title).toBe("页面.html");
    expect(new URL(preview.url).hostname).toBe("127.0.0.1");
    const html = await fetch(preview.url);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("cache-control")).toBe("no-store");
    expect(await html.text()).toContain("你好");
    const assetUrl = new URL("assets/style.css", preview.url);
    const asset = await fetch(assetUrl);
    expect(asset.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await asset.text()).toContain("red");
    await writeFile(join(directory, "assets/style.css"), "h1 { color: blue; }");
    expect(await (await fetch(assetUrl)).text()).toContain("blue");
    expect((await fetch(assetUrl, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(assetUrl, { method: "POST" })).status).toBe(405);
    await writeFile(join(directory, "other.htm"), "<h1>HTM preview</h1>");
    const htm = await server.register(join(directory, "other.htm"));
    expect((await fetch(htm.url)).headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("rejects missing tokens, traversal, encoded separators, symlink escapes and foreign Host headers", async () => {
    const { directory, server } = await fixture();
    const { url } = await server.register(join(directory, "页面.html"));
    const base = new URL(".", url).pathname;
    expect(await getRaw(url, base.replace(/^\/[^/]+/u, "/wrong") + encodeURIComponent("页面.html"))).toBe(404);
    for (const suffix of ["../secret.txt", "%2e%2e/secret.txt", "assets/%2f..%2fsecret.txt", "assets/%5c..%5csecret.txt", "secret.txt%00.html"]) {
      expect(await getRaw(url, base + suffix)).toBe(403);
    }
    for (const suffix of ["escape.txt", "escape-dir/secret.txt"]) expect((await fetch(new URL(suffix, url))).status).toBe(404);
    expect(await getRaw(url, base + "assets/style.css", { Host: "attacker.test" })).toBe(403);
    await expect(server.register(join(directory, "escape.html"))).rejects.toThrow();
  });

  it("rejects hidden path segments and non-web extensions before reading local or remote assets", async () => {
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      const onListening = args.at(-1) as () => void;
      onListening();
      return this;
    });
    vi.spyOn(Server.prototype, "address").mockReturnValue({ address: "127.0.0.1", family: "IPv4", port: 41234 });
    const { directory, server } = await fixture();
    await mkdir(join(directory, ".git"));
    await mkdir(join(directory, "assets", ".private"));
    for (const path of [".env", ".env.local", ".git/config", "assets/.private/page.html", "private.pem", "assets/unknown.wasm", ".git/index.html"]) {
      await writeFile(join(directory, path), "private");
    }
    const local = await server.register(join(directory, "页面.html"));
    const read = vi.fn(async () => Buffer.from("remote content"));
    const remote = await server.register("/remote/index.html", read);
    const get = (url: string, path: string) => new Promise<number>((done) => {
      let status = 0;
      const response = {
        setHeader: vi.fn(),
        writeHead: (code: number) => { status = code; return response; },
        end: () => done(status),
      };
      server["server"]?.emit("request", { method: "GET", url: path, headers: { host: new URL(url).host } }, response);
    });
    for (const { url } of [local, remote]) {
      const base = new URL(".", url).pathname;
      for (const path of [".env", "%2eenv.local", ".git/config", "assets/%2Eprivate/page.html", "private.pem", "assets/unknown.wasm"]) {
        expect(await get(url, base + path)).toBe(403);
      }
    }
    expect(read).toHaveBeenCalledExactlyOnceWith("/remote", "index.html");
    expect(await get(remote.url, new URL("assets/style.css", remote.url).pathname)).toBe(200);
    await expect(server.register(join(directory, ".git", "index.html"))).rejects.toThrow("not readable");
    await expect(server.register("/remote/.git/index.html", read)).rejects.toThrow("not readable");
  });

  it.skipIf(process.platform === "win32")("reads remote HTML and binary assets through RemoteFileService, rejecting remote symlinks and traversal", async () => {
    const { directory, server } = await fixture();
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
    await writeFile(join(directory, "assets/picture.png"), bytes);
    const host = { id: "remote" } as HostRecord;
    const run = promisify(execFile);
    const files = new RemoteFileService({ run: async (_host, argv) => {
      try {
        const result = await run(argv[0], argv.slice(1), { maxBuffer: 16 * 1024 * 1024 });
        return { ...result, exitCode: 0 };
      } catch { return { stdout: "", stderr: "failed", exitCode: 1 }; }
    } });
    const canonicalRoot = await files.resolvePreviewRoot(host, join(directory, "页面.html"));
    const { url } = await server.register(join(directory, "页面.html"), (root, path) => files.readPreviewAsset(host, root, path, HTML_PREVIEW_ASSET_LIMIT), canonicalRoot);
    expect(await (await fetch(url)).text()).toContain("你好");
    expect(Buffer.from(await (await fetch(new URL("assets/picture.png", url))).arrayBuffer())).toEqual(bytes);
    expect((await fetch(new URL("escape-dir/secret.txt", url))).status).toBe(404);
    expect((await fetch(new URL("escape.txt", url))).status).toBe(404);
    await expect(files.readPreviewAsset(host, directory, "../secret.txt", 100)).rejects.toThrow();
    // Replacing the registered root with a symlink must not grant a new directory.
    await writeFile(join(directory, "asset.txt"), "safe");
    await writeFile(join(directory, "../asset.txt"), "private");
    await rename(directory, `${directory}-old`);
    await symlink(await realpath(join(directory, "..")), directory);
    expect((await fetch(new URL("asset.txt", url))).status).toBe(404);
  });

  it("does not open a file swapped to an outside symlink after realpath validation", async () => {
    const { directory, server } = await fixture();
    const { url } = await server.register(join(directory, "页面.html"));
    const path = join(await realpath(directory), "race.txt");
    await writeFile(path, "safe asset");
    const original = realFs.realpath;
    vi.mocked(fs.realpath).mockImplementation(async (target, ...options) => {
      const answer = await original(target, ...options as []);
      if (String(target) === path) {
        await rm(path);
        await symlink(join(directory, "../secret.txt"), path);
      }
      return answer;
    });
    expect(await (await fetch(new URL("race.txt", url))).text()).not.toContain("private");
  });

  it("bounds remote responses and revokes individual registrations and detached pending registrations", async () => {
    const { directory, server } = await fixture();
    const first = await server.register(join(directory, "页面.html"));
    const second = await server.register(join(directory, "页面.html"));
    server.release(first.url);
    expect((await fetch(first.url)).status).toBe(404);
    expect((await fetch(second.url)).status).toBe(200);
    let finish!: (bytes: Buffer) => void;
    const pending = server.register("/remote/index.html", () => new Promise((resolve) => { finish = resolve; }));
    server.clear();
    finish(Buffer.from("safe"));
    await expect(pending).rejects.toThrow("closed");
    await expect(server.register("/remote/index.html", async () => Buffer.alloc(HTML_PREVIEW_ASSET_LIMIT + 1))).rejects.toThrow("too large");
    expect((await fetch(second.url)).status).toBe(404);
    await expect(Promise.all([server.dispose(), server.dispose()])).resolves.toEqual([undefined, undefined]);
  });

  it("bounds simultaneous asset reads and rejects oversized local files", async () => {
    const { directory, server } = await fixture();
    await writeFile(join(directory, "large.html"), Buffer.alloc(HTML_PREVIEW_ASSET_LIMIT + 1));
    await expect(server.register(join(directory, "large.html"))).rejects.toThrow("not readable");
    let count = 0;
    let finish!: (bytes: Buffer) => void;
    const gate = new Promise<Buffer>((resolve) => { finish = resolve; });
    const { url } = await server.register("/remote/index.html", async (_root, path) => {
      if (path === "index.html") return Buffer.from("<h1>safe</h1>");
      count += 1;
      return gate;
    });
    const requests = Array.from({ length: 8 }, (_, index) => fetch(new URL(`${index}.css`, url)));
    try {
      await vi.waitFor(() => expect(count).toBe(8));
      expect((await fetch(new URL("extra.css", url))).status).toBe(404);
      expect(count).toBe(8);
    } finally {
      finish(Buffer.from("body {}"));
      await Promise.all(requests);
    }
  });
});
