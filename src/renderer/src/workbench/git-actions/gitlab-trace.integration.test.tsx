// @vitest-environment jsdom
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectorStore } from "../../../../main/connectors/ConnectorStore";
import { connectorWorld } from "../../../../main/connectors/connectors.test-support";
import { GitLabClient } from "../../../../main/connectors/gitlab-client";
import { GitActionsService } from "../../../../main/workbench/git-actions/GitActionsService";
import { git, LocalHostRunner, makeScratch, repositoryWithRemote, testHost, testShells } from "../../../../main/workbench/git-actions/git-actions-test-support";
import { ipcChannels } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels, type CodeSendToAgentRequest } from "../../../../shared/surface-workbench";
import { StandaloneCodePopoutApp } from "../surfaces/StandaloneCodePopoutApp";
import { captureGitLabPastes, hasPtyFixture } from "./gitlab-trace-pty.test-support";
import { defaultGitActionsSettings, gitActionChannels } from "../../../../shared/git-actions";
import { GitSidebar } from "../GitSidebar";
import type { Invoke } from "./git-actions-client";

// These tests open Source Control without opening an editor model.
vi.mock("../surfaces/monaco-setup", () => {
  const register = () => ({ dispose() {} });
  return {
    ensureMonacoSetup() {}, MOSHI_DARK_THEME: "dark", MOSHI_LIGHT_THEME: "light",
    monaco: { editor: { setTheme() {}, registerEditorOpener: register }, languages: {
      registerDefinitionProvider: register, registerReferenceProvider: register, registerCompletionItemProvider: register,
      registerHoverProvider: register, registerDocumentFormattingEditProvider: register, registerRenameProvider: register,
    } },
  };
});

const base = "https://gitlab.fixture.test/gitlab";
const project = base + "/fork/team/app";
const upstream = base + "/upstream/app";
const branch = "fix/中文";
const api = "/gitlab/api/v4";
const jobUrl = upstream + "/-/jobs/41";
const fixtureCredential = "fixture-only";
const tail = "\x1b[31m错误：解析器 🧪 中止\x1b[0m\r\nCI_JOB_TOKEN=fixture-secret\r\nparser-tail-END";
const log = Buffer.from("obsolete-head\r\n" + "旧输出 0123456789\r\n".repeat(115_000)
  + "AssertionError: unexpected null\r\n" + "构建中\r\n".repeat(140) + tail);

type TraceMode = "range" | "ignore" | "wrong-prefix" | "missing-range" | "always-prefix" | "empty" | "400" | "416" | "501" | "401" | "403" | "404" | "429";
let mode: TraceMode;
let traceBytes: Buffer;
let currentPipeline: number;
let heldJob: ServerResponse | undefined;
let holdOtherJob: boolean;
const calls: { path: string; range?: string; method?: string }[] = [];
function partial(res: ServerResponse, bytes: Buffer, start: number, end: number) {
  res.writeHead(206, { "Content-Type": "text/plain; charset=utf-8", "Content-Range": `bytes ${start}-${end}/${bytes.length}` });
  res.end(bytes.subarray(start, end + 1));
}

