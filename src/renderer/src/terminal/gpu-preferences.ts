// The preferences shell must not import xterm/WebGL just to set the initial budget.
// The GPU manager registers once when the first terminal (including previews) loads.
type GpuControls = Pick<typeof import("./terminal-gpu"), "setGpuBudgetMode" | "dropAllGpuRenderers">;
let controls: GpuControls | undefined;
let budget: Parameters<GpuControls["setGpuBudgetMode"]>[0] = "standard";

export function registerGpuControls(manager: GpuControls) {
  controls = manager;
  manager.setGpuBudgetMode(budget);
}

export function setGpuBudgetMode(mode: typeof budget) {
  budget = mode;
  controls?.setGpuBudgetMode(mode);
}

export function dropAllGpuRenderers() {
  controls?.dropAllGpuRenderers();
}
