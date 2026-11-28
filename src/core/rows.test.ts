import { describe, expect, it } from 'vitest'
import { formRows } from './rows.ts'
import type { RowIdentity } from './rows.ts'
import type { CommitRole, Entry, ObjectId, RenameHints, Slot } from './types.ts'
import type { TouchedPath } from './walk.ts'

const ROLES = ['b1', 'h1', 'b2', 'h2'] as const

/// A two-character tag stands for a blob; the same tag is the same blob.
const blob = (tag: string): Entry => ({ type: 'blob', mode: 0o100644, oid: tag.padEnd(40, '0') as ObjectId })
const tagOf = (slot: Slot) => (slot === null ? '--' : slot.oid.slice(0, 2))

function touched(path: string, tags: Partial<Record<CommitRole, string>>): TouchedPath {
  const slot = (role: CommitRole) => (tags[role] === undefined ? null : blob(tags[role]))
  return { path, slots: { b1: slot('b1'), h1: slot('h1'), b2: slot('b2'), h2: slot('h2') } }
}

const hints = (previous: Record<string, string> = {}, complete = true): RenameHints => ({ complete, previous: new Map(Object.entries(previous)) })
const none = hints()

/// "key: base > old, new | o a u n | labels"; a file upstream moved has "base ~ its path in B2"
function shape(row: RowIdentity): string {
  const { o, a, u, n } = row.slots
  const labels = row.labels.map((label) => (label.kind === 'moved' ? `moved ${label.base} > ${label.old}, ${label.new}` : label.kind === 'renamed' ? `renamed from ${label.from}` : label.kind))
  return `${row.key.replace('\u0000', '\\0')}: ${row.paths.base}${row.paths.upstream === row.paths.base ? '' : ` ~ ${row.paths.upstream}`} > ${row.paths.old}, ${row.paths.new} | ${[o, a, u, n].map(tagOf).join(' ')} | ${labels.join('; ')}`
}
const shapes = (paths: TouchedPath[], old: RenameHints, next: RenameHints, upstream = none) => formRows(paths, { old, new: next, upstream }).rows.map(shape)

