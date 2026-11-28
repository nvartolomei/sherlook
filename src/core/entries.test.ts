import { describe, expect, it } from 'vitest'
import { blobsNeeded, expectedShape, planRow as planRowAt, sameSlot } from './entries.ts'
import type { Entry, ObjectId, RowPaths, RowSlots, Slot } from './types.ts'

const FILE = 0o100644
const EXEC = 0o100755
const LINK = 0o120000

const blob = (tag: string, mode = FILE): Entry => ({ type: 'blob', mode, oid: tag.padEnd(40, '0') as ObjectId })
const submodule = (tag: string): Entry => ({ type: 'commit', mode: 0o160000, oid: tag.padEnd(40, '0') as ObjectId })
const slots = (o: Slot, a: Slot, u: Slot, n: Slot = null): RowSlots => ({ o, a, u, n })
/// The plan of a file that no side moved.
const planRow = (row: RowSlots) => planRowAt(row, { base: 'f', upstream: 'f', old: 'f', new: 'f' })
const needed = (row: RowSlots) => blobsNeeded(row, planRow(row)).map(({ at, entry }) => `${at}:${entry.oid.slice(0, 2)}`)

describe('sameSlot', () => {
  it('compares type, mode and id', () => {
    expect(sameSlot(null, null)).toBe(true)
    expect(sameSlot(blob('aa'), null)).toBe(false)
    expect(sameSlot(blob('aa'), blob('aa'))).toBe(true)
    expect(sameSlot(blob('aa'), blob('aa', EXEC))).toBe(false)
    expect(sameSlot(blob('aa'), blob('ab'))).toBe(false)
    expect(sameSlot(blob('aa'), submodule('aa'))).toBe(false)
  })
})

describe('planRow', () => {
  it('V1 left the entry alone, so E is upstream’s', () => {
    expect(planRow(slots(blob('00'), blob('00'), blob('uu')))).toEqual({ kind: 'settled', e: blob('uu'), from: 'b2' })
    expect(planRow(slots(blob('00'), blob('00'), null))).toEqual({ kind: 'settled', e: null, from: 'b2' })
    expect(planRow(slots(null, null, blob('uu')))).toEqual({ kind: 'settled', e: blob('uu'), from: 'b2' })
  })

  it('numbers E in H1 whenever H1 holds E’s blob', () => {
    expect(planRow(slots(blob('00'), blob('00'), blob('00')))).toEqual({ kind: 'settled', e: blob('00'), from: 'h1' })
    expect(planRow(slots(blob('00'), blob('00'), blob('00', EXEC)))).toEqual({ kind: 'settled', e: blob('00', EXEC), from: 'h1' })
  })

  it('upstream left the entry alone, so E is V1’s', () => {
    expect(planRow(slots(blob('00'), blob('aa'), blob('00')))).toEqual({ kind: 'settled', e: blob('aa'), from: 'h1' })
    expect(planRow(slots(blob('00'), null, blob('00')))).toEqual({ kind: 'settled', e: null, from: 'h1' })
    expect(planRow(slots(null, blob('aa'), null))).toEqual({ kind: 'settled', e: blob('aa'), from: 'h1' })
  })

  it('both sides made the same change', () => {
    expect(planRow(slots(blob('00'), blob('xx'), blob('xx')))).toEqual({ kind: 'settled', e: blob('xx'), from: 'h1' })
    expect(planRow(slots(blob('00'), null, null))).toEqual({ kind: 'settled', e: null, from: 'h1' })
    expect(planRow(slots(null, blob('xx'), blob('xx')))).toEqual({ kind: 'settled', e: blob('xx'), from: 'h1' })
  })

  it('merges mode and content apart, so a chmod and an edit settle without content', () => {
    expect(planRow(slots(blob('00'), blob('00', EXEC), blob('uu')))).toEqual({ kind: 'settled', e: blob('uu', EXEC), from: 'b2' })
    expect(planRow(slots(blob('00'), blob('aa'), blob('00', EXEC)))).toEqual({ kind: 'settled', e: blob('aa', EXEC), from: 'h1' })
    expect(planRow(slots(blob('00'), blob('xx', EXEC), blob('xx')))).toEqual({ kind: 'settled', e: blob('xx', EXEC), from: 'h1' })
  })

  it('three regular files with three contents are merged by lines, with the merged mode', () => {
    expect(planRow(slots(blob('00'), blob('aa'), blob('uu')))).toEqual({ kind: 'merge', mode: FILE })
    expect(planRow(slots(blob('00'), blob('aa', EXEC), blob('uu')))).toEqual({ kind: 'merge', mode: EXEC })
    expect(planRow(slots(blob('00'), blob('aa'), blob('uu', EXEC)))).toEqual({ kind: 'merge', mode: EXEC })
    expect(planRow(slots(blob('00', EXEC), blob('aa'), blob('uu', 0o100664)))).toEqual({ kind: 'merge', mode: FILE })
  })

  it('anything else changed by both sides is a file-level conflict, named by what each side did', () => {
    const sides = (row: RowSlots) => {
      const plan = planRow(row)
      return plan.kind === 'file-conflict' ? `V1 ${plan.sides.v1}, upstream ${plan.sides.upstream}` : plan.kind
    }
    expect(sides(slots(blob('00'), null, blob('uu')))).toBe('V1 deleted, upstream modified')
    expect(sides(slots(blob('00'), blob('aa'), null))).toBe('V1 modified, upstream deleted')
    expect(sides(slots(null, blob('aa'), blob('uu')))).toBe('V1 added, upstream added')
    expect(sides(slots(blob('00'), blob('aa', LINK), blob('uu')))).toBe('V1 type-changed, upstream modified')
    expect(sides(slots(blob('00', LINK), blob('aa', LINK), blob('uu', LINK)))).toBe('V1 modified, upstream modified')
    expect(sides(slots(submodule('00'), submodule('aa'), submodule('uu')))).toBe('V1 modified, upstream modified')
    expect(sides(slots(blob('00'), submodule('aa'), blob('uu')))).toBe('V1 type-changed, upstream modified')
  })

  describe('a rename is a change of the entry', () => {
    const sides = (row: RowSlots, paths: RowPaths) => {
      const plan = planRowAt(row, paths)
      return plan.kind === 'file-conflict' ? `V1 ${plan.sides.v1}, upstream ${plan.sides.upstream}` : plan
    }
    const byV1: RowPaths = { base: 'q', upstream: 'q', old: 'p', new: 'p' }
    const byUpstream: RowPaths = { base: 'q', old: 'q', new: 'r', upstream: 'r' }

    it('against a deletion it is a conflict; falsified by a deletion that wins over a file the other side only moved', () => {
      expect(sides(slots(blob('00'), blob('00'), null), byV1)).toBe('V1 modified, upstream deleted')
      expect(sides(slots(blob('00'), null, blob('00')), { ...byUpstream, old: null })).toBe('V1 deleted, upstream modified')
    })

    it('against an edit it merges: the content is the editing side’s', () => {
      expect(sides(slots(blob('00'), blob('00'), blob('uu')), byV1)).toEqual({ kind: 'settled', e: blob('uu'), from: 'b2' })
      expect(sides(slots(blob('00'), blob('aa'), blob('00')), byUpstream)).toEqual({ kind: 'settled', e: blob('aa'), from: 'h1' })
      expect(sides(slots(blob('00'), blob('aa'), blob('uu')), byV1)).toEqual({ kind: 'merge', mode: FILE })
    })

    it('by both sides to one path is the same change, and to two paths a conflict whatever the contents', () => {
      const both = (upstream: string): RowPaths => ({ base: 'q', old: 'p', new: 'p', upstream })
      expect(sides(slots(blob('00'), blob('00'), blob('00')), both('p'))).toEqual({ kind: 'settled', e: blob('00'), from: 'h1' })
      expect(sides(slots(blob('00'), blob('00'), blob('00')), both('r'))).toBe('V1 modified, upstream modified')
      expect(sides(slots(blob('00'), blob('aa'), blob('uu')), both('r'))).toBe('V1 modified, upstream modified')
    })
  })

  it('never looks at the new head: a = n alone decides nothing', () => {
    for (const n of [null, blob('aa'), blob('uu'), blob('nn')]) {
      expect(planRow(slots(blob('00'), blob('aa'), blob('uu'), n))).toEqual({ kind: 'merge', mode: FILE })
    }
  })
})

