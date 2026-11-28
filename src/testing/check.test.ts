/// The checks must fail when the invariant fails. Each test takes a true
/// result, damages one thing, and expects the check to say so.
import { describe, expect, it } from 'vitest'
import { compare } from '../core/index.ts'
import type { Comparison, Delta, DiffLine, Row } from '../core/types.ts'
import * as checks from './check.ts'
import { applyDelta, badAccounting, badLineRefs, changedLines, expectedText } from './check.ts'
import { createMemoryRepo, edit, lines } from './repo.ts'
import type { CheckModule } from './types.ts'

const conforms: CheckModule = checks
void conforms

const context = (text: string, left: number, right: number): DiffLine => ({ op: 'context', text, left: { at: 'h1', line: left }, right: { at: 'h2', line: right } })
const removed = (text: string, left: number): DiffLine => ({ op: 'removed', text, left: { at: 'h1', line: left }, conflict: null, endingOnly: false })
const added = (text: string, right: number): DiffLine => ({ op: 'added', text, right: { at: 'h2', line: right }, conflict: null, endingOnly: false, origin: 'new' })
const delta = (...hunks: DiffLine[][]): Delta => {
  const all = hunks.flat()
  const rightEnd = Math.max(0, ...all.map((line) => (line.op === 'removed' ? 0 : line.right.line)))
  return { kind: 'lines', hunks: hunks.map((hunk) => ({ lines: hunk })), added: all.filter((line) => line.op === 'added').length, addedFromUpstream: 0, removed: all.filter((line) => line.op === 'removed').length, rightEnd }
}

describe('expectedText and applyDelta', () => {
  const expected = 'a\nb\nc\nd\ne\nf\ng\nh\n'
  const next = 'a\nB\nB2\nc\nd\ne\nf\ng\n'
  const hunks = delta([context('a\n', 1, 1), removed('b\n', 2), added('B\n', 2), added('B2\n', 3), context('c\n', 3, 4)], [context('g\n', 7, 8), removed('h\n', 8)])

  it('undo and apply the hunks, each the inverse of the other', () => {
    expect(expectedText(next, hunks)).toBe(expected)
    expect(applyDelta(expected, hunks)).toBe(next)
  })

  it('give the text back for a delta of kind none, and refuse a delta that shows no lines', () => {
    expect(expectedText(next, { kind: 'none' })).toBe(next)
    expect(applyDelta(expected, { kind: 'none' })).toBe(expected)
    expect(() => expectedText(next, { kind: 'binary' })).toThrow('binary')
    expect(() => applyDelta(expected, { kind: 'submodule', from: null, to: null })).toThrow('submodule')
  })

  it('handle a file that is wholly removed or wholly added', () => {
    expect(expectedText('', delta([removed('a\n', 1), removed('b', 2)]))).toBe('a\nb')
    expect(applyDelta('a\nb', delta([removed('a\n', 1), removed('b', 2)]))).toBe('')
    expect(expectedText('a\nb', delta([added('a\n', 1), added('b', 2)]))).toBe('')
    expect(applyDelta('', delta([added('a\n', 1), added('b', 2)]))).toBe('a\nb')
  })

  it('throw when a hunk does not fit the text it is applied to', () => {
    expect(() => expectedText(next.replace('B2', 'other'), hunks)).toThrow('does not fit the new text at line 3')
    expect(() => applyDelta(expected.replace('b\n', 'x\n'), hunks)).toThrow('does not fit the expected text at line 2')
    expect(() => applyDelta(expected, delta([context('a\n', 1, 1), removed('b\n', 2), added('B\n', 5)]))).toThrow('misnumbers')
    expect(() => expectedText(next, delta([context('c\n', 3, 4)], [context('a\n', 1, 1)]))).toThrow('overlap')
  })
})

describe('changedLines', () => {
  it('writes removed and added lines with the commit and line they are numbered at', () => {
    expect(changedLines(delta([context('a\n', 1, 1), removed('b\n', 2), added('B', 2)]))).toEqual(['-h1:2 b\n', '+h2:2 B'])
    expect(changedLines({ kind: 'none' })).toEqual([])
    expect(changedLines({ kind: 'binary' })).toEqual([])
  })
})

