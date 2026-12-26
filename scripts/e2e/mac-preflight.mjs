import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

export const QA_ID = 'com.misterraindrop.moshihub.qa'
const home = '/Users/elo-qa'

export function isolated(user, { allowUser = 'elo-qa' } = {}) {
  const expectedHome = `/Users/${allowUser}`
  const strictQa = allowUser === 'elo-qa'
  return user.username === allowUser && user.uid > 0 && user.homedir === expectedHome &&
    user.envHome === expectedHome && user.realHome === expectedHome && user.owner === user.uid &&
    (!strictQa || user.admin === false) && user.privateData === true
}

export function eligible(app, bundleId, uid) {
  return app.bundleId === bundleId && app.uid === uid && app.ppid === 1 &&
    Number.isSafeInteger(app.pid) && app.pid > 1 && app.ageSeconds >= 3600 &&
    typeof app.path === 'string' && /\/ELO QA\.app\/Contents\/MacOS\/ELO QA$/.test(app.path)
}

// Keep the original NSRunningApplication instance for termination. Never send
// a signal to a PID obtained from a previous process list.
function macProbes(deadline, { allowUser = 'elo-qa' } = {}) {
  const expectedHome = `/Users/${allowUser}`
  function run(file, ...args) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Error('timeout')
    return execFileSync(file, args, {
      encoding: 'utf8', timeout: remaining, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }
  function jxa(source, ...args) {
    return JSON.parse(run('/usr/bin/osascript', '-l', 'JavaScript', '-e',
      "ObjC.import('AppKit'); function run(argv) { " + source + ' }', ...args))
  }
  function apps(id, target = null) {
    return jxa(`
      const found = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0])
      const result = []
      for (let i = 0; i < found.count; i++) {
        const app = found.objectAtIndex(i)
        const pid = app.processIdentifier
        const path = ObjC.unwrap(app.executableURL.path)
        const started = app.launchDate.timeIntervalSince1970
        const bundleId = ObjC.unwrap(app.bundleIdentifier)
        if (argv[1]) {
          const expected = JSON.parse(argv[1])
          if (pid === expected.pid && started === expected.started &&
              path === expected.path && bundleId === expected.bundleId) {
            if (!app.terminate) return 'false'
            for (let attempt = 0; attempt < 30; attempt++) {
              if (app.terminated) return 'true'
              $.NSThread.sleepForTimeInterval(0.1)
            }
            return 'false'
          }
        } else {
          result.push({pid, path, started, bundleId})
        }
      }
      return JSON.stringify(argv[1] ? false : result)
    `, id, target ? JSON.stringify(target) : '')
  }
  return {
    platform: () => process.platform,
    user() {
      const user = userInfo()
      if (user.username !== allowUser) return user
      return {
        ...user, envHome: process.env.HOME, realHome: realpathSync(expectedHome),
        owner: statSync(expectedHome).uid, admin: run('/usr/bin/id', '-Gn').split(/\s+/).includes('admin'),
        privateData: ['.moshi', 'Library', 'Library/Keychains'].every(name => {
          const path = join(expectedHome, name)
          try {
            return realpathSync(path) === path && statSync(path).uid === user.uid
          } catch (error) {
            return error.code === 'ENOENT'
          }
        }),
      }
    },
    displays: () => jxa('return JSON.stringify(Number($.NSScreen.screens.count))'),
    unlocked() {
      if (statSync('/dev/console').uid !== process.getuid()) return false
      return jxa(`
        ObjC.import('CoreGraphics')
        const active = ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary())
        return JSON.stringify(!!active && active.kCGSSessionOnConsoleKey === true &&
          active.kCGSSessionUserNameKey === argv[0] && active.kCGSSessionLoginDoneKey === true &&
          (active.CGSSessionScreenIsLocked === false || active.CGSSessionScreenIsLocked === undefined))
      `, allowUser)
    },
    screenshot() {
      const dir = mkdtempSync(join(tmpdir(), 'elo-screen-'))
      try {
        const png = join(dir, 'screen.png')
        const bmp = join(dir, 'screen.bmp')
        run('/usr/sbin/screencapture', '-xm', png)
        run('/usr/bin/sips', '-s', 'format', 'bmp', png, '--out', bmp)
        return nonBlack(readFileSync(bmp))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    diskGB() {
      const fields = run('/bin/df', '-kP', expectedHome).split('\n').at(-1).split(/\s+/)
      return Number(fields[3]) / 1024 ** 2
    },
    orphans(id) {
      return apps(id).map(app => {
        const [uid, ppid] = run('/bin/ps', '-p', String(app.pid), '-o', 'uid=,ppid=').split(/\s+/).map(Number)
        return { ...app, uid, ppid, ageSeconds: Date.now() / 1000 - app.started }
      })
    },
    quit: app => apps(app.bundleId, app),
  }
}

export function nonBlack(data) {
  const offset = data.readUInt32LE(10)
  const width = data.readInt32LE(18)
  const height = Math.abs(data.readInt32LE(22))
  const bytes = data.readUInt16LE(28) / 8
  const stride = Math.ceil(width * bytes / 4) * 4
  if (data.toString('ascii', 0, 2) !== 'BM' || offset < 54 || width <= 0 || !height ||
      ![3, 4].includes(bytes) || data.readUInt32LE(30) !== 0 ||
      offset + stride * height > data.length) throw Error('unsupported bitmap')
  for (let y = 0; y < height; y++) {
    for (let x = 0, i = offset + y * stride; x < width; x++, i += bytes) {
      if (data[i] || data[i + 1] || data[i + 2]) return true
    }
  }
  return false
}

export function preflight({ checkGui = false, minDiskGB = 15, qaBundleId = QA_ID,
  dryRunCleanup = false, allowUser = 'elo-qa' } = {}, probes = macProbes(Date.now() + 14500, { allowUser })) {
  const reasons = []
  const checks = {}
  function check(name, probe, valid, failure) {
    try {
      const value = probe()
      checks[name] = value
      if (valid(value)) return true
      reasons.push('env:' + failure)
    } catch {
      reasons.push('env:' + name + '-probe-failed')
    }
    return false
  }
  const result = () => ({ status: reasons.length ? 'incomplete' : 'ready', reasons, checks })
  if (!check('platform', probes.platform, p => p === 'darwin', 'unsupported-platform')) return result()
  if (!check('isolation', () => isolated(probes.user(), { allowUser }), Boolean, 'unsafe-home')) return result()
  if (!check('config', () => Number.isFinite(minDiskGB) && minDiskGB >= 15 &&
      typeof qaBundleId === 'string' && /^(?:[a-zA-Z0-9-]+\.)+qa$/.test(qaBundleId),
      Boolean, 'invalid-config')) return result()
  const display = check('displays', probes.displays, n => Number.isInteger(n) && n >= 1, 'no-display')
  const unlocked = check('unlocked', probes.unlocked, v => v === true, 'screen-locked')
  if (checkGui && display && unlocked) {
    check('screenshot', probes.screenshot, v => v === true, 'black-screen')
  }
  check('disk', probes.diskGB, gb => Number.isFinite(gb) && gb >= minDiskGB, 'low-disk')
  if (!reasons.length) {
    checks.cleanup = { dryRun: dryRunCleanup, candidates: [], requested: [] }
    try {
      for (const app of probes.orphans(qaBundleId)) {
        if (!eligible(app, qaBundleId, process.getuid())) continue
        checks.cleanup.candidates.push(app.pid)
        if (!dryRunCleanup) {
          if (!probes.quit(app)) throw Error('quit rejected')
          checks.cleanup.requested.push(app.pid)
        }
      }
    } catch {
      reasons.push('env:cleanup-failed')
    }
  }
  return result()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      json: { type: 'boolean' }, 'check-gui': { type: 'boolean' },
      'min-disk-gb': { type: 'string', default: '15' },
      'qa-bundle-id': { type: 'string' }, 'dry-run-cleanup': { type: 'boolean' },
      'allow-user': { type: 'string', default: 'elo-qa' },
    } })
    const report = preflight({
      checkGui: values['check-gui'], minDiskGB: Number(values['min-disk-gb']),
      qaBundleId: values['qa-bundle-id'], dryRunCleanup: values['dry-run-cleanup'],
      allowUser: values['allow-user'],
    })
    console.log(JSON.stringify(report, null, values.json ? 0 : 2))
    process.exitCode = report.status === 'ready' ? 0 : 1
  } catch {
    console.log(JSON.stringify({ status: 'incomplete', reasons: ['env:invalid-arguments'], checks: {} }))
    process.exitCode = 2
  }
}
