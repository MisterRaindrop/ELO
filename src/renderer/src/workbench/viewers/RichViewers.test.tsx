// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CsvTableViewer } from "./CsvTableViewer";
import { ImageDiffViewer } from "./ImageDiffViewer";
import { PdfViewer } from "./PdfViewer";
import { RichFileViewerHost } from "./RichFileViewerHost";
import { PdfSessionPositionStore } from "./pdf-state";
import { CSV_EDITABLE_MAX_BYTES } from "./viewer-types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CsvTableViewer", () => {
  it("edits a cell inline (Enter commits, Escape cancels) and calls onSave with serialized text", async () => {
    const onSave = vi.fn();
    const csv = "name,score\nAlice,10\nBob,20\n";
    render(<CsvTableViewer text={csv} filePath="/data/scores.csv" onSave={onSave} />);

    // Save disabled until dirty
    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(saveBtn).toBeDisabled();

    // Cancel edit with Escape
    fireEvent.click(screen.getByText("Alice"));
    const cancelInput = screen.getByLabelText("Edit cell");
    fireEvent.change(cancelInput, { target: { value: "Alicia" } });
    fireEvent.keyDown(cancelInput, { key: "Escape" });
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(saveBtn).toBeDisabled();

    // Commit edit with Enter
    fireEvent.click(screen.getByText("Alice"));
    const editInput = screen.getByLabelText("Edit cell");
    fireEvent.change(editInput, { target: { value: "Alice, Jr." } });
    fireEvent.keyDown(editInput, { key: "Enter" });

    expect(screen.getByText("Alice, Jr.")).toBeInTheDocument();
    expect(saveBtn).toBeEnabled();

    fireEvent.click(saveBtn);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith('name,score\n"Alice, Jr.",10\nBob,20\n');
  });

  it("sorts columns visually without mutating the underlying serialized row order", async () => {
    const onSave = vi.fn();
    const csv = "item,count\nzeta,30\nalpha,5\nmid,12\n";
    render(<CsvTableViewer text={csv} filePath="/data/items.csv" onSave={onSave} />);

    // Sort ascending by count (numeric sort: 5, 12, 30)
    fireEvent.click(screen.getByRole("button", { name: "count" }));
    const rowsAfterAsc = screen.getAllByRole("row").slice(1);
    expect(within(rowsAfterAsc[0]).getByText("alpha")).toBeInTheDocument();
    expect(within(rowsAfterAsc[1]).getByText("mid")).toBeInTheDocument();
    expect(within(rowsAfterAsc[2]).getByText("zeta")).toBeInTheDocument();

    // Edit alpha's count while sorted, then save: underlying order MUST remain zeta, alpha, mid!
    fireEvent.click(screen.getByText("5"));
    const input = screen.getByLabelText("Edit cell");
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Verify Raw Text view also preserves original row order
    fireEvent.click(screen.getByRole("button", { name: "Raw Text" }));
    expect(screen.getByTestId("csv-raw-view").textContent).toBe(
      "item,count\nzeta,30\nalpha,7\nmid,12\n",
    );

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("item,count\nzeta,30\nalpha,7\nmid,12\n"));
  });

  it("switches delimiters between Auto, Comma, Semicolon, and Tab", () => {
    const semiCsv = "colA;colB\n1;2\n3;4";
    render(<CsvTableViewer text={semiCsv} filePath="/data/semi.csv" />);

    // Auto detects semicolon -> 2 columns
    expect(screen.getByRole("columnheader", { name: /colA/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /colB/ })).toBeInTheDocument();

    // Switch to Comma -> entire first line becomes a single header column
    const select = screen.getByLabelText("Delimiter");
    fireEvent.change(select, { target: { value: "," } });
    expect(screen.getByRole("columnheader", { name: /colA;colB/ })).toBeInTheDocument();

    // Switch back to Semicolon -> 2 columns restored
    fireEvent.change(select, { target: { value: ";" } });
    expect(screen.getByRole("columnheader", { name: /colA/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /colB/ })).toBeInTheDocument();
  });

  it("renders whole-cell HTTP(S) URLs safely and supports row/column mutations", async () => {
    const onOpenUrl = vi.fn();
    const onSave = vi.fn();
    const csv = "site,url\nExample,https://example.com/docs\n";
    render(<CsvTableViewer text={csv} onOpenUrl={onOpenUrl} onSave={onSave} />);

    const link = screen.getByRole("link", { name: "https://example.com/docs" });
    fireEvent.click(link);
    expect(onOpenUrl).toHaveBeenCalledWith("https://example.com/docs");
    // Clicking the URL should not trigger inline edit input
    expect(screen.queryByLabelText("Edit cell")).not.toBeInTheDocument();

    // Reorder column 0 ("site") right via column menu
    fireEvent.click(screen.getByLabelText("Column actions for site"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move column right" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith("url,site\nhttps://example.com/docs,Example\n"),
    );
  });

  it("enforces read-only mode with badge when CSV exceeds 1 MiB", () => {
    const onSave = vi.fn();
    const line = "abcdefghij,1234567890\n";
    const repeatCount = Math.ceil(CSV_EDITABLE_MAX_BYTES / line.length) + 1;
    const hugeCsv = `k,v\n${line.repeat(repeatCount)}`;

    render(<CsvTableViewer text={hugeCsv} filePath="/data/huge.csv" onSave={onSave} />);

    expect(screen.getByTestId("csv-readonly-badge")).toHaveTextContent("Read-only (>1 MiB)");
    expect(screen.getByRole("button", { name: "+ Row" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "+ Column" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Clicking a cell in read-only mode does not open an editor
    fireEvent.click(screen.getAllByText("abcdefghij")[0]);
    expect(screen.queryByLabelText("Edit cell")).not.toBeInTheDocument();
  });
});

describe("PdfViewer", () => {
  it("creates and revokes object URLs, handles zoom controls, and persists zoom", () => {
    const createObjectURL = vi.fn(() => "blob:mock-pdf-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const backing = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem"> = {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, val) => {
        backing.set(key, val);
      },
    };
    const store = new PdfSessionPositionStore();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"

    const { unmount } = render(
      <PdfViewer
        bytes={pdfBytes}
        fileName="spec.pdf"
        filePath="/docs/spec.pdf"
        hostId="local"
        storage={storage}
        positionStore={store}
      />,
    );

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const iframe = screen.getByTitle("spec.pdf") as HTMLIFrameElement;
    expect(iframe.src).toBe("blob:mock-pdf-1");
    expect(screen.getByTestId("pdf-zoom-readout")).toHaveTextContent("100%");

    // Zoom in twice (1.0 -> 1.15 -> 1.30)
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("pdf-zoom-readout")).toHaveTextContent("115%");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("pdf-zoom-readout")).toHaveTextContent("130%");

    // Save scroll position
    const viewport = screen.getByTestId("pdf-viewport");
    Object.defineProperty(viewport, "scrollTop", { value: 240, writable: true });
    Object.defineProperty(viewport, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 400, configurable: true });
    fireEvent.scroll(viewport);
    expect(store.get("local", "/docs/spec.pdf")?.scrollTop).toBe(240);

    // Unmount revokes object URL
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-pdf-1");

    // Remount restores persisted 130% zoom
    render(
      <PdfViewer
        bytes={pdfBytes}
        fileName="spec.pdf"
        filePath="/docs/spec.pdf"
        hostId="local"
        storage={storage}
        positionStore={store}
      />,
    );
    expect(screen.getByTestId("pdf-zoom-readout")).toHaveTextContent("130%");

    // Keyboard shortcut Cmd+0 resets zoom to 100%
    fireEvent.keyDown(screen.getByTestId("pdf-viewer"), { key: "0", metaKey: true });
    expect(screen.getByTestId("pdf-zoom-readout")).toHaveTextContent("100%");
  });
});

