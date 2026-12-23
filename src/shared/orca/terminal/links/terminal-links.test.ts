/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-links.test.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { describe, expect, it } from 'vitest'
import {
  TERMINAL_FILE_LINK_TAP_CONFORMANCE_CASES,
  columnForTerminalFileLinkTap
} from './terminal-file-link-conformance'
import { classifyTerminalOscLinkTarget } from './terminal-osc-link-target'
import {
  extractTerminalFileLinkReadings,
  extractTerminalFileLinks,
  isPathInsideWorktree,
  resolveTerminalFileLink,
  toWorktreeRelativePath
} from './terminal-links'

// Every reading a host that checks files is offered.
function allReadings(lineText: string) {
  const { links, guesses } = extractTerminalFileLinkReadings(lineText)
  return [...links, ...guesses]
}

function readingsAt(lineText: string, column: number) {
  return allReadings(lineText)
    .filter((link) => column >= link.startIndex && column < link.endIndex)
    .map(({ pathText, line, column }) => ({ pathText, line, column }))
}

function pathTexts(lineText: string): string[] {
  return allReadings(lineText).map((link) => link.pathText)
}

describe('terminal path helpers', () => {
  describe('shared terminal file-link tap conformance', () => {
    // Desktop offers every reading at the tap and lets the host's existence check choose.
    it.each(TERMINAL_FILE_LINK_TAP_CONFORMANCE_CASES)('$name', (testCase) => {
      const readings = readingsAt(testCase.lineText, columnForTerminalFileLinkTap(testCase))
      if (testCase.expected) {
        expect(readings).toContainEqual(testCase.expected)
      } else {
        expect(readings).toEqual([])
      }
    })
  })

  it('keeps worktree-relative paths for forward-slash Windows UNC paths', () => {
    expect(isPathInsideWorktree('//server/share/repo/src/file.ts', '\\\\server\\share\\repo')).toBe(
      true
    )
    expect(
      toWorktreeRelativePath('//server/share/repo/src/file.ts', '\\\\server\\share\\repo')
    ).toBe('src/file.ts')

    expect(isPathInsideWorktree('//server/share/repo/src/file.ts', '//Server/Share/Repo')).toBe(
      true
    )
    expect(toWorktreeRelativePath('//server/share/repo/src/file.ts', '//Server/Share/Repo')).toBe(
      'src/file.ts'
    )
  })

  describe('extractTerminalFileLinks bare-filename tokens', () => {
    it('does not treat regular URL hosts as local file paths', () => {
      expect(
        extractTerminalFileLinks(
          'PR opened: https://github.com/stablyai/orca-marketing-website/pull/82'
        )
      ).toEqual([])
    })

    it('does not double-link bare tokens that are part of an already-matched path', () => {
      const paths = pathTexts('./src/file.ts is the entry point')
      expect(paths).toContain('./src/file.ts')
      expect(paths).not.toContain('file.ts')
    })
  })

  describe('extractTerminalFileLinks local path tokens', () => {
    it('keeps Unicode path segments in the detected range', () => {
      expect(extractTerminalFileLinks('/tmp/报告.html').map((link) => link.displayText)).toEqual([
        '/tmp/报告.html'
      ])
      expect(
        extractTerminalFileLinks('docs/café/report.pdf').map((link) => link.displayText)
      ).toEqual(['docs/café/report.pdf'])
    })

    it('does not linkify root-only or relative trailing separator tokens', () => {
      expect(extractTerminalFileLinks('progress 1 / 3')).toEqual([])
      expect(extractTerminalFileLinks('/')).toEqual([])
      expect(extractTerminalFileLinks('./')).toEqual([])
      expect(extractTerminalFileLinks('../')).toEqual([])
      expect(extractTerminalFileLinks('~/')).toEqual([])
      expect(extractTerminalFileLinks('C:\\')).toEqual([])
    })

    // A spaced guess must never hide the plain path; the host keeps whichever exists.

    it('detects framework route paths with bracket and paren segments', () => {
      const links = extractTerminalFileLinks(
        'Error in app/(shop)/products/[productId]/page.tsx:42:7'
      )
      expect(links).toHaveLength(1)
      expect(links[0]).toMatchObject({
        pathText: 'app/(shop)/products/[productId]/page.tsx',
        line: 42,
        column: 7,
        displayText: 'app/(shop)/products/[productId]/page.tsx:42:7'
      })
    })
  })

  it('resolves tilde-prefixed paths against explicit terminal home when cwd is outside home', () => {
    expect(
      resolveTerminalFileLink(
        {
          pathText: '~/Documents/Path/file_name',
          line: null,
          column: null,
          startIndex: 0,
          endIndex: 26,
          displayText: '~/Documents/Path/file_name'
        },
        '/workspace/project',
        '/home/alice'
      )
    ).toEqual({
      absolutePath: '/home/alice/Documents/Path/file_name',
      line: null,
      column: null
    })
  })

  it('keeps a path spanning prose apart from the paths written in it', () => {
    const { links, guesses } = extractTerminalFileLinkReadings(
      '● Wrote ~/x/notes.md. It covers setup and/or teardown.'
    )
    expect(links.map((link) => link.pathText)).toEqual(['~/x/notes.md', 'and/or'])
    expect(guesses.map((link) => link.pathText)).toContain('~/x/notes.md. It covers setup')
  })

  it.each([
    ['docs/README.md:12:3', 'docs/README.md', 12],
    ['/Users/a/My  Folder/file.ts:3', '/Users/a/My  Folder/file.ts', 3],
    ['docs/My  Folder/file.ts', 'docs/My  Folder/file.ts', null]
  ])('takes OSC hyperlink target %s as written', (target, pathText, line) => {
    const osc = classifyTerminalOscLinkTarget(target, {
      windowsPathsFirst: false,
      allowUncHost: false
    })
    expect(osc).toMatchObject({ kind: 'path', link: { pathText, line } })
  })

  it('does not read a malformed URL OSC hyperlink target as a path', () => {
    const osc = classifyTerminalOscLinkTarget('https://exa mple.com', {
      windowsPathsFirst: false,
      allowUncHost: false
    })
    expect(osc).toBeNull()
  })

  describe('plain-text file:// URIs', () => {
    it('does not also emit a bare-path link for the URI body', () => {
      const links = extractTerminalFileLinks('file:///Users/dev/orca/report.html')
      expect(links.map((link) => link.displayText)).toEqual(['file:///Users/dev/orca/report.html'])
    })

    it('stops file:// URIs before CJK punctuation/prose and handles single-slash file:/ URIs', () => {
      expect(extractTerminalFileLinks('file:///tmp/a.ts。现在启动')).toEqual([
        expect.objectContaining({ pathText: '/tmp/a.ts', displayText: 'file:///tmp/a.ts' })
      ])
      expect(extractTerminalFileLinks('file:///tmp/a.ts现在启动')).toEqual([
        expect.objectContaining({ pathText: '/tmp/a.ts', displayText: 'file:///tmp/a.ts' })
      ])
      const singleSlash = extractTerminalFileLinks('file:/tmp/a.ts')
      expect(singleSlash).toEqual([
        expect.objectContaining({ pathText: '/tmp/a.ts', displayText: 'file:/tmp/a.ts' })
      ])
    })
  })

  describe('unified #L location suffixes and percent-encoding (A1.6)', () => {
    it.each([
      ['src/a.ts#L10', 'src/a.ts', 10, null],
      ['src/a.ts#L3C2', 'src/a.ts', 3, 2],
      ['src/a.ts#L3-L5', 'src/a.ts', 3, null],
      ['src/a.ts:3#L4C2', 'src/a.ts', 4, 2],
      ['[查看](src/a.ts#L3C2)', 'src/a.ts', 3, 2],
      ['[查看](src/a.ts#L3-L5)', 'src/a.ts', 3, null],
      ['[查看](src/a.ts:3#L4C2)', 'src/a.ts', 4, 2],
      ['file:///tmp/a.ts#L3C2', '/tmp/a.ts', 3, 2],
      ['file:///tmp/a.ts#L3-L5', '/tmp/a.ts', 3, null],
      ['file:///tmp/a.ts:3#L4C2', '/tmp/a.ts', 4, 2]
    ])('parses %s uniformly', (input, pathText, line, column) => {
      const links = extractTerminalFileLinks(input)
      expect(links).toHaveLength(1)
      expect(links[0]).toMatchObject({ pathText, line, column })
    })

    it('preserves percent-encoded colons instead of misparsing them as line numbers', () => {
      const uriLinks = extractTerminalFileLinks('file:///tmp/a%3A42')
      expect(uriLinks).toHaveLength(1)
      expect(uriLinks[0]).toMatchObject({ pathText: '/tmp/a:42', line: null, column: null })

      const mdLinks = extractTerminalFileLinks('[open](a%3A42)')
      expect(mdLinks).toHaveLength(1)
      expect(mdLinks[0]).toMatchObject({ pathText: 'a:42', line: null, column: null })
    })

    it('unescapes markdown bare filenames and ignores paths inside HTTP query strings', () => {
      expect(extractTerminalFileLinks('[open](my\\_file.md)')[0]).toMatchObject({
        pathText: 'my_file.md'
      })
      expect(extractTerminalFileLinks('https://example.test/?f=src/a.ts')).toEqual([])
    })
  })

  describe('dotfiles, extensionless filenames, balanced parens, and spaced/quoted/escaped paths (A1.5)', () => {
    it('recognizes dotfiles, Taskfile, and balanced trailing parens', () => {
      expect(extractTerminalFileLinks('edit .env now')).toEqual([
        expect.objectContaining({ pathText: '.env' })
      ])
      expect(extractTerminalFileLinks('check Taskfile')).toEqual([
        expect.objectContaining({ pathText: 'Taskfile' })
      ])
      expect(extractTerminalFileLinks('see /tmp/(foo) here')).toEqual([
        expect.objectContaining({ pathText: '/tmp/(foo)' })
      ])
    })

    it('generates candidates for multi-space, quoted, and shell-escaped space paths', () => {
      expect(pathTexts('open src/one  two.ts now')).toContain('src/one  two.ts')
      expect(pathTexts('open "My Folder/foo.ts" now')).toContain('My Folder/foo.ts')
      expect(pathTexts('open /tmp/with\\ space/a.ts now')).toContain('/tmp/with space/a.ts')
    })
  })

  describe('classifyTerminalOscLinkTarget (A2.1)', () => {
    const posixOpts = { windowsPathsFirst: false, allowUncHost: false }

    it.each([
      ['README.md:42', 'README.md', 42, null],
      ['README.md:42:7', 'README.md', 42, 7],
      ['src/a.ts:10:2', 'src/a.ts', 10, 2],
      ['src/a.ts#L3', 'src/a.ts', 3, null],
      ['src/a.ts#L3C2', 'src/a.ts', 3, 2],
      ['src/a.ts#L3-L5', 'src/a.ts', 3, null],
      ['~/foo/bar.md:12:4', '~/foo/bar.md', 12, 4]
    ])('classifies %s as a path with location', (raw, pathText, line, column) => {
      expect(classifyTerminalOscLinkTarget(raw, posixOpts)).toMatchObject({
        kind: 'path',
        link: { pathText, line, column }
      })
    })

    it('still classifies http(s), file://, and rejects unsupported schemes', () => {
      expect(classifyTerminalOscLinkTarget('https://example.com/a', posixOpts)).toEqual({
        kind: 'url',
        url: 'https://example.com/a'
      })
      expect(classifyTerminalOscLinkTarget('file:///tmp/a.ts#L3-L5', posixOpts)).toEqual({
        kind: 'file-url',
        target: { filePath: '/tmp/a.ts', line: 3, column: null }
      })
      expect(classifyTerminalOscLinkTarget('mailto:user@example.com', posixOpts)).toBeNull()
      expect(classifyTerminalOscLinkTarget('javascript:alert(1)', posixOpts)).toBeNull()
      expect(classifyTerminalOscLinkTarget('ssh://host/path', posixOpts)).toBeNull()
    })
  })
})
