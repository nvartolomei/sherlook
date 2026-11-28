/// The session's whole state, the keys its results are stored under, and the
/// pure updates. Nothing here is derived from another part of the state, and
/// no update mutates: each returns a new state, or the same one when nothing
/// changes.
///
/// A key is made of the inputs of the request it stores and of nothing else,
/// so a result can only ever be read by a URL that names those inputs.

import type { CommitSha, CompareOutcome, ObjectId, PlannedRow, Row, Version } from '../core/types.ts'
import type {
  EpochMs,
  PullRef,
  PullRequestSnapshot,
  RangeAnswer,
  RepoRef,
  VersionAnswer,
} from '../github/types.ts'
import type { Failure, PartialRows, RecentPullRequest, UrlState, ViewName } from './types.ts'

// ---------------------------------------------------------------------------
// Shape

/// A request's result. A missing entry means "not requested"; an entry in
/// state 'loading' means a request is in flight.
export type Loaded<T> =
  | { readonly state: 'loading' }
  /// `retryAt` is set when the session will retry by itself.
  | { readonly state: 'failed'; readonly failure: Failure; readonly retryAt: EpochMs | null }
  | { readonly state: 'ready'; readonly value: T }

/// One `compare` call, with what its observer has reported so far.
export type ComparisonEntry =
  | { readonly state: 'loading'; readonly listings: number; readonly partial: PartialRows | null }
  | {
      readonly state: 'failed'
      readonly failure: Failure
      readonly retryAt: EpochMs | null
      readonly partial: PartialRows | null
    }
  | { readonly state: 'done'; readonly outcome: CompareOutcome }

/// What is known of one pull request.
export interface PullEntry {
  /// The cache's answer: absent until asked, 'reading' while the read runs,
  /// null for a miss. After a second fetch starts it is the snapshot the
  /// first one brought.
  readonly cached?: PullRequestSnapshot | null | 'reading'
  /// This page load's fetch.
  readonly fetch?: Loaded<PullRequestSnapshot>
}

/// Everything the page is a function of.
export interface State {
  readonly url: UrlState
  /// Never part of a key, the view or the URL.
  readonly token: string | null
  readonly recent: readonly RecentPullRequest[]
  /// Blobs the reviewer asked to load although they are over the size budget.
  readonly exempt: ReadonlySet<ObjectId>
  /// By `versionsKey`: the commit lists whose checks the reviewer asked for.
  readonly checksAsked: ReadonlySet<string>
  /// What the page asked for of the sides `sides` names
  /// (`PairResolution.sides`). Forgotten once the page shows other sides.
  readonly asked: Asked | null
  /// By `pullKey`.
  readonly pulls: ReadonlyMap<string, PullEntry>
  /// By `rangeKey`: one entry per `mergeBase(tip, head)` request.
  readonly ranges: ReadonlyMap<string, Loaded<RangeAnswer>>
  /// By `rangeKey`: one entry per `version(tip, head)` request.
  readonly versions: ReadonlyMap<string, Loaded<VersionAnswer>>
  /// By `comparisonKey`.
  readonly comparisons: ReadonlyMap<string, ComparisonEntry>
  /// By `fullRowKey`: one entry per `rowInFull` request. Null when the
  /// comparison has no such row.
  readonly fullRows: ReadonlyMap<string, Loaded<Row | null>>
  /// The keys of the comparisons the page itself named last, the latest
  /// last, `MAX_FINISHED_COMPARISONS` at most.
  readonly shown: readonly string[]
}

/// `State.asked`: what a file of the list asked for besides the URL's view.
export interface Asked {
  readonly sides: string
  /// The views asked for by `Session.loadView`.
  readonly views: ReadonlySet<ViewName>
  /// By view, the `Row.key`s asked for in full by `Session.loadRowInFull`.
  readonly rows: ReadonlyMap<ViewName, ReadonlySet<string>>
}

/// The state of a page that has requested nothing yet.
export function initialState(url: UrlState, token: string | null, recent: readonly RecentPullRequest[]): State {
  return {
    url,
    token,
    recent,
    exempt: new Set(),
    checksAsked: new Set(),
    asked: null,
    pulls: new Map(),
    ranges: new Map(),
    versions: new Map(),
    comparisons: new Map(),
    fullRows: new Map(),
    shown: [],
  }
}

