/// What the current URL asks for. `createResolver` reads the state along
/// the keys the URL names and along no other; the requests to make (`needs`
/// for the page, `extraNeeds` for the rows and views its files asked for
/// and for its commit list) and the page (`view.ts`) are all taken from its result, so
/// none can reach a result stored for another selection.
///
/// A comparison is always of two versions. The whole versions of a pair,
/// the two commits of a focus and the two commits of a line of the commit
/// list differ only in where their versions come from: a head with the base
/// its candidate tips give, or a commit with its first parent. Those are
/// the two sides, and a view says which two versions are compared: the
/// sides themselves, or one side and the empty version at its base.

import type {
  CommitInfo,
  CommitPairing,
  CommitSha,
  Core,
  ObjectId,
  RenameHints,
  Row,
  TreeLookup,
  Version,
} from '../core/types.ts'
import type {
  EpochMs,
  PullRef,
  PullRequestSnapshot,
  RangeAnswer,
  RepoRef,
  VersionAnswer,
  VersionMeta,
} from '../github/types.ts'
import type { BaseChoice, CandidateTip, HistoryModule, PushHistory, Selection } from '../history/types.ts'
import type { ComparisonEntry, Loaded, PullEntry, Slot, State } from './state.ts'
import { comparisonKey, fullRowKey, pullKey, rangeKey, slotStatus, versionsKey } from './state.ts'
import type { CommitParam, ComparisonView, FocusView, UrlState, ViewName } from './types.ts'

/// The functions of the other groups that the derivations call. `SessionDeps` has them.
export interface Derivers {
  readonly core: Pick<Core, 'pairCommits' | 'emptyVersion'>
  readonly history: HistoryModule
}

// ---------------------------------------------------------------------------
// Needs: one request each, addressed by the slot its result goes to

/// `GitHub.cachedPullRequest(pr)`.
export interface CachedNeed extends Slot {
  readonly kind: 'cached'
  readonly pr: PullRef
}

/// `GitHub.pullRequest(pr)`.
export interface PullNeed extends Slot {
  readonly kind: 'pull'
  readonly pr: PullRef
}

/// `GitHub.mergeBase(repo, tip, head)`.
export interface RangeNeed extends Slot {
  readonly kind: 'range'
  readonly repo: RepoRef
  readonly tip: CommitSha
  readonly head: CommitSha
}

/// `GitHub.version(repo, tip, head)`.
export interface VersionNeed extends Slot {
  readonly kind: 'version'
  readonly repo: RepoRef
  readonly tip: CommitSha
  readonly head: CommitSha
}

/// `Core.compare` of two versions, with sources for `repo`. The key names
/// `repo`, the four commits and `exempt`; the hints and paths are functions
/// of the four commits.
export interface ComparisonNeed extends Slot {
  readonly kind: 'comparison'
  readonly repo: RepoRef
  readonly old: Version
  readonly new: Version
  /// The hints of the two versions, from their metadata.
  readonly renames: { readonly old: RenameHints; readonly new: RenameHints }
  /// `Limits.exempt` of the call.
  readonly exempt: ReadonlySet<ObjectId>
  /// The paths both versions' file lists name, for the tree prefetch.
  readonly paths: readonly string[]
}

/// `Core.rowInFull` with the input and sources of `comparison`, for its
/// row `row`. The key names the comparison's key and the row's.
export interface FullRowNeed extends Slot {
  readonly kind: 'full'
  readonly comparison: ComparisonNeed
  /// `Row.key`.
  readonly row: string
}

/// A request the current URL needs. `kind` and `key` are its `Slot`.
export type Need = CachedNeed | PullNeed | RangeNeed | VersionNeed | ComparisonNeed | FullRowNeed

// ---------------------------------------------------------------------------
// Resolution: the URL read against the state

/// One candidate tip of a head and what is known of it.
export interface CandidateResolution {
  readonly tip: CandidateTip
  /// The request that answers it. Null when a `version` answer stored for
  /// the same range already does.
  readonly need: RangeNeed | VersionNeed | null
  /// Absent until requested.
  readonly entry: Loaded<RangeAnswer> | undefined
}

