import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { QA_ID, preflight, nonBlack } from './mac-preflight.mjs'

const home = '/Users/elo-qa'
const uid = process.getuid()
const user = { username: 'elo-qa', uid: 501, homedir: home, envHome: home,
  realHome: home, owner: 501, admin: false, privateData: true }
const orphan = { pid: 123, uid, ppid: 1, ageSeconds: 3600, bundleId: QA_ID,
  path: '/Applications/ELO QA.app/Contents/MacOS/ELO QA' }
function probes(overrides) {
  return {
    platform: () => 'darwin', user: () => user, displays: () => 1,
    unlocked: () => true, screenshot: () => true, diskGB: () => 15,
    orphans: () => [], quit: () => false, ...overrides,
  }
}
function incomplete(report, ...reasons) {
  assert.equal(report.status, 'incomplete')
  assert.deepEqual(report.reasons, reasons.map(reason => 'env:' + reason))
}
const unavailable = () => { throw Error('probe unavailable') }

test('ready at minimum thresholds, GUI opt-in', () => {
  assert.equal(preflight({}, probes({ screenshot: unavailable })).status, 'ready')
  assert.equal(preflight({ checkGui: true }, probes()).status, 'ready')
  incomplete(preflight({ minDiskGB: 16 }, probes()), 'low-disk')
})
test('display, session and disk failures suppress capture and cleanup', () => {
  const report = preflight({ checkGui: true }, probes({
    displays: () => 0, unlocked: () => false, diskGB: () => 14.99,
    screenshot: unavailable, orphans: unavailable,
  }))
  incomplete(report, 'no-display', 'screen-locked', 'low-disk')
})
test('black screen and unavailable GUI', () => {
  incomplete(preflight({ checkGui: true }, probes({ screenshot: () => false })), 'black-screen')
  incomplete(preflight({}, probes({ platform: () => 'linux' })), 'unsupported-platform')
})
test('bitmap scan ignores alpha and row padding and rejects truncated data', () => {
  for (const bytes of [3, 4]) {
    const bmp = Buffer.alloc(58)
    bmp.write('BM')
    bmp.writeUInt32LE(54, 10)
    bmp.writeInt32LE(1, 18)
    bmp.writeInt32LE(-1, 22)
    bmp.writeUInt16LE(bytes * 8, 28)
    bmp[57] = 255
    assert.equal(nonBlack(bmp), false)
    bmp[56] = 1
    assert.equal(nonBlack(bmp), true)
    assert.throws(() => nonBlack(bmp.subarray(0, 57)))
  }
})
for (const name of ['platform', 'user', 'displays', 'unlocked', 'screenshot', 'diskGB', 'orphans', 'quit']) {
  test('probe exception: ' + name, () => {
    const reason = { user: 'isolation', diskGB: 'disk', orphans: 'cleanup', quit: 'cleanup' }[name] ?? name
    const fake = probes({ orphans: () => [orphan], [name]: unavailable })
    incomplete(preflight({ checkGui: true }, fake), reason === 'cleanup' ? 'cleanup-failed' : reason + '-probe-failed')
  })
}
test('reject personal, privileged, shared or redirected homes before cleanup', () => {
  for (const change of [{ username: 'other' }, { uid: 0 }, { homedir: '/tmp' }, { envHome: '/' },
    { realHome: '/Users/other' }, { owner: 502 }, { admin: true }, { privateData: false }]) {
    incomplete(preflight({}, probes({ user: () => ({ ...user, ...change }), orphans: unavailable })), 'unsafe-home')
  }
})
test('reject production IDs and invalid disk limits', () => {
  for (const qaBundleId of ['com.misterraindrop.moshihub', '', 'qa', '*.qa', 'com.foo.qa\n']) {
    incomplete(preflight({ qaBundleId }, probes({ orphans: unavailable })), 'invalid-config')
  }
  for (const minDiskGB of [14, NaN, Infinity]) {
    incomplete(preflight({ minDiskGB }, probes()), 'invalid-config')
  }
})
test('only stale same-user launchd QA apps qualify, dry run never quits', () => {
  const requested = []
  const ignored = [{ path: '/Applications/ELO.app/Contents/MacOS/ELO' },
    { bundleId: 'com.misterraindrop.moshihub' }, { uid: uid + 1 }, { pid: 1 },
    { ageSeconds: 3599 }, { ppid: 45 }, { path: '/tmp/ELO QA.app/Contents/MacOS/helper' }]
  const fake = probes({
    orphans: () => [...ignored.map(change => ({ ...orphan, ...change })), orphan],
    quit: app => { requested.push(app); return true },
  })
  const dry = preflight({ dryRunCleanup: true }, fake)
  assert.deepEqual(dry.checks.cleanup.candidates, [123])
  assert.deepEqual(requested, [])
  assert.equal(preflight({}, fake).status, 'ready')
  assert.deepEqual(requested, [orphan])
  incomplete(preflight({}, probes({ orphans: () => [orphan] })), 'cleanup-failed')
})
test('custom QA id is passed through and matched exactly', () => {
  const qaBundleId = 'org.example.qa'
  const fake = probes({ orphans: id => {
    assert.equal(id, qaBundleId)
    return [orphan, { ...orphan, bundleId: id, pid: 321 }]
  } })
  const report = preflight({ qaBundleId, dryRunCleanup: true }, fake)
  assert.deepEqual(report.checks.cleanup.candidates, [321])
})
test('CLI rejects unknown arguments with JSON', () => {
  const cli = fileURLToPath(new URL('./mac-preflight.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, '--json', '--unknown'])
  assert.equal(result.status, 2)
  incomplete(JSON.parse(result.stdout), 'invalid-arguments')
})
