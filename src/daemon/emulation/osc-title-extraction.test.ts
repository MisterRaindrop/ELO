import { describe, expect, it } from 'vitest'
import {
  extractAllOscTitleEntries,
  extractAllOscTitles,
  extractLastOscTitle,
  MAX_OSC_TITLE_CHARS,
  MAX_OSC_TITLES_PER_CHUNK
} from './osc-title-extraction'

const osc = '\x1b]'
const bel = '\x07'
const st = '\x1b\\'

describe('OSC title extraction', () => {
  it('returns no titles for ordinary output and ignores OSC commands other than 0, 1 and 2', () => {
    for (const data of ['plain 🐈 output\x1b[31m', osc + '7;file:///tmp' + st + osc + '22;wrong' + bel]) {
      expect(extractLastOscTitle(data)).toBeNull()
      expect(extractAllOscTitles(data)).toEqual([])
      expect(extractAllOscTitleEntries(data)).toEqual([])
    }
  })

  it('reports all three title commands in order with UTF-16 offsets and preserves a title reset', () => {
    const first = '🐈 prompt' + osc + '0;window 🐈' + bel
    const second = '\r\n' + osc + '1;icon;label' + st
    const third = osc + '2;' + bel
    const data = first + second + third + 'prompt'
    expect(extractAllOscTitleEntries(data)).toEqual([
      { title: 'window 🐈', end: first.length },
      { title: 'icon;label', end: first.length + second.length },
      { title: '', end: first.length + second.length + third.length }
    ])
    expect(extractAllOscTitles(data)).toEqual(['window 🐈', 'icon;label', ''])
    expect(extractLastOscTitle(data)).toBe('')
  })

  it('recovers from malformed and aborted titles and keeps the last complete title before a torn one', () => {
    const good = osc + '2;recovered' + st
    const prefix = osc + '2!bad' + bel + osc + '2;aborted by CSI\x1b[31m' + osc + '2;aborted by OSC'
    const data = prefix + good + osc + '2;incomplete'
    expect(extractLastOscTitle(data)).toBe('recovered')
    expect(extractAllOscTitles(data)).toEqual(['recovered'])
    expect(extractAllOscTitleEntries(data)).toEqual([{ title: 'recovered', end: prefix.length + good.length }])
  })

  it('bounds a long title while keeping its final status and the original frame offset', () => {
    const half = MAX_OSC_TITLE_CHARS / 2
    const head = 'a'.repeat(half)
    const tail = 'z'.repeat(half - 4) + 'DONE'
    const exact = osc + '2;' + head + tail + bel
    const oversized = osc + '2;' + head + 'discard me'.repeat(200) + tail + st
    expect(extractAllOscTitles(exact + oversized)).toEqual([head + tail, head + tail])
    expect(extractAllOscTitleEntries(oversized)).toEqual([{ title: head + tail, end: oversized.length }])
    expect(extractLastOscTitle(oversized)).toBe(head + tail)
  })

  it('retains the newest titles and their original offsets across a full ring wrap', () => {
    const count = MAX_OSC_TITLES_PER_CHUNK * 2 + 3
    let data = ''
    const expected = Array.from({ length: count }, (_, index) => {
      const title = `task ${index}`
      data += osc + '2;' + title + bel
      return { title, end: data.length }
    }).slice(-MAX_OSC_TITLES_PER_CHUNK)
    expect(extractAllOscTitleEntries(data)).toEqual(expected)
    expect(extractAllOscTitles(data)).toEqual(expected.map(({ title }) => title))
    expect(extractLastOscTitle(data)).toBe(expected.at(-1)?.title)
  })
})
