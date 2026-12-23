// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiagnosticsSection } from "./DiagnosticsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DiagnosticsSection", () => {
  it("exports markdown and json redacted bundles and shows summary + path copy in English", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "diagnostics:export") {
        const format = (payload as { format: "json" | "markdown" }).format;
        return {
          filePath: `/tmp/elo-diagnostics.${format === "json" ? "json" : "md"}`,
          format,
          summary: `ELO Diagnostics (${format})\nRedacted secrets: 3`,
        };
      }
      return undefined;
    });

    render(<DiagnosticsSection language="en" invoke={invoke as never} />);

    expect(screen.getByText(/redacts sensitive data/iu)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Export diagnostic bundle" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("diagnostics:export", { format: "markdown" }));
    expect(await screen.findByText("Diagnostic bundle saved to /tmp/elo-diagnostics.md.")).toBeInTheDocument();
    expect(screen.getByText(/Redacted secrets: 3/u)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/tmp/elo-diagnostics.md"));
    expect(screen.getByRole("button", { name: "Copy path" })).toHaveTextContent("Copied");

    // Switch to JSON format and export again
    const formatGroup = screen.getByRole("radiogroup", { name: "Export format" });
    fireEvent.click(within(formatGroup).getByRole("radio", { name: "JSON (.json)" }));
    fireEvent.click(screen.getByRole("button", { name: "Export diagnostic bundle" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("diagnostics:export", { format: "json" }));
    expect(await screen.findByText("Diagnostic bundle saved to /tmp/elo-diagnostics.json.")).toBeInTheDocument();
  });

  it("handles canceled export and failure gracefully in zh-CN", async () => {
    let call = 0;
    const invoke = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return { canceled: true, format: "markdown", summary: "" };
      }
      throw new Error("Disk full");
    });

    render(<DiagnosticsSection language="zh-CN" invoke={invoke as never} />);
    fireEvent.click(screen.getByRole("button", { name: "导出诊断包" }));
    expect(await screen.findByText("已取消导出诊断包。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "导出诊断包" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法导出诊断包。Disk full");
  });

  it("degrades cleanly when no IPC bridge is present", () => {
    render(<DiagnosticsSection language="en" />);
    expect(screen.getByRole("button", { name: "Export diagnostic bundle" })).toBeDisabled();
    expect(screen.getByText("Diagnostic bundle export is unavailable in this environment.")).toBeInTheDocument();
  });
});
