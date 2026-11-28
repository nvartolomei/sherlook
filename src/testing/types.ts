/// Contract of the shared test helpers in src/testing. Types only.
///
/// Nothing under src/testing is part of the page: app code never imports it.
/// The helpers still use no node module and no node global (no `node:crypto`,
/// no `Buffer`), so they type-check and run wherever the app does. Every
/// fixture is synthetic.

import type {
  BlobSource,
  CommitSha,
  Comparison,
  Delta,
  Entry,
  ObjectId,
  TreeSource,
  UnknownWhy,
} from '../core/types.ts'
import type { ActivityEntry, FetchLike, PullRequestSnapshot, RepoRef } from '../github/types.ts'

// ---------------------------------------------------------------------------
// In-memory repository (owner: core)

/// A file in a fixture commit: its text, or a spec for the other kinds.
export type FileSpec =
  | string
  | {
      /// Content: `text`, or `bytes` for content that is not UTF-8.
      readonly text?: string
      readonly bytes?: Uint8Array
      /// Defaults to 0o100644. 0o120000 makes a symlink whose target is the content.
      readonly mode?: number
      /// A submodule pointing at this commit id. Excludes content.
      readonly submodule?: string
    }

/// Path -> file. Directories follow from the paths.
export type Files = Readonly<Record<string, FileSpec>>

/// Optional facts of a fixture commit. Parents drive the fake compare endpoint.
export interface CommitMeta {
  readonly parents?: readonly CommitSha[]
  readonly message?: string
  readonly authorName?: string
  readonly authorEmail?: string
  /// ISO 8601.
  readonly authorDate?: string
}

/// A commit as the repository holds it.
export interface StoredCommit {
  readonly sha: CommitSha
  /// The root tree.
  readonly tree: ObjectId
  readonly parents: readonly CommitSha[]
  readonly message: string
  readonly authorName: string
  readonly authorEmail: string
  readonly authorDate: string
}

/// Read access to stored objects. The fake GitHub API is built on this alone.
export interface RepoReader {
  commit(sha: CommitSha): StoredCommit | null
  tree(oid: ObjectId): ReadonlyMap<string, Entry> | null
  blob(oid: ObjectId): Uint8Array | null
}

/// Tree and blob sources over a `MemoryRepo`, with a log and with faults.
export interface MemorySources {
  readonly trees: TreeSource
  readonly blobs: BlobSource
  readonly log: {
    /// Calls of `listTrees` and the lookups they carried.
    readonly treeCalls: number
    readonly treeLookups: number
    readonly blobCalls: number
    /// Every blob id asked for, in order.
    readonly blobs: readonly ObjectId[]
  }
  /// From now on the lookup answers `Unknown`. Default why: 'missing'.
  /// Without faults the sources answer as the contract says: 'missing' for a
  /// commit or directory the repository lacks, 'mismatch' for a lookup whose
  /// `oid` is not the tree's.
  hideTree(commit: CommitSha, dir: string, why?: UnknownWhy): void
  hideBlob(oid: ObjectId, why?: UnknownWhy): void
  /// The call numbered `call` (0-based, counted per kind) rejects with `error`.
  failTreesAt(call: number, error: unknown): void
  failBlobsAt(call: number, error: unknown): void
}

/// Commits, trees and blobs held in memory. Blob ids are real git blob ids
/// (SHA-1 of "blob <byte length>\0" and the bytes, computed by a SHA-1
/// written in the helper), so the hash check of the github group passes on
/// them. Tree and commit ids are content hashes of the helper's own making:
/// 40 lowercase hex digits, equal for equal content.
export interface MemoryRepo extends RepoReader {
  /// Stores a commit holding exactly `files` and returns its id. Equal
  /// `files` and `meta` give the same id.
  add(files: Files, meta?: CommitMeta): CommitSha
  /// The entry at a path of a commit; null when the path is not there.
  entryAt(commit: CommitSha, path: string): Entry | null
  /// The text of the file at a path of a commit; null when it is not there or is not UTF-8.
  textAt(commit: CommitSha, path: string): string | null
  /// A fresh pair of sources with its own log and faults.
  sources(): MemorySources
}

