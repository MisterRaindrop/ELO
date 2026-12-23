// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { botChannels, type OrphanWorktree } from "../../../shared/bot-contracts";
import { defaultCoreSettings, executionChannels } from "../../../shared/execution-contracts";
import type { BotClient } from "../bot/bot-client";
import { CoreSettingsPanel } from "../bot/CoreSettingsPanel";
import { CJK, productText } from "../testing/product-text";
afterEach(cleanup);
function client(orphans: OrphanWorktree[] = []) {
  return { invoke: vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === executionChannels.settingsGet) return defaultCoreSettings;
    if (channel === executionChannels.settingsSave) return payload;
    if (channel === botChannels.orphanWorktrees) return orphans;
    if (channel === botChannels.orphanWorktreeRemove) return { removed: ["/repo/old"], refused: [] };
    return {};
  }) } as unknown as BotClient;
}
for (const page of ["network", "cleanup"] as const) {
  it(`${page} keeps its original Chinese copy`, async () => {
    const view = render(<CoreSettingsPanel page={page} client={client()} />);
    await screen.findByText(page === "network" ? "配置应用代理" : "可清理的 worktree");
    expect(productText(view.container)).toMatchSnapshot();
  });
  it(`${page} renders only English product copy`, async () => {
    const view = render(<CoreSettingsPanel page={page} language="en" client={client()} />);
    await waitFor(() => expect(view.container.querySelector("section")).toBeTruthy());
    expect(productText(view.container)).not.toMatch(CJK);
  });
}
it("localizes proxy validation without saving invalid input", async () => {
  const api = client();
  render(<CoreSettingsPanel page="network" language="en" client={api} />);
  const proxyInput = await screen.findByLabelText("App proxy");
  fireEvent.change(proxyInput, { target: { value: "bad proxy" } });
  expect(await screen.findByRole("status")).toHaveTextContent(/valid proxy URL/i);
  expect(proxyInput).toHaveAttribute("aria-invalid", "true");
  expect(api.invoke).not.toHaveBeenCalledWith(executionChannels.settingsSave, expect.anything());

  fireEvent.change(proxyInput, { target: { value: "" } });
  const aiProxyInput = screen.getByLabelText("AI proxy");
  fireEvent.change(aiProxyInput, { target: { value: "not a url" } });
  expect(await screen.findByRole("status")).toHaveTextContent(/valid proxy URL/i);
  expect(aiProxyInput).toHaveAttribute("aria-invalid", "true");
  expect(api.invoke).not.toHaveBeenCalledWith(executionChannels.settingsSave, expect.anything());
});
it("saves separate app proxy, AI proxy, bypass rules, and local terminal proxy toggle", async () => {
  const api = client();
  render(<CoreSettingsPanel page="network" language="en" client={api} />);
  const proxyInput = await screen.findByLabelText("App proxy");
  const bypassInput = screen.getByLabelText("App proxy bypass rules");
  const aiProxyInput = screen.getByLabelText("AI proxy");
  const aiBypassInput = screen.getByLabelText("AI proxy bypass rules");
  const terminalSwitch = screen.getByRole("switch", { name: "Apply AI proxy to local terminals" });
  expect(terminalSwitch).toBeChecked();
  fireEvent.change(proxyInput, { target: { value: "http://127.0.0.1:7890" } });
  fireEvent.change(bypassInput, { target: { value: "localhost, *.internal" } });
  fireEvent.change(aiProxyInput, { target: { value: "http://127.0.0.1:7891" } });
  fireEvent.change(aiBypassInput, { target: { value: "localhost, api.local" } });
  fireEvent.click(terminalSwitch);
  await waitFor(() => expect(api.invoke).toHaveBeenCalledWith(
    executionChannels.settingsSave,
    expect.objectContaining({
      proxy: "http://127.0.0.1:7890",
      proxyBypassRules: "localhost;*.internal",
      aiProxy: "http://127.0.0.1:7891",
      aiProxyBypassRules: "localhost;api.local",
      proxyLocalTerminals: false,
    }),
  ), { timeout: 5_000 });
});
it("localizes cleanup rows, confirmation and completion", async () => {
  const view = render(<CoreSettingsPanel page="cleanup" language="en" client={client([
    { path: "/repo/old", branch: "old", dirty: false }, { path: "/repo/dirty", branch: "dirty", dirty: true },
  ] as OrphanWorktree[])} />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "/repo/old" }));
  expect(productText(view.container)).not.toMatch(CJK);
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  expect(productText(view.container)).not.toMatch(CJK);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Deleted 1");
});
