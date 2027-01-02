import type { DailyChatAdapterTurn, DailyChatRecord } from "../../../shared/daily-chat";
import { AcpChat } from "../../structured-chat/acp-chat";
import type { ChatConnection, ConnectionLaunch } from "../../structured-chat/connection";
import { NativeDailyChatAdapter, type NativeDailyChatAdapterDependencies } from "./codex-adapter";
import { priorDailyChatTurns } from "./conversation-history";

export class AntigravityDailyChatAdapter extends NativeDailyChatAdapter {
  constructor(record: DailyChatRecord, deps: NativeDailyChatAdapterDependencies) {
    super("antigravity", record, deps, (launch, sink) => {
      const acpLaunch: ConnectionLaunch = {
        ...launch, resumeOptional: true,
        permission: launch.dailyPolicy === "full" ? "full" : launch.dailyPolicy === "approve-each" ? "default" : "read-only",
      };
      return deps.connect?.(acpLaunch, sink) ?? new AcpChat("antigravity", acpLaunch, sink);
    });
  }

  protected override async firstTurnContext(input: DailyChatAdapterTurn, connection: ChatConnection, resume?: string): Promise<string> {
    if (resume && (!(connection instanceof AcpChat) || await connection.sessionLoaded)) return "";
    const prior = priorDailyChatTurns(input, (user, answer) => user.text.length + answer.length);
    if (!prior.length) return "";
    const history = prior.map(({ user, answer }) => `User: ${user.text}${answer ? `\nAssistant: ${answer}` : ""}`).join("\n\n");
    return `<prior_conversation>\n${history.slice(-16_000)}\n</prior_conversation>`;
  }
}
