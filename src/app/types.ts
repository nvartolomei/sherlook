/// Contract of the session group: the URL, the keyed results behind the
/// page, and the one object the components read. Types only. No React.
///
/// The state is the URL and results stored under the key of their own inputs.
/// `View` is derived from those and from nothing else, so a response that
/// arrives late for another selection has no way onto the page.

import type {
  CommitInfo,
  CommitPairing,
  CommitRole,
  CommitSha,
  Comparison,
  Core,
  ObjectId,
  PlannedRow,
  Refusal,
  Row,
  Summary,
  Version,
} from '../core/types.ts'
import type { EpochMs, GitHub, GitHubFailure, PullRef, PullRequestSnapshot } from '../github/types.ts'
import type { CandidateTip, HeadRow, HistoryModule, PushHistory, Selection } from '../history/types.ts'

// ---------------------------------------------------------------------------
// URL: ?pull=<PR URL>&commit=<new head SHA>&base=<old head SHA | none>
//      [&only=<SHA of a commit of the new version>][&onlyold=<SHA of a commit of the old version>]
//      [&view=new|old]

/// The URL's `pull` parameter.
export type PullParam =
  /// Missing or empty.
  | { readonly kind: 'absent' }
  /// Present and not a pull request URL. `text` is shown as text, never requested.
  | { readonly kind: 'invalid'; readonly text: string }
  | { readonly kind: 'pull'; readonly pr: PullRef }

/// The URL's `commit` parameter, and `base` when it is not 'none'.
export type HeadParam =
  /// Not in the URL: `HistoryModule.resolvePair` picks the head.
  | { readonly kind: 'default' }
  | { readonly kind: 'sha'; readonly sha: CommitSha }
  /// Present and not 40 hex digits. Nothing is compared in its place.
  | { readonly kind: 'invalid'; readonly text: string }

/// `base=none` names the empty old version.
export type OldParam = HeadParam | { readonly kind: 'none' }

/// The URL's `only` and `onlyold` parameters: one commit to compare alone.
export type CommitParam =
  | { readonly kind: 'absent' }
  | { readonly kind: 'sha'; readonly sha: CommitSha }
  /// Present and not 40 hex digits. Nothing is compared in its place.
  | { readonly kind: 'invalid'; readonly text: string }

/// Which diff the files show of the two sides being compared.
/// interdiff: the old side, rebased onto the new side's base, against the new side.
/// new: the new side's own diff against its base.
/// old: the old side's own diff against its base.
export type ViewName = 'interdiff' | 'new' | 'old'

/// The whole application state that a link carries. `commit` is the new head
/// and `base` the old head; `base` keeps its name so old links work. The
/// session parses and writes it; no other group reads the address bar.
export interface UrlState {
  readonly pull: PullParam
  readonly commit: HeadParam
  readonly base: OldParam
  /// The focus: one commit of the new version, looked at alone in place of
  /// the whole version. A focus is asked for when `only` or `onlyOld` is
  /// present; with both absent the whole versions are compared.
  readonly only: CommitParam
  /// The focus's commit of the old version. Beside `only`, the commit that
  /// `only` is compared with. Alone, a commit of the old version looked at
  /// by itself: a commit the new version dropped, for one.
  readonly onlyOld: CommitParam
  /// The URL's `view`. A missing value, and any value that is not a view's
  /// name, is 'interdiff'; 'interdiff' is never written to the URL.
  readonly view: ViewName
}

// ---------------------------------------------------------------------------
// What the page shows

/// Why something is not on the page. 'internal' is an exception that is not a
/// `GitHubError`: a defect, shown with its message instead of a blank page.
export type Failure = GitHubFailure | { readonly kind: 'internal'; readonly message: string }

/// An entry of the start page's list.
export interface RecentPullRequest {
  /// Canonical pull request URL.
  readonly url: string
  readonly title: string
}

