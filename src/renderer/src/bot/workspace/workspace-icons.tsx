import type { ReactNode } from "react";
import { AvatarContent, avatarStyle } from "../avatars";
import type { BotContact } from "./workspace-helpers";

export function BotAvatar({
  bot,
  size,
  fallback = "group",
  members,
}: {
  bot?: BotContact;
  size?: "small" | "large";
  fallback?: "group" | "bot";
  /** A group conversation: its Bots' avatars put together, up to four. */
  members?: readonly BotContact[];
}): React.JSX.Element {
  if (!bot && members?.length) return <GroupAvatar members={members} size={size} />;
  const kind = bot ? bot.avatarKind ?? "emoji" : "symbol";
  const className = `bot-avatar${size ? ` bot-avatar--${size}` : ""} bot-avatar--${kind}${bot ? "" : " bot-avatar--fallback"}`;
  return (
    <span className={className} style={bot ? avatarStyle(bot.id, bot.avatarColor) : undefined} aria-hidden="true">
      {bot
        ? <AvatarContent appearance={bot} name={bot.name} />
        : fallback === "group" ? <PeopleIcon /> : <ChatBubblesIcon />}
    </span>
  );
}

/**
 * A group's picture made of its Bots' own: one fills it, two overlap corner to corner, three or
 * four share it as tiles. More than four show the first four.
 */
export function GroupAvatar({ members, size }: { members: readonly BotContact[]; size?: "small" | "large" }): React.JSX.Element {
  if (members.length === 1) return <BotAvatar bot={members[0]} size={size} />;
  const shown = members.slice(0, 4);
  const layout = shown.length === 2 ? "pair" : shown.length === 3 ? "three" : "four";
  return (
    <span className={`bot-group-avatar bot-group-avatar--${layout}${size ? ` bot-group-avatar--${size}` : ""}`} aria-hidden="true">
      {shown.map((member) => (
        <span key={member.id} className={`bot-group-avatar__member bot-avatar--${member.avatarKind ?? "emoji"}`} style={avatarStyle(member.id, member.avatarColor)}>
          <AvatarContent appearance={member} name={member.name} />
        </span>
      ))}
    </span>
  );
}

function SymbolIcon({
  children,
  size = 16,
  strokeWidth = 1.7,
}: {
  children: ReactNode;
  size?: number;
  strokeWidth?: number | string;
}): React.JSX.Element {
  return (
    <svg
      className="bot-symbol"
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export function ComposeIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={17}>
      <path d="M11 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V13" />
      <path d="M17.6 3.6a1.9 1.9 0 0 1 2.8 2.8L12 14.8l-3.6.8.8-3.6 8.4-8.4Z" />
    </SymbolIcon>
  );
}

export function ChatBubblesIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M15 9.5A5.5 5.5 0 0 0 9.5 4h-1A5.5 5.5 0 0 0 3 9.5c0 1.4.5 2.6 1.3 3.6L3.6 16l3.2-1.1c.6.2 1.1.3 1.7.3h1" />
      <path d="M14.5 9.5h1A5.5 5.5 0 0 1 21 15c0 1.4-.5 2.6-1.3 3.6l.7 2.9-3.2-1.1c-.6.2-1.1.3-1.7.3h-1A5.5 5.5 0 0 1 9 15a5.5 5.5 0 0 1 5.5-5.5Z" />
    </SymbolIcon>
  );
}

export function TerminalIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="m7.5 9.5 2.5 2.5-2.5 2.5M12.5 14.5h4" />
    </SymbolIcon>
  );
}

export function CheckIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={13}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </SymbolIcon>
  );
}

export function GearIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={17}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.95 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.58 15 1.7 1.7 0 0 0 3 14H3v-4h.08A1.7 1.7 0 0 0 4.6 8.95a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.97 4.6 1.7 1.7 0 0 0 10 3.08V3h4v.08a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 20.92 10H21v4h-.08A1.7 1.7 0 0 0 19.4 15Z" />
    </SymbolIcon>
  );
}

