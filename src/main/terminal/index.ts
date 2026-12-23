export { buildTerminalCommand, buildTmuxAttachCommand, quoteForPosixShell } from "./command";
export { TerminalManager } from "./TerminalManager";
export type {
  PtyLike,
  PtySpawn,
  ResolvedTerminalTarget,
  TerminalCommand,
  TerminalExitEvent,
  TerminalManagerOptions,
  TerminalOpenOptions,
  TerminalOpenResult,
  TerminalTargetResolver,
} from "./types";
