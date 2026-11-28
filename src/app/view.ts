/// The page as a function of the state. Everything is read through the
/// resolution of the current URL (`needs.ts`), so a result stored for
/// another selection has no path to the page. "No changes" is said
/// from a `ResultView` 'ready', which only a resolved `compare` stored
/// under the URL's own key gives.

import type { CommitRole, CommitSha } from '../core/types.ts'
import type { PullRequestSnapshot } from '../github/types.ts'
import type { HeadChoice, PushHistory, Selection } from '../history/types.ts'
import type { ComparisonResolution, Derivers, FullRowResolution, HeadResolution, PairResolution, Resolution } from './needs.ts'
import { READS, commitsOf, createResolver, failedMeta, resolveHead } from './needs.ts'
import type { Loaded, State } from './state.ts'
import type {
  CommitCheck,
  CommitsView,
  ComparisonView,
  FetchState,
  FullRowView,
  HistoryRowView,
  HistoryView,
  OtherView,
  PullView,
  ResultView,
  VersionView,
  View,
  ViewName,
} from './types.ts'
import { pullRequestUrl } from './url.ts'

// ---------------------------------------------------------------------------
// Keeping objects that did not change

/// Whether two values are equal down to `depth` levels of plain objects
/// and arrays; below that, and for anything else, only the same object is equal.
function same(prev: unknown, next: unknown, depth: number): boolean {
  if (Object.is(prev, next)) return true
  if (depth === 0 || typeof prev !== 'object' || typeof next !== 'object' || prev === null || next === null) {
    return false
  }
  if (Array.isArray(prev) || Array.isArray(next)) {
    return (
      Array.isArray(prev) &&
      Array.isArray(next) &&
      prev.length === next.length &&
      prev.every((item, i) => same(item, next[i], depth - 1))
    )
  }
  if (Object.getPrototypeOf(prev) !== Object.prototype || Object.getPrototypeOf(next) !== Object.prototype) return false
  const [before, after] = [prev, next] as Record<string, unknown>[]
  const keys = Object.keys(before)
  return (
    keys.length === Object.keys(after).length &&
    keys.every((key) => key in after && same(before[key], after[key], depth - 1))
  )
}

/// Remembers the last value of each named part of the view and hands it
/// back when the new value is equal to `depth` levels, so a part that did
/// not change is the same object as before. Parts are built leaves first:
/// one level is enough where the children were kept themselves or come
/// from the state by reference.
function createKeeper(): <T>(part: string, next: T, depth?: number) => T {
  const last = new Map<string, unknown>()
  return <T>(part: string, next: T, depth = 1): T => {
    if (last.has(part) && same(last.get(part), next, depth)) return last.get(part) as T
    last.set(part, next)
    return next
  }
}

/// The last result of `compute`, for as long as it is called with the same objects.
function remember<Args extends readonly unknown[], Result>(
  compute: (...args: Args) => Result,
): (...args: Args) => Result {
  let last: { readonly args: Args; readonly result: Result } | null = null
  return (...args) => {
    if (!last || !same(last.args, args, 1)) last = { args, result: compute(...args) }
    return last.result
  }
}

// ---------------------------------------------------------------------------
// Parts

function failedView(entry: Extract<Loaded<unknown>, { readonly state: 'failed' }>) {
  return { state: 'failed', failure: entry.failure, retryAt: entry.retryAt } as const
}

/// A fetch not yet started is shown as loading: with a token and a pull
/// request in the URL the session starts it in the turn that made it missing.
function fetchState(state: State, resolution: ResolvedPull): FetchState {
  if (state.token === null) return { state: 'needs-token' }
  const fetch = resolution.entry?.fetch
  if (fetch === undefined || fetch.state === 'loading') return { state: 'loading' }
  return fetch.state === 'failed' ? failedView(fetch) : { state: 'done' }
}

function versionView(head: HeadResolution): VersionView {
  for (const { entry } of head.candidates) if (entry?.state === 'failed') return failedView(entry)
  const { choice, meta } = head
  if (choice.kind === 'pending') return { state: 'resolving' }
  if (choice.kind === 'unavailable') return { state: 'unavailable' }
  if (meta?.state === 'failed') return failedView(meta)
  const { version, tip, ownCommits, behind } = choice
  return { state: 'based', version, tip, ownCommits, behind }
}

type NamedPair = Extract<PairResolution, { readonly kind: 'named' }>
type ResolvedPull = Extract<Resolution, { readonly kind: 'pull' }>

function oldVersionView(pair: NamedPair): VersionView {
  if (pair.old !== 'none') return versionView(pair.old)
  return { state: 'empty', at: pair.new.choice.kind === 'based' ? pair.new.choice.version.base : null }
}

const BLOCKED: ResultView = { state: 'blocked' }
const PENDING: ResultView = { state: 'pending' }

