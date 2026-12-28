import { useId } from "react";
import { terminalAgent } from "../../../shared/agent-catalog";
import { renderAgentBrandIcon } from "./agent-brand-icons";

/**
 * The app frame's line icons (sidebar, title bar, status bar), drawn on a 24-unit grid with the
 * stroke of the text around them. Each is decorative: the control carrying it has the name.
 */
function Icon({ size = 16, children, className }: { size?: number; children: React.ReactNode; className?: string }): React.JSX.Element {
  return (
    <svg
      className={`shell-icon${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

type IconProps = { size?: number; className?: string };

export const SearchIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></Icon>;
export const ListIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" /></Icon>;
export const CalendarClockIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M16 4.5H5.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H11" /><path d="M3.5 9.5h15M8 3v3.5M14 3v3.5" /><circle cx="17" cy="17" r="4" /><path d="M17 15.2V17l1.2 1" /></Icon>;
export const PhoneIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></Icon>;
export const BookIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5z" /><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /></Icon>;
export const CollapseAllIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="m8 4 4 4 4-4M8 20l4-4 4 4" /></Icon>;
export const BellIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></Icon>;
export const InboxIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M3.5 13h4.8l1.7 2.5h4l1.7-2.5h4.8" />
    <path d="M6.2 5.5h11.6a1.6 1.6 0 0 1 1.45.93L20.5 13v4.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V13l1.25-6.57A1.6 1.6 0 0 1 6.2 5.5z" />
  </Icon>
);
export const SlidersIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></Icon>;
/** Three-row sliders icon for the unified Inbox settings/options button. */
export const InboxSlidersIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <line x1="4" y1="6" x2="20" y2="6" />
    <circle cx="9" cy="6" r="1.9" fill="currentColor" />
    <line x1="4" y1="12" x2="20" y2="12" />
    <circle cx="15" cy="12" r="1.9" fill="currentColor" />
    <line x1="4" y1="18" x2="20" y2="18" />
    <circle cx="10" cy="18" r="1.9" fill="currentColor" />
  </Icon>
);
export const FolderPlusIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" /><path d="M12 11v5M9.5 13.5h5" /></Icon>;
export const FolderOffIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9.5 5.5 11.5 7.7h7a2 2 0 0 1 2 2V17a2 2 0 0 1-.4 1.2" /><path d="M16.5 19H5.5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 1.6-1.95" /><path d="M3 3l18 18" /></Icon>;
export const CloudIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6.5 18.5a4.5 4.5 0 0 1-.7-8.95 6.5 6.5 0 0 1 12.7.95 4 4 0 0 1-.5 8z" /></Icon>;
/** A plain folder. `open` makes it a disclosure cue: open tips the front forward, closed shows the line under its tab. */
export const FolderIcon = ({ open, ...props }: IconProps & { open?: boolean }): React.JSX.Element => {
  if (open !== undefined) return open ? <FolderOpenIcon {...props} /> : <FolderClosedIcon {...props} />;
  return <Icon {...props}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" /></Icon>;
};
/** A folded sidebar folder: the folder with the line under its tab. */
export const FolderClosedIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" /><path d="M3.5 10.5h17" /></Icon>;
/** An open sidebar folder: its front tipped forward. */
export const FolderOpenIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M3.5 16.5v-9a2 2 0 0 1 2-2h4l2 2.2h6a2 2 0 0 1 2 2V11" /><path d="M3.5 17.2 6 12.2a1.8 1.8 0 0 1 1.6-1h12.4a1.2 1.2 0 0 1 1.1 1.6l-2 5a2 2 0 0 1-1.9 1.2H5.4a1.9 1.9 0 0 1-1.9-1.8z" /></Icon>;
/** This Mac, at the head of its sessions in the sidebar. */
export const LaptopIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="4" y="5" width="16" height="11" rx="2" /><path d="M2 19h20" /></Icon>;
/** A remote machine, at the head of its sessions in the sidebar. */
export const ServerIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="4" y="4" width="16" height="7" rx="2" /><rect x="4" y="13" width="16" height="7" rx="2" /><path d="M8 7.5h.01M8 16.5h.01" /></Icon>;
export const PlusIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M12 5v14M5 12h14" /></Icon>;
export const PlugIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4" /></Icon>;
export const HomeIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M4 11.5 12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z" /></Icon>;
export const MoreIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="6" cy="12" r="1.1" /><circle cx="12" cy="12" r="1.1" /><circle cx="18" cy="12" r="1.1" /></Icon>;
export const MoreVerticalIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="5.5" r="1.35" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.35" fill="currentColor" stroke="none" />
    <circle cx="12" cy="18.5" r="1.35" fill="currentColor" stroke="none" />
  </Icon>
);
export const ChevronIcon = ({ open, ...props }: IconProps & { open?: boolean }): React.JSX.Element => <Icon {...props}><path d={open ? "m6 9 6 6 6-6" : "m9 6 6 6-6 6"} /></Icon>;
export const GearIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></Icon>;
export const HelpIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="12" cy="12" r="8.5" /><path d="M9.6 9.5a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.1-2.4 3.6M12 17h.01" /></Icon>;
export const TargetIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="1.6" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" /></Icon>;
export const BoardIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6 4.5v11M12 4.5v15M18 4.5v8" /></Icon>;
export const WorktreeBoardIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><circle cx="6" cy="5.5" r="2.2" /><circle cx="6" cy="18.5" r="2.2" /><circle cx="18" cy="7.5" r="2.2" /><path d="M6 7.7v8.6M18 9.7c0 5-6 4-11 7.6" /></Icon>;
export const KeyboardIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></Icon>;
export const CommandIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9 6.5a2.5 2.5 0 1 0-2.5 2.5h11A2.5 2.5 0 1 0 15 6.5v11a2.5 2.5 0 1 0 2.5-2.5h-11A2.5 2.5 0 1 0 9 17.5z" /></Icon>;
export const SyncIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" /><path d="M20 20v-4h-4" /></Icon>;
export const WarnIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M12 4 21 19.5H3z" /><path d="M12 10v4.5M12 17h.01" /></Icon>;
export const DatabaseIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><ellipse cx="12" cy="6" rx="7" ry="2.8" /><path d="M5 6v12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8" /></Icon>;
export const ChatIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6.5 4.5h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H11l-4.5 3.5v-3.5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z" /><path d="M8.5 9.5h7M8.5 12.5h4.5" /></Icon>;
export const TerminalIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="3" y="4.5" width="18" height="15" rx="3" /><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" /></Icon>;
export const SplitIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M12 4.5v15" /></Icon>;
export const SplitDownIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M3.5 12h17" /></Icon>;
export const PanelLeftIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9 4.5v15" /></Icon>;
export const PanelRightIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M15 4.5v15" /></Icon>;
export const PanelRightFilledIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <path d="M14.5 4.5H18a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5h-3.5z" fill="currentColor" stroke="none" />
  </Icon>
);
export const CornersExpandIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M4.5 9V6.5a2 2 0 0 1 2-2H9" />
    <path d="M15 4.5h2.5a2 2 0 0 1 2 2V9" />
    <path d="M19.5 15v2.5a2 2 0 0 1-2 2H15" />
    <path d="M9 19.5H6.5a2 2 0 0 1-2-2V15" />
  </Icon>
);
export const CornersRestoreIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M9 4.5V7a2 2 0 0 1-2 2H4.5" />
    <path d="M19.5 9H17a2 2 0 0 1-2-2V4.5" />
    <path d="M15 19.5V17a2 2 0 0 1 2-2h2.5" />
    <path d="M4.5 15H7a2 2 0 0 1 2 2v2.5" />
  </Icon>
);
export const CloseIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6 6l12 12M18 6 6 18" /></Icon>;
export const LinkIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></Icon>;
export const ChartIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></Icon>;
export const PuzzleIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9 4h3a2 2 0 1 1 4 0h3v5a2 2 0 1 1 0 4v6h-5a2 2 0 1 0-4 0H5v-5a2 2 0 1 0 0-4V4z" /></Icon>;
export const ArrowUpDownIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="m7 15 3 3 3-3M10 18V6M17 9l-3-3-3 3M14 6v12" /></Icon>;

/** Official ELO orbital ring brand emblem (matches build/icon.svg). */
export function EloBrandIcon({ size = 20, className }: IconProps): React.JSX.Element {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bgId = `elo-bg-${uid}`;
  const glowId = `elo-glow-${uid}`;
  const outerId = `elo-outer-${uid}`;
  const innerId = `elo-inner-${uid}`;
  const clipId = `elo-clip-${uid}`;
  return (
    <svg
      className={`shell-icon elo-brand-icon${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      viewBox="0 0 1024 1024"
      width={size}
      height={size}
      fill="none"
    >
      <defs>
        <linearGradient id={bgId} x1="0.12" y1="0" x2="0.88" y2="1">
          <stop offset="0%" stopColor="#17192E" />
          <stop offset="52%" stopColor="#0B0C18" />
          <stop offset="100%" stopColor="#05060C" />
        </linearGradient>
        <radialGradient id={glowId} cx="0.48" cy="0.46" r="0.50">
          <stop offset="0%" stopColor="#7B61FF" stopOpacity="0.34" />
          <stop offset="55%" stopColor="#2CD8F5" stopOpacity="0.11" />
          <stop offset="100%" stopColor="#05060C" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={outerId} x1="0.12" y1="0.10" x2="0.88" y2="0.90">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="28%" stopColor="#BFB5FF" />
          <stop offset="65%" stopColor="#6B5BFF" />
          <stop offset="100%" stopColor="#28D7F5" />
        </linearGradient>
        <linearGradient id={innerId} x1="0.86" y1="0.12" x2="0.14" y2="0.88">
          <stop offset="0%" stopColor="#74F6FF" />
          <stop offset="48%" stopColor="#567BFF" />
          <stop offset="100%" stopColor="#3A2CA6" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d="M512 198 A314 314 0 1 1 511.9 198 Z M512 362 A150 150 0 1 0 512.1 362 Z" fillRule="evenodd" />
        </clipPath>
      </defs>
      <rect x="44" y="44" width="936" height="936" rx="224" fill={`url(#${bgId})`} />
      <rect x="44" y="44" width="936" height="936" rx="224" fill={`url(#${glowId})`} />
      <g clipPath={`url(#${clipId})`}>
        <circle cx="512" cy="512" r="318" fill={`url(#${outerId})`} />
        <circle cx="564" cy="552" r="274" fill={`url(#${innerId})`} opacity="0.68" />
        <line x1="168" y1="814" x2="856" y2="210" stroke="#080912" strokeWidth="44" />
      </g>
    </svg>
  );
}

/** v6 ① Egg Companion icon for Bot navigation & Floating Companion entry. */
export const BotCompanionIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M12 3.8C8.3 3.8 5.8 8.2 5.8 13.2c0 3.9 2.6 6.8 6.2 6.8s6.2-2.9 6.2-6.8c0-5-2.5-9.4-6.2-9.4Z" />
    <line x1="10" y1="12" x2="10" y2="14" />
    <line x1="14" y1="12" x2="14" y2="14" />
  </Icon>
);

/** Compass-dial icon for Autopilot personalized autonomous tasks. */
export const AutopilotIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="m15.6 8.4-2.1 5.2-5.1 2.1 2.1-5.2 5.1-2.1Z" />
  </Icon>
);

