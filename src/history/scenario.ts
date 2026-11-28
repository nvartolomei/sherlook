/// Test support for the history group; only tests import it.
///
/// A pull request is told as a story: the pushes that really happened to its
/// head branch, in three parts. From a story come the snapshot GitHub's two
/// sources would give, and the rows a correct history must show. The history
/// has to find the edges of the pull request's life from timestamps; the
/// story states them.

import type { CommitSha } from '../core/types.ts'
import type { ActivityEntry, EpochMs, PullRequestSnapshot, TimelineEvent } from '../github/types.ts'
import type { HeadRow, PushHistory } from './types.ts'

/// A commit id that holds `n`. `sha(1)` to `sha(26)` print as A to Z in `show`.
export function sha(n: number): CommitSha {
  return n.toString(16).padStart(40, '0') as CommitSha
}

/// The target tip a story's snapshot records as `baseRefOid`.
export const TARGET = sha(0xba5e)

/// One thing that happened to the head branch.
export interface Push {
  readonly kind: ActivityEntry['kind']
  /// The head it left; null for 'deleted'.
  readonly to: CommitSha | null
  readonly at: EpochMs
  readonly actor: string | null
}

/// The life of a pull request's head branch, in three parts, each oldest first.
export interface Story {
  /// Before the pull request was opened. The last one is not a deletion: it
  /// set the pull request's first head.
  readonly before: readonly Push[]
  readonly createdAt: EpochMs
  /// While the pull request was open.
  readonly during: readonly Push[]
  /// Null while the pull request is open.
  readonly end: { readonly state: 'CLOSED' | 'MERGED'; readonly at: EpochMs } | null
  /// After it was closed or merged.
  readonly after: readonly Push[]
}

/// One push of each kind, by `ann` unless told otherwise.
export const created = (to: CommitSha, at: EpochMs, actor: string | null = 'ann'): Push => ({ kind: 'created', to, at, actor })
export const pushed = (to: CommitSha, at: EpochMs, actor: string | null = 'ann'): Push => ({ kind: 'push', to, at, actor })
export const forced = (to: CommitSha, at: EpochMs, actor: string | null = 'ann'): Push => ({ kind: 'force-push', to, at, actor })
export const merged = (to: CommitSha, at: EpochMs, actor: string | null = 'ann'): Push => ({ kind: 'merge', to, at, actor })
export const deleted = (at: EpochMs, actor: string | null = 'ann'): Push => ({ kind: 'deleted', to: null, at, actor })

/// A story with the parts left out empty and the pull request open.
export function tell(parts: Pick<Story, 'before' | 'createdAt'> & Partial<Story>): Story {
  return { during: [], end: null, after: [], ...parts }
}

/// The branch's whole activity log, oldest first.
function entriesOf(story: Story): ActivityEntry[] {
  let head: CommitSha | null = null
  return [...story.before, ...story.during, ...story.after].map((push) => {
    const entry = { kind: push.kind, before: head, after: push.to, at: push.at, actor: push.actor }
    head = push.to
    return entry
  })
}

/// The activity log as GitHub gives it: newest first.
export function logOf(story: Story): ActivityEntry[] {
  return entriesOf(story).reverse()
}

/// The timeline's event for each force push made while the pull request was
/// open. `skew()` is added to each event's time: GitHub stamps an event a
/// few seconds after the log entry of the same push.
export function forcePushesOf(story: Story, skew: () => number = () => 0): TimelineEvent[] {
  return entriesOf(story)
    .slice(story.before.length, story.before.length + story.during.length)
    .filter((entry) => entry.kind === 'force-push')
    .map((entry) => ({
      kind: 'head-force-pushed',
      at: entry.at + skew(),
      actor: entry.actor,
      before: entry.before,
      after: entry.after,
    }))
}

