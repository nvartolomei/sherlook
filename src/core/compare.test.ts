/// The driver: what `compare` asks of its sources, what it reports and when,
/// and what it makes of answers that are unknown.
import { describe, expect, it } from 'vitest'
import { badAccounting, badLineRefs, changedLines } from '../testing/check.ts'
import { createMemoryRepo, edit, lines } from '../testing/repo.ts'
import type { Files, MemoryRepo } from '../testing/types.ts'
import { BATCH_BLOBS, compare, rowInFull, summarize } from './compare.ts'
import type { BlobRequest, BlobSource, CommitSha, CompareInput, CompareObserver, Comparison, ObjectId, PlannedRow, Row, TreeSource } from './types.ts'

interface Trees {
  b1: Files
  h1: Files
  b2: Files
  h2: Files
}

function fixture(trees: Trees, limits: { maxBlobBytes?: number; exempt?: ObjectId[] } = {}) {
  const repo = createMemoryRepo()
  const commits = { b1: repo.add(trees.b1), h1: repo.add(trees.h1), b2: repo.add(trees.b2), h2: repo.add(trees.h2) }
  const input: CompareInput = {
    old: { base: commits.b1, head: commits.h1 },
    new: { base: commits.b2, head: commits.h2 },
    renames: { old: { complete: true, previous: new Map() }, new: { complete: true, previous: new Map() }, upstream: async () => ({ complete: false, previous: new Map() }) },
    limits: { maxBlobBytes: limits.maxBlobBytes ?? 1 << 22, exempt: new Set(limits.exempt ?? []) },
  }
  return { repo, commits, input, sources: repo.sources() }
}

async function compared(input: CompareInput, sources: { trees: TreeSource; blobs: BlobSource }, repo: MemoryRepo, observer?: CompareObserver): Promise<Comparison> {
  const outcome = await compare(input, sources, observer)
  if (outcome.kind !== 'compared') throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`)
  expect(badLineRefs(repo, outcome.comparison)).toEqual([])
  expect(badAccounting(outcome.comparison)).toEqual([])
  return outcome.comparison
}

const oidAt = (repo: MemoryRepo, commit: CommitSha, path: string) => repo.entryAt(commit, path)?.oid as ObjectId
const shown = (row: Row) => (row.status === 'changed' || row.status === 'conflict' ? changedLines(row.delta) : [])

const base = lines(12)
/// f.txt needs a content merge that comes out identical; g.txt is identical by its entries.
const rebased: Trees = {
  b1: { 'f.txt': base, 'g.txt': 'g\n' },
  h1: { 'f.txt': edit(base, { 3: 'A3\n' }), 'g.txt': 'g1\n' },
  b2: { 'f.txt': edit(base, { 10: 'U10\n' }), 'g.txt': 'g\n' },
  h2: { 'f.txt': edit(base, { 3: 'A3\n', 10: 'U10\n' }), 'g.txt': 'g1\n' },
}

/// `count` files that each need a content merge and differ from one another in V1's and V2's text.
function manyMerges(count: number): Trees {
  const files = (text: (index: number) => string): Files => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${String(index).padStart(3, '0')}.txt`, text(index)]))
  return {
    b1: files(() => base),
    h1: files((index) => edit(base, { 3: `A${index}\n` })),
    b2: files(() => edit(base, { 10: 'U10\n' })),
    h2: files((index) => edit(base, { 3: `A${index}\n`, 6: `V2 ${index}\n`, 10: 'U10\n' })),
  }
}