/// A head of the history with what the current selection makes of it.
export interface HistoryRowView {
  readonly row: HeadRow
  /// False for a row without a SHA, and for a SHA whose candidate tips have
  /// all answered, in this page load, without yielding a base: "commit no
  /// longer on GitHub". Only heads that were selected are ever asked, so a
  /// collected commit that still has a SHA is enabled until it is selected
  /// once. A disabled row cannot be selected.
  readonly enabled: boolean
  /// True for every row whose SHA is the new head's.
  readonly isNew: boolean
  /// True for every row whose SHA is the old head's.
  readonly isOld: boolean
  /// While the URL names a pair, true for an enabled row: `Session.selectNew`
  /// accepts its SHA.
  readonly canBeNew: boolean
  /// While the URL names a pair, true for an enabled row with an enabled row
  /// of another SHA after its SHA's last row: `Session.selectOld` accepts its
  /// SHA, and has a push to move the new head to if it must.
  readonly canBeOld: boolean
}

/// The history as it can be drawn now.
export interface ShownHistory {
  readonly snapshot: PullRequestSnapshot
  readonly history: PushHistory
  /// 'cache' until this load's own fetch has answered.
  readonly from: 'cache' | 'network'
  /// `rows[i]` belongs to `history.rows[i]`.
  readonly rows: readonly HistoryRowView[]
}

/// The state of a request the page made. Loading is a request in flight,
/// never a guess from the URL.
export type FetchState =
  | { readonly state: 'needs-token' }
  | { readonly state: 'loading' }
  /// `retryAt` is set when the session will retry by itself (a rate limit with a reset time).
  | { readonly state: 'failed'; readonly failure: Failure; readonly retryAt: EpochMs | null }
  | { readonly state: 'done' }

/// The pushes: what is drawn, and the state of this load's fetch.
export interface HistoryView {
  /// What can be drawn now: this load's snapshot, else the cached one, else null.
  readonly shown: ShownHistory | null
  /// The fetch every load makes, whatever the cache holds.
  readonly fetch: FetchState
}

/// One side of the comparison header.
export type VersionView =
  /// Old is 'none': the empty version at the new head's base (null until that base is known).
  | { readonly state: 'empty'; readonly at: CommitSha | null }
  | { readonly state: 'resolving' }
  | { readonly state: 'failed'; readonly failure: Failure; readonly retryAt: EpochMs | null }
  /// No candidate tip yields a base; the comparison is refused.
  | { readonly state: 'unavailable' }
  | {
      readonly state: 'based'
      readonly version: Version
      readonly tip: CandidateTip
      readonly ownCommits: number
      readonly behind: number
    }

/// Rows known so far. `rows[i]` is null until row `planned[i]` is computed:
/// "loading" while the comparison runs, "not loaded" once it has failed.
export interface PartialRows {
  readonly planned: readonly PlannedRow[]
  readonly rows: readonly (Row | null)[]
}

/// The comparison itself. "No changes" can be said only from 'ready'.
export type ResultView =
  /// The comparison has not started: something it reads is still loading (a
  /// version, its metadata, the commit a focus names).
  | { readonly state: 'pending' }
  /// Nothing is compared as things stand: a version the comparison reads
  /// failed or is unavailable (its `VersionView` says why), or the focus is
  /// unusable.
  | { readonly state: 'blocked' }
  /// The comparison is running. While the trees are walked `partial` is null
  /// and `listings` counts the listings read so far. Once the rows are
  /// planned `partial` holds them: rows done and rows in all are counted from it.
  | { readonly state: 'loading'; readonly listings: number; readonly partial: PartialRows | null }
  /// The comparison failed, or before it the metadata of a focused commit.
  /// `partial` holds the rows reported before the failure.
  | {
      readonly state: 'failed'
      readonly failure: Failure
      readonly retryAt: EpochMs | null
      readonly partial: PartialRows | null
    }
  | { readonly state: 'refused'; readonly refusal: Refusal }
  | { readonly state: 'ready'; readonly comparison: Comparison }

