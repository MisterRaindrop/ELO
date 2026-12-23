// Files only this user can have written, for state the daemon acts on (an Agent's resume record, a
// terminal's restore claim): kept in a directory of this user that no one else may write to,
// opened without following links and checked on the opened descriptor, and written through an
// exclusive temporary file of an unpredictable name, or created exclusively.
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { supportsPosixFileModes } from '../endpoint/daemon-private-file-modes'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0

function ownUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

/** A directory of this user, not a link, that no one else can write to. */
export function isPrivateDir(path: string): boolean {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(path)
  } catch {
    return false
  }
  const uid = ownUid()
  return info.isDirectory() && !info.isSymbolicLink() &&
    (!supportsPosixFileModes() || ((uid === undefined || info.uid === uid) && (info.mode & 0o022) === 0))
}

/** The same, created (0700) when missing. */
export function ensurePrivateDir(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      return false
    }
  }
  return isPrivateDir(path)
}

/**
 * The file's text when it is a regular file of this user that only this user can read or write,
 * at most `maxBytes`; undefined otherwise (a link included: it is never followed).
 */
export function readPrivateFile(path: string, maxBytes: number): string | undefined {
  let fd: number
  const posixModes = supportsPosixFileModes()
  let entry: ReturnType<typeof lstatSync> | undefined
  try {
    // Windows uses the profile ACL. Compare the directory entry and opened file
    // because Windows lacks O_NOFOLLOW and a POSIX permission mask.
    if (!posixModes) {
      entry = lstatSync(path)
      if (!entry.isFile()) return undefined
    }
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW)
  } catch {
    return undefined
  }
  try {
    const info = fstatSync(fd)
    const uid = ownUid()
    if (!info.isFile() || info.size > maxBytes) {
      return undefined
    }
    if (posixModes && ((uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0)) {
      return undefined
    }
    if (entry && (entry.dev !== info.dev || entry.ino !== info.ino)) {
      return undefined
    }
    return readFileSync(fd, 'utf8')
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

function writeAll(fd: number, content: string): void {
  const bytes = Buffer.from(content, 'utf8')
  for (let offset = 0; offset < bytes.length; ) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset)
  }
}

/**
 * Replaces `path` with `content` (0600) through a new temporary file beside it: created
 * exclusively under an unpredictable name without following links, then renamed over.
 */
export function writePrivateFile(path: string, content: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  try {
    writeAll(fd, content)
  } catch (error) {
    closeSync(fd)
    rmSync(tmp, { force: true })
    throw error
  }
  closeSync(fd)
  try {
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Publishes complete, synced `content` (0600) only if nothing is at `path`, link or not. A kill
 * while writing leaves only an inert random temporary file, never an incomplete canonical file.
 * The hard link is exclusive (unlike rename): true when published, false on EEXIST; else throws.
 */
export function createExclusiveFile(path: string, content: string): boolean {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(12).toString('hex')}.tmp`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  try {
    try {
      writeAll(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(tmp, path)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  } finally {
    unlinkSync(tmp)
  }
}
