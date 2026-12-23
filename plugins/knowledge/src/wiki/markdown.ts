// A small Markdown renderer for the Wiki panel. Safe by construction: every piece of source text is
// HTML-escaped before it is placed in the output, and the only tags emitted are the fixed ones
// below. Links keep only http(s) and mailto URLs and are rendered without `href` (the panel opens
// them through the host on click); images become their alt text (the panel has no network).
// Supported: headings, paragraphs, emphasis, inline code, fenced code, lists (nested by indent),
// blockquotes, tables, horizontal rules, front matter (shown as a small table).

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

export function safeUrl(url: string): string | undefined {
  const trimmed = url.trim().replace(/^<|>$/g, "");
  if (/[\0-\x1f\s]/.test(trimmed)) return undefined;
  if (/^https?:\/\/[^\s]+$/i.test(trimmed) || /^mailto:[^\s]+$/i.test(trimmed)) return trimmed;
  return undefined;
}

/** Lines longer than this are shown as plain text: keeps the regexes linear on hostile input. */
const MAX_INLINE_CHARS = 4000;

function emphasis(escaped: string): string {
  if (escaped.length > MAX_INLINE_CHARS * 2) return escaped;
  return escaped
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>");
}

/** Inline Markdown → HTML. `allowLinks` is false inside link text. */
export interface MarkdownCopy {
  imagePrefix: string;
  imageEmpty: string;
  listSeparator: string;
  truncated: string;
}

function markdownCopy(language: "zh-CN" | "en" = "zh-CN"): MarkdownCopy {
  return language === "en"
    ? { imagePrefix: "Image: ", imageEmpty: "no description", listSeparator: ", ", truncated: "(Content too long; truncated)" }
    : { imagePrefix: "图片：", imageEmpty: "无说明", listSeparator: "、", truncated: "（内容太长，后面省略）" };
}