// ---------------------------------------------------------------------------
// Keys

function repoKey(repo: RepoRef): string {
  return `${repo.owner}/${repo.name}`
}

/// `owner/name#number`: the key of `State.pulls`.
export function pullKey(pr: PullRef): string {
  return `${repoKey(pr.repo)}#${pr.number}`
}

/// `owner/name@tip...head`: the key of `State.ranges` and of `State.versions`.
export function rangeKey(repo: RepoRef, tip: CommitSha, head: CommitSha): string {
  return `${repoKey(repo)}@${tip}...${head}`
}

/// `owner/name@b1,h1,b2,h2`: two versions of one repository. The key of
/// `State.checksAsked`: the commit list is a function of the two versions.
export function versionsKey(repo: RepoRef, old: Version, next: Version): string {
  return `${repoKey(repo)}@${old.base},${old.head},${next.base},${next.head}`
}

/// `versionsKey`, followed by `+` and the exempt blob ids in order when
/// there are any: the key of `State.comparisons`. The exempt set is an
/// input of `compare`, so a result computed under another set is another
/// entry.
export function comparisonKey(repo: RepoRef, old: Version, next: Version, exempt: ReadonlySet<ObjectId>): string {
  const four = versionsKey(repo, old, next)
  return exempt.size === 0 ? four : `${four}+${[...exempt].sort().join(',')}`
}

/// The key of `State.fullRows`: a comparison's key and a `Row.key` of it.
/// A row is read in full under the inputs of its comparison, so an answer
/// for another comparison, or for another row, is under another key.
export function fullRowKey(comparison: string, row: string): string {
  return JSON.stringify([comparison, row])
}

function comparisonOfFullRow(key: string): string {
  return (JSON.parse(key) as [string, string])[0]
}

// ---------------------------------------------------------------------------
// Slots: where a request's result lives

/// The place of one request's result: `pulls[key].cached` for 'cached',
/// `pulls[key].fetch` for 'pull', and the entry under `key` of `ranges`,
/// `versions`, `comparisons` and `fullRows` for the other four.
export interface Slot {
  readonly kind: 'cached' | 'pull' | 'range' | 'version' | 'comparison' | 'full'
  readonly key: string
}

/// What a slot holds, as the reconcile loop needs to know it. 'settled' is
/// an answer: a value, a cache miss, a finished comparison or a refusal.
export type SlotStatus =
  | { readonly state: 'missing' }
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly retryAt: EpochMs | null }
  | { readonly state: 'settled' }

const MISSING: SlotStatus = { state: 'missing' }
const LOADING: SlotStatus = { state: 'loading' }
const SETTLED: SlotStatus = { state: 'settled' }

function entryStatus(entry: Loaded<unknown> | ComparisonEntry | undefined): SlotStatus {
  if (entry === undefined) return MISSING
  if (entry.state === 'loading') return LOADING
  return entry.state === 'failed' ? { state: 'failed', retryAt: entry.retryAt } : SETTLED
}

/// The status of a slot.
export function slotStatus(state: State, slot: Slot): SlotStatus {
  switch (slot.kind) {
    case 'cached': {
      const cached = state.pulls.get(slot.key)?.cached
      if (cached === undefined) return MISSING
      return cached === 'reading' ? LOADING : SETTLED
    }
    case 'pull':
      return entryStatus(state.pulls.get(slot.key)?.fetch)
    case 'range':
      return entryStatus(state.ranges.get(slot.key))
    case 'version':
      return entryStatus(state.versions.get(slot.key))
    case 'comparison':
      return entryStatus(state.comparisons.get(slot.key))
    case 'full':
      return entryStatus(state.fullRows.get(slot.key))
  }
}

function withEntry<V>(map: ReadonlyMap<string, V>, key: string, value: V | undefined): ReadonlyMap<string, V> {
  if (value === undefined && !map.has(key)) return map
  const next = new Map(map)
  if (value === undefined) next.delete(key)
  else next.set(key, value)
  return next
}

function without(state: State, part: 'ranges' | 'versions' | 'comparisons' | 'fullRows', key: string): State {
  return state[part].has(key) ? { ...state, [part]: withEntry<unknown>(state[part], key, undefined) } : state
}

function withPull(state: State, key: string, entry: PullEntry): State {
  const empty = entry.cached === undefined && entry.fetch === undefined
  return { ...state, pulls: withEntry(state.pulls, key, empty ? undefined : entry) }
}

