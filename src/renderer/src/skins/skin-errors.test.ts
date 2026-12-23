import { expect, it } from "vitest";
import { skinErrorMessage } from "./skin-errors";

const oldBackend = "Error invoking remote method 'skin:apply': Error: Unsupported theme effect";
it("explains a stale main process in both languages without suggesting a renderer-only reload", () => {
  expect(skinErrorMessage(new Error(oldBackend), "zh-CN")).toContain("完全退出并重新启动");
  expect(skinErrorMessage(oldBackend, "en")).toContain("fully quit and restart");
});
it.each([
  "Unsupported theme effect",
  "Error invoking remote method 'skin:import': Error: Unsupported theme effect",
  "Error invoking remote method 'skin:apply': Error: disk unavailable",
  "Cannot read theme library; the original file has been preserved",
])("does not mislabel an invalid package or an unrelated failure: %s", (message) => {
  expect(skinErrorMessage(new Error(message), "zh-CN")).toBe(message);
});