const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://127.0.0.1");
  const path = url.pathname.slice(api.length);
  const range = req.headers.range;
  calls.push({ path, range, method: req.method });
  if (req.method !== "GET" || !url.pathname.startsWith(api + "/") || req.headers["private-token"] !== fixtureCredential) {
    res.writeHead(403).end(); return;
  }
  const json = (value: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  if (path === "/user") return void json({ username: "fixture" });
  if (path === "/projects/fork%2Fteam%2Fapp") return void json({ id: 11, forked_from_project: { id: 22 } });
  if (path.endsWith("/merge_requests") && url.searchParams.get("source_branch") === branch) {
    return void json(path.startsWith("/projects/22/") ? [
      { iid: 99, state: "opened", source_project_id: 999, source_branch: branch, title: "other fork" },
      { iid: 9, state: "opened", source_project_id: 11, source_branch: branch, target_branch: "main", title: "Fix parser", web_url: upstream + "/-/merge_requests/9" },
    ] : []);
  }
  if (path === "/projects/22/merge_requests/9") return void json({ head_pipeline: { id: currentPipeline, project_id: 22, status: "failed", web_url: upstream + "/-/pipelines/" + currentPipeline } });
  if (path === `/projects/22/pipelines/${currentPipeline}/jobs` && url.searchParams.get("scope[]") === "failed") {
    return void json([
      { id: 40, name: "lint", stage: "check", status: "failed", web_url: upstream + "/-/jobs/40" },
      { id: 41, name: "parser", stage: "test", status: "failed", web_url: jobUrl },
      { id: 42, name: "accepted", stage: "test", status: "success" },
    ]);
  }
  if (path === "/projects/22/jobs/40/trace") {
    if (holdOtherJob) heldJob = res;
    else res.end("lint-only");
    return;
  }
  if (path !== "/projects/22/jobs/41/trace") { res.writeHead(404).end(); return; }
  if (mode === "empty") { res.writeHead(range ? 416 : 200).end(); return; }
  if (/^\d+$/u.test(mode) && (range || ["401", "403", "404", "429"].includes(mode))) { res.writeHead(Number(mode)).end(); return; }
  if (mode === "missing-range" && range) { res.writeHead(206).end("unverified prefix"); return; }
  if (mode === "always-prefix" || (mode === "wrong-prefix" && range)) return partial(res, traceBytes, 0, 63);
  if (mode === "range" && range) return partial(res, traceBytes, Math.max(0, traceBytes.length - 65536), traceBytes.length - 1);
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Encoding": "gzip" });
  res.end(gzipSync(traceBytes));
});

const scratch = makeScratch("moshi-gitlab-trace-");
const { repo } = repositoryWithRemote(scratch);
const w = connectorWorld();
const target = { hostId: testHost.id, repositoryPath: repo };
const request = { ...target, projectUrl: project, branch, pipelineId: 30, projectId: 22, jobId: 41 };
const settings = defaultGitActionsSettings();
let service: GitActionsService;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const client = new GitLabClient({
    store: new ConnectorStore(w.core), keychain: w.keychain,
    tokenReference: (url) => w.keychain.referenceForConnector("gitlab", url),
    // The production client requires HTTPS. Route only this synthetic origin to the HTTP fixture.
    // Native fetch still handles the socket, headers, compression and streamed response.
    fetch: (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== new URL(base).origin) throw new Error("Unexpected fixture origin");
      return fetch(socket + url.pathname + url.search, init);
    },
  });
  await client.saveHost(base, fixtureCredential);
  git(scratch, repo, "remote", "set-url", "--push", "origin", project + ".git");
  git(scratch, repo, "checkout", "-qb", "local-work");
  git(scratch, repo, "config", "branch.local-work.remote", "origin");
  git(scratch, repo, "config", "branch.local-work.merge", "refs/heads/" + branch);
  service = new GitActionsService({
    runner: new LocalHostRunner(scratch.env), shells: testShells, host: async () => testHost, gitlab: () => client,
    settings: { get: async () => settings, set: async () => settings },
  });
});
beforeEach(() => { traceBytes = log; mode = "range"; currentPipeline = 30; holdOtherJob = false; calls.length = 0; });
afterEach(() => { heldJob?.end(); heldJob = undefined; cleanup(); vi.unstubAllGlobals(); });
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  w.core.close();
  scratch.cleanup();
});

const ranges = () => calls.filter((call) => call.path.endsWith("/trace")).map((call) => call.range);
function checkTail(actual: string) {
  expect(actual).toContain("AssertionError: unexpected null");
  expect(actual).toContain("错误：解析器 🧪 中止\nCI_JOB_TOKEN=***\nparser-tail-END");
  expect(actual).not.toMatch(/obsolete-head|fixture-secret|lint-only|\ufffd|\r|\x1b/u);
  expect(Buffer.byteLength(actual)).toBeLessThanOrEqual(16_384);
}

