import type { CommitSha } from '../core/types.ts'
import type { ActivityEntry, ActivityLog, EpochMs, PullRequestSnapshot, TimelineEvent } from '../github/types.ts'
import type { HeadRow, HistoryItem, HistoryNote, PushHistory, Separator } from './types.ts'

type HeadForcePush = Extract<TimelineEvent, { readonly kind: 'head-force-pushed' }>

/// One move of the head branch, from either source.
interface Edge {
  readonly before: CommitSha | null
  readonly after: CommitSha | null
  readonly at: EpochMs
  readonly actor: string | null
  readonly kind: Exclude<HeadRow['kind'], 'inferred'>
}

function byTime<T extends { readonly at: EpochMs }>(list: readonly T[]): T[] {
  return [...list].sort((x, y) => x.at - y.at)
}

function movesBranch(entry: ActivityEntry): entry is ActivityEntry & Edge {
  return entry.kind !== 'deleted'
}

interface Span {
  readonly from: EpochMs
  readonly to: EpochMs
}

/// The spans in which the pull request was closed, oldest first. While it
/// is closed its branch can move without the pull request having those
/// heads. A pull request that is closed or merged now has a last span
/// without an end.
function closedSpans(snapshot: PullRequestSnapshot): Span[] {
  const spans: Span[] = []
  let from: EpochMs | null = null
  for (const event of byTime(snapshot.events)) {
    if (event.kind === 'closed') from ??= event.at
    if (event.kind === 'reopened' && from !== null) {
      spans.push({ from, to: event.at })
      from = null
    }
  }
  const end = snapshot.state === 'OPEN' ? null : (snapshot.mergedAt ?? snapshot.closedAt ?? from)
  if (end !== null) spans.push({ from: end, to: Infinity })
  return spans
}

/// The moves of one closed span as the pull request saw them when it was
/// reopened: one move from the head it was closed with to the head it was
/// reopened with, or none when the two are the same. Only plain pushes all
/// the way make it a push.
function reopenedWith(before: CommitSha | null, moves: readonly Edge[]): Edge[] {
  const last = moves[moves.length - 1]
  if (last.after === before) return []
  const plain = moves.every((move) => move.kind === 'push' || move.kind === 'merge')
  return [{ before, after: last.after, at: last.at, actor: last.actor, kind: plain ? last.kind : 'force-push' }]
}

/// What the activity log says about the pull request's life: the entry that
/// set the head at creation, and the moves from then on that the pull
/// request had as heads. Moves made while it was closed are not among them.
function loggedEdges(snapshot: PullRequestSnapshot): { anchor: Edge | null; edges: Edge[] } {
  if (snapshot.activity.status === 'unavailable') return { anchor: null, edges: [] }
  // GitHub lists the log newest first. Reversing before the stable sort keeps
  // two entries of one timestamp in the order they happened.
  const moves = byTime(snapshot.activity.entries.filter(movesBranch).reverse())
  const anchor = moves.findLastIndex((move) => move.at <= snapshot.createdAt)
  const spans = closedSpans(snapshot)

  // Runs of moves that fall in one closed span; a move outside every span is a run of its own.
  const runs: { readonly span: Span | null; readonly moves: Edge[] }[] = []
  for (const move of moves.slice(anchor + 1)) {
    const span = spans.find(({ from, to }) => from < move.at && move.at < to) ?? null
    const run = runs.at(-1)
    if (run && span !== null && run.span === span) run.moves.push(move)
    else runs.push({ span, moves: [move] })
  }

  const edges: Edge[] = []
  let head = anchor < 0 ? null : moves[anchor].after
  for (const run of runs) {
    const seen = run.span === null ? run.moves : run.span.to === Infinity ? [] : reopenedWith(head ?? run.moves[0].before, run.moves)
    edges.push(...seen)
    head = seen.at(-1)?.after ?? head
  }
  return { anchor: anchor < 0 ? null : moves[anchor], edges }
}

