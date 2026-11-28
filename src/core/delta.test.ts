import { describe, expect, it } from 'vitest'
import { CONTEXT_LINES, deltaOfRuns, diffSides, fileLines } from './delta.ts'
import { lineChanges } from './diff.ts'
import type { Delta, DiffLine } from './types.ts'

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}\n`)
const replaced = (lines: readonly string[], changes: Record<number, string[]>) => lines.flatMap((line, index) => changes[index + 1] ?? [line])

/// "3|3" for context with its left and right line numbers, "-4" for a removed line, "+4" for an added one.
const sketch = (line: DiffLine) => (line.op === 'context' ? `${line.left.line}|${line.right.line}` : line.op === 'removed' ? `-${line.left.line}` : `+${line.right.line}`)
const hunksOf = (delta: Delta) => (delta.kind === 'lines' ? delta.hunks.map((hunk) => hunk.lines.map(sketch).join(' ')) : [])

function diff(from: readonly string[], to: readonly string[]) {
  return diffSides(fileLines(from, 'h1'), fileLines(to, 'h2'), { coarse: false })
}

describe('diffSides and deltaOfRuns', () => {
  it('give "none" for equal sides and never a line delta without hunks', () => {
    expect(diff(numbered(5), numbered(5)).delta).toEqual({ kind: 'none' })
    expect(diff([], []).delta).toEqual({ kind: 'none' })
    expect(deltaOfRuns(fileLines([], 'h1'), fileLines([], 'h2'), [])).toEqual({ kind: 'none' })
  })

  it('draw three lines of context on each side of a run, fewer at the ends of the file', () => {
    expect(CONTEXT_LINES).toBe(3)
    const from = numbered(20)
    expect(hunksOf(diff(from, replaced(from, { 10: ['changed\n'] })).delta)).toEqual(['7|7 8|8 9|9 -10 +10 11|11 12|12 13|13'])
    expect(hunksOf(diff(from, replaced(from, { 2: ['changed\n'] })).delta)).toEqual(['1|1 -2 +2 3|3 4|4 5|5'])
    expect(hunksOf(diff(from, replaced(from, { 20: [] })).delta)).toEqual(['17|17 18|18 19|19 -20'])
    expect(hunksOf(diff(from, ['new first\n', ...from]).delta)).toEqual(['+1 1|2 2|3 3|4'])
  })

  it('join runs fewer than seven lines apart into one hunk and keep runs seven apart in two', () => {
    const from = numbered(30)
    const sixApart = diff(from, replaced(from, { 5: ['a\n'], 12: ['b\n'] })).delta
    expect(hunksOf(sixApart)).toEqual(['2|2 3|3 4|4 -5 +5 6|6 7|7 8|8 9|9 10|10 11|11 -12 +12 13|13 14|14 15|15'])
    const sevenApart = diff(from, replaced(from, { 5: ['a\n'], 13: ['b\n'] })).delta
    expect(hunksOf(sevenApart)).toEqual(['2|2 3|3 4|4 -5 +5 6|6 7|7 8|8', '10|10 11|11 12|12 -13 +13 14|14 15|15 16|16'])
  })

  it('number each side where it stands, so the two columns drift apart after a run that grows the file', () => {
    const from = numbered(12)
    const { delta } = diff(from, replaced(from, { 3: ['x\n', 'y\n', 'z\n'], 9: [] }))
    expect(hunksOf(delta)).toEqual(['1|1 2|2 -3 +3 +4 +5 4|6 5|7 6|8 7|9 8|10 -9 10|11 11|12 12|13'])
    expect(delta).toMatchObject({ added: 3, removed: 2, addedFromUpstream: 0 })
  })

  it('number a range of a file from where the range starts', () => {
    const left = fileLines(['b\n', 'c\n'], 'b1', 41)
    const right = fileLines(['b\n', 'C\n'], 'b2', 7)
    const { delta } = diffSides(left, right, { coarse: false })
    expect(delta.kind === 'lines' && delta.hunks[0].lines).toEqual([
      { op: 'context', text: 'b\n', left: { at: 'b1', line: 42 }, right: { at: 'b2', line: 8 } },
      { op: 'removed', text: 'c\n', left: { at: 'b1', line: 43 }, conflict: null, endingOnly: false },
      { op: 'added', text: 'C\n', right: { at: 'b2', line: 9 }, conflict: null, endingOnly: false, origin: 'new' },
    ])
  })

  it('mark removed line i and added line i of a run when they differ only in their ending, and no other pair', () => {
    const { delta } = diff(['a\n', 'b\n', 'c\n', 'd'], ['a\r\n', 'B\n', 'c\n', 'd\n', 'e\n'])
    const changed = delta.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.op !== 'context') : []
    expect(changed.map((line) => [line.op, line.text, line.endingOnly])).toEqual([
      ['removed', 'a\n', true],
      ['removed', 'b\n', false],
      ['added', 'a\r\n', true],
      ['added', 'B\n', false],
      ['removed', 'd', true],
      ['added', 'd\n', true],
      ['added', 'e\n', false],
    ])
  })

  it('carry marks only where the caller gives them: a conflict index per run, and upstream’s lines only inside a conflict', () => {
    const from = numbered(20)
    const to = replaced(from, { 3: ['x\n', 'y\n'], 15: ['z\n'] })
    const { changes } = lineChanges(from, to)
    const delta = deltaOfRuns(fileLines(from, 'h1'), fileLines(to, 'h2'), changes, CONTEXT_LINES, (run) => ({ conflict: run === 0 ? 4 : null, upstream: (index) => index === 3 || index === 15 }))
    const changed = delta.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.op !== 'context') : []
    expect(changed.map((line) => [line.text, line.conflict, line.op === 'added' ? line.origin : null])).toEqual([
      ['line 3\n', 4, null],
      ['x\n', 4, 'new'],
      ['y\n', 4, 'upstream'],
      ['line 15\n', null, null],
      ['z\n', null, 'new'],
    ])
    expect(delta).toMatchObject({ added: 3, addedFromUpstream: 1, removed: 2 })
  })

  it('say which lines of the right side the diff keeps', () => {
    const from = numbered(6)
    const { keeps } = diff(from, replaced(from, { 2: ['x\n', 'y\n'], 5: [] }))
    expect([0, 1, 2, 3, 4, 5].map((index) => keeps(index))).toEqual([true, false, false, true, true, true])
  })

  it('note a diff that passed the edit budget, and only then', () => {
    const note = { coarse: false }
    diffSides(fileLines(numbered(10), 'h1'), fileLines(numbered(11), 'h2'), note)
    expect(note.coarse).toBe(false)
    const other = Array.from({ length: 6100 }, (_, index) => `other ${index}\n`)
    const { delta } = diffSides(fileLines(numbered(10), 'h1'), fileLines(other, 'h2'), note)
    expect(note.coarse).toBe(true)
    expect(delta).toMatchObject({ added: 6100, removed: 10 })
  })
})