describe('formRows', () => {
  it('does not follow a rename when either file list may have been cut, and the result says so', () => {
    const renamedInBoth = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('new.c', { h1: 'a1', h2: 'n1' })]
    for (const [old, next] of [[hints({ 'new.c': 'old.c' }, false), hints({ 'new.c': 'old.c' })], [hints({ 'new.c': 'old.c' }), hints({}, false)]]) {
      const { rows, renamesFollowed } = formRows(renamedInBoth, { old, new: next, upstream: none })
      expect(renamesFollowed).toBe(false)
      expect(rows.map(shape)).toEqual(['new.c: new.c > new.c, new.c | -- a1 -- n1 | ', 'old.c: old.c > null, null | o1 -- u1 -- | '])
    }
  })

  it.each([
    [
      'its source still stands in that head: a copy, and the original keeps its row',
      [touched('src.c', { b1: 's0', h1: 's1', b2: 's0', h2: 's2' }), touched('copy.c', { h1: 'c1', h2: 'c2' })],
      { old: hints({ 'copy.c': 'src.c' }), new: hints({ 'copy.c': 'src.c' }) },
      ['copy.c: copy.c > copy.c, copy.c | -- c1 -- c2 | ', 'src.c: src.c > src.c, src.c | s0 s1 s0 s2 | '],
    ],
    [
      'its source is not in that version’s base',
      [touched('late.c', { h2: 'q2' }), touched('new.c', { h1: 'a1', h2: 'n1' })],
      { old: hints({ 'new.c': 'late.c' }), new: none },
      ['late.c: late.c > null, late.c | -- -- -- q2 | ', 'new.c: new.c > new.c, new.c | -- a1 -- n1 | '],
    ],
    [
      'its target stood in that version’s base already',
      [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('new.c', { b1: 'x0', h1: 'a1', b2: 'x0', h2: 'n1' })],
      { old: hints({ 'new.c': 'old.c' }), new: hints({ 'new.c': 'old.c' }) },
      ['new.c: new.c > new.c, new.c | x0 a1 x0 n1 | ', 'old.c: old.c > null, null | o1 -- u1 -- | '],
    ],
  ])('ignores a hint when %s', (_, paths, given, expected) => {
    expect(shapes(paths, given.old, given.new)).toEqual(expected)
  })

  it('gives the second path that names one source in a version a row of its own with no base', () => {
    const paths = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('one.c', { h1: 'a1', h2: 'n1' }), touched('two.c', { h1: 'a2', h2: 'n2' })]
    const both = hints({ 'one.c': 'old.c', 'two.c': 'old.c' })
    expect(shapes(paths, both, both)).toEqual(['old.c: old.c > one.c, one.c | o1 a1 u1 n1 | renamed from old.c', '\\0two.c: null > two.c, two.c | -- a2 -- n2 | '])
  })

  it('lets a version’s own hint claim a source before a borrowed one; falsified by a row that pairs the two borrowed paths', () => {
    const paths = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('n1.c', { h1: 'a1', h2: 'n1' }), touched('n2.c', { h1: 'a2', h2: 'n2' })]
    expect(shapes(paths, hints({ 'n2.c': 'old.c' }), hints({ 'n1.c': 'old.c' }))).toEqual([
      '\\0n1.c: null > n1.c, null | -- a1 -- -- | ',
      'old.c: old.c > n2.c, n1.c | o1 a2 u1 n1 | moved old.c > n2.c, n1.c',
      '\\0n2.c: null > null, n2.c | -- -- -- n2 | ',
    ])
  })

  it('leaves such a path a row of its own when H2 also holds the file in place', () => {
    const paths = [touched('old.c', { b1: 'o1', b2: 'o1', h2: 'n0' }), touched('new.c', { h1: 'a1', h2: 'n1' })]
    expect(shapes(paths, hints({ 'new.c': 'old.c' }), none)).toEqual([
      'new.c: new.c > null, new.c | -- -- -- n1 | ',
      'old.c: old.c > new.c, old.c | o1 a1 o1 n0 | moved old.c > new.c, old.c',
    ])
  })

  describe('a rename made upstream', () => {
    const moved = hints({ 'lib/q.c': 'q.c' })

    it('made by V1 as well is the same change: V1 needs no hint of its own', () => {
      const paths = [touched('q.c', { b1: 'o1' }), touched('lib/q.c', { h1: 'a1', b2: 'u1', h2: 'n1' })]
      expect(shapes(paths, none, none, moved)).toEqual(['q.c: q.c ~ lib/q.c > lib/q.c, lib/q.c | o1 a1 u1 n1 | renamed from q.c'])
    })

    it('beside another rename by V1 is one row; V2 moved the file if it holds it anywhere but at V1’s path', () => {
      const paths = [touched('q.c', { b1: 'o1' }), touched('p.c', { h1: 'a1' }), touched('lib/q.c', { b2: 'u1', h2: 'n1' })]
      expect(shapes(paths, hints({ 'p.c': 'q.c' }), none, moved)).toEqual(['q.c: q.c ~ lib/q.c > p.c, lib/q.c | o1 a1 u1 n1 | moved q.c > p.c, lib/q.c'])
    })

    it('is followed on by V2’s own rename', () => {
      const paths = [touched('q.c', { b1: 'o1', h1: 'a1' }), touched('lib/q.c', { b2: 'u1' }), touched('s.c', { h2: 'n1' })]
      expect(shapes(paths, none, hints({ 's.c': 'lib/q.c' }), moved)).toEqual(['q.c: q.c ~ lib/q.c > q.c, s.c | o1 a1 u1 n1 | moved q.c > q.c, s.c'])
    })

    it('is not followed onto a path where H1 holds another file: both added a file there', () => {
      const paths = [touched('q.c', { b1: 'o1', h1: 'a1' }), touched('lib/q.c', { h1: 'x1', b2: 'u1', h2: 'n1' })]
      expect(shapes(paths, none, none, moved)).toEqual(['lib/q.c: lib/q.c > lib/q.c, lib/q.c | -- x1 u1 n1 | ', 'q.c: q.c > q.c, null | o1 a1 -- -- | '])
    })

    it('is not followed when its trees do not show it, or when upstream’s file list may have been cut, and the result says so', () => {
      const copied = [touched('q.c', { b1: 'o1', h1: 'a1', b2: 'o1', h2: 'a1' }), touched('lib/q.c', { b2: 'u1', h2: 'n1' })]
      expect(shapes(copied, none, none, moved)).toEqual(['lib/q.c: lib/q.c > null, lib/q.c | -- -- u1 n1 | ', 'q.c: q.c > q.c, q.c | o1 a1 o1 a1 | '])
      const paths = [touched('q.c', { b1: 'o1', h1: 'a1' }), touched('lib/q.c', { b2: 'u1', h2: 'n1' })]
      const { rows, renamesFollowed, upstreamRenamesFollowed } = formRows(paths, { old: none, new: none, upstream: hints({ 'lib/q.c': 'q.c' }, false) })
      expect(rows.map(shape)).toEqual(['lib/q.c: lib/q.c > null, lib/q.c | -- -- u1 n1 | ', 'q.c: q.c > q.c, null | o1 a1 -- -- | '])
      expect([renamesFollowed, upstreamRenamesFollowed]).toEqual([true, false])
    })
  })

  it('for generated paths and hints, puts every entry in exactly one row, at the path the row names for it', () => {
    let state = 9
    const next = (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
      return state % below
    }
    const names = ['a', 'b', 'c', 'd', 'e', 'f']
    for (let round = 0; round < 500; round++) {
      const paths = names.flatMap((name) => {
        const tags = Object.fromEntries(ROLES.filter(() => next(2) === 0).map((role) => [role, `${name}${next(3)}`]))
        return Object.keys(tags).length > 0 ? [touched(name, tags)] : []
      })
      const randomHints = () => hints(Object.fromEntries(Array.from({ length: next(4) }, () => [names[next(6)], names[next(6)]])), next(8) > 0)
      const { rows } = formRows(paths, { old: randomHints(), new: randomHints(), upstream: randomHints() })

      const pathFor = (row: RowIdentity, role: CommitRole) =>
        role === 'h1' ? row.paths.old : role === 'h2' ? row.paths.new : role === 'b2' ? row.paths.upstream : row.paths.base
      const slotFor = (row: RowIdentity, role: CommitRole) => row.slots[({ b1: 'o', h1: 'a', b2: 'u', h2: 'n' } as const)[role]]
      for (const path of paths) {
        for (const role of ROLES) {
          if (path.slots[role] === null) continue
          const holders = rows.filter((row) => pathFor(row, role) === path.path)
          expect(holders).toHaveLength(1)
          expect(slotFor(holders[0], role)).toBe(path.slots[role])
        }
      }
      for (const row of rows) {
        for (const role of ROLES) {
          const path = pathFor(row, role)
          const held = paths.find((t) => t.path === path)?.slots[role] ?? null
          expect(slotFor(row, role)).toBe(held)
        }
        expect(row.path).toBe(row.paths.new ?? row.paths.old ?? row.paths.base)
        expect(row.key).toBe(row.paths.base ?? `\u0000${row.path}`)
      }
      expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length)
      const order = rows.map((row) => [row.path, row.key])
      expect(order).toEqual([...order].sort(([p1, k1], [p2, k2]) => (p1 < p2 ? -1 : p1 > p2 ? 1 : k1 < k2 ? -1 : k1 > k2 ? 1 : 0)))
    }
  })
})
