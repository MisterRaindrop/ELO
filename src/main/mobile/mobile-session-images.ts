import { rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ATTACHMENT_MAX_ITEMS, shellEscapePath } from "../../shared/attachments";
import { estimateBase64Bytes } from "../../shared/cloud-sessions";
import type { HostRecord, StartSessionInput } from "../../shared/contracts";
import { SHELL_MOSHI_HOME } from "../../shared/moshi-paths";
import type { RemoteCommandRunner } from "../remote";
import { MAX_LAUNCH_PROMPT } from "../sessions/agent-launch";
import { validateCodexCloudImagePaths } from "../sessions/cloud-launch";
import { localImageDirectory, saveLocalImage, sniffImageType } from "../terminal/image-files";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
type Image = { data: Buffer; ext: "png" | "jpg" | "gif" | "webp" };

function decodeImage(item: unknown): Image {
  if (!item || typeof item !== "object" || Array.isArray(item) || !("data" in item) ||
      typeof item.data !== "string" || !item.data) throw new Error("图片数据无效");
  if (item.data.length > estimateBase64Bytes(MAX_IMAGE_BYTES)) throw new Error("单张图片不能超过 2 MiB");
  const data = Buffer.from(item.data, "base64");
  if (data.length > MAX_IMAGE_BYTES) throw new Error("单张图片不能超过 2 MiB");
  // Buffer.from silently ignores invalid characters and incomplete padding.
  if (data.toString("base64") !== item.data) throw new Error("图片 Base64 编码无效");
  switch (sniffImageType(data)) {
    case "image/png": return { data, ext: "png" };
    case "image/jpeg": return { data, ext: "jpg" };
    case "image/gif": return { data, ext: "gif" };
    case "image/webp": return { data, ext: "webp" };
    default: throw new Error("图片格式无效，仅支持 PNG、JPEG、GIF 或 WebP");
  }
}

// Keep image bytes off the command line. Probe the decoder without consuming stdin.
const STAGE_SCRIPT = String.raw`
set -eu
umask 077
if [ -z "${"${MOSHI_HOME:-}"}" ]; then
  case "$HOME" in /*) ;; *) exit 1 ;; esac
fi
moshi_home="${SHELL_MOSHI_HOME}"
case "$moshi_home" in /*) ;; *) exit 1 ;; esac
dir="$moshi_home/uploads"
for folder in "$moshi_home" "$dir"; do
  [ ! -L "$folder" ] || exit 1
  mkdir -p "$folder"
  [ -d "$folder" ] && [ -O "$folder" ] || exit 1
done
chmod 700 "$dir"
find "$dir" -maxdepth 1 -type f -name 'image-*' -mmin +1440 -delete 2>/dev/null || :
if command -v uuidgen >/dev/null 2>&1; then id=$(uuidgen)
elif [ -r /proc/sys/kernel/random/uuid ]; then id=$(cat /proc/sys/kernel/random/uuid)
else id=$(python3 -c 'import uuid; print(uuid.uuid4())'); fi
file="$dir/image-$id.$1"
set -C
exec 3>"$file"
trap 'rm -f "$file"' EXIT
if [ "$(printf YQ== | base64 -d 2>/dev/null)" = a ]; then base64 -d >&3
elif [ "$(printf YQ== | base64 -D 2>/dev/null)" = a ]; then base64 -D >&3
elif command -v openssl >/dev/null 2>&1; then openssl base64 -d -A >&3
else python3 -c 'import base64,sys; sys.stdout.buffer.write(base64.b64decode(sys.stdin.buffer.read(), validate=True))' >&3
fi
exec 3>&-
test -s "$file"
printf '%s\n' "$file"
trap - EXIT
`;

interface Target {
  host: HostRecord;
  local: boolean;
  runner: RemoteCommandRunner;
  directory?: string;
}

async function stageRemoteImage({ host, runner }: Target, image: Image): Promise<string> {
  const result = await runner.run(host, ["sh", "-c", STAGE_SCRIPT, "moshi-stage-image", image.ext], {
    stdin: image.data.toString("base64"), timeoutMs: 30_000,
  });
  const path = result.stdout.replace(/\r?\n$/u, "");
  if (result.exitCode !== 0 || !path.startsWith("/") || /\p{Cc}/u.test(path)) throw new Error("远端图片暂存失败");
  return path;
}

export async function stageSessionImages(start: StartSessionInput, value: unknown, target: Target): Promise<StartSessionInput> {
  if (value == null) return start;
  if (!Array.isArray(value) || value.length > 8) throw new Error("图片附件必须是最多 8 张的数组");
  if (!value.length) return start;
  if (start.agent === "shell") throw new Error("普通终端不支持图片附件，请选择 Agent");
  if (start.cloud?.provider === "agy") throw new Error("AGY 云端暂不支持启动时附带图片附件。");

  const images = Array.from(value, decodeImage);
  const directory = target.directory ?? localImageDirectory("moshi-hub");
  if (target.local && (!isAbsolute(directory) || /\p{Cc}/u.test(directory))) throw new Error("图片暂存目录无效");
  const body = (start.prompt ?? "").replace(/\r\n?/gu, "\n").trimEnd();
  const tooLong = () => new Error(`第一条消息太长（上限 ${MAX_LAUNCH_PROMPT} 字）`);
  if (start.cloud) {
    if (!target.local || !target.directory) throw new Error("Codex 云端需要本机图片暂存目录");
    if ((start.imagePaths?.length ?? 0) + images.length > ATTACHMENT_MAX_ITEMS) throw new Error("图片附件不能超过 30 张");
    await validateCodexCloudImagePaths(start.imagePaths ?? [], {
      imageDirectory: directory,
      additionalBase64Bytes: images.reduce((sum, image) => sum + estimateBase64Bytes(image.data.length), 0),
    });
  } else if (body.length + 2 >= MAX_LAUNCH_PROMPT) {
    throw tooLong();
  }

  const paths: string[] = [];
  try {
    for (const image of images) {
      paths.push(target.local ? await saveLocalImage(directory, image) : await stageRemoteImage(target, image));
    }
    if (start.cloud) return { ...start, imagePaths: [...(start.imagePaths ?? []), ...paths] };
    const prompt = [body, paths.map(shellEscapePath).join(" ")].filter(Boolean).join("\n\n");
    if (prompt.length > MAX_LAUNCH_PROMPT) throw tooLong();
    return { ...start, prompt };
  } catch (error) {
    if (target.local) await Promise.allSettled(paths.map((path) => rm(path)));
    throw error;
  }
}
