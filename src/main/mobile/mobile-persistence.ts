import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseMobileProjectId } from "./mobile-project-id";

export async function writeMobileFile(path: string, contents: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, path);
    const parent = await open(directory, "r");
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await rm(temporary, { force: true }); }
}

export type MobileTransport = "tailscale" | "relay";
export interface MobilePermissions {
  accessMode?: "full" | "read-only";
  restrictProjects?: boolean;
  allowedProjectIds?: string[];
}
export interface MobileDevice extends MobilePermissions { id: string; name: string; hash: string; expiresAt: number }
export interface RelayDevice extends MobileDevice { relayAccessHash: string; identityScope: string }
export const isFingerprint = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const devicePath = (directory: string, transport: MobileTransport) =>
  join(directory, transport === "relay" ? "relay-devices.json" : "devices.json");

function validMobilePermissions(value: unknown): value is MobilePermissions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { accessMode, restrictProjects, allowedProjectIds } = value as Partial<Record<keyof MobilePermissions, unknown>>;
  return (accessMode === undefined || accessMode === "full" || accessMode === "read-only") &&
    (restrictProjects === undefined || typeof restrictProjects === "boolean") &&
    (allowedProjectIds === undefined || (Array.isArray(allowedProjectIds) && [...allowedProjectIds].every(parseMobileProjectId)));
}

export function copyMobilePermissions({ accessMode, restrictProjects, allowedProjectIds }: MobilePermissions): MobilePermissions {
  return {
    ...(accessMode === undefined ? {} : { accessMode }),
    ...(restrictProjects === undefined ? {} : { restrictProjects }),
    ...(allowedProjectIds === undefined ? {} : { allowedProjectIds: [...allowedProjectIds] }),
  };
}

export function pairingPermissions(value: unknown): MobilePermissions {
  if (!validMobilePermissions(value)) throw new Error("手机授权范围无效");
  if (value.restrictProjects === true && !value.allowedProjectIds?.length) {
    throw new Error("限制项目访问时至少选择一个项目");
  }
  return copyMobilePermissions(value);
}

export async function readMobileDevices(directory: string, transport: "tailscale"): Promise<MobileDevice[]>;
export async function readMobileDevices(directory: string, transport: "relay"): Promise<RelayDevice[]>;
export async function readMobileDevices(directory: string, transport: MobileTransport): Promise<MobileDevice[]> {
  try {
    const devices = JSON.parse(await readFile(devicePath(directory, transport), "utf8"));
    if (!Array.isArray(devices) || devices.some((d) => !d || typeof d.id !== "string" || !isFingerprint(d.hash)
      || !Number.isFinite(d.expiresAt) || (transport === "relay" &&
        (!/^[A-Za-z0-9_-]{1,128}$/.test(d.id) || d.id === "pairing" ||
          !isFingerprint(d.relayAccessHash) || !isFingerprint(d.identityScope))) || !validMobilePermissions(d))) {
      throw new Error("手机授权数据损坏");
    }
    return devices;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}
