/** 对话搜索's icon (the sidebar, the palette): a clock going back, as Orca's History. Decorative. */
export function HistoryIcon({ size = 16 }: { size?: number }): React.JSX.Element {
  return (
    <svg className="shell-icon" aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5" /><path d="M3.5 4v4.5H8" /><path d="M12 7.5V12l3 2" />
    </svg>
  );
}