describe("ImageDiffViewer", () => {
  const beforeDataUrl = "data:image/png;base64,before";
  const afterDataUrl = "data:image/png;base64,after";

  it("renders single-image preview with zoom and checkerboard toggle", () => {
    render(<ImageDiffViewer src={afterDataUrl} fileName="logo.png" />);

    expect(screen.getByTestId("image-single-preview")).toBeInTheDocument();
    expect(screen.getByTestId("image-zoom-readout")).toHaveTextContent("Fit");

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("image-zoom-readout")).toHaveTextContent("125%");

    const checkerBtn = screen.getByRole("button", { name: "Checkerboard" });
    expect(checkerBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(checkerBtn);
    expect(checkerBtn).toHaveAttribute("aria-pressed", "false");
  });

  it("switches across Side-by-side, Swipe, Onion skin, and Pixel diff modes", async () => {
    const putImageData = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData,
    } as unknown as CanvasRenderingContext2D);

    const loadImageData = vi.fn(async (src: string) => {
      // 2x2 RGBA images: 1 pixel differs out of 4 (25.00%)
      if (src === beforeDataUrl) {
        return {
          width: 2,
          height: 2,
          data: new Uint8ClampedArray([
            0, 0, 0, 255, 0, 0, 0, 255,
            0, 0, 0, 255, 0, 0, 0, 255,
          ]),
        };
      }
      return {
        width: 2,
        height: 2,
        data: new Uint8ClampedArray([
          255, 0, 0, 255, 0, 0, 0, 255,
          0, 0, 0, 255, 0, 0, 0, 255,
        ]),
      };
    });

    render(
      <ImageDiffViewer
        originalSrc={beforeDataUrl}
        modifiedSrc={afterDataUrl}
        fileName="hero.png"
        loadImageData={loadImageData}
      />,
    );

    // Default: Side-by-side
    expect(screen.getByTestId("image-diff-side-by-side")).toBeInTheDocument();
    expect(screen.getByText("Before")).toBeInTheDocument();
    expect(screen.getByText("After")).toBeInTheDocument();

    // Switch to Swipe
    fireEvent.click(screen.getByRole("tab", { name: "Swipe" }));
    expect(screen.getByTestId("image-diff-swipe")).toBeInTheDocument();
    const splitSlider = screen.getByLabelText("Swipe split ratio");
    fireEvent.change(splitSlider, { target: { value: "75" } });
    expect(splitSlider).toHaveValue("75");

    // Switch to Onion skin
    fireEvent.click(screen.getByRole("tab", { name: "Onion skin" }));
    expect(screen.getByTestId("image-diff-onion")).toBeInTheDocument();
    const opacitySlider = screen.getByLabelText("Onion skin opacity");
    fireEvent.change(opacitySlider, { target: { value: "30" } });
    expect(opacitySlider).toHaveValue("30");

    // Switch to Pixel diff
    fireEvent.click(screen.getByRole("tab", { name: "Pixel diff" }));
    expect(screen.getByTestId("image-diff-pixel")).toBeInTheDocument();
    expect(screen.getByTestId("pixel-diff-canvas")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByTestId("pixel-diff-badge")).toHaveTextContent("1 changed px (25.00%)");
      expect(putImageData).toHaveBeenCalledTimes(1);
    });
  });
});

