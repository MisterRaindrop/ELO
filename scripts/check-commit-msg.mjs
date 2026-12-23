import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CJK_PATTERN = /[\u3400-\u9FFF\uF900-\uFAFF]/u;

const CONVENTIONAL_TITLE = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^()\s]+\))?!?: \S.*$/u;
const GIT_TITLE = /^(?:Merge \S.*|Revert ".+")$/u;

export function validateCommitMessage(message, { allowGitTitle = true } = {}) {
  if (CJK_PATTERN.test(message)) return "Commit messages and pull request titles must be in English.";

  const title = message.split(/\r?\n/u, 1)[0];
  if ([...title].length > 100) return "The title must be 100 characters or fewer.";
  if (CONVENTIONAL_TITLE.test(title) || (allowGitTitle && GIT_TITLE.test(title))) return null;

  return "Use a Conventional Commit title such as feat(scope): describe the change.";
}

function main(args) {
  let message;
  if (args.length === 2 && args[0] === "--text") {
    message = args[1];
  } else if (args.length === 1 && args[0] === "--stdin") {
    message = readFileSync(0, "utf8");
  } else if (args.length === 1 && !args[0].startsWith("--")) {
    message = readFileSync(args[0], "utf8");
  } else {
    throw new Error("Usage: check-commit-msg.mjs <file> | --text <message> | --stdin");
  }

  const error = validateCommitMessage(message);
  if (error) throw new Error(error);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`[check-commit-msg] ${error.message}`);
    process.exitCode = 1;
  }
}
