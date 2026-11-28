import { describe, expect, it } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import { resolvePair } from './pairs.ts'
import { below, random, sha } from './scenario.ts'
import type { NamedHeads, PushHistory } from './types.ts'

/// A history whose rows hold `heads` in order; null is a collected commit.
function historyOf(heads: readonly (CommitSha | null)[]): PushHistory {
  const rows = heads.map((head, index) => ({ index, sha: head, at: 1000 * index, actor: null, kind: 'push' as const }))
  return { rows, items: rows.map((row) => ({ kind: 'row', row })), notes: [] }
}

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
