import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { VoiceCharacterPack } from "../../shared/voice";

class CharacterPackError extends Error {}

const MIB = 1024 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBM = [0x1a, 0x45, 0xdf, 0xa3];
const assets = [
  { name: "poster.png", limit: 4 * MIB, signature: PNG },
  { name: "idle.webm", limit: 8 * MIB, signature: WEBM },
  { name: "listening.webm", limit: 8 * MIB, signature: WEBM },
  { name: "thinking.webm", limit: 8 * MIB, signature: WEBM },
  { name: "speaking.webm", limit: 8 * MIB, signature: WEBM },
] as const;

function sameFile(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino; }

/** Reads only the fixed local pack. Source notes and other directory entries are
 * never read or sent to the renderer. Open descriptors and bounded buffers keep
 * replacements/growing files from escaping the validated size and path checks. */
export async function readVoiceCharacter(dataDirectory: string): Promise<VoiceCharacterPack | null> {
  const root = resolve(dataDirectory, "voice-character");
  let rootStat: Stats;
  try { rootStat = await lstat(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CharacterPackError("无法读取本地角色目录。");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new CharacterPackError("本地角色目录必须是真实目录，不能使用符号链接。");

  const handles: FileHandle[] = [];
  try {
    const canonicalRoot = join(await realpath(dataDirectory), "voice-character");
    if (await realpath(root) !== canonicalRoot) throw new CharacterPackError("本地角色目录超出允许范围。");
    const checkRoot = async (): Promise<void> => {
      const current = await lstat(root);
      if (current.isSymbolicLink() || !current.isDirectory() || !sameFile(rootStat, current) || await realpath(root) !== canonicalRoot) {
        throw new CharacterPackError("本地角色目录在读取时发生变化，请重新安装角色。");
      }
    };
    let total = 0;
    const files: { asset: typeof assets[number]; handle: FileHandle; stat: Stats }[] = [];
    for (const asset of assets) {
      await checkRoot();
      const path = join(root, asset.name);
      let stat: Stats;
      try { stat = await lstat(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CharacterPackError(`本地角色素材不完整：缺少 ${asset.name}。`);
        throw new CharacterPackError(`无法读取本地角色素材 ${asset.name}。`);
      }
      if (stat.isSymbolicLink() || !stat.isFile()) throw new CharacterPackError(`角色素材 ${asset.name} 必须是普通文件，不能使用符号链接。`);
      if (await realpath(path) !== join(canonicalRoot, asset.name)) throw new CharacterPackError(`角色素材 ${asset.name} 超出允许范围。`);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      handles.push(handle);
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFile(stat, opened)) throw new CharacterPackError(`角色素材 ${asset.name} 在读取时发生变化。`);
      if (opened.size > asset.limit) throw new CharacterPackError(`角色素材 ${asset.name} 超过 ${asset.limit / MIB} MB 上限。`);
      if (opened.size < asset.signature.length) throw new CharacterPackError(`角色素材 ${asset.name} 格式无效或文件不完整。`);
      total += opened.size;
      if (total > 30 * MIB) throw new CharacterPackError("本地角色素材总大小超过 30 MB 上限。");
      files.push({ asset, handle, stat: opened });
    }

    const data = {} as Record<typeof assets[number]["name"], Uint8Array>;
    for (const { asset, handle, stat } of files) {
      // One extra byte detects growth without allowing an unbounded readFile.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new CharacterPackError(`角色素材 ${asset.name} 在读取时发生变化，请重试。`);
      if (!asset.signature.every((byte, index) => buffer[index] === byte)) throw new CharacterPackError(`角色素材 ${asset.name} 格式无效，必须使用 ${asset.name.endsWith(".png") ? "PNG" : "WebM"} 文件。`);
      data[asset.name] = buffer.subarray(0, length);
    }
    await checkRoot();
    return {
      id: "codexgf-local", label: "CodexGF 本地角色", poster: data["poster.png"],
      clips: { idle: data["idle.webm"], listening: data["listening.webm"], thinking: data["thinking.webm"], speaking: data["speaking.webm"] },
    };
  } catch (error) {
    // Preserve our actionable messages; filesystem diagnostics may contain paths.
    if (error instanceof CharacterPackError) throw error;
    throw new CharacterPackError("无法读取本地角色素材，请确认文件完整且不是符号链接。");
  } finally {
    await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
  }
}
