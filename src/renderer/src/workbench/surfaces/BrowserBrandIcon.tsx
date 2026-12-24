import type { ExternalBrowserFamily } from "../../../../shared/browser-cookies/types";

interface BrowserBrandIconProps {
  family: ExternalBrowserFamily | string;
  size?: number;
  className?: string;
}

const BRAND_COLORS: Record<string, { bg: string; fg: string; glyph: string }> = {
  chrome: { bg: "#1a73e8", fg: "#ffffff", glyph: "C" },
  edge: { bg: "#0078d4", fg: "#ffffff", glyph: "E" },
  arc: { bg: "#5b5ef7", fg: "#ffffff", glyph: "A" },
  brave: { bg: "#fb542b", fg: "#ffffff", glyph: "B" },
  chromium: { bg: "#4587f3", fg: "#ffffff", glyph: "Cr" },
  vivaldi: { bg: "#ef3939", fg: "#ffffff", glyph: "V" },
  comet: { bg: "#20808d", fg: "#ffffff", glyph: "Co" },
  helium: { bg: "#64748b", fg: "#ffffff", glyph: "He" },
  firefox: { bg: "#ff7139", fg: "#ffffff", glyph: "F" },
};

export function BrowserBrandIcon({
  family,
  size = 18,
  className = "",
}: BrowserBrandIconProps): React.JSX.Element {
  if (family === "chrome") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-hidden="true"
        className={`browser-brand-icon ${className}`.trim()}
      >
        <circle cx="12" cy="12" r="10.5" fill="#1a73e8" />
        <path d="M12 1.5A10.5 10.5 0 0 1 21.1 6.75H12a5.25 5.25 0 0 0-4.55 2.62L3.55 2.6A10.45 10.45 0 0 1 12 1.5Z" fill="#ea4335" />
        <path d="M21.1 6.75A10.5 10.5 0 0 1 12 22.5l4.55-7.88A5.25 5.25 0 0 0 12 6.75h9.1Z" fill="#fbbc04" />
        <path d="M12 22.5A10.5 10.5 0 0 1 3.55 2.6l3.9 6.77A5.25 5.25 0 0 0 16.55 14.62L12 22.5Z" fill="#34a853" />
        <circle cx="12" cy="12" r="4.2" fill="#ffffff" />
        <circle cx="12" cy="12" r="3.1" fill="#1a73e8" />
      </svg>
    );
  }

  if (family === "firefox") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        aria-hidden="true"
        className={`browser-brand-icon ${className}`.trim()}
      >
        <circle cx="12" cy="12" r="10.5" fill="#ff7139" />
        <circle cx="13" cy="13" r="5.5" fill="#7542e5" />
        <path d="M7 7.5c2.5-3 7.5-3.2 10.5-.5-2.6-.2-4.6 1-5.2 2.8 1.5-.3 3.2.4 4.1 1.7-1.7 3.8-6.6 5.2-10.1 2.7C4.2 12.6 4.7 9.6 7 7.5Z" fill="#ffbd4f" />
      </svg>
    );
  }

  const brand = BRAND_COLORS[family] ?? { bg: "#52525b", fg: "#ffffff", glyph: "?" };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`browser-brand-icon ${className}`.trim()}
    >
      <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill={brand.bg} />
      <text
        x="12"
        y="15.5"
        textAnchor="middle"
        fill={brand.fg}
        fontSize={brand.glyph.length > 1 ? "9.5" : "12"}
        fontWeight="700"
        fontFamily="-apple-system, BlinkMacSystemFont, sans-serif"
      >
        {brand.glyph}
      </text>
    </svg>
  );
}
