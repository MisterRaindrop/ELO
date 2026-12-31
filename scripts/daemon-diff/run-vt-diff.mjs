#!/usr/bin/env node
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const ghosttyLibrary = process.env.MOSHI_GHOSTTY_VT_LIB
const ghosttyResults = { comparisons: 0, differences: 0 }
const required = [
  'grid-sgr-width', 'screen-cursor-modes', 'osc-events',
  'split-utf8-csi', 'split-osc', 'split-dcs', 'disk-interoperability', 'disk-clear',
  'resize-reflow', 'resize-saved-cursor', 'scroll-up', 'wide-edits', 'large-osc52',
  'disk-corrupt-checkpoint', 'resize-wrap-boundaries'
]
const seed = 0x3a5301c
const partitions = ['original', 'seeded', 'bytewise']
const resizeFuzzCount = 40

function cargo(args) {
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || join(tmpdir(), 'moshi-wp11-target')
  }
  const result = spawnSync('cargo', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function start(cmd, args, label, env = process.env) {
  const child = spawn(cmd, args, { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const reader = output[Symbol.asyncIterator]()
  const closed = once(child, 'close')
  // A failure must reach the next request or finish even if it happens before a read.
  void closed.catch(() => {})
  child.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') child.kill()
  })

  return {
    async send(operation) {
      assert.notEqual(child.stdin.destroyed, true, `${label}: stdin closed`)
      child.stdin.write(JSON.stringify(operation) + '\n')
      let timer
      try {
        const line = await Promise.race([
          reader.next(),
          closed.then(([status]) => {
            if (status !== 0) throw new Error(`${label} exited with status ${status}`)
            return { done: true }
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out on ${operation.op}`)), 15_000)
          })
        ])
        assert.equal(line.done, false, `${label}: no response for ${operation.op}`)
        return JSON.parse(line.value)
      } finally {
        clearTimeout(timer)
      }
    },
    async finish() {
      child.stdin.end()
      const [status] = await closed
      assert.equal(status, 0, `${label} process failed`)
      assert.equal((await reader.next()).done, true, `${label} returned extra responses`)
    },
    stop() {
      output.close()
      child.kill()
    }
  }
}

function projection({ snapshot, ...result }) {
  if (snapshot) {
    assert.equal(typeof snapshot.snapshotAnsi, 'string')
    assert.equal(typeof snapshot.scrollbackAnsi, 'string')
    assert.equal(typeof snapshot.rehydrateSequences, 'string')
  }
  return result
}

function firstDifference(expected, actual, path = '$') {
  if (Object.is(expected, actual)) return undefined
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    if (Array.isArray(expected) !== Array.isArray(actual)) return { path, expected, actual }
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const diff = firstDifference(expected[key], actual[key], `${path}.${key}`)
      if (diff) return diff
    }
    return undefined
  }
  return { path, expected, actual }
}

function match(expected, actual, label) {
  const diff = firstDifference(expected, actual)
  assert.equal(diff, undefined, `${label}: ${JSON.stringify(diff)}`)
}

function verifyCoverage(name, captures) {
  const states = captures.flatMap(({ state }) => state ? [state] : [])
  const events = captures.flatMap(({ events }) => events && !Array.isArray(events) ? [events] : [])
  const text = (screen) => screen.lines.map((line) => line.cells.map(({ text }) => text).join('')).join('\n')
  const at = (clientId) => {
    const capture = captures.find((row) => row.clientId === clientId)
    assert(capture, `${name}: missing observation ${clientId}`)
    return capture.state
  }
  switch (name) {
    case 'grid-sgr-width': {
      const { normal } = states.at(-1)
      const [ascii, cjk, spacer, emoji, emojiSpacer] = normal.lines[0].cells
      assert.equal(ascii.text, 'A')
      assert.deepEqual([cjk.text, cjk.width, spacer.width, emoji.width, emojiSpacer.width], ['中', 2, 0, 2, 0])
      const [styled] = normal.lines[1].cells
      assert.deepEqual([styled.text, styled.fg, styled.bg, styled.attrs], ['X', 203, [1, 2, 3], 15])
      for (const ch of ['⚠️', '1️⃣', '👍🏻', '👨‍👩‍👧', '🇨🇳', 'é']) {
        const cell = normal.lines[2].cells.find(({ text }) => text === ch)
        assert.equal(cell?.width, ch === 'é' ? 1 : 2, `expected a single cell for ${ch}`)
      }
      break
    }
    case 'screen-cursor-modes':
      assert(states.some(({ normal, alternate }) => alternate && text(normal).includes('main') && text(alternate).includes('ALT')))
      assert(states.some(({ wraparound }) => !wraparound))
      assert(states.some(({ modes }) => modes.bracketedPaste && modes.sgrMouseMode))
      for (const mode of ['x10', 'vt200', 'drag', 'any', 'none']) {
        assert(states.some(({ modes }) => modes.mouseTrackingMode === mode), `missing mouse mode ${mode}`)
      }
      assert(states.some(({ modes }) => modes.sgrMousePixelsMode))
      assert.deepEqual(states.at(-1).normal.savedCursor, [2, 1])
      assert.equal(states.at(-1).normal.lines[1].cells[2].text, 'R')
      break
    case 'osc-events': {
      assert.equal(states.at(-1).cwd, '/tmp/a b#c?')
      assert.deepEqual(states.at(-1).oscLinks, [
        { row: 0, startCol: 0, endCol: 4, uri: 'https://example.test/a;b' },
        { row: 1, startCol: 0, endCol: 4, uri: 'https://example.test/wide' }
      ])
      assert.deepEqual(events.flatMap((e) => e.clipboard), [
        { selection: 'c', data: 'SGVsbG8=' }, { selection: 'p', data: '?' }
      ])
      assert.deepEqual(events.flatMap((e) => e.shellMarks), ['A', 'C', 'D'])
      assert.deepEqual(events.flatMap((e) => e.programStatus), [
        { id: null, state: 'working', progress: 42, app: 'demo', title: 'Job' }
      ])
      assert.deepEqual(events.flatMap((e) => e.replies), [
        '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'
      ])
      break
    }
    case 'split-utf8-csi': {
      assert(states.some(({ pendingUtf8Base64 }) => pendingUtf8Base64 === '8J8='))
      assert(states.some(({ pendingEscapeTailAnsi }) => pendingEscapeTailAnsi === '\x1b[38;5;'))
      const { normal } = states.at(-1)
      assert(text(normal).includes('🚀Z'))
      assert.equal(normal.lines[0].cells[2].fg, 201)
      break
    }
    case 'split-osc':
      assert(states.some(({ pendingEscapeTailAnsi }) => pendingEscapeTailAnsi === '\x1b]7;file:///tmp/spl'))
      assert.equal(states.at(-1).cwd, '/tmp/split')
      assert(states.at(-1).modes.bracketedPaste)
      assert.equal(states.at(-1).oscLinks[0]?.uri, 'https://example.test/split')
      break
    case 'split-dcs':
      assert(states.some(({ pendingEscapeTailAnsi }) => pendingEscapeTailAnsi === '\x1bP0$q'))
      assert(states.some(({ pendingEscapeTailAnsi }) => pendingEscapeTailAnsi === '\x1b'))
      assert(text(states.at(-1).normal).includes('DCSOK'))
      break
    case 'disk-interoperability': {
      const restores = captures.filter((capture) => Object.hasOwn(capture, 'partial'))
      assert.deepEqual(restores.map(({ partial }) => partial), [false, false, true, true])
      for (const restore of restores) {
        assert(text(restore.state.normal).includes('after'))
        assert.equal(restore.state.cwd, '/tmp/from-disk')
      }
      assert(events.flatMap((e) => e.replies).length === 1, 'only the original live challenge gets a reply')
      assert(events.flatMap((e) => e.clipboard).length === 1, 'clipboard OSC is recorded only from the original live bytes')
      assert(text(states.at(-1).normal).includes('tail!'))
      break
    }
    case 'disk-clear':
      assert.equal(states.at(-1).normal.lines.length, 3)
      assert(text(states.at(-1).normal).startsWith('current!'))
      break
    case 'resize-reflow':
      for (const [label, lines, cursor] of [
        ['10-to-5', ['01234', '56789', 'abcde', 'fghij', 'xy'], [2, 3]],
        ['20-to-12', ['0123456789ab', 'cdefghij', 'xy', ''], [2, 2]]
      ]) {
        const normal = at(label).normal
        assert.deepEqual(text(normal).split('\n'), lines)
        assert.deepEqual(normal.cursor, cursor)
        assert.deepEqual(normal.savedCursor, cursor)
        assert.deepEqual(at(`${label}-decrc`).normal.cursor, cursor)
      }
      assert.deepEqual(text(at('grow-again').normal).split('\n'), ['0123456789abcdefghij', 'xy', '', ''])
      break
    case 'resize-wrap-boundaries': {
      for (const [label, cursor, firstLine, secondLine] of [
        ['after-grow', [4, 0], 'xxcd', ''],
        ['after-shrink', [3, 0], 'abd', ''],
        ['after-same-size', [1, 1], 'xxc', 'd'],
        ['after-height-only', [3, 0], 'xxd', '']
      ]) {
        const normal = at(label).normal
        assert.deepEqual(normal.cursor, cursor, label)
        assert.deepEqual(text(normal).split('\n').slice(0, 2), [firstLine, secondLine], label)
      }
      for (const [label, expected] of [
        ['space-before-cjk', 'abc 中'],
        ['spaces-before-emoji', 'ab  🚀'],
        ['wide-placeholder', 'abc中']
      ]) {
        const { cells } = at(label).normal.lines[0]
        assert.equal(cells.map(({ text, width }) => text || (width ? ' ' : '')).join('').trimEnd(), expected, label)
      }
      assert.equal(at('before-lf').normal.lines[1].wrapped, true)
      assert.equal(at('after-index').normal.lines[1].wrapped, true)
      assert.equal(at('after-lf').normal.lines[1].wrapped, false)
      assert.deepEqual(text(at('after-lf-grow').normal).split('\n'), ['abc', 'd', ''])
      const afterBareLf = at('after-bare-lf').normal
      assert.deepEqual(afterBareLf.cursor, [3, 1])
      assert.equal(afterBareLf.lines[1].cells[2].text, 'd')
      const afterLfScroll = at('after-lf-scroll').normal
      assert.deepEqual(afterLfScroll.lines.map(({ wrapped }) => wrapped), [false, true, false, true, false])
      assert.equal(at('after-trailing-spaces-shrink').normal.lines[1].wrapped, true)
      break
    }
    case 'resize-saved-cursor':
      for (const [label, normal, alternate] of [
        ['row-growth', [4, 4]], ['row-shrink', [4, 1]], ['row-regrow', [4, 4]],
        ['alt-grow', [4, 3], [3, 1]], ['alt-shrink', [3, 0], [3, 0]],
        ['normal-decrc', [3, 0]]
      ]) {
        const state = at(label)
        assert.deepEqual(state.normal.savedCursor, normal)
        assert.deepEqual(state.alternate?.savedCursor, alternate)
      }
      assert.deepEqual(at('alt-growth-decrc').alternate.cursor, [3, 1])
      assert.deepEqual(at('alt-shrink-decrc').alternate.cursor, [3, 0])
      assert.deepEqual(at('normal-decrc').normal.cursor, [3, 0])
      break
    case 'scroll-up':
      assert.equal(text(at('full').normal), 'one\nthree\nfour\n')
      assert.equal(text(at('margin').normal), 'one\nthree\n\n')
      assert.equal(text(at('over-count').normal), 'one\n\n\n')
      assert.equal(at('over-count').normal.lines.length - at('over-count').rows, 1)
      break
    case 'wide-edits':
      for (const [edit, col, line, cursor] of [
        ['dch', 2, 'a.b...', 1], ['dch', 3, 'a.b...', 2],
        ['ich', 2, 'a.中_b.', 1], ['ich', 3, 'a.._b.', 2],
        ['ech', 2, 'a..b..', 1], ['ech', 3, 'a..b..', 2],
        ['il', 2, '......', 0], ['il', 3, '......', 0],
        ['dl', 2, 'next..', 0], ['dl', 3, 'next..', 0]
      ]) {
        const { normal } = at(`${edit}-${col}`)
        assert.equal(normal.lines[0].cells.map(({ text, width }) => text || (width ? '.' : '_')).join(''), line)
        assert.deepEqual(normal.cursor, [cursor, 0])
        assert.equal(normal.lines.length, 3)
      }
      break
    case 'large-osc52':
      assert.deepEqual(events.flatMap(({ clipboard }) => clipboard), [
        { selection: 'c', data: 'QUJD'.repeat(2000) },
        { selection: 'p', data: 'RGVm'.repeat(16_384) }
      ])
      break
    case 'disk-corrupt-checkpoint': {
      const restored = captures.find(({ partial }) => partial === false)
      assert(restored)
      assert.deepEqual(restored.events, [])
      assert.equal(text(restored.state.normal), 'before-next\nafter\n')
      assert.equal(restored.state.cwd, '/tmp/from-meta')
      break
    }
    default:
      throw new Error(`missing coverage checks for ${name}`)
  }
}

function* splitFeed(step, partition, random) {
  let bytes = Buffer.from(step.bytesBase64, 'base64')
  if (step.repeatBase64) {
    const pattern = Buffer.from(step.repeatBase64, 'base64')
    const repeated = Buffer.alloc(step.repeatCount * pattern.length, pattern)
    bytes = Buffer.concat([bytes, repeated])
  }
  if (partition === 'original' || bytes.length === 0) {
    yield { op: 'feed', bytesBase64: bytes.toString('base64') }
    return
  }
  for (let offset = 0; offset < bytes.length;) {
    const size = partition === 'bytewise' ? 1 : 1 + random() % 19
    yield { op: 'feed', bytesBase64: bytes.subarray(offset, offset + size).toString('base64') }
    offset += size
  }
}

function seededRandom(state) {
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
}

function resizeFuzzOperations(caseSeed) {
  const random = seededRandom(caseSeed)
  // Exercise real terminal sizes (4+ columns), avoiding two-column wide glyph edge
  // cases. Use live attach state because Node's narrow-screen ANSI export can add '-'.
  const size = () => ({ op: 'resize', cols: 4 + random() % 21, rows: 3 + random() % 6 })
  const alphabet = ['a', 'b', 'x', '0', '-', '中', '文', '🚀', '🙂', ' ', ' ', '\r\n']
  const operations = [size()]
  for (let round = 1; round <= 12; round++) {
    const length = 3 + random() % 36
    const input = Array.from({ length }, () => alphabet[random() % alphabet.length]).join('')
    operations.push(
      { op: 'feed', bytesBase64: Buffer.from(input).toString('base64') },
      { op: 'attach', clientId: `feed-${round}` },
      size(),
      { op: 'attach', clientId: `resize-${round}` }
    )
  }
  return operations
}

async function executeCase(name, partition, nodeFile, bin, scratch, generated) {
  const path = join(here, 'fixtures', `${name}.jsonl`)
  const fixture = generated ?? (await readFile(path, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line))
  assert(fixture.length > 0, `empty required fixture ${name}`)
  const ts = start(process.execPath, [nodeFile], 'TypeScript', {
    ...process.env,
    NODE_PATH: [join(root, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(delimiter)
  })
  const rust = start(bin, ['vt-diff'], 'Rust')
  const ghostty = ghosttyLibrary && !generated && partition === 'original' && start(
    'python3', [join(here, 'probe-ghostty.py'), ghosttyLibrary], 'Ghostty probe'
  )
  const dirs = new Map()
  const results = []
  let requests = 0
  const random = seededRandom(seed)
  try {
    for (const [index, step] of fixture.entries()) {
      const label = `${name}:${index + 1} ${step.op}${step.clientId ? ` ${step.clientId}` : ''} [${partition}]`
      assert(typeof step.op === 'string' && step.op !== 'skip', `${label}: skip forbidden`)
      if (step.op === 'feed') {
        const events = { clipboard: [], shellMarks: [], programStatus: [], replies: [] }
        for (const request of splitFeed(step, partition, random)) {
          const [expected, actual] = await Promise.all([
            ts.send(request), rust.send(request), ghostty && ghostty.send(request)
          ])
          match(expected, actual, `${label} chunk ${requests}`)
          for (const key of Object.keys(events)) {
            for (const event of expected.events[key]) events[key].push(event)
          }
          requests += 1
        }
        results.push({ events })
        continue
      }
      if (step.op === 'damageCheckpoint') {
        const pair = dirs.get(step.dir)
        assert(pair, `${label}: history directory needs checkpoint`)
        assert.equal(typeof step.metadataCwd, 'string', `${label}: missing metadata cwd`)
        await Promise.all(Object.values(pair).flatMap((dir) => [
          writeFile(join(dir, 'checkpoint.json'), '{"generation":'),
          writeFile(join(dir, 'meta.json'), JSON.stringify({ cwd: step.metadataCwd }))
        ]))
        continue
      }
      if (step.op === 'tearLog') {
        const pair = dirs.get(step.dir)
        assert(pair, `${label}: log directory needs checkpoint`)
        // A complete batch header followed by a torn output frame.
        const torn = Buffer.from('0104000000ff000000021000000061', 'hex')
        for (const dir of Object.values(pair)) {
          const file = join(dir, 'output.log')
          const log = await readFile(file)
          const nextSeq = lastSeq(log) + 1
          const tail = Buffer.from(torn)
          tail.writeUInt32LE(nextSeq, 5)
          await appendFile(file, tail)
        }
        continue
      }
      let tsOp = step
      let rustOp = step
      if (step.op === 'rustSnapshotRoundtrip') {
        tsOp = rustOp = { op: 'exportSnapshot' }
      }
      if (step.op === 'checkpoint' && step.dir) {
        const tsDir = join(scratch, name, partition, `node-${step.dir}`)
        const rustDir = join(scratch, name, partition, `rust-${step.dir}`)
        dirs.set(step.dir, { tsDir, rustDir })
        tsOp = { ...step, dir: tsDir }
        rustOp = { ...step, dir: rustDir }
      } else if (step.op === 'restoreFromDisk') {
        const pair = dirs.get(step.dir)
        assert(pair, `${label}: unknown history directory`)
        // Each implementation must consume the peer's actual files.
        tsOp = { ...step, dir: pair.rustDir }
        rustOp = { ...step, dir: pair.tsDir }
        if (step.exactLog) {
          const [tsLog, rustLog] = await Promise.all(Object.values(pair).map((dir) => readFile(join(dir, 'output.log'))))
          assert.deepEqual(tsLog, rustLog, `${label}: OCKL bytes differ`)
          if (step.generation !== undefined) {
            assert.equal(rustLog.readUInt32LE(5), step.generation, `${label}: OCKL generation`)
          }
        }
      }
      const [expected, actual, candidate] = await Promise.all([
        ts.send(tsOp), rust.send(rustOp), ghostty && ghostty.send(rustOp)
      ])
      if (ghostty && expected.state) {
        compareGhostty(expected.state, candidate.live ?? candidate, `${label} live/disk`)
        if (candidate.replay) compareGhostty(expected.state, candidate.replay, `${label} native ANSI replay`)
      }
      match(projection(expected), projection(actual), label)
      requests += 1
      if (step.op === 'restoreFromDisk') {
        for (const restore of [expected, actual]) {
          assert(Array.isArray(restore.events), `${label}: restore must report an events array`)
          assert.equal(restore.events.length, 0, `${label}: historical output emitted an event`)
        }
      }
      results.push(projection(expected))
      if (rustOp.op === 'exportSnapshot') {
        const ownReplay = await rust.send({ op: 'restoreSnapshot', snapshot: actual.snapshot })
        match({ state: expected.state }, ownReplay, `${label} Rust snapshot → Rust`)
        if (step.op === 'rustSnapshotRoundtrip') {
          const grids = Object.values(actual.snapshot.gridMetadata).filter(Boolean)
          const verified = step.expect === 'wrapped-leading-row'
            ? grids.some((grid) => grid.firstWrapped)
            : grids.some((grid) => grid.detachedSpacers.length > 0)
          assert(verified, `${label}: missing grid metadata for ${step.expect ?? 'detached spacer'}`)
        }
      }
      if (step.op === 'exportSnapshot') {
        // ANSI encodings may differ byte-for-byte. Cross-replay each payload and compare every
        // observed field against the source, then use the restored processes for future chunks.
        const [nodeReplay, rustReplay] = await Promise.all([
          ts.send({ op: 'restoreSnapshot', snapshot: actual.snapshot }),
          rust.send({ op: 'restoreSnapshot', snapshot: expected.snapshot })
        ])
        match({ state: expected.state }, nodeReplay, `${label} Rust ANSI → Node`)
        match({ state: expected.state }, rustReplay, `${label} Node ANSI → Rust`)
      }
    }
    if (!generated) verifyCoverage(name, results)
    await Promise.all([ts.finish(), rust.finish(), ghostty && ghostty.finish()])
    return { results, requests }
  } finally {
    ts.stop()
    rust.stop()
    if (ghostty) ghostty.stop()
  }
}

function compareGhostty(expected, candidate, label) {
  const active = expected.alternate ?? expected.normal
  const projection = {
    cols: expected.cols,
    rows: expected.rows,
    alternate: Boolean(expected.alternate),
    cursor: active.cursor,
    lines: active.lines.slice(-expected.rows).map(({ cells }) =>
      cells.map(({ text, width }) => text || (width > 0 ? ' ' : '')).join('').trimEnd()
    )
  }
  const diff = firstDifference(projection, candidate)
  ghosttyResults.comparisons += 1
  if (diff) {
    ghosttyResults.differences += 1
    console.log(`GHOSTTY DIFF ${label}: ${JSON.stringify(diff)}`)
  }
}

function lastSeq(log) {
  let seq = 0
  for (let offset = 9; offset < log.length;) {
    const length = log.readUInt32LE(offset + 1)
    if (log[offset] === 1) seq = log.readUInt32LE(offset + 5)
    offset += length + 5
  }
  return seq
}

const scratch = await mkdtemp(join(tmpdir(), 'moshi-daemon-diff-'))
try {
  const external = process.env.MOSHI_DAEMON_DIFF_BIN
  const bin = external || (() => {
    cargo(['build', '--locked', '--release', '-p', 'moshi-daemon'])
    const metadata = JSON.parse(cargo(['metadata', '--locked', '--no-deps', '--format-version', '1']))
    return join(metadata.target_directory, 'release', process.platform === 'win32' ? 'moshi-daemon.exe' : 'moshi-daemon')
  })()
  const nodeFile = join(scratch, 'node-vt.cjs')
  await build({
    configFile: false,
    logLevel: 'warn',
    ssr: { target: 'node', external: true },
    build: {
      ssr: join(here, 'node-vt-adapter.ts'),
      target: 'node22',
      outDir: scratch,
      emptyOutDir: false,
      rolldownOptions: { output: { format: 'cjs', entryFileNames: 'node-vt.cjs', codeSplitting: false } }
    }
  })
  let observations = 0
  let requests = 0
  for (const name of required) {
    let baseline
    const counts = []
    for (const partition of partitions) {
      const run = await executeCase(name, partition, nodeFile, bin, scratch)
      if (baseline) match(baseline, run.results, `${name} ${partition} vs original`)
      else baseline = run.results
      observations += run.results.length
      requests += run.requests
      counts.push(`${partition} ${run.requests}`)
    }
    console.log(`PASS ${name} (${counts.join(', ')})`)
  }
  console.log(`${required.length}/${required.length} required fixtures, ${partitions.length} packetizations each (seed 0x${seed.toString(16)}), ${observations} fixture operations, ${requests} paired requests, 0 skip, 100% agreement`)
  for (let index = 1; index <= resizeFuzzCount; index++) {
    // Space out the initial states so consecutive cases don't share a shifted random stream.
    const caseSeed = (seed + Math.imul(index, 0x9e3779b9)) >>> 0
    const name = `resize-fuzz-${index} (seed 0x${caseSeed.toString(16)})`
    await executeCase(name, 'original', nodeFile, bin, scratch, resizeFuzzOperations(caseSeed))
  }
  console.log(`${resizeFuzzCount}/${resizeFuzzCount} fixed-seed resize fuzz cases, 0 skip, 0 differences`)
  if (ghosttyLibrary) {
    const { comparisons, differences } = ghosttyResults
    console.log(`Ghostty candidate: ${comparisons - differences}/${comparisons} projections matched`)
    if (differences) process.exitCode = 1
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