/// The snapshot a second fetch leaves on the page while it runs: the one
/// the fetch before it brought, else what the cache gave.
function keptSnapshot(entry: PullEntry): PullEntry['cached'] {
  return entry.fetch?.state === 'ready' ? entry.fetch.value : entry.cached
}

const STARTED = { state: 'loading' } as const

/// A request for a missing slot has started. The same state if the slot is
/// not missing, so one slot never has two requests. A comparison starts
/// with no listings and no rows.
export function started(state: State, slot: Slot): State {
  if (slotStatus(state, slot).state !== 'missing') return state
  switch (slot.kind) {
    case 'cached':
      return withPull(state, slot.key, { ...state.pulls.get(slot.key), cached: 'reading' })
    case 'pull':
      return withPull(state, slot.key, { ...state.pulls.get(slot.key), fetch: STARTED })
    case 'range':
      return { ...state, ranges: withEntry(state.ranges, slot.key, STARTED) }
    case 'version':
      return { ...state, versions: withEntry(state.versions, slot.key, STARTED) }
    case 'comparison':
      return {
        ...state,
        comparisons: withEntry(state.comparisons, slot.key, { state: 'loading', listings: 0, partial: null }),
      }
    case 'full':
      return { ...state, fullRows: withEntry(state.fullRows, slot.key, STARTED) }
  }
}

/// The slot becomes missing: its request was aborted, or it is to be made
/// again. A pull request keeps the snapshot it fetched as its cached one,
/// so a history stays on the page while the next fetch runs. A cache read
/// that has answered is kept: it is read once.
export function dropped(state: State, slot: Slot): State {
  switch (slot.kind) {
    case 'cached': {
      const entry = state.pulls.get(slot.key)
      return entry?.cached === 'reading' ? withPull(state, slot.key, { fetch: entry.fetch }) : state
    }
    case 'pull': {
      const entry = state.pulls.get(slot.key)
      return entry?.fetch === undefined ? state : withPull(state, slot.key, { cached: keptSnapshot(entry) })
    }
    case 'range':
      return without(state, 'ranges', slot.key)
    case 'version':
      return without(state, 'versions', slot.key)
    case 'comparison':
      return without(state, 'comparisons', slot.key)
    case 'full':
      return without(state, 'fullRows', slot.key)
  }
}

// ---------------------------------------------------------------------------
// Answers
//
// Each of these writes under one key, and only into an entry in state
// 'loading': an answer for a slot that was dropped changes nothing.

/// How a request ends.
export type Settled<T> = Exclude<Loaded<T>, { readonly state: 'loading' }>

type FailedEntry = Extract<Loaded<never>, { readonly state: 'failed' }>

/// What a rejection is. A `GitHubError` carries its failure; anything else
/// is a defect, kept with its message.
export function failureOf(error: unknown): Failure {
  if (error instanceof Error && error.name === 'GitHubError' && 'failure' in error) {
    return error.failure as Failure
  }
  return { kind: 'internal', message: error instanceof Error ? error.message : String(error) }
}

/// The shortest wait before a rate limit is tried again. The reset time is
/// on GitHub's clock: on a machine whose clock runs ahead it is already
/// past while GitHub still refuses.
export const MIN_RETRY_WAIT_MS = 10_000

/// The entry of a request that failed at `now`. A rate limit with a reset
/// time is tried again one second after it, and no sooner than
/// `MIN_RETRY_WAIT_MS` after the failure; nothing else is retried unasked.
/// A failure of kind 'aborted' is never stored: the caller drops the slot
/// instead.
export function failed(failure: Failure, now: EpochMs): FailedEntry {
  const retryAt =
    failure.kind === 'rate-limited' && failure.resetAt !== null
      ? Math.max(failure.resetAt + 1000, now + MIN_RETRY_WAIT_MS)
      : null
  return { state: 'failed', failure, retryAt }
}

/// The cache answered: a snapshot, or null for a miss.
export function cachedRead(state: State, key: string, snapshot: PullRequestSnapshot | null): State {
  const entry = state.pulls.get(key)
  return entry?.cached === 'reading' ? withPull(state, key, { ...entry, cached: snapshot }) : state
}