it.each<TraceMode>(["range", "ignore", "400", "416", "501", "wrong-prefix", "missing-range"])("reads only the selected job's masked UTF-8 tail over HTTP (%s)", async (scenario) => {
  mode = scenario;
  const result = await service.gitlabJobLog(request);
  checkTail(result);
  expect(ranges()).toEqual(["range", "ignore"].includes(scenario) ? ["bytes=-65536"] : ["bytes=-65536", undefined]);
  expect(calls.every((call) => call.method === "GET")).toBe(true);
});
it.each<TraceMode>(["range", "ignore"])("drops a clipped UTF-8 character but preserves the adjacent error (%s)", async (scenario) => {
  mode = scenario;
  const start = "旧\nerror: boundary sentinel\n";
  const end = "\n" + "complete line\n".repeat(120) + "last";
  // Removing the first byte leaves two continuation bytes from the first Chinese character.
  traceBytes = Buffer.from(start + "x".repeat(65537 - Buffer.byteLength(start + end)) + end);
  const result = await service.gitlabJobLog(request);
  expect(result).toContain("error: boundary sentinel");
  expect(result).toContain("last");
  expect(result).not.toContain("\ufffd");
});

it.each<TraceMode>(["401", "403", "404", "429"])("preserves access, missing job and rate-limit failures without retrying (%s)", async (scenario) => {
  mode = scenario;
  await expect(service.gitlabJobLog(request)).rejects.toMatchObject({ status: Number(scenario) });
  expect(ranges()).toEqual(["bytes=-65536"]);
});
it("handles an empty trace and refuses a prefix returned even without Range", async () => {
  mode = "empty";
  await expect(service.gitlabJobLog(request)).resolves.toBe("");
  mode = "always-prefix";
  await expect(service.gitlabJobLog(request)).rejects.toThrow();
  expect(ranges()).toEqual(["bytes=-65536", undefined, "bytes=-65536", undefined]);
});
it("rechecks the push branch's fork, pipeline, and failed job before requesting any trace", async () => {
  expect(await service.pullRequest(target)).toMatchObject({
    projectUrl: project, branch, mergeRequest: { number: 9, title: "Fix parser" },
    pipeline: { source: "mergeRequest", projectId: 22, id: 30, failedJobs: [{ id: 40 }, { id: 41 }] },
  });
  await expect(service.gitlabJobLog({ ...request, jobId: 42 })).rejects.toThrow("没有这项失败任务");
  await expect(service.gitlabJobLog({ ...request, projectId: 11 })).rejects.toThrow("流水线已变化");
  currentPipeline = 31;
  await expect(service.gitlabJobLog(request)).rejects.toThrow("流水线已变化");
  expect(ranges()).toEqual([]);
  expect(calls.some(({ path }) => path.endsWith("/merge_requests/99"))).toBe(false);
});

// These UI actions wait for local git, HTTP, and, in the two-pane case, tmux.
const uiWait = { timeout: 5_000 };
const uiTest = { timeout: 30_000 };

it("carries the displayed parser trace to the session draft only on click when an earlier job finishes late", uiTest, async () => {
  holdOtherJob = true;
  mode = "416";
  const draft = vi.fn(async (_text: string) => {});
  let lintRead: Promise<string> | undefined;
  const invoke: Invoke = async <T,>(channel: string, value?: unknown) => {
    if (channel === gitActionChannels.branchState) return await service.branchState(value) as T;
    if (channel === gitActionChannels.settingsGet) return await service.settings() as T;
    if (channel === gitActionChannels.pullRequest) return await service.pullRequest(value) as T;
    if (channel === gitActionChannels.gitlabJobLog) {
      const pending = service.gitlabJobLog(value);
      if ((value as { jobId: number }).jobId === 40) lintRead = pending;
      return await pending as T;
    }
    throw new Error("Unexpected sidebar action " + channel);
  };
  render(<GitSidebar language="zh-CN" hostId={testHost.id} sessionName="parser-session" sessionConnected
    state={{ loading: false, status: { directory: repo, repositoryPath: repo, branch: "local-work", branches: [], detached: false, changes: [], commits: [], hasMoreCommits: false } }}
    invoke={invoke} onSendToSession={draft} onInspect={vi.fn()} onRefresh={vi.fn()} onOpenChange={vi.fn()}
    onReadDirectory={vi.fn()} onOpenGraph={vi.fn()} onSelectBranch={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: /Merge Request/u }, uiWait));
  const lint = await screen.findByRole("button", { name: "check / lint" }, uiWait);
  expect(screen.getByText("!9 Fix parser")).toBeTruthy();
  fireEvent.click(lint);
  await waitFor(() => expect(heldJob).toBeDefined(), uiWait);
  fireEvent.click(await screen.findByRole("button", { name: "test / parser" }, uiWait));
  const fill = await screen.findByRole("button", { name: "把日志填入 parser-session" }, uiWait);
  const visible = screen.getByText(/parser-tail-END/u).textContent!;
  checkTail(visible);
  await act(async () => { heldJob!.end("lint-only"); await lintRead; });
  expect(screen.queryByText("lint-only")).toBeNull();
  expect(draft).not.toHaveBeenCalled();
  fireEvent.click(fill);
  await screen.findByText("已填入会话输入框。", undefined, uiWait);
  expect(draft).toHaveBeenCalledTimes(1);
  const text = draft.mock.calls[0]![0];
  expect(JSON.parse(text.slice(text.indexOf("{")))).toEqual({
    project, branch, mergeRequest: upstream + "/-/merge_requests/9", pipeline: 30, job: "parser", url: jobUrl, logTail: visible,
  });
  expect(ranges()).toEqual(["bytes=-65536", "bytes=-65536", undefined]);
});

