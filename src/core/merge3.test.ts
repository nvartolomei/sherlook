import { describe, expect, it } from 'vitest'
import { merge3 } from './merge3.ts'
import type { Merge } from './merge3.ts'

/// One-letter lines: 'abc' is three lines.
const file = (letters: string) => [...letters].map((letter) => `${letter}\n`)
const text = (merge: Merge) => merge.lines.map((line) => line.text.trimEnd()).join('')
const origins = (merge: Merge) => merge.lines.map((line) => `${line.text.trimEnd()}:${line.h1 ?? '-'}:${line.b2 ?? '-'}`)

function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % below
  }
}

describe('merge3', () => {
  it('takes the side that changed a group; the other side’s lines keep both indexes', () => {
    const merge = merge3(file('abcde'), file('abXde'), file('abcde'))
    expect(text(merge)).toBe('abXde')
    expect(origins(merge)).toEqual(['a:0:0', 'b:1:1', 'X:2:-', 'd:3:3', 'e:4:4'])
    expect(merge.conflicts).toEqual([])
  })

  it('marks a line that only upstream wrote as standing in B2 alone', () => {
    const merge = merge3(file('abc'), file('abc'), file('aUc'))
    expect(origins(merge)).toEqual(['a:0:0', 'U:-:1', 'c:2:2'])
  })

  it('merges changes that neither overlap nor touch', () => {
    const merge = merge3(file('abcde'), file('Abcde'), file('abcdE'))
    expect(text(merge)).toBe('AbcdE')
    expect(merge.conflicts).toEqual([])
  })

  it('numbers lines where they stand after upstream inserted above them', () => {
    const merge = merge3(file('abc'), file('aBc'), file('xyabc'))
    expect(origins(merge)).toEqual(['x:-:0', 'y:-:1', 'a:0:2', 'B:1:-', 'c:2:4'])
  })

  it('takes a change both sides made once, with both indexes and no conflict', () => {
    const merge = merge3(file('abc'), file('aXc'), file('aXc'))
    expect(origins(merge)).toEqual(['a:0:0', 'X:1:1', 'c:2:2'])
    expect(merge.conflicts).toEqual([])
  })

  it('holds V1’s text where both sides changed a line differently, and says where', () => {
    const merge = merge3(file('abc'), file('aXc'), file('aYc'))
    expect(text(merge)).toBe('aXc')
    expect(merge.conflicts).toEqual([{ eStart: 1, eEnd: 2, o: [1, 2], a: [1, 2], u: [1, 2], aWhole: [1, 2], uWhole: [1, 2] }])
  })

  it('treats changes to adjacent lines as one conflict; falsified by a clean merge of touching changes', () => {
    const merge = merge3(file('abcd'), file('aXcd'), file('abYd'))
    expect(text(merge)).toBe('aXcd')
    expect(merge.conflicts).toEqual([{ eStart: 1, eEnd: 3, o: [1, 3], a: [1, 3], u: [1, 3], aWhole: [1, 3], uWhole: [1, 3] }])
  })

  it('treats two insertions at one place as a conflict unless they are equal', () => {
    expect(merge3(file('ab'), file('aXb'), file('aYb')).conflicts).toHaveLength(1)
    expect(merge3(file('ab'), file('aXb'), file('aXb')).conflicts).toHaveLength(0)
    expect(merge3([], file('X'), file('Y')).conflicts).toHaveLength(1)
    expect(merge3([], [], []).lines).toEqual([])
  })

  it('always moves lines equal in A and U out of a conflict’s edges', () => {
    const merge = merge3(file('abcde'), file('aPQRe'), file('aPSRe'))
    expect(origins(merge)).toEqual(['a:0:0', 'P:1:1', 'Q:2:-', 'R:3:3', 'e:4:4'])
    expect(merge.conflicts).toEqual([{ eStart: 2, eEnd: 3, o: [1, 4], a: [2, 3], u: [2, 3], aWhole: [1, 4], uWhole: [1, 4] }])
  })

  it('keeps a conflict whose V1 side is empty: V1 deleted what upstream changed', () => {
    const merge = merge3(file('abc'), file('ac'), file('aYc'))
    expect(text(merge)).toBe('ac')
    expect(merge.conflicts).toEqual([{ eStart: 1, eEnd: 1, o: [1, 2], a: [1, 1], u: [1, 2], aWhole: [1, 1], uWhole: [1, 2] }])
  })

  it('keeps what is left after an equal prefix when upstream inserted more than V1', () => {
    const merge = merge3(file('ab'), file('aXb'), file('aXYb'))
    expect(text(merge)).toBe('aXb')
    expect(merge.conflicts).toEqual([{ eStart: 2, eEnd: 2, o: [1, 1], a: [2, 2], u: [2, 3], aWhole: [1, 2], uWhole: [1, 3] }])
  })

  it('reports a diff beyond the edit budget and stays a merge', () => {
    const base = Array.from({ length: 10 }, (_, index) => `base ${index}\n`)
    const rewritten = Array.from({ length: 6100 }, (_, index) => `new ${index}\n`)
    const merge = merge3(base, rewritten, base.with(2, 'upstream\n'))
    expect(merge.coarse).toBe(true)
    expect(merge.lines.map((line) => line.text)).toEqual(rewritten)
    expect(merge.conflicts).toEqual([{ eStart: 0, eEnd: 6100, o: [0, 10], a: [0, 6100], u: [0, 10], aWhole: [0, 6100], uWhole: [0, 10] }])
    expect(merge3(base, base.with(2, 'v1\n'), base).coarse).toBe(false)
  })

  describe('for generated files with repeated lines', () => {
    const next = random(3)
    const mutate = (lines: readonly string[], tag: string): string[] => {
      const out = [...lines]
      for (let edits = 1 + next(3); edits > 0; edits--) {
        const at = next(out.length + 1)
        const fresh = Array.from({ length: 1 + next(2) }, () => (next(2) === 0 ? `${tag}${next(3)}\n` : `${String.fromCharCode(97 + next(4))}\n`))
        const kind = next(3)
        if (kind === 0) out.splice(at, 0, ...fresh)
        else if (kind === 1) out.splice(at, 1 + next(2))
        else out.splice(at, 1 + next(2), ...fresh)
      }
      return out
    }
    const cases = Array.from({ length: 400 }, (_, round) => {
      const alphabet = [3, 6, 26][round % 3]
      const o = Array.from({ length: 4 + next(20) }, () => `${String.fromCharCode(97 + next(alphabet))}\n`)
      return { o, a: mutate(o, 'A'), u: mutate(o, 'U') }
    })

    it('every line of E is the line it names in H1’s file or in B2’s; falsified by an index that holds other text', () => {
      for (const { o, a, u } of cases) {
        for (const line of merge3(o, a, u).lines) {
          expect(line.h1 !== undefined || line.b2 !== undefined).toBe(true)
          if (line.h1 !== undefined) expect(a[line.h1]).toBe(line.text)
          if (line.b2 !== undefined) expect(u[line.b2]).toBe(line.text)
        }
      }
    })

    it('E keeps the order of both files; falsified by indexes that do not rise', () => {
      for (const { o, a, u } of cases) {
        const { lines } = merge3(o, a, u)
        const rising = (indexes: number[]) => indexes.every((index, at) => at === 0 || index > indexes[at - 1])
        expect(rising(lines.flatMap((line) => (line.h1 === undefined ? [] : [line.h1])))).toBe(true)
        expect(rising(lines.flatMap((line) => (line.b2 === undefined ? [] : [line.b2])))).toBe(true)
      }
    })

    it('a conflict is V1’s lines standing in E, trimmed at both edges, apart from the next one', () => {
      let conflicts = 0
      for (const { o, a, u } of cases) {
        const merge = merge3(o, a, u)
        for (const [index, c] of merge.conflicts.entries()) {
          conflicts++
          expect(merge.lines.slice(c.eStart, c.eEnd)).toEqual(a.slice(c.a[0], c.a[1]).map((line, k) => ({ text: line, h1: c.a[0] + k })))
          expect(c.a[1] - c.a[0] + c.u[1] - c.u[0]).toBeGreaterThan(0)
          if (c.a[0] < c.a[1] && c.u[0] < c.u[1]) {
            expect(a[c.a[0]]).not.toBe(u[c.u[0]])
            expect(a[c.a[1] - 1]).not.toBe(u[c.u[1] - 1])
          }
          expect(a.slice(c.aWhole[0], c.a[0])).toEqual(u.slice(c.uWhole[0], c.u[0]))
          expect(a.slice(c.a[1], c.aWhole[1])).toEqual(u.slice(c.u[1], c.uWhole[1]))
          if (index > 0) {
            expect(c.eStart).toBeGreaterThan(merge.conflicts[index - 1].eEnd)
            expect(c.o[0]).toBeGreaterThan(merge.conflicts[index - 1].o[1])
          }
        }
      }
      expect(conflicts).toBeGreaterThan(100)
    })

    it('a side that changed nothing yields to the other, and equal sides to themselves', () => {
      for (const { o, a, u } of cases) {
        expect(merge3(o, a, o)).toMatchObject({ conflicts: [], lines: a.map((line, index) => expect.objectContaining({ text: line, h1: index })) })
        expect(merge3(o, o, u)).toMatchObject({ conflicts: [], lines: u.map((line, index) => expect.objectContaining({ text: line, b2: index })) })
        expect(merge3(o, a, a)).toMatchObject({ conflicts: [], lines: a.map((line, index) => ({ text: line, h1: index, b2: index })) })
      }
    })

    it('the two sides conflict in the same base lines whichever is called V1; a clean merge is the same text both ways', () => {
      for (const { o, a, u } of cases) {
        const one = merge3(o, a, u)
        const other = merge3(o, u, a)
        expect(other.conflicts.map((c) => c.o)).toEqual(one.conflicts.map((c) => c.o))
        if (one.conflicts.length === 0) expect(other.lines.map((line) => line.text)).toEqual(one.lines.map((line) => line.text))
      }
    })
  })
})
