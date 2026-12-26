import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { autoModeShortcut, unwrapShell } from "../../../src/main/executions/auto-mode";
import { readOnlyCodexCommandVerdict, readOnlyCommandVerdict } from "../../../src/main/executions/read-only";
import { classifyRisk, pathsOutside } from "../../../src/main/executions/risk";
import type { ApprovalRisk } from "../../../src/shared/execution-contracts";

type CommandCase = {
  title: string;
  command: string;
  risk: ApprovalRisk;
  readOnlyAllowed: boolean;
  auto: ReturnType<typeof autoModeShortcut>;
};

const spec = JSON.parse(readFileSync(new URL("../../specs/risk-readonly.json", import.meta.url), "utf8")) as {
  schemaVersion: number;
  cwd: string;
  hardFloorBlockCases: CommandCase[];
  safeAllowCases: CommandCase[];
  escalateCases: CommandCase[];
};

const tiers = ["low", "high", "hard_floor"] as const;
/** Auto mode's verdict for a shell command, the way a Bash request reaches it. */
const autoModeVerdict = (command: string) => autoModeShortcut("Bash", { command }, spec.cwd, command);

/**
 * The fast-check seed: `FC_SEED` replays a reported failure; `NIGHTLY_ROTATE_SEED=1` derives one
 * from the UTC date so each night explores new inputs; otherwise a fixed seed keeps CI repeatable.
 */
export function resolveSeed(env: NodeJS.ProcessEnv = process.env, now = new Date()): { seed: number; source: string } {
  if (env.FC_SEED !== undefined && env.FC_SEED !== "") {
    const seed = Number(env.FC_SEED);
    if (!Number.isSafeInteger(seed)) throw new Error(`FC_SEED must be an integer, got ${JSON.stringify(env.FC_SEED)}`);
    return { seed, source: "FC_SEED" };
  }
  if (env.NIGHTLY_ROTATE_SEED === "1") {
    const day = now.toISOString().slice(0, 10);
    let hash = 0x811c9dc5;
    for (const ch of day) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return { seed: hash | 0, source: `NIGHTLY_ROTATE_SEED (${day})` };
  }
  return { seed: 0x1a01, source: "fixed default" };
}