/// A head the URL names: its candidates, its base and its metadata.
export interface HeadResolution {
  readonly head: CommitSha
  /// In the order of `candidateTips`.
  readonly candidates: readonly CandidateResolution[]
  /// From the ready answers; 'pending' until every candidate has one: a
  /// tip not yet answered could leave fewer own commits.
  readonly choice: BaseChoice
  /// The request for the metadata of the chosen version. Null when there is
  /// no base, when the base is the head, and when the chosen candidate's
  /// own `version` answer carries the metadata.
  readonly metaNeed: VersionNeed | null
  /// Absent while there is no base or the request was not made.
  readonly meta: Loaded<VersionMeta> | undefined
}

/// One side of a comparison: a version and what is known of its metadata.
export interface SideResolution {
  readonly version: Version
  /// The request for the metadata; null for a version that needs none.
  readonly metaNeed: VersionNeed | null
  /// Absent until requested.
  readonly meta: Loaded<VersionMeta> | undefined
}

/// The two sides the page sets against each other: the whole versions, or
/// under a focus its commits, each on its first parent. A side is null
/// until it is known, and when the URL names none.
export interface Sides {
  readonly old: SideResolution | null
  readonly new: SideResolution | null
}

/// The sides each view reads. A view is compared, and can be chosen,
/// whatever the state of a side it does not read.
export const READS: Readonly<Record<ViewName, { readonly old: boolean; readonly new: boolean }>> = {
  interdiff: { old: true, new: true },
  new: { old: false, new: true },
  old: { old: true, new: false },
}

/// The view shown and the views that can be chosen: `ComparisonView.view`.
export type ViewChoice = Extract<ComparisonView, { readonly kind: 'named' }>['view']

/// Two versions set against each other. Every view of the whole versions,
/// of the commits of a focus and of the commits of one line of the commit
/// list is read this way, so two of them that name the same four commits
/// name one request and one result.
export interface ComparisonResolution {
  readonly old: SideResolution
  readonly new: SideResolution
  /// Null until both metadata are known.
  readonly need: ComparisonNeed | null
  /// Absent while `need` is null or not requested.
  readonly entry: ComparisonEntry | undefined
}

/// The commit list of a pair, with the check of each line.
export interface LinesResolution {
  readonly pairs: readonly CommitPairing[]
  /// `checks[i]` belongs to `pairs[i]`: its two commits compared alone,
  /// each on its first parent, as the interdiff of a focus on the line. Null
  /// where there is nothing to check: one SHA on both sides, a commit only
  /// one version has, a commit without a parent.
  readonly checks: readonly (ComparisonResolution | null)[]
  /// The key of `State.checksAsked` for this list.
  readonly key: string
  /// Whether the checks are to be requested: the list has at most
  /// `MAX_UNASKED_CHECKS` of them, or the reviewer asked.
  readonly asked: boolean
}

/// The pair the URL names.
export type PairResolution =
  /// `commit` or `base` is not a full SHA; `commit` is reported first.
  | { readonly kind: 'unnamed'; readonly param: 'commit' | 'base'; readonly text: string }
  | {
      readonly kind: 'named'
      readonly selection: Selection
      readonly new: HeadResolution
      readonly old: HeadResolution | 'none'
      /// The URL's `only`, `onlyold` and `view`, as they are written back.
      readonly only: CommitParam
      readonly onlyOld: CommitParam
      readonly urlView: ViewName
      /// The whole versions, each once it has a base. Old 'none' is the
      /// empty version at the new head's base.
      readonly versions: Sides
      /// What the page compares without a focus: the URL's view of the
      /// whole versions. Null until the versions that view reads have a base.
      readonly whole: ComparisonResolution | null
      /// Null until the metadata of both whole versions are known.
      readonly lines: LinesResolution | null
      /// What the URL's `only` and `onlyold` name; null when it has neither.
      readonly focus: FocusView | null
      /// The view of what the page compares: of the whole versions, or
      /// under a focus of its commits.
      readonly view: ViewChoice
      /// What the page compares and requests: `whole`, or with a focus the
      /// view of its commits and not `whole`. Null until the sides the
      /// view reads are known, and under a focus that is unusable.
      readonly compared: ComparisonResolution | null
      /// The sides the page compares, as one string: the pull request, the
      /// pair and the URL's `only` and `onlyold`. The key of `State.asked`.
      readonly sides: string
      /// The views of those sides, besides the one shown, that a file of
      /// the list asked for and that are available, in the order of
      /// `ViewChoice.available`; the interdiff always, as its rows mark the
      /// files with changes in it. Each is read as `compared` is.
      readonly wanted: readonly WantedView[]
      /// The rows asked for in full of the view shown, then of each view of
      /// `wanted`, each view's in the order they were asked for.
      readonly full: readonly FullRowResolution[]
    }

