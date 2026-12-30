// SF Symbols–style line icons shared by the workbench and dialogs.
function Symbol({ children, size }: { children: React.ReactNode; size: number }): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export function CloseSymbol({ size = 12 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M6 6l12 12M18 6 6 18" /></Symbol>;
}

export function RefreshSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" /></Symbol>;
}

export function ChevronSymbol({ expanded, size = 12 }: { expanded: boolean; size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d={expanded ? "m7 10 5 5 5-5" : "m10 7 5 5-5 5"} /></Symbol>;
}

export function CheckSymbol({ size = 12 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="m5 12.5 4.5 4.5L19 7.5" /></Symbol>;
}

export function PlusSymbol({ size = 13 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M12 5v14M5 12h14" /></Symbol>;
}

export function TerminalSymbol({ size = 26 }: { size?: number }): React.JSX.Element {
  return (
    <Symbol size={size}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="m7.5 9.5 2.5 2.5-2.5 2.5M12.5 14.5h4" />
    </Symbol>
  );
}

export function BackSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="m14.5 6-6 6 6 6" /></Symbol>;
}

export function ForwardSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="m9.5 6 6 6-6 6" /></Symbol>;
}

export function UploadSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M12 15V4.5M7.5 9 12 4.5 16.5 9M5 14.5v3A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5v-3" /></Symbol>;
}

export function DownloadSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M12 4.5V15M7.5 10.5 12 15l4.5-4.5M5 14.5v3A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5v-3" /></Symbol>;
}

export function TrashSymbol({ size = 13 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2L17.5 7M10.2 10.5v5.5M13.8 10.5v5.5" /></Symbol>;
}

export function LinkArrowSymbol({ size = 11 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M8 16 16 8M9.5 8H16v6.5" /></Symbol>;
}

export function DocumentSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5Z" /><path d="M13.5 3.5v5h5" /></Symbol>;
}

export function ImageSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><rect x="3.5" y="5" width="17" height="14" rx="2.5" /><path d="m3.5 16 4.5-4.5 4 4 2.5-2.5 6 6M15.5 9.5h.01" /></Symbol>;
}

export function ReturnSymbol({ size = 14 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M19 5.5v6a2.5 2.5 0 0 1-2.5 2.5H6M10 9.5 5.5 14l4.5 4.5" /></Symbol>;
}

export function BranchSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return (
    <Symbol size={size}>
      <circle cx="7" cy="5.5" r="2" />
      <circle cx="7" cy="18.5" r="2" />
      <circle cx="17" cy="8.5" r="2" />
      <path d="M7 7.5v9M17 10.5c0 4.2-4.6 3.6-10 6" />
    </Symbol>
  );
}

export function DiffSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M12 4.5v7M8.5 8h7M8.5 17.5h7" /></Symbol>;
}

export function CommitSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><circle cx="12" cy="12" r="3.5" /><path d="M3.5 12h5M15.5 12h5" /></Symbol>;
}

export function MarkdownSymbol({ size = 15 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><rect x="3" y="6" width="18" height="12" rx="2.5" /><path d="M6.5 15V9l2.5 3 2.5-3v6M15.5 9v6M13.5 13l2 2 2-2" /></Symbol>;
}
