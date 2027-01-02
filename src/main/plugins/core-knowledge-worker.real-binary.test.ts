// The Knowledge Base on its two engines: the forked Node worker and a real `elo-core`, each behind
// the same PluginService. Given the same computers, settings and model answers they must say the same.
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { claudeLines, codexLines } from "../../../plugins/knowledge/src/raw/test-fixtures";
import type { CompleteRequest } from "../../../plugins/knowledge/src/host-api";
import { parsePluginManifest } from "../../shared/plugins/plugin-manifest";
import type { PluginMcpCaller } from "../../shared/plugins/plugin-protocol";
import { CoreBridge } from "../shell/core-bridge";
import { CoreRpcError } from "../shell/core-launcher";
import { CoreKnowledge } from "./core-knowledge-worker";
import { LocalFileAccess } from "./plugin-file-access";
import { PluginService, type PluginHostInfo } from "./plugin-service";
import { buildPluginWorkerEnv, startPluginWorker } from "./plugin-worker-process";

const ROOT = resolve(import.meta.dirname, "../../..");
const BINARY = [process.env.ELO_CORE_BIN, join(ROOT, "build/runtime/bin/elo-core"), join(ROOT, "target/debug/elo-core")]
  .find((path): path is string => Boolean(path && existsSync(path)));
const KEY = "moshi.knowledge";
type Engine = "node" | "rust";

let base: string;
let manifest: Extract<ReturnType<typeof parsePluginManifest>, { ok: true }>["manifest"];
const open: Array<{ close(): Promise<void> }> = [];

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-engines-")));
  const parsed = parsePluginManifest(JSON.parse(readFileSync(join(ROOT, "plugins/knowledge/moshi-plugin.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.error);
  manifest = parsed.manifest;
  await build({
    configFile: false, logLevel: "error", root: ROOT,
    build: {
      ssr: join(ROOT, "plugins/knowledge/src/knowledge-worker.ts"), outDir: join(base, "worker"), target: "node22", minify: false,
      rolldownOptions: { output: { format: "es", entryFileNames: "worker.mjs", codeSplitting: false } },
    },
    ssr: { noExternal: true, target: "node" },
  });
}, 60_000);

afterEach(async () => { await Promise.all(open.splice(0).map((engine) => engine.close())); });
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** Two computers with finished sessions: this Mac, and one reached over SSH. */
function computers(name: string): Record<"mac" | "box", string> {
  const homes = { mac: join(base, name, "mac"), box: join(base, name, "box") };
  const put = (path: string, lines: readonly string[], ageHours: number): void => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `${lines.join("\n")}\n`);
    // Times on a real disk carry fractions of a millisecond.
    const at = Date.now() / 1000 - ageHours * 3600 + 0.0004567;
    utimesSync(path, at, at);
  };
  const day = (offset: number) => Date.now() - offset * 86_400_000;
  const id = (digit: string) => `${digit.repeat(8)}-2222-4333-8444-555555555555`;
  for (const [index, digit] of ["a", "b", "c"].entries()) {
    put(join(homes.mac, `.claude/projects/-work-demo/${id(digit)}.jsonl`), claudeLines({ sessionId: id(digit), start: day(2 + index) }), 40 + index);
  }
  // Without a Codex folder the Node engine reports the whole computer as failed; elo-core does not.
  mkdirSync(join(homes.box, ".codex/sessions"), { recursive: true });
  put(join(homes.mac, ".codex/sessions/2026/11/11/rollout-2026-11-11T09-00-00-019a0000-0000-7000-8000-000000000001.jsonl"), codexLines({ start: day(5) }), 60);
  put(join(homes.box, `.claude/projects/-srv-box/${id("d")}.jsonl`), claudeLines({ sessionId: id("d"), cwd: "/srv/box", start: day(6) }), 70);
  mkdirSync(join(homes.mac, "work"), { recursive: true });
  return homes;
}

