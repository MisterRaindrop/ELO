/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/endpoint/publication/testing/daemon-endpoint-reachability-test-harness.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
// Probe reachability: stopped daemons deliberately leave socket entries behind.
import { probeSocketConnect } from '../daemon-endpoint-probe'

const ENDPOINT_UNREACHABLE_TIMEOUT_MS = 2_000
const ENDPOINT_POLL_MS = 20

export async function waitForEndpointUnreachable(socketPath: string): Promise<boolean> {
  const deadline = Date.now() + ENDPOINT_UNREACHABLE_TIMEOUT_MS
  while ((await probeSocketConnect(socketPath)) === 'connected') {
    if (Date.now() >= deadline) {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, ENDPOINT_POLL_MS))
  }
  return true
}
