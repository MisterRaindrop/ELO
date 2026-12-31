import { createLowlight } from "lowlight";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import go from "highlight.js/lib/languages/go";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import yaml from "highlight.js/lib/languages/yaml";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import sql from "highlight.js/lib/languages/sql";
import diff from "highlight.js/lib/languages/diff";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import java from "highlight.js/lib/languages/java";
import swift from "highlight.js/lib/languages/swift";

const lowlight = createLowlight({
  javascript, typescript, python, rust, go, bash, json, yaml, xml, css, sql, diff, c, cpp, java, swift,
});
lowlight.registerAlias({ bash: ["shell", "zsh"], typescript: ["tsx"], javascript: ["jsx"] });

// Both representations use the same token offsets. Cache just the most
// recent block per editor so moving the caret never runs a grammar again.
type Token = { from: number; to: number; classes: string };
const recent = new WeakMap<object, { source: string; language: string; tokens: Token[] }>();

export function codeTokens(source: string, language: string, owner: object): Token[] {
  if (source.length > 100_000 || !lowlight.registered(language)) return [];
  const cached = recent.get(owner);
  if (cached && cached.source === source && cached.language === language) return cached.tokens;
  const tokens: Token[] = [];
  let pos = 0;
  function walk(nodes: ReturnType<typeof lowlight.highlight>["children"], classes = "") {
    for (const node of nodes) {
      if (node.type === "text") {
        if (classes && node.value) tokens.push({ from: pos, to: pos + node.value.length, classes });
        pos += node.value.length;
      } else if (node.type === "element") {
        const names = node.properties.className;
        walk(node.children, Array.isArray(names) ? names.join(" ") : classes);
      }
    }
  }
  try {
    walk(lowlight.highlight(language, source).children);
  } catch { return []; }
  recent.set(owner, { source, language, tokens });
  return tokens;
}

export function codeElement(source: string, language: string, owner: object): HTMLElement {
  const code = document.createElement("code");
  let pos = 0;
  for (const { from, to, classes } of codeTokens(source, language, owner)) {
    if (from > pos) code.append(source.slice(pos, from));
    const span = document.createElement("span");
    span.className = classes;
    span.textContent = source.slice(from, to);
    code.append(span);
    pos = to;
  }
  if (pos < source.length) code.append(source.slice(pos));
  return code;
}
