/// <reference types="vite/client" />
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/language/json/json.worker?worker";
import cssWorker from "monaco-editor/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/language/html/html.worker?worker";
import tsWorker from "monaco-editor/language/typescript/ts.worker?worker";

export const MOSHI_DARK_THEME = "moshi-dark";
export const MOSHI_LIGHT_THEME = "moshi-light";

export interface OutlineSymbol {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "method" | "heading" | "variable";
  line: number;
  detail?: string;
}

let initialized = false;

export function ensureMonacoSetup(): void {
  if (initialized) return;
  initialized = true;

  if (typeof self !== "undefined") {
    const scope = self as unknown as { MonacoEnvironment?: monaco.Environment };
    if (!scope.MonacoEnvironment) {
      scope.MonacoEnvironment = {
        getWorker(_moduleId: string, label: string): Worker {
          if (label === "json") return new jsonWorker();
          if (label === "css" || label === "scss" || label === "less") return new cssWorker();
          if (label === "html" || label === "handlebars" || label === "razor") return new htmlWorker();
          if (label === "typescript" || label === "javascript") return new tsWorker();
          return new editorWorker();
        },
      };
    }
  }

  monaco.editor.defineTheme(MOSHI_DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "7a7a86", fontStyle: "italic" },
      { token: "keyword", foreground: "c792ea" },
      { token: "string", foreground: "8ee6a6" },
      { token: "number", foreground: "ffc266" },
      { token: "type", foreground: "7cb8ff" },
      { token: "delimiter", foreground: "a8a8b4" },
    ],
    colors: {
      "editor.background": "#18181a",
      "editor.foreground": "#e8e8ec",
      "editorGutter.background": "#18181a",
      "editorLineNumber.foreground": "#5c5c66",
      "editorLineNumber.activeForeground": "#b8b8c4",
      "editor.lineHighlightBackground": "#ffffff0a",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#30d15830",
      "editor.inactiveSelectionBackground": "#ffffff14",
      "editor.selectionHighlightBackground": "#ffffff14",
      "editor.wordHighlightBackground": "#ffffff12",
      "editor.wordHighlightStrongBackground": "#30d15822",
      "editor.findMatchBackground": "#30d15848",
      "editor.findMatchHighlightBackground": "#30d15824",
      "editorCursor.foreground": "#30d158",
      "editorWhitespace.foreground": "#ffffff12",
      "editorIndentGuide.background1": "#ffffff0f",
      "editorIndentGuide.activeBackground1": "#ffffff26",
      "editorBracketMatch.background": "#30d15822",
      "editorBracketMatch.border": "#30d15866",
      "editorWidget.background": "#202023",
      "editorWidget.border": "#ffffff1a",
      "editorSuggestWidget.background": "#202023",
      "editorSuggestWidget.border": "#ffffff1a",
      "editorSuggestWidget.selectedBackground": "#ffffff14",
      "editorHoverWidget.background": "#202023",
      "editorHoverWidget.border": "#ffffff1a",
      "diffEditor.insertedTextBackground": "#30d15824",
      "diffEditor.insertedLineBackground": "#30d15814",
      "diffEditor.removedTextBackground": "#ff696128",
      "diffEditor.removedLineBackground": "#ff696116",
      "diffEditor.diagonalFill": "#ffffff0d",
      "diffEditor.unchangedRegionBackground": "#202024",
      "diffEditor.unchangedRegionForeground": "#8e8e98",
      "diffEditor.unchangedCodeBackground": "#ffffff05",
      "scrollbar.shadow": "#00000000",
      "scrollbarSlider.background": "#ffffff18",
      "scrollbarSlider.hoverBackground": "#ffffff2b",
      "scrollbarSlider.activeBackground": "#ffffff3a",
    },
  });

  monaco.editor.defineTheme(MOSHI_LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "82828e", fontStyle: "italic" },
      { token: "keyword", foreground: "7c3aed" },
      { token: "string", foreground: "15803d" },
      { token: "number", foreground: "c2410c" },
      { token: "type", foreground: "0a6fe0" },
    ],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#121214",
      "editorGutter.background": "#ffffff",
      "editorLineNumber.foreground": "#a0a0aa",
      "editorLineNumber.activeForeground": "#3c3c43",
      "editor.lineHighlightBackground": "#00000007",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#1f9d4726",
      "editor.inactiveSelectionBackground": "#00000010",
      "editor.selectionHighlightBackground": "#0000000e",
      "editor.wordHighlightBackground": "#0000000c",
      "editor.wordHighlightStrongBackground": "#1f9d471a",
      "editor.findMatchBackground": "#1f9d473a",
      "editor.findMatchHighlightBackground": "#1f9d471c",
      "editorCursor.foreground": "#1f9d47",
      "editorWhitespace.foreground": "#00000014",
      "editorIndentGuide.background1": "#00000010",
      "editorIndentGuide.activeBackground1": "#00000028",
      "editorBracketMatch.background": "#1f9d471e",
      "editorBracketMatch.border": "#1f9d4755",
      "editorWidget.background": "#f5f5f6",
      "editorWidget.border": "#00000018",
      "editorSuggestWidget.background": "#ffffff",
      "editorSuggestWidget.border": "#00000018",
      "editorSuggestWidget.selectedBackground": "#0000000d",
      "editorHoverWidget.background": "#ffffff",
      "editorHoverWidget.border": "#00000018",
      "diffEditor.insertedTextBackground": "#1f9d4722",
      "diffEditor.insertedLineBackground": "#1f9d4712",
      "diffEditor.removedTextBackground": "#d23a3022",
      "diffEditor.removedLineBackground": "#d23a3012",
      "diffEditor.diagonalFill": "#0000000b",
      "diffEditor.unchangedRegionBackground": "#f4f4f6",
      "diffEditor.unchangedRegionForeground": "#6e6e78",
      "diffEditor.unchangedCodeBackground": "#00000004",
      "scrollbar.shadow": "#00000000",
      "scrollbarSlider.background": "#00000016",
      "scrollbarSlider.hoverBackground": "#00000026",
      "scrollbarSlider.activeBackground": "#00000036",
    },
  });

  // Disable noisy semantic diagnostics for missing external node_modules across arbitrary repos
  const tsNs = monaco.typescript;
  if (tsNs?.typescriptDefaults) {
    tsNs.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });
    tsNs.typescriptDefaults.setCompilerOptions({
      target: tsNs.ScriptTarget.ESNext,
      module: tsNs.ModuleKind.ESNext,
      moduleResolution: tsNs.ModuleResolutionKind.NodeJs,
      jsx: tsNs.JsxEmit.ReactJSX,
      allowJs: true,
      allowNonTsExtensions: true,
      esModuleInterop: true,
    });
  }
  if (tsNs?.javascriptDefaults) {
    tsNs.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    });
    tsNs.javascriptDefaults.setCompilerOptions({
      target: tsNs.ScriptTarget.ESNext,
      module: tsNs.ModuleKind.ESNext,
      jsx: tsNs.JsxEmit.ReactJSX,
      allowJs: true,
      allowNonTsExtensions: true,
    });
  }
}