export function renderInline(source: string, allowLinks = true, copy: MarkdownCopy = markdownCopy()): string {
  if (source.length > MAX_INLINE_CHARS) return escapeHtml(source);
  let out = "";
  let rest = source;
  const pattern = allowLinks ? /(`+)([\s\S]*?[^`])\1(?!`)|(!?)\[([^\]\n]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/ : /(`+)([\s\S]*?[^`])\1(?!`)/;
  while (rest.length > 0) {
    const match = pattern.exec(rest);
    if (!match) {
      out += emphasis(escapeHtml(rest));
      break;
    }
    out += emphasis(escapeHtml(rest.slice(0, match.index)));
    if (match[1] !== undefined) {
      out += `<code>${escapeHtml(match[2].replace(/^ (.*) $/, "$1"))}</code>`;
    } else {
      const isImage = match[3] === "!";
      const text = match[4];
      const url = safeUrl(match[5]);
      if (isImage) out += `<span class="md-image">[${copy.imagePrefix}${escapeHtml(text || copy.imageEmpty)}]</span>`;
      else if (url) out += `<a class="md-link" data-href="${escapeHtml(url)}" title="${escapeHtml(url)}">${renderInline(text, false, copy)}</a>`;
      else out += renderInline(text, false, copy);
    }
    rest = rest.slice(match.index + match[0].length);
  }
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/;

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function splitRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function renderList(lines: string[], depth: number, copy: MarkdownCopy): string {
  const first = LIST_ITEM.exec(lines[0]);
  const ordered = first ? /\d/.test(first[2]) : false;
  const baseIndent = first ? first[1].length : 0;
  const items: string[][] = [];
  for (const line of lines) {
    const match = LIST_ITEM.exec(line);
    if (match && match[1].length <= baseIndent + 1) items.push([match[3]]);
    else if (items.length) items[items.length - 1].push(line);
    else items.push([line.trim()]);
  }
  const tag = ordered ? "ol" : "ul";
  const start = ordered && first ? Number.parseInt(first[2], 10) : 1;
  const startAttr = ordered && start !== 1 && Number.isFinite(start) ? ` start="${start}"` : "";
  const body = items
    .map(([head, ...more]) => {
      const nested = more.filter((line) => !isBlank(line));
      const nestedIsList = nested.length > 0 && LIST_ITEM.test(nested[0]);
      const inner = nestedIsList && depth < 6 ? renderList(nested, depth + 1, copy) : nested.length ? ` ${renderInline(nested.map((line) => line.trim()).join(" "), true, copy)}` : "";
      const task = /^\[([ xX])\]\s+(.*)$/.exec(head);
      const headHtml = task ? `<input type="checkbox" disabled${task[1] === " " ? "" : " checked"}> ${renderInline(task[2], true, copy)}` : renderInline(head, true, copy);
      return `<li>${headHtml}${inner}</li>`;
    })
    .join("");
  return `<${tag}${startAttr}>${body}</${tag}>`;
}

function renderFrontMatter(header: string, copy: MarkdownCopy): string {
  const rows: string[] = [];
  for (const line of header.split("\n")) {
    const match = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    try {
      const parsed: unknown = JSON.parse(value);
      value = Array.isArray(parsed) ? parsed.join(copy.listSeparator) : String(parsed);
    } catch {
      // keep the raw text
    }
    rows.push(`<tr><th>${escapeHtml(match[1])}</th><td>${escapeHtml(value)}</td></tr>`);
  }
  return rows.length ? `<table class="md-front-matter">${rows.join("")}</table>` : "";
}

function renderBlocks(lines: string[], depth: number, copy: MarkdownCopy): string {
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (isBlank(line)) {
      index += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const close = fence[1];
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(close)) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : "";
      out.push(`<pre><code${lang}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2], true, copy)}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      index += 1;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s{0,3}>\s?/, ""));
        index += 1;
      }
      out.push(depth < 6 ? `<blockquote>${renderBlocks(quoted, depth + 1, copy)}</blockquote>` : `<blockquote>${escapeHtml(quoted.join("\n"))}</blockquote>`);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const block: string[] = [];
      const firstItem = LIST_ITEM.exec(line) as RegExpExecArray;
      const baseIndent = firstItem[1].length;
      const ordered = /\d/.test(firstItem[2]);
      // Another list starts when a top-level item switches between bullets and numbers.
      const startsOtherList = (candidate: string) => {
        const item = LIST_ITEM.exec(candidate);
        return Boolean(item && item[1].length <= baseIndent + 1 && /\d/.test(item[2]) !== ordered);
      };
      while (index < lines.length) {
        const current = lines[index];
        if (startsOtherList(current)) break;
        if (isBlank(current)) {
          const next = lines[index + 1];
          if (next !== undefined && !startsOtherList(next) && (LIST_ITEM.test(next) || /^\s{2,}\S/.test(next))) {
            index += 1;
            continue;
          }
          break;
        }
        if (!LIST_ITEM.test(current) && !/^\s{2,}\S/.test(current) && block.length > 0 && !/^\s/.test(current)) {
          // A lazy continuation line of the previous item.
          block[block.length - 1] += ` ${current.trim()}`;
          index += 1;
          continue;
        }
        block.push(current);
        index += 1;
      }
      out.push(renderList(block, depth, copy));
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[index + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[index + 1]).map((cell) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : ""));
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && lines[index].includes("|") && !isBlank(lines[index])) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      const cell = (tag: string, text: string, column: number) => `<${tag}${aligns[column] ? ` class="align-${aligns[column]}"` : ""}>${renderInline(text, true, copy)}</${tag}>`;
      out.push(
        `<table><thead><tr>${head.map((text, column) => cell("th", text, column)).join("")}</tr></thead><tbody>${rows
          .map((row) => `<tr>${head.map((_, column) => cell("td", row[column] ?? "", column)).join("")}</tr>`)
          .join("")}</tbody></table>`,
      );
      continue;
    }
    const paragraph: string[] = [];
    while (
      index < lines.length &&
      !isBlank(lines[index]) &&
      !FENCE.test(lines[index]) &&
      !/^\s{0,3}(#{1,6}\s|>)/.test(lines[index]) &&
      !(paragraph.length > 0 && LIST_ITEM.test(lines[index]))
    ) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    if (paragraph.length === 0) {
      // Never stall: a line no rule above took is shown as its own paragraph.
      paragraph.push(lines[index].trim());
      index += 1;
    }
    out.push(`<p>${paragraph.map((part) => renderInline(part, true, copy)).join("<br>")}</p>`);
  }
  return out.join("\n");
}

/** Markdown → HTML that is safe to put in innerHTML. */
export function renderMarkdown(source: string, options: { maxChars?: number; language?: "zh-CN" | "en" } = {}): string {
  const copy = markdownCopy(options.language);
  let text = source.replace(/\r\n?/g, "\n");
  const max = options.maxChars ?? 400_000;
  let tail = "";
  if (text.length > max) {
    text = text.slice(0, max);
    tail = `<p class="md-truncated">${escapeHtml(copy.truncated)}</p>`;
  }
  let front = "";
  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end > 0) {
      front = renderFrontMatter(text.slice(4, end), copy);
      text = text.slice(end + 4).replace(/^[^\n]*\n?/, "");
    }
  }
  return front + renderBlocks(text.split("\n"), 0, copy) + tail;
}
