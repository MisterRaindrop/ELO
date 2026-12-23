import type { Language } from "../../../shared/contracts";

export function RuntimeProfileBadge({ profile, language }: { profile?: string; language: Language }): React.JSX.Element | null {
  if (!profile || profile === "moshi-hub") return null;
  return <span className="settings-chip settings-chip--blue settings-profile-badge">
    {language === "en" ? "Dev build" : "测试版"} · {profile}
  </span>;
}