/// What `view` of the pair's sides, resolved as `compared`, says so far.
function resultView(
  pair: NamedPair,
  view: ViewName,
  compared: ComparisonResolution | null,
  old: VersionView,
  next: VersionView,
): ResultView {
  const stopped = (version: VersionView) => version.state === 'failed' || version.state === 'unavailable'
  // A stopped version blocks the view that reads its side: the version
  // itself, or under a focus the commit found in its list.
  const reads = READS[view]
  if ((reads.new && stopped(next)) || (reads.old && stopped(old)) || pair.focus?.state === 'unusable') return BLOCKED
  // Nothing is compared until the sides the view reads are known.
  if (compared === null) return PENDING
  const { entry } = compared
  if (entry === undefined) {
    // A whole version whose metadata failed has stopped above: this is a focused commit's.
    const failed = failedMeta(compared)
    return failed ? { ...failedView(failed), partial: null } : PENDING
  }
  switch (entry.state) {
    case 'loading':
      return { state: 'loading', listings: entry.listings, partial: entry.partial }
    case 'failed':
      return { state: 'failed', failure: entry.failure, retryAt: entry.retryAt, partial: entry.partial }
    case 'done':
      return entry.outcome.kind === 'refused'
        ? { state: 'refused', refusal: entry.outcome.refusal }
        : { state: 'ready', comparison: entry.outcome.comparison }
  }
}

const FULL_LOADING: FullRowView = { state: 'loading' }
const NO_FULL_ROW: FullRowView = { state: 'ready', row: null }

/// What a row asked for in full says so far, `result` being what its view
/// says. Until the row is requested it follows its comparison: loading
/// while that runs, its failure, and no row once it was refused or ended
/// without a row of this key.
function fullRowView(full: FullRowResolution, result: ResultView): FullRowView {
  const { entry } = full
  if (entry?.state === 'ready') return { state: 'ready', row: entry.value }
  if (entry?.state === 'failed') return failedView(entry)
  if (entry?.state === 'loading' || full.need !== null) return FULL_LOADING
  if (result.state === 'failed') return failedView(result)
  return result.state === 'ready' || result.state === 'refused' ? NO_FULL_ROW : FULL_LOADING
}

function fourOf(compared: ComparisonResolution | null): Readonly<Record<CommitRole, CommitSha>> | null {
  return (
    compared && {
      b1: compared.old.version.base,
      h1: compared.old.version.head,
      b2: compared.new.version.base,
      h2: compared.new.version.head,
    }
  )
}

const NO_CHECK: CommitCheck = { state: 'none' }
const CHECK_NOT_ASKED: CommitCheck = { state: 'not-asked' }
const CHECKING: CommitCheck = { state: 'loading' }
const CHECK_REFUSED: CommitCheck = { state: 'refused' }

/// What a line's comparison says so far. A result that is stored shows
/// whoever asked for it; without one, a check that was asked for is
/// loading from the moment its list is known.
function checkView(check: ComparisonResolution | null, asked: boolean): CommitCheck {
  if (check === null) return NO_CHECK
  const { entry } = check
  if (entry?.state === 'loading') return CHECKING
  if (entry?.state === 'failed') return { state: 'failed', failure: entry.failure }
  if (entry?.state === 'done') {
    return entry.outcome.kind === 'refused'
      ? CHECK_REFUSED
      : { state: 'ready', summary: entry.outcome.comparison.summary }
  }
  if (!asked) return CHECK_NOT_ASKED
  const failed = failedMeta(check)
  return failed ? { state: 'failed', failure: failed.failure } : CHECKING
}

function unlistedOf(head: HeadResolution | 'none'): number {
  return head !== 'none' && head.meta?.state === 'ready' ? head.meta.value.olderCommits : 0
}

function commitsView(pair: NamedPair): CommitsView {
  const old = commitsOf(pair.old)
  const next = commitsOf(pair.new)
  for (const list of [old, next]) if (list?.state === 'failed') return failedView(list)
  const { lines } = pair
  if (lines !== null) {
    const checks = lines.checks.map((check) => checkView(check, lines.asked))
    return { state: 'ready', pairs: lines.pairs, checks, unlisted: { old: unlistedOf(pair.old), new: unlistedOf(pair.new) } }
  }
  const inFlight = old?.state === 'loading' || next?.state === 'loading'
  const based = pair.versions.old !== null && pair.versions.new !== null
  return based && inFlight ? { state: 'loading' } : { state: 'pending' }
}

/// The SHAs among the history's rows that no candidate tip yields a base
/// for, by the answers in the state. A SHA nobody selected has no answers
/// and is not among them.
function unavailableHeads(
  deps: Derivers,
  ranges: State['ranges'],
  versions: State['versions'],
  snapshot: PullRequestSnapshot,
  history: PushHistory,
  owner: string,
  name: string,
): ReadonlySet<CommitSha> {
  const heads = new Set(history.rows.flatMap((row) => row.sha ?? []))
  const choice = (head: CommitSha) =>
    resolveHead({ ranges, versions }, deps.history, { owner, name }, { snapshot, history }, head).choice
  return new Set([...heads].filter((head) => choice(head).kind === 'unavailable'))
}

