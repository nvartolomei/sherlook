import { describe, expect, it } from 'vitest'
import { splitLines, withoutEnding } from './lines.ts'

describe('splitLines', () => {
  it('keeps each terminator with its line; falsified by a join that is not the text', () => {
    for (const text of ['', '\n', 'a', 'a\n', 'a\nb', 'a\n\nb\n', '\n\n', 'a\r\nb\r', '\r', 'café\n﻿bom\n']) {
      expect(splitLines(text).join('')).toBe(text)
    }
  })

  it('gives the empty text no lines and a lone newline one line', () => {
    expect(splitLines('')).toEqual([])
    expect(splitLines('\n')).toEqual(['\n'])
  })

  it('makes a last piece without a newline a line of its own', () => {
    expect(splitLines('a\nb')).toEqual(['a\n', 'b'])
    expect(splitLines('a\nb\n')).toEqual(['a\n', 'b\n'])
  })

  it('tells one blank line from two', () => {
    expect(splitLines('\n')).toHaveLength(1)
    expect(splitLines('\n\n')).toHaveLength(2)
  })

  it('treats a carriage return as content', () => {
    expect(splitLines('a\r\nb\rc\n')).toEqual(['a\r\n', 'b\rc\n'])
  })
})

describe('withoutEnding', () => {
  it('removes one terminator: CRLF, LF or a final CR', () => {
    expect(withoutEnding('a\r\n')).toBe('a')
    expect(withoutEnding('a\n')).toBe('a')
    expect(withoutEnding('a\r')).toBe('a')
    expect(withoutEnding('a')).toBe('a')
    expect(withoutEnding('a\r\r\n')).toBe('a\r')
    expect(withoutEnding('\n')).toBe('')
  })
})
