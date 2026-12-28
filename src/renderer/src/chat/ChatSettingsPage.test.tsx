// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSettingsPage } from "./ChatSettingsPage";
import { chatSettings, defaultChatSettings, setChatSettings } from "./chat-settings";

const stored = new Map<string, string>();
beforeEach(() => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
    },
  });
});
afterEach(() => {
  cleanup();
  setChatSettings({ ...defaultChatSettings, agents: {} });
  stored.clear();
});

describe("设置 › 聊天界面", () => {
  it("explains that default open mode moved to AI › Agent Client, reflects current status (including ACP agents), and links to Agent Client settings", () => {
    const onOpenAgents = vi.fn();
    setChatSettings({ ...defaultChatSettings, enabled: false, agents: { claude: "chat", gemini: "chat" } });
    render(<ChatSettingsPage language="zh-CN" onOpenAgents={onOpenAgents} />);

    expect(screen.getByText("默认打开方式已移至「AI 能力 › Agent Client」")).toBeInTheDocument();
    expect(screen.getByText(/当前默认：终端 CLI/)).toBeInTheDocument();
    expect(screen.getByText(/Claude Code、Gemini 单独设为聊天/)).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Claude Code" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "前往 Agent Client 设置" }));
    expect(onOpenAgents).toHaveBeenCalledTimes(1);
  });

  it("shows English copy and omits navigation button when onOpenAgents is not provided", () => {
    setChatSettings({ ...defaultChatSettings, enabled: true, agents: {} });
    render(<ChatSettingsPage language="en" />);

    expect(screen.getByText("Default open mode moved to AI › Agent Client")).toBeInTheDocument();
    expect(screen.getByText(/centered conversation and composer/)).toBeInTheDocument();
    expect(screen.getByText(/Current default: Chat UI/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Agent Client settings" })).toBeNull();
  });

  it("exposes Orca Chat UI appearance, turn activity, behavior, and chat naming controls", () => {
    render(<ChatSettingsPage language="zh-CN" />);
    expect(screen.getByText(/对话内容和输入框/)).toBeInTheDocument();
    const contrast = screen.getByRole("slider", { name: "对比度" }) as HTMLInputElement;
    fireEvent.change(contrast, { target: { value: "120" } });
    expect(chatSettings().contrast).toBe(120);

    fireEvent.click(screen.getByRole("switch", { name: "匹配终端外观" }));
    expect(chatSettings().matchTerminal).toBe(true);
    expect(contrast.disabled).toBe(true);

    // Behavior & turn activity controls from main remain intact.
    fireEvent.click(screen.getByRole("switch", { name: "自动命名对话" }));
    expect(chatSettings().autoName).toBe(false);
    fireEvent.click(screen.getByRole("switch", { name: "工作时排队发送后续消息" }));
    expect(chatSettings().queueFollowUps).toBe(false);

    // Custom idle stop minutes (e.g. 3600 min = 2.5 days, or 4320 min = 3 days).
    const idleInput = screen.getByRole("spinbutton", { name: "自定义空闲自动停止分钟数" }) as HTMLInputElement;
    fireEvent.change(idleInput, { target: { value: "3600" } });
    expect(chatSettings().idleStopMinutes).toBe(3600);
    expect((screen.getByRole("combobox", { name: "空闲自动停止" }) as HTMLSelectElement).value).toBe("custom");
    fireEvent.change(screen.getByRole("combobox", { name: "空闲自动停止" }), { target: { value: "4320" } });
    expect(chatSettings().idleStopMinutes).toBe(4320);
  });
});
