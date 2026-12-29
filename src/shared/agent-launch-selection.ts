import { terminalAgent, type TerminalAgentId } from "./agent-catalog";
import type { BrainModelOption } from "./bot-contracts";
import { NEW_SESSION_EFFORTS, type NewSessionEffort } from "./contracts";

export type KnownEffort = NewSessionEffort;
export type EffortInput = KnownEffort | "auto";

export function fixedEffortForModel(agent: TerminalAgentId, model?: string): KnownEffort | "none" | undefined {
  if (agent === "antigravity" && model) {
    if (/orchestrator/iu.test(model)) return "none";
    return NEW_SESSION_EFFORTS.find((level) => model.length > level.length + 1 && model.endsWith(`-${level}`));
  }
  return terminalAgent(agent)?.efforts?.length ? undefined : "none";
}

type ModelOption = Pick<BrainModelOption, "id" | "variants"> & { provider: string };

export function findModelOption<T extends ModelOption>(
  options: readonly T[], provider: string, model: string | undefined,
): { option: T; embeddedEffort?: KnownEffort } | undefined {
  if (model === undefined) return undefined;
  const exact = options.find((option) => option.provider === provider && option.id === model);
  if (exact) return { option: exact };
  for (const option of options) {
    if (option.provider !== provider) continue;
    const embeddedEffort = NEW_SESSION_EFFORTS.find((level) => option.variants?.[level] === model);
    if (embeddedEffort) return { option, embeddedEffort };
  }
  return undefined;
}

export interface LaunchSelectionInput {
  model?: string;
  effort?: EffortInput | "";
  option?: Pick<BrainModelOption, "id" | "variants" | "supportedEfforts">;
  configuredArgs?: readonly string[];
  mode?: "normalize" | "strict";
}

type Notice = { code: string; message: string };
export type LaunchSelectionResult =
  | { ok: true; model?: string; effort?: KnownEffort; canonicalModel?: string; canonicalEffort?: KnownEffort; notices: Notice[] }
  | { ok: false; code: string; error: string };

function configuredSelection(agent: TerminalAgentId, args: readonly string[]) {
  const spec = terminalAgent(agent);
  let model: string | undefined;
  let effort: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    const separator = arg.indexOf("=");
    const flag = separator < 0 ? arg : arg.slice(0, separator);
    const config = agent === "codex" && (flag === "-c" || flag === "--config");
    const modelFlag = flag === "--model" || flag === "-m" || flag === spec.modelFlag;
    const effortFlag = flag === "--effort" || flag === spec.effortFlag;
    if (!config && !modelFlag && !effortFlag) continue;
    const value = separator >= 0 ? arg.slice(separator + 1) : args[index + 1] ?? "";
    if (separator < 0 && value && !value.startsWith("-")) index++;
    if (modelFlag) model = value;
    if (effortFlag) effort = value;
    if (config) {
      const [key, setting] = value.split("=", 2);
      if (key.trim() === "model_reasoning_effort") effort = setting ?? "";
      if (key.trim() === "model") model = setting ?? "";
    }
  }
  return { model, effort };
}

export function resolveLaunchSelection(agent: TerminalAgentId, input: LaunchSelectionInput): LaunchSelectionResult {
  const notices: Notice[] = [];
  const configured = configuredSelection(agent, input.configuredArgs ?? []);
  let model = input.model || undefined;
  let effort = input.effort && input.effort !== "auto" ? input.effort : undefined;
  if (configured.model !== undefined && model) {
    notices.push({ code: "MODEL_ALREADY_CONFIGURED", message: "启动参数已指定模型" });
    model = undefined;
  }
  if (configured.effort !== undefined && effort) {
    notices.push({ code: "EFFORT_ALREADY_CONFIGURED", message: "启动参数已指定思考深度" });
    effort = undefined;
  }

  const effectiveModel = configured.model ?? model;
  const option = input.option;
  const variant = agent === "antigravity" && effectiveModel && option?.variants
    ? NEW_SESSION_EFFORTS.find((level) => option.variants?.[level] === effectiveModel)
    : undefined;
  const fixed = fixedEffortForModel(agent, effectiveModel) ?? variant;
  let canonicalModel = effectiveModel || undefined;
  let canonicalEffort = effort;
  if (fixed && fixed !== "none") {
    canonicalModel = variant ? option?.id : effectiveModel?.slice(0, -fixed.length - 1);
    canonicalEffort = fixed;
    if (effort && effort !== fixed) {
      const error = "模型已指定不同的思考深度";
      if (input.mode === "strict") return { ok: false, code: "MODEL_EFFORT_CONFLICT", error };
      notices.push({ code: "LEGACY_VARIANT_PRECEDENCE", message: error });
    }
    effort = undefined;
  } else if (effort) {
    const unsupported = fixed === "none" || (effectiveModel && option?.id === effectiveModel && !option.supportedEfforts.includes(effort));
    if (unsupported) {
      const error = `${terminalAgent(agent).label} 不能在启动时设这个思考深度`;
      if (input.mode === "strict") return { ok: false, code: "EFFORT_UNSUPPORTED_FOR_MODEL", error };
      notices.push({ code: "EFFORT_UNSUPPORTED_FOR_MODEL", message: error });
      effort = canonicalEffort = undefined;
    } else if (agent === "antigravity" && model && option?.id === model && option.variants?.[effort]) {
      model = option.variants[effort];
      effort = undefined;
    }
  }
  // An explicit CLI effort takes priority over injecting a conflicting fixed model.
  if (configured.effort !== undefined && model && agent === "antigravity" && fixed && configured.effort !== fixed) {
    notices.push({ code: "EFFORT_ALREADY_CONFIGURED", message: "启动参数已指定思考深度，跳过固定档位模型" });
    model = canonicalModel = canonicalEffort = undefined;
  }
  return { ok: true, model, effort, canonicalModel, canonicalEffort, notices };
}
