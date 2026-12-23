import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { previewAssetContentType, readLocalPreviewAsset, REMOTE_PREVIEW_READ } from "./preview-asset";

const run = promisify(execFile);
const denied = [".env", ".env.local", ".git/config", "assets/.private/info.txt", "assets/key.pem", "assets/data.wasm", "assets/README"];

it("uses only the explicit web extension allowlist", () => {
  const extensions = "html htm css js mjs cjs json svg png jpg jpeg gif webp avif ico bmp woff woff2 ttf otf mp4 webm mp3 wav ogg pdf txt md map";
  for (const extension of extensions.split(" ")) {
    expect(previewAssetContentType(`assets/preview.${extension.toUpperCase()}`)).toBeTruthy();
  }
  for (const path of [...denied, "assets/../data.txt", "assets\\.ssh\\key.txt", "asset.css:stream.txt", "/asset.css", "assets//style.css"]) {
    expect(previewAssetContentType(path)).toBeUndefined();
  }
});

async function verifyReader(read: (root: string, path: string) => Promise<Buffer>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moshi-preview-assets-")));
  try {
    await mkdir(join(root, ".git"));
    await mkdir(join(root, "assets", ".private"), { recursive: true });
    for (const path of denied) await writeFile(join(root, path), "private");
    await writeFile(join(root, ".git", "visible.txt"), "private");
    await writeFile(join(root, "assets", "visible.MD"), "preview");
    await expect(read(root, "assets/visible.MD")).resolves.toEqual(Buffer.from("preview"));
    for (const path of denied) await expect(read(root, path)).rejects.toThrow();
    await expect(read(join(root, ".git"), "visible.txt")).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("validates assets inside the local reader", async () => {
  await verifyReader((root, path) => readLocalPreviewAsset(root, path, 1024));
});

it.skipIf(process.platform === "win32")("validates assets inside the remote reader", async () => {
  await verifyReader(async (root, path) => {
    const { stdout } = await run("python3", ["-c", REMOTE_PREVIEW_READ, root, path, "1024"]);
    return Buffer.from(stdout, "base64");
  });
});