/// What `src/testing/repo.ts` exports by these names.
export interface RepoModule {
  createMemoryRepo(): MemoryRepo
  /// `count` lines "<prefix> 1\n" ... "<prefix> <count>\n". Default prefix: 'line'.
  lines(count: number, prefix?: string): string
  /// Replaces 1-based lines of `text`. A replacement may hold several lines or none.
  edit(text: string, replacements: Readonly<Record<number, string>>): string
}

// ---------------------------------------------------------------------------
// Invariant checks over a result (owner: core)

/// What `src/testing/check.ts` exports by these names. Each check returns one
/// message per violation and an empty list when the invariant holds.
export interface CheckModule {
  /// Rebuilds E's text from H2's text and a row's delta, by undoing the
  /// hunks. The delta is exact when this equals the expected head. A 'none' delta
  /// gives `newText`; a 'binary' or 'submodule' delta throws.
  expectedText(newText: string, delta: Delta): string
  /// Line numbers are real: every `LineRef` and every 'lines' `Region` in the result (rows'
  /// deltas, fallbacks, conflicts) names lines of `repo` with that exact text.
  badLineRefs(repo: MemoryRepo, comparison: Comparison): string[]
  /// Every row is accounted for: the counts sum to the number of rows, the verdict follows from the
  /// counts, and each row carries what its status requires.
  badAccounting(comparison: Comparison): string[]
}

// ---------------------------------------------------------------------------
// Fake GitHub API (owner: github)

/// The requests the client makes, as the fake classifies them.
export type FakeEndpoint = 'pull-request' | 'refs' | 'activity' | 'compare' | 'trees' | 'blobs' | 'blob-raw'

/// A request the fake received, for asserting budgets and where the token went.
export interface RecordedRequest {
  readonly endpoint: FakeEndpoint | 'other'
  readonly method: string
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | null
  /// The request's cache mode, when it set one.
  readonly cache: 'no-store' | null
}

/// A pull request as the fake serves it.
export interface PullRequestFixture
  extends Omit<PullRequestSnapshot, 'activity' | 'earlierTargets' | 'fetchedAt'> {
  /// The head branch's log, in any order; 'unavailable' answers 404.
  readonly activity: readonly ActivityEntry[] | 'unavailable'
  /// The activity logs of other branches of the pull request's repository,
  /// by name and in any order, for the tips of earlier targets. A branch
  /// that is not named has an empty log.
  readonly branches?: Readonly<Record<string, readonly ActivityEntry[]>>
}

/// One injected fault. It applies to matching requests after skipping `after`
/// of them (default 0), `times` times (default 1).
export interface FakeFault {
  readonly on: FakeEndpoint
  readonly after?: number
  readonly times?: number
  readonly respond:
    | 'network-error'
    | {
        readonly status: number
        readonly headers?: Readonly<Record<string, string>>
        readonly body?: string
      }
}

/// A stand-in for https://api.github.com that answers from a `RepoReader` the
/// way GitHub does: null for what it does not have, 404 for an unknown commit,
/// text cut at 512,000 bytes, no text for binary blobs, at most 300 files in
/// a compare, commits paged by 100 and the newest 10,000 at most. Compare answers follow from the commits'
/// parents. A tree listing that asks for its entries' sizes is answered 502:
/// GitHub does that for commits it has not served lately, and the fake for all.
export interface FakeGitHub {
  /// Pass as `GitHubOptions.fetch`. Rejects any URL outside https://api.github.com.
  readonly fetch: FetchLike
  /// Every request received, in order.
  readonly requests: readonly RecordedRequest[]
  addPullRequest(fixture: PullRequestFixture): void
  /// Tells the compare file list that `head` holds `to` renamed from `from`.
  addRename(head: CommitSha, from: string, to: string): void
  /// GitHub no longer serves the commit: null in GraphQL, 404 in REST.
  collect(commit: CommitSha): void
  /// The blob's content is served altered, by every endpoint.
  damage(oid: ObjectId): void
  inject(fault: FakeFault): void
}

/// What `src/testing/fake-github.ts` exports by these names.
export interface FakeGitHubModule {
  createFakeGitHub(repo: RepoRef, objects: RepoReader): FakeGitHub
}
