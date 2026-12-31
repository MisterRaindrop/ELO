import { EventEmitter } from "node:events";
import { mkdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownAssetRequest } from "../../shared/surface-workbench";
import { LocalHostRunner, makeScratch, testHost, type Scratch } from "../workbench/git-actions/git-actions-test-support";
import { MARKDOWN_ASSET_LIMIT, MarkdownAssetService } from "./MarkdownAssetService";

const net = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn(), interfaces: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: net.lookup } }));
vi.mock("node:https", () => ({ default: { get: net.get } }));
vi.mock("node:os", async importOriginal => {
  const mod = await importOriginal<typeof import("node:os")>();
  return { ...mod, default: { ...mod, networkInterfaces: net.interfaces } };
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
let scratch: Scratch;
let runner: LocalHostRunner;
let assets: MarkdownAssetService;
let root: string;
let docs: string;

beforeEach(async () => {
  scratch = makeScratch("elo-images-");
  runner = new LocalHostRunner(scratch.env);
  assets = new MarkdownAssetService(runner);
  root = join(scratch.root, "repo");
  docs = join(root, "docs");
  await mkdir(docs, { recursive: true });
  await writeFile(join(docs, "index.md"), "");
  net.interfaces.mockReturnValue({ en0: [{ address: "8.8.4.4" }, { address: "2606:4700::1111" }] });
});
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); scratch.cleanup(); });

function read(src: string, local: boolean, extra?: Partial<MarkdownAssetRequest>, signal?: AbortSignal) {
  return assets.readAsset(testHost, local, {
    hostId: testHost.id, documentPath: join(docs, "index.md"), workspaceRoot: root, src, ...extra,
  }, signal);
}

