import type { Language } from "../../shared/contracts";
import type { NativeAgentQuestion, NativeAgentQuestionOption } from "../../shared/bot-contracts";

/** Text outside fenced code blocks, inline code and `>` quotes: what the author actually says. */
export function authoredText(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/gu, "\n")
    .replace(/`[^`\n]*`/gu, " ")
    .split("\n")
    .filter((line) => !/^\s*>/u.test(line))
    .join("\n");
}

const CHOICE_CUE = /(?:请选择|请选|选择(?:一个|一项|其中|哪)|选哪|哪一个|(?:处理|做|要|选)哪些|哪个(?:方案|选项|方向)|哪种|你希望|您希望|你想要?|您想要?|要我(?:先)?(?:做|处理)哪|需要你(?:来)?(?:选择|决定)|请(?:你)?(?:决定|确认)(?:一下)?(?:用|选)|which (?:one|option)|choose|pick (?:one|an option)|select (?:one|an option)|please (?:pick|choose|select)|how would you like|would you like me to)/iu;
const MULTI_CUE = /(?:可多选|多选|可以选多个|可以选择多个|选择多个|一个或多个|select all that apply|one or more|choose any|pick any)/iu;
const OPTION_LINE = /^\s*(?:\*\*)?(?:(\d{1,2})[.)、]|([A-Ha-h])[.)、]|[(（](\d{1,2}|[A-Ha-h])[)）]|[-*•]\s+\[\s?\])\s*(?:\*\*)?\s*(.+?)\s*$/u;

/**
 * Recognises an explicit request for the user to pick among listed options
 * ("请选择：1. … 2. …") in an Agent or Bot reply. Returns one structured
 * question for the existing native question card, or nothing when the text is
 * only an enumerated explanation.
 */
export function explicitChoiceRequest(text: string, id = "choice-1", language?: Language): NativeAgentQuestion | undefined {
  const authored = authoredText(text);
  const lines = authored.split("\n");
  // The last run of two or more consecutive option lines.
  let run: Array<{ index: number; label: string; description?: string }> = [];
  let best: typeof run = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(OPTION_LINE);
    if (match) {
      const body = match[4].replace(/\*\*/gu, "").trim();
      const [label, ...rest] = body.split(/\s*(?:[:：]|\s[-—–]\s)\s*/u);
      run.push({ index, label: label.slice(0, 200), ...(rest.length ? { description: rest.join("：").slice(0, 500) } : {}) });
      continue;
    }
    // A wrapped description line keeps the run going.
    if (run.length && /^\s{2,}\S/u.test(lines[index])) continue;
    if (run.length >= 2) best = run;
    run = [];
  }
  if (run.length >= 2) best = run;
  if (best.length < 2 || best.length > 12) return undefined;
  const before = lines.slice(Math.max(0, best[0].index - 4), best[0].index).join("\n");
  const after = lines.slice(best.at(-1)!.index + 1).join("\n").trim();
  const cue = CHOICE_CUE.test(before) || CHOICE_CUE.test(after) || MULTI_CUE.test(before)
    || /[?？:：]\s*$/u.test(before.trim()) && /[?？]/u.test(`${before}\n${after}`);
  if (!cue) return undefined;
  // A long tail after the list means the list was an explanation, not the question.
  if (after.split("\n").filter((line) => line.trim()).length > 3) return undefined;
  const options: NativeAgentQuestionOption[] = best.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
  if (new Set(options.map((option) => option.label)).size !== options.length) return undefined;
  const question = (before.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? after.split("\n")[0] ?? (language === "en" ? "Select an option." : "请选择")).slice(0, 2_000);
  return {
    id,
    header: (language === "en" ? "Your selection is required" : "需要你选择"),
    question: question || (language === "en" ? "Select an option." : "请选择"),
    options,
    allowOther: true,
    ...(MULTI_CUE.test(`${before}\n${after}`) ? { multiSelect: true } : {}),
  };
}