/** How many sessions `computers` makes. */
const SESSIONS = 5;

/** The model answers by what it is asked for, so both engines get the same text. */
function answer(request: CompleteRequest): string {
  switch (request.purpose) {
    case "summary":
      return JSON.stringify({ title: "Build demo with the right include path", did: ["Ran the build", "Added -I/opt/inc"], outcome: "success", problems: ["missing header"], keyCommands: ["make build CFLAGS=-I/opt/inc"] });
    case "experience":
      return JSON.stringify({
        title: "Build needs the include path", problem: "make build fails with a missing header", prerequisites: ["make"],
        steps: ["Run `make build CFLAGS=-I/opt/inc`"], pitfalls: ["Without the path the header is missing"], verify: ["The build prints ok"],
        tags: ["build"], keywords: ["missing header", "缺少头文件"],
      });
    case "skill":
      return JSON.stringify({ name: "build-demo", description: "Use to build demo", body: "# Build\n\n1. Run `make build CFLAGS=-I/opt/inc`", tags: ["build"], keywords: ["make"] });
    default:
      return "## Summary\n\nBuilt demo and fixed the include path.";
  }
}

interface World { directory: string; homes: Record<"mac" | "box", string>; secrets: Map<string, string>; hosts: PluginHostInfo[] }

function world(name: string, homes: World["homes"]): World {
  const directory = join(base, name);
  mkdirSync(directory, { recursive: true });
  return {
    directory, homes,
    secrets: new Map([["raw.redactKey", "ab".repeat(32)]]),
    hosts: [
      { hostId: "mac", name: "My Mac", kind: "local", connected: true },
      { hostId: "box", name: "Build box", kind: "ssh", connected: true },
    ],
  };
}

function copyOf(given: World, name: string): World {
  const directory = join(base, name);
  cpSync(given.directory, directory, { recursive: true, preserveTimestamps: true });
  return { ...given, directory, secrets: new Map(given.secrets) };
}

