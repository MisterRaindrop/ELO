import { useState } from "react";
import { boardCompletionCopy, botItemChannels, type BotItemBoardCompletion } from "../../../../shared/bot-items";
import type { Language } from "../../../../shared/contracts";
import { errorText, type ItemsClient } from "./use-bot-items";
import "./board-completion.css";

/** A non-blocking decision shared by the Items panel and the bell's Activity feed. */
export function BoardCompletionPrompt({ prompt, client, language = "zh-CN" }: {
  prompt: BotItemBoardCompletion;
  client: Pick<ItemsClient, "invoke">;
  language?: Language;
}): React.JSX.Element | null {
  const t = boardCompletionCopy[language];
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState("");
  if (answered) return null;
  const answer = (markDone: boolean): void => {
    if (busy) return;
    setBusy(true);
    setError("");
    void client.invoke(botItemChannels.boardAnswer, { eventId: prompt.eventId, taskId: prompt.taskId, markDone, language })
      .then(() => setAnswered(true), (reason: unknown) => setError(errorText(reason)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="board-completion" role="group" aria-label={t.question(prompt.title)}>
      <p>{t.question(prompt.title)}</p>
      <div className="board-completion__actions">
        <button type="button" disabled={busy} onClick={() => answer(true)}>{t.markDone}</button>
        <button type="button" disabled={busy} onClick={() => answer(false)}>{t.notNow}</button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
