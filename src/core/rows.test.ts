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
  it('without hints makes each touched path one row, read at that path in all four trees', () => {
    const paths = [touched('b.txt', { b1: 'b0', h1: 'b1', b2: 'b0', h2: 'b2' }), touched('a.txt', { h2: 'a2' })]
    const { rows, renamesFollowed } = formRows(paths, { old: none, new: none, upstream: none })
    expect(rows.map(shape)).toEqual(['a.txt: a.txt > null, a.txt | -- -- -- a2 | ', 'b.txt: b.txt > b.txt, b.txt | b0 b1 b0 b2 | '])
    expect(rows.map((row) => row.path)).toEqual(['a.txt', 'b.txt'])
    expect(renamesFollowed).toBe(true)
  })

  it('makes a path that neither head holds a row with no head path', () => {
    expect(shapes([touched('gone.txt', { b1: 'g0', b2: 'g0' })], none, none)).toEqual(['gone.txt: gone.txt > null, null | g0 -- g0 -- | '])
  })

  describe('a rename', () => {
    const renamedInBoth = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('new.c', { h1: 'a1', h2: 'n1' })]
    const oneRow = ['old.c: old.c > new.c, new.c | o1 a1 u1 n1 | renamed from old.c']

    it('made by both versions is one row, read at the old path in both bases', () => {
      const { rows } = formRows(renamedInBoth, { old: hints({ 'new.c': 'old.c' }), new: hints({ 'new.c': 'old.c' }), upstream: none })
      expect(rows.map(shape)).toEqual(oneRow)
      expect(rows[0].path).toBe('new.c')
    })

    it('is borrowed from the other version when a version’s own trees show the same rename', () => {
      expect(shapes(renamedInBoth, hints({ 'new.c': 'old.c' }), none)).toEqual(oneRow)
      expect(shapes(renamedInBoth, none, hints({ 'new.c': 'old.c' }))).toEqual(oneRow)
    })

    it('made by one version only is one row that names both paths; falsified by a removed row and an added row', () => {
      const paths = [touched('old.c', { b1: 'o1', h1: 'a1', b2: 'u1' }), touched('new.c', { h2: 'n1' })]
      expect(shapes(paths, none, hints({ 'new.c': 'old.c' }))).toEqual(['old.c: old.c > old.c, new.c | o1 a1 u1 n1 | moved old.c > old.c, new.c'])
    })

    it('to different paths in the two versions is one row', () => {
      const paths = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('new1.c', { h1: 'a1' }), touched('new2.c', { h2: 'n1' })]
      const rows = shapes(paths, hints({ 'new1.c': 'old.c' }), hints({ 'new2.c': 'old.c' }))
      expect(rows).toEqual(['old.c: old.c > new1.c, new2.c | o1 a1 u1 n1 | moved old.c > new1.c, new2.c'])
    })

    it('is not followed when either file list may have been cut, and the result says so', () => {
      for (const [old, next] of [[hints({ 'new.c': 'old.c' }, false), hints({ 'new.c': 'old.c' })], [hints({ 'new.c': 'old.c' }), hints({}, false)]]) {
        const { rows, renamesFollowed } = formRows(renamedInBoth, { old, new: next, upstream: none })
        expect(renamesFollowed).toBe(false)
        expect(rows.map(shape)).toEqual(['new.c: new.c > new.c, new.c | -- a1 -- n1 | ', 'old.c: old.c > null, null | o1 -- u1 -- | '])
      }
    })
  })

  describe('a hint is ignored', () => {
    it('when its source is not a touched path: its base entries were never fetched', () => {
      const paths = [touched('copy.c', { h1: 'c1', h2: 'c2' })]
      expect(shapes(paths, hints({ 'copy.c': 'untouched.c' }), hints({ 'copy.c': 'untouched.c' }))).toEqual(['copy.c: copy.c > copy.c, copy.c | -- c1 -- c2 | '])
    })

    it('when its source still stands in that head: a copy, and the original keeps its row', () => {
      const paths = [touched('src.c', { b1: 's0', h1: 's1', b2: 's0', h2: 's2' }), touched('copy.c', { h1: 'c1', h2: 'c2' })]
      const copied = hints({ 'copy.c': 'src.c' })
      expect(shapes(paths, copied, copied)).toEqual(['copy.c: copy.c > copy.c, copy.c | -- c1 -- c2 | ', 'src.c: src.c > src.c, src.c | s0 s1 s0 s2 | '])
    })

    it('when its source is not in that version’s base', () => {
      const paths = [touched('late.c', { h2: 'q2' }), touched('new.c', { h1: 'a1', h2: 'n1' })]
      expect(shapes(paths, hints({ 'new.c': 'late.c' }), none)).toEqual(['late.c: late.c > null, late.c | -- -- -- q2 | ', 'new.c: new.c > new.c, new.c | -- a1 -- n1 | '])
    })

    it('when its target stood in that version’s base already', () => {
      const paths = [touched('old.c', { b1: 'o1', b2: 'u1' }), touched('new.c', { b1: 'x0', h1: 'a1', b2: 'x0', h2: 'n1' })]
      const hinted = hints({ 'new.c': 'old.c' })
      expect(shapes(paths, hinted, hinted)).toEqual(['new.c: new.c > new.c, new.c | x0 a1 x0 n1 | ', 'old.c: old.c > null, null | o1 -- u1 -- | '])
    })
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

  it('keeps two rows apart that end at one path: V1 adds x.c, V2 renames y.c onto x.c', () => {
    const paths = [touched('x.c', { h1: 'x1', h2: 'y2' }), touched('y.c', { b1: 'y0', h1: 'y0', b2: 'y0' })]
    const { rows } = formRows(paths, { old: none, new: hints({ 'x.c': 'y.c' }), upstream: none })
    expect(rows.map(shape)).toEqual(['x.c: x.c > x.c, null | -- x1 -- -- | ', 'y.c: y.c > y.c, x.c | y0 y0 y0 y2 | moved y.c > y.c, x.c'])
    expect(rows.map((row) => row.path)).toEqual(['x.c', 'x.c'])
  })

  it('does not follow a rename onto a path where the other side of the merge holds another file: the two files meet at that path; falsified by a row that leaves upstream’s file out of V1’s', () => {
    const hinted = hints({ 'new.c': 'old.c' })
    const kept = [touched('old.c', { b1: 'o1', b2: 'o1' }), touched('new.c', { h1: 'a1', b2: 'up', h2: 'a1' })]
    expect(shapes(kept, hinted, none)).toEqual(['new.c: new.c > new.c, new.c | -- a1 up a1 | ', 'old.c: old.c > null, null | o1 -- o1 -- | '])
    const dropped = [touched('old.c', { b1: 'o1', b2: 'o1', h2: 'n1' }), touched('new.c', { h1: 'a1', b2: 'up' })]
    expect(shapes(dropped, hinted, none)).toEqual(['new.c: new.c > new.c, null | -- a1 up -- | ', 'old.c: old.c > null, old.c | o1 -- o1 n1 | '])
  })

  it('lets a path of H2 with no base in V2 join the row that holds it in H1: upstream deleted the file V1 renamed; falsified by V1’s file as one row and V2’s as another', () => {
    const paths = [touched('old.c', { b1: 'o1' }), touched('new.c', { h1: 'a1', h2: 'n1' })]
    expect(shapes(paths, hints({ 'new.c': 'old.c' }), none)).toEqual(['old.c: old.c > new.c, new.c | o1 a1 -- n1 | renamed from old.c'])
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

    it('is one row, read at the old path in B1 and at the new path in B2; falsified by a row at each path', () => {
      const paths = [touched('q.c', { b1: 'o1', h1: 'a1' }), touched('lib/q.c', { b2: 'u1', h2: 'n1' })]
      const { rows, upstreamRenamesFollowed } = formRows(paths, { old: none, new: none, upstream: moved })
      expect(rows.map(shape)).toEqual(['q.c: q.c ~ lib/q.c > q.c, lib/q.c | o1 a1 u1 n1 | renamed from q.c'])
      expect(upstreamRenamesFollowed).toBe(true)
    })

    it('keeps a file V1 deleted in the row of the file upstream moved; falsified by V1’s deletion and V2’s file in rows apart', () => {
      const paths = [touched('q.c', { b1: 'o1' }), touched('lib/q.c', { b2: 'o1', h2: 'o1' })]
      expect(shapes(paths, none, none, moved)).toEqual(['q.c: q.c ~ lib/q.c > null, lib/q.c | o1 -- o1 o1 | renamed from q.c'])
    })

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

  it('does not depend on the order its input comes in', () => {
    const paths = [touched('b', { h1: 'b1' }), touched('a', { b1: 'a0', b2: 'a0' }), touched('c', { h2: 'c2' }), touched('d', { b1: 'd0', h1: 'd1', b2: 'd0', h2: 'd1' })]
    const renames = { old: hints({ b: 'a' }), new: hints({ c: 'a' }), upstream: none }
    expect(formRows([...paths].reverse(), renames)).toEqual(formRows(paths, renames))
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