describe("RichFileViewerHost", () => {
  it("lazy-renders CSV table with View Raw Source toggle, SVG image diffs, and PDF viewer", async () => {
    const onViewRawSource = vi.fn();
    const { rerender } = render(
      <RichFileViewerHost
        kind="csv"
        language="en"
        tab={{
          id: "tab-csv",
          path: "/repo/metrics.csv",
          name: "metrics.csv",
          mode: "source",
          content: "metric,val\nlatency,42\n",
          originalContent: "",
        }}
        onViewRawSource={onViewRawSource}
      />,
    );

    expect(await screen.findByTestId("csv-table-viewer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View Raw Source" }));
    expect(onViewRawSource).toHaveBeenCalledTimes(1);

    rerender(
      <RichFileViewerHost
        kind="image"
        language="en"
        tab={{
          id: "tab-svg",
          path: "/repo/icon.svg",
          name: "icon.svg",
          mode: "diff",
          content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
          originalContent: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="blue"/></svg>',
        }}
        onViewRawSource={onViewRawSource}
      />,
    );

    expect(await screen.findByTestId("image-diff-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("image-diff-side-by-side")).toBeInTheDocument();

    rerender(
      <RichFileViewerHost
        kind="pdf"
        language="en"
        tab={{
          id: "tab-pdf",
          path: "/repo/spec.pdf",
          name: "spec.pdf",
          mode: "source",
          content: "data:application/pdf;base64,JVBERi0=",
          originalContent: "",
        }}
        onViewRawSource={onViewRawSource}
      />,
    );

    expect(await screen.findByTestId("pdf-viewer")).toBeInTheDocument();
  });
});
