import { resolveSettingsPage, type SettingsPage } from "./settings-catalog";

const storageKey = "moshi-hub.settings-page";
export function readSettingsPage(): SettingsPage {
  try { return resolveSettingsPage(localStorage.getItem(storageKey)) ?? "appearance"; }
  catch { return "appearance"; }
}
export function persistSettingsPage(page: SettingsPage): void {
  try { localStorage.setItem(storageKey, page); } catch { /* Settings remain usable without storage. */ }
}
