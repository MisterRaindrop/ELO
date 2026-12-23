import type { DailyChatRecord } from "../../../shared/daily-chat";
import { ClaudeChat } from "../../structured-chat/claude-chat";
import { NativeDailyChatAdapter, type NativeDailyChatAdapterDependencies } from "./codex-adapter";

export class ClaudeDailyChatAdapter extends NativeDailyChatAdapter {
  constructor(record: DailyChatRecord, deps: NativeDailyChatAdapterDependencies) {
    super("claude", record, deps, deps.connect ?? ((launch, sink) => new ClaudeChat(launch, sink)));
  }
}
