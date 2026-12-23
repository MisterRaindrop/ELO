// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";

afterEach(() => cleanup());

const sampleImages: LightboxImage[] = [
  { src: "blob:img-1", name: "first.png" },
  { src: "blob:img-2", name: "second.png" },
  { src: "blob:img-3", name: "third.png" },
];

function Harness({ initial = 0, onClose }: { initial?: number; onClose(): void }) {
  const [index, setIndex] = useState(initial);
  return <ImageLightbox images={sampleImages} index={index} language="zh-CN" onIndexChange={setIndex} onClose={onClose} />;
}

describe("ImageLightbox", () => {
  it("shows the active image, navigates with buttons and arrow keys, and closes on Escape or backdrop click", () => {
    const onClose = vi.fn();
    render(<Harness initial={0} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "图片预览" });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "first.png" })).toHaveAttribute("src", "blob:img-1");
    expect(screen.getByText("1 / 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "下一张" }));
    expect(screen.getByRole("img", { name: "second.png" })).toHaveAttribute("src", "blob:img-2");
    expect(screen.getByText("2 / 3")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("img", { name: "third.png" })).toHaveAttribute("src", "blob:img-3");
    expect(screen.getByText("3 / 3")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByRole("img", { name: "second.png" })).toHaveAttribute("src", "blob:img-2");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("portals to document.body, focuses close button, traps Tab, blocks Cmd+Enter, and restores focus on close", () => {
    function Wrapper() {
      const [open, setOpen] = useState(false);
      const [index, setIndex] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>Open</button>
          <button type="button">Outside</button>
          {open ? (
            <ImageLightbox images={sampleImages} index={index} language="zh-CN" onIndexChange={setIndex} onClose={() => setOpen(false)} />
          ) : null}
        </div>
      );
    }
    const { container } = render(<Wrapper />);
    const openBtn = screen.getByRole("button", { name: "Open" });
    openBtn.focus();
    fireEvent.click(openBtn);

    const dialog = screen.getByRole("dialog", { name: "图片预览" });
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    const closeBtn = screen.getByRole("button", { name: "关闭预览" });
    const nextBtn = screen.getByRole("button", { name: "下一张" });
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first button wraps to last button inside lightbox.
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(nextBtn);
    // Shift+Tab when focus is on the dialog container itself also wraps inside.
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(nextBtn);
    // Tab from last button wraps to first button inside lightbox.
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);

    // Cmd/Ctrl+Enter does not leak to background submit handlers.
    const bgSubmit = vi.fn();
    window.addEventListener("keydown", bgSubmit);
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    expect(bgSubmit).not.toHaveBeenCalled();
    window.removeEventListener("keydown", bgSubmit);

    // Closing restores focus to the trigger button.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
    expect(document.activeElement).toBe(openBtn);
  });
});
