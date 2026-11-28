import { describe, expect, it } from 'vitest'
import { splitLines } from './lines.ts'

describe('splitLines', () => {
  it.each([
    ['', []],
    ['\n', ['\n']],
    ['\n\n', ['\n', '\n']],
    ['a', ['a']],
    ['a\nb', ['a\n', 'b']],
    ['a\nb\n', ['a\n', 'b\n']],
    ['a\n\nb\n', ['a\n', '\n', 'b\n']],
    ['a\r\nb\rc\n', ['a\r\n', 'b\rc\n']],
    ['a\r\nb\r', ['a\r\n', 'b\r']],
    ['\r', ['\r']],
    ['café\n﻿bom\n', ['café\n', '﻿bom\n']],
  ])('cuts %j after each LF only, keeping each terminator, so the join is the text', (text, lines) => {
    expect(splitLines(text)).toEqual(lines)
    expect(splitLines(text).join('')).toBe(text)
  })
})
