export function formatRelativeTime(input?: number | string | null): string {
  if (input === null || input === undefined || input === "") return "—";
  const ms =
    typeof input === "number"
      ? input > 1e12
        ? input
        : input * 1000
      : Date.parse(input);
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatCountdown(expiresAt: string | number, nowMs = Date.now()): string {
  const targetMs = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(targetMs)) return "—";
  const remainingSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const min = Math.floor(remainingSec / 60);
  const sec = remainingSec % 60;
  return `${min}:${sec.toString().padStart(2, "0")}`;
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(2)}B`;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

export function formatUsd(amount?: number | null): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
  if (amount < 0.01 && amount > 0) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

export function stripRefPrefix(branch?: string | null): string {
  if (!branch) return "detached";
  return branch.replace(/^refs\/heads\//, "");
}

export function formatRepoName(commonDir: string): string {
  const cleaned = commonDir.replace(/\/+$/, "").replace(/\/\.git$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] || commonDir;
}

export function normalizeStateTone(
  state?: string,
): "running" | "waiting" | "completed" | "failed" | "idle" {
  switch ((state || "").toLowerCase()) {
    case "running":
    case "working":
    case "active":
      return "running";
    case "waiting":
    case "waiting_approval":
    case "waiting_user":
    case "pending":
      return "waiting";
    case "completed":
    case "done":
      return "completed";
    case "failed":
    case "error":
    case "interrupted":
      return "failed";
    default:
      return "idle";
  }
}
