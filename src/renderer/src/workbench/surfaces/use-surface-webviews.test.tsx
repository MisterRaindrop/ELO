// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { collectSurfaceWebSyncSpecs, useSurfaceWebviews } from "./use-surface-webviews";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Panel({ reclaimPolicy }: { reclaimPolicy?: string }) {
  const root = useRef<HTMLDivElement>(null);
  useSurfaceWebviews(root, true, "test");
  return (
    <div ref={root}>
      <div
        data-surface-web-id="browser-test"
        data-surface-web-url="http://localhost:3000/"
        {...(reclaimPolicy ? { "data-surface-web-reclaim-policy": reclaimPolicy } : {})}
      />
    </div>
  );
}

it.each(["modal", "floating"])("hides native guests before a frame when a %s overlay is added", async (kind) => {
  const invoke = vi.fn(async () => undefined);
  vi.stubGlobal("moshi", { invoke });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const rect = { x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}) };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  render(<Panel />);
  expect(invoke).toHaveBeenLastCalledWith(ch.webSync, [expect.objectContaining({ id: "browser-test" })]);
  const overlay = document.createElement("div");
  if (kind === "modal") overlay.setAttribute("aria-modal", "true");
  else { overlay.dataset.floatingWorkspacePanel = ""; overlay.className = "is-open"; }
  await act(async () => { document.body.append(overlay); });
  expect(invoke).toHaveBeenLastCalledWith(ch.webSync, []);
  overlay.remove();
});

it("forwards valid reclaimPolicy values and ignores legacy iframe/webview elements", () => {
  const rect = { x: 10, y: 20, left: 10, top: 20, right: 410, bottom: 320, width: 400, height: 300, toJSON: () => ({}) };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

  const root = document.createElement("div");
  const previewSlot = document.createElement("div");
  previewSlot.dataset.surfaceWebId = "preview-1";
  previewSlot.dataset.surfaceWebKind = "browser";
  previewSlot.dataset.surfaceWebUrl = "http://127.0.0.1:43210/token/lease/index.html";
  previewSlot.dataset.surfaceWebReclaimPolicy = "ephemeral-preview";

  const interactiveSlot = document.createElement("div");
  interactiveSlot.dataset.surfaceWebId = "browser-2";
  interactiveSlot.dataset.surfaceWebKind = "code";
  interactiveSlot.dataset.surfaceWebUrl = "http://127.0.0.1:3000/";
  interactiveSlot.dataset.surfaceWebReclaimPolicy = "stateful-interactive";

  const legacyIframe = document.createElement("iframe");
  legacyIframe.dataset.surfaceWebId = "legacy-iframe";
  legacyIframe.dataset.surfaceWebUrl = "http://127.0.0.1:3001/";

  const legacyWebview = document.createElement("webview");
  legacyWebview.dataset.surfaceWebId = "legacy-webview";
  legacyWebview.dataset.surfaceWebUrl = "http://127.0.0.1:3002/";

  const invalidPolicySlot = document.createElement("div");
  invalidPolicySlot.dataset.surfaceWebId = "browser-3";
  invalidPolicySlot.dataset.surfaceWebUrl = "http://127.0.0.1:3003/";
  invalidPolicySlot.dataset.surfaceWebReclaimPolicy = "unknown-policy";

  root.append(previewSlot, interactiveSlot, legacyIframe, legacyWebview, invalidPolicySlot);
  const specs = collectSurfaceWebSyncSpecs(root);

  expect(specs).toEqual([
    {
      id: "preview-1",
      kind: "browser",
      url: "http://127.0.0.1:43210/token/lease/index.html",
      bounds: { x: 10, y: 20, width: 400, height: 300 },
      reclaimPolicy: "ephemeral-preview",
    },
    {
      id: "browser-2",
      kind: "code",
      url: "http://127.0.0.1:3000/",
      bounds: { x: 10, y: 20, width: 400, height: 300 },
      reclaimPolicy: "stateful-interactive",
    },
    {
      id: "browser-3",
      kind: "browser",
      url: "http://127.0.0.1:3003/",
      bounds: { x: 10, y: 20, width: 400, height: 300 },
    },
  ]);
});

it("syncs reclaimPolicy through WebContentsView IPC when rendered with useSurfaceWebviews", () => {
  const invoke = vi.fn(async () => undefined);
  vi.stubGlobal("moshi", { invoke });
  const rect = { x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}) };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);

  render(<Panel reclaimPolicy="ephemeral-preview" />);
  expect(invoke).toHaveBeenLastCalledWith(ch.webSync, [
    expect.objectContaining({
      id: "browser-test",
      reclaimPolicy: "ephemeral-preview",
    }),
  ]);
});