async function start(engine: Engine, given: World, options: { complete?: (request: CompleteRequest) => string; binary?: string } = {}) {
  const posts: Array<{ event: string; payload: unknown }> = [];
  const notices: Array<{ title: string; body?: string }> = [];
  const requests: CompleteRequest[] = [];
  const logs: string[] = [];
  const coreKnowledge = new CoreKnowledge((startOptions) => startPluginWorker({
    ...startOptions, forkOptions: { execPath: process.execPath, env: { ...buildPluginWorkerEnv(), HOME: given.homes.mac } },
  }));
  const offline = async (): Promise<never> => { throw new CoreRpcError("UNAVAILABLE", "ui_offline"); };
  mkdirSync(join(given.directory, "core-runtime"), { recursive: true, mode: 0o700 });
  writeFileSync(join(given.directory, "core-runtime/settings.json"), JSON.stringify({ domains: { knowledge: engine === "rust" ? "rust" : "legacy-node" } }));
  const bridge = new CoreBridge({
    dataDirectory: given.directory, binaryPath: options.binary ?? BINARY,
    env: { ...process.env, HOME: given.homes.mac },
    launcherOptions: {
      shellServices: {
        ...coreKnowledge.shellServices, notify: offline,
        openExternal: offline, showOpenDialog: offline, clipboardRead: offline, clipboardWrite: offline, browserRequest: offline,
      },
    },
    onDomainEngineChange: () => { void plugins.resetWorker(KEY); },
  });
  const scheduleFile = join(given.directory, "schedules.json");
  // Keep the automatic collection out of the way: the test chooses when.
  writeFileSync(scheduleFile, JSON.stringify({ [`${KEY}/collect`]: { since: new Date().toISOString(), nextRunAt: new Date(Date.now() + 86_400_000).toISOString(), runs: [] } }));
  const plugins = new PluginService({
    discover: async () => [{ key: KEY, root: base, manifest, entryPath: join(base, "worker/worker.mjs") }],
    stateFile: join(given.directory, "plugins.json"),
    stateDirectory: join(given.directory, "plugin-state"),
    dataDirectory: (value) => join(given.directory, "plugins", value.id),
    scheduleFile,
    schedulerTickMs: 3_600_000,
    startWorker: (startOptions) => coreKnowledge.startWorker(bridge, startOptions),
    services: {
      hosts: async () => given.hosts,
      fileAccess: async (hostId) => new LocalFileAccess(given.homes[hostId as "mac" | "box"]),
      agentSessions: async () => [],
      secrets: {
        get: async (_key, name) => given.secrets.get(name) ?? null,
        set: async (_key, name, value) => { given.secrets.set(name, value); },
        delete: async (_key, name) => { given.secrets.delete(name); },
      },
      complete: async (request) => { requests.push(request); return (options.complete ?? answer)(request); },
      modelStatus: () => ({ ready: true, mode: "api", provider: "stand-in", model: "stand-in", reasonCode: "ready" }),
      mcpStatus: () => ({ running: true, configured: true, mayWrite: true }),
      notify: (title, body) => { notices.push({ title, ...(body ? { body } : {}) }); },
      openExternal: async () => undefined,
    },
    onPanelPost: ({ event, payload }) => { posts.push({ event, payload }); },
    log: (_key, level, message) => { logs.push(`${level}: ${message}`); },
  });
  await plugins.start();
  plugins.saveSettings(KEY, { collectHosts: ["mac", "box"] });

  const panel = async (name: string, input: unknown = {}): Promise<unknown> => {
    const outcome = await plugins.executeHostCall(KEY, "panel", "plugin.request", { name, input }, new AbortController().signal);
    return outcome.ok ? outcome.value : { failed: outcome.code };
  };
  const run = {
    directory: given.directory, bridge, plugins, posts, notices, requests, logs, panel,
    ask: async <T>(name: string, input: unknown = {}): Promise<T> => await panel(name, input) as T,
    command: (id: string, args?: Record<string, unknown>) => plugins.invokeCommand(KEY, id, args).catch((error: Error & { code?: string }) => ({ failed: error.code })),
    mcp: (tool: string, args: Record<string, unknown>, caller: PluginMcpCaller = local) =>
      plugins.callMcpTool(KEY, tool, args, caller).catch((error: Error & { code?: string }) => ({ failed: error.code, message: error.message })),
    /** Runs a panel job to its end and returns how it ended. */
    job: async (name: string, input: unknown = {}) => {
      const started = await panel(name, input) as { jobId?: string; failed?: string };
      if (!started.jobId) return started;
      return vi.waitFor(async () => {
        const { jobs } = await panel("jobs.list") as { jobs: Array<{ jobId: string; running: boolean; result?: unknown; errorCode?: string }> };
        const job = jobs.find(({ jobId }) => jobId === started.jobId);
        expect(job?.running).toBe(false);
        return { result: job!.result, errorCode: job!.errorCode };
      }, { timeout: 8_000, interval: 50 });
    },
    /** Drafting goes on after a collection; it is over when the queue holds what is expected. */
    drafts: (count: number) => vi.waitFor(async () => {
      const { items } = await panel("pending.list") as { items: unknown[] };
      expect(items).toHaveLength(count);
      // The other sessions add to one of these drafts.
      const { stats } = await panel("draftRules.get") as { stats: { mergedDuplicates: number } };
      expect(stats.mergedDuplicates).toBe(SESSIONS - count);
    }, { timeout: 8_000, interval: 50 }),
    close: async () => {
      const index = open.indexOf(run);
      if (index >= 0) open.splice(index, 1);
      await plugins.stop();
      await bridge.shutdown();
    },
  };
  open.push(run);
  return run;
}
type Run = Awaited<ReturnType<typeof start>>;

