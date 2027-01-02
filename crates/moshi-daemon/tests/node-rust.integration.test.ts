import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'vite'
import { createRequire } from 'node:module'
import headless from '@xterm/headless'
import { TerminalHost } from '../../../src/daemon/server/terminal-host'
import { HistoryStore } from '../../../src/daemon/history/history-store'
import { HistoryReader } from '../../../src/daemon/history/history-reader'
import { createNoopDaemonLog } from '../../../src/daemon/shared/daemon-log'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalSnapshot } from '../../../src/daemon/protocol/terminal-snapshot'
import { snapshotText } from '../../../src/main/terminal/daemon-pty'
import { DaemonClient } from '../../../src/main/daemon/daemon-client'
import { DaemonManager, type DaemonEndpointSource } from '../../../src/main/daemon/daemon-manager'
import { daemonEndpointPaths } from '../../../src/daemon/daemon-paths'
import { hookRegistryPath } from '../../../src/daemon/daemon-hook-registry'
import { openControl } from '../../../src/daemon/endpoint/daemon-control-client'
import { HOOK_SCRIPT } from '../../../src/main/hooks/hook-script'
import type { DaemonIdentity } from '../../../src/daemon/protocol/daemon-protocol'

const repo = new URL('../../../', import.meta.url)
const configuredBin = process.env.MOSHI_RUST_DAEMON_BIN
const cargoError = spawnSync('cargo', ['--version'], {
  cwd: repo, stdio: 'ignore'
}).error
const cargoMissing = !!cargoError && 'code' in cargoError && cargoError.code === 'ENOENT'
const exec = promisify(execFile)
const commandOutput = (program: string, args: string[], env: NodeJS.ProcessEnv, input: string) =>
  new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    const child = execFile(program, args, { env, timeout: 5_000 }, (error, stdout) => {
      if (error && typeof error.code !== 'number') reject(error)
      else resolve({ code: error?.code as number ?? 0, stdout })
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })

type Ready = DaemonIdentity & { socketPath: string; tokenPath: string; engine?: string }
type Instance = { proc: ChildProcess; ready: Ready; exited: Promise<[number | null, NodeJS.Signals | null]> }

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
  let value: T
  const deadline = Date.now() + 6_000
  do {
    value = await read()
    if (done(value)) return value
    await delay(25)
  } while (Date.now() < deadline)
  throw new Error(`Condition timed out, last value: ${JSON.stringify(value)}`)
}

async function verifyModes(alternate: boolean, snapshot: TerminalSnapshot) {
  const xterm = new headless.Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true })
  let response = ''
  xterm.onData((data) => { response += data })
  try {
    await new Promise<void>((done) => xterm.write('\x1bc' + snapshotText(snapshot) + '\x1b[?25$pX', done))
    expect(response).toContain('\x1b[?25;2$y')
    expect(xterm.modes).toMatchObject({ insertMode: true, applicationKeypadMode: true, sendFocusMode: true })
    expect(xterm.buffer.active.type).toBe(alternate ? 'alternate' : 'normal')
    expect(xterm.buffer.active.getLine(0)?.translateToString(true)).toBe('XAB')
  } finally { xterm.dispose() }
}