/** Clean speech bubble for Chat mode pill & terminal->chat in-place flip. */
export const ChatModeIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
  </Icon>
);

/** Code angle brackets for Work mode pill. */
export const WorkModeIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <polyline points="16 18 22 12 16 6" />
    <polyline points="8 6 2 12 8 18" />
  </Icon>
);

/** Minimalist `>_` prompt glyph for chat->terminal in-place flip. */
export const TerminalPromptIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" y1="19" x2="20" y2="19" />
  </Icon>
);

/** Speech bubble with message stroke for floating Chat toggle (⌘;). */
export const FloatingChatIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    <line x1="9" y1="10" x2="15" y2="10" />
  </Icon>
);

/** Five-bar waveform glyph for desktop Voice Companion toggle (⌘⇧Space). */
export const VoiceWaveIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M4.5 10v4M8.5 7v10M12.5 4.5v15M16.5 7.5v9M20.5 10.5v3" />
  </Icon>
);

/** Concentric ring with core diamond for desktop floating voice orb toggle. */
export const FloatingOrbIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="8" />
    <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />
  </Icon>
);

export const HistoryBackIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}><polyline points="15 18 9 12 15 6" /></Icon>
);

export const HistoryForwardIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}><polyline points="9 18 15 12 9 6" /></Icon>
);

