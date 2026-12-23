import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDocs } from "./check-docs.mjs";

let root;

function write(file, text = "# Documentation\n") {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "moshi-check-docs-"));
  for (const file of [
    "README.md", "README.zh-CN.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "THIRD_PARTY_NOTICES.md",
    "docs/en/guides/setup.md", "docs/zh-CN/guides/setup.md",
  ]) write(file);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("documentation policy", () => {
  it("accepts Markdown and HTML links, URL-encoded assets, and local directories", () => {
    write("docs/assets/screen (mac).png");
    write("README.md", "[Guide](docs/en/guides/setup.md?raw=1#setup)\n\n[Docs](docs/)\n");
    write("docs/en/guides/setup.md", [
      "![Screenshot][screen]",
      "",
      '[screen]: <../../assets/screen (mac).png> "Install screen"',
      "",
      "![Screenshot](../../assets/screen%20%28mac%29.png)",
      "",
      '<a href="/README.md#setup">Setup</a>',
      "",
      "<img src='../../assets/screen%20%28mac%29.png'>",
    ].join("\n"));
    write("docs/zh-CN/guides/setup.md", "# \u4e2d\u6587\n");
    expect(checkDocs(root)).toEqual([]);
  });

  it("finds broken file links even in nested Markdown outside the translation trees", () => {
    write("README.zh-CN.md", "[Missing](/gone.md#heading)");
    write("docs/legacy/nested/guide.md", [
      "[Reference][link]",
      "",
      "[link]: ../../missing.md",
      "",
      '<img src="missing.png">',
    ].join("\n"));
    expect(checkDocs(root)).toEqual([
      'README.zh-CN.md:1: "/gone.md#heading": target does not exist',
      'docs/legacy/nested/guide.md:3: "../../missing.md": target does not exist',
      'docs/legacy/nested/guide.md:5: "missing.png": target does not exist',
    ]);
  });

  it("ignores external links, same-file fragments, and Markdown shown as code", () => {
    write("README.md", [
      "[Web](https://example.com/missing)",
      "[Protocol relative](//example.com/missing)",
      "[Email](mailto:help@example.com)",
      "[Heading](#heading)",
      "`[Inline code](no.md)`",
      "",
      "```md",
      "[Example](missing.md)",
      "```",
    ].join("\n"));
    expect(checkDocs(root)).toEqual([]);
  });

  it("checks both directions of the translation list by relative path", () => {
    write("docs/en/topics/unpaired.md");
    write("docs/zh-CN/unpaired.md");
    expect(checkDocs(root)).toEqual([
      "docs/en/topics/unpaired.md: missing counterpart docs/zh-CN/topics/unpaired.md",
      "docs/zh-CN/unpaired.md: missing counterpart docs/en/unpaired.md",
    ]);
  });

  it("fails when expected root files or translation directories are missing", () => {
    rmSync(join(root, "SECURITY.md"));
    rmSync(join(root, "THIRD_PARTY_NOTICES.md"));
    rmSync(join(root, "docs/zh-CN"), { recursive: true });
    expect(checkDocs(root)).toContain("SECURITY.md: required Markdown file is missing");
    expect(checkDocs(root)).toContain("THIRD_PARTY_NOTICES.md: required Markdown file is missing");
    expect(checkDocs(root)).toContain("docs/zh-CN: required translation directory is missing");
  });

  it("checks links in all root Markdown files and enforces exact path casing", () => {
    write("THIRD_PARTY_NOTICES.md", "[Guide](docs/en/Guides/setup.md)\n");
    write("DESIGN.md", "[Architecture](docs/en/missing.md)\n");
    expect(checkDocs(root)).toEqual([
      'THIRD_PARTY_NOTICES.md:1: "docs/en/Guides/setup.md": target does not exist',
      'DESIGN.md:1: "docs/en/missing.md": target does not exist',
    ]);
  });

  it("reports links with invalid paths or targets outside the repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "elo-docs-outside-"));
    try {
      symlinkSync(outside, join(root, "docs", "outside"), "junction");
      write("README.md", [
        "[Encoded escape](..%2Foutside.md)",
        "[Directory symlink](docs/outside/)",
        "[Malformed encoding](missing%2.md)",
        "[Backslash](docs%5Cen)",
        "[File as directory](README.md/)",
      ].join("\n"));
      expect(checkDocs(root)).toEqual([
        'README.md:1: "..%2Foutside.md": target is outside the repository',
        'README.md:2: "docs/outside/": target is outside the repository',
        'README.md:3: "missing%2.md": invalid URL encoding',
        'README.md:4: "docs%5Cen": invalid URL path',
        'README.md:5: "README.md/": target is not a directory',
      ]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("requires Markdown content in both translation directories", () => {
    rmSync(join(root, "docs/en/guides/setup.md"));
    rmSync(join(root, "docs/zh-CN/guides/setup.md"));
    expect(checkDocs(root)).toEqual([
      "docs/en: required translation directory contains no Markdown files",
      "docs/zh-CN: required translation directory contains no Markdown files",
    ]);
  });

  it("requires English in the root English docs, releases, and all English guides", () => {
    for (const file of ["README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "docs/releases/v1.2.3.md", "docs/en/guides/setup.md"]) {
      write(file, "# Heading\n\u4e2d\n");
    }
    write("README.zh-CN.md", "# \u4e2d\u6587\n");
    write("docs/zh-CN/guides/setup.md", "# \u4e2d\u6587\n");
    const errors = checkDocs(root);
    expect(errors).toHaveLength(6);
    expect(errors).toContain("docs/releases/v1.2.3.md:2: must be written in English (CJK characters found)");
    expect(errors).toContain("docs/en/guides/setup.md:2: must be written in English (CJK characters found)");
  });
});
