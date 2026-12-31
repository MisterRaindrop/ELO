// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { botChannels } from "../../../shared/bot-contracts";
import { BotWorkspace } from "./BotWorkspace";
import { ScheduleDialog } from "./ExecutionViews";
import { localBotClient } from "./local-bot-client.test-support";

// Every message row draws its action area once per render, so counting it counts row renders.
const rowRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./ExecutionViews", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ExecutionViews")>();
  return {
    ...original,
    MessageActions: (props: Parameters<typeof original.MessageActions>[0]) => {
      rowRenders.count += 1;
      return original.MessageActions(props);
    },
  };
});

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("opens a Bot reply link in the conversation worktree with its source line", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const { id } = client.repository.snapshot().conversations[0];
  client.repository.setConversationOptions(id, { workspace: {
    kind: "project", hostId: "moshi-core", path: "/repo",
    worktree: { repo: "/repo", path: "/tree", cwd: "/tree/app", branch: "fix/docs", base: "abcd" },
  } });
  client.repository.appendMessage({ conversationId: id, sender: "bot", senderBotId: "personal-assistant", text: "[plan](docs/plan.md#L12)" });
  const open = vi.fn();
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} onOpenFile={open} />);
  expect(fireEvent.click(await screen.findByRole("link", { name: "plan" }))).toBe(false);
  expect(open).toHaveBeenCalledWith({ hostId: "moshi-core", cwd: "/tree/app", filePath: "docs/plan.md", line: 12 });
});

it("leaves the message rows alone while typing, and draws only the new row when a reply arrives", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  for (let i = 0; i < 30; i += 1) client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: `第 ${i} 条回复` });
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(screen.getByText("第 29 条回复")).toBeTruthy());
  await waitFor(() => expect(screen.getByText("第 0 条回复")).toBeTruthy());
  await act(async () => undefined);

  rowRenders.count = 0;
  const box = screen.getByLabelText("消息");
  for (const text of ["你", "你好", "你好啊"]) fireEvent.change(box, { target: { value: text } });
  expect((box as HTMLTextAreaElement).value).toBe("你好啊");
  expect(rowRenders.count).toBe(0);

  await act(async () => { client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "新的回复" }); });
  await waitFor(() => expect(document.querySelector(".bot-messages")!.textContent).toContain("新的回复"));
  await act(async () => undefined);
  // The new row, maybe drawn again as the workspace and messages settle; never the whole history.
  expect(rowRenders.count).toBeGreaterThan(0);
  expect(rowRenders.count).toBeLessThan(5);
});

it("renders a one-click worktree_claim card and invokes bot:worktree-claim on accept or dismiss", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  const invokeSpy = vi.spyOn(client, "invoke").mockResolvedValue(undefined);
  const { message } = client.repository.appendMessage({
    conversationId,
    sender: "system",
    text: "检测到历史 worktree 分支已变更，请确认是否认领。",
    meta: {
      kind: "worktree_claim",
      path: "/tmp/worktrees/database-92410527",
      branch: "moshi/92410527-mr1485",
      expectedBranch: "moshi/92410527",
      state: "open",
    },
  });

  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(screen.getByText("确认认领此对话的工作区")).toBeTruthy());
  expect(screen.getByText("/tmp/worktrees/database-92410527")).toBeTruthy();
  expect(screen.getByText("moshi/92410527-mr1485")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "认领此工作区" }));
  await waitFor(() => expect(invokeSpy).toHaveBeenCalledWith(botChannels.worktreeClaim, {
    conversationId,
    messageId: message.id,
    accept: true,
  }));

  await act(async () => {
    client.repository.updateMessageMeta(message.id, {
      kind: "worktree_claim",
      path: "/tmp/worktrees/database-92410527",
      branch: "moshi/92410527-mr1485",
      expectedBranch: "moshi/92410527",
      state: "claimed",
    });
  });
  await waitFor(() => expect(screen.getByText("已认领")).toBeTruthy());
  expect(screen.queryByRole("button", { name: "认领此工作区" })).toBeNull();
});

it("renders a modelSwitch timeline divider above a Bot message when provider/model/effort changes", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  const origMessages = client.messages.bind(client);
  vi.spyOn(client, "messages").mockImplementation(async (input) => {
    const list = await origMessages(input);
    return [
      ...list,
      {
        id: "msg-model-switch",
        conversationId,
        sender: "bot",
        senderBotId: "personal-assistant",
        text: "已切换模型继续处理。",
        modelSwitch: {
          from: { provider: "claude", model: "sonnet-5-5", effort: "medium" },
          to: { provider: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
        },
        createdAt: new Date().toISOString(),
      },
    ];
  });

  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(screen.getByText("已切换模型继续处理。")).toBeTruthy());
  const divider = screen.getByRole("separator", { name: "切换至 codex · gpt-6.3-astra · xhigh" });
  expect(divider).toBeTruthy();
  expect(divider.getAttribute("title")).toBe("claude · sonnet-5-5 · medium → codex · gpt-6.3-astra · xhigh");
});

