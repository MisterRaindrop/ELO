// Line icons for the settings page, drawn like the workbench's SF Symbols–style set.
import type { ReactNode } from "react";

function Icon({ children, size = 16 }: { children: ReactNode; size?: number }): React.JSX.Element {
  return (
    <svg className="settings-icon" aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none"
      stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

const paths = {
  workspace: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M13 9v11" /></>,
  accounts: <><path d="M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7.5" r="3.5" /><path d="M22 20v-2a4 4 0 0 0-3-3.85" /><path d="M16 4.15a3.5 3.5 0 0 1 0 6.7" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" /></>,
  nodes: <><circle cx="6" cy="12" r="2.5" /><circle cx="17.5" cy="5.5" r="2.5" /><circle cx="17.5" cy="18.5" r="2.5" /><path d="m8.2 10.8 7.1-4M8.2 13.2l7.1 4" /></>,
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4.5l-3 15" />,
  folderMinus: <><path d="M3 7.5a2 2 0 0 1 2-2h4.2l2 2.5H19a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M9 13.5h6" /></>,
  spark: <path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z" />,
  cpu: <><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9.5 9.5h5v5h-5zM9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" /></>,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" /></>,
  gauge: <><path d="M4 18a8 8 0 1 1 16 0" /><path d="m12 14 4-4.5" /></>,
  spec: <><path d="M6 3.5h9l3.5 3.5v13.5H6z" /><path d="M9 11h6.5M9 14.5h6.5M9 18h4" /></>,
  calendar: <><path d="M16 4.5H5.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H11" /><path d="M3.5 9.5h15M8 3v3.5M14 3v3.5" /><circle cx="17" cy="17" r="4" /><path d="M17 15.2V17l1.2 1" /></>,
  terminal: <><rect x="3" y="4.5" width="18" height="15" rx="3" /><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" /></>,
  book: <><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5z" /><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /></>,
  puzzle: <path d="M9 4h3a2 2 0 1 1 4 0h3v5a2 2 0 1 1 0 4v6h-5a2 2 0 1 0-4 0H5v-5a2 2 0 1 0 0-4V4z" />,
  palette: <><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.2-1-1.6-1-2.6 0-1 .8-1.7 1.8-1.7h2.2a3.7 3.7 0 0 0 3.7-3.7C20.5 7 16.7 3.5 12 3.5z" /><circle cx="7.8" cy="11" r="1.2" fill="currentColor" stroke="none" /><circle cx="10.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="7.8" r="1.2" fill="currentColor" stroke="none" /></>,
  sidebar: <><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M9 4.5v15" /></>,
  chat: <><path d="M6.5 4.5h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H11l-4.5 3.5v-3.5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z" /><path d="M8.5 9.5h7M8.5 12.5h4.5" /></>,
  bell: <><path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></>,
  keyboard: <><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></>,
  plug: <path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4" />,
  link: <><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2" /></>,
  phone: <><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></>,
  globe: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5z" /></>,
  trash: <path d="M4.5 7h15M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4.5h6V7" />,
  back: <path d="M19 12H5m6-6-6 6 6 6" />,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></>,
  sync: <><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" /><path d="M20 20v-4h-4" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  more: <><circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" /></>,
  edit: <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z" />,
  pulse: <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />,
  download: <path d="M12 4v11m-5-5 5 5 5-5M5 20h14" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  chart: <path d="M4 20h16M7 16.5V11M12 16.5V5.5M17 16.5v-8" />,
  merge: <><circle cx="6.5" cy="6" r="2" /><circle cx="6.5" cy="18" r="2" /><circle cx="17.5" cy="18" r="2" /><path d="M6.5 8v8M17.5 16V9.5a3 3 0 0 0-3-3H11m2-2.5-2.5 2.5L13 9" /></>,
  coins: <><ellipse cx="9.5" cy="7" rx="5.5" ry="2.5" /><path d="M4 7v4c0 1.4 2.5 2.5 5.5 2.5S15 12.4 15 11V7" /><path d="M9 16.4c.8.4 2 .6 3.5.6 3 0 5.5-1.1 5.5-2.5v-4c0-.9-1-1.7-2.6-2.1M18 14.5v3.5c0 1.4-2.5 2.5-5.5 2.5-1.4 0-2.7-.2-3.6-.6" /></>,
  database: <><ellipse cx="12" cy="6" rx="7" ry="2.5" /><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5" /></>,
  bot: <><rect x="4.5" y="7.5" width="15" height="11.5" rx="3" /><path d="M12 3.5v4M9.5 13h.01M14.5 13h.01M9.5 16h5M2.5 12v2.5M21.5 12v2.5" /></>,
} as const;

export type SettingsIconName = keyof typeof paths;

export function SettingsIcon({ name, size }: { name: SettingsIconName; size?: number }): React.JSX.Element {
  return <Icon size={size}>{paths[name]}</Icon>;
}
