import type { CommitSha } from '../core/types.ts'
import type { PullRequestSnapshot, RangeAnswer } from '../github/types.ts'
import type { BaseChoice, CandidateTip, HistoryItem, PushHistory, Separator } from './types.ts'

type BaseForcePush = Extract<Separator, { readonly kind: 'base-force-pushed' }>

function baseForcePush(item: HistoryItem): BaseForcePush | null {
  return item.kind === 'separator' && item.separator.kind === 'base-force-pushed' ? item.separator : null
}

/// Where the items that can be later than the push of the row `items[at]`
/// begin. A row with a time was pushed then. One without was pushed at some
/// moment after the row before it.
function sincePush(items: readonly HistoryItem[], at: number, timed: boolean): number {
  return timed ? at : items.slice(0, at).findLastIndex((item) => item.kind === 'row') + 1
}

/// The base force pushes that can hold the tip the head of the row
/// `items[at]` was built on: the nearest one on each side of its push. Both
/// sides are needed because GitHub stamps a base event a second or two
/// before or after the head push it belongs to. For a row without a time,
/// every base force push since the row before it is the nearest one for
/// some moment it can have been pushed at.
function basePushesNear(items: readonly HistoryItem[], at: number, timed: boolean): BaseForcePush[] {
  const pushes = (from: number, to?: number) => items.slice(from, to).flatMap((item) => baseForcePush(item) ?? [])
  const since = sincePush(items, at, timed)
  return [...pushes(0, since).slice(-1), ...pushes(since, at), ...pushes(at + 1).slice(0, 1)]
}

/// The branches the pull request left at `items[from]` or later.
function targetsLeft(items: readonly HistoryItem[], from = 0): string[] {
  return items.slice(from).flatMap((item) => (item.kind === 'separator' && item.separator.kind === 'base-changed' ? [item.separator.from] : []))
}

/// The target tips GitHub recorded that `head` may have been built on.
/// `baseRefOid` comes first, and no commit is listed twice.
///
/// An earlier target's tip is the one it had when the pull request last
/// left it, so it is a candidate only for a head pushed before that: a head
/// pushed after was never built on that branch. A head that is not a row has
/// no time, and a target with no record of being left has none either; both
/// keep the candidate.
export function candidateTips(
  snapshot: PullRequestSnapshot,
  history: PushHistory,
  head: CommitSha,
): readonly CandidateTip[] {
  const tips = new Map<CommitSha, CandidateTip>()
  const add = (sha: CommitSha | null, source: CandidateTip['source']) => {
    if (sha !== null && !tips.has(sha)) tips.set(sha, { sha, source })
  }

  add(snapshot.baseRefOid, 'pr-base')
  let pushed = false
  const leftLater = new Set<string>()
  history.items.forEach((item, at) => {
    if (item.kind !== 'row' || item.row.sha !== head) return
    pushed = true
    const timed = item.row.at !== null
    for (const event of basePushesNear(history.items, at, timed)) {
      add(event.before, 'base-push')
      add(event.after, 'base-push')
    }
    for (const name of targetsLeft(history.items, sincePush(history.items, at, timed))) leftLater.add(name)
  })
  const everLeft = new Set(targetsLeft(history.items))
  for (const target of snapshot.earlierTargets) {
    if (!pushed || !everLeft.has(target.name) || leftLater.has(target.name)) add(target.tip, 'earlier-target')
  }
  return [...tips.values()]
}

type Found = Extract<RangeAnswer, { readonly kind: 'found' }>

interface Answered {
  readonly tip: CandidateTip
  readonly answer: Found
}

/// Negative when `x` is the better base: fewer own commits, then fewer
/// commits behind, then `baseRefOid`. Zero when the rule prefers neither.
function preference(x: Answered, y: Answered): number {
  const rank = (tip: CandidateTip) => (tip.source === 'pr-base' ? 0 : 1)
  return x.answer.aheadBy - y.answer.aheadBy || x.answer.behindBy - y.answer.behindBy || rank(x.tip) - rank(y.tip)
}

/// The base of `head` is its merge base with the candidate that leaves the
/// fewest own commits. It is never taken from where a branch points now. Nothing is chosen until every
/// candidate has answered, so a late answer cannot change a base in use.
export function chooseBase(
  head: CommitSha,
  candidates: readonly CandidateTip[],
  answers: readonly (RangeAnswer | null)[],
): BaseChoice {
  let best: Answered | null = null
  for (const [i, tip] of candidates.entries()) {
    const answer = answers[i] ?? null
    if (answer === null) return { kind: 'pending' }
    if (answer.kind !== 'found') continue
    if (best === null || preference({ tip, answer }, best) < 0) best = { tip, answer }
  }
  if (best === null) return { kind: 'unavailable' }
  return {
    kind: 'based',
    version: { base: best.answer.mergeBase, head },
    tip: best.tip,
    ownCommits: best.answer.aheadBy,
    behind: best.answer.behindBy,
  }
}