/// One commit compared alone, in place of the whole versions. Each side is
/// then that one commit on top of its first parent: the same comparison,
/// with the commit as the head and its parent as the base.
export type FocusView =
  /// A named commit's version has not listed its commits yet, so what the
  /// commit is cannot be said. Each parameter is read against its own
  /// version's list, and only the commits the view shown reads are waited
  /// for: `only` alone does not wait for the old version's list, nor does
  /// the 'new' view of a focus that names both.
  | { readonly state: 'pending' }
  /// Nothing is compared: a parameter does not name a usable commit.
  /// not-a-sha: not 40 hex digits. not-in-version: not one of that version's
  /// own commits. no-parent: a root commit, which has no base.
  | {
      readonly state: 'unusable'
      readonly param: 'only' | 'onlyold'
      /// The parameter's text, shown as text.
      readonly text: string
      readonly why: 'not-a-sha' | 'not-in-version' | 'no-parent'
    }
  /// The commits looked at alone: `new` for `only`, `old` for `onlyold`.
  /// Null for the one the URL does not name, and for one the view shown
  /// does not read while its version has not listed its commits. The
  /// commits the view shown reads are never null.
  | { readonly state: 'ready'; readonly new: CommitInfo | null; readonly old: CommitInfo | null }

/// What comparing the two commits of one line alone says: the focused
/// comparison of that line, reduced to its summary, for the commit list.
export type CommitCheck =
  /// Nothing to check: one SHA on both sides, a commit only one version
  /// has, or a commit without a parent.
  | { readonly state: 'none' }
  /// The list has more lines to check than are checked unasked;
  /// `Session.checkCommits` starts them.
  | { readonly state: 'not-asked' }
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly failure: Failure }
  /// The comparison was refused (a tree listing is unknown).
  | { readonly state: 'refused' }
  | { readonly state: 'ready'; readonly summary: Summary }

/// The commit list. It waits for both versions' metadata and for nothing else.
export type CommitsView =
  /// A version has no base yet, or will not get one: nothing is in flight for the list.
  | { readonly state: 'pending' }
  /// Both bases are known and a metadata request is in flight.
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly failure: Failure; readonly retryAt: EpochMs | null }
  /// `checks[i]` belongs to `pairs[i]`. `unlisted` counts the oldest commits
  /// of each version that GitHub's list, and so `pairs`, leaves out.
  | {
      readonly state: 'ready'
      readonly pairs: readonly CommitPairing[]
      readonly checks: readonly CommitCheck[]
      readonly unlisted: { readonly old: number; readonly new: number }
    }

