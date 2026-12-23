import type { Language } from "../../../shared/contracts";
import type { DisplaySettings } from "../display-settings";

export interface DisplayPageProps {
  language: Language;
  value: DisplaySettings;
  onChange(value: DisplaySettings): void;
}
