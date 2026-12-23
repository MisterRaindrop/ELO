// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { localBotClient } from "../local-bot-client.test-support";
import { BotSettingsRoot } from "./BotSettingsRoot";

afterEach(cleanup);

it.each(["en", "zh-CN"] as const)("offers per-Bot weekly upkeep in Schedule in %s, off by default, with last and next run", async (language) => {
  const client = localBotClient();
  const bot = client.repository.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "管发布", environment: "本机" }).bot;
  const invoke = vi.spyOn(client, "invoke");
  render(<BotSettingsRoot client={client} bot={bot} language={language} />);
  fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Memory upkeep" : "整理记忆" }));
  const toggle = await screen.findByRole("switch", { name: language === "en" ? "Weekly memory upkeep" : "每周整理记忆" });
  expect(toggle).not.toBeChecked();
  expect(screen.getByText(language === "en" ? "Never" : "还没有" )).toBeInTheDocument();
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeChecked());
  expect(invoke).toHaveBeenCalledWith("bot-core:upkeep-save", { botId: bot.id, on: true });
  expect(screen.getByText(language === "en" ? "Next run" : "下次运行")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: language === "en" ? "Tidy up…" : "整理…" })).toBeInTheDocument();
});
