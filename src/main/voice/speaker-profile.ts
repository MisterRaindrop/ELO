import { lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

interface Profile {
  version: number;
  enabled: boolean;
  embedding: number[];
}

export interface LocalSpeakerStatus {
  available: boolean;
  enrolled: boolean;
  enabled: boolean;
  enrolling: false;
  samples: 0;
  requiredSamples: 3;
}

/** Where a profile keeps its voiceprint and the speaker model: inside its own data directory. */
export function speakerDirectory(dataDirectory: string): string {
  return join(dataDirectory, "local-voice");
}

/** The paths the Python agent is given, so it reads the same files this store writes. */
export function speakerPaths(dataDirectory: string): { MOSHI_SPEAKER_PROFILE: string; MOSHI_SPEAKER_MODEL: string } {
  const root = speakerDirectory(dataDirectory);
  return { MOSHI_SPEAKER_PROFILE: join(root, "speaker-data/profile.json"), MOSHI_SPEAKER_MODEL: join(root, "models/wespeaker_zh_cnceleb_resnet34.onnx") };
}

/** The Python agent reads this same profile when each call starts. */
export class SpeakerProfileStore {
  private readonly profilePath: string;
  private readonly modelPath: string;

  constructor(root: string, profilePath = process.env.MOSHI_SPEAKER_PROFILE) {
    this.profilePath = profilePath || join(root, "speaker-data/profile.json");
    this.modelPath = process.env.MOSHI_SPEAKER_MODEL || join(root, "models/wespeaker_zh_cnceleb_resnet34.onnx");
  }

  private async readProfile(): Promise<Profile | undefined> {
    try {
      const info = await lstat(this.profilePath);
      if (!info.isFile() || info.size > 64 * 1024) return undefined;
      const data = JSON.parse(await readFile(this.profilePath, "utf8")) as Partial<Profile>;
      if (!Array.isArray(data.embedding) || data.embedding.length < 64 || data.embedding.length > 4096
        || !data.embedding.every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
      return { version: 1, enabled: data.enabled !== false, embedding: data.embedding };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async status(): Promise<LocalSpeakerStatus> {
    const profile = await this.readProfile();
    const available = await stat(this.modelPath).then((info) => info.isFile()).catch(() => false);
    return { available, enrolled: !!profile, enabled: !!profile?.enabled, enrolling: false, samples: 0, requiredSamples: 3 };
  }

  async control(action: "enable" | "disable" | "delete"): Promise<LocalSpeakerStatus> {
    if (action === "delete") {
      await unlink(this.profilePath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      return this.status();
    }
    const profile = await this.readProfile();
    if (!profile) throw new Error("请先录制你的声纹。");
    const temporary = join(dirname(this.profilePath), `.profile-${process.pid}-${Date.now()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ ...profile, enabled: action === "enable" }), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.profilePath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return this.status();
  }
}
