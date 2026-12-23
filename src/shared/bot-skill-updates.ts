export interface BotSkillUpdateConflict {
  botId: string;
  botName?: string;
  skillName: string;
  currentText: string;
  bundledText: string;
  currentSha256: string;
  bundledSha256: string;
  updatedAt?: string;
}

export interface BotSkillUpdateSnapshot {
  checkedAt?: string;
  autoUpdatedCount: number;
  conflicts: BotSkillUpdateConflict[];
}

export interface BotSkillBackupAndUpdateInput {
  botId: string;
  skillName: string;
  expectedCurrentSha256: string;
}

export interface BotSkillIgnoreConflictInput {
  botId: string;
  skillName: string;
  bundledSha256: string;
}

export const botSkillUpdateChannels = {
  getState: "bot-skill-update:get-state",
  scan: "bot-skill-update:scan",
  backupAndUpdate: "bot-skill-update:backup-and-update",
  ignoreConflict: "bot-skill-update:ignore-conflict",
} as const;

export const botSkillUpdateEventChannels = {
  changed: "bot-skill-update:changed",
} as const;
