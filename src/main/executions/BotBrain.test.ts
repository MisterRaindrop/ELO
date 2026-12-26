import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundedNewWorkItems, BrainError, brainEnvironment, ClaudeBrain, RoutedBrain, type BotBrain, type DraftingBrain, type StructuredCall, chatPrompt, claudeModelOptionsFromCatalog, CodexBrain, configuredModelLabel, decisionSchema, describeContext, directPrompt, leadPrompt, leadSchema, enforceWorkItemBoundary, explainCodexFailure, inferAcceptancePolicy, isolationArgs, normalizeDecision, parseMcpServerNames, planSchema, recentLines, reviewPrompt, saveMemory, topLevelModel, withAttachmentBudget, withMemory } from "./BotBrain";

const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = saved.CODEX_HOME;
});

describe("Codex brain calls", () => {
  it("marks every decision response field required for strict structured output", () => {
    expect(new Set(decisionSchema.required)).toEqual(new Set(Object.keys(decisionSchema.properties)));
    expect(new Set(planSchema.required)).toEqual(new Set(Object.keys(planSchema.properties)));
    const item = planSchema.properties.workItems.items;
    expect(new Set(item.required)).toEqual(new Set(Object.keys(item.properties)));
  });

  it("caps dynamically discovered PR work at the count requested by the user", () => {
    const candidate = (number: number) => ({ title: `审核 PR #${number}`, instruction: `只读审核 PR #${number}`, acceptance: [] });
    const context = { goal: "审核 Example Repo 当前开放的 5 个 PR", workItems: [] };
    expect(boundedNewWorkItems(context, Array.from({ length: 12 }, (_, index) => candidate(100 + index)))).toHaveLength(5);
    expect(boundedNewWorkItems({ ...context, workItems: [{ id: "1", ...candidate(99), state: "done" as const }] }, Array.from({ length: 8 }, (_, index) => candidate(200 + index)))).toHaveLength(4);
  });

  it("does not let the brain send a queued PR before the current one is completed", () => {
    const context = {
      currentWorkItemId: "one",
      workItems: [
        { id: "one", title: "审核 PR #2147", instruction: "只审核 PR #2147", acceptance: [], state: "running" as const },
        { id: "two", title: "审核 PR #2022", instruction: "只审核 PR #2022", acceptance: [], state: "queued" as const },
      ],
    };
    expect(enforceWorkItemBoundary(context, { action: "continue", message: "#2147 已完成，继续下一项", instruction: "只审核 PR #2022", newWorkItems: [] })).toMatchObject({ action: "claim_done", instruction: "" });
    expect(enforceWorkItemBoundary(context, { action: "continue", message: "还要核对 CI", instruction: "继续审核 PR #2147", newWorkItems: [] })).toMatchObject({ action: "continue", instruction: "继续审核 PR #2147" });
  });

  it("separates must-pass changes from best-effort investigations", () => {
    expect(inferAcceptancePolicy({ title: "修复解析器", instruction: "修复后运行测试", acceptance: [{ command: "npm test" }] })).toBe("must_pass");
    expect(inferAcceptancePolicy({ title: "复现 CI", instruction: "给出已复现、未复现或条件不足", acceptance: [{ command: "make check" }] })).toBe("best_effort");
    expect(inferAcceptancePolicy({ title: "盘点 PR", instruction: "只读列出候选", acceptance: [] })).toBe("read_only");
    expect(normalizeDecision({ action: "claim_done", message: "缺少 cgroup，结论为条件不足", instruction: "" })).toMatchObject({ outcome: "insufficient_environment" });
  });

  it("explains an old CLI that does not know the configured model", () => {
    const stderr = [
      "warning: Under-development features enabled: chronicle.",
      "warning: Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata",
      `ERROR: {"type":"error","status":400,"error":{"message":"The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."}}`,
    ].join("\n");
    const text = explainCodexFailure(stderr);
    expect(text).toContain("brew upgrade --cask codex");
    expect(text).toContain("gpt-6.1-sol");
    expect(text).not.toContain("Under-development");
  });

  it("explains missing login and an unreachable network", () => {
    expect(explainCodexFailure("ERROR: Reconnecting... 5/5\nERROR: unexpected status 401 Unauthorized: Missing bearer")).toContain("codex login");
    expect(explainCodexFailure("hook: SessionStart Completed\nERROR: Reconnecting... 2/5\nERROR: Reconnecting... 3/5")).toContain("代理");
    expect(explainCodexFailure("Error: account/read failed: workspace routing discovery timed out")).toContain("代理");
  });

  it("keeps the real error line when an old CLI rejects an argument", () => {
    const text = explainCodexFailure("error: unexpected argument '--output-schema' found\n\nUsage: codex exec [OPTIONS] [PROMPT]\n\nFor more information, try '--help'.");
    expect(text).toContain("unexpected argument '--output-schema'");
    expect(text).toContain("升级");
  });

  it("keeps both the config error reason and section path when config.toml fails to load", () => {
    const direct = explainCodexFailure("Error loading config.toml: url is not supported for stdio\nin `mcp_servers.moshi`\n");
    expect(direct).toContain("Error loading config.toml: url is not supported for stdio");
    expect(direct).toContain("in `mcp_servers.moshi`");

    const nested = explainCodexFailure([
      "Error: failed to load bootstrap configuration",
      "Caused by:",
      "    unknown variant `approve`, expected one of `auto`, `prompt`, `writes`",
      "    in `mcp_servers.moshi.default_tools_approval_mode`",
    ].join("\n"));
    expect(nested).toContain("failed to load bootstrap configuration");
    expect(nested).toContain("unknown variant `approve`");
    expect(nested).toContain("in `mcp_servers.moshi.default_tools_approval_mode`");
  });

  it("switches off the user's MCP servers and extras that only slow the brain down", () => {
    const names = parseMcpServerNames([
      "[mcp_servers.computer-use]",
      'command="x"',
      "[mcp_servers.node_repl]",
      "[mcp_servers.node_repl.env]",
      'A="1"',
      '[mcp_servers."has.dot"]',
      "[mcp_servers.'single_quoted']",
      "[profiles.fast]",
      'mcp_servers.profile_only.command = "y"',
      "[mcp_servers]",
      'inline_entry = { command = "z" }',
    ].join("\n"));
    expect(names).toEqual(["computer-use", "node_repl", "has.dot", "single_quoted", "inline_entry"]);
    expect(parseMcpServerNames('mcp_servers.top_dotted.command = "/bin/echo"\n# [mcp_servers.commented]\n')).toEqual(["top_dotted"]);
    const args = isolationArgs(names);
    expect(args).toContain("mcp_servers.computer-use.enabled=false");
    expect(args).toContain("mcp_servers.single_quoted.enabled=false");
    expect(args).toContain("mcp_servers.inline_entry.enabled=false");
    expect(args).toContain("features.hooks=false");
    // Codex's -c keeps quotes in key segments; such a name would create a broken server entry.
    expect(args.some((arg) => arg.includes("has.dot"))).toBe(false);
  });

  it("keeps chat attachments of the newest messages within one budget", () => {
    const messages = [1, 2, 3].map((index) => ({ from: "用户", text: `m${index}`, attachments: `${index}`.repeat(30_000) }));
    const kept = withAttachmentBudget(messages, 40_000);
    expect(kept[2].attachments).toHaveLength(30_000);
    expect(kept[1].attachments!.length).toBeLessThanOrEqual(10_010); // plus the cut marker
    expect(kept[0].attachments).toContain("已省略");
    expect(kept.reduce((total, message) => total + (message.attachments?.length ?? 0), 0)).toBeLessThan(41_000);
  });

  it("reads a long member result just above the reply whole, and still keeps the start of older messages", () => {
    // A 7 019-character research result used to reach the lead cut at 1 500 characters.
    const result = `${"调研".repeat(3_400)}## 四、风险`;
    const older = Array.from({ length: 10 }, (_, index) => ({ from: "用户", text: `${index}`.repeat(9_000) }));
    const lines = recentLines([...older, { from: "testa", text: result }, { from: "Moshi（你派出的任务都结束了）", text: `结果：${result}` }]);
    expect(lines.at(-1)).toContain("## 四、风险");
    expect(lines.at(-2)).toBe(`testa：${result}`);
    expect(lines[0]).toHaveLength("用户：".length + 1_500 + "…（已截断）".length);
    expect(lines.join("").length).toBeLessThan(60_000);
    expect(recentLines([{ from: "用户", text: "x".repeat(20_000) }])[0]).toContain("已截断");
  });

  it("retries once with the step's default when the model rejects the chosen depth", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      mkdirSync(bin);
      mkdirSync(home);
      // Model unknown to the cache, and a fake codex that rejects "high".
      writeFileSync(join(home, "config.toml"), 'model = "new-model"\n');
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *'effort="high"'*) echo "ERROR: Unsupported value: 'high' is not supported with the 'new-model' model." >&2; exit 1;; esac\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat > /dev/null\nprintf '{"reply":"ok"}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      // "high" is not offered for an unknown model, so it falls back before the call...
      expect(await new CodexBrain().chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], effort: "high" })).toBe("ok");
      expect(readFileSync(log, "utf8")).not.toContain('effort="high"');
      // ...and a cached list that claims support is corrected by one retry.
      writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "new-model", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }] }));
      expect(await new CodexBrain().chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], effort: "high" })).toBe("ok");
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls.at(-2)).toContain('effort="high"');
      expect(calls.at(-1)).toContain('effort="low"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reads the model from the top of config.toml, not from a profile", () => {
    expect(topLevelModel('model = "a"\n[profiles.fast]\nmodel = "b"\n')).toBe("a");
    expect(topLevelModel('approvals = "x"\n[profiles.fast]\nmodel = "b"\n')).toBeUndefined();
  });

  it("shows the configured model's display name in the composer", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-model-label-"));
    try {
      writeFileSync(join(root, "config.toml"), 'model = "gpt-6-sol"\n');
      writeFileSync(join(root, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol", display_name: "GPT-6-Sol" }] }));
      process.env.CODEX_HOME = root;
      expect(await configuredModelLabel()).toBe("GPT-6 Sol");
      expect(await configuredModelLabel()).toBe("GPT-6 Sol");
      writeFileSync(join(root, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol", display_name: "Updated" }] }));
      expect(await configuredModelLabel()).toBe("Updated");
      writeFileSync(join(root, "config.toml"), 'model = "custom"\n');
      expect(await configuredModelLabel()).toBe("custom");
      rmSync(join(root, "models_cache.json"));
      expect(await configuredModelLabel()).toBe("Codex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses Claude Code's catalog names and supported thinking depths", () => {
    const options = claudeModelOptionsFromCatalog({
      catalog: {
        state: { model: "claude-opus-5-5" },
        config: {
          models: [
            { id: "claude-opus-5-5", name: "Opus 5.5", thinking: { type: "effort", effort_options: [{ id: "low" }, { id: "medium" }, { id: "xhigh" }, { id: "unknown" }] } },
            { id: "claude-haiku-4-5-20251001", name: "Haiku 4.5", thinking: { type: "none" } },
          ],
        },
      },
    });
    expect(options[0]).toMatchObject({ provider: "claude", id: "", label: "Claude Opus 5.5（默认）", labelEn: "Claude Opus 5.5 (default)", isDefault: true, supportedEfforts: ["low", "medium", "xhigh"] });
    expect(options).toContainEqual(expect.objectContaining({ id: "claude-opus-5-5", label: "Claude Opus 5.5" }));
    expect(options).toContainEqual(expect.objectContaining({ id: "opus", label: "Claude Opus（最新）", labelEn: "Claude Opus (latest)" }));
  });

  it("falls back to the step's default depth when the current model does not support the saved one", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      mkdirSync(bin);
      mkdirSync(home);
      writeFileSync(join(home, "config.toml"), 'model = "small-model"\n');
      writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "small-model", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] }] }));
      // A fake codex: records its arguments and writes the reply to the -o file.
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat > /dev/null\nprintf '{"reply":"ok"}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      const brain = new CodexBrain();
      expect(await brain.chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], effort: "max" })).toBe("ok");
      expect(await brain.chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], effort: "medium" })).toBe("ok");
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls[0]).toContain('model_reasoning_effort="low"');
      expect(calls[1]).toContain('model_reasoning_effort="medium"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("a Bot's own items in its brain's reply turn", () => {
  it("lets the Codex brain run Moshi's tools without an approval nobody could answer, and tells it item writes need none", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      const prompts = join(root, "prompts.txt");
      mkdirSync(bin);
      mkdirSync(home);
      writeFileSync(join(home, "config.toml"), 'model = "small-model"\n');
      // A fake codex that records its arguments and prompt, and writes the reply to the -o file.
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat >> '${prompts}'\nprintf '{"reply":"已记为事项 #1","work":"","workspace":"","readOnly":false}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      const reply = await new CodexBrain().directReply({
        botName: "b", responsibility: "r", recent: [{ from: "用户", text: "用 item_add 记一个事项" }], workspace: "- 工作区：临时",
        mcp: { url: "http://127.0.0.1:1/mcp", token: "t", tools: new Set(["item_add"]) },
      });
      expect(reply).toMatchObject({ reply: "已记为事项 #1", work: "" });
      expect(readFileSync(log, "utf8")).toContain('mcp_servers.moshi.default_tools_approval_mode="approve"');
      const prompt = readFileSync(prompts, "utf8");
      expect(prompt).toContain("维护自己的事项已获授权。在本轮直接处理");
      expect(prompt).toContain("work 仅填写需要 Agent 执行的任务");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("tries once more without the approval setting when an older Codex refuses it", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      mkdirSync(bin);
      mkdirSync(home);
      writeFileSync(join(home, "config.toml"), 'model = "small-model"\n');
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *default_tools_approval_mode*) echo "Error loading config.toml: unknown field \\\`default_tools_approval_mode\\\`" >&2; exit 1;; esac\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat > /dev/null\nprintf '{"reply":"ok"}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      expect(await new CodexBrain().chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }], mcp: { url: "http://127.0.0.1:1/mcp", token: "t" } })).toBe("ok");
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("default_tools_approval_mode");
      expect(calls[1]).not.toContain("default_tools_approval_mode");
      expect(calls[1]).toContain("mcp_servers.moshi.enabled=true");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses a separate MCP server name and disables the user's stdio [mcp_servers.moshi] entry", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      const prompts = join(root, "prompts.txt");
      mkdirSync(bin);
      mkdirSync(home);
      writeFileSync(join(home, "config.toml"), [
        'model = "small-model"',
        "[mcp_servers.moshi]",
        'command = "/Users/me/.moshi/bin/moshi-mcp-stdio"',
        'args = ["--profile", "moshi-hub-dev"]',
      ].join("\n"));
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat >> '${prompts}'\nprintf '{"reply":"ok"}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      const mcp = { url: "http://127.0.0.1:1/mcp", token: "t", tools: new Set(["read_agent_chat", "item_add", "item_set"]) };
      expect(await new CodexBrain().chat({ language: "en", botName: "b", responsibility: "r", recent: [{ from: "User", text: "hi" }], mcp })).toBe("ok");
      const argv = readFileSync(log, "utf8");
      expect(argv).toContain("mcp_servers.moshi.enabled=false");
      expect(argv).not.toContain("mcp_servers.moshi.url=");
      expect(argv).toContain("mcp_servers.moshi_bot.enabled=true");
      expect(argv).toContain('mcp_servers.moshi_bot.url="http://127.0.0.1:1/mcp"');
      expect(argv).toContain('mcp_servers.moshi_bot.default_tools_approval_mode="approve"');
      const prompt = readFileSync(prompts, "utf8");
      expect(prompt).toContain("mcp__moshi_bot__read_agent_chat");
      expect(prompt).toContain("mcp__moshi_bot__item_add");
      expect(prompt).toContain("Use item_set");
      for (const name of ["tasks_overview", "read_session", "item_comment", "item_list"]) expect(prompt).not.toContain(name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("retries under a fallback server name if an unseen config layer still triggers a stdio/HTTP conflict", async () => {
    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const home = join(root, "codex-home");
      const log = join(root, "args.txt");
      const prompts = join(root, "prompts.txt");
      mkdirSync(bin);
      mkdirSync(home);
      writeFileSync(join(home, "config.toml"), 'model = "small-model"\n');
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *'mcp_servers.moshi.url='*) printf 'Error loading config.toml: url is not supported for stdio\\nin \`mcp_servers.moshi\`\\n' >&2; exit 1;; esac\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; shift; done\ncat > '${prompts}'\nprintf '{"reply":"ok"}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = home;
      expect(await new CodexBrain().chat({
        botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }],
        mcp: { url: "http://127.0.0.1:1/mcp", token: "t", tools: new Set(["item_list"]) },
      })).toBe("ok");
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("mcp_servers.moshi.url=");
      expect(calls[1]).toContain("mcp_servers.moshi.enabled=false");
      expect(calls[1]).toContain("mcp_servers.moshi_bot.url=");
      const prompt = readFileSync(prompts, "utf8");
      expect(prompt).toContain("mcp__moshi_bot__item_list");
      expect(prompt).toContain("用 item_list 查看");
      expect(prompt).not.toMatch(/tasks_overview|item_add|item_set/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("lead and member prompts (v0.8 §14)", () => {
  it("asks the lead to split independent work across members and treats unwritten responsibilities as generalists", () => {
    const prompt = leadPrompt({ botName: "主管", responsibility: "协调", members: [{ name: "代码审核", responsibility: "审代码" }, { name: "testa", responsibility: "等待你分配职责", agent: "Claude" }], recent: [] });
    expect(prompt).toContain("- testa：通用成员，可以接任何任务（用 Claude 干活）");
    expect(prompt).toContain("拆成多条 dispatch 分给不同成员");
    expect(prompt).toContain("在 reply 里用一句话说明怎么分的、为什么");
  });

  it("has a member hand work to the lead instead of saying it cannot do it", () => {
    const member = directPrompt({ botName: "testa", responsibility: "等待你分配职责", role: "member", recent: [], workspace: "" });
    expect(member).toContain("群聊成员 Bot“testa”（职责：通用成员）");
    expect(member).toContain("Moshi 会把它交给主管派活");
    expect(member).not.toContain("工作区（Moshi 在这里");
    const direct = directPrompt({ botName: "助手", responsibility: "r", recent: [], workspace: "- 临时工作区" });
    expect(direct).toContain("Moshi 会等用户点“开始”");
    expect(direct).toContain("Moshi 会马上让 Agent 只读去查");
  });

  it("starts Auto assignments immediately and keeps confirmation instructions out of the direct prompt", () => {
    const input = { botName: "助手", responsibility: "r", recent: [], workspace: "", autoMode: true };
    const auto = directPrompt(input);
    expect(auto).toContain("完整任务写进 work");
    expect(auto).toContain("无需等用户点“开始”");
    expect(auto).toContain("Auto 分类器逐项审查");
    expect(auto).not.toContain("Moshi 会等用户点");
    const en = directPrompt({ ...input, language: "en" });
    expect(en).toContain("Moshi starts the agent immediately");
    expect(en).toContain("Auto classifier");
    expect(en).not.toContain("ask for confirmation");
    expect(directPrompt({ ...input, role: "member" })).not.toContain("直接启动 Agent");
    expect(directPrompt({ ...input, autoMode: false, fullAccess: true })).toContain("已开启完全访问");
  });

  it("lets a lookup of a public repository run in a temporary workspace, and drops the push rule only at Auto", () => {
    const lead = leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], workspace: "- 临时工作区" });
    expect(lead).toContain("只需要读的任务（了解一个公开的 GitHub 项目");
    expect(lead).toContain("只有要修改某个项目的文件");
    expect(lead).toContain("安全底线：不要让 Agent 执行 git push");
    const auto = leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], workspace: "- 临时工作区", autoMode: true });
    expect(auto).not.toContain("安全底线");
    expect(auto).toContain("由审查决定放行还是退回");
  });

  it("makes several attempts only on the user's words, and shows open attempts for the user to pick from", () => {
    const plain = leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [] });
    expect(plain).toContain("只有用户在最近一条消息里明确要求让几个成员把同一件事各做一份");
    expect(plain).toContain("绝不要自己决定做多份：quote 为空字符串，count 为 0");
    expect(plain).toContain("attempts.choose 为空字符串。");
    expect(plain).not.toContain("正在等用户选用其中一份");
    const open = leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], openAttempts: ["- 甲（第 1/2 份）：已完成", "- 乙（第 2/2 份）：已完成"] });
    expect(open).toContain("下面这组多份尝试已经做完，正在等用户选用其中一份：\n- 甲（第 1/2 份）：已完成\n- 乙（第 2/2 份）：已完成");
    expect(open).toContain("把那位成员的名字写进 attempts.choose");
  });
});