function historyRows(
  history: PushHistory,
  unavailable: ReadonlySet<CommitSha>,
  selection: Selection | null,
): HistoryRowView[] {
  const oldSha = selection === null || selection.old === 'none' ? null : selection.old.sha
  return history.rows.map((row) => ({
    row,
    enabled: row.sha !== null && !unavailable.has(row.sha),
    isNew: row.sha !== null && row.sha === selection?.new.sha,
    isOld: row.sha !== null && row.sha === oldSha,
  }))
}

function oldChoices(rows: readonly HistoryRowView[], selection: Selection): HeadChoice[] {
  const lastRow = new Map<CommitSha, number>()
  for (const { row, enabled } of rows) {
    if (enabled && row.sha !== null && row.sha !== selection.new.sha) lastRow.set(row.sha, row.index)
  }
  const choices = [...lastRow].map(([sha, row]) => ({ sha, row })).sort((x, y) => x.row - y.row)
  const { old } = selection
  return old !== 'none' && old.row === null ? [...choices, { sha: old.sha, row: null }] : choices
}

// ---------------------------------------------------------------------------
// The view

/// A function from the state to the page. The same state object gives the
/// same `View` object, and a part of the view whose content did not change
/// is the same object as before, so components can compare by reference.
/// `resolve` is the session's resolver when it has one, so the page and the
/// requests are read from one resolution.
export function createDeriveView(
  deps: Derivers,
  resolve: (state: State) => Resolution = createResolver(deps),
): (state: State) => View {
  const keep = createKeeper()
  const unavailable = remember(unavailableHeads)

  const comparisonView = (pair: PairResolution, rows: readonly HistoryRowView[]): ComparisonView => {
    if (pair.kind === 'unnamed') return keep('unnamed', pair)
    const { selection } = pair
    const old = keep('old', oldVersionView(pair), 3)
    const next = keep('new', versionView(pair.new), 3)
    // Each view's parts are kept under its own name, so the view a file
    // asked for and the same view shown later are the same objects.
    const otherView = (view: ViewName, compared: ComparisonResolution | null): OtherView => {
      const result = keep(`result ${view}`, resultView(pair, view, compared, old, next))
      const rows = pair.full.filter((full) => full.view === view)
      return keep(`view ${view}`, {
        four: keep(`four ${view}`, fourOf(compared)),
        result,
        full: keep(`full ${view}`, Object.fromEntries(rows.map((full) => [full.key, fullRowView(full, result)])), 2),
      })
    }
    const shown = otherView(pair.view.shown, pair.compared)
    const views: Record<ViewName, OtherView | null> = { interdiff: null, new: null, old: null }
    for (const { view, compared } of pair.wanted) views[view] = otherView(view, compared)
    views[pair.view.shown] = shown
    const commits = commitsView(pair)
    const checked =
      commits.state === 'ready'
        ? { ...commits, checks: keep('checks', commits.checks, 2), unlisted: keep('unlisted', commits.unlisted) }
        : commits
    return keep('comparison', {
      kind: 'named',
      key: `${selection.new.sha}:${selection.old === 'none' ? 'none' : selection.old.sha}`,
      sides: pair.sides,
      selection: keep('selection', selection, 2),
      oldChoices: keep('oldChoices', oldChoices(rows, selection), 2),
      old,
      new: next,
      focus: keep('focus', pair.focus),
      view: keep('viewChoice', pair.view, 2),
      four: shown.four,
      result: shown.result,
      views: keep('views', views),
      commits: keep('commits', checked),
    })
  }

  const pullView = (state: State, resolution: Resolution): PullView => {
    if (resolution.kind === 'none') return keep('none', { kind: 'none' })
    if (resolution.kind === 'invalid') return keep('invalid', { kind: 'invalid', text: resolution.text })

    const { shown, pair } = resolution
    const pr = keep('pr', resolution.pr, 2)
    const url = pullRequestUrl(pr)
    const fetch = keep('fetch', fetchState(state, resolution), 3)
    if (shown === null || pair === null) {
      const history: HistoryView = keep('history', { shown: null, fetch })
      return keep('pull', { kind: 'pull', pr, url, history, comparison: null })
    }
    const { owner, name } = resolution.pr.repo
    const gone = unavailable(deps, state.ranges, state.versions, shown.snapshot, shown.history, owner, name)
    const selection = pair.kind === 'named' ? pair.selection : null
    const rows = keep('rows', historyRows(shown.history, gone, selection), 2)
    const history: HistoryView = keep('history', {
      shown: keep('shown', { snapshot: shown.snapshot, history: shown.history, from: shown.from, rows }),
      fetch,
    })
    const comparison = comparisonView(pair, rows)
    return keep('pull', { kind: 'pull', pr, url, history, comparison })
  }

  let last: { readonly state: State; readonly view: View } | null = null
  return (state) => {
    if (last?.state !== state) {
      const view: View = { hasToken: state.token !== null, recent: state.recent, pull: pullView(state, resolve(state)) }
      last = { state, view: keep('view', view) }
    }
    return last.view
  }
}
