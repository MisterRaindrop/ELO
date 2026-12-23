import React from "react";

interface BadgeSpec {
  text: string;
  color: string;
  bg: string;
}

function getFileBadge(fileName: string): BadgeSpec | null {
  const lower = fileName.toLowerCase();

  if (lower === "dockerfile" || lower.startsWith("dockerfile.") || lower === "docker-compose.yml" || lower === "docker-compose.yaml") {
    return { text: "DK", color: "#38bdf8", bg: "rgba(56, 189, 248, 0.16)" };
  }
  if (lower === ".gitignore" || lower === ".gitattributes" || lower === ".gitmodules") {
    return { text: "GI", color: "#f97316", bg: "rgba(249, 115, 22, 0.16)" };
  }
  if (lower === "package.json" || lower === "tsconfig.json") {
    return { text: "{}", color: "#f59e0b", bg: "rgba(245, 158, 11, 0.16)" };
  }
  if (lower === "makefile" || lower === "gnumakefile") {
    return { text: "MK", color: "#a3e635", bg: "rgba(163, 230, 53, 0.16)" };
  }
  if (lower === ".env" || lower.startsWith(".env.")) {
    return { text: "EN", color: "#eab308", bg: "rgba(234, 179, 8, 0.16)" };
  }

  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";

  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return { text: "TS", color: "#3b82f6", bg: "rgba(59, 130, 246, 0.16)" };
    case ".tsx":
      return { text: "TX", color: "#38bdf8", bg: "rgba(56, 189, 248, 0.16)" };
    case ".js":
    case ".mjs":
    case ".cjs":
      return { text: "JS", color: "#eab308", bg: "rgba(234, 179, 8, 0.16)" };
    case ".jsx":
      return { text: "JX", color: "#22d3ee", bg: "rgba(34, 211, 238, 0.16)" };
    case ".py":
    case ".pyi":
      return { text: "PY", color: "#60a5fa", bg: "rgba(96, 165, 250, 0.16)" };
    case ".go":
      return { text: "GO", color: "#06b6d4", bg: "rgba(6, 182, 212, 0.16)" };
    case ".rs":
      return { text: "RS", color: "#fb923c", bg: "rgba(251, 146, 60, 0.16)" };
    case ".c":
    case ".h":
      return { text: "C", color: "#60a5fa", bg: "rgba(96, 165, 250, 0.16)" };
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".hpp":
    case ".hh":
      return { text: "C+", color: "#818cf8", bg: "rgba(129, 140, 248, 0.16)" };
    case ".java":
      return { text: "JV", color: "#f87171", bg: "rgba(248, 113, 113, 0.16)" };
    case ".json":
    case ".jsonc":
    case ".jsonl":
      return { text: "{}", color: "#f59e0b", bg: "rgba(245, 158, 11, 0.16)" };
    case ".md":
    case ".mdx":
    case ".markdown":
      return { text: "MD", color: "#a78bfa", bg: "rgba(167, 139, 250, 0.16)" };
    case ".css":
      return { text: "CS", color: "#38bdf8", bg: "rgba(56, 189, 248, 0.16)" };
    case ".scss":
    case ".less":
      return { text: "SC", color: "#f472b6", bg: "rgba(244, 114, 182, 0.16)" };
    case ".html":
    case ".htm":
      return { text: "<>", color: "#fb923c", bg: "rgba(251, 146, 60, 0.16)" };
    case ".svg":
      return { text: "SV", color: "#fbbf24", bg: "rgba(251, 191, 36, 0.16)" };
    case ".yml":
    case ".yaml":
      return { text: "YM", color: "#f43f5e", bg: "rgba(244, 63, 94, 0.16)" };
    case ".sh":
    case ".bash":
    case ".zsh":
      return { text: "$_", color: "#4ade80", bg: "rgba(74, 222, 128, 0.16)" };
    case ".sql":
      return { text: "SQ", color: "#c084fc", bg: "rgba(192, 132, 252, 0.16)" };
    case ".toml":
    case ".ini":
    case ".conf":
      return { text: "CF", color: "#94a3b8", bg: "rgba(148, 163, 184, 0.16)" };
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
    case ".gif":
    case ".ico":
      return { text: "IM", color: "#34d399", bg: "rgba(52, 211, 153, 0.16)" };
    default:
      return null;
  }
}

export function FileTypeIcon({
  name,
  isDir,
  open,
}: {
  name: string;
  isDir?: boolean;
  open?: boolean;
}): React.JSX.Element {
  if (isDir) {
    return open ? (
      <svg className="monaco-code__ftype-svg monaco-code__ftype-svg--folder" viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.6l1.3 1.4h5.3A1.4 1.4 0 0 1 14 5.8v1.1H3.6L2 12.1V4.4Z"
          fill="currentColor"
          fillOpacity="0.22"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        <path
          d="M2.2 12.3 3.7 7h10.4l-1.2 5a1.2 1.2 0 0 1-1.2.9H3.1a1 1 0 0 1-.9-.6Z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.3"
        />
      </svg>
    ) : (
      <svg className="monaco-code__ftype-svg monaco-code__ftype-svg--folder" viewBox="0 0 16 16" aria-hidden="true">
        <path
          d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.7l1.3 1.5h5.2A1.4 1.4 0 0 1 14 5.9v5.7a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 11.6V4.4Z"
          fill="currentColor"
          fillOpacity="0.18"
          stroke="currentColor"
          strokeWidth="1.3"
        />
      </svg>
    );
  }

  const badge = getFileBadge(name);
  if (badge) {
    return (
      <span
        className="monaco-code__ftype-badge"
        style={{ color: badge.color, backgroundColor: badge.bg }}
        aria-hidden="true"
      >
        {badge.text}
      </span>
    );
  }

  return (
    <svg className="monaco-code__ftype-svg" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5V6h3.5" />
    </svg>
  );
}