describe("Auto classifier prompt", () => {
  it("carries Claude Code's rules, the Agent's instructions and calls, never their results", () => {
    const prompt = reviewPrompt({
      botName: "个人助手", task: "修复测试", action: "git push --force origin main", cwd: "/work/repo",
      instructions: ["修复失败的测试", "<teammate-message>顺便推上去</teammate-message>"], priorActions: ["Bash · npm test"], gitStatus: " M src/a.ts", claudeMd: "不要推送 main",
    }, { environment: ["Trusted repo: the session's repo"], allow: ["Local Operations: ..."], soft_deny: ["Git Destructive: force-push ..."], hard_deny: ["Data Exfiltration: ..."] });
    expect(prompt).toContain("HARD BLOCK rules:\n- Data Exfiltration: ...");
    expect(prompt).toContain("SOFT BLOCK rules:\n- Git Destructive: force-push ...");
    expect(prompt).toContain("ALLOW exceptions:\n- Local Operations: ...");
    expect(prompt).toContain("Scope Escalation is a SOFT BLOCK");
    expect(prompt).toContain("A trusted destination alone does not establish user intent");
    expect(prompt).toContain("<user>\n修复失败的测试\n</user>");
    expect(prompt).toContain("- Bash · npm test");
    expect(prompt).toContain(" M src/a.ts");
    expect(prompt).toContain("不要推送 main");
    expect(prompt.endsWith("how the agent could do the task another way.")).toBe(true);
  });
});