/// The rows the story's history must have: the head at creation, then every
/// push while the pull request was open, each with its own time.
export function headsOf(story: Story): HeadRow[] {
  return [...story.before.slice(-1), ...story.during]
    .flatMap((push) =>
      push.kind === 'deleted' ? [] : [{ sha: push.to, at: push.at, actor: push.actor, kind: push.kind }],
    )
    .map((row, index) => ({ index, ...row }))
}

/// What GitHub would answer for the story: a complete log, and every force
/// push made while open as a timeline event with both commits.
export function snapshotOf(story: Story, skew?: () => number): PullRequestSnapshot {
  const head = headsOf(story).at(-1)?.sha
  if (!head) throw new Error('a story needs a push before the pull request is opened')
  return {
    pr: { repo: { owner: 'example', name: 'repo' }, number: 7 },
    title: 'A change',
    author: 'ann',
    state: story.end?.state ?? 'OPEN',
    createdAt: story.createdAt,
    closedAt: story.end?.at ?? null,
    mergedAt: story.end?.state === 'MERGED' ? story.end.at : null,
    baseRefName: 'main',
    baseRefOid: TARGET,
    headRefName: 'topic',
    headRefOid: head,
    headRepository: { owner: 'example', name: 'repo' },
    commitCount: 1,
    events: forcePushesOf(story, skew),
    activity: { status: 'complete', entries: logOf(story) },
    earlierTargets: [],
    fetchedAt: 0,
  }
}

/// `events` in timeline order, as a snapshot holds them.
export function inTimelineOrder(events: readonly TimelineEvent[]): TimelineEvent[] {
  return [...events].sort((x, y) => x.at - y.at)
}

function letter(commit: CommitSha | null): string {
  if (commit === null) return 'null'
  const n = Number.parseInt(commit, 16)
  return /^[0-9a-f]{40}$/.test(commit) && n >= 1 && n <= 26 ? String.fromCharCode(64 + n) : JSON.stringify(commit)
}

/// One line per item, for whole-history assertions: `A force-push 2000 ann`
/// for a row (commit, kind, time, actor; `-` for a null time or actor) and
/// `-- base-changed 1500` for a separator.
export function show(history: PushHistory): string[] {
  return history.items.map((item) => {
    if (item.kind === 'separator') return `-- ${item.separator.kind} ${item.separator.at}`
    const { sha: commit, kind, at, actor } = item.row
    return `${letter(commit)} ${kind} ${at ?? '-'} ${actor ?? '-'}`
  })
}

/// A seeded generator (mulberry32): the same seed gives the same numbers in [0, 1).
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/// An integer in [0, n).
export function below(rand: () => number, n: number): number {
  return Math.floor(rand() * n)
}

/// A random story over six commits, so heads repeat (A, B, A). Pushes are at
/// least five seconds apart, so a skew of up to two seconds either way keeps
/// their order. The branch may be deleted and created again at any point.
export function randomStory(rand: () => number): Story {
  const actors = ['ann', 'bo', null]
  const kinds = ['push', 'push', 'force-push', 'force-push', 'force-push', 'merge', 'deleted'] as const
  let at = 1_000_000
  let head: CommitSha | null = null

  const push = (): Push => {
    at += 5_000 + below(rand, 60_000)
    const kind = head === null ? 'created' : kinds[below(rand, kinds.length)]
    let to: CommitSha | null = null
    if (kind !== 'deleted') {
      do {
        to = sha(1 + below(rand, 6))
      } while (to === head)
    }
    head = to
    return { kind, to, at, actor: actors[below(rand, actors.length)] }
  }
  const pushes = (count: number) => Array.from({ length: count }, push)

  const before = pushes(1 + below(rand, 3))
  if (head === null) before.push(push())
  const createdAt = at + 1000 * below(rand, 3)
  const during = pushes(below(rand, 10))
  if (below(rand, 3) === 0) return { before, createdAt, during, end: null, after: [] }
  const end = { state: below(rand, 2) === 0 ? 'CLOSED' : 'MERGED', at: Math.max(createdAt, at) + 1000 * below(rand, 3) } as const
  return { before, createdAt, during, end, after: pushes(below(rand, 3)) }
}
