import { expect, it, vi } from "vitest";
import { dropAllGpuRenderers, registerGpuControls, setGpuBudgetMode } from "./gpu-preferences";

it("applies the preselected GPU budget on the first terminal and forwards subsequent resets", () => {
  setGpuBudgetMode("performance");
  dropAllGpuRenderers();
  const controls = { setGpuBudgetMode: vi.fn(), dropAllGpuRenderers: vi.fn() };
  registerGpuControls(controls);
  expect(controls.setGpuBudgetMode).toHaveBeenCalledWith("performance");
  expect(controls.dropAllGpuRenderers).not.toHaveBeenCalled();
  setGpuBudgetMode("standard");
  expect(controls.setGpuBudgetMode).toHaveBeenLastCalledWith("standard");
  dropAllGpuRenderers();
  expect(controls.dropAllGpuRenderers).toHaveBeenCalledTimes(1);
});
