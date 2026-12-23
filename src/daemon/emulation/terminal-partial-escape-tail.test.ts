import { describe, expect, it } from 'vitest'
import {
  advancePartialEscapeTail,
  advanceTerminalEscapeBoundary,
  extractPartialEscapeTail,
  MAX_PARTIAL_ESCAPE_TAIL_LENGTH,
  openEscapeContinuationLength,
  skipOpenEscapeContinuation
} from './terminal-partial-escape-tail'

const esc = '\x1b'
const bel = '\x07'
const can = '\x18'
const sub = '\x1a'
const st = esc + '\\'

describe('terminal escape tails', () => {
  it.each([
    ['plain text', 'prompt 🐈', ''],
    ['bare ESC', 'prompt' + esc, esc],
    ['ESC intermediate with a C0 control', esc + '(\n', esc + '(\n'],
    ['ESC intermediate final', esc + '(\nB', ''],
    ['ESC C0 execution followed by a final', esc + '\n7', ''],
    ['CAN aborts ESC', esc + can, ''],
    ['SUB aborts ESC intermediate', esc + '(' + sub, ''],
    ['CSI parameters and a C0 control', esc + '[1;\n', esc + '[1;\n'],
    ['CSI final followed by text', esc + '[1;31mred', ''],
    ['SUB aborts CSI', esc + '[12' + sub, ''],
    ['ESC restarts a CSI', esc + '[12' + esc + '[3', esc + '[3'],
    ['pending OSC', esc + ']2;title', esc + ']2;title'],
    ['BEL terminates OSC', esc + ']2;title' + bel, ''],
    ['ST terminates OSC', esc + ']2;title' + st, ''],
    ['CAN aborts OSC', esc + ']2;title' + can, ''],
    ['ESC after OSC is itself pending', esc + ']2;title' + esc, esc],
    ['ESC restarts as CSI after OSC', esc + ']2;title' + esc + '[3', esc + '[3'],
    ['double ESC after OSC', esc + ']2;title' + esc + esc, esc],
    ['SUB after OSC ESC', esc + ']2;title' + esc + sub, ''],
    ['BEL is payload inside DCS', esc + 'P1;2q' + bel, esc + 'P1;2q' + bel],
    ['ST terminates DCS', esc + 'P1;2q' + st, ''],
    ['CAN aborts DCS', esc + 'P1;2q' + can, ''],
    ['ESC after DCS is itself pending', esc + 'P1;2q' + esc, esc],
    ['ESC restarts as OSC after DCS', esc + 'P1;2q' + esc + ']2;', esc + ']2;'],
    ['double ESC after DCS', esc + 'P1;2q' + esc + esc, esc],
    ['SUB after DCS ESC', esc + 'P1;2q' + esc + sub, '']
  ])('extracts the replayable tail for %s', (_name, data, expected) => {
    expect(extractPartialEscapeTail(data)).toBe(expected)
  })

  it('reproduces whole-stream parser state for every split of mixed terminal output', () => {
    const data = 'ready' + esc + '(B' + esc + ']2;rendering🐈' + st +
      esc + 'Pqpayload' + st + esc + '[?25l' + esc + ']2;pending'
    for (let split = 0; split <= data.length; split++) {
      const first = data.slice(0, split)
      const second = data.slice(split)
      expect(advancePartialEscapeTail(advancePartialEscapeTail('', first), second))
        .toBe(esc + ']2;pending')
      expect(advanceTerminalEscapeBoundary(advanceTerminalEscapeBoundary('', first), second))
        .toBe(esc + ']')
    }
    expect(advanceTerminalEscapeBoundary('', 'plain')).toBe('')
  })

  it('bounds incomplete OSC storage and carries a high surrogate across writes', () => {
    const osc = esc + ']2;'
    const atLimit = osc + 'x'.repeat(MAX_PARTIAL_ESCAPE_TAIL_LENGTH - osc.length)
    expect(advancePartialEscapeTail('', atLimit)).toBe(atLimit)
    expect(advancePartialEscapeTail(atLimit, '')).toBe(atLimit)
    expect(advancePartialEscapeTail(atLimit, 'x')).toBe('')
    expect(advancePartialEscapeTail('', 'prompt\ud83d')).toBe('\ud83d')
    expect(advancePartialEscapeTail('\ud83d', '\udc08')).toBe('')
  })
})

describe('terminal escape boundaries when dropping old output', () => {
  it.each([
    ['ground', '', 'keep', 0, ''],
    ['unknown prefix', 'bogus', '', 0, ''],
    ['ESC completes with DECSC', esc, '7keep', 1, ''],
    ['ESC reaches CSI', esc, '[3', -1, esc + '['],
    ['ESC restarts at the next ESC', esc, esc + '[31mkeep', 0, ''],
    ['ESC intermediate completes after C0', esc + ' ', '\nBkeep', 2, ''],
    ['ESC intermediate restarts at ESC', esc + ' ', ' ' + esc + '[m', 1, ''],
    ['CSI abort includes CAN', esc + '[', '12' + can + 'keep', 3, ''],
    ['CSI includes its final byte', esc + '[', '31mkeep', 3, ''],
    ['CSI leaves a new ESC for the caller', esc + '[', '31' + esc + '[mkeep', 2, ''],
    ['OSC consumes BEL', esc + ']', 'caption' + bel + 'keep', 8, ''],
    ['OSC consumes both bytes of ST', esc + ']', 'caption' + st + 'keep', 9, ''],
    ['OSC carries across chunks without retaining payload', esc + ']', 'caption', -1, esc + ']'],
    ['DCS carries BEL as payload until ST', esc + 'P', bel + st + 'keep', 3, ''],
    ['DCS preserves a new ESC', esc + 'P', 'bytes' + esc + '[mkeep', 5, ''],
    ['DCS preserves the first byte of a split ST', esc + 'P', 'bytes' + esc, 5, '']
  ])('skips the correct continuation for %s', (_name, initial, chunk, length, stillOpen) => {
    expect(openEscapeContinuationLength(initial, chunk)).toBe(length)
    expect(skipOpenEscapeContinuation(initial, chunk)).toEqual({
      rest: length === -1 ? '' : chunk.slice(length),
      stillOpen
    })
  })
})
