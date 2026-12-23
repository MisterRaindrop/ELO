// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useGlide } from "./Glide";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function List({ selected, folded = false }: { selected?: string; folded?: boolean }): React.JSX.Element {
  const container = useRef<HTMLDivElement>(null);
  const glide = useRef<HTMLDivElement>(null);
  useGlide(container, glide, [".row.active"], ".folded");
  return (
    <div ref={container}>
      <div className="glide" ref={glide} data-testid="glide" />
      <div className={folded ? "folded" : ""}>
        {["a", "b"].map((id) => <button type="button" key={id} className={`row${selected === id ? " active" : ""}`} data-id={id}>{id}</button>)}
      </div>
    </div>
  );
}

describe("useGlide", () => {
  it("covers the selected row, moves with the selection and steps aside for a folded group", async () => {
    // jsdom has no layout: give each row a box from its position in the list.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const index = this.dataset.id === "b" ? 1 : 0;
      const row = this.classList.contains("row");
      return { top: row ? index * 30 : 0, left: 0, width: 200, height: row ? 28 : 100, bottom: 0, right: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const view = render(<List selected="a" />);
    const glide = view.getByTestId("glide");
    const row = (id: string): HTMLElement => document.querySelector(`[data-id="${id}"]`)!;
    expect(glide.style.opacity).toBe("1");
    expect(glide.style.transform).toBe("translate(0px, 0px)");
    expect(row("a")).toHaveAttribute("data-glide-target");

    view.rerender(<List selected="b" />);
    await act(async () => undefined);
    expect(glide.style.transform).toBe("translate(0px, 30px)");
    expect(row("b")).toHaveAttribute("data-glide-target");
    expect(row("a")).not.toHaveAttribute("data-glide-target");

    view.rerender(<List selected="b" folded />);
    await act(async () => undefined);
    expect(glide.style.opacity).toBe("0");
    expect(row("b")).not.toHaveAttribute("data-glide-target");

    view.rerender(<List />);
    await act(async () => undefined);
    expect(glide.style.opacity).toBe("0");
  });

  it("leaves a slide running when the same row is measured again where it already is", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const index = this.dataset.id === "b" ? 1 : 0;
      const row = this.classList.contains("row");
      return { top: row ? index * 30 : 0, left: 0, width: 200, height: row ? 28 : 100, bottom: 0, right: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const view = render(<List selected="a" />);
    const glide = view.getByTestId("glide");
    view.rerender(<List selected="b" />);
    await act(async () => undefined);
    expect(glide.style.transform).toBe("translate(0px, 30px)");

    // Something else in the list changes mid-slide: a row's class, as a hover or status would.
    const transition = vi.spyOn(Object.getPrototypeOf(glide.style) as CSSStyleDeclaration, "transition", "set");
    document.querySelector('[data-id="a"]')!.classList.add("hover");
    await act(async () => undefined);
    expect(transition).not.toHaveBeenCalledWith("none");
  });

  it("follows rows frame by frame only while a transition can move them, not on a hover colour", () => {
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    render(<List selected="a" />);
    const row = document.querySelector('[data-id="b"]')!;
    const transition = (propertyName: string): Event => Object.assign(new Event("transitionrun", { bubbles: true }), { propertyName });
    row.dispatchEvent(transition("background-color"));
    expect(frames).not.toHaveBeenCalled();
    row.parentElement!.dispatchEvent(transition("grid-template-rows"));
    expect(frames).toHaveBeenCalledOnce();
  });
});