describe('what a comparison reads', () => {
  it('nothing for rows the entries settle, and the four files of a row it merges', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    const comparison = await compared(input, sources, repo)
    expect(comparison.rows.map((row) => [row.path, row.status, row.status === 'identical' && row.by])).toEqual([
      ['f.txt', 'identical', 'merge'],
      ['g.txt', 'identical', 'entry'],
    ])
    expect(sources.log.blobCalls).toBe(1)
    expect(sources.log.blobs).toEqual([oidAt(repo, commits.b1, 'f.txt'), oidAt(repo, commits.h1, 'f.txt'), oidAt(repo, commits.b2, 'f.txt'), oidAt(repo, commits.h2, 'f.txt')])
  })

  it('no blob at all when every row is settled by its entries', async () => {
    const { repo, input, sources } = fixture({ ...rebased, b2: rebased.b1, h2: rebased.h1 })
    const comparison = await compared(input, sources, repo)
    expect(comparison.summary).toMatchObject({ rows: 2, counts: { identical: 2 }, verdict: 'equal' })
    expect(sources.log.blobCalls).toBe(0)
  })

  it('asks for each blob with the size limit as its bound, and without a bound for a blob the reviewer exempted', async () => {
    const first = fixture(rebased)
    const exempted = oidAt(first.repo, first.commits.h2, 'f.txt')
    const { repo, input, sources } = fixture(rebased, { maxBlobBytes: 5000, exempt: [exempted] })
    const requests: BlobRequest[] = []
    const blobs: BlobSource = {
      getBlobs(asked) {
        requests.push(...asked)
        return sources.blobs.getBlobs(asked)
      },
    }
    await compared(input, { trees: sources.trees, blobs }, repo)
    expect(requests.length).toBe(4)
    for (const { oid, maxBytes } of requests) expect(maxBytes).toBe(oid === exempted ? Infinity : 5000)
  })
})