/// A view asked for by a file of the list: `PairResolution.wanted`.
export interface WantedView {
  readonly view: ViewName
  /// Null until the sides the view reads are known.
  readonly compared: ComparisonResolution | null
}

/// A row asked for in full: `PairResolution.full`.
export interface FullRowResolution {
  readonly view: ViewName
  /// `Row.key`.
  readonly key: string
  /// Null until the view's comparison has ended with a row of this key.
  readonly need: FullRowNeed | null
  /// Absent while `need` is null or not requested.
  readonly entry: Loaded<Row | null> | undefined
}

/// The snapshot the page draws: this load's, else the cached one.
export interface ShownSnapshot {
  readonly snapshot: PullRequestSnapshot
  readonly history: PushHistory
  readonly from: 'cache' | 'network'
}

/// The URL read against the state.
export type Resolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly text: string }
  | {
      readonly kind: 'pull'
      readonly pr: PullRef
      readonly cached: CachedNeed
      /// Null without a token: nothing can be fetched.
      readonly fetch: PullNeed | null
      readonly entry: PullEntry | undefined
      readonly shown: ShownSnapshot | null
      /// Null until a snapshot can be shown.
      readonly pair: PairResolution | null
    }

/// The metadata of a version whose base is its head: it has no commits and touches no file.
export const EMPTY_META: VersionMeta = { renames: { complete: true, previous: new Map() }, paths: [], commits: [], olderCommits: 0 }

const NO_COMMITS: Loaded<VersionMeta> = { state: 'ready', value: EMPTY_META }

// GitHub served the range a moment ago and now does not serve its base.
const BASE_GONE: Loaded<VersionMeta> = { state: 'failed', failure: { kind: 'not-found' }, retryAt: null }

/// A head read against the state: the answers of its candidate tips, the
/// base they give, and the metadata of that version. `head` need not be
/// one the URL names; a history row is judged by the same reading.
export function resolveHead(
  state: Pick<State, 'ranges' | 'versions'>,
  history: HistoryModule,
  repo: RepoRef,
  shown: Pick<ShownSnapshot, 'snapshot' | 'history'>,
  head: CommitSha,
): HeadResolution {
  const tips = history.candidateTips(shown.snapshot, shown.history, head)
  const candidates = tips.map((tip): CandidateResolution => {
    const request = { key: rangeKey(repo, tip.sha, head), repo, tip: tip.sha, head }
    const version = state.versions.get(request.key)
    // One request answers a lone candidate's range and metadata together.
    if (tips.length === 1) return { tip, need: { kind: 'version', ...request }, entry: version }
    // A `version` answer in flight or failed must not unsettle a base
    // already chosen from the ranges: only a ready one stands in.
    if (version?.state === 'ready') return { tip, need: null, entry: version }
    return { tip, need: { kind: 'range', ...request }, entry: state.ranges.get(request.key) }
  })
  const answers = candidates.map(({ entry }) => (entry?.state === 'ready' ? entry.value : null))
  const choice = history.chooseBase(head, tips, answers)
  if (choice.kind !== 'based') return { head, candidates, choice, metaNeed: null, meta: undefined }

  const { base } = choice.version
  if (base === head) return { head, candidates, choice, metaNeed: null, meta: NO_COMMITS }

  // compare/tip...head lists the files and commits of base...head, so the
  // chosen candidate's `version` answer has this version's metadata.
  const ofTip = state.versions.get(rangeKey(repo, choice.tip.sha, head))
  if (ofTip?.state === 'ready' && ofTip.value.kind === 'found') {
    return { head, candidates, choice, metaNeed: null, meta: { state: 'ready', value: ofTip.value.meta } }
  }
  const metaNeed: VersionNeed = { kind: 'version', key: rangeKey(repo, base, head), repo, tip: base, head }
  return { head, candidates, choice, metaNeed, meta: metaOf(state.versions.get(metaNeed.key)) }
}

function metaOf(entry: Loaded<VersionAnswer> | undefined): Loaded<VersionMeta> | undefined {
  if (entry?.state !== 'ready') return entry
  return entry.value.kind === 'found' ? { state: 'ready', value: entry.value.meta } : BASE_GONE
}