/// The force pushes of the timeline that the log does not already report.
/// An event and a log entry are one push when the entry is a force push with
/// the event's commits; a commit the event has lost matches any.
///
/// Pairing runs from the newest push back. Both sources are whole at that
/// end: a log cut short lacks its oldest entries, and the commits GitHub has
/// collected are old ones. Run from the oldest push, an old event that lost
/// its commits would take the log entry of a later push.
function unloggedEdges(events: readonly HeadForcePush[], logged: readonly Edge[]): Edge[] {
  const unmatched = logged.filter((edge) => edge.kind === 'force-push')
  const edges: Edge[] = []
  for (const event of byTime(events).reverse()) {
    const twin = unmatched.findLastIndex(
      (edge) =>
        (event.before === null || event.before === edge.before) &&
        (event.after === null || event.after === edge.after),
    )
    if (twin < 0) {
      edges.push({ before: event.before, after: event.after, at: event.at, actor: event.actor, kind: 'force-push' })
    } else {
      unmatched.splice(twin, 1)
    }
  }
  return edges.reverse()
}

function headRows(anchor: Edge | null, edges: readonly Edge[], head: CommitSha): HeadRow[] {
  const rows: HeadRow[] = []
  const pushed = (edge: Edge) => {
    rows.push({ index: rows.length, sha: edge.after, at: edge.at, actor: edge.actor, kind: edge.kind })
  }
  const inferred = (sha: CommitSha) => {
    rows.push({ index: rows.length, sha, at: null, actor: null, kind: 'inferred' })
  }

  if (anchor !== null) pushed(anchor)
  for (const edge of edges) {
    if (edge.before !== null && edge.before !== rows.at(-1)?.sha) inferred(edge.before)
    pushed(edge)
  }
  if (rows.at(-1)?.sha !== head) inferred(head)
  return rows
}

/// Puts each separator before the first row that is later than it. A row
/// without a time stands with the row after it, and last when none follows.
function interleave(rows: readonly HeadRow[], separators: readonly Separator[]): HistoryItem[] {
  const times = new Array<EpochMs>(rows.length)
  let following = Infinity
  for (let i = rows.length - 1; i >= 0; i--) following = times[i] = rows[i].at ?? following

  const items: HistoryItem[] = []
  let next = 0
  rows.forEach((row, i) => {
    for (; next < separators.length && separators[next].at < times[i]; next++) {
      items.push({ kind: 'separator', separator: separators[next] })
    }
    items.push({ kind: 'row', row })
  })
  for (; next < separators.length; next++) items.push({ kind: 'separator', separator: separators[next] })
  return items
}

/// A log read to its end says which head came first only if it holds an
/// entry from the pull request's creation or before. GitHub keeps no entry
/// older than a few years, so a whole log can still start too late, or be empty.
function notes(activity: ActivityLog, anchored: boolean): HistoryNote[] {
  if (activity.status === 'unavailable') return ['pushes-may-be-folded']
  if (activity.status === 'partial') return ['older-pushes-not-loaded']
  if (anchored) return []
  return activity.entries.some(movesBranch) ? ['older-pushes-not-loaded'] : ['pushes-may-be-folded']
}

/// The heads the pull request had, oldest first, with the base-branch
/// events between them: the head at its creation, then every move of its
/// branch that the activity log or a force-push event records while it was
/// open.
export function buildHistory(snapshot: PullRequestSnapshot): PushHistory {
  const forcePushes: HeadForcePush[] = []
  const separators: Separator[] = []
  for (const event of snapshot.events) {
    if (event.kind === 'head-force-pushed') forcePushes.push(event)
    if (event.kind === 'base-force-pushed' || event.kind === 'base-changed') separators.push(event)
  }

  const { anchor, edges: logged } = loggedEdges(snapshot)
  // The sort is stable, so a logged edge stays before an unlogged one of the same time.
  const edges = byTime([...logged, ...unloggedEdges(forcePushes, logged)])
  const rows = headRows(anchor, edges, snapshot.headRefOid)
  return { rows, items: interleave(rows, byTime(separators)), notes: notes(snapshot.activity, anchor !== null) }
}
