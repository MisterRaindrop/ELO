import type { NewSessionEffort } from "../../shared/contracts";

export type AcpConfigOption = { id: string; category?: string; currentValue?: string; options?: AcpConfigOptionValue[] };
export type AcpConfigOptionValue = { value: string; name?: string; group?: string };
const KNOWN_EFFORTS = new Set<string>(["auto", "low", "medium", "high", "xhigh", "max"]);

export function normalizeEffortToken(value: string | undefined): (NewSessionEffort | "auto") | undefined {
  if (!value) return undefined;
  const lower = value.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  if (lower === "auto" || lower === "default" || lower === "none") return "auto";
  if (lower === "minimal" || lower === "low") return "low";
  if (lower === "medium" || lower === "med" || lower === "normal") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "extrahigh" || lower === "veryhigh") return "xhigh";
  if (lower === "max" || lower === "maximum") return "max";
  return KNOWN_EFFORTS.has(lower) ? (lower as NewSessionEffort | "auto") : undefined;
}

function flattenConfigOptionValues(rawOptions: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(rawOptions)) return [];
  const result: AcpConfigOptionValue[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.value === "string") {
      result.push({
        value: rec.value,
        ...(typeof rec.name === "string" ? { name: rec.name } : {}),
      });
    } else if (Array.isArray(rec.options)) {
      const group = typeof rec.name === "string" ? rec.name : typeof rec.group === "string" ? rec.group : undefined;
      for (const nested of rec.options) {
        if (!nested || typeof nested !== "object") continue;
        const nrec = nested as Record<string, unknown>;
        if (typeof nrec.value === "string") {
          result.push({
            value: nrec.value,
            ...(typeof nrec.name === "string" ? { name: nrec.name } : {}),
            ...(group ? { group } : {}),
          });
        }
      }
    }
  }
  return result;
}

export function isModelConfigOption(opt: AcpConfigOption): boolean {
  return opt.category === "model" || opt.id === "model";
}

export function isEffortConfigOption(opt: AcpConfigOption): boolean {
  return opt.category === "thought_level"
    || opt.category === "effort"
    || opt.category === "thinking"
    || /^(?:thinking[-_]?level|thought[-_]?level|reasoning[-_]?effort|effort)$/iu.test(opt.id);
}

export function parseAcpOptions(rawConfigOptions: unknown): AcpConfigOption[] {
  if (!Array.isArray(rawConfigOptions)) return [];
  return rawConfigOptions
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"))
    .map((item) => ({
      id: item.id as string,
      ...(typeof item.category === "string" ? { category: item.category } : {}),
      ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
      ...(Array.isArray(item.options) ? { options: flattenConfigOptionValues(item.options) } : {}),
    }));
}

export function matchAcpEffort(option: AcpConfigOption, effort: NewSessionEffort): string | undefined {
  return option.options?.find((entry) => entry.value === effort)?.value
    ?? option.options?.find((entry) => normalizeEffortToken(entry.value) === effort)?.value;
}