/// The pull request's fetch ended.
export function pullSettled(state: State, key: string, result: Settled<PullRequestSnapshot>): State {
  const entry = state.pulls.get(key)
  return entry?.fetch?.state === 'loading' ? withPull(state, key, { ...entry, fetch: result }) : state
}

/// A `mergeBase` request ended.
export function rangeSettled(state: State, key: string, result: Settled<RangeAnswer>): State {
  return state.ranges.get(key)?.state === 'loading' ? { ...state, ranges: withEntry(state.ranges, key, result) } : state
}

/// A `version` request ended.
export function versionSettled(state: State, key: string, result: Settled<VersionAnswer>): State {
  return state.versions.get(key)?.state === 'loading'
    ? { ...state, versions: withEntry(state.versions, key, result) }
    : state
}

type RunningComparison = Extract<ComparisonEntry, { readonly state: 'loading' }>

function whileComparing(state: State, key: string, update: (entry: RunningComparison) => ComparisonEntry): State {
  const entry = state.comparisons.get(key)
  if (entry?.state !== 'loading') return state
  const next = update(entry)
  return next === entry ? state : { ...state, comparisons: withEntry(state.comparisons, key, next) }
}

/// `CompareObserver.walked`.
export function comparisonWalked(state: State, key: string, listings: number): State {
  return whileComparing(state, key, (entry) => (entry.listings === listings ? entry : { ...entry, listings }))
}

/// `CompareObserver.planned`: every row is known by name and none is computed.
export function comparisonPlanned(state: State, key: string, planned: readonly PlannedRow[]): State {
  return whileComparing(state, key, (entry) => ({
    ...entry,
    partial: { planned, rows: planned.map(() => null) },
  }))
}

/// `CompareObserver.row`. Ignored before `planned` and for an index outside it.
export function comparisonRow(state: State, key: string, index: number, row: Row): State {
  return whileComparing(state, key, (entry) => {
    const { partial } = entry
    if (partial === null || !Number.isInteger(index) || index < 0 || index >= partial.rows.length) return entry
    return { ...entry, partial: { planned: partial.planned, rows: partial.rows.with(index, row) } }
  })
}

/// `compare` rejected at `now`. The rows reported so far stay.
export function comparisonFailed(state: State, key: string, failure: Failure, now: EpochMs): State {
  return whileComparing(state, key, (entry) => ({ ...failed(failure, now), partial: entry.partial }))
}

/// `compare` resolved.
export function comparisonDone(state: State, key: string, outcome: CompareOutcome): State {
  if (state.comparisons.get(key)?.state !== 'loading') return state
  return { ...state, comparisons: withEntry(state.comparisons, key, { state: 'done', outcome }) }
}

/// A `rowInFull` request ended.
export function fullRowSettled(state: State, key: string, result: Settled<Row | null>): State {
  return state.fullRows.get(key)?.state === 'loading'
    ? { ...state, fullRows: withEntry(state.fullRows, key, result) }
    : state
}

/// Finished comparisons kept in memory after the URL stopped needing them.
/// An older one is computed again, from the cache, when a URL names it.
export const MAX_FINISHED_COMPARISONS = 8

/// The page itself compares under `key`: it becomes the latest of `State.shown`.
export function withShown(state: State, key: string): State {
  if (state.shown.at(-1) === key) return state
  const shown = [...state.shown.filter((other) => other !== key), key].slice(-MAX_FINISHED_COMPARISONS)
  return { ...state, shown }
}

/// Every finished comparison is forgotten that is neither among `needed`,
/// the slots the page asks for, nor one of `State.shown`. So the page's own
/// last comparisons outlive their URL, a commit check lives as long as its
/// list is on the page, and a view asked for as long as it is asked for.
/// A finished row in full is forgotten with its comparison.
export function trimmed(state: State, needed: readonly Slot[]): State {
  const kept = new Set([...state.shown, ...needed.flatMap((slot) => (slot.kind === 'comparison' ? [slot.key] : []))])
  const spare = [...state.comparisons].flatMap(([key, entry]) => (entry.state === 'done' && !kept.has(key) ? [key] : []))
  const comparisons = new Map(state.comparisons)
  for (const key of spare) comparisons.delete(key)
  const orphans = [...state.fullRows].flatMap(([key, entry]) =>
    entry.state !== 'loading' && !comparisons.has(comparisonOfFullRow(key)) ? [key] : [],
  )
  if (spare.length === 0 && orphans.length === 0) return state
  const fullRows = new Map(state.fullRows)
  for (const key of orphans) fullRows.delete(key)
  return {
    ...state,
    comparisons: spare.length === 0 ? state.comparisons : comparisons,
    fullRows: orphans.length === 0 ? state.fullRows : fullRows,
  }
}