/** Takes out what two runs can never share: new ids, and times of the run itself. */
function comparable(value: unknown, since: number, directory = ""): unknown {
  const ids = new Map<string, string>();
  const text = (given: string): string => (directory ? given.replaceAll(directory, "<profile>") : given)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, (id) => id.slice(9, 13) === "2222" || id.startsWith("019a0000") ? id : ids.get(id) ?? (ids.set(id, `<id ${ids.size}>`), ids.get(id)!))
    .replace(/(?<=Document id: )[0-9a-f]{16}/gu, "<id>")
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/gu, (time) => Math.abs(Date.parse(time) - Date.now()) < 600_000 ? "<now>" : time);
  const walk = (given: unknown): unknown => {
    if (typeof given === "string") return text(given);
    if (typeof given === "number") {
      const days = [0, 7, 10].find((days) => given + days * 86_400_000 >= since - 1_000 && given + days * 86_400_000 <= Date.now() + 1_000);
      return days === undefined ? given : `<now - ${days} days>`;
    }
    if (Array.isArray(given)) return given.map(walk);
    if (given && typeof given === "object") {
      return Object.fromEntries(Object.entries(given).filter(([, entry]) => entry !== undefined && entry !== null).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, walk(entry)]));
    }
    return given;
  };
  return walk(value);
}

/** One line for every place the two differ. */
function same(actual: unknown, expected: unknown): void {
  const found: string[] = [];
  const walk = (left: unknown, right: unknown, path: string): void => {
    if (left && right && typeof left === "object" && typeof right === "object") {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) walk((left as never)[key], (right as never)[key], `${path}/${key}`);
    } else if (left !== right) {
      found.push(`${path}\n  rust: ${JSON.stringify(left)?.slice(0, 600)}\n  node: ${JSON.stringify(right)?.slice(0, 600)}`);
    }
  };
  walk(actual, expected, "");
  expect(found.join("\n")).toBe("");
}

const local: PluginMcpCaller = { label: "Claude", scope: "local-full" };
const remote: PluginMcpCaller = { label: "Claude on the build box", scope: "kb-remote", hostId: "box" };

/** Everything the Wiki, the phone and an agent can read. */
/** Documents collected in the same millisecond come in either order, and saved ones get a new id. */
async function documentsOf(run: Run): Promise<{ documents: Array<{ id: string; name: string; sessionId?: string }> }> {
  const { documents, ...rest } = await run.ask<Awaited<ReturnType<typeof documentsOf>>>("documents.list");
  const place = ({ name, sessionId }: (typeof documents)[number]) => `${sessionId ?? "~"} ${name}`;
  return { ...rest, documents: documents.sort((left, right) => place(left).localeCompare(place(right))) };
}