describe('badLineRefs and badAccounting', () => {
  const base = lines(12)

  /// A comparison with a changed row, a conflict row, an identical row and a not-compared row with a fallback.
  async function trueResult() {
    const repo = createMemoryRepo()
    const other = lines(12, 'other')
    const b1 = repo.add({ 'changed.txt': base, 'conflict.txt': base, 'same.txt': base, 'unknown.txt': other })
    const h1 = repo.add({ 'changed.txt': edit(base, { 3: 'A3\n' }), 'conflict.txt': edit(base, { 3: 'A3\n' }), 'same.txt': edit(base, { 3: 'A3\n' }), 'unknown.txt': edit(other, { 3: 'A3\n' }) })
    const b2 = repo.add({ 'changed.txt': edit(base, { 10: 'U10\n' }), 'conflict.txt': edit(base, { 3: 'U3a\nU3b\n' }), 'same.txt': base, 'unknown.txt': edit(other, { 10: 'U10\n' }) })
    const h2 = repo.add({ 'changed.txt': edit(base, { 3: 'A3\n', 7: 'V2\n', 10: 'U10\n' }), 'conflict.txt': edit(base, { 3: 'U3a\nmine\n' }), 'same.txt': edit(base, { 3: 'A3\n' }), 'unknown.txt': edit(other, { 3: 'A3\n', 10: 'U10\n' }) })
    const sources = repo.sources()
    const hidden = repo.entryAt(b1, 'unknown.txt')
    if (hidden === null) throw new Error('the fixture has no unknown.txt')
    sources.hideBlob(hidden.oid)
    const none = { complete: true, previous: new Map<string, string>() }
    const outcome = await compare({ old: { base: b1, head: h1 }, new: { base: b2, head: h2 }, renames: { old: none, new: none, upstream: async () => none }, limits: { maxBlobBytes: 1 << 20, exempt: new Set() } }, sources)
    if (outcome.kind !== 'compared') throw new Error('refused')
    return { repo, comparison: outcome.comparison }
  }

  /// A deep copy of a comparison with one thing changed.
  function damaged(comparison: Comparison, damage: (copy: { rows: Row[]; summary: Comparison['summary'] }) => void): Comparison {
    const copy = structuredClone(comparison) as { -readonly [K in keyof Comparison]: Comparison[K] } & { rows: Row[] }
    damage(copy)
    return copy
  }
  const firstChanged = (row: Row): DiffLine => {
    if ((row.status !== 'changed' && row.status !== 'conflict') || row.delta.kind !== 'lines') throw new Error(`${row.path} shows no lines`)
    const line = row.delta.hunks[0].lines.find((candidate) => candidate.op !== 'context')
    if (line === undefined) throw new Error('no changed line')
    return line
  }
  const mutable = <T>(value: T) => value as { -readonly [K in keyof T]: T[K] }

  it('pass a true result', async () => {
    const { repo, comparison } = await trueResult()
    expect(comparison.rows.map((row) => row.status)).toEqual(['changed', 'conflict', 'identical', 'not-compared'])
    expect(badLineRefs(repo, comparison)).toEqual([])
    expect(badAccounting(comparison)).toEqual([])
  })

  it('badLineRefs: a number that names another line, or a line numbered at the wrong commit', async () => {
    const { repo, comparison } = await trueResult()
    const offByOne = damaged(comparison, ({ rows }) => {
      const line = firstChanged(rows[0])
      if (line.op === 'removed') mutable(line.left).line += 1
    })
    expect(badLineRefs(repo, offByOne)).toEqual(['changed.txt delta: h1:8 is not "line 7\\n"'])

    const wrongRole = damaged(comparison, ({ rows }) => {
      const line = firstChanged(rows[0])
      if (line.op === 'removed') mutable(line.left).at = 'b1'
    })
    expect(badLineRefs(repo, wrongRole)).toEqual(['changed.txt delta: a line numbered at b1, not at h1 or b2'])
  })

  it('badLineRefs: a conflict’s regions and changes, and a fallback', async () => {
    const { repo, comparison } = await trueResult()
    const region = damaged(comparison, ({ rows }) => {
      const row = rows[1]
      if (row.status === 'conflict' && row.conflicts[0].upstream.kind === 'lines') mutable(row.conflicts[0].upstream).start += 1
    })
    expect(badLineRefs(repo, region)).toEqual(['conflict.txt conflict 0 upstream: b2:4 is not "U3a\\n"', 'conflict.txt conflict 0 upstream: b2:5 is not "U3b\\n"'])

    const change = damaged(comparison, ({ rows }) => {
      const row = rows[1]
      if (row.status !== 'conflict' || row.conflicts[0].upstreamChange.kind !== 'lines') return
      const line = row.conflicts[0].upstreamChange.hunks[0].lines[0]
      if (line.op === 'removed') mutable(line.left).at = 'h1'
    })
    expect(badLineRefs(repo, change)).toEqual(['conflict.txt conflict 0 upstream change: a line numbered at h1, not at b1', 'conflict.txt conflict 0 upstream change: h1:3 is not "line 3\\n"'])

    const fallback = damaged(comparison, ({ rows }) => {
      const row = rows[3]
      if (row.status !== 'not-compared' || row.fallbacks[0].delta.kind !== 'lines') return
      const line = row.fallbacks[0].delta.hunks[0].lines.find((candidate) => candidate.op === 'added')
      if (line?.op === 'added') mutable(line.right).line = 1
    })
    expect(badLineRefs(repo, fallback)).toEqual(['unknown.txt fallback from b2: h2:1 is not "A3\\n"'])
  })

  it('badAccounting: counts, sums and a verdict that do not follow from the rows', async () => {
    const { comparison } = await trueResult()
    const miscounted = damaged(comparison, ({ summary }) => {
      mutable(summary.counts).identical = 2
    })
    expect(badAccounting(miscounted)).toEqual(['the header counts 2 identical rows; there are 1', 'the counts sum to 5 and the header says 4 rows; there are 4'])
    expect(badAccounting(damaged(comparison, ({ summary }) => void (mutable(summary).verdict = 'equal')))).toEqual(['the verdict is equal; the counts say differs'])
    expect(badAccounting(damaged(comparison, ({ summary }) => void (mutable(summary).added += 1)))).toEqual(['the header says 4 added; the rows sum to 3'])
    expect(badAccounting(damaged(comparison, ({ rows }) => void rows.pop())).length).toBeGreaterThan(0)
  })

  it('badAccounting: rows that are out of order, share a key, or print another path', async () => {
    const { comparison } = await trueResult()
    expect(badAccounting(damaged(comparison, ({ rows }) => void rows.reverse()))).toContain('same.txt: rows are not sorted by path, then key')
    expect(badAccounting(damaged(comparison, ({ rows }) => void (mutable(rows[1]).key = rows[0].key)))).toContain('two rows share a key')
    expect(badAccounting(damaged(comparison, ({ rows }) => void (mutable(rows[0]).path = 'a.txt')))).toContain("a.txt: the printed path is not the row's path")
  })

  it('badAccounting: a row that lacks what its status requires', async () => {
    const { comparison } = await trueResult()
    const silent = damaged(comparison, ({ rows }) => {
      if (rows[0].status === 'changed') mutable(rows[0]).delta = { kind: 'none' }
    })
    expect(badAccounting(silent)).toContain('changed.txt: a changed row shows no change')

    const noItem = damaged(comparison, ({ rows }) => {
      if (rows[1].status === 'conflict') (rows[1].conflicts as unknown as unknown[]).length = 0
    })
    expect(badAccounting(noItem)).toContain('conflict.txt: a conflict row has no item')

    const noBlob = damaged(comparison, ({ rows }) => {
      if (rows[3].status === 'not-compared' && rows[3].reason.kind === 'content-unknown') mutable(rows[3].reason).blobs = []
    })
    expect(badAccounting(noBlob)).toContain('unknown.txt: not compared as content-unknown, naming no blob')

    const labelled = damaged(comparison, ({ rows }) => void (mutable(rows[2]).labels = [{ kind: 'added' }]))
    expect(badAccounting(labelled)).toContain('same.txt: an identical row carries a label that states a change')
  })

  it('badAccounting: a delta whose counts, marks or order are wrong', async () => {
    const { comparison } = await trueResult()
    const counted = damaged(comparison, ({ rows }) => {
      if (rows[0].status === 'changed' && rows[0].delta.kind === 'lines') mutable(rows[0].delta).removed = 5
    })
    expect(badAccounting(counted)).toEqual(['the header says 2 removed; the rows sum to 6', 'changed.txt: delta: counts +1 (0 upstream) -5; lines +1 (0) -1'])

    const marked = damaged(comparison, ({ rows }) => {
      const line = firstChanged(rows[0])
      if (line.op === 'removed') mutable(line).conflict = 0
    })
    expect(badAccounting(marked)).toEqual(["changed.txt: delta: marks outside a conflict row's own delta"])

    const keptAndFlagged = damaged(comparison, ({ rows }) => {
      if (rows[1].status === 'conflict') mutable(rows[1].conflicts[0]).resolution = 'kept-v1'
    })
    expect(badAccounting(keptAndFlagged)).toEqual(['conflict.txt: conflict 0 is kept-v1 and has changed lines', "conflict.txt: conflict 0 is kept-v1 and V2's text there is not that"])
    const keptBoth = damaged(comparison, ({ rows }) => {
      if (rows[1].status === 'conflict') mutable(rows[1].conflicts[0]).resolution = 'v1-then-upstream'
    })
    expect(badAccounting(keptBoth)).toEqual(["conflict.txt: conflict 0 is v1-then-upstream and V2's text there is not that"])

    const disordered = damaged(comparison, ({ rows }) => {
      if (rows[0].status === 'changed' && rows[0].delta.kind === 'lines') (rows[0].delta.hunks[0].lines as DiffLine[]).reverse()
    })
    expect(badAccounting(disordered).some((message) => message.includes('out of file order'))).toBe(true)

    const empty = damaged(comparison, ({ rows }) => {
      if (rows[0].status === 'changed' && rows[0].delta.kind === 'lines') (rows[0].delta.hunks as unknown as unknown[]).length = 0
    })
    expect(badAccounting(empty)).toContain('changed.txt: delta: a line delta without a hunk')
  })
})
