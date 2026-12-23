// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { DocumentViewer } from "./DocumentViewer";

const file = (content: string) => ({ file: { kind: "text" as const, path: "/r/a.md", content, sizeBytes: content.length } });

describe("document opened at a line", () => {
  it("marks the line and shows the source even for Markdown", () => {
    const { container } = render(
      <DocumentViewer
        item={{ id: "f", kind: "file", title: "a.md", path: "/r/a.md", line: 3 }}
        state={file("# one\ntwo\nthree\nfour") as never}
        language="en"
        onRefresh={() => undefined}
      />,
    );
    const mark = container.querySelector("mark.workbench-code__target");
    expect(mark?.textContent).toBe("three");
    expect(mark?.getAttribute("data-line")).toBe("3");
    expect(container.querySelector("pre")?.textContent).toBe("# one\ntwo\nthree\nfour");
  });

  it("keeps a line past the end on the last line", () => {
    const { container } = render(
      <DocumentViewer
        item={{ id: "f", kind: "file", title: "a.txt", path: "/r/a.txt", line: 99 }}
        state={file("x\ny") as never}
        language="en"
        onRefresh={() => undefined}
      />,
    );
    expect(container.querySelector("mark")?.textContent).toBe("y");
  });
});
