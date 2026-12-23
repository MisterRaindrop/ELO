import { gitActionChannels } from "../../shared/git-actions";
import type { GitActionsService } from "../workbench/git-actions/GitActionsService";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

/**
 * The Git sidebar's write and AI actions. register-ipc.ts lists every one of these channels as
 * desktop only (gitActionInvokeChannels): they stage, commit, push and run Agents on hosts, so the
 * phone's command registry never gets them.
 */
export function registerGitActionsIpc(handle: Handle, service: GitActionsService | undefined): void {
  if (!service) return;
  handle(gitActionChannels.settingsGet, () => service.settings());
  handle(gitActionChannels.settingsSet, (_event, value) => service.saveSettings(value));
  handle(gitActionChannels.branchState, (_event, value) => service.branchState(value));
  handle(gitActionChannels.stage, (_event, value) => service.stage(value));
  handle(gitActionChannels.unstage, (_event, value) => service.unstage(value));
  handle(gitActionChannels.commit, (_event, value) => service.commit(value));
  handle(gitActionChannels.push, (_event, value) => service.push(value));
  handle(gitActionChannels.draftCommitMessage, (_event, value) => service.draftCommitMessage(value));
  handle(gitActionChannels.pullRequest, (_event, value) => service.pullRequest(value));
  handle(gitActionChannels.gitlabJobLog, (_event, value) => service.gitlabJobLog(value));
  handle(gitActionChannels.draftPullRequest, (_event, value) => service.draftPullRequest(value));
  handle(gitActionChannels.createPullRequest, (_event, value) => service.createPullRequest(value));
  handle(gitActionChannels.fixChecksPrompt, (_event, value) => service.fixChecksPrompt(value));
  handle(gitActionChannels.resolveCommentsPrompt, (_event, value) => service.resolveCommentsPrompt(value));
}
