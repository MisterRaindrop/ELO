// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CustomAgentsSection,
  formatArgsText,
  parseArgsText,
  type CustomAgentRecord,
} from "./CustomAgentsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CustomAgentsSection", () => {
  it("lists, creates (CLI and OpenAI-compatible), edits, and removes custom agents", async () => {
    let records: CustomAgentRecord[] = [
      {
        id: "local-acp",
        displayName: "Local ACP",
        protocol: "acp",
        command: "/usr/local/bin/acp-agent",
        args: ["--stdio"],
        envKeys: ["ACP_TOKEN"],
      },
    ];

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "customAgents:list") return records;
      if (channel === "customAgents:upsert") {
        const next = payload as CustomAgentRecord;
        const exists = records.some((item) => item.id === next.id);
        records = exists ? records.map((item) => (item.id === next.id ? next : item)) : [...records, next];
        return records;
      }
      if (channel === "customAgents:remove") {
        const { id } = payload as { id: string };
        records = records.filter((item) => item.id !== id);
        return records;
      }
      return undefined;
    });

    render(<CustomAgentsSection language="en" invoke={invoke as never} />);

    expect(await screen.findByText("Local ACP")).toBeInTheDocument();
    expect(screen.getByText("ACP_TOKEN")).toBeInTheDocument();

    // Create an OpenAI-compatible agent with validation check first
    fireEvent.click(screen.getByRole("button", { name: "Add custom agent" }));
    fireEvent.change(screen.getByLabelText("Agent ID"), { target: { value: "company-llm" } });
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Company LLM" } });
    const protocolGroup = screen.getByRole("radiogroup", { name: "Protocol" });
    fireEvent.click(within(protocolGroup).getByRole("radio", { name: "OpenAI-compatible" }));

    // Invalid URL triggers validation error
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "ftp://invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("http:// or https://");
    expect(invoke).not.toHaveBeenCalledWith("customAgents:upsert", expect.anything());

    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://llm.internal/v1" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-4.1" } });
    // Dedicated single-value apiKeyEnv input rejects multi-value comma-separated input instead of silently dropping extras
    expect(screen.queryByLabelText("Environment variable names")).toBeNull();
    fireEvent.change(screen.getByLabelText("API key environment variable"), { target: { value: "COMPANY_API_KEY, TEAM_ID" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/single valid variable name/u);
    expect(invoke).not.toHaveBeenCalledWith("customAgents:upsert", expect.anything());

    fireEvent.change(screen.getByLabelText("API key environment variable"), { target: { value: "COMPANY_API_KEY" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("customAgents:upsert", {
        id: "company-llm",
        displayName: "Company LLM",
        protocol: "openai-compatible",
        baseUrl: "https://llm.internal/v1",
        model: "gpt-4.1",
        apiKeyEnv: "COMPANY_API_KEY",
      }),
    );
    expect(await screen.findByText("Company LLM")).toBeInTheDocument();
    expect(screen.getByText("COMPANY_API_KEY")).toBeInTheDocument();

    // Editing an existing OpenAI-compatible agent backfills apiKeyEnv and preserves it on save
    fireEvent.click(screen.getByRole("button", { name: "Edit Company LLM" }));
    expect(screen.getByLabelText("API key environment variable")).toHaveValue("COMPANY_API_KEY");
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Company LLM v2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenLastCalledWith("customAgents:upsert", {
        id: "company-llm",
        displayName: "Company LLM v2",
        protocol: "openai-compatible",
        baseUrl: "https://llm.internal/v1",
        model: "gpt-4.1",
        apiKeyEnv: "COMPANY_API_KEY",
      }),
    );

    // Edit existing agent and cancel via Escape without bubbling
    const parentKeyDown = vi.fn();
    window.addEventListener("keydown", parentKeyDown);
    fireEvent.click(screen.getByRole("button", { name: "Edit Local ACP" }));
    expect(screen.getByLabelText("Agent ID")).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText("Display name"), { key: "Escape" });
    expect(screen.queryByRole("form")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
    window.removeEventListener("keydown", parentKeyDown);

    // Delete agent
    fireEvent.click(screen.getByRole("button", { name: "Delete Local ACP" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("customAgents:remove", { id: "local-acp" }));
    expect(screen.queryByText("Local ACP")).toBeNull();
  });

  it("round-trips quoted CLI arguments with spaces and validates IDs accurately without misleading . or _ hints", async () => {
    let records: CustomAgentRecord[] = [
      {
        id: "quoted-cli",
        displayName: "Quoted CLI",
        protocol: "cli",
        command: "/usr/local/bin/my-agent",
        args: ["--prompt", "hello world", '--note="quoted"'],
      },
    ];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "customAgents:list") return records;
      if (channel === "customAgents:upsert") {
        const next = payload as CustomAgentRecord;
        const exists = records.some((item) => item.id === next.id);
        records = exists ? records.map((item) => (item.id === next.id ? next : item)) : [...records, next];
        return records;
      }
      return undefined;
    });

    render(<CustomAgentsSection language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText("Quoted CLI")).toBeInTheDocument();

    // Edit existing CLI agent and verify quoted arguments round-trip without losing spaces or quotes
    fireEvent.click(screen.getByRole("button", { name: "编辑 Quoted CLI" }));
    const argsInput = screen.getByLabelText("额外参数") as HTMLInputElement;
    expect(argsInput.value).toBe('--prompt "hello world" "--note=\\"quoted\\""');
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("customAgents:upsert", {
        id: "quoted-cli",
        displayName: "Quoted CLI",
        protocol: "cli",
        command: "/usr/local/bin/my-agent",
        args: ["--prompt", "hello world", '--note="quoted"'],
      }),
    );

    // Unclosed quote in arguments triggers clear validation error
    fireEvent.click(screen.getByRole("button", { name: "编辑 Quoted CLI" }));
    fireEvent.change(screen.getByLabelText("额外参数"), { target: { value: '--prompt "unterminated' } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("alert")).toHaveTextContent("引号未闭合");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // ID validation rejects . and _ and error copy matches ^[a-z0-9][a-z0-9-]{1,47}$
    fireEvent.click(screen.getByRole("button", { name: "添加自定义 Agent" }));
    fireEvent.change(screen.getByLabelText("Agent ID"), { target: { value: "bad_id.name" } });
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Bad ID" } });
    fireEvent.change(screen.getByLabelText("启动命令"), { target: { value: "/bin/echo" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("连字符 -");
    expect(alert.textContent).not.toContain(". _");
    expect(parseArgsText(formatArgsText(["--prompt", "hello world"]))).toEqual({
      ok: true,
      args: ["--prompt", "hello world"],
    });
  });

  it("renders zh-CN copy and degrades cleanly when IPC is unavailable", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("Unsupported channel");
    });
    render(<CustomAgentsSection language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByText("当前环境暂不支持自定义 Agent 管理。")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("loads custom agents only once when falling back to window.moshi.invoke", async () => {
    const bridgeInvoke = vi.fn(async (channel: string) => {
      if (channel === "customAgents:list") return [];
      return undefined;
    });
    const prevMoshi = (window as { moshi?: unknown }).moshi;
    Object.defineProperty(window, "moshi", {
      value: { invoke: bridgeInvoke },
      configurable: true,
      writable: true,
    });
    try {
      render(<CustomAgentsSection language="zh-CN" />);
      expect(await screen.findByText("还没有自定义 Agent。点击右上角「添加自定义 Agent」以注册。")).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(bridgeInvoke.mock.calls.filter(([ch]) => ch === "customAgents:list")).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "moshi", {
        value: prevMoshi,
        configurable: true,
        writable: true,
      });
    }
  });
});
