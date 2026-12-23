import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import remarkGfm from "remark-gfm";
import { CJK_PATTERN } from "./check-commit-msg.mjs";

// Resolve parsers from the declared dependencies that install them, even in a nested layout.
const requireGfm = createRequire(import.meta.resolve("remark-gfm"));
const { default: remarkParse } = requireGfm("remark-parse");
const { unified } = requireGfm("unified");
const { parseFragment } = createRequire(import.meta.resolve("jsdom"))("parse5");

const ENGLISH_ROOT_DOCS = ["README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"];
const ROOT_DOCS = [...ENGLISH_ROOT_DOCS, "README.zh-CN.md", "THIRD_PARTY_NOTICES.md"];
const markdown = unified().use(remarkParse).use(remarkGfm);

function markdownFiles(root, recursive = false) {
  return readdirSync(root, { recursive, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.md$/iu.test(entry.name))
    .map((entry) => resolve(entry.parentPath, entry.name))
    .sort();
}

function* htmlLinks(node) {
  for (const { name, value } of node.attrs ?? []) {
    if (name === "href" || name === "src") yield value;
  }
  for (const child of node.childNodes ?? []) yield* htmlLinks(child);
}

function* markdownLinks(node) {
  const line = node.position?.start.line;
  if (["link", "image", "definition"].includes(node.type)) yield { url: node.url, line };
  if (node.type === "html") {
    for (const url of htmlLinks(parseFragment(node.value))) yield { url, line };
  }
  for (const child of node.children ?? []) yield* markdownLinks(child);
}

function isOutside(root, path) {
  const fromRoot = relative(root, path);
  return isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`);
}

function repositoryEntry(root, target) {
  if (isOutside(root, target)) return { error: "target is outside the repository" };
  const stats = statSync(target, { throwIfNoEntry: false });
  if (!stats) return { error: "target does not exist" };
  if (isOutside(root, realpathSync(target))) return { error: "target is outside the repository" };

  // A link that only works on a case-insensitive checkout will fail on GitHub.
  let path = root;
  for (const name of relative(root, target).split(sep).filter(Boolean)) {
    if (!readdirSync(path).includes(name)) return { error: "target does not exist" };
    path = resolve(path, name);
  }
  return { stats };
}

function linkError(root, source, url) {
  const path = url.trim().split(/[?#]/u, 1)[0];
  if (!path || /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(path)) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return "invalid URL encoding";
  }
  if (/[\0\\]/u.test(decoded) || /^[a-z]:/iu.test(decoded)) return "invalid URL path";

  const target = path.startsWith("/") ? resolve(root, `.${decoded}`) : resolve(dirname(source), decoded);
  const { stats, error } = repositoryEntry(root, target);
  if (error) return error;
  if (decoded.endsWith("/") && !stats.isDirectory()) return "target is not a directory";
  return null;
}

export function checkDocs(directory) {
  const root = realpathSync(directory);
  const errors = [];
  const docs = [];
  for (const file of ROOT_DOCS) {
    const path = resolve(root, file);
    if (repositoryEntry(root, path).stats?.isFile()) docs.push(path);
    else errors.push(`${file}: required Markdown file is missing`);
  }
  docs.push(...markdownFiles(root).filter((path) => !docs.includes(path)));
  const docsRoot = resolve(root, "docs");
  if (repositoryEntry(root, docsRoot).stats?.isDirectory()) docs.push(...markdownFiles(docsRoot, true));

  const translations = new Map();
  for (const language of ["en", "zh-CN"]) {
    const folder = resolve(docsRoot, language);
    const files = docs.filter((path) => path.startsWith(`${folder}${sep}`));
    if (!repositoryEntry(root, folder).stats?.isDirectory()) {
      errors.push(`docs/${language}: required translation directory is missing`);
    } else if (!files.length) {
      errors.push(`docs/${language}: required translation directory contains no Markdown files`);
    }
    translations.set(language, new Set(files.map((path) => relative(folder, path).split(sep).join("/"))));
  }
  for (const [language, other] of [["en", "zh-CN"], ["zh-CN", "en"]]) {
    for (const name of translations.get(language)) {
      if (!translations.get(other).has(name)) {
        errors.push(`docs/${language}/${name}: missing counterpart docs/${other}/${name}`);
      }
    }
  }

  for (const path of docs) {
    const file = relative(root, path).split(sep).join("/");
    const content = readFileSync(path, "utf8");
    if (ENGLISH_ROOT_DOCS.includes(file) || /^docs\/(?:en\/|releases\/[^/]+\.md$)/iu.test(file)) {
      const index = content.search(CJK_PATTERN);
      if (index !== -1) {
        const line = content.slice(0, index).split("\n").length;
        errors.push(`${file}:${line}: must be written in English (CJK characters found)`);
      }
    }
    for (const { url, line } of markdownLinks(markdown.parse(content))) {
      const error = linkError(root, path, url);
      if (error) errors.push(`${file}:${line}: ${JSON.stringify(url)}: ${error}`);
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const errors = checkDocs(fileURLToPath(new URL("../", import.meta.url)));
    if (errors.length) {
      for (const error of errors) console.error(`[check-docs] ${error}`);
      process.exitCode = 1;
    } else {
      console.log("[check-docs] Documentation checks passed.");
    }
  } catch (error) {
    console.error(`[check-docs] ${error.message}`);
    process.exitCode = 1;
  }
}
