import { describe, expect, it } from 'vitest'
import { createMemoryRepo } from '../testing/repo.ts'
import type { Files, MemoryRepo } from '../testing/types.ts'
import type { CommitRole, CommitSha, Slot, TreeLookup, TreeSource, UnknownWhy } from './types.ts'
import { walkTrees } from './walk.ts'

const ROLES = ['b1', 'h1', 'b2', 'h2'] as const
type Trees = Record<CommitRole, Files>

function commit(repo: MemoryRepo, trees: Trees): Record<CommitRole, CommitSha> {
  return { b1: repo.add(trees.b1), h1: repo.add(trees.h1), b2: repo.add(trees.b2), h2: repo.add(trees.h2) }
}

/// `moved`: upstream's rename hints, path in B2 -> path in B1.
async function walk(trees: Trees, moved: Record<string, string> = {}) {
  const repo = createMemoryRepo()
  const commits = commit(repo, trees)
  const sources = repo.sources()
  const levels: number[] = []
  let asked = 0
  const result = await walkTrees(commits, sources.trees, (listings) => levels.push(listings), async () => {
    asked++
    return new Map(Object.entries(moved))
  })
  if ('refusal' in result) throw new Error('refused')
  return { repo, commits, sources, levels, touched: result.touched, asked }
}

/// A source that records every call and answers from another.
function recording(inner: TreeSource) {
  const calls: (readonly TreeLookup[])[] = []
  const source: TreeSource = {
    listTrees(lookups) {
      calls.push(lookups)
      return inner.listTrees(lookups)
    },
  }
  return { source, calls }
}

const sameEntry = (x: Slot, y: Slot) => (x === null || y === null ? x === y : x.type === y.type && x.mode === y.mode && x.oid === y.oid)

function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state % below
  }
}

