// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginPanelPush } from "../../../shared/plugins/plugin-ipc";
import { PluginPanelView, type PluginPanelViewProps } from "./PluginPanelView";

let invoke: ReturnType<typeof vi.fn>;
let pushListener: ((push: PluginPanelPush) => void) | undefined;

beforeEach(() => {
  pushListener = undefined;
  invoke = vi.fn(async (channel: string, payload: any) => {
    if (channel === "plugins:panel-open") return { token: "token-1", partition: "persist:moshi-plugin-0123456789abcdef", url: "moshi-plugin://0123456789abcdef/dist/wiki/index.html" };
    if (channel === "plugins:panel-call") return payload.method === "plugin.request" ? { ok: true, value: { pending: 3 } } : { ok: false, code: "not_permitted", error: "no" };
    return undefined;
  });
  (window as unknown as { moshi: unknown }).moshi = { invoke, onPluginPanelPush: (listener: (push: PluginPanelPush) => void) => { pushListener = listener; return () => { pushListener = undefined; }; } };
});
afterEach(cleanup);

/** The guest's side: what it sends arrives on the element as an ipc-message. */
function fromGuest(element: Element, message: unknown, gesture = 0): void {
  act(() => { element.dispatchEvent(Object.assign(new Event("ipc-message"), { channel: "moshi-plugin-frame", args: [message, { gesture }] })); });
}

async function openPanel(onOpenSettings?: PluginPanelViewProps["onOpenSettings"]) {
  const { container, unmount } = render(<PluginPanelView pluginKey="moshi.knowledge" panelId="wiki" title="知识库" onOpenSettings={onOpenSettings} />);
  await waitFor(() => expect(container.querySelector("webview")).not.toBeNull());
  const element = container.querySelector("webview")!;
  const send = vi.fn();
  (element as unknown as { send: unknown }).send = send;
  await act(async () => { await Promise.resolve(); });
  return { element, send, unmount };
}

