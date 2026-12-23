import { describe, expect, it } from 'vitest'
import { HeadlessEmulator } from '../headless-emulator'
import { parseFileUriPath, parseFileUriPathParts } from '../osc7-file-uri'
import { TerminalOscCwdTitleScanner } from '../terminal-osc-cwd-title-scanner'

describe('OSC 7 file URIs', () => {
  it.each([
    ['file:///C:/path/to/dir', 'C:\\path\\to\\dir'],
    ['file:///D:/', 'D:\\'],
    ['file:///D:', 'D:\\'],
    ['file://localhost/E:/project%20one', 'E:\\project one'],
    ['file:///C:\\path with space\\folder#?%', 'C:\\path with space\\folder#?%'],
    ['file:///C:%5Cpath%5Cto%5Cdir', 'C:\\path\\to\\dir'],
    ['file://server/share/project', '\\\\server\\share\\project'],
    ['file://server\\share\\project#one', '\\\\server\\share\\project#one']
  ])('parses the Windows path in %s', (uri, expected) => {
    expect(parseFileUriPath(uri, { pathFlavor: 'win32' })).toBe(expected)
  })

  it('preserves POSIX paths and remote POSIX authorities', () => {
    expect(parseFileUriPathParts('file://linux-host/home/me/project#?%', { pathFlavor: 'posix' }))
      .toEqual({ path: '/home/me/project#?%', hostname: 'linux-host' })
    expect(parseFileUriPath('file://linux-host/var/log', {
      pathFlavor: 'win32', remotePosixAuthority: true
    })).toBe('/var/log')
    expect(parseFileUriPath('file:///C:/directory', { pathFlavor: 'posix' })).toBe('/C:/directory')
  })

  it('updates the scanner on a split OSC and preserves the last CWD on invalid input', () => {
    const scanner = new TerminalOscCwdTitleScanner({ pathFlavor: 'win32' })
    scanner.scan('\x1b')
    scanner.scan(']7;file:///C:\\work')
    scanner.scan('space\x1b')
    scanner.scan('\\\x1b]0;Project\x07')
    expect(scanner.cwd).toBe('C:\\workspace')
    expect(scanner.lastTitle).toBe('Project')
    scanner.scan('\x1b]7;file:///C:/bad%00value\x07\x1b]7;https://example.org\x07')
    expect(scanner.cwd).toBe('C:\\workspace')
  })

  it('uses the host path flavor when recording a live terminal snapshot', () => {
    const emulator = new HeadlessEmulator({ cols: 80, rows: 24 })
    try {
      void emulator.write('\x1b]7;file:///C:/workspace\x07')
      expect(emulator.getSnapshot().cwd).toBe(process.platform === 'win32' ? 'C:\\workspace' : '/C:/workspace')
    } finally {
      emulator.dispose()
    }
  })
})