describe('walkTrees', () => {
  it('never lists a directory that only upstream changed; falsified by a lookup naming it', async () => {
    const repo = createMemoryRepo()
    const commits = commit(repo, {
      b1: { 'f.txt': 'f\n', 'up/deep/g.txt': 'g\n' },
      h1: { 'f.txt': 'f1\n', 'up/deep/g.txt': 'g\n' },
      b2: { 'f.txt': 'f\n', 'up/deep/g.txt': 'g2\n', 'up/more.txt': 'm\n' },
      h2: { 'f.txt': 'f1\n', 'up/deep/g.txt': 'g2\n', 'up/more.txt': 'm\n' },
    })
    const { source, calls } = recording(repo.sources().trees)
    const result = await walkTrees(commits, source)
    expect(result).toMatchObject({ touched: [{ path: 'f.txt' }] })
    expect(calls).toEqual([ROLES.map((role) => ({ commit: commits[role], dir: '' }))])
  })

  it('asks once per level: four root lookups without an id, then each directory where it is a tree, with its id', async () => {
    const repo = createMemoryRepo()
    const commits = commit(repo, {
      b1: { 'a/x.txt': 'x\n', 'b/y.txt': 'y\n' },
      h1: { 'a/x.txt': 'x1\n', 'b/y.txt': 'y\n' },
      b2: { 'a/x.txt': 'x\n', 'b/y.txt': 'y\n', 'c/d/z.txt': 'z\n' },
      h2: { 'a/x.txt': 'x1\n', 'b/y.txt': 'y2\n', 'c/d/z.txt': 'z2\n' },
    })
    const { source, calls } = recording(repo.sources().trees)
    const levels: number[] = []
    await walkTrees(commits, source, (listings) => levels.push(listings))

    const tree = (role: CommitRole, dir: string) => ({ commit: commits[role], dir, oid: repo.entryAt(commits[role], dir)?.oid })
    expect(calls).toEqual([
      ROLES.map((role) => ({ commit: commits[role], dir: '' })),
      [tree('b1', 'a'), tree('h1', 'a'), tree('b2', 'a'), tree('h2', 'a'), tree('b1', 'b'), tree('h1', 'b'), tree('b2', 'b'), tree('h2', 'b'), tree('b2', 'c'), tree('h2', 'c')],
      [tree('b2', 'c/d'), tree('h2', 'c/d')],
    ])
    expect(levels).toEqual([4, 14, 16])
  })

  describe('an unknown listing', () => {
    const trees: Trees = {
      b1: { 'src/f.txt': 'f\n', 'k.txt': 'k\n' },
      h1: { 'src/f.txt': 'f1\n', 'k.txt': 'k\n' },
      b2: { 'src/f.txt': 'f\n', 'k.txt': 'k2\n' },
      h2: { 'src/f.txt': 'f2\n', 'k.txt': 'k2\n' },
    }

    type Hide = [role: CommitRole, dir: string, why?: UnknownWhy]
    type Case = [string, Hide[], { at: CommitRole; dir: string; why: UnknownWhy }]
    it.each<Case>([
      ...ROLES.map((role): Case => [`the root at ${role}`, [[role, '']], { at: role, dir: '', why: 'missing' }]),
      ['a subdirectory that failed', [['h2', 'src', 'failed']], { at: 'h2', dir: 'src', why: 'failed' }],
      ['two of them: the first in lookup order', [['h2', 'src'], ['h1', 'src', 'mismatch']], { at: 'h1', dir: 'src', why: 'mismatch' }],
    ])('refuses the walk, naming the commit, the directory and why: %s', async (_, hides, named) => {
      const repo = createMemoryRepo()
      const commits = commit(repo, trees)
      const sources = repo.sources()
      for (const [role, dir, why] of hides) sources.hideTree(commits[role], dir, why)
      expect(await walkTrees(commits, sources.trees)).toEqual({ refusal: { kind: 'tree-unknown', commit: commits[named.at], ...named } })
    })

    it('is what a source gives that answers fewer lookups than it was asked; falsified by files read as absent', async () => {
      const repo = createMemoryRepo()
      const commits = commit(repo, trees)
      const inner = repo.sources().trees
      const short: TreeSource = { listTrees: async (lookups) => (await inner.listTrees(lookups)).slice(0, 3) }
      expect(await walkTrees(commits, short)).toEqual({
        refusal: { kind: 'tree-unknown', at: 'h2', commit: commits.h2, dir: '', why: 'failed' },
      })
    })
  })

  describe('a file upstream moved', () => {
    const file = 'a\n'
    const trees: Trees = {
      b1: { 'old.c': file, 'k.txt': 'k\n' },
      h1: { 'k.txt': 'k\n' },
      b2: { 'lib/deep/new.c': file, 'lib/other.c': 'x\n', 'k.txt': 'k\n' },
      h2: { 'lib/deep/new.c': file, 'lib/other.c': 'x\n', 'k.txt': 'k\n' },
    }

    it('is read at its new path too when a version touched it at the old one; falsified by V1’s deletion with no entry of the file it deleted', async () => {
      const { touched, repo, commits, levels } = await walk(trees, { 'lib/deep/new.c': 'old.c' })
      expect(touched.map((t) => t.path)).toEqual(['lib/deep/new.c', 'old.c'])
      const entry = repo.entryAt(commits.b2, 'lib/deep/new.c')
      expect(touched[0].slots).toEqual({ b1: null, h1: null, b2: entry, h2: entry })
      // Roots; then roots again, lib and lib/deep where B2 and H2 hold them.
      expect(levels).toEqual([4, 8, 10, 12])
    })

    it('costs nothing where no version touched the file, or where the walk found its new path anyway', async () => {
      const untouched = await walk({ ...trees, h1: trees.b1 }, { 'lib/deep/new.c': 'old.c' })
      expect(untouched.touched).toEqual([])
      expect(untouched.levels).toEqual([4])
      const none = await walk(trees)
      expect(none.touched.map((t) => t.path)).toEqual(['old.c'])
      expect(none.levels).toEqual([4])
    })

    it('asks for the hints once, and only when it found a file in B1 that B2 lacks at its path', async () => {
      expect((await walk(trees, { 'lib/deep/new.c': 'old.c' })).asked).toBe(1)
      expect((await walk(trees)).asked).toBe(1)
      expect((await walk({ ...trees, h1: trees.b1 })).asked).toBe(0)
      // V1 edits a file both bases hold, and one base for both versions has no file gone.
      const kept = { ...trees.b1, 'k.txt': 'k2\n' }
      expect((await walk({ ...trees, h1: kept })).asked).toBe(0)
      expect((await walk({ b1: trees.b1, h1: trees.h1, b2: trees.b1, h2: kept })).asked).toBe(0)
    })

    it('refuses when a listing on the way to the new path is unknown', async () => {
      const repo = createMemoryRepo()
      const commits = commit(repo, trees)
      const sources = repo.sources()
      sources.hideTree(commits.b2, 'lib/deep', 'failed')
      const result = await walkTrees(commits, sources.trees, undefined, async () => new Map([['lib/deep/new.c', 'old.c']]))
      expect(result).toEqual({ refusal: { kind: 'tree-unknown', at: 'b2', commit: commits.b2, dir: 'lib/deep', why: 'failed' } })
    })
  })

  it('for generated trees, finds every path whose file entry differs in a version, with the entries the trees hold', async () => {
    const next = random(5)
    const paths = ['a.txt', 'b.txt', 'd/c.txt', 'd/e/f.txt', 'd/e/g.txt', 'h/i.txt']
    for (let round = 0; round < 150; round++) {
      const tree = (): Files => {
        const files: Record<string, string> = {}
        for (const path of paths) if (next(5) > 0) files[path] = `${next(3)}\n`
        const kind = next(4)
        if (kind < 2) files.p = `${next(2)}\n`
        if (kind === 2) files['p/q.txt'] = `${next(2)}\n`
        return files
      }
      const trees: Trees = { b1: tree(), h1: tree(), b2: tree(), h2: tree() }
      if (next(3) === 0) trees.h1 = trees.b1
      if (next(3) === 0) trees.h2 = trees.b2
      const { touched, repo, commits } = await walk(trees)

      const fileAt = (role: CommitRole, path: string): Slot => {
        const entry = repo.entryAt(commits[role], path)
        return entry !== null && entry.type !== 'tree' ? entry : null
      }
      const all = new Set(ROLES.flatMap((role) => Object.keys(trees[role])))
      const differing = [...all].filter((path) => !sameEntry(fileAt('b1', path), fileAt('h1', path)) || !sameEntry(fileAt('b2', path), fileAt('h2', path)))
      const found = touched.map((t) => t.path)
      expect(found).toEqual([...found].sort())
      expect(new Set(found).size).toBe(found.length)
      for (const path of differing) expect(found).toContain(path)
      for (const t of touched) {
        expect(t.slots).toEqual({ b1: fileAt('b1', t.path), h1: fileAt('h1', t.path), b2: fileAt('b2', t.path), h2: fileAt('h2', t.path) })
      }
    }
  })
})
