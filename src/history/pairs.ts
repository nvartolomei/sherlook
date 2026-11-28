import type { CommitSha } from '../core/types.ts'
import type { HeadChoice, NamedHeads, PushHistory, Selection } from './types.ts'

/// The pair a URL names. Where it names no head the default
/// applies: the last row for the new head, and for the old head the nearest
/// earlier row that holds another commit.
///
/// The defaults only pick SHAs. The result is the same as if those SHAs had
/// been named, so writing them into the URL changes nothing on the page.
export function resolvePair(history: PushHistory, named: NamedHeads): Selection {
  const { rows } = history
  const choice = (sha: CommitSha): HeadChoice => {
    const row = rows.findLastIndex((candidate) => candidate.sha === sha)
    return { sha, row: row < 0 ? null : row }
  }

  const current = rows.at(-1)?.sha
  const newSha = named.new ?? current
  if (!newSha) throw new Error('resolvePair: the last row of the history has no SHA')
  const next = choice(newSha)

  if (named.old === 'none') return { new: next, old: 'none' }
  if (named.old !== null) return { new: next, old: choice(named.old) }

  const earlier = next.row === null ? [] : rows.slice(0, next.row)
  const previous = earlier.findLast((row) => row.sha !== null && row.sha !== next.sha)?.sha
  return { new: next, old: previous ? choice(previous) : 'none' }
}