type Commits = readonly CommitInfo[]
type Pairer = (old: Commits, next: Commits) => readonly CommitPairing[]

const NO_OLD_COMMITS: Loaded<Commits> = { state: 'ready', value: EMPTY_META.commits }

/// The commit list of a head's version, as far as its metadata is known.
/// An old side of 'none' has no commits.
export function commitsOf(head: HeadResolution | 'none'): Loaded<Commits> | undefined {
  if (head === 'none') return NO_OLD_COMMITS
  return head.meta?.state === 'ready' ? { state: 'ready', value: head.meta.value.commits } : head.meta
}

function headSide(head: HeadResolution): SideResolution | null {
  if (head.choice.kind !== 'based') return null
  return { version: head.choice.version, metaNeed: head.metaNeed, meta: head.meta }
}

function emptySide(core: Derivers['core'], base: CommitSha): SideResolution {
  return { version: core.emptyVersion(base), metaNeed: null, meta: NO_COMMITS }
}

/// One commit as a version: the commit on top of its first parent. Null
/// for a root commit. When that is one of the `whole` versions (a version
/// of one commit) it is that side, whose metadata is already asked for.
function commitSide(
  state: State,
  repo: RepoRef,
  whole: readonly SideResolution[],
  commit: CommitInfo,
): SideResolution | null {
  const [parent] = commit.parents
  if (parent === undefined) return null
  const same = whole.find(({ version }) => version.base === parent && version.head === commit.sha)
  if (same) return same
  const metaNeed: VersionNeed = {
    kind: 'version',
    key: rangeKey(repo, parent, commit.sha),
    repo,
    tip: parent,
    head: commit.sha,
  }
  return { version: { base: parent, head: commit.sha }, metaNeed, meta: metaOf(state.versions.get(metaNeed.key)) }
}

function compared(state: State, repo: RepoRef, old: SideResolution, next: SideResolution): ComparisonResolution {
  const oldMeta = old.meta?.state === 'ready' ? old.meta.value : null
  const newMeta = next.meta?.state === 'ready' ? next.meta.value : null
  const need: ComparisonNeed | null =
    oldMeta && newMeta
      ? {
          kind: 'comparison',
          key: comparisonKey(repo, old.version, next.version, state.exempt),
          repo,
          old: old.version,
          new: next.version,
          renames: { old: oldMeta.renames, new: newMeta.renames },
          exempt: state.exempt,
          paths: [...oldMeta.paths, ...newMeta.paths],
        }
      : null
  return { old, new: next, need, entry: need ? state.comparisons.get(need.key) : undefined }
}

/// The first metadata request a comparison waits for that has failed, the
/// new side's before the old side's. Undefined when none has.
export function failedMeta(comparison: ComparisonResolution): Extract<Loaded<unknown>, { readonly state: 'failed' }> | undefined {
  for (const { meta } of [comparison.new, comparison.old]) if (meta?.state === 'failed') return meta
  return undefined
}

const VIEWS: readonly ViewName[] = ['interdiff', 'new', 'old']

/// The views of two sides of which the URL names those in `named`, and
/// the one shown for the URL's `view`: that one when it is available, else
/// the first that is.
function viewOf(urlView: ViewName, named: { readonly old: boolean; readonly new: boolean }): ViewChoice {
  const available = VIEWS.filter((view) => (named.old || !READS[view].old) && (named.new || !READS[view].new))
  return { shown: available.includes(urlView) ? urlView : (available[0] ?? urlView), available }
}

/// The comparison a view is of two sides: the old side against the new
/// side for the interdiff, and for a side's own diff the empty version at
/// its base against it. Null until the sides the view reads are known.
function viewed(state: State, deps: Derivers, repo: RepoRef, view: ViewName, sides: Sides): ComparisonResolution | null {
  const subject = view === 'old' ? sides.old : sides.new
  const against = view === 'interdiff' ? sides.old : subject && emptySide(deps.core, subject.version.base)
  return subject && against && compared(state, repo, against, subject)
}

type FocusNotReady = Exclude<FocusView, { readonly state: 'ready' }>

const FOCUS_PENDING: FocusNotReady = { state: 'pending' }

/// What `only` or `onlyold` names in its version's list: a commit, why it
/// names none, or null when the URL does not have the parameter.
type Named = CommitInfo | FocusNotReady | null