describe("plugin panel host", () => {
  it("loads the guest on its partition and relays its calls with the token and gesture", async () => {
    const { element, send } = await openPanel();
    expect(element.getAttribute("partition")).toBe("persist:moshi-plugin-0123456789abcdef");
    expect(element.getAttribute("src")).toBe("moshi-plugin://0123456789abcdef/dist/wiki/index.html");
    expect(screen.getByText("正在打开知识库…")).toBeInTheDocument();
    fromGuest(element, { moshi: 1, kind: "evt", event: "ready", payload: { protocol: 1 } });
    await waitFor(() => expect(screen.queryByText("正在打开知识库…")).not.toBeInTheDocument());
    fromGuest(element, { moshi: 1, kind: "req", id: 4, method: "plugin.request", params: { name: "pending" } }, 2);
    await waitFor(() => expect(send).toHaveBeenCalledWith("moshi-plugin-frame", { moshi: 1, kind: "res", id: 4, result: { pending: 3 } }));
    expect(invoke).toHaveBeenCalledWith("plugins:panel-call", { token: "token-1", method: "plugin.request", params: { name: "pending" }, gesture: 2 });
  });

  it("drops malformed messages, refuses oversized ones, and forwards its plugin's pushes only", async () => {
    const { element, send } = await openPanel();
    fromGuest(element, { kind: "req", id: 1, method: "x" });
    fromGuest(element, { moshi: 1, kind: "req", id: 2, method: "plugin.request", params: { input: "x".repeat(70 * 1024) } });
    expect(send).toHaveBeenCalledWith("moshi-plugin-frame", expect.objectContaining({ id: 2, error: expect.objectContaining({ code: "too_large" }) }));
    expect(invoke.mock.calls.filter(([channel]) => channel === "plugins:panel-call")).toHaveLength(0);
    act(() => pushListener?.({ pluginKey: "moshi.knowledge", event: "pending", payload: 1 }));
    expect(send).toHaveBeenCalledTimes(1);
    fromGuest(element, { moshi: 1, kind: "evt", event: "ready", payload: { protocol: 1 } });
    act(() => pushListener?.({ pluginKey: "moshi.other", event: "pending", payload: 1 }));
    act(() => pushListener?.({ pluginKey: "moshi.knowledge", event: "status.changed", payload: undefined }));
    expect(send).toHaveBeenLastCalledWith("moshi-plugin-frame", { moshi: 1, kind: "evt", event: "plugin.push", payload: { event: "status.changed", payload: undefined } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("navigates only to an allowed settings page after host gesture validation", async () => {
    const navigate = vi.fn();
    const { element, send } = await openPanel(navigate);
    const request = (id: number, target: string, gesture: number) => fromGuest(element, { moshi: 1, kind: "req", id, method: "shell.openSettings", params: { target } }, gesture);
    request(1, "agents", 0);
    request(2, "plugins", 1);
    expect(invoke.mock.calls.filter(([channel]) => channel === "plugins:panel-call")).toHaveLength(0);
    expect(send).toHaveBeenCalledWith("moshi-plugin-frame", expect.objectContaining({ id: 1, error: expect.objectContaining({ code: "not_permitted" }) }));
    expect(send).toHaveBeenCalledWith("moshi-plugin-frame", expect.objectContaining({ id: 2, error: expect.objectContaining({ code: "invalid_params" }) }));

    invoke.mockResolvedValueOnce({ ok: true, value: undefined });
    request(3, "providerAccounts", 3);
    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith("providerAccounts"));
    expect(invoke).toHaveBeenLastCalledWith("plugins:panel-call", { token: "token-1", method: "shell.openSettings", params: { target: "providerAccounts" }, gesture: 3 });
    expect(send).toHaveBeenLastCalledWith("moshi-plugin-frame", { moshi: 1, kind: "res", id: 3, result: undefined });

    request(4, "knowledge", 3);
    await waitFor(() => expect(send).toHaveBeenLastCalledWith("moshi-plugin-frame", expect.objectContaining({ id: 4, error: expect.objectContaining({ code: "not_permitted" }) })));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("ignores settings authorization that arrives after the panel is closed", async () => {
    const navigate = vi.fn();
    const { element, unmount } = await openPanel(navigate);
    let allow!: (outcome: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { allow = resolve; }));
    fromGuest(element, { moshi: 1, kind: "req", id: 4, method: "shell.openSettings", params: { target: "agents" } }, 1);
    unmount();
    await act(async () => allow({ ok: true, value: undefined }));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("closes its token when it goes away, and offers a reload after a failure", async () => {
    const { element } = await openPanel();
    act(() => { element.dispatchEvent(Object.assign(new Event("did-fail-load"), { isMainFrame: true, errorCode: -105, errorDescription: "ERR_NAME_NOT_RESOLVED" })); });
    expect(screen.getByRole("alert")).toHaveTextContent("面板加载失败：ERR_NAME_NOT_RESOLVED");
    act(() => screen.getByRole("button", { name: "重新加载" }).click());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("plugins:panel-close", { token: "token-1" }));
    expect(invoke.mock.calls.filter(([channel]) => channel === "plugins:panel-open")).toHaveLength(2);
  });
});

it("answers the read-only language query locally and pushes live language changes", async () => {
  const view = render(<PluginPanelView pluginKey="moshi.knowledge" panelId="wiki" title="Knowledge base" language="en" />);
  await waitFor(() => expect(view.container.querySelector("webview")).not.toBeNull());
  const element = view.container.querySelector("webview")!;
  const send = vi.fn();
  (element as unknown as { send: unknown }).send = send;
  fromGuest(element, { moshi: 1, kind: "evt", event: "ready", payload: {} });
  fromGuest(element, { moshi: 1, kind: "req", id: 20, method: "shell.getLanguage" });
  expect(send).toHaveBeenCalledWith("moshi-plugin-frame", { moshi: 1, kind: "res", id: 20, result: "en" });
  expect(invoke).not.toHaveBeenCalledWith("plugins:panel-call", expect.objectContaining({ method: "shell.getLanguage" }));
  view.rerender(<PluginPanelView pluginKey="moshi.knowledge" panelId="wiki" title="知识库" language="zh-CN" />);
  expect(send).toHaveBeenCalledWith("moshi-plugin-frame", { moshi: 1, kind: "evt", event: "shell.language", payload: "zh-CN" });
  expect(invoke.mock.calls.filter(([channel]) => channel === "plugins:panel-open")).toHaveLength(1);
});
