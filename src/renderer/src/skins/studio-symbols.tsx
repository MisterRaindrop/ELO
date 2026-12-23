/* SF Symbols-style glyphs used by the theme studio chrome. */
function Symbol({ size, children }: { size: number; children: React.ReactNode }): React.JSX.Element {
  return (
    <svg className="studio-symbol" aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}>
      {children}
    </svg>
  );
}

export function PlaySymbol({ size = 12 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M8 5.5v13l10.5-6.5Z" /></Symbol>;
}

export function PauseSymbol({ size = 12 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="M8.5 5.5v13M15.5 5.5v13" /></Symbol>;
}

export function SparklesSymbol({ size = 20 }: { size?: number }): React.JSX.Element {
  return (
    <Symbol size={size}>
      <path d="M10 3.5 11.6 8.4 16.5 10l-4.9 1.6L10 16.5l-1.6-4.9L3.5 10l4.9-1.6Z" />
      <path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" />
    </Symbol>
  );
}

export function ChevronForwardSymbol({ size = 13 }: { size?: number }): React.JSX.Element {
  return <Symbol size={size}><path d="m9 5.5 6.5 6.5L9 18.5" /></Symbol>;
}