export const ArrowUpIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <line x1="12" y1="19" x2="12" y2="5" />
    <polyline points="6 11 12 5 18 11" />
  </Icon>
);

export const ExpandIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <polyline points="15 3 21 3 21 9" />
    <polyline points="9 21 3 21 3 15" />
    <line x1="21" y1="3" x2="14" y2="10" />
    <line x1="3" y1="21" x2="10" y2="14" />
  </Icon>
);

export const GripDotsIcon = ({ size = 12, className }: IconProps): React.JSX.Element => (
  <svg
    className={`shell-icon${className ? ` ${className}` : ""}`}
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="currentColor"
  >
    <circle cx="5" cy="4" r="1.2" />
    <circle cx="11" cy="4" r="1.2" />
    <circle cx="5" cy="8" r="1.2" />
    <circle cx="11" cy="8" r="1.2" />
    <circle cx="5" cy="12" r="1.2" />
    <circle cx="11" cy="12" r="1.2" />
  </svg>
);

export const PaperPlaneIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="m22 2-7 20-4-9-9-4Z" />
    <path d="M22 2 11 13" />
  </Icon>
);

export const SmileCircleIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="9" />
    <path d="M9.5 10v1.5M14.5 10v1.5M9.5 15c1.2 1 3.8 1 5 0" />
  </Icon>
);

