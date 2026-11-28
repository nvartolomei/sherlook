import { describe, expect, it } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import { resolvePair } from './pairs.ts'
import { below, random, sha } from './scenario.ts'
import type { NamedHeads, PushHistory } from './types.ts'

const [A, B, C, D] = [1, 2, 3, 4].map(sha)
const OUTSIDE = sha(0xdead)
const DEFAULTS: NamedHeads = { new: null, old: null }

/// A history whose rows hold `heads` in order; null is a collected commit.
function historyOf(heads: readonly (CommitSha | null)[]): PushHistory {
  const rows = heads.map((head, index) => ({ index, sha: head, at: 1000 * index, actor: null, kind: 'push' as const }))
  return { rows, items: rows.map((row) => ({ kind: 'row', row })), notes: [] }
}

describe('the default pair', () => {
  it('is the last row against nothing when there is one row', () => {
    expect(resolvePair(historyOf([A]), DEFAULTS)).toEqual({ new: { sha: A, row: 0 }, old: 'none' })
  })

  it('is the last row against the row before it', () => {
    expect(resolvePair(historyOf([A, B, C]), DEFAULTS)).toEqual({ new: { sha: C, row: 2 }, old: { sha: B, row: 1 } })
  })

  it('skips a previous row whose commit was collected; an old head without a SHA falsifies it', () => {
    expect(resolvePair(historyOf([A, null, C]), DEFAULTS)).toEqual({ new: { sha: C, row: 2 }, old: { sha: A, row: 0 } })
    expect(resolvePair(historyOf([null, C]), DEFAULTS)).toEqual({ new: { sha: C, row: 1 }, old: 'none' })
  })

  it('skips a previous row that holds the new head’s own commit', () => {
    expect(resolvePair(historyOf([A, B, B]), DEFAULTS)).toEqual({ new: { sha: B, row: 2 }, old: { sha: A, row: 0 } })
    expect(resolvePair(historyOf([B, B]), DEFAULTS)).toEqual({ new: { sha: B, row: 1 }, old: 'none' })
  })

  it('compares the newest of A, B, A with B; the target branch as the only choice falsifies it', () => {
    expect(resolvePair(historyOf([A, B, A]), DEFAULTS)).toEqual({ new: { sha: A, row: 2 }, old: { sha: B, row: 1 } })
  })

  it('gives a named new head the row before its last row as the old head', () => {
    expect(resolvePair(historyOf([A, B, C, D]), { new: C, old: null })).toEqual({
      new: { sha: C, row: 2 },
      old: { sha: B, row: 1 },
    })
    expect(resolvePair(historyOf([A, B, C]), { new: A, old: null })).toEqual({ new: { sha: A, row: 0 }, old: 'none' })
  })

  it('gives a new head outside the push history no old head', () => {
    expect(resolvePair(historyOf([A, B]), { new: OUTSIDE, old: null })).toEqual({
      new: { sha: OUTSIDE, row: null },
      old: 'none',
    })
  })
})

describe('a named pair', () => {
  it('keeps "none" as no old head', () => {
    expect(resolvePair(historyOf([A, B, C]), { new: null, old: 'none' })).toEqual({ new: { sha: C, row: 2 }, old: 'none' })
  })

  it('keeps a SHA that is not a row and marks it as outside the push history', () => {
    expect(resolvePair(historyOf([A, B]), { new: B, old: OUTSIDE })).toEqual({
      new: { sha: B, row: 1 },
      old: { sha: OUTSIDE, row: null },
    })
    expect(resolvePair(historyOf([A, B]), { new: OUTSIDE, old: A })).toEqual({
      new: { sha: OUTSIDE, row: null },
      old: { sha: A, row: 0 },
    })
  })

  it('keeps an old row that is later than the new one', () => {
    expect(resolvePair(historyOf([A, B, C]), { new: A, old: C })).toEqual({ new: { sha: A, row: 0 }, old: { sha: C, row: 2 } })
  })

  it('keeps a pair of one commit', () => {
    expect(resolvePair(historyOf([A, B]), { new: B, old: B })).toEqual({ new: { sha: B, row: 1 }, old: { sha: B, row: 1 } })
  })

  it('points a head that is a row twice at its last row', () => {
    expect(resolvePair(historyOf([A, B, A, C]), { new: C, old: A })).toEqual({ new: { sha: C, row: 3 }, old: { sha: A, row: 2 } })
  })
})

describe('any history and any named heads (seeded)', () => {
  /// Up to eight rows over four commits, about one in five collected; the last row has a SHA.
  const cases = Array.from({ length: 500 }, (_, seed) => {
    const rand = random(seed)
    const heads = Array.from({ length: below(rand, 8) }, () => (below(rand, 5) === 0 ? null : sha(1 + below(rand, 4))))
    const history = historyOf([...heads, sha(1 + below(rand, 4))])
    const anySha = () => sha(1 + below(rand, 6))
    const named: NamedHeads = {
      new: below(rand, 2) === 0 ? null : anySha(),
      old: [null, 'none' as const, anySha()][below(rand, 3)],
    }
    return { seed, history, named }
  })

  it('never replaces a named SHA by another, whether or not it is a row', () => {
    for (const { seed, history, named } of cases) {
      const pair = resolvePair(history, named)

      if (named.new !== null) expect(pair.new.sha, `seed ${seed}`).toBe(named.new)
      if (named.old === 'none') expect(pair.old, `seed ${seed}`).toBe('none')
      else if (named.old !== null) expect(pair.old, `seed ${seed}`).toMatchObject({ sha: named.old })
    }
  })

  it('gives the same pair when the SHAs it resolved are named outright, so writing defaults into the URL changes nothing', () => {
    for (const { seed, history, named } of cases) {
      const pair = resolvePair(history, named)
      const outright: NamedHeads = { new: pair.new.sha, old: pair.old === 'none' ? 'none' : pair.old.sha }

      expect(resolvePair(history, outright), `seed ${seed}`).toEqual(pair)
    }
  })

  it('points every head at the last row with its SHA, or at none', () => {
    for (const { seed, history, named } of cases) {
      const pair = resolvePair(history, named)

      for (const head of [pair.new, ...(pair.old === 'none' ? [] : [pair.old])]) {
        expect(head.row, `seed ${seed}`).toBe(history.rows.findLast((row) => row.sha === head.sha)?.index ?? null)
      }
    }
  })

  it('defaults to the last row, and to the nearest earlier row with another commit', () => {
    for (const { seed, history, named } of cases) {
      const pair = resolvePair(history, { new: named.new, old: null })
      const before = pair.new.row === null ? [] : history.rows.slice(0, pair.new.row)
      const others = before.filter((row) => row.sha !== null && row.sha !== pair.new.sha)

      if (named.new === null) expect(pair.new, `seed ${seed}`).toEqual({ sha: history.rows.at(-1)?.sha, row: history.rows.length - 1 })
      if (others.length === 0) expect(pair.old, `seed ${seed}`).toBe('none')
      else expect(pair.old, `seed ${seed}`).toMatchObject({ sha: others.at(-1)?.sha })
    }
  })
})