// ---------------------------------------------------------------------------
// The reviewer's actions

/// The address bar now names `url`.
export function withUrl(state: State, url: UrlState): State {
  return { ...state, url }
}

/// A token was entered. The token is an input of every request and part
/// of no key, so no result stays: what one token is refused, or cannot
/// see, says nothing of another. Each pull request keeps its snapshot as
/// the cached one, so its history stays on the page while it is fetched
/// again. A cache read is not a request and stays as it is.
export function withToken(state: State, token: string): State {
  const pulls = new Map<string, PullEntry>()
  for (const [key, entry] of state.pulls) {
    const cached = keptSnapshot(entry)
    if (cached !== undefined) pulls.set(key, { cached })
  }
  return {
    ...state,
    token,
    pulls,
    ranges: new Map(),
    versions: new Map(),
    comparisons: new Map(),
    fullRows: new Map(),
    shown: [],
  }
}

/// Entries of the start page's list.
export const MAX_RECENT = 10

/// A pull request was fetched: it goes first in the recent list, once.
export function withRecent(state: State, entry: RecentPullRequest): State {
  const [first] = state.recent
  if (first !== undefined && first.url === entry.url && first.title === entry.title) return state
  const others = state.recent.filter((other) => other.url !== entry.url)
  return { ...state, recent: [entry, ...others].slice(0, MAX_RECENT) }
}

/// "Load anyway": these blobs are read whatever their size. Every
/// comparison key changes with the set, so the comparisons are made again.
export function withExempt(state: State, oids: readonly ObjectId[]): State {
  if (oids.every((oid) => state.exempt.has(oid))) return state
  return { ...state, exempt: new Set([...state.exempt, ...oids]) }
}

/// "Check each commit": the checks of the commit list of these two versions
/// are made however many they are.
export function withChecksAsked(state: State, key: string): State {
  return state.checksAsked.has(key) ? state : { ...state, checksAsked: new Set([...state.checksAsked, key]) }
}

function askedOf(state: State, sides: string): Asked {
  return state.asked?.sides === sides ? state.asked : { sides, views: new Set(), rows: new Map() }
}

/// A file of the list asked for `view` of the sides `sides` names. What was
/// asked for other sides before is forgotten.
export function withViewAsked(state: State, sides: string, view: ViewName): State {
  const asked = askedOf(state, sides)
  return asked.views.has(view) ? state : { ...state, asked: { ...asked, views: new Set([...asked.views, view]) } }
}

/// A file of the list asked for its row `key` of `view` in full, of the
/// sides `sides` names. What was asked for other sides before is forgotten.
export function withRowAsked(state: State, sides: string, view: ViewName, key: string): State {
  const asked = askedOf(state, sides)
  const keys = asked.rows.get(view) ?? new Set<string>()
  if (keys.has(key)) return state
  return { ...state, asked: { ...asked, rows: new Map([...asked.rows, [view, new Set([...keys, key])]]) } }
}

/// The page shows the sides `sides` names, or none (null): what was asked
/// for other sides is forgotten, so going back to those does not ask again.
export function withSidesShown(state: State, sides: string | null): State {
  return state.asked === null || state.asked.sides === sides ? state : { ...state, asked: null }
}

/// Signed out: no token, no recent list and no result. The URL stays.
export function signedOut(state: State): State {
  return initialState(state.url, null, [])
}

/// Retry: among `slots`, every failed one and every comparison that ended
/// in a refusal becomes missing, to be requested again.
export function retried(state: State, slots: readonly Slot[]): State {
  return slots.reduce(
    (next, slot) => (isRefusal(next, slot) || slotStatus(next, slot).state === 'failed' ? dropped(next, slot) : next),
    state,
  )
}

function isRefusal(state: State, slot: Slot): boolean {
  const entry = slot.kind === 'comparison' ? state.comparisons.get(slot.key) : undefined
  return entry?.state === 'done' && entry.outcome.kind === 'refused'
}