describe('expectedShape', () => {
  it('is known from the entries alone for every plan', () => {
    const merged = slots(blob('00'), blob('aa', EXEC), blob('uu'))
    expect(expectedShape(merged, planRow(merged))).toEqual({ type: 'blob', mode: EXEC })
    const conflict = slots(blob('00'), null, blob('uu'))
    expect(expectedShape(conflict, planRow(conflict))).toBeNull()
    const settled = slots(blob('00'), blob('00'), submodule('uu'))
    expect(expectedShape(settled, planRow(settled))).toMatchObject({ type: 'commit' })
  })
})

describe('blobsNeeded', () => {
  it('is nothing when the entries settle the row', () => {
    expect(needed(slots(blob('00'), blob('aa'), blob('00'), blob('aa')))).toEqual([])
    expect(needed(slots(blob('00'), blob('00'), blob('00'), blob('00', EXEC)))).toEqual([])
    expect(needed(slots(blob('00'), null, null, null))).toEqual([])
    expect(needed(slots(blob('00'), blob('00', EXEC), blob('uu'), blob('uu', EXEC)))).toEqual([])
  })

  it('is E’s blob and the new head’s when the entries settle E; with an unchanged base, no base blob', () => {
    expect(needed(slots(blob('00'), blob('aa'), blob('00'), blob('nn')))).toEqual(['h1:aa', 'h2:nn'])
    expect(needed(slots(blob('00'), blob('00'), blob('uu'), blob('nn')))).toEqual(['b2:uu', 'h2:nn'])
    expect(needed(slots(null, null, null, blob('nn')))).toEqual(['h2:nn'])
    expect(needed(slots(null, blob('aa'), null, null))).toEqual(['h1:aa'])
  })

  it('is nothing when either side is a submodule: commit ids are compared, not content', () => {
    expect(needed(slots(submodule('00'), submodule('00'), submodule('00'), submodule('nn')))).toEqual([])
    expect(needed(slots(blob('00'), blob('00'), blob('00'), submodule('nn')))).toEqual([])
  })

  it('is all four files for a content merge and for a file-level conflict, as far as they are blobs', () => {
    expect(needed(slots(blob('00'), blob('aa'), blob('uu'), blob('nn')))).toEqual(['b1:00', 'h1:aa', 'b2:uu', 'h2:nn'])
    expect(needed(slots(blob('00'), blob('aa'), blob('uu'), null))).toEqual(['b1:00', 'h1:aa', 'b2:uu'])
    expect(needed(slots(blob('00'), null, blob('uu'), null))).toEqual(['b1:00', 'b2:uu'])
    expect(needed(slots(blob('00'), submodule('aa'), blob('uu'), blob('nn')))).toEqual(['b1:00', 'b2:uu', 'h2:nn'])
  })
})
