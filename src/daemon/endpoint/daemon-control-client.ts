// A control connection to a daemon: hello with its token, then NDJSON requests. The hook's tool
// (moshi-pane) uses it to reach the daemon of its terminal, and a daemon about to restore
// terminals uses it to ask the other daemons which terminals they run (terminal-census.ts).
import { connect } from 'node:net'
import { connectVerifiedWindowsPipe, windowsRustBridgeFromEnvironment } from '../../main/daemon/windows-daemon-host'
import { isLocalRustDaemonTokenPath } from '../daemon-paths'
import { PROTOCOL_VERSION } from '../protocol/daemon-protocol'
import { ensureDaemonSocketDir, isDaemonNamedPipe } from './daemon-socket-endpoint-path'

export type Request = (type: string, payload: unknown) => Promise<unknown>

export type OpenControlOptions = {
  clientId?: string
  /** Give up (and close the socket) when the hello is not answered by then. */
  timeoutMs?: number
  tokenPath?: string
}

/** A control connection to the daemon: hello with the token, then NDJSON requests. */
export async function openControl(
  socketPath: string,
  token: string,
  { clientId = `moshi-pane-${process.pid}`, timeoutMs, tokenPath }: OpenControlOptions = {}
): Promise<{ request: Request; close: () => void }> {
  // Trust relocated Unix directories, and hold the same Windows handle used for SID verification.
  ensureDaemonSocketDir(socketPath)
  const verify = isDaemonNamedPipe(socketPath) && tokenPath !== undefined && isLocalRustDaemonTokenPath(tokenPath)
  const socket = verify
    ? await connectVerifiedWindowsPipe(windowsRustBridgeFromEnvironment(), socketPath, timeoutMs ?? 5_000)
    : connect(socketPath)
  return new Promise((resolve, reject) => {
    let buffer = ''
    let greeted = false
    let next = 0
    const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    const fail = (error: Error): void => {
      clearTimeout(timer)
      reject(error)
      for (const waiter of pending.values()) waiter.reject(error)
      pending.clear()
    }
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            fail(new Error('daemon did not answer the hello'))
            socket.destroy()
          }, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('error', fail)
    socket.on('close', () => fail(new Error('daemon connection closed')))
    const sendHello = (): void => {
      socket.write(
        `${JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION, token, clientId, role: 'control' })}\n`
      )
    }
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message: { type?: string; ok?: boolean; id?: string; payload?: unknown; error?: string }
        try {
          message = JSON.parse(line) as typeof message
        } catch {
          continue
        }
        if (!greeted) {
          greeted = true
          clearTimeout(timer)
          if (message.type !== 'hello' || message.ok !== true) {
            fail(new Error(message.error ?? 'hello refused'))
            socket.destroy()
            return
          }
          resolve({
            request: (type, payload) =>
              new Promise((resolveRequest, rejectRequest) => {
                const id = `p${(next += 1)}`
                pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
                socket.write(`${JSON.stringify({ id, type, payload })}\n`)
              }),
            close: () => socket.destroy()
          })
          continue
        }
        const waiter = message.id ? pending.get(message.id) : undefined
        if (waiter && message.id) {
          pending.delete(message.id)
          if (message.ok) waiter.resolve(message.payload)
          else waiter.reject(new Error(message.error ?? 'request failed'))
        }
      }
    })
    if (verify) sendHello()
    else socket.once('connect', sendHello)
  })
}