describe('unknown is never read as absent, empty or equal', () => {
  it('an unknown root listing refuses the comparison, naming the role and the root; falsified by rows that say files were removed', async () => {
    const { commits, input, sources } = fixture(rebased)
    sources.hideTree(commits.h2, '')
    let planned = 0
    const outcome = await compare(input, sources, { planned: () => void planned++ })
    expect(outcome).toEqual({ kind: 'refused', refusal: { kind: 'tree-unknown', at: 'h2', commit: commits.h2, dir: '', why: 'missing' } })
    expect(planned).toBe(0)
    expect(sources.log.blobCalls).toBe(0)
  })

  it('an unknown subdirectory refuses the comparison, naming the directory', async () => {
    const deep: Trees = {
      b1: { 'src/a/f.txt': base },
      h1: { 'src/a/f.txt': edit(base, { 3: 'A3\n' }) },
      b2: { 'src/a/f.txt': base },
      h2: { 'src/a/f.txt': edit(base, { 3: 'B3\n' }) },
    }
    const { commits, input, sources } = fixture(deep)
    sources.hideTree(commits.h1, 'src/a', 'failed')
    expect(await compare(input, sources)).toEqual({ kind: 'refused', refusal: { kind: 'tree-unknown', at: 'h1', commit: commits.h1, dir: 'src/a', why: 'failed' } })
  })

  it('an unknown blob makes its row not compared, names the blob, and the verdict is not "equal"; falsified by an identical or empty row', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    sources.hideBlob(oidAt(repo, commits.b1, 'f.txt'), 'mismatch')
    const comparison = await compared(input, sources, repo)
    const [f, g] = comparison.rows
    expect(f).toMatchObject({
      path: 'f.txt',
      status: 'not-compared',
      reason: { kind: 'content-unknown', blobs: [{ at: 'b1', oid: oidAt(repo, commits.b1, 'f.txt'), why: 'mismatch' }] },
      fallbacks: [{ from: 'b2' }, { from: 'h1' }],
    })
    expect(f.status === 'not-compared' && f.fallbacks.map((fallback) => changedLines(fallback.delta))).toEqual([
      ['-b2:3 line 3\n', '+h2:3 A3\n'],
      ['-h1:10 line 10\n', '+h2:10 U10\n'],
    ])
    expect(g.status).toBe('identical')
    expect(comparison.summary).toMatchObject({ counts: { identical: 1, 'not-compared': 1 }, verdict: 'equal-where-compared' })
  })

  it('offers only the fallbacks whose two sides it could read', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    sources.hideBlob(oidAt(repo, commits.h1, 'f.txt'))
    const [f] = (await compared(input, sources, repo)).rows
    expect(f).toMatchObject({ status: 'not-compared', reason: { blobs: [{ at: 'h1', why: 'missing' }] }, fallbacks: [{ from: 'b2' }] })

    const none = fixture(rebased)
    none.sources.hideBlob(oidAt(none.repo, none.commits.h2, 'f.txt'), 'failed')
    const [row] = (await compared(none.input, none.sources, none.repo)).rows
    expect(row).toMatchObject({ status: 'not-compared', reason: { blobs: [{ at: 'h2', why: 'failed' }] }, fallbacks: [] })
  })

  it('a blob the source left out of its answer is unknown too', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    const dropped = oidAt(repo, commits.b2, 'f.txt')
    const blobs: BlobSource = {
      async getBlobs(requests) {
        const answers = new Map(await sources.blobs.getBlobs(requests))
        answers.delete(dropped)
        return answers
      },
    }
    const [f] = (await compared(input, { trees: sources.trees, blobs }, repo)).rows
    expect(f).toMatchObject({ status: 'not-compared', reason: { kind: 'content-unknown', blobs: [{ at: 'b2', oid: dropped, why: 'failed' }] } })
  })

  it('an unknown blob of a row the entries settle makes that row not compared, with no fallback it cannot build', async () => {
    const { repo, commits, input, sources } = fixture({ b1: { 'f.txt': base }, h1: { 'f.txt': edit(base, { 3: 'A3\n' }) }, b2: { 'f.txt': base }, h2: { 'f.txt': edit(base, { 3: 'B3\n' }) } })
    sources.hideBlob(oidAt(repo, commits.h2, 'f.txt'))
    const comparison = await compared(input, sources, repo)
    expect(comparison.rows).toMatchObject([{ status: 'not-compared', reason: { kind: 'content-unknown', blobs: [{ at: 'h2' }] }, fallbacks: [] }])
    expect(comparison.summary.verdict).toBe('equal-where-compared')
  })

  it('an unknown blob in a file-level conflict is a row not compared, not a conflict drawn from guesses', async () => {
    const { repo, commits, input, sources } = fixture({ b1: { 'f.txt': base }, h1: {}, b2: { 'f.txt': edit(base, { 2: 'U2\n' }) }, h2: {} })
    sources.hideBlob(oidAt(repo, commits.b2, 'f.txt'))
    const comparison = await compared(input, sources, repo)
    expect(comparison.rows).toMatchObject([{ status: 'not-compared', reason: { kind: 'content-unknown', blobs: [{ at: 'b2', why: 'missing' }] } }])
  })

  describe('a blob over the size limit', () => {
    const big = lines(400, 'big')
    const large: Trees = {
      b1: { 'big.txt': big, 'small.txt': 's\n' },
      h1: { 'big.txt': edit(big, { 3: 'A\n' }), 'small.txt': 's1\n' },
      b2: { 'big.txt': edit(big, { 300: 'U\n' }), 'small.txt': 's\n' },
      h2: { 'big.txt': edit(big, { 3: 'A\n', 200: 'V2\n', 300: 'U\n' }), 'small.txt': 's2\n' },
    }

    it('makes its row not compared once its blobs answer too large: every such blob is listed with its role and size', async () => {
      const { repo, commits, input, sources } = fixture(large, { maxBlobBytes: 1000 })
      const comparison = await compared(input, sources, repo)
      const [bigRow, small] = comparison.rows
      expect(bigRow).toMatchObject({ path: 'big.txt', status: 'not-compared', fallbacks: [] })
      expect(bigRow.status === 'not-compared' && bigRow.reason).toEqual({
        kind: 'too-large',
        limit: 1000,
        blobs: (['b1', 'h1', 'b2', 'h2'] as const).map((at) => ({ at, oid: oidAt(repo, commits[at], 'big.txt'), size: repo.blob(oidAt(repo, commits[at], 'big.txt'))?.length })),
      })
      expect(shown(small)).toEqual(['-h1:1 s1\n', '+h2:1 s2\n'])
      expect(sources.log.blobCalls).toBe(1)
      expect(comparison.summary).toMatchObject({ counts: { changed: 1, 'not-compared': 1 }, verdict: 'differs' })
    })

    it('is decided by the answer and not by the text: a source that answers too large for a short file makes the row not compared', async () => {
      const { repo, commits, input, sources } = fixture(rebased)
      const huge = oidAt(repo, commits.h2, 'f.txt')
      const blobs: BlobSource = {
        async getBlobs(requests) {
          const answers = new Map(await sources.blobs.getBlobs(requests))
          if (answers.has(huge)) answers.set(huge, { kind: 'too-large', size: 9_000_000 })
          return answers
        },
      }
      const [row] = (await compared(input, { trees: sources.trees, blobs }, repo)).rows
      expect(row).toMatchObject({ status: 'not-compared', reason: { kind: 'too-large', blobs: [{ at: 'h2', oid: huge, size: 9_000_000 }] }, fallbacks: [] })
    })

    it('offers the fallbacks whose two sides it read', async () => {
      const { repo, input, sources } = fixture({ b1: { 'f.txt': big }, h1: { 'f.txt': 'a\n' }, b2: { 'f.txt': 'u\n' }, h2: { 'f.txt': 'n\n' } }, { maxBlobBytes: 1000 })
      const [row] = (await compared(input, sources, repo)).rows
      expect(row).toMatchObject({ status: 'not-compared', reason: { kind: 'too-large', blobs: [{ at: 'b1' }] } })
      expect(row.status === 'not-compared' && row.fallbacks.map((fallback) => [fallback.from, changedLines(fallback.delta)])).toEqual([
        ['b2', ['-b2:1 u\n', '+h2:1 n\n']],
        ['h1', ['-h1:1 a\n', '+h2:1 n\n']],
      ])
    })

    it('is compared once the reviewer exempts it, and stays not compared while one of its blobs is not exempt', async () => {
      const first = fixture(large, { maxBlobBytes: 1000 })
      const [row] = (await compared(first.input, first.sources, first.repo)).rows
      const ids = row.status === 'not-compared' && row.reason.kind === 'too-large' ? row.reason.blobs.map((blob) => blob.oid) : []
      expect(ids).toHaveLength(4)

      const partly = fixture(large, { maxBlobBytes: 1000, exempt: ids.slice(0, 3) })
      const [still] = (await compared(partly.input, partly.sources, partly.repo)).rows
      expect(still).toMatchObject({ status: 'not-compared', reason: { kind: 'too-large', blobs: [{ at: 'h2' }] } })

      const exempt = fixture(large, { maxBlobBytes: 1000, exempt: ids })
      const [loaded] = (await compared(exempt.input, exempt.sources, exempt.repo)).rows
      expect(shown(loaded)).toEqual(['-h1:200 big 200\n', '+h2:200 V2\n'])
    })

    it('does not change the delta of a row it compares: the limit decides only which rows are compared', async () => {
      const tight = fixture(large, { maxBlobBytes: 1000 })
      const loose = fixture(large)
      const [, smallTight] = (await compared(tight.input, tight.sources, tight.repo)).rows
      const [, smallLoose] = (await compared(loose.input, loose.sources, loose.repo)).rows
      expect(smallTight).toEqual(smallLoose)
    })
  })
})