export function detectMonacoLanguage(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const fileName = (normalized.split("/").pop() ?? "").toLowerCase();

  if (fileName === "dockerfile" || fileName.startsWith("dockerfile.")) return "dockerfile";
  if (fileName === "makefile" || fileName === "gnumakefile") return "shell";
  if (fileName === ".env" || fileName.startsWith(".env.")) return "ini";

  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex < 0) return "plaintext";
  const ext = fileName.slice(dotIndex);

  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".py":
    case ".pyi":
      return "python";
    case ".rs":
      return "rust";
    case ".go":
      return "go";
    case ".json":
    case ".jsonc":
    case ".jsonl":
      return "json";
    case ".css":
      return "css";
    case ".scss":
      return "scss";
    case ".less":
      return "less";
    case ".html":
    case ".htm":
    case ".svg":
      return "html";
    case ".md":
    case ".mdx":
    case ".markdown":
      return "markdown";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".sh":
    case ".bash":
    case ".zsh":
      return "shell";
    case ".sql":
      return "sql";
    case ".java":
      return "java";
    case ".c":
    case ".h":
      return "c";
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".hpp":
    case ".hh":
    case ".hxx":
      return "cpp";
    case ".toml":
    case ".ini":
    case ".conf":
      return "ini";
    case ".xml":
    case ".plist":
      return "xml";
    default:
      return "plaintext";
  }
}

