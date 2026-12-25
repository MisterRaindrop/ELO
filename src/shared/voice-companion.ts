export type VoiceCompanionWindowMode = "orb" | "expanded";

export interface VoiceCompanionFocus {
  kind: "session" | "chat" | "bot" | "daily-chat" | "board" | "autopilot" | "none";
  hostId?: string;
  hostName?: string;
  sessionId?: string;
  sessionName?: string;
  agent?: string;
  projectPath?: string;
  conversationId?: string;
  title?: string;
  updatedAt: string;
}

export interface VoiceCompanionState {
  open: boolean;
  mode: VoiceCompanionWindowMode;
  alwaysOnTop: boolean;
  pendingApprovalCount: number;
  callActive: boolean;
  shortcut: string;
  focus?: VoiceCompanionFocus;
}

export interface VoiceCompanionOpenOptions {
  mode?: VoiceCompanionWindowMode;
  startCall?: boolean;
}

export const VOICE_COMPANION_DEFAULT_SHORTCUT = "CommandOrControl+Shift+Space";

export const voiceCompanionChannels = {
  getState: "voice:companion:get-state",
  open: "voice:companion:open",
  close: "voice:companion:close",
  toggle: "voice:companion:toggle",
  setMode: "voice:companion:set-mode",
  setAlwaysOnTop: "voice:companion:set-always-on-top",
  setCallActive: "voice:companion:set-call-active",
  updateFocus: "voice:companion:update-focus",
  moveBy: "voice:companion:move-by",
  openSettings: "voice:companion:open-settings",
  changed: "voice:companion:changed",
  openSettingsRequested: "voice:companion:open-settings-requested",
} as const;

export const voiceCompanionInvokeChannels = [
  voiceCompanionChannels.getState,
  voiceCompanionChannels.open,
  voiceCompanionChannels.close,
  voiceCompanionChannels.toggle,
  voiceCompanionChannels.setMode,
  voiceCompanionChannels.setAlwaysOnTop,
  voiceCompanionChannels.setCallActive,
  voiceCompanionChannels.updateFocus,
  voiceCompanionChannels.openSettings,
] as const;

export function parseVoiceCompanionWindowMode(value: unknown): VoiceCompanionWindowMode | undefined {
  return value === "orb" || value === "expanded" ? value : undefined;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
}

export function parseVoiceCompanionFocus(value: unknown): VoiceCompanionFocus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "session" && kind !== "chat" && kind !== "bot" && kind !== "daily-chat"
    && kind !== "board" && kind !== "autopilot" && kind !== "none") {
    return undefined;
  }
  const updatedAt = boundedString(record.updatedAt, 64) ?? new Date().toISOString();
  const hostId = boundedString(record.hostId, 160);
  const hostName = boundedString(record.hostName, 200);
  const sessionId = boundedString(record.sessionId, 160);
  const sessionName = boundedString(record.sessionName, 240);
  const agent = boundedString(record.agent, 80);
  const projectPath = boundedString(record.projectPath, 2048);
  const conversationId = boundedString(record.conversationId, 160);
  const title = boundedString(record.title, 240);
  return {
    kind,
    updatedAt,
    ...(hostId ? { hostId } : {}),
    ...(hostName ? { hostName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(agent ? { agent } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(title ? { title } : {}),
  };
}
