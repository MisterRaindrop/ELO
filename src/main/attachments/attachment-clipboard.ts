import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { clipboard } from "electron";
import { ATTACHMENT_MAX_ITEMS } from "../../shared/attachments";

async function filenames(data: Buffer): Promise<string[]> {
  if (!data.length || data.length > 1024 * 1024) return [];
  if (data.subarray(0, 6).toString() === "bplist" && process.platform === "darwin") {
    return new Promise((resolve) => {
      const child = execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], { timeout: 1500 }, (error, stdout) => {
        try {
          const array: unknown = error ? [] : JSON.parse(stdout);
          resolve(Array.isArray(array) ? array.filter((item) => typeof item === "string") : []);
        } catch { resolve([]); }
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(data);
    });
  }
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return [...data.toString("utf8").matchAll(/<string>([^<]*)<\/string>/gu)]
    .map(([, text]) => text.replace(/&(amp|lt|gt|quot|apos);/gu, (_, key: string) => entities[key]));
}

/** Finder may offer an image of the icon as well as the actual files. Prefer all file items. */
export async function finderClipboard(): Promise<{ paths: string[]; snapshot?: Electron.ClipboardItem[] }> {
  const candidates = new Set<string>();
  const addUrl = (raw: string) => {
    for (const line of raw.split(/[\r\n\0]/u)) {
      if (!line.startsWith("file://")) continue;
      try { candidates.add(fileURLToPath(line)); } catch { /* Not a local file URL. */ }
    }
  };
  let snapshot: Electron.ClipboardItem[] | undefined;
  const legacy = clipboard as unknown as { readBuffer?(type: string): Buffer; read(type: string): string };
  if (typeof legacy.readBuffer === "function") {
    try {
      for (const path of await filenames(legacy.readBuffer("NSFilenamesPboardType"))) candidates.add(path);
    } catch { /* Not available on this platform. */ }
    try { addUrl(legacy.read("public.file-url")); } catch { /* No file URL. */ }
  } else {
    snapshot = await clipboard.read();
    for (const item of snapshot) {
      for (const type of item.types) {
        const format = /^electron application\/osclipboard;format="(.+)"$/u.exec(type)?.[1] ?? type;
        if (!["NSFilenamesPboardType", "public.file-url", "text/uri-list"].includes(format)) continue;
        const blob = await item.getType(type).catch(() => undefined);
        if (!blob) continue;
        if (!(blob instanceof Blob)) {
          if (typeof blob.url === "string") addUrl(blob.url);
          continue;
        }
        if (blob.size > 1024 * 1024) continue;
        if (format === "NSFilenamesPboardType") {
          for (const path of await filenames(Buffer.from(await blob.arrayBuffer()))) candidates.add(path);
        } else addUrl(await blob.text());
      }
    }
  }
  const paths = new Set<string>();
  for (const raw of candidates) {
    const path = raw.replace(/\/+$/u, "");
    if (!isAbsolute(path) || /[\r\n\0]/u.test(path)) continue;
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile() || info?.isDirectory()) paths.add(path);
    if (paths.size > ATTACHMENT_MAX_ITEMS) break;
  }
  return { paths: [...paths], snapshot };
}