it("reads the real Chinese README assets from a checkout, including an ELO-managed worktree", async () => {
  const documentPath = resolve("README.zh-CN.md");
  const sample = await readFile(documentPath, "utf8");
  const paths = [...new Set(Array.from(sample.matchAll(/(?:src|srcset)="(docs\/assets\/[^"]+)"/gu), match => match[1]))];
  expect(paths).toHaveLength(5);
  for (const src of paths) {
    const asset = await read(src, true, { documentPath, workspaceRoot: process.cwd() });
    expect(asset.mime).toBe(src.endsWith(".svg") ? "image/svg+xml" : src.endsWith(".gif") ? "image/gif" : "image/png");
    expect(asset.base64).toBe(await readFile(src, "base64"));
  }
});

describe.each([true, false])("Markdown filesystem images (local=%s)", local => {
  it("resolves document-relative, workspace-relative and absolute references under authorized roots", async () => {
    await mkdir(join(docs, ".assets"));
    const logo = join(docs, ".assets", "logo 1.png");
    await writeFile(logo, png);
    const expected = { mime: "image/png", base64: png.toString("base64"), sizeBytes: png.length, resolvedPath: logo };
    expect(await read("./.assets/logo%201.png?v=1#fragment", local)).toEqual(expected);
    expect(await read(logo, local, { workspaceRoot: "/unrelated" })).toEqual(expected);
    for (const dir of [".github", ".images", ".media", "images"]) {
      await mkdir(join(root, dir));
      const path = join(root, dir, "a.PNG");
      await writeFile(path, png);
      expect(await read("../" + dir + "/a.PNG", local)).toEqual({ ...expected, resolvedPath: path });
      await expect(read(path, local, { workspaceRoot: undefined })).rejects.toThrow(/outside/);
      await expect(read(path, local, { workspaceRoot: "/unrelated" })).rejects.toThrow(/outside/);
    }
    if (local) expect(runner.calls).toHaveLength(0);
  });

  it("accepts images inside a managed worktree without granting access to private app data", async () => {
    const workspaceRoot = join(root, ".moshi", "worktrees", "project");
    const request = { documentPath: join(workspaceRoot, "README.md"), workspaceRoot };
    await mkdir(workspaceRoot, { recursive: true });
    const logo = join(workspaceRoot, "logo.png");
    await writeFile(logo, png);
    for (const path of [logo, "./logo.png"]) {
      await expect(read(path, local, request)).resolves.toMatchObject({ resolvedPath: logo });
    }
    for (const path of [".moshi/private.png", "../../private.png", ".git/logo.png", "../sibling/logo.png"]) {
      await expect(read(path, local, request)).rejects.toThrow();
    }
    await expect(read("logo.png", local, {
      documentPath: join(root, ".ssh", "README.md"), workspaceRoot: join(root, ".ssh"),
    })).rejects.toThrow(/Hidden/u);
  });

  it("rejects both symlink directories and final symlinks even for an image with a valid signature", async () => {
    await writeFile(join(scratch.root, "secret.png"), png);
    await symlink(scratch.root, join(docs, "escape"));
    await symlink(join(scratch.root, "secret.png"), join(docs, "link.png"));
    await expect(read("escape/secret.png", local)).rejects.toThrow();
    await expect(read("link.png", local)).rejects.toThrow();
    await expect(read("secret.png", local, { documentPath: join(docs, "escape", "fake.md"), workspaceRoot: undefined })).rejects.toThrow();
  });

  it("rejects extension mismatches, oversized images and active SVG content", async () => {
    const path = join(docs, "a.jpg");
    await writeFile(path, png);
    await expect(read("a.jpg", local)).rejects.toThrow(/signature/);
    await truncate(path, MARKDOWN_ASSET_LIMIT + 1);
    await expect(read("a.jpg", local)).rejects.toThrow();
    const svg = join(docs, "bad.svg");
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" onload="run()"></svg>');
    await expect(read("bad.svg", local)).rejects.toThrow(/signature/);
  });

  it("reads exactly 16 MiB even with the SSH runner's encoded output ceiling", async () => {
    const path = join(docs, "big.png");
    await writeFile(path, png);
    await truncate(path, MARKDOWN_ASSET_LIMIT);
    const asset = await read("big.png", local);
    expect(asset.sizeBytes).toBe(MARKDOWN_ASSET_LIMIT);
    expect(Buffer.from(asset.base64, "base64").subarray(0, png.length)).toEqual(png);
    expect(runner.calls).toHaveLength(local ? 0 : 2);
  });
});

it("rejects traversal, hidden paths, unsupported extensions and ambiguous URLs before SSH", async () => {
  for (const src of ["../../secret.png", "../../repo/visible.png", "%2e%2e/%2e%2e/secret.png", "assets%5csecret.png",
    "/repo-other/image.png", root + "-other/logo.png", "//example.org/a.png", "a.html", "bad%00.png",
    ".git/logo.png", ".SSH/file.png", ".env.png", ".env.local/a.png", ".aws/a.png", ".gnupg/a.png", ".npmrc/a.png",
    "assets/.private/key.jpg", ".git/../a.png", ".assets/.env/a.jpg", "%2egit/image.png", "/tmp/../secret.png"]) {
    await expect(read(src, false), src).rejects.toThrow();
  }
  expect(runner.calls).toHaveLength(0);
});

it("rejects a different file version on the second SSH chunk", async () => {
  const run = vi.spyOn(runner, "run");
  for (const version of ["a", "b"]) run.mockResolvedValueOnce({
    stdout: JSON.stringify({ size: MARKDOWN_ASSET_LIMIT, version, data: Buffer.alloc(MARKDOWN_ASSET_LIMIT / 2).toString("base64") }),
    stderr: "", exitCode: 0,
  });
  await expect(read("big.png", false)).rejects.toThrow(/changed/);
});

it.each([
  ["jpg", "image/jpeg", "\xff\xd8\xff\xe0"], ["gif", "image/gif", "GIF89a"],
  ["webp", "image/webp", "RIFF\0\0\0\0WEBP"], ["avif", "image/avif", "\0\0\0\x14ftypmif1\0\0\0\0avif"],
  ["bmp", "image/bmp", "BM\x36\0"], ["ico", "image/x-icon", "\0\0\x01\0\x01\0"],
  ["svg", "image/svg+xml", '<?xml version="1.0"?>\n<!-- sample --><svg xmlns="http://www.w3.org/2000/svg"><path /></svg>'],
])("recognizes a %s signature", async (ext, mime, signature) => {
  const name = "picture." + ext;
  const content = Buffer.from(signature, "latin1");
  await writeFile(join(docs, name), content);
  expect(await read(name, true)).toMatchObject({ mime, base64: content.toString("base64") });
});

function reply(statusCode: number, headers: Record<string, string>, parts: Buffer[] = []) {
  net.get.mockImplementationOnce((_url, _options, callback) => {
    const response = Object.assign(Readable.from(parts), { statusCode, headers });
    queueMicrotask(() => callback(response));
    return new EventEmitter();
  });
}

describe("opt-in HTTPS image requests", () => {
  const url = "https://images.example/graphic";
  const accept = { allowRemote: true };

  it("requires explicit consent and refuses credentials, insecure and non-web schemes", async () => {
    await expect(read(url, true)).rejects.toThrow();
    for (const src of ["http://example.org/a.png", "javascript:alert(1)", "data:image/png,x", "file:///tmp/a.png",
      "https://user:password@images.example/a.png", "https://localhost/a.png", "https://example.local/a.png"]) {
      await expect(read(src, true, accept)).rejects.toThrow();
    }
    expect(net.lookup).not.toHaveBeenCalled();
    expect(net.get).not.toHaveBeenCalled();
  });

  it("blocks local interfaces, private, mapped, special and mixed DNS answers before any connection", async () => {
    for (const ip of ["0.0.0.0", "127.1", "2130706433", "10.2.3.4", "172.16.1.1", "192.168.1.3", "169.254.169.254",
      "100.64.1.1", "100.127.255.254", "224.0.0.1", "8.8.4.4", "[::]", "[::1]", "[::ffff:127.0.0.1]",
      "[fe80::1]", "[fc00::1]", "[fd00::1]", "[64:ff9b::a00:1]", "[2606:4700:0:0::1111]"]) {
      await expect(read("https://" + ip + "/x", true, accept), ip).rejects.toThrow(/Blocked/);
    }
    net.lookup.mockResolvedValueOnce([{ address: "8.8.8.8" }, { address: "fd00::10" }]);
    await expect(read(url, false, accept)).rejects.toThrow(/Blocked/);
    expect(net.get).not.toHaveBeenCalled();
  });

  it("pins the checked address, follows an HTTPS redirect with fresh DNS and sends no credentials", async () => {
    net.lookup.mockResolvedValueOnce([{ address: "8.8.8.8" }]).mockResolvedValueOnce([{ address: "2606:4700:4700::1111" }]);
    reply(302, { location: "https://cdn.example/pixel" });
    reply(200, { "content-type": "image/png; charset=binary" }, [png.subarray(0, 4), png.subarray(4)]);
    expect(await read(url, false, accept)).toEqual({
      mime: "image/png", base64: png.toString("base64"), sizeBytes: png.length, resolvedPath: "https://cdn.example/pixel",
    });
    expect(net.lookup.mock.calls.map(([host]) => host)).toEqual(["images.example", "cdn.example"]);
    const done = vi.fn();
    for (const [, options] of net.get.mock.calls) {
      expect(options.headers).toEqual({ Accept: "image/*", "Accept-Encoding": "identity" });
      expect(options).toMatchObject({ agent: false, rejectUnauthorized: true });
      options.lookup("ignored", {}, done);
    }
    expect(done.mock.calls).toEqual([[null, "8.8.8.8", 4], [null, "2606:4700:4700::1111", 6]]);
    expect(net.lookup).toHaveBeenCalledTimes(2);
  });

  it("checks same-origin redirects again and bounds redirect loops", async () => {
    net.lookup.mockResolvedValueOnce([{ address: "8.8.8.8" }]).mockResolvedValueOnce([{ address: "127.0.0.1" }]);
    reply(302, { location: "/other" });
    await expect(read(url, true, accept)).rejects.toThrow(/Blocked/);
    expect(net.get).toHaveBeenCalledTimes(1);
    net.lookup.mockResolvedValue([{ address: "8.8.8.8" }]);
    for (let i = 0; i < 4; i++) reply(307, { location: "/again" });
    await expect(read(url, true, accept)).rejects.toThrow(/redirect/);
    expect(net.get).toHaveBeenCalledTimes(5);
  });

  it("rejects insecure, credentialed and local redirect targets before a second connection", async () => {
    net.lookup.mockResolvedValue([{ address: "8.8.8.8" }]);
    for (const location of ["http://cdn.example/img", "https://user:password@cdn.example/img", "https://[::1]/img"]) {
      reply(301, { location });
      await expect(read(url, true, accept)).rejects.toThrow(/HTTPS|Blocked/);
    }
    expect(net.lookup).toHaveBeenCalledTimes(3);
    expect(net.get).toHaveBeenCalledTimes(3);
  });

  it("enforces the MIME signature, response size and stream limit even without Content-Length", async () => {
    net.lookup.mockResolvedValue([{ address: "8.8.8.8" }]);
    reply(200, { "content-type": "image/gif" }, [png]);
    await expect(read(url, true, accept)).rejects.toThrow(/signature/);
    reply(200, { "content-type": "image/png", "content-length": String(MARKDOWN_ASSET_LIMIT + 1) });
    await expect(read(url, true, accept)).rejects.toThrow(/too large/);
    reply(200, { "content-type": "image/png" }, [Buffer.alloc(MARKDOWN_ASSET_LIMIT), png]);
    await expect(read(url, true, accept)).rejects.toThrow(/too large/);
  });

  it("aborts a pending lookup and never connects after cancellation", async () => {
    let finish!: (addresses: { address: string }[]) => void;
    net.lookup.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const controller = new AbortController();
    const result = read(url, true, accept, controller.signal);
    controller.abort();
    await expect(result).rejects.toThrow();
    finish([{ address: "8.8.8.8" }]);
    await Promise.resolve();
    expect(net.get).not.toHaveBeenCalled();
  });

  it("applies the overall timeout even while DNS is stalled", async () => {
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
    net.lookup.mockReturnValueOnce(new Promise(() => {}));
    const result = read(url, true, accept);
    expect(deadline).toHaveBeenCalledExactlyOnceWith(10_000);
    timeout.abort(new Error("Timeout"));
    await expect(result).rejects.toThrow("Timeout");
    expect(net.get).not.toHaveBeenCalled();
  });
});