function commitNamed(param: 'only' | 'onlyold', value: CommitParam, list: Loaded<Commits> | undefined): Named {
  if (value.kind === 'absent') return null
  if (value.kind === 'invalid') return { state: 'unusable', param, text: value.text, why: 'not-a-sha' }
  if (list?.state !== 'ready') return FOCUS_PENDING
  const commit = list.value.find((candidate) => candidate.sha === value.sha)
  if (!commit) return { state: 'unusable', param, text: value.sha, why: 'not-in-version' }
  return commit.parents.length === 0 ? { state: 'unusable', param, text: value.sha, why: 'no-parent' } : commit
}

function commitOf(name: Named): CommitInfo | null {
  return name !== null && !('state' in name) ? name : null
}

function stateOf(name: Named): FocusNotReady['state'] | null {
  return name !== null && 'state' in name ? name.state : null
}

/// The parameter that names nothing usable, `only` first: it is reported
/// as soon as it is known. Undefined when neither is known to be unusable.
function unusableOf(only: Named, onlyOld: Named): FocusNotReady | undefined {
  return [only, onlyOld].flatMap((name) => (name !== null && 'state' in name && name.state === 'unusable' ? [name] : []))[0]
}

/// The focus of two parameters of which none is unusable, under the view
/// shown; null when the URL has neither. It waits for the commits of the
/// sides the view reads and for no other.
function focusOf(only: Named, onlyOld: Named, shown: ViewName): FocusView | null {
  if (only === null && onlyOld === null) return null
  const waits = (READS[shown].new && stateOf(only) === 'pending') || (READS[shown].old && stateOf(onlyOld) === 'pending')
  return waits ? FOCUS_PENDING : { state: 'ready', new: commitOf(only), old: commitOf(onlyOld) }
}

/// Lines checked without the reviewer asking. A longer list waits for `Session.checkCommits`.
export const MAX_UNASKED_CHECKS = 20

function resolveLines(
  state: State,
  deps: Derivers,
  repo: RepoRef,
  whole: { readonly old: SideResolution; readonly new: SideResolution },
  pairs: readonly CommitPairing[],
): LinesResolution {
  const side = (commit: CommitInfo) => commitSide(state, repo, [whole.old, whole.new], commit)
  const checks = pairs.map((line) =>
    line.kind === 'paired' && line.old.sha !== line.new.sha
      ? viewed(state, deps, repo, 'interdiff', { old: side(line.old), new: side(line.new) })
      : null,
  )
  const key = versionsKey(repo, whole.old.version, whole.new.version)
  const few = checks.filter((check) => check !== null).length <= MAX_UNASKED_CHECKS
  return { pairs, checks, key, asked: few || state.checksAsked.has(key) }
}

function paramKey(param: CommitParam): string | null {
  if (param.kind === 'absent') return null
  return param.kind === 'sha' ? param.sha : `invalid:${param.text}`
}

/// The request for row `key` of a comparison in full: null until the
/// comparison has ended with a row of that key.
export function fullRowNeed(compared: ComparisonResolution | null, key: string): FullRowNeed | null {
  const need = compared?.need
  const entry = compared?.entry
  if (!need || entry?.state !== 'done' || entry.outcome.kind !== 'compared') return null
  if (!entry.outcome.comparison.rows.some((row) => row.key === key)) return null
  return { kind: 'full', key: fullRowKey(need.key, key), comparison: need, row: key }
}

/// The view shown and the views of `wanted`, each with its comparison.
export function viewsCompared(pair: Extract<PairResolution, { readonly kind: 'named' }>): readonly WantedView[] {
  return [{ view: pair.view.shown, compared: pair.compared }, ...pair.wanted]
}

const NOT_ASKED: ReadonlySet<ViewName> = new Set()

