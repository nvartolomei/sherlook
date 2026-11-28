/// Contract of the github group: every request the app makes, the failures
/// the page tells apart, and the cache. Types only.
///
/// Only this group touches the network. Every request goes to
/// https://api.github.com through one wrapper that builds the URL itself and
/// sends the token in the Authorization header and nowhere else.

import type { BlobSource, CommitInfo, CommitSha, Core, RenameHints, TreeLookup, TreeSource } from '../core/types.ts'

// ---------------------------------------------------------------------------
// Names

/// A repository. `owner` and `name` are checked against GitHub's name
/// alphabet by whoever makes one from outside text (the session, from the
/// URL). This group still encodes both wherever it uses them.
export interface RepoRef {
  readonly owner: string
  readonly name: string
}

/// A pull request. `number` is a positive integer.
export interface PullRef {
  readonly repo: RepoRef
  readonly number: number
}

/// Milliseconds since the epoch. GitHub's timestamps are converted here so no
/// other group parses a date.
export type EpochMs = number

// ---------------------------------------------------------------------------
// Failures

/// Why a request as a whole has no answer. One lookup inside a request that
/// has no answer is `Unknown` (core), not a failure.
export type GitHubFailure =
  /// 401, or no token: "Token invalid or expired".
  | { readonly kind: 'unauthorized' }
  /// 403, or a GraphQL FORBIDDEN error, with X-GitHub-SSO: "Authorize this token for the organization".
  | { readonly kind: 'sso' }
  /// 403 or 429 with a rate-limit header or message, a GraphQL RATE_LIMITED
  /// error, or a GraphQL answer without data that says so by its headers or
  /// its message. `resetAt` is null when GitHub gave no time.
  | { readonly kind: 'rate-limited'; readonly resetAt: EpochMs | null }
  /// Any other 403, or a GraphQL FORBIDDEN error without X-GitHub-SSO.
  | { readonly kind: 'forbidden' }
  /// 404, or a GraphQL NOT_FOUND: "Not found, or the token has no access".
  | { readonly kind: 'not-found' }
  /// The request did not complete.
  | { readonly kind: 'network' }
  /// Any other status.
  | { readonly kind: 'http'; readonly status: number }
  /// GraphQL answered with errors that are none of the above. Messages are for display, as text.
  | { readonly kind: 'graphql'; readonly messages: readonly string[] }
  /// The body is not what the endpoint returns.
  | { readonly kind: 'malformed' }
  /// The caller's signal aborted the request. Never shown and never stored.
  | { readonly kind: 'aborted' }

/// Every rejection from this group is one of these: an `Error` whose `name`
/// is 'GitHubError'. Other groups recognise it by that name and read `failure`.
export interface GitHubError extends Error {
  readonly name: 'GitHubError'
  readonly failure: GitHubFailure
}

// ---------------------------------------------------------------------------
// History data

/// The timeline items the history needs. `PullRequestSnapshot.events` holds
/// them in timeline order, oldest first.
export type TimelineEvent =
  /// HeadRefForcePushedEvent. A commit is null once GitHub has collected it.
  | {
      readonly kind: 'head-force-pushed'
      readonly at: EpochMs
      readonly actor: string | null
      readonly before: CommitSha | null
      readonly after: CommitSha | null
    }
  /// BaseRefForcePushedEvent.
  | {
      readonly kind: 'base-force-pushed'
      readonly at: EpochMs
      readonly actor: string | null
      readonly before: CommitSha | null
      readonly after: CommitSha | null
    }
  /// BaseRefChangedEvent, or AutomaticBaseChangeSucceededEvent when `automatic`.
  | {
      readonly kind: 'base-changed'
      readonly at: EpochMs
      readonly actor: string | null
      readonly from: string
      readonly to: string
      readonly automatic: boolean
    }
  /// ClosedEvent and ReopenedEvent. Between the two the pull request had no
  /// head of its own: pushes to its branch did not reach it. A merge closes too.
  | { readonly kind: 'closed'; readonly at: EpochMs; readonly actor: string | null }
  | { readonly kind: 'reopened'; readonly at: EpochMs; readonly actor: string | null }

/// One entry of the head branch's activity log. Anything that moved the
/// branch and is not one of the named kinds is reported as 'push'.
export interface ActivityEntry {
  readonly kind: 'created' | 'push' | 'force-push' | 'merge' | 'deleted'
  /// Null where GitHub gives the all-zero id.
  readonly before: CommitSha | null
  readonly after: CommitSha | null
  readonly at: EpochMs
  readonly actor: string | null
}

/// The activity log pages newest first, so a log cut short lacks its oldest
/// entries. `entries` are in the order GitHub gave them; a reader sorts by `at`.
export type ActivityLog =
  /// Read back to the first entry at or before the pull request's creation,
  /// or to the log's end. GitHub keeps no entry older than a few years, so a
  /// log read to its end can still start after the creation, or be empty.
  | { readonly status: 'complete'; readonly entries: readonly ActivityEntry[] }
  /// A page after the first failed, or the page limit was reached (failure
  /// null): "older pushes not loaded".
  | { readonly status: 'partial'; readonly entries: readonly ActivityEntry[]; readonly failure: GitHubFailure | null }
  /// This token cannot have the log: its first page answered 'forbidden',
  /// 'not-found' or 'http' with a 4xx status, or the head repository is gone
  /// (failure null): "ordinary pushes may be folded together". Any other
  /// failure of the first page rejects the whole load and never ends up here.
  | { readonly status: 'unavailable'; readonly failure: GitHubFailure | null }