it.for([
  { label: "owner IPC", terminal: false },
  { label: "two isolated tmux panes", terminal: true },
])("fills the popout log into its original session while the manual target is another session ($label)", uiTest, async ({ terminal }, { skip, onTestFinished }) => {
  if (terminal && !hasPtyFixture) skip();
  const panes = terminal ? await captureGitLabPastes(scratch, repo) : undefined;
  if (panes) onTestFinished(panes.close);
  mode = "ignore";
  const sends: CodeSendToAgentRequest[] = [];
  const source = { hostId: testHost.id, sessionId: "source-a", sessionName: "Parser A", directory: repo };
  const status = { directory: repo, repositoryPath: repo, branch: "local-work", changes: [], commits: [], detached: false };
  const invoke = async (channel: string, value?: unknown) => {
    if (channel === surfaceWorkbenchChannels.codePopoutState) return { open: true, payload: {
      hostId: testHost.id, workspacePath: repo, targetSessionName: "Manual B", gitLabLogSource: source, language: "en", colorScheme: "dark",
    } };
    if (channel === ipcChannels.remoteGitInspect) return status;
    if (channel === ipcChannels.remoteDirectoryList) return { path: repo, entries: [] };
    if (channel === gitActionChannels.pullRequest) return service.pullRequest(value);
    if (channel === gitActionChannels.gitlabJobLog) return service.gitlabJobLog(value);
    if (channel === surfaceWorkbenchChannels.codeSendToAgent) {
      const request = value as CodeSendToAgentRequest;
      sends.push(request);
      if (panes) await panes.fill(request.gitLabLogTarget!, request.prompt);
      return { ok: true };
    }
  };
  vi.stubGlobal("moshi", { invoke, onSurfaceWorkbench: () => () => {} });
  render(<StandaloneCodePopoutApp />);
  fireEvent.click(await screen.findByRole("tab", { name: "Source Control" }, uiWait));
  fireEvent.click(await screen.findByRole("button", { name: "⤴ PR" }, uiWait));
  const dialog = within(screen.getByRole("dialog", { name: "Pull Request" }));
  fireEvent.click(await dialog.findByRole("button", { name: "test / parser" }, uiWait));
  const fill = await dialog.findByRole("button", { name: "Add log to Parser A" }, uiWait);
  const visible = dialog.getByText(/parser-tail-END/u).textContent!;
  checkTail(visible);
  expect(sends).toEqual([]);
  if (panes) expect(panes.capture("source-a")).toBe("");
  fireEvent.click(fill);
  await dialog.findByText("Added to the session input.", undefined, uiWait);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ focusMain: false, gitLabLogTarget: {
    hostId: testHost.id, sessionId: "source-a", sourceDirectory: repo, repositoryPath: repo,
  } });
  const prompt = sends[0]!.prompt;
  expect(JSON.parse(prompt.slice(prompt.indexOf("{")))).toMatchObject({ job: "parser", url: jobUrl, logTail: visible });
  if (panes) {
    // tmux converts line feeds to carriage returns inside the paste. An Enter after
    // the closing bracket would submit the input and must not appear in these bytes.
    await waitFor(() => expect(panes.capture("source-a").replace(/\r\n?/gu, "\n")).toBe("\x1b[200~" + prompt + "\x1b[201~"), uiWait);
    expect(panes.capture("manual-b")).toBe("");
  }
});
