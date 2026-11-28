import { diffArrays } from 'diff'
import { describe, expect, it } from 'vitest'
import { lineChanges, MAX_EDIT_DISTANCE } from './diff.ts'
import type { Change } from './diff.ts'

function apply(from: readonly string[], to: readonly string[], changes: readonly Change[]): string[] {
  const out: string[] = []
  let at = 0
  for (const change of changes) {
    out.push(...from.slice(at, change.o0), ...to.slice(change.x0, change.x1))
    at = change.o1
  }
  return [...out, ...from.slice(at)]
}

function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % below
  }
}

const numbered = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix} ${index}\n`)

describe('lineChanges', () => {
  it('folds a removed part and the added part after it into one change', () => {
    const { changes, coarse } = lineChanges(['a\n', 'b\n', 'c\n', 'd\n'], ['a\n', 'B\n', 'B2\n', 'c\n'])
    expect(changes).toEqual([
      { o0: 1, o1: 2, x0: 1, x1: 3 },
      { o0: 3, o1: 4, x0: 4, x1: 4 },
    ])
    expect(coarse).toBe(false)
  })

  it('finds no change between equal texts, the empty ones included', () => {
    expect(lineChanges([], []).changes).toEqual([])
    expect(lineChanges(['a\n'], ['a\n']).changes).toEqual([])
  })

  it('compares whole lines with ===: a missing final newline and a CR are differences', () => {
    expect(lineChanges(['a\n', 'b\n'], ['a\n', 'b']).changes).toEqual([{ o0: 1, o1: 2, x0: 1, x1: 2 }])
    expect(lineChanges(['a\n'], ['a\r\n']).changes).toEqual([{ o0: 0, o1: 1, x0: 0, x1: 1 }])
  })

  it('is exact and ordered for generated pairs; falsified by a pair whose changes do not turn one text into the other', () => {
    const next = random(7)
    for (let round = 0; round < 300; round++) {
      const alphabet = [2, 4, 12][round % 3]
      const line = () => `${String.fromCharCode(97 + next(alphabet))}\n`
      const from = Array.from({ length: next(25) }, line)
      const to = Array.from({ length: next(25) }, line)
      const { changes, coarse } = lineChanges(from, to)
      expect(coarse).toBe(false)
      expect(apply(from, to, changes)).toEqual(to)
      for (const [index, change] of changes.entries()) {
        expect(change.o1 - change.o0 + change.x1 - change.x0).toBeGreaterThan(0)
        if (index > 0) {
          const before = changes[index - 1]
          expect(change.o0).toBeGreaterThan(before.o1)
          expect(change.o0 - before.o1).toBe(change.x0 - before.x1)
        }
      }
    }
  })

  it('is the alignment diffArrays picks; falsified by a pair where another line is kept', () => {
    const next = random(11)
    for (let round = 0; round < 200; round++) {
      const line = () => `${String.fromCharCode(97 + next(3))}\n`
      const from = Array.from({ length: next(20) }, line)
      const to = Array.from({ length: next(20) }, line)
      const removed: number[] = []
      const added: number[] = []
      let o = 0
      let x = 0
      for (const part of diffArrays(from, to)) {
        for (let k = 0; k < part.count; k++) {
          if (part.removed) removed.push(o++)
          else if (part.added) added.push(x++)
          else [o, x] = [o + 1, x + 1]
        }
      }
      const { changes } = lineChanges(from, to)
      const range = (start: number, end: number) => Array.from({ length: end - start }, (_, k) => start + k)
      expect(changes.flatMap((change) => range(change.o0, change.o1))).toEqual(removed)
      expect(changes.flatMap((change) => range(change.x0, change.x1))).toEqual(added)
    }
  })

  // The choice among equal-cost alignments is part of the expected head's definition.
  // If an upgrade of the diff package moves any of these, old links show another delta.
  it('pins the choice among equal-cost alignments; falsified by any other block list for these pairs', () => {
    const chars = (text: string) => [...text].map((char) => `${char}\n`)
    const blocks = (from: string, to: string) => lineChanges(chars(from), chars(to)).changes.map((c) => [c.o0, c.o1, c.x0, c.x1])
    expect(blocks('aba', 'a')).toEqual([[1, 3, 1, 1]])
    expect(blocks('a', 'aba')).toEqual([[1, 1, 1, 3]])
    expect(blocks('ab', 'ba')).toEqual([[0, 1, 0, 0], [2, 2, 1, 2]])
    expect(blocks('}}', '}x}}')).toEqual([[1, 1, 1, 2], [2, 2, 3, 4]])
    expect(blocks('xaxbx', 'xbxaxx')).toEqual([[1, 1, 1, 3], [3, 4, 5, 5]])
    expect(blocks('abcabba', 'cbabac')).toEqual([[0, 2, 0, 0], [3, 3, 1, 2], [5, 6, 4, 4], [7, 7, 5, 6]])
  })

  it('stays fine up to the budget and turns coarse one edit beyond it', () => {
    const half = MAX_EDIT_DISTANCE / 2
    const atBudget = lineChanges(numbered(half, 'old'), numbered(half, 'new'))
    expect(atBudget.coarse).toBe(false)
    const beyond = lineChanges(numbered(half + 1, 'old'), numbered(half, 'new'))
    expect(beyond.coarse).toBe(true)
  })

  it('beyond the budget gives one block between the common ends, still exact', () => {
    const from = ['head\n', ...numbered(4000, 'old'), 'tail 1\n', 'tail 2\n']
    const to = ['head\n', ...numbered(3500, 'new'), 'tail 1\n', 'tail 2\n']
    const { changes, coarse } = lineChanges(from, to)
    expect(coarse).toBe(true)
    expect(changes).toEqual([{ o0: 1, o1: 4001, x0: 1, x1: 3501 }])
    expect(apply(from, to, changes)).toEqual(to)
  })

  it('counts edits and never time: a pair the shortcut cannot judge still ends coarse, by the search itself', () => {
    // The same lines in reverse order: every line is on both sides, and the edit distance is 2n - 2.
    const from = numbered(3100, 'line')
    const to = [...from].reverse()
    const { changes, coarse } = lineChanges(from, to)
    expect(coarse).toBe(true)
    expect(changes).toEqual([{ o0: 0, o1: 3100, x0: 0, x1: 3100 }])
  })

  it('takes the shortcut only where diffArrays would give up; falsified by a coarse answer for a distance within the budget', () => {
    const from = numbered(5000, 'line')
    const to = [...from.slice(0, 1000), ...numbered(2000, 'new'), ...from.slice(4000)]
    const { changes, coarse } = lineChanges(from, to)
    expect(coarse).toBe(false)
    expect(changes).toEqual([{ o0: 1000, o1: 4000, x0: 1000, x1: 3000 }])
  })
})