/// The comparison section.
export type ComparisonView =
  /// The URL's `commit` or `base` is not a full SHA. Nothing is compared.
  | { readonly kind: 'unnamed'; readonly param: 'commit' | 'base'; readonly text: string }
  | {
      readonly kind: 'named'
      /// Changes exactly when the pair changes. Components key their local state on it.
      readonly key: string
      /// Changes exactly when the sides change: the pair, or the commits
      /// the URL focuses on. What the reader chose among the files lasts as
      /// long as it does; what `Session.loadView` asked for does too.
      readonly sides: string
      readonly selection: Selection
      /// The whole versions the selection names, with or without a focus.
      readonly old: VersionView
      readonly new: VersionView
      /// Null when the whole versions are compared. Otherwise the two sides
      /// are the focused commits, each on its first parent, and `result` is
      /// 'pending' while the focus is, 'blocked' when it is unusable.
      readonly focus: FocusView | null
      /// The diff the files show, and the views that can be chosen. A view is
      /// available when the URL names the side or sides it reads: 'interdiff'
      /// reads both, 'new' the new side, 'old' the old side. Whole versions
      /// name a new side always and an old side unless `base` is 'none'; a
      /// focus names the sides its parameters name. `shown` is the URL's view
      /// when it is available, else the first available of 'interdiff',
      /// 'new', 'old'; with none available (an unusable focus) it is the
      /// URL's. A view reads only its own sides: 'new' is compared whatever
      /// state the old side is in.
      readonly view: { readonly shown: ViewName; readonly available: readonly ViewName[] }
      /// The four commits being compared; null until they are known. The
      /// sides are the whole versions, or under a focus the focused commits
      /// on their first parents. For 'interdiff': b1 and h1 are the old
      /// side's base and head, b2 and h2 the new side's. For a side's own
      /// diff the comparison is that side against the empty version at its
      /// base: b2 and h2 are the side's base and head, and b1 and h1 are its
      /// base too. So under 'old', b2 and h2 are commits of the old side.
      /// Line references of rows, finished or partial, are read against these.
      readonly four: Readonly<Record<CommitRole, CommitSha>> | null
      readonly result: ResultView
      /// The same two things for every view of these sides, so that one file
      /// of the list can show another view than the one chosen. For the
      /// view shown they are `four` and `result`. For another view they are
      /// null until `Session.loadView` asks for it, and stay null for a view
      /// that is not available.
      readonly views: Readonly<Record<ViewName, OtherView | null>>
      /// The commits of the whole versions, with or without a focus.
      readonly commits: CommitsView
    }

/// One view of the sides being compared: its four commits, by the rule of
/// `ComparisonView.four`, and its comparison.
export interface OtherView {
  readonly four: Readonly<Record<CommitRole, CommitSha>> | null
  readonly result: ResultView
  /// The rows of this view that were asked for in full
  /// (`Session.loadRowInFull`), by `Row.key`. A key nobody asked for is absent.
  readonly full: Readonly<Record<string, FullRowView>>
}

/// A row again with every line of its file, for the lines a diff leaves
/// out between its hunks and at its two ends.
export type FullRowView =
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly failure: Failure; readonly retryAt: EpochMs | null }
  /// Null when the comparison no longer has the row: it was refused, or
  /// compared again with other content.
  | { readonly state: 'ready'; readonly row: Row | null }

/// What the URL's pull request shows.
export type PullView =
  /// No `pull` in the URL: the start page.
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly text: string }
  | {
      readonly kind: 'pull'
      readonly pr: PullRef
      /// Canonical URL, for the field and for links.
      readonly url: string
      readonly history: HistoryView
      /// Null until a history can be drawn.
      readonly comparison: ComparisonView | null
    }

/// Everything the components draw. A new object exactly when something changed.
export interface View {
  readonly hasToken: boolean
  readonly recent: readonly RecentPullRequest[]
  readonly pull: PullView
}

// ---------------------------------------------------------------------------
// The session

