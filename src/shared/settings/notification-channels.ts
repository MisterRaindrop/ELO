export const notificationChannels = {
  notificationShow: "notification:show",
} as const;

export const notificationInvokeChannels: readonly string[] = Object.values(notificationChannels);