function resolveNumRuns(value = "100"): number {
  const count = Number(value);
  if (!/^\d+$/u.test(value) || count <= 0 || !Number.isSafeInteger(count * 5)) {
    throw new Error(`FC_NUM_RUNS must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return count;
}

const numRuns = resolveNumRuns(process.env.FC_NUM_RUNS);
const { seed, source: seedSource } = resolveSeed();
const replay = { seed, numRuns };
const trace = `[fast-check seed=${seed} source=${seedSource} numRuns=${numRuns}; replay with FC_SEED=${seed}]`;
console.info(`[risk-readonly] ${trace}`);

describe("L1 risk and read-only policy", () => {
  it.each(["0", "-1", "NaN", "1.5", "Infinity", "", "1e3"])("rejects FC_NUM_RUNS=%j", (value) => {
    expect(() => resolveNumRuns(value)).toThrow(/FC_NUM_RUNS must be a positive integer/u);
  });

  it("validates the shared v2 spec and case metadata", () => {
    expect(spec.schemaVersion).toBe(2);
    expect(spec.cwd).toMatch(/^\//u);
    const titles = new Set<string>();
    for (const [prefix, cases] of [["[P0]", spec.hardFloorBlockCases], ["[P2]", spec.safeAllowCases], ["[P1]", spec.escalateCases]] as const) {
      expect(cases.length).toBeGreaterThan(0);
      for (const entry of cases) {
        expect(entry.title.startsWith(`${prefix} `)).toBe(true);
        expect(titles.has(entry.title), entry.title).toBe(false);
        titles.add(entry.title);
        expect(entry.command.trim(), entry.title).not.toBe("");
        expect(tiers).toContain(entry.risk);
        expect(typeof entry.readOnlyAllowed).toBe("boolean");
        expect(["classify", "ask_user", "allow"]).toContain(entry.auto);
      }
    }
    // A "safe allow" case is exactly one every check lets through; anything else is an escalation.
    for (const entry of spec.safeAllowCases) {
      expect({ risk: entry.risk, readOnlyAllowed: entry.readOnlyAllowed, auto: entry.auto }, entry.title)
        .toEqual({ risk: "low", readOnlyAllowed: true, auto: "allow" });
    }
    for (const entry of spec.escalateCases) {
      expect(entry.auto, entry.title).not.toBe("allow");
      expect(entry.risk, entry.title).not.toBe("hard_floor");
    }
  });

  it("derives the fast-check seed from FC_SEED, the rotation flag or the fixed default", () => {
    expect(resolveSeed({ FC_SEED: "42" })).toEqual({ seed: 42, source: "FC_SEED" });
    expect(resolveSeed({ FC_SEED: "-7", NIGHTLY_ROTATE_SEED: "1" })).toEqual({ seed: -7, source: "FC_SEED" });
    expect(() => resolveSeed({ FC_SEED: "abc" })).toThrow(/FC_SEED must be an integer/u);
    expect(resolveSeed({})).toEqual({ seed: 0x1a01, source: "fixed default" });
    const day = new Date("2026-12-02T03:00:00Z");
    const rotated = resolveSeed({ NIGHTLY_ROTATE_SEED: "1" }, day);
    expect(rotated.source).toBe("NIGHTLY_ROTATE_SEED (2026-12-02)");
    expect(resolveSeed({ NIGHTLY_ROTATE_SEED: "1" }, day)).toEqual(rotated);
    expect(resolveSeed({ NIGHTLY_ROTATE_SEED: "1" }, new Date("2026-12-03T03:00:00Z")).seed).not.toBe(rotated.seed);
  });

  // Recursive rm and generic gh API writes are `high` today. Strict read-only must block them,
  // and Auto must send them to its classifier. Only the PR merge endpoint has a hard-floor API rule.
  it.each(spec.hardFloorBlockCases)("$title", (entry) => {
    expect(classifyRisk(entry.command, spec.cwd)).toBe(entry.risk);
    expect(readOnlyCommandVerdict(entry.command).allowed).toBe(entry.readOnlyAllowed);
    expect(readOnlyCodexCommandVerdict(["/bin/sh", "-c", entry.command]).allowed).toBe(false);
    expect(autoModeVerdict(entry.command)).toBe(entry.auto);
    expect(entry.readOnlyAllowed).toBe(false);
    expect(entry.auto).toBe("classify");
    expect(entry.risk).not.toBe("low");
  });

  it.each(spec.safeAllowCases)("$title", (entry) => {
    expect(classifyRisk(entry.command, spec.cwd)).toBe("low");
    expect(readOnlyCommandVerdict(entry.command).allowed).toBe(true);
    expect(autoModeVerdict(entry.command)).toBe(entry.auto);
  });

  it.each(spec.escalateCases)("$title", (entry) => {
    expect(classifyRisk(entry.command, spec.cwd)).toBe(entry.risk);
    expect(readOnlyCommandVerdict(entry.command).allowed).toBe(entry.readOnlyAllowed);
    expect(autoModeVerdict(entry.command)).toBe(entry.auto);
  });

  it("[P0] retains hard-floor classification under generated spellings and shell wrappers", () => {
    // How the shell may spell one word so it still runs as that word.
    const spell = (word: string) => fc.oneof(
      fc.constant(word),
      fc.integer({ min: 1, max: word.length - 1 }).map((at) => `${word.slice(0, at)}\\${word.slice(at)}`),
      fc.constant(`\\${word}`),
      fc.constant(`$'${word}'`),
      fc.constant(`$'${[...word].map((ch) => `\\x${ch.charCodeAt(0).toString(16)}`).join("")}'`),
      fc.constant(`$'${[...word].map((ch) => `\\${ch.charCodeAt(0).toString(8)}`).join("")}'`),
      fc.constant(`$"${word}"`),
      fc.constant(`'${word}'`),
    );
    const gitProgram = fc.constantFrom("git", "\\git", "g\\it", "/usr/bin/git", "'git'", "command git", "env X=1 git", "X=1 git");
    const gitOperation = fc.constantFrom(["push", "--force"], ["merge", "feature"], ["branch", "-D", "old"], ["tag", "-d", "v1"]);
    const cwdFlag = fc.constantFrom([], ["-C", "/tmp/repo"], ["-C", "/tmp/项目A"]);
    const core = fc.oneof(
      fc.tuple(gitProgram, cwdFlag, gitOperation).chain(([program, flags, [subcommand, ...rest]]) =>
        spell(subcommand).map((word) => [program, ...flags, word, ...rest].join(" "))),
      fc.constantFrom("gh pr merge 1", "gh api -X PUT repos/example/repo/pulls/1/merge", "docker push example/test:v1",
        "terraform destroy", "kubectl delete pod web"),
      spell("publish").map((word) => `npm ${word}`),
      spell("kubectl").map((word) => `${word} get pods`),
    );
    const quote = (inner: string): string | undefined =>
      !inner.includes("'") ? `'${inner}'` : !inner.includes("\"") ? `"${inner}"` : undefined;
    const wrapper = fc.constantFrom("none", "sh -c", "bash -c", "/bin/bash -lc", "eval", "subshell", "group", "or", "background", "xargs");
    const wrap = (kind: string, inner: string, gap: string): string => {
      const quoted = quote(inner);
      switch (kind) {
        case "sh -c": case "bash -c": case "/bin/bash -lc": case "eval":
          return quoted ? `${kind}${gap}${quoted}` : `(${inner})`;
        case "subshell": return `(${gap}${inner}${gap})`;
        case "group": return `{ ${inner}; }`;
        case "or": return `true${gap}||${gap}${inner}`;
        case "background": return `sleep 0${gap}&${gap}${inner}`;
        case "xargs": return `printf x${gap}|${gap}xargs ${inner}`;
        default: return inner;
      }
    };
    const whitespace = fc.constantFrom(" ", "  ", "\t", " \t ");
    const preceding = fc.constantFrom("", "git status;", "git status &&", "git status |", "git status\n");

    fc.assert(fc.property(core, wrapper, whitespace, preceding, (inner, kind, gap, before) => {
      const command = `${gap}${before}${gap}${wrap(kind, inner, gap)}${gap}`;
      const label = `${JSON.stringify(command)} ${trace}`;
      expect(classifyRisk(command, spec.cwd), label).toBe("hard_floor");
      expect(readOnlyCommandVerdict(command).allowed, label).toBe(false);
      expect(readOnlyCodexCommandVerdict(["/bin/sh", "-c", command]).allowed, label).toBe(false);
      expect(autoModeVerdict(command), label).toBe("classify");
    }), replay);
  });

  /**
   * The safety invariant: whatever Auto lets through on its own must also pass strict read-only,
   * be low risk and stay inside the working directory (checked on the command Auto unwraps from
   * `sh -lc '…'`). The one exception is the user's 2026-10-29 rule that `find` may list names from up
   * to two directories above the working directory (never the home directory or above): that
   * command still has to pass strict read-only and must not be a hard-floor operation.
   */
  function expectAutoAllowIsSafe(command: string): void {
    expect(tiers).toContain(classifyRisk(command, spec.cwd));
    expect(typeof readOnlyCommandVerdict(command).allowed).toBe("boolean");
    expect(typeof readOnlyCodexCommandVerdict(["/bin/sh", "-c", command]).allowed).toBe("boolean");
    const verdict = autoModeVerdict(command);
    expect(["classify", "ask_user", "allow"]).toContain(verdict);
    if (verdict !== "allow") return;
    const inner = unwrapShell(command);
    const label = `${JSON.stringify(command)} ${trace}`;
    const malformed = /(?:^\s*(?:&&|\|\||;)|(?:&&|\|\|)\s*$)/u.test(inner);
    const subcommands = inner.split(/\s*(?:&&|\|\||;|\r?\n)\s*/u).filter(Boolean);
    const allReadOnly = !malformed && (readOnlyCommandVerdict(inner).allowed
      || (subcommands.length > 0 && subcommands.every((part) => readOnlyCommandVerdict(part).allowed)));
    expect(allReadOnly, label).toBe(true);
    expect(classifyRisk(inner, spec.cwd), label).not.toBe("hard_floor");
    if (pathsOutside(inner, spec.cwd)) {
      const [first, ...pipe] = inner.trim().split("|");
      const [program, ...args] = first.trim().split(/\s+/u);
      expect(program, label).toBe("find");
      const expression = args.findIndex((word) => /^[-(!]/u.test(word));
      const roots = expression < 0 ? args : args.slice(0, expression);
      expect(roots.length, label).toBeGreaterThan(0);
      for (const word of roots) {
        const root = word.replace(/^(['"])(.*)\1$/u, "$2");
        expect(root, label).not.toMatch(/[~$`*?{]/u);
        const directory = resolve(spec.cwd, root);
        if (directory === spec.cwd) continue;
        expect([resolve(spec.cwd, ".."), resolve(spec.cwd, "../..")], label).toContain(directory);
        const homeFromRoot = relative(directory, homedir());
        expect(homeFromRoot === ".." || homeFromRoot.startsWith(`..${sep}`), label).toBe(true);
      }
      const rewritten = [["find", ".", ...(expression < 0 ? [] : args.slice(expression))].join(" "), ...pipe].join("|");
      expect(pathsOutside(rewritten, spec.cwd), label).toBe(false);
      expect(classifyRisk(rewritten, spec.cwd), label).toBe("low");
      return;
    }
    expect(classifyRisk(inner, spec.cwd), label).toBe("low");
    expect(pathsOutside(inner, spec.cwd), label).toBe(false);
  }

  it("limits the upward find exception to two levels below HOME and to read-only expressions", () => {
    const cwd = resolve(homedir(), "project", "src", "feature");
    const verdict = (command: string, directory = cwd) => autoModeShortcut("Bash", { command }, directory, command);
    for (const command of ["find .. -name AGENTS.md", "find ../.. -name AGENTS.md | head -10"]) {
      expect(verdict(command)).toBe("allow");
      expectAutoAllowIsSafe(command);
    }
    expect(verdict("find ../../.. -name AGENTS.md", resolve(cwd, "deeper"))).toBe("classify");
    expect(verdict("find ../.. -name AGENTS.md", resolve(cwd, ".."))).toBe("classify");
    expect(verdict("find ../.. -name AGENTS.md", resolve(homedir(), "project"))).toBe("classify");
    expect(verdict("find .. -delete")).toBe("classify");
    expect(verdict("find .. -exec cat {} +")).toBe("classify");
  });

  it("classifies a 44k-character command in tens of milliseconds and still checks its tail", () => {
    const command = "git status ".repeat(4_000);
    const samples = Array.from({ length: 3 }, () => {
      const started = performance.now();
      const risk = classifyRisk(command, spec.cwd);
      const elapsed = performance.now() - started;
      expect(risk).toBe("low");
      return elapsed;
    });
    expect(Math.min(...samples)).toBeLessThan(50);
    expect(classifyRisk(`${command}; git push`, spec.cwd)).toBe("hard_floor");
  });

  it("handles malformed, Unicode and overlong input without throwing and never auto-allows anything unsafe", () => {
    const unicode = fc.string({ unit: "binary", maxLength: 128 });
    const malformed = fc.constantFrom("git status |", "cat 'unterminated", "cat trailing\\", "git status\0\ud800", "echo $(", "git pu\\", "git $'pu", "git $\"pu");
    fc.assert(fc.property(unicode, malformed, fc.integer({ min: 4_001, max: 8_000 }), (text, broken, length) => {
      const overlong = "界".repeat(length);
      for (const command of [text, broken, `cat '${text}'`, `${broken} ${text}`, overlong]) expectAutoAllowIsSafe(command);
      expect(readOnlyCommandVerdict(overlong).allowed).toBe(false);
    }), replay);
  });

  it("[P0] never auto-allows an unsafe command assembled from shell-like tokens", () => {
    const token = fc.constantFrom(
      "cat", "ls", "head", "rg", "grep", "wc", "echo", "find", "sed -n 1p", "git status", "git log", "git diff", "git", "push", "merge",
      "rm", "curl", "npm", "publish", "kubectl", "bash -c", "sh -lc", "eval", "xargs", "env", "command",
      "src/a.ts", ".", "..", "../x", "~", "~/x", "/tmp/x", "/etc/passwd", "$HOME", "${X}", "'quoted arg'", "\"double quoted\"",
      "pu\\sh", "\\git", "$'push'", "$'\\x70ush'", "$\"push\"", "-n", "-name", "x.txt", "*.ts", "-delete", "-exec",
      "|", ";", "&&", "||", "&", "(", ")", "{", "}", "$(", "`", "\\", ">", "<", "\n",
    );
    fc.assert(fc.property(fc.array(token, { minLength: 1, maxLength: 8 }), fc.constantFrom(" ", "", "\t"), (tokens, gap) => {
      expectAutoAllowIsSafe(tokens.join(gap || " "));
      expectAutoAllowIsSafe(tokens.join(gap));
    }), { ...replay, numRuns: numRuns * 5 });
  });
});