export function extractCodeOutline(content: string, language: string): OutlineSymbol[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/u);
  const symbols: OutlineSymbol[] = [];
  const maxLines = Math.min(lines.length, 6000);

  if (language === "markdown") {
    let inFence = false;
    for (let i = 0; i < maxLines; i += 1) {
      const line = lines[i];
      if (/^\s*```/u.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
      if (m) {
        symbols.push({
          name: m[2].trim(),
          kind: "heading",
          line: i + 1,
          detail: `H${m[1].length}`,
        });
      }
    }
    return symbols;
  }

  if (language === "json") {
    for (let i = 0; i < maxLines; i += 1) {
      const m = /^\s{0,2}"([^"]+)"\s*:/u.exec(lines[i]);
      if (m) {
        symbols.push({ name: m[1], kind: "variable", line: i + 1 });
      }
    }
    return symbols.slice(0, 200);
  }

  if (language === "css" || language === "scss" || language === "less") {
    for (let i = 0; i < maxLines; i += 1) {
      const line = lines[i];
      const m = /^(\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|@keyframes\s+[a-zA-Z0-9_-]+)\s*(?:,\s*.*)?\{/u.exec(
        line.trim(),
      );
      if (m) {
        symbols.push({ name: m[1], kind: "class", line: i + 1 });
      }
    }
    return symbols.slice(0, 250);
  }

  for (let i = 0; i < maxLines; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
      continue;
    }

    if (language === "python") {
      const cls = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(trimmed);
      if (cls) {
        symbols.push({ name: cls[1], kind: "class", line: i + 1 });
        continue;
      }
      const fn = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(trimmed);
      if (fn) {
        const isMethod = raw.startsWith(" ") || raw.startsWith("\t");
        symbols.push({ name: fn[1], kind: isMethod ? "method" : "function", line: i + 1 });
      }
      continue;
    }

    if (language === "go") {
      const fn = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\()/u.exec(trimmed);
      if (fn) {
        symbols.push({
          name: fn[1],
          kind: trimmed.startsWith("func (") ? "method" : "function",
          line: i + 1,
        });
        continue;
      }
      const tp = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/u.exec(trimmed);
      if (tp) {
        symbols.push({
          name: tp[1],
          kind: tp[2] === "interface" ? "interface" : "type",
          line: i + 1,
        });
      }
      continue;
    }

    if (language === "rust") {
      const fn = /^(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(trimmed);
      if (fn) {
        symbols.push({ name: fn[1], kind: "function", line: i + 1 });
        continue;
      }
      const st = /^(?:pub(?:\([^)]+\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(trimmed);
      if (st) {
        symbols.push({
          name: st[2],
          kind: st[1] === "trait" ? "interface" : st[1] === "type" ? "type" : "class",
          line: i + 1,
        });
        continue;
      }
      const imp = /^impl(?:<[^>]+>)?\s+([A-Za-z_][A-Za-z0-9_:<>,\s]*?)\s*\{/u.exec(trimmed);
      if (imp) {
        symbols.push({ name: `impl ${imp[1].trim()}`, kind: "class", line: i + 1 });
      }
      continue;
    }

    // TypeScript / JavaScript / Java / C / C++ / Shell fallback
    let m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(
      trimmed,
    );
    if (m) {
      symbols.push({ name: m[1], kind: "class", line: i + 1 });
      continue;
    }
    m = /^(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed);
    if (m) {
      symbols.push({ name: m[1], kind: "interface", line: i + 1 });
      continue;
    }
    m = /^(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*=/u.exec(trimmed);
    if (m) {
      symbols.push({ name: m[1], kind: "type", line: i + 1 });
      continue;
    }
    m = /^(?:export\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(trimmed);
    if (m) {
      symbols.push({ name: m[1], kind: "type", line: i + 1 });
      continue;
    }
    m = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\(/u.exec(
      trimmed,
    );
    if (m) {
      symbols.push({ name: m[1], kind: "function", line: i + 1 });
      continue;
    }
    m = /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>/u.exec(
      trimmed,
    );
    if (m) {
      symbols.push({ name: m[1], kind: "function", line: i + 1 });
      continue;
    }
    m = /^(?:public|private|protected|static|async|\s)+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/u.exec(
      raw,
    );
    if (
      m &&
      !/^(if|for|while|switch|catch|return|new|else|try|finally|constructor)$/u.test(m[1]) &&
      (raw.startsWith("  ") || raw.startsWith("\t"))
    ) {
      symbols.push({ name: m[1], kind: "method", line: i + 1 });
    }
  }

  return symbols.slice(0, 300);
}

export { monaco };