function resolvePair(
  state: State,
  deps: Derivers,
  pr: PullRef,
  shown: ShownSnapshot,
  pairCommits: Pairer,
): PairResolution {
  const { repo } = pr
  const { commit, base, only, onlyOld, view: urlView } = state.url
  if (commit.kind === 'invalid') return { kind: 'unnamed', param: 'commit', text: commit.text }
  if (base.kind === 'invalid') return { kind: 'unnamed', param: 'base', text: base.text }

  const selection = deps.history.resolvePair(shown.history, {
    new: commit.kind === 'sha' ? commit.sha : null,
    old: base.kind === 'sha' ? base.sha : base.kind === 'none' ? 'none' : null,
  })
  const next = resolveHead(state, deps.history, repo, shown, selection.new.sha)
  const old = selection.old === 'none' ? 'none' : resolveHead(state, deps.history, repo, shown, selection.old.sha)

  const newSide = headSide(next)
  const oldSide = old === 'none' ? newSide && emptySide(deps.core, newSide.version.base) : headSide(old)
  const versions: Sides = { old: oldSide, new: newSide }
  // The URL's view of two sides, of which the URL names those in `names`.
  const look = (names: { readonly old: boolean; readonly new: boolean }, sides: Sides) => {
    const view = viewOf(urlView, names)
    return { view, sides, compared: viewed(state, deps, repo, view.shown, sides) }
  }
  const whole = look({ old: old !== 'none', new: true }, versions)

  const [oldList, newList] = [commitsOf(old), commitsOf(next)]
  const lines =
    oldSide && newSide && oldList?.state === 'ready' && newList?.state === 'ready'
      ? resolveLines(state, deps, repo, { old: oldSide, new: newSide }, pairCommits(oldList.value, newList.value))
      : null

  const names = { old: commitNamed('onlyold', onlyOld, oldList), new: commitNamed('only', only, newList) }
  const unusable = unusableOf(names.new, names.old)
  // An unusable focus names no side: nothing of it is compared, and no view can be chosen.
  const { old: oldName, new: newName } = unusable ? { old: null, new: null } : names
  const side = (name: Named) => {
    const commit = commitOf(name)
    return commit && commitSide(state, repo, [oldSide, newSide].flatMap((known) => known ?? []), commit)
  }
  const alone = look({ old: oldName !== null, new: newName !== null }, { old: side(oldName), new: side(newName) })
  const focus = unusable ?? focusOf(names.new, names.old, alone.view.shown)
  const chosen = focus === null ? whole : alone

  const oldHead = selection.old === 'none' ? 'none' : selection.old.sha
  const sides = JSON.stringify([pullKey(pr), selection.new.sha, oldHead, paramKey(only), paramKey(onlyOld)])
  const asked = state.asked?.sides === sides ? state.asked : null
  const wanted = chosen.view.available
    .filter((view) => view !== chosen.view.shown && (view === 'interdiff' || (asked?.views ?? NOT_ASKED).has(view)))
    .map((view) => ({ view, compared: viewed(state, deps, repo, view, chosen.sides) }))
  const shownView = { view: chosen.view.shown, compared: chosen.compared }
  const full = [shownView, ...wanted].flatMap(({ view, compared }) =>
    [...(asked?.rows.get(view) ?? [])].map((key): FullRowResolution => {
      const need = fullRowNeed(compared, key)
      return { view, key, need, entry: need ? state.fullRows.get(need.key) : undefined }
    }),
  )
  return {
    kind: 'named',
    selection,
    new: next,
    old,
    only,
    onlyOld,
    urlView,
    versions,
    whole: whole.compared,
    lines,
    focus,
    view: chosen.view,
    compared: chosen.compared,
    sides,
    wanted,
    full,
  }
}

function resolve(
  state: State,
  deps: Derivers,
  historyOf: (snapshot: PullRequestSnapshot) => PushHistory,
  pairCommits: Pairer,
): Resolution {
  const { pull } = state.url
  if (pull.kind === 'absent') return { kind: 'none' }
  if (pull.kind === 'invalid') return { kind: 'invalid', text: pull.text }

  const { pr } = pull
  const key = pullKey(pr)
  const entry = state.pulls.get(key)
  const fetched = entry?.fetch?.state === 'ready' ? entry.fetch.value : null
  const cached = entry?.cached === 'reading' ? null : (entry?.cached ?? null)
  const snapshot = fetched ?? cached
  const shown: ShownSnapshot | null = snapshot
    ? { snapshot, history: historyOf(snapshot), from: fetched ? 'network' : 'cache' }
    : null
  return {
    kind: 'pull',
    pr,
    cached: { kind: 'cached', key, pr },
    fetch: state.token === null ? null : { kind: 'pull', key, pr },
    entry,
    shown,
    pair: shown && resolvePair(state, deps, pr, shown, pairCommits),
  }
}

