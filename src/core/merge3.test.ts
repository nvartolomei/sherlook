import { describe, expect, it } from 'vitest'
import { merge3 } from './merge3.ts'

function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % below
  }
}

describe('merge3', () => {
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

    it('every line of E is the line it names in H1’s file or in B2’s, and the indexes rise; falsified by an index that holds other text or comes out of order', () => {
      const rising = (indexes: number[]) => indexes.every((index, at) => at === 0 || index > indexes[at - 1])
      for (const { o, a, u } of cases) {
        const { lines } = merge3(o, a, u)
        for (const line of lines) {
          expect(line.h1 !== undefined || line.b2 !== undefined).toBe(true)
          if (line.h1 !== undefined) expect(a[line.h1]).toBe(line.text)
          if (line.b2 !== undefined) expect(u[line.b2]).toBe(line.text)
        }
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