describe('a row is a function of its own entries and blobs', () => {
  it('is the same row whatever other rows the comparison holds; falsified by a fallback built from a blob another row fetched', async () => {
    // x.txt is settled by its entries and its old head's blob is unknown. Its new base's blob is
    // also y.txt's, which a content merge fetches; x.txt did not ask for it and must not use it.
    const x = { b1: { 'x.txt': base }, h1: { 'x.txt': edit(base, { 3: 'A3\n' }) }, b2: { 'x.txt': base }, h2: { 'x.txt': edit(base, { 3: 'B3\n' }) } }
    const y = { b1: { 'y.txt': base }, h1: { 'y.txt': edit(base, { 5: 'A5\n' }) }, b2: { 'y.txt': edit(base, { 9: 'U9\n' }) }, h2: { 'y.txt': edit(base, { 5: 'A5\n', 9: 'U9\n' }) } }
    const alone = fixture(x)
    alone.sources.hideBlob(oidAt(alone.repo, alone.commits.h1, 'x.txt'))
    const [only] = (await compared(alone.input, alone.sources, alone.repo)).rows

    const both = fixture({ b1: { ...x.b1, ...y.b1 }, h1: { ...x.h1, ...y.h1 }, b2: { ...x.b2, ...y.b2 }, h2: { ...x.h2, ...y.h2 } })
    both.sources.hideBlob(oidAt(both.repo, both.commits.h1, 'x.txt'))
    const [first, second] = (await compared(both.input, both.sources, both.repo)).rows
    expect(only).toMatchObject({ path: 'x.txt', status: 'not-compared', fallbacks: [] })
    expect(first).toEqual(only)
    expect(second).toMatchObject({ path: 'y.txt', status: 'identical' })
  })
})

