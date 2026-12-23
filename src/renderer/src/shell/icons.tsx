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
export const FolderIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" /></Icon>;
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
export const CloseIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M6 6l12 12M18 6 6 18" /></Icon>;
export const LinkIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></Icon>;
export const ChartIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></Icon>;
export const PuzzleIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="M9 4h3a2 2 0 1 1 4 0h3v5a2 2 0 1 1 0 4v6h-5a2 2 0 1 0-4 0H5v-5a2 2 0 1 0 0-4V4z" /></Icon>;
export const ArrowUpDownIcon = (props: IconProps): React.JSX.Element => <Icon {...props}><path d="m7 15 3 3 3-3M10 18V6M17 9l-3-3-3 3M14 6v12" /></Icon>;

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
export function AgentGlyph({ agent, size = "sm", showTitle = true }: { agent: "claude" | "codex" | "agy" | "terminal" | (string & {}); size?: "sm" | "md"; showTitle?: boolean }): React.JSX.Element {
  const px = size === "md" ? 18 : 14;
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