it("shows circuit breaker badge and one-click reset action in ScheduleDialog when a schedule breaker is open", () => {
  const onResetBreaker = vi.fn();
  render(
    <ScheduleDialog
      conversationId="chat-1"
      schedules={[
        {
          id: "sched-1",
          conversationId: "chat-1",
          name: "夜间回归",
          prompt: "跑回归测试",
          kind: "daily",
          localTime: "02:00",
          timeZone: "Asia/Shanghai",
          enabled: true,
          retryLimit: 2,
          retryInitialMinutes: 1,
          retryMaxMinutes: 10,
          misfirePolicy: "run_once",
          misfireGraceMinutes: 60,
          notifyOnFailure: true,
          lastExecutionIds: [],
          breakerState: "open",
          breakerEpoch: 1,
          breakerReason: "连续 3 次运行失败已自动熔断",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]}
      onCancel={vi.fn()}
      onSave={vi.fn()}
      onDelete={vi.fn()}
      onRun={vi.fn()}
      onResetBreaker={onResetBreaker}
    />,
  );
  expect(screen.getByText("已熔断")).toBeTruthy();
  expect(screen.getByText("连续 3 次运行失败已自动熔断")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "复位熔断" }));
  expect(onResetBreaker).toHaveBeenCalledWith("sched-1");
});

it("enforces first-time host trust on connector_offer card, submits PAT via native IPC, and offers retry once connected", async () => {
  const client = localBotClient();
  client.repository.initialize(null);
  const conversationId = client.repository.snapshot().conversations[0].id;
  const invokeSpy = vi.spyOn(client, "invoke").mockResolvedValue(undefined);
  const { message } = client.repository.appendMessage({
    conversationId,
    sender: "bot",
    senderBotId: "personal-assistant",
    text: "需要接入自托管 GitLab 才能读取 MR !1485。",
    meta: {
      kind: "connector_offer",
      offerId: "offer-1485",
      provider: "gitlab",
      instanceId: "https://git.example.test",
      hostDisplay: "git.example.test",
      webBaseUrl: "https://git.example.test",
      subjectUrl: "https://git.example.test/acme/platform/demo-service/-/merge_requests/1485",
      repositoryPath: "acme/platform/demo-service",
      number: 1485,
      firstTimeHost: true,
      lookalikeWarning: "首次接入新自托管主机，请仔细核对域名。",
      detectedCliAccount: { user: "alice", host: "git.example.test" },
      patDeepLink: "https://git.example.test/-/user_settings/personal_access_tokens?name=ELO-Bot&scopes=read_api,read_repository",
      scopes: ["read_api", "read_repository"],
      state: "open",
    },
  });

  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
  await waitFor(() => expect(screen.getByText("一键接入 GitLab（git.example.test）")).toBeTruthy());
  expect(screen.getByRole("alert").textContent).toContain("首次接入新自托管主机");

  const adoptBtn = screen.getByRole("button", { name: "一键接入 alice@git.example.test" }) as HTMLButtonElement;
  const saveBtn = screen.getByRole("button", { name: "保存并验证" }) as HTMLButtonElement;
  expect(adoptBtn.disabled).toBe(true);
  expect(saveBtn.disabled).toBe(true);

  fireEvent.click(screen.getByRole("checkbox"));
  expect(adoptBtn.disabled).toBe(false);

  const patInput = screen.getByLabelText("GitLab 访问令牌") as HTMLInputElement;
  fireEvent.change(patInput, { target: { value: "glpat-secret-token" } });
  expect(saveBtn.disabled).toBe(false);
  fireEvent.click(saveBtn);

  await waitFor(() => expect(invokeSpy).toHaveBeenCalledWith(botChannels.connectorOfferSavePat, {
    conversationId,
    messageId: message.id,
    offerId: "offer-1485",
    hostTrusted: true,
    token: "glpat-secret-token",
  }));
  expect(patInput.value).toBe("");

  await act(async () => {
    client.repository.updateMessageMeta(message.id, {
      ...(message.meta as Extract<NonNullable<typeof message.meta>, { kind: "connector_offer" }>),
      state: "connected",
      connectedUsername: "alice",
    });
  });
  await waitFor(() => expect(screen.getByText("已接入（alice）")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "重试原消息" }));
  await waitFor(() => expect(invokeSpy).toHaveBeenCalledWith(botChannels.connectorOfferRetry, {
    conversationId,
    messageId: message.id,
    offerId: "offer-1485",
  }));
});
