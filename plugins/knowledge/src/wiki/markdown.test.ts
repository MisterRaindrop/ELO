import { describe, expect, it } from "vitest";
import { escapeHtml, renderInline, renderMarkdown, safeUrl } from "./markdown";

describe("markdown renderer", () => {
  it("renders the common blocks", () => {
    const html = renderMarkdown([
      "# 标题",
      "",
      "一段 **加粗** 和 *斜体* 还有 `code`。",
      "",
      "- 一",
      "- 二",
      "  - 二点一",
      "",
      "1. 第一步",
      "2. 第二步",
      "",
      "```bash",
      "make -j8 && echo <done>",
      "```",
      "",
      "> 引用",
      "",
      "| a | b |",
      "|---|--:|",
      "| 1 | 2 |",
      "",
      "---",
    ].join("\n"));
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<em>斜体</em>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<ul><li>一</li><li>二<ul><li>二点一</li></ul></li></ul>");
    expect(html).toContain("<ol><li>第一步</li><li>第二步</li></ol>");
    expect(html).toContain('<pre><code data-lang="bash">make -j8 &amp;&amp; echo &lt;done&gt;</code></pre>');
    expect(html).toContain("<blockquote><p>引用</p></blockquote>");
    expect(html).toContain('<th class="align-right">b</th>');
    expect(html).toContain("<hr>");
  });

  it("shows front matter as a table", () => {
    const html = renderMarkdown('---\ntitle: "<b>x</b>"\ntags: ["a","b"]\n---\n正文');
    expect(html).toContain("<th>title</th><td>&lt;b&gt;x&lt;/b&gt;</td>");
    expect(html).toContain("<td>a、b</td>");
    expect(html).toContain("<p>正文</p>");
  });

  it("never emits markup from the source", () => {
    const attacks = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      '[x](javascript:alert(1))',
      '[x](JaVaScRiPt:alert(1))',
      '[x](data:text/html,<script>alert(1)</script>)',
      '[x](https://a.com" onclick="alert(1))',
      '[<img src=x onerror=1>](https://ok.com)',
      '![a" onerror="alert(1)](https://x/y.png)',
      "**<svg onload=alert(1)>**",
      "`</code><script>x</script>`",
      "| <b>h</b> |\n|---|\n| <i onmouseover=1>c</i> |",
      "```\n</pre><script>1</script>\n```",
      "- <iframe src=x>",
      "> <a href=javascript:1>q</a>",
      "# <style>body{}</style>",
      "---\nx: \"<script>\"\n---\n",
    ];
    for (const attack of attacks) {
      const html = renderMarkdown(attack);
      expect(html, attack).not.toMatch(/<(script|img|svg|iframe|style|b|i)[\s>]/i);
      expect(html, attack).not.toMatch(/<[^>]*\son\w+=/i);
      expect(html, attack).not.toMatch(/<[^>]*\shref=/i);
      expect(html, attack).not.toContain("javascript:\"");
    }
    expect(renderMarkdown("[x](javascript:alert(1))")).toBe("<p>x</p>");
  });

  it("keeps only http(s) and mailto links, without href", () => {
    expect(safeUrl("https://example.com/a?b=1&c=2")).toBe("https://example.com/a?b=1&c=2");
    expect(safeUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeUrl("//evil.com")).toBeUndefined();
    expect(safeUrl("https://a.com\nx")).toBeUndefined();
    expect(renderInline("[文档](https://example.com/a?b=1&c=2)")).toBe(
      '<a class="md-link" data-href="https://example.com/a?b=1&amp;c=2" title="https://example.com/a?b=1&amp;c=2">文档</a>',
    );
    expect(renderInline("![图](https://x/y.png)")).toBe('<span class="md-image">[图片：图]</span>');
  });

  it("stays fast and plain on hostile long input", () => {
    const start = Date.now();
    renderMarkdown(`${"*a".repeat(50_000)}\n${"[".repeat(50_000)}\n${"`".repeat(50_000)}`);
    renderMarkdown("**".repeat(3000));
    expect(Date.now() - start).toBeLessThan(2000);
    expect(renderMarkdown("x".repeat(500_000))).toContain("后面省略");
  });

  it("does not stall on a fence-like line that is not a fence", () => {
    expect(renderMarkdown("```bash!\nnext")).toContain("next");
    expect(renderMarkdown("~~~ a b\n")).toContain("~~~ a b");
  });

  it("escapes all five characters", () => {
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });
});