describe('the observer', () => {
  it('hears the listings read after each level, then the plan once, then each row once, and the result holds the same rows', async () => {
    const { repo, input, sources } = fixture({
      b1: { 'a/b/f.txt': base, 'g.txt': 'g\n' },
      h1: { 'a/b/f.txt': edit(base, { 3: 'A3\n' }), 'g.txt': 'g1\n' },
      b2: { 'a/b/f.txt': edit(base, { 10: 'U10\n' }), 'g.txt': 'g\n' },
      h2: { 'a/b/f.txt': edit(base, { 3: 'A3\n', 6: 'V2\n', 10: 'U10\n' }), 'g.txt': 'g1\n' },
    })
    const events: string[] = []
    const plans: (readonly PlannedRow[])[] = []
    const reported = new Map<number, Row>()
    const comparison = await compared(input, sources, repo, {
      walked: (listings) => events.push(`walked ${listings}`),
      planned: (rows) => {
        events.push('planned')
        plans.push(rows)
      },
      row: (index, row) => {
        events.push(`row ${index}`)
        expect(reported.has(index)).toBe(false)
        reported.set(index, row)
      },
    })
    expect(events).toEqual(['walked 4', 'walked 8', 'walked 12', 'planned', 'row 1', 'row 0'])
    expect(plans).toEqual([comparison.rows.map(({ key, path, paths }) => ({ key, path, paths }))])
    expect(plans[0].map((row) => row.path)).toEqual(['a/b/f.txt', 'g.txt'])
    expect([...reported].sort(([x], [y]) => x - y).map(([, row]) => row)).toEqual(comparison.rows)
  })

  it('hears rows that need no content before the first blob request', async () => {
    const { repo, input, sources } = fixture(rebased)
    const events: string[] = []
    const blobs: BlobSource = {
      getBlobs(requests) {
        events.push('getBlobs')
        return sources.blobs.getBlobs(requests)
      },
    }
    await compared(input, { trees: sources.trees, blobs }, repo, { row: (index, row) => events.push(`row ${index} ${row.status}`) })
    expect(events).toEqual(['row 1 identical', 'getBlobs', 'row 0 identical'])
  })

  it('a rejection in the third blob batch rejects the comparison with that value and leaves the rows of the first two batches reported and true', async () => {
    const trees = manyMerges(150)
    const full = fixture(trees)
    const complete = await compared(full.input, full.sources, full.repo)
    expect(full.sources.log.blobCalls).toBeGreaterThan(3)

    const { input, sources } = fixture(trees)
    const failure = new Error('rate limited')
    sources.failBlobsAt(2, failure)
    const reported = new Map<number, Row>()
    let plannedRows = 0
    const pending = compare(input, sources, { planned: (rows) => void (plannedRows = rows.length), row: (index, row) => void reported.set(index, row) })
    await expect(pending).rejects.toBe(failure)
    expect(sources.log.blobCalls).toBe(3)
    expect(plannedRows).toBe(150)
    expect(reported.size).toBeGreaterThan(0)
    expect(reported.size).toBeLessThan(150)
    for (const [index, row] of reported) expect(row).toEqual(complete.rows[index])
    expect([...reported.keys()].sort((x, y) => x - y)).toEqual(Array.from({ length: reported.size }, (_, index) => index))
  })

  it('a rejection of the tree source rejects the comparison with that value, before any plan', async () => {
    const { input, sources } = fixture(rebased)
    const failure = new Error('network')
    sources.failTreesAt(0, failure)
    let planned = false
    await expect(compare(input, sources, { planned: () => void (planned = true) })).rejects.toBe(failure)
    expect(planned).toBe(false)
  })
})

describe('blob batches', () => {
  /// Records each call's requests and answers from the repository.
  function recording(inner: BlobSource) {
    const calls: (readonly BlobRequest[])[] = []
    const source: BlobSource = {
      getBlobs(requests) {
        calls.push(requests)
        return inner.getBlobs(requests)
      },
    }
    return { source, calls }
  }

  it('hold at most BATCH_BLOBS distinct blobs, whole rows only, and ask for no blob twice', async () => {
    const { repo, input, sources } = fixture(manyMerges(150))
    const { source, calls } = recording(sources.blobs)
    const comparison = await compared(input, { trees: sources.trees, blobs: source }, repo)
    const asked = calls.flat().map((request) => request.oid)
    expect(new Set(asked).size).toBe(asked.length)
    expect(asked.length).toBe(302)
    for (const call of calls) expect(call.length).toBeLessThanOrEqual(BATCH_BLOBS)
    expect(calls.map((call) => call.length)).toEqual([100, 100, 100, 2])
    expect(comparison.summary).toMatchObject({ rows: 150, counts: { changed: 150 }, added: 150, removed: 150 })
  })

  it('fetch a blob that several rows need once, and keep it until the last of them is computed', async () => {
    const shared = lines(30, 'shared')
    const files = (text: (index: number) => string): Files => Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`f${String(index).padStart(3, '0')}.txt`, text(index)]))
    const { repo, input, sources } = fixture({
      b1: files(() => shared),
      h1: files((index) => edit(shared, { 3: `A${index}\n` })),
      b2: files(() => shared),
      h2: files(() => edit(shared, { 5: 'V2 for all\n' })),
    })
    const { source, calls } = recording(sources.blobs)
    const comparison = await compared(input, { trees: sources.trees, blobs: source }, repo)
    const asked = calls.flat().map((request) => request.oid)
    expect(calls.length).toBeGreaterThan(1)
    expect(new Set(asked).size).toBe(asked.length)
    expect(asked.length).toBe(121)
    expect(comparison.summary).toMatchObject({ counts: { changed: 120 }, added: 240, removed: 240 })
  })
})

