// The Moshi daemon's process entry, built on its own into daemon-entry.js (vite.daemon.config.ts)
// and run as plain Node: by Electron's binary with ELECTRON_RUN_AS_NODE=1, or by node on a
// remote host. No Electron import may reach this bundle.
import { runDaemon } from './daemon-main'
import { runMcpStdio } from './mcp-stdio'

// Keep a single deployable daemon-entry.js. runDaemon loads node-pty only when called.
const isMcpStdio = process.argv[2] === 'mcp-stdio'
const command = isMcpStdio ? runMcpStdio(process.argv.slice(3)) : runDaemon(process.argv.slice(2))
command.catch((error: unknown) => {
  const label = isMcpStdio ? 'moshi-mcp-stdio' : 'moshi-daemon'
  process.stderr.write(`[${label}] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  if (isMcpStdio) process.exitCode = 1
  else process.exit(1)
})
