// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Color palette and inline SVG icon catalog for customizable workspace board status columns.
import type { Language } from "../../../shared/contracts";
import {
  DEFAULT_STATUS_VISUALS,
  DEFAULT_WORKSPACE_STATUS_COLOR_ID,
  DEFAULT_WORKSPACE_STATUS_ICON_ID,
  type WorkspaceStatus,
  type WorkspaceStatusColorId,
  type WorkspaceStatusDefinition,
  type WorkspaceStatusIconId,
} from "../../../shared/worktrees";

export interface WorkspaceStatusColorOption {
  id: WorkspaceStatusColorId;
  label: string;
  labelZh: string;
  /** CSS hex / var accent color used for icon tint, swatch, and top lane border. */
  accent: string;
  /** Subtle tinted background for status lanes. */
  laneTint: string;
}

export const WORKSPACE_STATUS_COLOR_OPTIONS: readonly WorkspaceStatusColorOption[] = [
  { id: "neutral", label: "Neutral", labelZh: "中性灰", accent: "#8c8c96", laneTint: "rgba(140, 140, 150, 0.03)" },
  { id: "conductor-progress", label: "Progress Gold", labelZh: "进行金", accent: "#d4a300", laneTint: "rgba(212, 163, 0, 0.045)" },
  { id: "conductor-review", label: "Review Green", labelZh: "评审绿", accent: "#16a34a", laneTint: "rgba(22, 163, 74, 0.045)" },
  { id: "conductor-done", label: "Done Taupe", labelZh: "完成暖棕", accent: "#c7a594", laneTint: "rgba(199, 165, 148, 0.045)" },
  { id: "blue", label: "Blue", labelZh: "蓝色", accent: "#3b82f6", laneTint: "rgba(59, 130, 246, 0.045)" },
  { id: "sky", label: "Sky", labelZh: "天蓝", accent: "#0ea5e9", laneTint: "rgba(14, 165, 233, 0.045)" },
  { id: "violet", label: "Violet", labelZh: "紫罗兰", accent: "#8b5cf6", laneTint: "rgba(139, 92, 246, 0.045)" },
  { id: "amber", label: "Amber", labelZh: "琥珀", accent: "#f59e0b", laneTint: "rgba(245, 158, 11, 0.045)" },
  { id: "emerald", label: "Emerald", labelZh: "翡翠绿", accent: "#10b981", laneTint: "rgba(16, 185, 129, 0.045)" },
  { id: "rose", label: "Rose", labelZh: "玫瑰红", accent: "#f43f5e", laneTint: "rgba(244, 63, 94, 0.045)" },
  { id: "zinc", label: "Zinc", labelZh: "石墨灰", accent: "#71717a", laneTint: "rgba(113, 113, 122, 0.04)" },
];

export interface WorkspaceStatusIconOption {
  id: WorkspaceStatusIconId;
  label: string;
  labelZh: string;
}

export const WORKSPACE_STATUS_ICON_OPTIONS: readonly WorkspaceStatusIconOption[] = [
  { id: "circle", label: "Circle", labelZh: "圆圈" },
  { id: "conductor-progress", label: "In progress", labelZh: "进行中" },
  { id: "conductor-review", label: "In review", labelZh: "评审中" },
  { id: "conductor-done", label: "Done", labelZh: "已完成" },
  { id: "circle-dot", label: "Dot", labelZh: "圆点" },
  { id: "circle-progress", label: "Progress", labelZh: "进度" },
  { id: "circle-dashed", label: "Dashed", labelZh: "虚线圆" },
  { id: "circle-ellipsis", label: "Pending", labelZh: "等待中" },
  { id: "git-pull-request", label: "Pull request", labelZh: "合并请求" },
  { id: "timer", label: "Timer", labelZh: "计时" },
  { id: "flag", label: "Flag", labelZh: "标记" },
  { id: "circle-alert", label: "Alert", labelZh: "警示" },
  { id: "circle-pause", label: "Paused", labelZh: "暂停" },
  { id: "circle-play", label: "Play", labelZh: "运行" },
  { id: "circle-check", label: "Check", labelZh: "勾号" },
  { id: "ban", label: "Blocked", labelZh: "阻塞" },
];

