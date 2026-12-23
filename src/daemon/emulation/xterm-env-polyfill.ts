/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/xterm-env-polyfill.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
// Import before @xterm/headless: ELECTRON_RUN_AS_NODE lacks the window global its environment check expects.
if (globalThis.window === undefined) {
  ;(globalThis as Record<string, unknown>).window = globalThis
}
