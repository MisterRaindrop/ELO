export const statsChannels = {
  statsGet: "stats:get",
  statsScan: "stats:scan",
  statsProviderSet: "stats:provider-set",
} as const;

export const statsInvokeChannels: readonly string[] = Object.values(statsChannels);