/// Everything a load fetches for one pull request. Plain data, so it can be cached and cloned.
export interface PullRequestSnapshot {
  readonly pr: PullRef
  readonly title: string
  readonly author: string | null
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly createdAt: EpochMs
  readonly closedAt: EpochMs | null
  readonly mergedAt: EpochMs | null
  readonly baseRefName: string
  /// The target tip GitHub recorded for the current head.
  readonly baseRefOid: CommitSha
  readonly headRefName: string
  readonly headRefOid: CommitSha
  /// Null when the head repository was deleted.
  readonly headRepository: RepoRef | null
  readonly commitCount: number
  /// All pages, oldest first. A page that fails rejects the whole load.
  readonly events: readonly TimelineEvent[]
  readonly activity: ActivityLog
  /// Branches the pull request targeted before, each with the tip it had
  /// when the pull request last left it, as that branch's activity log
  /// records it. A null tip means the log does not say: the branch was
  /// deleted then, or the log does not go back that far or cannot be read.
  /// Never where the branch points now. `leftAt` is that moment. Empty
  /// unless the pull request was retargeted.
  readonly earlierTargets: readonly {
    readonly name: string
    readonly tip: CommitSha | null
    readonly leftAt: EpochMs
  }[]
  /// `GitHubOptions.now()` when the load finished.
  readonly fetchedAt: EpochMs
}

// ---------------------------------------------------------------------------
// Ranges

/// The answer of compare/{tip}...{head}.
export type RangeAnswer =
  | {
      readonly kind: 'found'
      readonly mergeBase: CommitSha
      /// Commits reachable from the head and not from the tip: the head's own commits.
      readonly aheadBy: number
      readonly behindBy: number
    }
  /// 404: GitHub does not serve one of the two commits, or they share no
  /// history. A value, and never cached.
  | { readonly kind: 'not-found' }

/// What the compare file list and commit list say about a version.
export interface VersionMeta {
  readonly renames: RenameHints
  /// Every `filename` and `previous_filename` of the file list. Only for
  /// warming the tree cache; never the file set of a comparison.
  readonly paths: readonly string[]
  /// The version's own commits, oldest first: all of them when
  /// `olderCommits` is 0.
  readonly commits: readonly CommitInfo[]
  /// How many of the version's commits, its oldest, are not in `commits`.
  /// GitHub lists the newest 10,000 commits of a range, and the client
  /// reads the newest thousand or so of those.
  readonly olderCommits: number
}

/// The answer of `GitHub.version`: the range's numbers and the version's metadata.
export type VersionAnswer =
  | {
      readonly kind: 'found'
      readonly mergeBase: CommitSha
      readonly aheadBy: number
      readonly behindBy: number
      readonly meta: VersionMeta
    }
  | { readonly kind: 'not-found' }

// ---------------------------------------------------------------------------
// Cache

/// tree: tree id -> listing. blob: blob id -> its size, with the verified text or the binary mark once the content was read.
/// path: "<commit>:<dir>" -> tree id. range: "<tip>...<head>" -> RangeAnswer (found only).
/// meta: "<base>...<head>" -> VersionMeta. renames: "<base>...<head>" -> the RenameHints of that file list.
/// pull: "<owner>/<name>#<number>" -> PullRequestSnapshot.
export type CacheKind = 'tree' | 'blob' | 'path' | 'range' | 'meta' | 'renames' | 'pull'

/// Key-value storage for immutable answers. It is never on a request's
/// critical path: no method rejects. A read that fails is a miss and a write
/// that fails is dropped. Values are what `structuredClone` copies (plain
/// objects, arrays, Maps, strings, numbers, booleans, null) and are copied in
/// and out. The client treats a value that is not of the shape it stored as
/// a miss.
export interface CacheStore {
  /// `result[i]` is the value under `keys[i]`, or undefined.
  getMany(kind: CacheKind, keys: readonly string[]): Promise<readonly unknown[]>
  putMany(kind: CacheKind, entries: readonly (readonly [key: string, value: unknown])[]): Promise<void>
  /// Deletes everything, for signing out, including what an earlier visit
  /// stored in a store this visit could not open.
  clear(): Promise<void>
}

// ---------------------------------------------------------------------------
// The client

/// The part of `fetch` the client uses.
export type FetchLike = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST'
    readonly headers: Readonly<Record<string, string>>
    readonly body?: string
    readonly signal?: AbortSignal
    /// Set on a GET whose answer GitHub lets the browser reuse for a while
    /// although it can change: the answer then always comes from the network.
    readonly cache?: 'no-store'
  },
) => Promise<Response>