async function reads(run: Run): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown> = {};
  const note = async (name: string, value: Promise<unknown>) => { seen[name] = await value; };
  for (const section of [undefined, "knowledge", "stats", "collection", "model", "mcp"]) await note(`dashboard ${section ?? ""}`, run.panel("dashboard", section ? { section } : {}));
  for (const name of ["overview", "feed", "draftRules.get", "knowledge.list", "pending.list"]) await note(name, run.panel(name));
  await note("documents.list", documentsOf(run));
  await note("knowledge.list skill", run.panel("knowledge.list", { kind: "skill" }));
  await note("sessions.list", run.panel("sessions.list"));
  await note("sessions.list host", run.panel("sessions.list", { hostId: "Build box", limit: 5 }));
  const { sessions } = seen["sessions.list"] as { sessions: Array<{ id: string }> };
  for (const { id } of sessions) {
    await note(`session ${id}`, run.panel("session.get", { id }));
    await note(`session ${id} around`, run.panel("session.get", { id, aroundIndex: 3 }));
    await note(`mcp session ${id}`, run.mcp("kb_read_session", { id, maxChars: 600, aroundIndex: 2 }));
  }
  const { documents } = seen["documents.list"] as Awaited<ReturnType<typeof documentsOf>>;
  for (const [index, { id }] of documents.entries()) {
    await note(`document ${index}`, run.panel("document.get", { id }));
    await note(`mcp document ${index}`, run.mcp("kb_get_document", { id }));
  }
  const { entries } = seen["knowledge.list"] as { entries: Array<{ id: string }> };
  for (const [index, { id }] of entries.entries()) {
    await note(`entry ${index}`, run.panel("knowledge.get", { id }));
    await note(`entry ${index} on the phone`, run.panel("knowledge.get", { id, redactSaved: true }));
    await note(`mcp entry ${index}`, run.mcp("kb_read_entry", { id, maxChars: 300 }));
  }
  const { items } = seen["pending.list"] as { items: Array<{ id: string }> };
  for (const [index, { id }] of items.entries()) {
    await note(`draft ${index}`, run.panel("pending.get", { id }));
    await note(`draft ${index} alone`, run.panel("pending.get", { id, includeSources: false }));
  }
  /** Equally good hits come in no set order from Node. */
  const sorted = async (answer: Promise<unknown>) => {
    const { raw, ...rest } = await answer as { raw: Array<{ sessionId: string; recordIndex?: number }> };
    const place = (hit: (typeof raw)[number]) => `${hit.sessionId} ${hit.recordIndex ?? "summary"}`;
    return { ...rest, raw: raw.sort((left, right) => place(left).localeCompare(place(right))) };
  };
  const found = async (answer: Promise<unknown>) => {
    const [before, after] = (await answer as { text: string }).text.split("<<<END MATERIAL>>>");
    return { hits: before!.replace(/^- [0-9a-f]{16} · /gmu, "- ").split(/\n(?=- |## )/u).sort(), after };
  };
  for (const query of ["missing header", "头文件", "build", "REPORT", "文件", "nothing like this"]) {
    await note(`search ${query}`, sorted(run.panel("search", { query })));
    await note(`search ${query} on the phone`, run.panel("search", { query, scope: "knowledge", includeDrafts: true, limit: 20 }));
    for (const kind of ["raw", "knowledge", "both"]) await note(`mcp search ${kind} ${query}`, found(run.mcp("kb_search", { query, kind, limit: 100 })));
    await note(`mcp knowledge ${query}`, run.mcp("kb_search_knowledge", { query }));
    await note(`mcp remote ${query}`, found(run.mcp("kb_search", { query, limit: 100 }, remote)));
  }
  for (const [name, caller] of Object.entries({ local, remote, trusted: { ...remote, allowCrossHostRaw: true }, replaced: { ...remote, minRawAt: Date.now() - 86_400_000 } })) {
    await note(`mcp sessions ${name}`, run.mcp("kb_list_sessions", {}, caller));
    await note(`mcp index ${name}`, run.mcp("kb_index", {}, caller));
    await note(`mcp documents ${name}`, found(run.mcp("kb_list_documents", {}, caller)));
    await note(`mcp other computer ${name}`, run.mcp("kb_read_session", { id: sessions[0]!.id }, caller));
    await note(`mcp too short ${name}`, found(run.mcp("kb_search", { query: "头", limit: 100 }, caller)));
  }
  for (const [name, input] of [["session.get", { id: "nope" }], ["knowledge.get", { id: "nope" }], ["pending.get", { id: "nope" }], ["search", {}], ["no.such.request", {}]] as const) {
    await note(`refuses ${name}`, run.panel(name, input).then((answer) => Boolean((answer as { failed?: string }).failed)));
  }
  return seen;
}

describe.skipIf(!BINARY || process.platform === "win32")("the Knowledge Base on both engines", () => {
  async function both(name: string, script: (run: Run) => Promise<unknown>, options: Parameters<typeof start>[2] = {}) {
    const homes = computers(`${name}-homes`);
    const since = Date.now();
    const [node, rust] = await Promise.allSettled((["node", "rust"] as const).map(async (engine) => {
      const run = await start(engine, world(`${name}-${engine}`, homes), options);
      const seen = await script(run).catch((error: unknown) => { throw new Error(`${engine}: ${String(error)}\n${run.logs.join("\n")}`); });
      return { run, seen: comparable(seen, since, run.directory) };
    }));
    if (node!.status === "rejected") throw node!.reason;
    if (rust!.status === "rejected") throw rust!.reason;
    return { node: node!.value, rust: rust!.value };
  }

  /** Everything the two engines ended up with, drafts included. */
  async function gather(run: Run): Promise<Record<string, unknown>> {
    const collected = await run.command("collect.now") as { changedSessions: number; bytesRead: number; errors: string[] };
    await run.drafts(3);
    return { changedSessions: collected.changedSessions, bytesRead: collected.bytesRead, errors: collected.errors };
  }

  it("collects, summarizes, drafts and answers the same", async () => {
    const { node, rust } = await both("same", async (run) => ({ ...await gather(run), ...await reads(run) }));
    same(rust.seen, node.seen);
    const prompts = (run: Run) => run.requests.map((request) => comparable(request, 0) as CompleteRequest)
      .sort((left, right) => `${left.purpose}${left.prompt}`.localeCompare(`${right.purpose}${right.prompt}`));
    same(prompts(rust.run), prompts(node.run));
    expect(rust.run.logs).toEqual([]);
  }, 60_000);

  it("reviews, edits, reports and writes the same", async () => {
    const { node, rust } = await both("writes", async (run) => {
      const seen: Record<string, unknown> = await gather(run);
      const note = async (name: string, value: Promise<unknown>) => { seen[name] = await value; };
      const drafts = async () => (await run.ask<{ items: Array<{ id: string; revision: number; title: string }> }>("pending.list")).items;
      const [first, second, third] = await drafts();
      await note("edit", run.panel("pending.update", { id: first!.id, expectedRevision: first!.revision, edits: { title: "Set the include path", tags: ["build", "make"] } }));
      await note("edit an old revision", run.panel("pending.update", { id: first!.id, expectedRevision: first!.revision + 99, edits: { title: "x" } }));
      await note("edit to nothing", run.panel("pending.update", { id: first!.id, edits: { title: " " } }).then((answer) => Boolean((answer as { failed?: string }).failed)));
      await note("approve", run.panel("pending.approve", { id: first!.id, edits: { body: "Password: hunter2-secret-value\n\nRun make with -I." } }));
      await note("reject", run.panel("pending.reject", { id: second!.id }));
      await note("approve a batch", run.job("pending.approveBatch", { items: [{ id: third!.id }, { id: "missing" }] }));
      await note("propose", run.mcp("kb_propose_entry", { kind: "experience", title: "Clean before a release", body: "Run `make clean` first.", tags: ["release"], keywords: ["clean"] }));
      await note("propose again", run.mcp("kb_propose_entry", { kind: "experience", title: "Clean before a release", body: "Run `make clean` first." }));
      await note("propose a skill", run.mcp("kb_propose_entry", { kind: "skill", name: "release", title: "Release", body: "# Release\n\n1. make clean\n2. make release" }, remote));
      await note("propose nothing", run.mcp("kb_propose_entry", { kind: "experience" }));
      await note("save", run.mcp("kb_save_document", { name: "handover.md", content: "# Handover\n\nkey sk-abcdefghijklmnopqrstuvwxyz0123456789 left" }));
      await note("drafts now", run.panel("pending.list"));
      const [proposed] = (await drafts()).filter(({ title }) => title === "Clean before a release");
      await note("reject a batch", run.job("pending.rejectBatch", { ids: [proposed!.id] }));
      await note("propose a rejected one", run.mcp("kb_propose_entry", { kind: "experience", title: "Clean before a release", body: "Run `make clean` first." }));
      await note("report", run.command("report.generate", { days: 7 }));
      await note("report job", run.job("report.generate", { days: 1 }));
      const now = Date.now();
      await note("report by an agent", run.mcp("kb_generate_report", { from: now - 10 * 86_400_000, to: now }));
      await note("report of nothing", run.mcp("kb_generate_report", { from: 1_000, to: 2_000 }));
      await note("report from a remote agent", run.mcp("kb_generate_report", { from: now - 86_400_000, to: now }, remote));
      const { sessions } = await run.ask<{ sessions: Array<{ id: string }> }>("sessions.list");
      await note("lesson", run.panel("experience.fromSession", { sessionId: sessions[0]!.id }));
      await note("skill", run.panel("skill.fromSession", { sessionId: sessions[0]!.id }));
      await note("find skills", run.command("skills.discover"));
      await note("find skills job", run.job("skills.discover"));
      await note("summaries", run.job("summaries.backfill", { sinceMs: now - 30 * 86_400_000, resetFailures: true }));
      await note("collect", run.job("collect.now"));
      await note("push", run.job("repo.retryPush"));
      await note("rules", run.panel("draftRules.set", { skipBotSessions: false, ignoreTitlePrefixes: ["Look around", "Hello"] }));
      await note("rules kept", run.panel("draftRules.get"));
      await note("open review", run.command("review.open"));
      await note("tab", run.panel("overview"));
      await note("tab once", run.panel("overview"));
      const { documents } = await documentsOf(run);
      await note("delete", run.panel("document.delete", { id: documents[0]!.id }));
      await note("delete again", run.panel("document.delete", { id: documents[0]!.id }));
      const after = await reads(run);
      return { ...seen, after, notices: run.notices, badge: run.plugins.list().find(({ key }) => key === KEY)?.badge };
    });
    same(rust.seen, node.seen);
    const events = (run: Run) => [...new Set(run.posts.map(({ event }) => event))];
    expect(events(rust.run)).toEqual(expect.arrayContaining(events(node.run)));
    expect(JSON.stringify(await rust.run.panel("search", { query: "hunter2", scope: "knowledge", includeDrafts: true }))).not.toContain("hunter2-secret");
  }, 60_000);

  it("takes over what the Node engine left, and gives it back", async () => {
    const homes = computers("moved-homes");
    const first = world("moved", homes);
    const since = Date.now();
    const before = await start("node", first);
    await gather(before);
    const { items } = await before.ask<{ items: Array<{ id: string }> }>("pending.list");
    await before.panel("pending.approve", { id: items[0]!.id });
    await before.panel("draftRules.set", { ignoreTitlePrefixes: ["Mine"] });
    await before.command("report.generate", { days: 7 });
    const left = comparable(await reads(before), since, before.directory);
    await before.close();

    // The same folder, read by both.
    const after = await start("rust", first);
    same(comparable(await reads(after), since, after.directory), left);
    expect(await after.ask("collect.now")).toMatchObject({ jobId: expect.any(String) });
    const again = await after.command("collect.now") as { bytesRead: number; changedSessions: number; errors: string[] };
    expect(again).toMatchObject({ bytesRead: 0, changedSessions: 0, errors: [] });
    expect(after.requests).toEqual([]);
    expect(await after.ask("draftRules.get")).toMatchObject({ rules: { ignoreTitlePrefixes: ["Mine"] } });

    // New lines in a transcript the Node engine had read, and a rule changed on elo-core.
    const file = join(homes.mac, ".claude/projects/-work-demo/aaaaaaaa-2222-4333-8444-555555555555.jsonl");
    appendFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: "再加一个 sanitizer 选项 zebra" }, uuid: "n1", timestamp: new Date().toISOString(), sessionId: "aaaaaaaa-2222-4333-8444-555555555555", cwd: "/work/demo" })}\n`);
    expect(await after.command("collect.now")).toMatchObject({ changedSessions: 1, errors: [] });
    expect(await after.ask<{ raw: unknown[] }>("search", { query: "zebra", scope: "raw" })).toMatchObject({ raw: [expect.objectContaining({ sessionId: "mac/claude/aaaaaaaa-2222-4333-8444-555555555555" })] });
    await after.panel("draftRules.set", { ignoreTitlePrefixes: ["Mine", "Yours"] });
    const moved = comparable(await reads(after), since, after.directory);

    // The user switches the engine back while the app runs.
    await after.bridge.setRoutingSettings({ domain: "knowledge", target: "legacy-node" });
    await vi.waitFor(() => expect(after.logs.some((line) => line.includes("worker startup"))).toBe(true), { timeout: 8_000 });
    same(comparable(await reads(after), since, after.directory), moved);
    expect(await after.ask("draftRules.get")).toMatchObject({ rules: { ignoreTitlePrefixes: ["Mine", "Yours"] } });
    // At most it checks the end of the file elo-core read last.
    const back = await after.command("collect.now") as { bytesRead: number; changedSessions: number };
    expect(back.changedSessions).toBe(0);
    expect(back.bytesRead).toBeLessThan(200);

    const settled = comparable(await reads(after), since, after.directory);

    // And forward again.
    await after.bridge.setRoutingSettings({ domain: "knowledge", target: "rust" });
    await vi.waitFor(async () => expect(await after.panel("draftRules.get")).toMatchObject({ rules: { ignoreTitlePrefixes: ["Mine", "Yours"] } }), { timeout: 8_000 });
    same(comparable(await reads(after), since, after.directory), settled);
  }, 60_000);

  it("reads on past broken bytes and a character that is not finished yet", async () => {
    const homes = computers("bytes-homes");
    const line = (text: string, id: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: text }, uuid: id, timestamp: new Date().toISOString(), sessionId: "eeeeeeee-2222-4333-8444-555555555555", cwd: "/work/demo" })}\n`;
    const file = join(homes.mac, ".claude/projects/-work-demo/eeeeeeee-2222-4333-8444-555555555555.jsonl");
    const split = Buffer.from(line("walrus 检查头文件", "e2"));
    const half = split.indexOf(Buffer.from("头")) + 1;
    const bad = Buffer.from(line("ostrich XX done", "e1"));
    bad.set([0xff, 0xfe], bad.indexOf("XX"));
    writeFileSync(file, Buffer.concat([bad, split.subarray(0, half)]));

    const run = await start("rust", world("bytes", homes));
    const find = async (query: string) => (await run.ask<{ raw: Array<{ recordIndex: number }> }>("search", { query, scope: "raw" })).raw.length;
    expect(await run.command("collect.now")).toMatchObject({ errors: [] });
    expect([await find("ostrich"), await find("walrus")]).toEqual([1, 0]);
    appendFileSync(file, split.subarray(half));
    expect(await run.command("collect.now")).toMatchObject({ errors: [] });
    expect([await find("ostrich"), await find("walrus"), await find("检查头文件")]).toEqual([1, 1, 1]);
    expect(await run.command("collect.now")).toMatchObject({ bytesRead: 0, errors: [] });
  }, 60_000);

  it("keeps working when elo-core dies, and without elo-core at all", async () => {
    const homes = computers("crash-homes");
    const run = await start("rust", world("crash", homes));
    await gather(run);
    const known = comparable(await run.panel("sessions.list"), 0);
    process.kill(run.bridge.getStatus().handshake!.pid, "SIGKILL");
    await vi.waitFor(async () => expect(comparable(await run.panel("sessions.list"), 0)).toEqual(known), { timeout: 8_000, interval: 50 });
    expect(run.logs).toEqual([]);

    const without = await start("rust", world("absent", homes), { binary: join(base, "no-such-elo-core") });
    expect(await without.command("collect.now")).toMatchObject({ changedSessions: 5 });
    expect(without.logs.filter((line) => line.startsWith("error"))).toEqual([expect.stringContaining("改用 Node 引擎")]);
  }, 60_000);
});
