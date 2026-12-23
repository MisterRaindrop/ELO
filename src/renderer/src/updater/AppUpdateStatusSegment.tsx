import type { Language } from "../../../shared/contracts";
import type { UpdateState } from "../../../shared/updater-contracts";
import "./updater.css";

export interface AppUpdateStatusSegmentProps {
  language: Language;
  state: UpdateState | null;
  onOpenDialog(): void;
}

const copy = {
  "zh-CN": {
    downloading: (percent: number) => `更新 ${percent}%`,
    ready: "更新就绪",
    pending: "退出时更新",
    paused: "更新已暂停",
    error: "更新失败",
  },
  en: {
    downloading: (percent: number) => `Update ${percent}%`,
    ready: "Update ready",
    pending: "Update on quit",
    paused: "Update paused",
    error: "Update failed",
  },
} as const;

export function AppUpdateStatusSegment({ language, state, onOpenDialog }: AppUpdateStatusSegmentProps): React.JSX.Element | null {
  if (!state) return null;
  const t = copy[language];
  let label: string;
  switch (state.phase) {
    case "downloading":
      label = t.downloading(Math.round(state.progress?.percent ?? 0));
      break;
    case "downloaded":
      label = state.installOnQuitPending ? t.pending : t.ready;
      break;
    case "paused":
      label = t.paused;
      break;
    case "error":
      if (state.errorStage === "install" || (!state.manualCheck && state.errorStage !== "download")) return null;
      label = t.error;
      break;
    default:
      return null;
  }
  return (
    <button
      type="button"
      className={`status-bar__item app-update-status app-update-status--${state.phase}`}
      onClick={onOpenDialog}
    >
      {label}
    </button>
  );
}
