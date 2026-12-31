// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { rendered, reactDomMock } = vi.hoisted(() => {
  const views: unknown[] = [];
  return {
    rendered: views,
    reactDomMock: {
      createRoot: vi.fn(() => ({
        render: (view: unknown) => views.push(view),
      })),
    },
  };
});

vi.mock("react-dom/client", () => ({
  ...reactDomMock,
  default: reactDomMock,
}));

vi.mock("./App", () => {
  throw new Error("App chunk unavailable");
});

describe("renderer bootstrap recovery", () => {
  beforeEach(() => {
    rendered.length = 0;
    document.body.innerHTML = '<div id="root"></div>';
    document.documentElement.lang = "en";
  });

  it("renders a reload panel when the workspace chunk fails to import", async () => {
    await import("./main");
    await waitFor(() => expect(rendered.length).toBeGreaterThan(0));

    const recovery = rendered.at(-1);
    expect(recovery).toBeTruthy();
    render(recovery as ReactElement);
    expect(screen.getByRole("alert").textContent).toContain("Failed to load workspace");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});

describe("surface popout routes", () => {
  it("uses the decoded kind and requires a nonempty Markdown window id", async () => {
    const { surfaceRoute } = await import("./main");
    const route = (value: unknown) => surfaceRoute("#surface-popout=" + encodeURIComponent(JSON.stringify(value)));
    expect(route({ kind: "markdown", windowId: "w-1" })).toBe("markdown");
    expect(route({ kind: "code" })).toBe("code");
    expect(route({ ownerScopeKey: "session:a" })).toBe("code");
    expect(surfaceRoute("#surface-popout=code")).toBe("code");
    expect(surfaceRoute("#surface-popout=")).toBe("code");
    for (const invalid of [{ kind: "markdown" }, { kind: "markdown", windowId: "" },
      { kind: "markdown", windowId: "   " }, { kind: "markdown", windowId: 42 }, { kind: "unknown" }, [], null]) expect(route(invalid)).toBe("invalid");
    expect(surfaceRoute("#surface-popout=%7Binvalid")).toBe("invalid");
    expect(surfaceRoute("#surface-popout=%ZZ")).toBe("invalid");
    expect(surfaceRoute("#voice-companion")).toBeUndefined();
    expect(surfaceRoute("")).toBeUndefined();
  });
});
