// The daemon's diagnostic log (Orca: observability/daemon-file-log.ts). One JSON line per event,
// appended to a private file next to the socket; logging never throws into the caller.
import { appendFileSync, renameSync, statSync } from 'node:fs'

export type DaemonLog = {
  log(event: string, details?: Record<string, unknown>): void
}

const MAX_LOG_BYTES = 2 * 1024 * 1024

export function createNoopDaemonLog(): DaemonLog {
  return { log() {} }
}

export function createFileDaemonLog(path: string): DaemonLog {
  return {
    log(event, details) {
      try {
        try {
          if (statSync(path).size > MAX_LOG_BYTES) {
            renameSync(path, `${path}.1`)
          }
        } catch {
          // No file yet.
        }
        appendFileSync(
          path,
          `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...details })}\n`,
          { mode: 0o600 }
        )
      } catch {
        // A full disk or a removed directory must not take the daemon down.
      }
    }
  }
}