describe.skipIf(process.platform === 'win32' || (!configuredBin && cargoMissing))('Node and Rust daemon v1 interoperability', { timeout: 30_000 }, () => {
  let rust: string
  let tempTarget: string | undefined
  let root: string
  let home: string
  let runtime: string
  let tempPrefix: string
  let processes: ChildProcess[]
  let clients: DaemonClient[]
  let managers: DaemonManager[]

  beforeAll(async () => {
    if (configuredBin) {
      rust = resolve(configuredBin)
      return
    }
    const configuredTarget = process.env.CARGO_TARGET_DIR
    const target = configuredTarget ? resolve(configuredTarget) : await mkdtemp(join(tmpdir(), 'moshi-rust-target-'))
    if (!configuredTarget) tempTarget = target
    const { stdout } = await exec('cargo', [
      'build', '--locked', '-p', 'moshi-daemon', '--bin', 'moshi-daemon',
      '--target-dir', target, '--message-format=json-render-diagnostics'
    ], { cwd: repo, timeout: 290_000, maxBuffer: 16 * 1024 * 1024 })
    for (const line of stdout.trimEnd().split('\n')) {
      const artifact = JSON.parse(line)
      if (artifact.reason === 'compiler-artifact' && artifact.target.name === 'moshi-daemon' && artifact.executable) {
        rust = artifact.executable
        return
      }
    }
    throw new Error('Cargo did not report the moshi-daemon executable')
  }, 300_000)

  afterAll(async () => {
    if (tempTarget) await rm(tempTarget, { recursive: true, force: true })
  })

  beforeEach(async () => {
    root = await mkdtemp('/tmp/moshi-wp12-')
    home = join(root, 'home')
    // Keep even the shortened socket directory inside the disposable sandbox.
    tempPrefix = join(root, 'tmp')
    runtime = join(root, 'runtime')
    processes = []
    clients = []
    managers = []
    await Promise.all([mkdir(home), mkdir(tempPrefix)])
  })

  afterEach(async () => {
    for (const manager of managers) manager.stop()
    for (const client of clients) client.disconnect()
    await Promise.all(processes.map(async (proc) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      const exited = once(proc, 'exit')
      proc.kill()
      const escalation = setTimeout(() => proc.kill('SIGKILL'), 6_000)
      try { await exited } finally { clearTimeout(escalation) }
    }))
    await rm(root, { recursive: true, force: true })
  })

  async function start(engine: 'node' | 'rust', version: string, extra: string[] = []): Promise<Instance> {
    const proc = spawn(engine === 'rust' ? rust : process.execPath, [
      engine === 'rust' ? 'daemon' : join(root, 'daemon', 'daemon-entry.js'),
      '--runtime-dir', runtime, '--daemon-version', version, '--ready', 'stdout',
      '--launch-nonce', `wp12-${version.replace(/[^a-z0-9]/gi, '-')}`,
      '--history-flush-ms', '25', '--shell', '/bin/bash', ...extra
    ], {
      env: { ...process.env, HOME: home, TMPDIR: tempPrefix, NODE_PATH: new URL('node_modules', repo).pathname },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    processes.push(proc)
    let stderr = ''
    proc.stderr.on('data', (data) => { stderr += String(data) })
    const exited = once(proc, 'exit') as Instance['exited']
    void exited.catch(() => undefined)
    const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    const ready = await new Promise<Ready>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${engine} startup timed out: ${stderr}`)), 8_000)
      const failed = (error: unknown) => { clearTimeout(timeout); reject(error) }
      proc.once('error', failed)
      void exited.then(() => failed(new Error(`${engine} exited before readiness: ${stderr}`)), failed)
      reader.once('line', (line) => {
        clearTimeout(timeout)
        try {
          expect(line).toMatch(/^MOSHI_DAEMON_READY /)
          resolve(JSON.parse(line.slice('MOSHI_DAEMON_READY '.length)))
        } catch (error) { reject(error) }
      })
    }).finally(() => reader.close())
    expect(ready.pid).toBe(proc.pid)
    return { proc, ready, exited }
  }

  async function client(instance: Instance) {
    const client = new DaemonClient(instance.ready)
    clients.push(client)
    expect((await client.connect()).launchNonce).toBe(instance.ready.launchNonce)
    return client
  }

  async function shutdown(instance: Instance, connection: DaemonClient, killTerminals: boolean) {
    expect(await connection.request('shutdown', { killTerminals })).toEqual({ shuttingDown: true })
    expect(await instance.exited).toEqual([0, null])
  }

  it.runIf(['darwin', 'linux'].includes(process.platform))('moves an attached PTY to the new local Rust build without a disconnect or exit', async () => {
    const old = await start('rust', '1.0.0+rust')
    let current = old.ready.daemonVersion
    const paths = (version: string) => ({ ...daemonEndpointPaths(runtime, version), engine: 'rust' as const })
    const discover = async () => [paths(old.ready.daemonVersion)]
    const manager = new DaemonManager({
      runtimeDir: runtime, daemonVersion: '2.0.0+rust', entryPath: rust, engine: 'rust',
      endpoints: {
        local: true, candidates: discover, others: discover,
        isCurrentBuild: ({ buildId }) => buildId === current,
        own: async () => paths(current),
        async launchEngine() {
          await start('rust', current)
          return paths(current)
        },
        async cleanup() {},
        close() {}
      }
    })
    managers.push(manager)
    const frames: { alternate: boolean; snapshot: TerminalSnapshot }[] = []
    for (const alternate of [false, true]) {
      const id = alternate ? 'alt-modes' : 'normal-modes'
      await manager.createTerminal({
        id, cols: 80, rows: 24, cwd: home,
        command: "stty -echo; printf '" + (alternate ? "\\033[?1049h" : "") +
          "\\033[2J\\033[HAB\\r\\033[4h\\033=\\033[?1004h\\033[?25l'; read done"
      })
      await until(() => manager.request('snapshot', { id }), (s) => s.snapshotAnsi.includes('\x1b[?25l'))
      await manager.attach(id, { onData: () => {}, onSnapshot: (snapshot) => frames.push({ alternate, snapshot }) })
    }
    const before = await manager.createTerminal({
      id: 'attached', cols: 80, rows: 200, cwd: home,
      command: [
        'stty -echo; export KEEP=live; i=0',
        'while read msg; do',
        '  echo "$KEEP:$msg:$$"',
        '  if [ "$msg" = before ]; then',
        '    while [ "$i" -lt 160 ]; do',
        '      i=$((i+1)); echo "SEQ-$i-END"; sleep 0.015',
        '    done',
        '  fi',
        'done'
      ].join('\n')
    })
    let output = ''
    const errors: string[] = []
    let snapshots = 0
    let cut = ''
    const numbers = (text: string) => Array.from(text.matchAll(/SEQ-([0-9]+)-END/gu), (match) => Number(match[1]))
    const view = await manager.attach(before.id, {
      onData: (data) => { output += data },
      onDisconnect: () => { errors.push('disconnected') },
      onExit: () => { errors.push('exit') },
      onSnapshot: (snapshot) => {
        snapshots++
        // The viewport replaces the pre-barrier stream. Never concatenate
        // its history with the bytes already displayed by the old view.
        cut = snapshotText(snapshot)
        output = cut
      }
    })
    await manager.request('write', { id: before.id, data: 'before\r' })
    await until(() => output, (s) => s.includes('live:before:' + before.pid) && s.includes('SEQ-3-END'))
    const prefix = numbers(output)
    const finishing = await manager.createTerminal({
      id: 'finishing', cols: 80, rows: 24, cwd: home, command: 'read go; echo FINAL-MARKER; exit 7'
    })
    const finished: string[] = []
    const final = await manager.attach(finishing.id, {
      onSnapshot: (snapshot) => { if (snapshotText(snapshot).includes('FINAL-MARKER')) finished.push('marker') },
      onData: () => {},
      onExit: (_code, _signal, unknown) => { finished.push(unknown ? 'unknown' : 'authoritative') },
      onDisconnect: () => { finished.push('disconnect') }
    })
    // Delay only the delivery of the real handover reply. The target reader
    // must observe EOF before Main has a chance to send either new attach.
    const request = DaemonClient.prototype.request
    const delayReply = vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async function (this: DaemonClient, ...args) {
      const result = await Reflect.apply(request, this, args)
      if (args[0] === 'handover') {
        await this.request('write', { id: finishing.id, data: 'quit\r' })
        await until(() => this.request('list'), (list) => !list.some(({ id }) => id === finishing.id))
      }
      return result as never
    })
    current = '2.0.0+rust'
    const fresh = await manager.createTerminal({ id: 'fresh', cols: 80, rows: 24 }).finally(() => delayReply.mockRestore())
    await until(() => finished, (events) => events.length >= 2)
    expect(finished).toEqual(['marker', 'unknown'])
    await final.detach()
    expect(fresh.daemonVersion).toBe(current)
    expect(await old.exited).toEqual([0, null])
    expect(await manager.request('info', { id: before.id })).toMatchObject({
      pid: before.pid, daemon: before.daemon, coldRestored: false
    })
    expect(snapshots).toBe(1)
    expect(frames).toHaveLength(2)
    for (const { alternate, snapshot } of frames) {
      await verifyModes(alternate, snapshot)
    }
    await manager.request('write', { id: before.id, data: 'after\r' })
    await until(() => output, (s) => s.includes('live:after:' + before.pid))
    expect(numbers(cut).slice(0, prefix.length)).toEqual(prefix)
    expect(numbers(cut).length).toBeLessThan(160)
    expect(numbers(output)).toEqual(Array.from({ length: 160 }, (_, index) => index + 1))
    expect(errors).toEqual([])
    await view.detach()
    await manager.shutdownDaemons({ killTerminals: true })
  })

  it('uses the unmodified DaemonManager and DaemonClient across retirement and SIGKILL recovery', async () => {
    // Compare the exact short-socket vector against the existing TS function.
    const version = `rust-${'abcd'.repeat(22)}`
    const original = await start('rust', version)
    const oldTemp = process.env.TMPDIR
    process.env.TMPDIR = tempPrefix
    try {
      const paths = daemonEndpointPaths(runtime, version)
      expect(original.ready).toMatchObject({
        engine: 'rust', socketPath: paths.socketPath, tokenPath: paths.tokenPath, protocolVersion: 1
      })
      expect(paths.socketPath).toMatch(/\/s-[a-f0-9]{16}\.sock$/u)
      expect((await stat(paths.tokenPath)).mode & 0o777).toBe(0o600)
      const source: DaemonEndpointSource = {
        async own() { return { ...paths, engine: 'rust' } },
        async others() { return [] },
        async cleanup() {},
        close() {}
      }
      const manager = new DaemonManager({
        runtimeDir: runtime, daemonVersion: version, entryPath: rust, engine: 'rust', endpoints: source
      })
      managers.push(manager)
      await manager.start()
      const originalClient = await client(original)
      const info = await manager.createTerminal({ id: 'node-client', cols: 80, rows: 24, cwd: root })
      let live = ''
      const attachment = await manager.attach(info.id, { onData: (data) => { live += data } }, 0)
      expect(attachment.snapshot.cols).toBe(80)
      expect(await manager.request('write', { id: info.id, data: "printf '%s_%s\\n' NODE CLIENT\r" })).toMatchObject({ written: true })
      await until(() => live, (text) => text.includes('NODE_CLIENT'))
      expect(await manager.request('resize', { id: info.id, cols: 108, rows: 32 })).toEqual({ resized: true })
      expect((await manager.attach(info.id, { onData() {} })).snapshot.cols).toBe(108)
      expect((await manager.listTerminals()).map((terminal) => terminal.id)).toEqual([info.id])
      expect(await originalClient.request('retire')).toEqual({ retiring: true })
      await expect(originalClient.request('create', { cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'ERETIRING' })
      expect((await originalClient.request('info', { id: info.id })).pid).toBe(info.pid)
      const log = join(runtime, 'history', info.id, 'output.log')
      // OCKL resize frame: kind 3, length 4 (LE), then 108 columns and 32 rows (LE).
      const resizeRecord = Buffer.from([3, 4, 0, 0, 0, 108, 0, 32, 0])
      await until(() => readFile(log), (bytes) => bytes.includes(Buffer.from('NODE_CLIENT')) && bytes.includes(resizeRecord))
      manager.stop()
      original.proc.kill('SIGKILL')
      expect(await original.exited).toEqual([null, 'SIGKILL'])
      const next = await start('rust', 'next')
      const restored = await client(next)
      const result = await restored.request('info', { id: info.id })
      expect(result).toMatchObject({ coldRestored: true, cols: 108, rows: 32, daemon: {
        lineageId: info.daemon?.lineageId, generation: 1
      } })
      expect(result.pid).not.toBe(info.pid)
      expect((await restored.request('capture', { id: info.id, historyLines: 100 })).text).toContain('NODE_CLIENT')
      await shutdown(next, restored, true)
    } finally {
      if (oldTemp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = oldTemp
    }
  })

  it('uses a 2×1 PTY and screen grid for a 1×1 create and resize', async () => {
    const daemon = await start('rust', 'min-grid')
    const connection = await client(daemon)
    const { id, ...created } = await connection.request('create', { cols: 1, rows: 1, cwd: home })
    const verifySize = async (name: string) => {
      await connection.request('write', { id, data: `stty size > ${name}\r` })
      await until(() => readFile(join(home, name), 'utf8').catch(() => ''), (text) => text === '1 2\n')
      expect(await connection.request('info', { id })).toMatchObject({ cols: 2, rows: 1 })
      expect(await connection.request('snapshot', { id })).toMatchObject({ cols: 2, rows: 1 })
    }
    expect(created).toMatchObject({ cols: 2, rows: 1 })
    await verifySize('created-size')
    await connection.request('resize', { id, cols: 80, rows: 24 })
    expect(await connection.request('resize', { id, cols: 1, rows: 1 })).toEqual({ resized: true })
    await verifySize('resized-size')
    await shutdown(daemon, connection, true)
  })

  it('publishes the same identity over a Node IPC readiness channel', async () => {
    const proc = spawn(rust, [
      'daemon', '--runtime-dir', runtime, '--daemon-version', 'ipc', '--ready', 'ipc'
    ], { env: { ...process.env, HOME: home, TMPDIR: tempPrefix }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    proc.stderr?.resume()
    processes.push(proc)
    const exited = once(proc, 'exit') as Instance['exited']
    void exited.catch(() => undefined)
    const [ready] = await once(proc, 'message') as [Ready]
    expect(ready).toMatchObject({ type: 'ready', engine: 'rust', pid: proc.pid, protocolVersion: 1 })
    const instance = { proc, ready, exited }
    const connection = await client(instance)
    expect(await connection.request('ping')).toMatchObject({
      pid: ready.pid, startedAtMs: ready.startedAtMs, launchNonce: ready.launchNonce
    })
    await shutdown(instance, connection, false)
  })

  it('runs the installed v16 hook through the Rust shim and reuses stdin on exit 3', async () => {
    const daemon = await start('rust', 'hook')
    const connection = await client(daemon)
    const info = await connection.request('create', { id: 'hook-target', cols: 80, rows: 24 })
    await connection.request('setOptions', { id: info.id, set: { '@moshi_bind': 'c0dec0dec0de' } })
    const hookDir = join(home, '.moshi', 'hooks')
    await mkdir(hookDir, { recursive: true })
    const script = join(hookDir, 'moshi-hook')
    await writeFile(script, HOOK_SCRIPT, { mode: 0o700 })
    const registry = hookRegistryPath(home, 'moshi-v1-hook', runtime)
    const [node, tool, socket, token, empty] = (await readFile(registry, 'utf8')).split('\n')
    expect(empty).toBe('')
    expect((await stat(tool)).isFile()).toBe(true)
    const env = {
      ...process.env, HOME: home, TMPDIR: tempPrefix, TMUX_PANE: '', TMUX: '',
      MOSHI_PANE: info.id, MOSHI_DAEMON: socket, MOSHI_DAEMON_TOKEN_FILE: token,
      MOSHI_NODE: node, MOSHI_PANE_TOOL: tool
    }
    expect(await commandOutput(node, [tool, 'find-bind', 'c0dec0dec0de'], env, '')).toEqual({
      code: 0, stdout: `${info.id} ${info.pid}\n`
    })
    const shared = join(root, 'codex.js')
    await writeFile(shared, `
      const { spawn } = require('node:child_process')
      const proc = spawn(process.argv[3], ['codex', process.argv[4]], { stdio: 'inherit' })
      proc.on('exit', (code) => process.exit(code ?? 1))
    `)
    const boundSession = '343d7b3b-d22b-4cd6-a8ef-f0a90000dd99'
    const prompt = { session_id: boundSession, prompt: 'try [moshi:c0dec0dec0de]' }
    expect((await commandOutput(process.execPath, [shared, 'app-server', script, 'UserPromptSubmit'], env, JSON.stringify(prompt))).code).toBe(0)
    const bound = join(dirname(token), 'hook-bindings', `session-${boundSession}`)
    expect(await readFile(bound, 'utf8')).toContain(` ${info.id} ${info.pid}\n`)
    await expect(stat(join(home, '.moshi', 'state', `session-${boundSession}`))).rejects.toMatchObject({ code: 'ENOENT' })
    const stop = JSON.stringify({ session_id: boundSession, last_assistant_message: 'same input after fallback' })
    expect((await commandOutput(process.execPath, [shared, 'app-server', script, 'Stop'], env, stop)).code).toBe(0)
    expect(await connection.request('readPayload', { id: info.id, kind: 'stop' })).toEqual({ payload: stop })
    expect((await connection.request('getOptions', { id: info.id }))['@moshi_seq']).toBe('2')
    await shutdown(daemon, connection, true)
  })

  it('allows exactly one real Node or Rust daemon to start the restored PTY', async () => {
    await build({
      configFile: fileURLToPath(new URL('vite.daemon.config.ts', repo)),
      build: { outDir: join(root, 'daemon') }
    })
    // The two engines publish their own endpoints while the old owner is alive.
    // Neither can legitimately restore until both can be asked by the census.
    const old = await start('node', 'old')
    const oldClient = await client(old)
    const marker = join(root, 'pty-starts')
    const id = 'race'
    const first = await oldClient.request('create', {
      id, cwd: root, cols: 80, rows: 24,
      command: `if [ ! -e '${marker}' ]; then printf '%s\\n' COLD_HISTORY; fi; printf '%s\\n' "$$" >> '${marker}'; exec sleep 120`
    })
    await until(() => readFile(marker, 'utf8').catch(() => ''), (text) => text.includes(String(first.pid)))
    const node = await start('node', 'node-racer')
    const rust = await start('rust', 'rust-racer')
    const [nodeClient, rustClient] = await Promise.all([client(node), client(rust)])
    expect(await nodeClient.request('list')).toEqual([])
    expect(await rustClient.request('list')).toEqual([])
    const dir = join(runtime, 'history', id)
    await until(async () => Buffer.concat(await Promise.all(['output.log', 'checkpoint.json'].map(
      async (file) => readFile(join(dir, file)).catch(() => Buffer.alloc(0))
    ))), (bytes) => bytes.includes(Buffer.from('COLD_HISTORY')))
    old.proc.kill('SIGKILL')
    expect(await old.exited).toEqual([null, 'SIGKILL'])
    const outcomes = await Promise.all([nodeClient.request('restoreOrphans'), rustClient.request('restoreOrphans')])
    expect(outcomes.flatMap(({ restored }) => restored)).toEqual([id])
    const [nodeTerminals, rustTerminals] = await Promise.all([nodeClient.request('list'), rustClient.request('list')])
    const all = [...nodeTerminals, ...rustTerminals]
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ id, coldRestored: true, daemon: { generation: 1, lineageId: first.daemon?.lineageId } })
    const starts = await until(() => readFile(marker, 'utf8'), (text) => text.split('\n').filter(Boolean).length >= 2)
    expect(starts.trim().split('\n')).toEqual([String(first.pid), String(all[0].pid)])
    expect((await readdir(dir)).filter((file) => /^restore-\d+\.claim$/.test(file))).toEqual(['restore-1.claim'])
    expect(JSON.parse(await readFile(join(dir, 'restore-1.claim'), 'utf8')).pid).toBe(nodeTerminals.length ? node.ready.pid : rust.ready.pid)
    const [winnerDaemon, winner, loserDaemon, loser] = nodeTerminals.length
      ? [node, nodeClient, rust, rustClient]
      : [rust, rustClient, node, nodeClient]
    expect((await winner.request('capture', { id, historyLines: 100 })).text).toContain('COLD_HISTORY')
    expect((await nodeClient.request('restoreOrphans')).restored).toEqual([])
    expect((await rustClient.request('restoreOrphans')).restored).toEqual([])
    expect((await readFile(marker, 'utf8')).trim().split('\n')).toHaveLength(2)
    await shutdown(winnerDaemon, winner, false)
    expect(await loser.request('restoreOrphans')).toEqual({ restored: [id] })
    expect(await loser.request('info', { id })).toMatchObject({ daemon: { generation: 2, lineageId: first.daemon?.lineageId } })
    expect((await loser.request('capture', { id, historyLines: 100 })).text).toContain('COLD_HISTORY')
    await shutdown(loserDaemon, loser, true)
  })
})

async function rustTestBinary(): Promise<string> {
  const { stdout } = await exec('cargo', ['test', '--locked', '-p', 'moshi-daemon', '--lib', '--no-run',
    '--message-format=json-render-diagnostics'], { cwd: repo, timeout: 290_000, maxBuffer: 16 * 1024 * 1024 })
  const binary = stdout.trim().split('\n').map((s) => JSON.parse(s))
    .find((item) => item.target?.name === 'moshi_daemon' && item.executable)?.executable
  expect(binary).toBeTruthy()
  return binary
}

// Reuse the actual Rust attach frames even when a filesystem socket cannot
// be bound. The Rust fixture uses a socketpair and two real PTY readers.
it.runIf(['darwin', 'linux'].includes(process.platform) && !cargoMissing)(
  'replays both Rust handover attach frames in Main and xterm', async () => {
    const { stdout } = await exec(await rustTestBinary(), [
      '--exact', 'server::handover::tests::attached_modes_after_handover_on_both_grids', '--nocapture'
    ], { cwd: repo, timeout: 30_000 })
    const frames: TerminalSnapshot[] = stdout.split('\n').filter((line) => line.startsWith('ATTACHED '))
      .map((line) => JSON.parse(line.slice('ATTACHED '.length)))
    expect(frames.map((s) => s.modes.alternateScreen)).toEqual([false, true])
    for (const frame of frames) await verifyModes(frame.modes.alternateScreen, frame)
  }, 330_000)

// A Rust test executable provides the real commit and abrupt target process
// exit without adding a production daemon fault-injection flag. The exporting
// process stays alive until Node has recovered and fenced the original claim.
it.runIf(['darwin', 'linux'].includes(process.platform) && !cargoMissing)(
  'Node cold-recovers once after Rust commits and crashes before owner publication', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crash-'))
    const runtime = join(root, 'runtime')
    const base = join(runtime, 'history')
    const log = createNoopDaemonLog()
    const owner = { pid: process.pid, nonce: 'node-fallback', startedAtMs: Date.now() }
    const history = new HistoryStore(base, owner, log)
    const pty = createRequire(import.meta.url)('node-pty') as typeof import('node-pty')
    const host = new TerminalHost({
      spawnPty: (file, args, options) => pty.spawn(file, args, options), shell: '/bin/sh',
      terminalEnv: { HOME: root }, history, daemonSocketPath: join(runtime, 'node.sock'),
      log, onCreated: () => {}, onClosed: () => {}
    })
    try {
      const binary = await rustTestBinary()
      const crashed = exec(binary, ['--exact', 'server::handover::tests::committed_crash_recovers_with_live_source'], {
        cwd: root, env: { ...process.env, HOME: root, MOSHI_TEST_NODE_COLD_ROOT: root }, timeout: 35_000
      })
      try {
        await Promise.race([
          until(() => stat(join(root, 'committed-ready')).then(() => true, () => false), Boolean),
          crashed.then(() => { throw new Error('Rust fixture exited before Node restoration') })
        ])
        const meta = async () => JSON.parse(await readFile(join(base, 'work', 'meta.json'), 'utf8'))
        expect(await meta()).toMatchObject({ ownerNonce: 'source', terminalIdentity: { generation: 1 } })
        const reader = new HistoryReader(base)
        history.start()
        expect(await host.restoreFromHistory(reader, owner, runtime)).toEqual(['work'])
        expect(host.list()).toMatchObject([{ id: 'work', coldRestored: true, daemon: { lineageId: 'original', generation: 2 } }])
        expect(await meta()).toMatchObject({ ownerNonce: 'node-fallback', terminalIdentity: { generation: 2 } })
        expect(await host.restoreFromHistory(reader, owner, runtime)).toEqual([])
        expect((await readdir(runtime)).some((name) => name.endsWith('.committed'))).toBe(true)
      } finally {
        await writeFile(join(root, 'node-restored'), '')
        await crashed
      }
    } finally {
      history.stop()
      await host.endProcessesKeepingHistory(1000, 1000)
      host.disposeAll()
      await rm(root, { recursive: true, force: true })
    }
  }, 330_000)
