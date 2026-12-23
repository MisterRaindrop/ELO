import type { Language } from "../../../shared/contracts";
import type { ReactNode } from "react";
import type { Draft } from "./core-settings-draft";

export interface CoreSettingsPageProps {
  language?: Language;
  draft: Draft;
  set<K extends keyof Draft>(key: K, value: Draft[K]): void;
  statusLine: ReactNode;
}