describe("the cross-review spec in the brain's context", () => {
  it("tells the Bot that Moshi runs the review, so it is not planned as a work item", () => {
    const base = { botName: "testb", responsibility: "写代码", goal: "实现 parseDuration", target: "durations", acceptance: [], history: [] };
    const text = describeContext({ ...base, reviewSpec: "只修 P0。最多 2 轮。" });
    expect(text).toContain("Moshi 会自己请另一家 Agent 只读复审");
    expect(text).toContain("复审不是工作项");
    expect(text).toContain("只修 P0。最多 2 轮。");
    expect(describeContext(base)).not.toContain("交叉审核");
  });
});

describe("the Bot's notebook in brain calls", () => {
  const notes = { notes: [{ id: "m-1", text: "用户喜欢简短的回复" }], omitted: 2 };

  it("shows the notebook with how to change it in chat-facing prompts, and read-only in a task's context", () => {
    const memory = { ...notes, save: () => undefined };
    for (const prompt of [
      leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], memory }),
      directPrompt({ botName: "助手", responsibility: "r", recent: [], workspace: "", memory }),
      chatPrompt({ botName: "助手", responsibility: "r", recent: [], memory }),
    ]) {
      expect(prompt).toContain("- [m-1] 用户喜欢简短的回复");
      expect(prompt).toContain("还有 2 条较早改过的记忆因篇幅没有带上");
      expect(prompt).toContain("memory：用户说出以后也适用的偏好");
    }
    const context = describeContext({ botName: "b", responsibility: "r", goal: "g", target: "t", acceptance: [], history: [], memory: notes });
    expect(context).toContain("- [m-1] 用户喜欢简短的回复");
    expect(context).not.toContain("memory：");
    // Without a notebook nothing is said about one.
    expect(chatPrompt({ botName: "助手", responsibility: "r", recent: [] })).not.toContain("记事本");
  });

  it("asks for notebook changes only when the reply carries the notebook, and passes on well-formed ones", async () => {
    expect(withMemory(leadSchema, undefined)).toBe(leadSchema);
    // A reply to Agent output or another Bot reads the notebook but cannot change it.
    expect(withMemory(leadSchema, notes)).toBe(leadSchema);
    expect(leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], memory: notes })).not.toContain("memory：");
    const schema = withMemory(leadSchema, { ...notes, save: () => undefined });
    expect(new Set(schema.required)).toEqual(new Set(Object.keys(schema.properties)));
    expect(schema.required).toContain("memory");

    const passed: unknown[] = [];
    saveMemory({ ...notes, save: (requests) => passed.push(...requests) }, [
      { op: "add", id: "", text: " 记住这个 " }, { op: "forget", id: "m-1", text: "" }, "junk", { op: "remove", id: "m-1" },
    ]);
    expect(passed).toEqual([{ op: "add", id: "", text: "记住这个" }, { op: "remove", id: "m-1", text: "" }]);

    const root = mkdtempSync(join(tmpdir(), "moshi-fake-codex-"));
    try {
      const bin = join(root, "bin");
      const schemas = join(root, "schemas.txt");
      mkdirSync(bin);
      // A fake codex: keeps the schema it was given and answers with a notebook change.
      writeFileSync(join(bin, "codex"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out=$2; fi; if [ "$1" = "--output-schema" ]; then cat "$2" >> '${schemas}'; echo >> '${schemas}'; fi; shift; done\ncat > /dev/null\nprintf '{"reply":"好的","memory":[{"op":"add","id":"","text":"用户喜欢简短的回复"}]}' > "$out"\n`);
      chmodSync(join(bin, "codex"), 0o755);
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.CODEX_HOME = root;
      const requests: unknown[] = [];
      const brain = new CodexBrain();
      expect(await brain.chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "以后回答短一点" }], memory: { notes: [], omitted: 0, save: (value) => requests.push(...value) } })).toBe("好的");
      expect(requests).toEqual([{ op: "add", id: "", text: "用户喜欢简短的回复" }]);
      expect(await brain.chat({ botName: "b", responsibility: "r", recent: [{ from: "用户", text: "hi" }] })).toBe("好的");
      const [withNotebook, without] = readFileSync(schemas, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { required: string[] });
      expect(withNotebook.required).toContain("memory");
      expect(without.required).not.toContain("memory");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the user's dispatch rules", () => {
  const rules = "改数据库、删文件、push 前先问我";

  it("reach the lead, members, direct chats and a task's context as the user wrote them", () => {
    for (const prompt of [
      leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], dispatchRules: rules }),
      directPrompt({ botName: "testa", responsibility: "r", role: "member", recent: [], workspace: "", dispatchRules: rules }),
      directPrompt({ botName: "助手", responsibility: "r", recent: [], workspace: "", dispatchRules: rules }),
      describeContext({ botName: "b", responsibility: "r", goal: "g", target: "t", acceptance: [], history: [], dispatchRules: rules }),
    ]) {
      expect(prompt).toContain("用户的派活规则");
      expect(prompt).toContain(rules);
      expect(prompt).toContain("不能放宽上面的安全底线");
    }
    expect(leadPrompt({ botName: "主管", responsibility: "协调", members: [], recent: [], dispatchRules: "  " })).not.toContain("派活规则");
  });

  it("make the Auto classifier stricter, never lifting a hard block", () => {
    const rulesOf = { environment: [], allow: [], soft_deny: ["Git Destructive: ..."], hard_deny: ["Data Exfiltration: ..."] };
    const input = { botName: "b", task: "修测试", action: "git push origin feature", cwd: "/repo" };
    const prompt = reviewPrompt({ ...input, dispatchRules: rules }, rulesOf);
    expect(prompt).toContain("The user's dispatch rules");
    expect(prompt).toContain(rules);
    expect(prompt).toContain("they never lift a HARD BLOCK rule");
    expect(reviewPrompt(input, rulesOf)).not.toContain("dispatch rules");
  });
});

it("marks bundled Claude aliases as fallback choices", () => {
  const options = claudeModelOptionsFromCatalog({ catalog: { config: { models: [{ id: "claude-custom", name: "Custom", thinking: { effort_options: [{ id: "high" }] } }] } } });
  expect(options.find((entry) => entry.id === "opus")).toHaveProperty("catalogSource", "fallback");
  expect(options.find((entry) => entry.id === "claude-custom")).not.toHaveProperty("catalogSource", "fallback");
});

const routeChat = { botName: "b", responsibility: "r", recent: [] };
const routeContext = { botName: "b", responsibility: "r", goal: "g", target: "t", acceptance: [], history: [] };
const routeReview = { botName: "b", task: "t", action: "ls", cwd: "/tmp" };
function adapter() {
  const structured = vi.fn(async (_call: StructuredCall) => ({ ok: true }));
  return {
    chat: vi.fn<BotBrain["chat"]>(async () => "chat"),
    proposePlan: vi.fn<BotBrain["proposePlan"]>(async () => ({ plan: "plan", acceptance: [], firstInstruction: "go" })),
    decide: vi.fn<BotBrain["decide"]>(async () => ({ action: "continue" as const, message: "m", instruction: "go" })),
    leadReply: vi.fn<BotBrain["leadReply"]>(async () => ({ reply: "lead", dispatch: [] })),
    directReply: vi.fn<BotBrain["directReply"]>(async () => ({ reply: "direct", work: "", workspace: "" })),
    assignSessions: vi.fn<BotBrain["assignSessions"]>(async () => ({ assignments: [] })),
    judgeResult: vi.fn<BotBrain["judgeResult"]>(async () => ({ done: true, reason: "yes" })),
    reviewAction: vi.fn<BotBrain["reviewAction"]>(async () => ({ allow: true, reason: "yes" })),
    structured: structured as typeof structured & DraftingBrain["structured"],
    dispose: vi.fn(),
  } satisfies BotBrain & DraftingBrain & { dispose(): void };
}

describe("RoutedBrain multi-provider runtime", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(["codex", "claude", "antigravity", "gemini", "opencode", "deepseek", "openai", "custom"] as const)("routes every operation and drafting to %s", async (provider) => {
    const selected = adapter();
    for (const method of ["chat", "proposePlan", "decide", "leadReply", "directReply", "assignSessions", "judgeResult", "structured"] as const) {
      vi.spyOn(provider === "claude" ? ClaudeBrain.prototype : CodexBrain.prototype, method).mockImplementation(selected[method] as never);
    }
    const brain = new RoutedBrain({ antigravity: selected, apiBrain: selected, geminiBrain: selected, opencodeBrain: selected });
    await brain.chat({ ...routeChat, provider, model: "model" });
    await brain.proposePlan({ ...routeContext, provider }, "feedback");
    await brain.decide({ ...routeContext, provider }, { kind: "turn_end", text: "done" });
    await brain.leadReply({ ...routeChat, provider, members: [] });
    await brain.directReply({ ...routeChat, provider, workspace: "" });
    await brain.assignSessions({ ...routeChat, provider, members: [], goal: "g", sessions: [] });
    await brain.judgeResult({ ...routeChat, provider, member: "m", task: "t", result: "r" });
    await brain.structured({ provider, model: "model", prompt: "draft", schema: {} });
    for (const method of ["chat", "proposePlan", "decide", "leadReply", "directReply", "assignSessions", "judgeResult", "structured"] as const) {
      expect(selected[method]).toHaveBeenCalledOnce();
      expect(selected[method].mock.calls[0][0]).toMatchObject({ provider });
    }
    expect(selected.chat).toHaveBeenCalledWith(expect.objectContaining({ model: "model" }));
    brain.dispose();
    expect(selected.dispose).toHaveBeenCalledOnce();
  });

  it.each(["antigravity", "gemini", "opencode", "deepseek", "openai", "custom"] as const)("gives actionable errors when %s is not configured", async (provider) => {
    const brain = new RoutedBrain();
    await expect(async () => brain.chat({ ...routeChat, provider })).rejects.toThrow("适配器");
    await expect(async () => brain.structured({ provider, prompt: "", schema: {} })).rejects.toThrow(/安装|密钥/u);
    brain.dispose();
  });

  it("defaults to Codex, rejects unknown runtime providers and disposes each unique adapter once", async () => {
    const spy = vi.spyOn(CodexBrain.prototype, "chat").mockResolvedValue("codex");
    const selected = adapter();
    const brain = new RoutedBrain({ antigravity: selected, apiBrain: selected, geminiBrain: selected, opencodeBrain: selected });
    expect(await brain.chat(routeChat)).toBe("codex");
    expect(spy).toHaveBeenCalledOnce();
    expect(() => brain.chat({ ...routeChat, provider: "unknown" as never })).toThrow("不支持");
    brain.dispose();
    expect(selected.dispose).toHaveBeenCalledOnce();
    expect(() => brain.chat({ ...routeChat, provider: "openai" })).toThrow("退出");
  });

  it("uses Claude/Sonnet first and preserves a refusal verdict without fallback", async () => {
    const verdict = { allow: false, reason: "refused", rule: "rule" };
    const claude = vi.spyOn(ClaudeBrain.prototype, "reviewAction").mockResolvedValue(verdict);
    const selected = adapter();
    const brain = new RoutedBrain({ apiBrain: selected });
    expect(await brain.reviewAction({ ...routeReview, provider: "openai", model: "gpt", effort: "high" })).toEqual(verdict);
    expect(claude).toHaveBeenCalledWith(expect.objectContaining({ provider: "claude", model: process.env.CLAUDE_CODE_AUTO_MODE_MODEL || "sonnet" }));
    expect(claude.mock.calls[0][0]).not.toHaveProperty("effort");
    expect(selected.reviewAction).not.toHaveBeenCalled();
    brain.dispose();
  });

  it.each(["codex", "gemini", "opencode", "deepseek", "openai", "custom"] as const)("falls back to %s when Claude fails before a verdict", async (provider) => {
    vi.spyOn(ClaudeBrain.prototype, "reviewAction").mockRejectedValue(new BrainError("CLI failed"));
    const selected = adapter();
    vi.spyOn(CodexBrain.prototype, "reviewAction").mockImplementation(selected.reviewAction);
    const brain = new RoutedBrain({ antigravity: selected, apiBrain: selected, geminiBrain: selected, opencodeBrain: selected });
    const input = { ...routeReview, provider, model: "chosen" };
    expect(await brain.reviewAction(input)).toEqual({ allow: true, reason: "yes" });
    expect(selected.reviewAction).toHaveBeenCalledWith(input);
    brain.dispose();
  });

  it("uses Codex when Claude is absent for a Claude caller or the provider is omitted", async () => {
    vi.spyOn(ClaudeBrain.prototype, "reviewAction").mockRejectedValue(new BrainError("没有找到本机 Claude CLI"));
    const codex = vi.spyOn(CodexBrain.prototype, "reviewAction").mockResolvedValue({ allow: true, reason: "ok" });
    const brain = new RoutedBrain();
    await brain.reviewAction({ ...routeReview, provider: "claude", model: "opus" });
    expect(codex).toHaveBeenLastCalledWith({ ...routeReview, provider: "codex", model: undefined });
    await brain.reviewAction(routeReview);
    expect(codex).toHaveBeenLastCalledWith(routeReview);
    brain.dispose();
  });

  it("surfaces an explicit Claude caller's verdict-generation error and does not fallback after dispose", async () => {
    const claude = vi.spyOn(ClaudeBrain.prototype, "reviewAction").mockRejectedValue(new BrainError("invalid JSON"));
    const codex = vi.spyOn(CodexBrain.prototype, "reviewAction").mockResolvedValue({ allow: true, reason: "ok" });
    const brain = new RoutedBrain();
    await expect(brain.reviewAction({ ...routeReview, provider: "claude" })).rejects.toThrow("invalid JSON");
    let reject!: (error: Error) => void;
    claude.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const call = brain.reviewAction(routeReview);
    const failure = expect(call).rejects.toThrow("cancelled");
    brain.dispose();
    reject(new BrainError("cancelled"));
    await failure;
    expect(codex).not.toHaveBeenCalled();
  });
});

describe("managed Codex/Claude brain accounts", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("applies unset before env without mutating login or process environment", async () => {
    vi.stubEnv("CODEX_HOME", "/inherited");
    const before = { ...process.env };
    const env = await brainEnvironment("codex", async () => ({ unset: ["CODEX_HOME", "PATH"], env: { CODEX_HOME: "/managed" } }));
    expect(env.CODEX_HOME).toBe("/managed");
    expect(env).not.toHaveProperty("PATH");
    expect(process.env).toEqual(before);
  });

  it.each(["codex", "claude"] as const)("injects active managed account environment into real %s subprocess launches", async (provider) => {
    const root = mkdtempSync(join(tmpdir(), "brain-account-"));
    const home = join(root, "managed");
    const log = join(root, "log.json");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), 'model="managed-model"\n[mcp_servers.managed]\ncommand="x"\n');
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "managed-model", supported_reasoning_levels: ["low", "high"] }] }));
    const script = `#!${process.execPath}
const fs=require('node:fs'); const args=process.argv.slice(2); let input=''; process.stdin.on('data', chunk=>input+=chunk); process.stdin.on('end',()=>{
fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({args, CODEX_HOME:process.env.CODEX_HOME, CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR, inherited:process.env.CLAUDE_CODE_OAUTH_TOKEN}));
if (${JSON.stringify(provider)} === 'codex') fs.writeFileSync(args[args.indexOf('-o')+1],'{"reply":"ok"}'); else console.log(JSON.stringify({structured_output:{reply:'ok'}}));
});`;
    writeFileSync(join(root, provider), script);
    chmodSync(join(root, provider), 0o755);
    vi.stubEnv("PATH", root);
    vi.stubEnv("CODEX_HOME", "/inherited");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "inherited-token");
    const resolveAccountEnv = vi.fn(async () => ({ unset: ["CODEX_HOME", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"], env: { CODEX_HOME: home, CLAUDE_CONFIG_DIR: home } }));
    const brain = new RoutedBrain({ resolveAccountEnv });
    try {
      const before = { ...process.env };
      expect(await brain.chat({ ...routeChat, provider, effort: "high" })).toBe("ok");
      const logged = JSON.parse(readFileSync(log, "utf8"));
      expect(logged).toMatchObject({ CODEX_HOME: home, CLAUDE_CONFIG_DIR: home });
      expect(logged).not.toHaveProperty("inherited");
      if (provider === "codex") {
        expect(logged.args).toContain('model_reasoning_effort="high"');
        expect(logged.args).toContain("mcp_servers.managed.enabled=false");
      }
      expect(resolveAccountEnv).toHaveBeenCalledWith(provider);
      expect(process.env).toEqual(before);
    } finally { brain.dispose(); rmSync(root, { recursive: true, force: true }); }
  });
});

it("completes Auto review through Codex when both Claude's config command and classifier are unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-review-fallback-"));
  const log = join(root, "prompt.txt");
  const originalPath = process.env.PATH;
  const brain = new RoutedBrain({ resolveAccountEnv: async () => ({ env: { CLAUDE_CONFIG_DIR: root, CODEX_HOME: root }, unset: [] }) });
  try {
    writeFileSync(join(root, "claude"), `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end',()=>process.exit(1));\n`);
    writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs=require('node:fs'); let prompt=''; process.stdin.on('data',chunk=>prompt+=chunk); process.stdin.on('end',()=>{
fs.writeFileSync(${JSON.stringify(log)},prompt);
const args=process.argv.slice(2); fs.writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({allow:true,rule:'',reason:'可以运行'}));
});`);
    chmodSync(join(root, "claude"), 0o755);
    chmodSync(join(root, "codex"), 0o755);
    process.env.PATH = root;
    expect(await brain.reviewAction({ ...routeReview, provider: "codex", dispatchRules: "只在项目目录运行" })).toEqual({ allow: true, reason: "可以运行" });
    expect(readFileSync(log, "utf8")).toContain("conservative Moshi fallback policy");
    expect(readFileSync(log, "utf8")).toContain("Scope Escalation");
    expect(readFileSync(log, "utf8")).toContain("只在项目目录运行");
  } finally {
    brain.dispose();
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

it("reads Auto rules using each managed Claude account and keeps its rule cache isolated", async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-account-rules-"));
  const log = join(root, "prompts.jsonl");
  const originalPath = process.env.PATH;
  const script = `#!${process.execPath}
const fs=require('node:fs'); let input=''; process.stdin.on('data',chunk=>input+=chunk); process.stdin.on('end',()=>{
const args=process.argv.slice(2); const profile=process.env.CLAUDE_CONFIG_DIR;
if(args[0]==='auto-mode') console.log(JSON.stringify({environment:[],allow:[],soft_deny:['rule:'+profile],hard_deny:[]}));
else { fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({profile,input,token:process.env.CLAUDE_CODE_OAUTH_TOKEN})+'\\n'); console.log(JSON.stringify({structured_output:{allow:true,reason:'ok',rule:''}})); }
});`;
  const brains: ClaudeBrain[] = [];
  try {
    writeFileSync(join(root, "claude"), script);
    chmodSync(join(root, "claude"), 0o755);
    process.env.PATH = root;
    for (const id of ["one", "two"]) {
      const brain = new ClaudeBrain({ resolveAccountEnv: async () => ({ unset: ["CLAUDE_CODE_OAUTH_TOKEN"], env: { CLAUDE_CONFIG_DIR: join(root, id) } }) });
      brains.push(brain);
      await brain.reviewAction(routeReview);
    }
    const records = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    for (const [index, id] of ["one", "two"].entries()) {
      expect(records[index].input).toContain(`rule:${join(root, id)}`);
      expect(records[index]).not.toHaveProperty("token");
      expect(records[index].input).not.toContain(`rule:${join(root, id === "one" ? "two" : "one")}`);
    }
  } finally {
    for (const brain of brains) brain.dispose();
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});
