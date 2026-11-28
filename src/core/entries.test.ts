import { describe, expect, it } from 'vitest'
import { blobsNeeded, expectedShape, planRow as planRowAt } from './entries.ts'
import type { Entry, ObjectId, RowSlots, Slot } from './types.ts'

const FILE = 0o100644
const EXEC = 0o100755
const LINK = 0o120000

const blob = (tag: string, mode = FILE): Entry => ({ type: 'blob', mode, oid: tag.padEnd(40, '0') as ObjectId })
const submodule = (tag: string): Entry => ({ type: 'commit', mode: 0o160000, oid: tag.padEnd(40, '0') as ObjectId })
const slots = (o: Slot, a: Slot, u: Slot, n: Slot = null): RowSlots => ({ o, a, u, n })
/// The plan of a file that no side moved.
const planRow = (row: RowSlots) => planRowAt(row, { base: 'f', upstream: 'f', old: 'f', new: 'f' })

describe('planRow', () => {
  it('numbers E in H1 whenever H1 holds E’s blob, also when upstream changed only the mode', () => {
    expect(planRow(slots(blob('00'), blob('00'), blob('00')))).toEqual({ kind: 'settled', e: blob('00'), from: 'h1' })
    expect(planRow(slots(blob('00'), blob('00'), blob('00', EXEC)))).toEqual({ kind: 'settled', e: blob('00', EXEC), from: 'h1' })
  })

  it('merges mode and content apart: a chmod and an edit settle without content, and three contents merge by lines with the merged mode', () => {
    expect(planRow(slots(blob('00'), blob('00', EXEC), blob('uu')))).toEqual({ kind: 'settled', e: blob('uu', EXEC), from: 'b2' })
    expect(planRow(slots(blob('00'), blob('aa'), blob('00', EXEC)))).toEqual({ kind: 'settled', e: blob('aa', EXEC), from: 'h1' })
    expect(planRow(slots(blob('00'), blob('xx', EXEC), blob('xx')))).toEqual({ kind: 'settled', e: blob('xx', EXEC), from: 'h1' })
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
})

describe('expectedShape', () => {
  it('is known from the entries alone for every plan, a merge carrying the merged mode', () => {
    const merged = slots(blob('00'), blob('aa', EXEC), blob('uu'))
    expect(expectedShape(merged, planRow(merged))).toEqual({ type: 'blob', mode: EXEC })
    const conflict = slots(blob('00'), null, blob('uu'))
    expect(expectedShape(conflict, planRow(conflict))).toBeNull()
    const settled = slots(blob('00'), blob('00'), submodule('uu'))
    expect(expectedShape(settled, planRow(settled))).toMatchObject({ type: 'commit' })
  })
})

describe('blobsNeeded', () => {
  it.each([
    ['V1’s edit settles E', slots(blob('00'), blob('aa'), blob('00'), blob('nn')), ['h1:aa', 'h2:nn']],
    ['upstream’s edit settles E', slots(blob('00'), blob('00'), blob('uu'), blob('nn')), ['b2:uu', 'h2:nn']],
    ['only V2 added the file', slots(null, null, null, blob('nn')), ['h2:nn']],
    ['only V1 added the file', slots(null, blob('aa'), null, null), ['h1:aa']],
    ['V2 holds a submodule where E is a blob', slots(blob('00'), blob('00'), blob('00'), submodule('nn')), []],
    ['V2 bumps a submodule', slots(submodule('00'), submodule('00'), submodule('00'), submodule('nn')), []],
    ['a content merge', slots(blob('00'), blob('aa'), blob('uu'), blob('nn')), ['b1:00', 'h1:aa', 'b2:uu', 'h2:nn']],
    ['a content merge V2 deleted', slots(blob('00'), blob('aa'), blob('uu'), null), ['b1:00', 'h1:aa', 'b2:uu']],
    ['a file-level conflict over a deletion', slots(blob('00'), null, blob('uu'), null), ['b1:00', 'b2:uu']],
    ['a file-level conflict with a submodule', slots(blob('00'), submodule('aa'), blob('uu'), blob('nn')), ['b1:00', 'b2:uu', 'h2:nn']],
  ])('asks only for the blobs the delta needs: %s', (_, row, expected) => {
    expect(blobsNeeded(row, planRow(row)).map(({ at, entry }) => `${at}:${entry.oid.slice(0, 2)}`)).toEqual(expected)
  })
})