export function WorkspaceStatusIcon({
  iconId,
  size = 14,
  className,
  style,
}: {
  iconId?: WorkspaceStatusIconId | string;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}): React.JSX.Element {
  const base = {
    className: className ? `wb-status-icon ${className}` : "wb-status-icon",
    "aria-hidden": true as const,
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    style,
  };
  switch (iconId) {
    case "circle":
      return <svg {...base}><circle cx="12" cy="12" r="9" /></svg>;
    case "conductor-progress":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case "conductor-review":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="m9 12.2 2 2 4-4.2" />
        </svg>
      );
    case "conductor-done":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" fill="currentColor" stroke="none" />
          <path d="m8.8 12.3 2.2 2.2 4.4-4.6" stroke="var(--elo-bg, #18181b)" strokeWidth="2.2" />
        </svg>
      );
    case "circle-progress":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" strokeOpacity="0.35" />
          <path d="M12 3a9 9 0 0 1 9 9" />
        </svg>
      );
    case "circle-dashed":
      return <svg {...base}><circle cx="12" cy="12" r="9" strokeDasharray="3.5 3.5" /></svg>;
    case "circle-ellipsis":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <circle cx="8.5" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15.5" cy="12" r="1.1" fill="currentColor" stroke="none" />
        </svg>
      );
    case "git-pull-request":
      return (
        <svg {...base}>
          <circle cx="6" cy="6" r="2.5" />
          <circle cx="18" cy="18" r="2.5" />
          <path d="M13 6h3a2 2 0 0 1 2 2v7.5" />
          <path d="M6 8.5v10" />
        </svg>
      );
    case "timer":
      return (
        <svg {...base}>
          <path d="M10 2h4" />
          <circle cx="12" cy="13.5" r="7.5" />
          <path d="M12 13.5 15 10.5" />
        </svg>
      );
    case "flag":
      return (
        <svg {...base}>
          <path d="M5 21V4" />
          <path d="M5 5h11l-2 4.5 2 4.5H5" />
        </svg>
      );
    case "circle-alert":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4.5M12 16h.01" />
        </svg>
      );
    case "circle-pause":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="M10 9v6M14 9v6" />
        </svg>
      );
    case "circle-play":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <polygon points="10 8.5 16 12 10 15.5 10 8.5" fill="currentColor" stroke="none" />
        </svg>
      );
    case "circle-check":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "ban":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <path d="m5.6 5.6 12.8 12.8" />
        </svg>
      );
    case "circle-dot":
    default:
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

export function getWorkspaceStatusVisual(
  status: WorkspaceStatus | WorkspaceStatusDefinition,
): {
  color: WorkspaceStatusColorOption;
  iconId: WorkspaceStatusIconId;
} {
  const statusId = typeof status === "string" ? status : status.id;
  const colorId = (typeof status === "string" ? undefined : status.color)
    ?? DEFAULT_STATUS_VISUALS[statusId]?.color
    ?? DEFAULT_WORKSPACE_STATUS_COLOR_ID;
  const iconId = (typeof status === "string" ? undefined : status.icon)
    ?? DEFAULT_STATUS_VISUALS[statusId]?.icon
    ?? DEFAULT_WORKSPACE_STATUS_ICON_ID;
  const color = WORKSPACE_STATUS_COLOR_OPTIONS.find((option) => option.id === colorId)
    ?? WORKSPACE_STATUS_COLOR_OPTIONS[0]!;
  return { color, iconId };
}

export function formatWorkspaceStatusColorLabel(option: WorkspaceStatusColorOption, language: Language): string {
  return language === "zh-CN" ? option.labelZh : option.label;
}

export function formatWorkspaceStatusIconLabel(option: WorkspaceStatusIconOption, language: Language): string {
  return language === "zh-CN" ? option.labelZh : option.label;
}
