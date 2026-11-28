import { describe, expect, it } from 'vitest'
import { badAccounting, badLineRefs } from '../testing/check.ts'
import { createMemoryRepo, edit, lines } from '../testing/repo.ts'
import type { Files } from '../testing/types.ts'
import { compare } from './compare.ts'
import type { CompareInput, RowLabel } from './types.ts'

const base = lines(8)

/// Each file of the four trees, by what each version did to it.
const TREES: Record<'b1' | 'h1' | 'b2' | 'h2', Files> = {
  b1: { 'by-old.txt': base, 'by-new.txt': base, 'by-both.txt': base, 'by-target.txt': base },
  h1: { 'by-old.txt': edit(base, { 2: 'old 2\n' }), 'by-new.txt': base, 'by-both.txt': edit(base, { 2: 'old 2\n' }), 'by-target.txt': base, 'added-by-old.txt': 'old\n' },
  b2: { 'by-old.txt': base, 'by-new.txt': base, 'by-both.txt': base, 'by-target.txt': edit(base, { 7: 'target 7\n' }) },
  h2: {
    'by-old.txt': base,
    'by-new.txt': edit(base, { 5: 'new 5\n' }),
    'by-both.txt': edit(base, { 2: 'old 2\n', 5: 'new 5\n' }),
    'by-target.txt': edit(base, { 7: 'target 7\n' }),
    'added-by-new.txt': 'new\n',
  },
}

async function labelsOf(empty: boolean): Promise<Record<string, string[]>> {
  const repo = createMemoryRepo()
  const at = { b1: repo.add(TREES.b1), h1: repo.add(TREES.h1), b2: repo.add(TREES.b2), h2: repo.add(TREES.h2) }
  const none = { complete: true, previous: new Map<string, string>() }
  const input: CompareInput = {
    old: empty ? { base: at.b2, head: at.b2 } : { base: at.b1, head: at.h1 },
    new: { base: at.b2, head: at.h2 },
    renames: { old: none, new: none, upstream: async () => none },
    limits: { maxBlobBytes: 1 << 20, exempt: new Set() },
  }
  const outcome = await compare(input, repo.sources())
  if (outcome.kind !== 'compared') throw new Error('refused')
  expect(badAccounting(outcome.comparison)).toEqual([])
  expect(badLineRefs(repo, outcome.comparison)).toEqual([])
  const kinds = (labels: readonly RowLabel[]) => labels.map((label) => label.kind)
  return Object.fromEntries(outcome.comparison.rows.map((row) => [row.path, kinds(row.labels)]))
}

describe('the version that alone changed a file', () => {
  it("names a file one version left as its base had it: only the new version's, or only the old version's; a file both changed, or one 'added' or 'removed' already describes, gets neither", async () => {
    expect(await labelsOf(false)).toEqual({
      'added-by-new.txt': ['added'],
      'added-by-old.txt': ['removed'],
      'by-both.txt': [],
      'by-new.txt': ['only-new'],
      'by-old.txt': ['only-old'],
    })
  })

  it('names nothing when the old version is empty, as for no old version: every file would be the new one alone', async () => {
    const labels = await labelsOf(true)
    expect(Object.values(labels).flat().filter((kind) => kind.startsWith('only'))).toEqual([])
    expect(Object.keys(labels)).toContain('by-new.txt')
  })
})
