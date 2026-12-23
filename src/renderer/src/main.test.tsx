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
