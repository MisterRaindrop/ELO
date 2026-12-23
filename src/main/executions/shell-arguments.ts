/**
 * Parses `env -S` / `--split-string` argument strings according to GNU/BSD `env`
 * splitting rules, including backslash escapes (`\_`, `\t`, `\n`, `\r`, `\f`, `\v`,
 * `\c`, `\#`, quotes) and `#` comments.
 */
export function parseEnvSplitString(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else if (
        ch === "\\" &&
        i + 1 < text.length &&
        (text[i + 1] === "'" || text[i + 1] === "\\")
      ) {
        current += text[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < text.length) {
        const next = text[i + 1];
        i += 1;
        if (next === "c") {
          flush();
          return tokens;
        }
        if (next === "_") {
          current += " ";
        } else if (next === "t") {
          current += "\t";
        } else if (next === "n") {
          current += "\n";
        } else if (next === "r") {
          current += "\r";
        } else if (next === "f") {
          current += "\f";
        } else if (next === "v") {
          current += "\v";
        } else {
          current += next;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/u.test(ch)) {
      flush();
      continue;
    }

    if (ch === "#" && !inToken) {
      break;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      i += 1;
      if (next === "c") {
        flush();
        return tokens;
      }
      if (
        next === "_" ||
        next === "t" ||
        next === "n" ||
        next === "r" ||
        next === "f" ||
        next === "v"
      ) {
        flush();
        continue;
      }
      current += next;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  flush();
  return tokens;
}
