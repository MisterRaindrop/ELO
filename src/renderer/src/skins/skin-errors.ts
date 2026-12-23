import type { Language } from "../../../shared/contracts";

export function skinErrorMessage(reason: unknown, language: Language): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  // The renderer only submits allowlisted effects. An older Electron main
  // process can survive renderer HMR and reject an otherwise valid selection.
  // Do not reinterpret validation errors from imported user-supplied packages.
  if (/Error invoking remote method ['"]skin:apply['"]: Error: Unsupported theme effect(?:$|\n)/.test(message)) {
    return language === "zh-CN"
      ? "后台尚未载入新版动效，当前选择未保存。请先保存终端中的工作，再完全退出并重新启动 ELO V4 后重试；仅刷新界面无效。"
      : "The app backend has not loaded the new effects; your selection was not saved. Save your terminal work, then fully quit and restart ELO V4. Reloading the interface alone is not enough.";
  }
  if (/Error invoking remote method ['"]skin:(?:apply|import)['"]: Error: Unsupported theme (?:field|package version)/.test(message)) {
    return language === "zh-CN"
      ? "后台尚未载入新版动图支持，本次修改未保存。请保存终端工作后完全退出并重新启动 ELO V4；刷新界面不会更新后台。"
      : "The backend has not loaded animated-skin support; nothing was saved. Save your terminal work, then fully quit and restart ELO V4.";
  }
  return message;
}