export const UserCircleIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="9.5" r="2.8" />
    <path d="M7 18.2c1.2-2.2 3-3.2 5-3.2s3.8 1 5 3.2" />
  </Icon>
);

export const LifebuoyIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="3.5" />
    <line x1="5.6" y1="5.6" x2="9.5" y2="9.5" />
    <line x1="14.5" y1="14.5" x2="18.4" y2="18.4" />
    <line x1="18.4" y1="5.6" x2="14.5" y2="9.5" />
    <line x1="9.5" y1="14.5" x2="5.6" y2="18.4" />
  </Icon>
);

export const LogOutIcon = (props: IconProps): React.JSX.Element => (
  <Icon {...props}>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <polyline points="16 17 21 12 16 7" />
    <line x1="21" y1="12" x2="9" y2="12" />
  </Icon>
);

/** A plugin entry's icon, by the manifest's icon name; a book unless it names another. */
export function PluginEntryIcon({ icon, size }: { icon?: string; size?: number }): React.JSX.Element {
  if (icon === "list") return <ListIcon size={size} />;
  if (icon === "chart") return <ChartIcon size={size} />;
  if (icon === "puzzle") return <PuzzleIcon size={size} />;
  return <BookIcon size={size} />;
}

/**
 * The small icon naming what runs in a session: Orca's official brand SVG/PNG icons for Claude,
 * Codex, Gemini, Grok, Copilot, OpenCode, Antigravity, Cursor, and all other catalog Agents, or a
 * plain terminal mark.
 */
export function AgentGlyph({ agent, size = "sm", showTitle = true }: { agent: "claude" | "codex" | "agy" | "terminal" | (string & {}); size?: "sm" | "md" | "lg"; showTitle?: boolean }): React.JSX.Element {
  const px = size === "lg" ? 26 : size === "md" ? 18 : 14;
  const resolved = agent === "agy" ? "antigravity" : agent;
  if (resolved === "claude" || resolved === "codex") {
    return (
      <span className={`agent-glyph agent-glyph--${resolved} agent-glyph--brand agent-glyph--${size}`} aria-hidden="true" title={showTitle ? terminalAgent(resolved)?.label : undefined}>
        {renderAgentBrandIcon(resolved, px)}
      </span>
    );
  }
  if (resolved === "antigravity" || resolved === "cursor") {
    const spec = terminalAgent(resolved);
    return (
      <span className={`agent-glyph agent-glyph--${resolved} agent-glyph--brand agent-glyph--${size}`} aria-hidden="true" title={showTitle ? spec?.label : undefined}>
        {renderAgentBrandIcon(resolved, px)}
      </span>
    );
  }
  const other = terminalAgent(resolved);
  if (other) {
    const variant = agent === "gemini" ? " agent-glyph--gemini" : "";
    const brand = renderAgentBrandIcon(agent, px);
    return (
      <span
        className={`agent-glyph agent-glyph--agent${variant}${brand ? " agent-glyph--brand" : ""} agent-glyph--${size}`}
        aria-hidden="true"
        title={showTitle ? other.label : undefined}
      >
        {brand ?? <span className="agent-glyph__letters">{other.glyph}</span>}
      </span>
    );
  }
  return (
    <span className={`agent-glyph agent-glyph--terminal agent-glyph--${size}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4.5" width="18" height="15" rx="3" /><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" />
      </svg>
    </span>
  );
}