/// A function from the state to what its URL names, remembered for the
/// state object last given. The history of a snapshot is built once, and
/// two commit lists are paired once for as long as they are the last two.
export function createResolver(deps: Derivers): (state: State) => Resolution {
  const histories = new WeakMap<PullRequestSnapshot, PushHistory>()
  const historyOf = (snapshot: PullRequestSnapshot) => {
    const known = histories.get(snapshot)
    if (known) return known
    const history = deps.history.buildHistory(snapshot)
    histories.set(snapshot, history)
    return history
  }
  let paired: { readonly old: Commits; readonly next: Commits; readonly pairs: readonly CommitPairing[] } | null = null
  const pairCommits: Pairer = (old, next) => {
    if (paired?.old !== old || paired.next !== next) paired = { old, next, pairs: deps.core.pairCommits(old, next) }
    return paired.pairs
  }
  let last: { readonly state: State; readonly resolution: Resolution } | null = null
  return (state) => {
    if (last?.state !== state) last = { state, resolution: resolve(state, deps, historyOf, pairCommits) }
    return last.resolution
  }
}

// ---------------------------------------------------------------------------
// From the resolution to requests

function headNeeds(head: HeadResolution | 'none'): Need[] {
  if (head === 'none') return []
  return [...head.candidates.flatMap(({ need }) => need ?? []), ...(head.metaNeed ? [head.metaNeed] : [])]
}

function comparisonNeeds(comparison: ComparisonResolution | null): Need[] {
  if (comparison === null) return []
  const { old, new: next, need: own } = comparison
  return [next.metaNeed, old.metaNeed, own].flatMap((need) => need ?? [])
}

function once(all: readonly Need[]): Need[] {
  return [...new Map(all.map((need) => [slotId(need), need])).values()]
}

/// Every request the page itself needs, each once, in dependency order:
/// the cache read, the fetch, the candidates and metadata of the new head
/// and of the old one, then the metadata and the comparison of what is
/// compared. A need stays listed after it is answered; a request whose
/// inputs are not known yet is not listed.
export function needs(resolution: Resolution): readonly Need[] {
  if (resolution.kind !== 'pull') return []
  const { pair } = resolution
  const all: Need[] = [resolution.cached, ...(resolution.fetch ? [resolution.fetch] : [])]
  if (pair?.kind === 'named') {
    all.push(...headNeeds(pair.new), ...headNeeds(pair.old), ...comparisonNeeds(pair.compared))
  }
  return once(all)
}

/// The keys of the comparisons this page is about, the one it shows last:
/// the URL's view of the whole versions, then under a focus of its commits.
/// `State.shown` remembers them after the URL has left.
export function pageComparisons(resolution: Resolution): readonly string[] {
  if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') return []
  const { whole, compared: shown } = resolution.pair
  return [whole, shown].flatMap((comparison) => comparison?.need?.key ?? [])
}

/// The requests besides the page's own that `needs` does not already list,
/// each once: those of the rows asked for in full, then those of the views
/// its files asked for, then those of the commit checks, line by line.
/// None of the checks of a list whose checks were not asked for.
export function extraNeeds(resolution: Resolution): readonly Need[] {
  if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') return []
  const { full, wanted, lines } = resolution.pair
  const own = new Set(needs(resolution).map(slotId))
  const rows = full.flatMap(({ need }) => need ?? [])
  const views = wanted.flatMap(({ compared }) => comparisonNeeds(compared))
  const checks = lines?.asked ? lines.checks.flatMap(comparisonNeeds) : []
  return once([...rows, ...views, ...checks]).filter((need) => !own.has(slotId(need)))
}

/// `PairResolution.sides` of the pair shown; null when none is.
export function shownSides(resolution: Resolution): string | null {
  return resolution.kind === 'pull' && resolution.pair?.kind === 'named' ? resolution.pair.sides : null
}

/// A slot as one string, for sets and maps of slots.
export function slotId(slot: Slot): string {
  return `${slot.kind} ${slot.key}`
}

/// The needs to request now: those not requested yet, and those that
/// failed with a retry time that has come. A request for one of the second
/// kind starts after `dropped`.
export function due(state: State, all: readonly Need[], now: EpochMs): readonly Need[] {
  return all.filter((need) => {
    const status = slotStatus(state, need)
    return status.state === 'missing' || (status.state === 'failed' && status.retryAt !== null && status.retryAt <= now)
  })
}

/// Requests of `extraNeeds` in flight at one time.
export const MAX_EXTRA_REQUESTS = 3