/// The store behind the page. Components read `getView` through
/// `useSyncExternalStore` and call the other methods from event handlers.
/// No method depends on `this`, so each can be passed as a callback.
export interface Session {
  subscribe(listener: () => void): () => void
  /// The same object until the view changes.
  getView(): View
  /// A pull request other than the URL's is a reviewer's choice: one history
  /// entry (pushState) naming it alone. The URL's own writes nothing and
  /// keeps its comparison. Either way it is fetched again, unless a fetch
  /// of it is in flight. Returns false, and changes nothing, when `text` is
  /// not a pull request URL.
  openPullRequest(text: string): boolean
  /// A reviewer's choice (pushState): the new head, with the old head kept
  /// while it stays before it. An old head at or after the new one's push
  /// moves to the nearest enabled push before it of another SHA, or to
  /// 'none'. Nothing happens for a SHA that is no enabled row of the history
  /// shown.
  selectNew(sha: CommitSha): void
  /// A reviewer's choice (pushState): the old head, with the new head kept
  /// while it stays after it. A new head at or before the old one's push
  /// moves to the nearest enabled push after it of another SHA; with none
  /// there, nothing happens. A push is a SHA's last row, as in `HeadChoice`.
  selectOld(old: CommitSha | 'none'): void
  /// A reviewer's choice (pushState): compare one line of the commit list
  /// alone. `index` is the line's place in `CommitsView.pairs` as now shown;
  /// null returns to the whole versions. A line names the commits it has:
  /// both for a pair, the new one for an added commit, the old one for a
  /// dropped commit. Nothing happens while the list is not ready. The view
  /// is kept. `selectNew`, `selectOld` and `openPullRequest` drop the focus
  /// and the view.
  selectCommit(index: number | null): void
  /// A reviewer's choice (pushState): which diff the files show. Nothing
  /// happens for a view that is not available, nor for the one shown.
  selectView(view: ViewName): void
  /// Asks for a view's comparison of the sides now shown, without showing
  /// it: a file of the list wants to draw it. No change of the URL. Nothing
  /// happens for a view that is not available. What was asked for is
  /// forgotten when the sides change (another commit, another push).
  loadView(view: ViewName): void
  /// Asks for one row of a view's comparison in full, for the lines its
  /// diff leaves out. `key` is the row's `Row.key`. No change of the URL.
  /// Nothing happens for a view whose comparison is not ready or has no
  /// such row. Forgotten when the sides change, like `loadView`.
  loadRowInFull(view: ViewName, key: string): void
  /// Starts the checks of the commit list that are 'not-asked'.
  checkCommits(): void
  /// Stores the trimmed token and requests everything again: no answer to
  /// the token before it stays. Empty text is ignored.
  setToken(token: string): void
  /// Deletes the token, the cache and the recent list.
  signOut(): void
  /// Requests again what the current URL needs and has failed or was refused.
  retry(): void
  /// "Load anyway": compares again with these blobs exempt from the size limit.
  loadLarge(oids: readonly ObjectId[]): void
  /// Stops listening, aborts requests, cancels timers.
  dispose(): void
}

/// The address bar, as the session uses it. A search string is what
/// `location.search` holds: '' or '?' followed by the query. No method throws:
/// a write the browser refuses leaves the address bar as it was.
export interface Navigation {
  /// `location.search`, read at call time.
  search(): string
  /// `history.pushState` to the same path with this search string.
  push(search: string): void
  /// `history.replaceState` to the same path with this search string.
  replace(search: string): void
  /// Back and forward. Returns the function that stops listening.
  listen(onPop: () => void): () => void
}

/// Small values kept in localStorage. No method throws or depends on `this`.
export interface Settings {
  token(): string | null
  setToken(token: string | null): void
  recent(): readonly RecentPullRequest[]
  setRecent(recent: readonly RecentPullRequest[]): void
}

/// The clock and timers, so tests can drive time.
export interface Timers {
  now(): EpochMs
  /// Runs `run` at `time`. Returns the function that cancels it.
  at(time: EpochMs, run: () => void): () => void
}

/// Everything the session reaches outside itself.
export interface SessionDeps {
  readonly core: Pick<Core, 'compare' | 'rowInFull' | 'pairCommits' | 'emptyVersion' | 'commitSha'>
  readonly history: HistoryModule
  readonly github: GitHub
  readonly navigation: Navigation
  readonly settings: Settings
  readonly timers: Timers
  /// `Limits.maxBlobBytes` of every comparison.
  readonly maxBlobBytes: number
}

/// What `src/app/index.ts` exports by these names.
export interface AppModule {
  createSession(deps: SessionDeps): Session
  /// The session of the real page: real modules, `window`, localStorage, IndexedDB.
  createBrowserSession(): Session
  /// Accepts a GitHub pull request URL, also with a trailing /changes, /files
  /// or /commits/<sha>, a query or a fragment. Null for anything else.
  parsePullRequestUrl(text: string): PullRef | null
  /// https://github.com/<owner>/<name>/pull/<number>
  pullRequestUrl(pr: PullRef): string
}