describe('summarize', () => {
  const rows = async (trees: Trees) => {
    const { repo, input, sources } = fixture(trees)
    return (await compared(input, sources, repo)).rows
  }

  it('counts rows by status, sums the lines of changed and conflict rows, and gives one verdict', async () => {
    const mixed = await rows({
      b1: { 'changed.txt': base, 'conflict.txt': base, 'same.txt': base },
      h1: { 'changed.txt': edit(base, { 3: 'A3\n' }), 'conflict.txt': edit(base, { 3: 'A3\n' }), 'same.txt': edit(base, { 3: 'A3\n' }) },
      b2: { 'changed.txt': base, 'conflict.txt': edit(base, { 3: 'U3\n' }), 'same.txt': base },
      h2: { 'changed.txt': edit(base, { 3: 'B3\n', 4: '' }), 'conflict.txt': edit(base, { 3: 'U3\n' }), 'same.txt': edit(base, { 3: 'A3\n' }) },
    })
    expect(summarize(mixed)).toEqual({
      rows: 3,
      counts: { identical: 1, changed: 1, conflict: 1, 'not-compared': 0 },
      added: 2,
      addedFromUpstream: 1,
      removed: 3,
      verdict: 'differs',
    })
    expect(summarize(mixed.filter((row) => row.status === 'identical')).verdict).toBe('equal')
    expect(summarize([]).verdict).toBe('equal')
  })

  it('says "equal where compared" only when nothing differs and something is not compared', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    sources.hideBlob(oidAt(repo, commits.h2, 'f.txt'))
    const comparison = await compared(input, sources, repo)
    expect(summarize(comparison.rows).verdict).toBe('equal-where-compared')
    const changed = await rows({ ...rebased, h2: { ...rebased.h2, 'g.txt': 'g2\n' } })
    expect(summarize([...comparison.rows, ...changed]).verdict).toBe('differs')
  })
})

describe('a row in full', () => {
  it('reads the trees and only the blobs of its own row, and is null for a key the comparison lacks or a refused comparison', async () => {
    const { repo, commits, input, sources } = fixture(manyMerges(3))
    const comparison = await compared(input, repo.sources(), repo)
    const row = await rowInFull(input, sources, comparison.rows[1].key)
    expect(row).toMatchObject({ path: 'f001.txt', status: 'changed' })
    expect(sources.log.blobCalls).toBe(1)
    expect(sources.log.blobs).toEqual((['b1', 'h1', 'b2', 'h2'] as const).map((at) => oidAt(repo, commits[at], 'f001.txt')))
    expect(await rowInFull(input, sources, 'no such key')).toBeNull()
    sources.hideTree(commits.b2, '')
    expect(await rowInFull(input, sources, comparison.rows[1].key)).toBeNull()
  })

  it('draws each fallback of a not-compared row as one hunk of both whole files, numbered in them', async () => {
    const { repo, commits, input, sources } = fixture(rebased)
    sources.hideBlob(oidAt(repo, commits.b1, 'f.txt'), 'mismatch')
    const comparison = await compared(input, sources, repo)
    const row = await rowInFull(input, sources, comparison.rows[0].key)
    if (row?.status !== 'not-compared') throw new Error('expected a not-compared row')
    expect(row.reason).toEqual(comparison.rows[0].status === 'not-compared' && comparison.rows[0].reason)
    expect(row.fallbacks.map(({ from, delta }) => [from, delta.kind === 'lines' ? delta.hunks.map((hunk) => hunk.lines.length) : delta.kind])).toEqual([
      ['b2', [13]],
      ['h1', [13]],
    ])
    expect(badLineRefs(repo, { ...comparison, rows: [row] })).toEqual([])
  })
})