/// What the client is built from. Tests pass a fake `fetch` and the memory store.
export interface GitHubOptions {
  /// Read at each request, so a new token takes effect at once.
  readonly token: () => string | null
  readonly store: CacheStore
  /// The core's validators. Every id GitHub returns passes through them; one
  /// that fails makes the response 'malformed'.
  readonly ids: Pick<Core, 'commitSha' | 'objectId'>
  /// Defaults to the global `fetch`.
  readonly fetch?: FetchLike
  /// Defaults to `Date.now`. Used to turn Retry-After into a time and to
  /// stamp `PullRequestSnapshot.fetchedAt`, and for nothing else.
  readonly now?: () => EpochMs
}

/// Every method rejects with a `GitHubError` and with nothing else. Answers
/// addressed by SHA are immutable: they are read from the cache when present
/// and written to it when fetched. Failures, 404s and nulls are not cached.
/// Without a token a method answers from the cache where it can and
/// otherwise rejects with 'unauthorized', sending nothing.
export interface GitHub {
  /// The last snapshot stored for the pull request, or null. Never rejects.
  cachedPullRequest(pr: PullRef): Promise<PullRequestSnapshot | null>
  /// The pull request with its timeline, the head branch's activity log and
  /// the earlier targets' tips, always from the network, then stored.
  /// Rejects when the pull request or a timeline page cannot be read, when
  /// the first page of an activity log fails for a reason that says nothing
  /// about the log (see `ActivityLog`), and when the signal aborts. A log
  /// this token cannot read, or one cut short, is reported inside the
  /// snapshot.
  pullRequest(pr: PullRef, signal?: AbortSignal): Promise<PullRequestSnapshot>
  /// compare/{tip}...{head}?per_page=1&page=2: the merge base and the two
  /// distances, without the file list. `repo` is the pull request's own
  /// repository, here and in the four methods below.
  mergeBase(repo: RepoRef, tip: CommitSha, head: CommitSha, signal?: AbortSignal): Promise<RangeAnswer>
  /// compare/{tip}...{head}?per_page=100: the range's numbers as `mergeBase`
  /// gives them, with the file list and the commits of the version, in at
  /// most ten requests. Stores both. Answered from the cache only when it
  /// holds both the range and the metadata.
  version(repo: RepoRef, tip: CommitSha, head: CommitSha, signal?: AbortSignal): Promise<VersionAnswer>
  /// Where the files of `to` were in `from`: the rename hints of the change
  /// between two commits, for `CompareInput.renames.upstream`.
  /// compare/{from}...{to}?per_page=1 lists the files changed from the two
  /// commits' merge base to `to`, in one request. That is the whole change
  /// when `to` descends from `from`. When the two have diverged, a second
  /// request the other way round lists the files changed from the merge base
  /// to `from`, and the two lists are joined at the merge base. Each list is
  /// stored under its merge base and its head.
  ///
  /// The hints are incomplete when a list was cut, and when GitHub answers
  /// 404: it does not serve one of the commits, or they share no history.
  renamesBetween(repo: RepoRef, from: CommitSha, to: CommitSha, signal?: AbortSignal): Promise<RenameHints>
  /// Directory listings. They carry no sizes: GitHub answers 502 or 504 to a
  /// listing that asks for them on a commit it has not served lately. The
  /// source keeps every listing it receives for its own lifetime, whatever
  /// the store does, and spreads the lookups of one call over a few
  /// parallel requests.
  ///
  /// `ahead` is a prefetch: lookups without
  /// `oid` that the caller expects a walk to need. The first time the source
  /// cannot answer a `listTrees` call from what it holds and the cache, it
  /// first asks for those of them it does not hold, in requests of their
  /// own, and keeps the listings that come back. They are a guess and
  /// nothing more: a null, an error or a failed request among them changes
  /// no answer and fails no call (an abort still rejects). A source that
  /// never needs the network never asks for them.
  trees(repo: RepoRef, signal?: AbortSignal, ahead?: readonly TreeLookup[]): TreeSource
  /// Blobs: batching, the hash check, the raw refetch. A blob's size is
  /// learned from its own answer, and remembered. A blob larger than its
  /// request's `maxBytes` is answered `too-large` and not fetched raw; a
  /// blob within it whose text GitHub cut is fetched raw and hash-checked.
  blobs(repo: RepoRef, signal?: AbortSignal): BlobSource
  /// Empties the cache store, for signing out. An answer on its way at that
  /// moment is not stored when it arrives, and neither is one that arrives
  /// after the token has changed or gone, whichever tab changed it.
  forget(): Promise<void>
}

/// What `src/github/index.ts` exports by these names.
export interface GitHubModule {
  createGitHub(options: GitHubOptions): GitHub
  /// IndexedDB. Opens on first use. If it cannot open, the store keeps its
  /// values in memory for the life of the page, as `createMemoryStore` does.
  createIdbStore(databaseName?: string): CacheStore
  /// The in-memory twin, for tests. Copies values in and out with `structuredClone`.
  createMemoryStore(): CacheStore
}