/// The requests of `extraNeeds` (`extra`) to make now. None while a request
/// of the page's own (`own`) is not made yet or in flight, and none while
/// any request waits for a rate limit to end: GitHub would refuse the next
/// ones too, and the retry timer starts them. Otherwise the due ones in
/// order, as many as leave `MAX_EXTRA_REQUESTS` of `extra` in flight.
export function dueExtra(state: State, own: readonly Need[], extra: readonly Need[], now: EpochMs): readonly Need[] {
  const waiting = (need: Need) => {
    const status = slotStatus(state, need)
    return status.state === 'missing' || status.state === 'loading'
  }
  if (own.some(waiting) || nextRetry(state, [...own, ...extra], now) !== null) return []
  const inFlight = extra.filter((need) => slotStatus(state, need).state === 'loading').length
  return due(state, extra, now).slice(0, Math.max(0, MAX_EXTRA_REQUESTS - inFlight))
}

/// The earliest retry time still to come among the failed needs; null
/// when none has one. A time that has come sets no timer: a need that was
/// not requested then (a check that had to wait) is requested when the
/// request it waits for ends.
export function nextRetry(state: State, all: readonly Need[], now: EpochMs): EpochMs | null {
  const times = all.flatMap((need) => {
    const status = slotStatus(state, need)
    return status.state === 'failed' && status.retryAt !== null && status.retryAt > now ? [status.retryAt] : []
  })
  return times.length === 0 ? null : Math.min(...times)
}

/// The requests in flight that the URL no longer needs: to abort and drop.
/// A cache read is never among them; it cannot be aborted and is read once.
export function stale(state: State, all: readonly Need[]): readonly Slot[] {
  const needed = new Set(all.map(slotId))
  const loading = (kind: Slot['kind'], entries: ReadonlyMap<string, { readonly state: string } | undefined>) =>
    [...entries].flatMap(([key, entry]): Slot[] => (entry?.state === 'loading' ? [{ kind, key }] : []))
  return [
    ...loading('pull', new Map([...state.pulls].map(([key, entry]) => [key, entry.fetch]))),
    ...loading('range', state.ranges),
    ...loading('version', state.versions),
    ...loading('comparison', state.comparisons),
    ...loading('full', state.fullRows),
  ].filter((slot) => !needed.has(slotId(slot)))
}

/// The URL with its defaults filled in, for `replaceState`. Null unless
/// this load has fetched the pull request and neither head is invalid: a
/// default from a cached history is shown and not written, and an invalid
/// parameter is never rewritten.
export function resolvedUrl(resolution: Resolution): UrlState | null {
  return resolution.kind === 'pull' && resolution.shown?.from === 'network' ? namedUrl(resolution) : null
}

/// The URL of the pair now shown, with both heads named: what a choice
/// made on the page changes one part of. `only`, `onlyold` and `view` stay
/// as they are. Null when no pair is shown or a head is invalid.
export function namedUrl(resolution: Resolution): UrlState | null {
  if (resolution.kind !== 'pull' || resolution.pair?.kind !== 'named') return null
  const { selection, only, onlyOld, urlView } = resolution.pair
  return {
    pull: { kind: 'pull', pr: resolution.pr },
    commit: { kind: 'sha', sha: selection.new.sha },
    base: selection.old === 'none' ? { kind: 'none' } : { kind: 'sha', sha: selection.old.sha },
    only,
    onlyOld,
    view: urlView,
  }
}

/// The most lookups a tree prefetch may hold.
export const MAX_PREFETCH_LOOKUPS = 800

/// The `ahead` of `GitHub.trees` for a comparison: at each distinct commit
/// of the four, the root and every directory above a path the need names,
/// roots first and then by depth. Undefined when that
/// is more than `MAX_PREFETCH_LOOKUPS`. It only warms the cache; the walk
/// decides what is touched.
export function prefetchLookups(need: ComparisonNeed): readonly TreeLookup[] | undefined {
  const dirs = new Set([''])
  for (const path of need.paths) {
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) dirs.add(path.slice(0, slash))
  }
  const commits = [...new Set([need.old.base, need.old.head, need.new.base, need.new.head])]
  if (dirs.size * commits.length > MAX_PREFETCH_LOOKUPS) return undefined
  const depth = (dir: string) => (dir === '' ? 0 : dir.split('/').length)
  const byDepth = [...dirs].sort((x, y) => depth(x) - depth(y) || (x < y ? -1 : x > y ? 1 : 0))
  return byDepth.flatMap((dir) => commits.map((commit) => ({ commit, dir })))
}