export function EllipsisIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={18}>
      <circle cx="12" cy="12" r="9" />
      <path className="bot-symbol__fill" d="M8 12h.01M12 12h.01M16 12h.01" />
    </SymbolIcon>
  );
}

export function PencilIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={14}>
      <path d="M16.5 4.5a2.1 2.1 0 0 1 3 3L8.5 18.5 4 20l1.5-4.5 11-11Z" />
    </SymbolIcon>
  );
}

export function TrashIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={14}>
      <path d="M4 7h16M9 7V4.5h6V7m-9 0 1 13h10l1-13M10 11v5m4-5v5" />
    </SymbolIcon>
  );
}

export function InfoIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={13}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </SymbolIcon>
  );
}

export function PlusIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M12 5v14M5 12h14" />
    </SymbolIcon>
  );
}

export function SendIcon({ strokeWidth = 2.2 }: { strokeWidth?: number } = {}): React.JSX.Element {
  return (
    <SymbolIcon size={15} strokeWidth={strokeWidth}>
      <path d="M12 18.7V5.4M6.5 10.8 11.4 5.8Q12 5.2 12.6 5.8L17.5 10.8" />
    </SymbolIcon>
  );
}

export function StopIcon({ size = 18 }: { size?: number }): React.JSX.Element {
  return (
    <SymbolIcon size={size}>
      <rect x="4.5" y="4.5" width="15" height="15" rx="3.3" fill="currentColor" stroke="none" />
    </SymbolIcon>
  );
}

export function ApprovalIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={15}>
      <path d="M12 3.4C13.8 4.5 16 5 18 5.75Q19 6.1 19 7.1V11C19 15.45 16.15 18.7 12 20.5C7.85 18.7 5 15.45 5 11V7.1Q5 6.1 6 5.75C8 5 10.2 4.5 12 3.4ZM8.9 11.8l2 2 4.2-4.2" />
    </SymbolIcon>
  );
}

export function ChevronDownIcon({ strokeWidth = 1.95 }: { strokeWidth?: number } = {}): React.JSX.Element {
  return (
    <SymbolIcon size={12} strokeWidth={strokeWidth}>
      <path d="M6.8 9.65 11.35 14.15Q12 14.8 12.65 14.15L17.2 9.65" strokeWidth={strokeWidth} />
    </SymbolIcon>
  );
}

export function ChecklistIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="m4 6.5 1.5 1.5L8 5.5M4 12.5 5.5 14 8 11.5M4 18.5 5.5 20 8 17.5M11 7h9M11 13h9M11 19h9" />
    </SymbolIcon>
  );
}

export function ColumnsIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16M15 4v16" />
    </SymbolIcon>
  );
}

export function ServerIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <rect x="3.5" y="4" width="17" height="7" rx="2.2" />
      <rect x="3.5" y="13" width="17" height="7" rx="2.2" />
      <path d="M7.5 7.5h.01M7.5 16.5h.01M11 7.5h5M11 16.5h5" />
    </SymbolIcon>
  );
}

export function PaperclipIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="m20 11.5-7.6 7.6a5 5 0 0 1-7.1-7.1l8-8a3.4 3.4 0 0 1 4.8 4.8l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3" />
    </SymbolIcon>
  );
}

export function FolderIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </SymbolIcon>
  );
}

export function SearchIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={14}>
      <circle cx="10.5" cy="10.5" r="6" />
      <path d="m15 15 5 5" />
    </SymbolIcon>
  );
}

export function CloseIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={12}>
      <path d="M6 6l12 12M18 6 6 18" />
    </SymbolIcon>
  );
}

export function RemoveIcon(): React.JSX.Element {
  return (
    <SymbolIcon size={18}>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12h7" />
    </SymbolIcon>
  );
}

export function PeopleIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M15.5 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8" />
    </SymbolIcon>
  );
}

export function SparkFolderIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" strokeDasharray="3 2" />
    </SymbolIcon>
  );
}

export function RevealIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </SymbolIcon>
  );
}

export function BranchIcon(): React.JSX.Element {
  return (
    <SymbolIcon>
      <path d="M6 4v12M18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 8c0 5-6 4-12 8" />
    </SymbolIcon>
  );
}
