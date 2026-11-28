/// Contract of the core group: the comparison of two versions of a pull
/// request from four trees. Types only; every other group imports from here.
///
/// Vocabulary. A version is a pair (base, head). The old
/// version is V1 = (B1, H1), the new one V2 = (B2, H2). Upstream is the change
/// B1 -> B2. E is the expected head, merge3(base B1, H1, B2), built per file.
/// The delta is diff(E, H2).

// ---------------------------------------------------------------------------
// Identifiers

/// A commit id: 40 lowercase hex digits. Made only by `Core.commitSha`.
export type CommitSha = string & { readonly __brand: 'CommitSha' }

/// The id a tree entry holds: a blob, a tree, or a submodule's commit.
/// 40 lowercase hex digits. Made only by `Core.objectId`.
export type ObjectId = string & { readonly __brand: 'ObjectId' }

/// The four commits of a comparison, by role.
export type CommitRole = 'b1' | 'h1' | 'b2' | 'h2'

/// A version of the pull request. The empty version at B is `{ base: B, head: B }`;
/// comparing against it gives the other version's plain diff.
export interface Version {
  readonly base: CommitSha
  readonly head: CommitSha
}

// ---------------------------------------------------------------------------
// Trees and blobs, as the core reads them

/// The object kinds a tree entry can name. 'commit' is a submodule.
export type EntryType = 'blob' | 'tree' | 'commit'

/// What a tree holds under a name. Two entries are equal when `type`, `mode`
/// and `oid` are equal. Two slots are equal when both are null or both hold
/// equal entries. A listing does not say how large a blob is: that is known
/// only once the blob is asked for (`BlobAnswer`).
export interface Entry {
  readonly type: EntryType
  /// Git file mode as a number: 0o100644, 0o100755, 0o120000 (symlink),
  /// 0o160000 (submodule), 0o040000 (tree).
  readonly mode: number
  readonly oid: ObjectId
}

/// An entry, or null when a fetched listing of the parent tree lacks the name.
/// Null never stands for "could not be fetched": that is `Unknown`.
export type Slot = Entry | null

/// Why a lookup has no answer.
/// - missing: GitHub answered null (a collected commit, a path that is not there, an id it does not have).
/// - mismatch: the answer is not the object asked for (wrong type, wrong id, text that does not hash to its id).
/// - failed: this one lookup failed while the request as a whole succeeded.
export type UnknownWhy = 'missing' | 'mismatch' | 'failed'

/// "Unknown" as a value. It is never read as absent, empty or equal.
export interface Unknown {
  readonly kind: 'unknown'
  readonly why: UnknownWhy
}

/// One question to a `TreeSource`: the listing of a directory at a commit.
export interface TreeLookup {
  readonly commit: CommitSha
  /// Directory path without leading or trailing slash; '' is the root.
  readonly dir: string
  /// The tree's id, when a parent listing gave it. A source must answer
  /// `Unknown` (mismatch) if the tree it finds has another id.
  readonly oid?: ObjectId
}

/// A directory's entries by name, as fetched. A name not in `entries` is absent.
export interface TreeListing {
  readonly kind: 'listing'
  /// The tree's own id.
  readonly oid: ObjectId
  /// Keyed by the name within the directory (one path segment, no slash).
  /// Subdirectories are entries of type 'tree'.
  readonly entries: ReadonlyMap<string, Entry>
}

/// The answer to one `TreeLookup`.
export type TreeAnswer = TreeListing | Unknown

/// Where the core reads directory listings. The github group implements it; tests use the in-memory one.
export interface TreeSource {
  /// Answers are positional: `result[i]` answers `lookups[i]`. Duplicate
  /// lookups are allowed; an empty call resolves with an empty list. Rejects
  /// only when a whole request failed (network, rate limit, authorization);
  /// the comparison then has no result.
  listTrees(lookups: readonly TreeLookup[]): Promise<readonly TreeAnswer[]>
}

/// One blob the core asks for.
export interface BlobRequest {
  readonly oid: ObjectId
  /// The most bytes the caller will read: `Limits.maxBlobBytes`, or Infinity
  /// for a blob exempt from it. A source learns a blob's size with its first
  /// answer for it and fetches no more of a larger blob.
  readonly maxBytes: number
}

/// The content of one blob, or why it is not known.
export type BlobAnswer =
  /// Text whose UTF-8 bytes hash to the requested id: the file exactly as
  /// stored, with its own line terminators and its byte-order mark if it has one.
  | { readonly kind: 'text'; readonly text: string }
  /// Bytes that are not valid UTF-8, or that GitHub reports as binary.
  | { readonly kind: 'binary' }
  /// The blob has `size` bytes, more than the request's `maxBytes`. Its
  /// content was not read. A size the source could not learn is never this
  /// and never a content: it is `Unknown`.
  | { readonly kind: 'too-large'; readonly size: number }
  | Unknown

/// Where the core reads file contents.
export interface BlobSource {
  /// Every requested id is a key of the result. Ids may repeat; an empty
  /// call resolves with an empty map. Rejects only when a whole request
  /// failed; a single blob that cannot be had is `Unknown`.
  getBlobs(requests: readonly BlobRequest[]): Promise<ReadonlyMap<ObjectId, BlobAnswer>>
}

/// The two sources a comparison reads from.
export interface Sources {
  readonly trees: TreeSource
  readonly blobs: BlobSource
}

// ---------------------------------------------------------------------------
// Input of a comparison

/// Rename hints of one side of the comparison: a version (its base to its
/// head) or upstream (B1 to B2), from the compare file list of that range.
export interface RenameHints {
  /// False when the file list may have been cut, or could not be had. If
  /// either version's hints are incomplete, no rename from a version's list
  /// is followed; if upstream's are, no file is followed to another path in
  /// B2. The result says which.
  readonly complete: boolean
  /// Path in the side's second tree -> the path the file had in its first.
  readonly previous: ReadonlyMap<string, string>
}

/// The size budget. It changes which rows are compared, never a compared row's delta.
export interface Limits {
  /// A row that needs a blob larger than this is not compared. Sizes come
  /// with the blobs, so the row's blobs are requested and the larger ones
  /// answered `too-large`.
  readonly maxBlobBytes: number
  /// Blobs the reviewer asked to load anyway.
  readonly exempt: ReadonlySet<ObjectId>
}

/// The whole input. There is one formula and so one shape: an amend, a rebase,
/// a squash, a retarget and a plain diff differ only in the four commits.
export interface CompareInput {
  readonly old: Version
  readonly new: Version
  readonly renames: {
    readonly old: RenameHints
    readonly new: RenameHints
    /// The hints of B1 to B2, on request. They are asked for at most once,
    /// and only when a file that a version touched is in B1 and not in B2 at
    /// its path: no other file can have been moved from under a version. So
    /// one commit as both bases never asks. A rejection rejects `compare`.
    readonly upstream: () => Promise<RenameHints>
  }
  readonly limits: Limits
}

// ---------------------------------------------------------------------------
// Lines

/// A line number in a real file at one of the four commits; nothing is
/// numbered against the expected head. `line` is 1-based. The file's path
/// at that commit is `RowPaths.base` for b1, `RowPaths.upstream` for b2,
/// `RowPaths.old` for h1 and `RowPaths.new` for h2.
export interface LineRef {
  readonly at: CommitRole
  readonly line: number
}

/// A line present on both sides. `text` includes the line terminator, if the line has one.
export interface ContextLine {
  readonly op: 'context'
  readonly text: string
  readonly left: LineRef
  readonly right: LineRef
}

/// A line of the left side that the right side lacks.
export interface RemovedLine {
  readonly op: 'removed'
  readonly text: string
  readonly left: LineRef
  /// 0-based index into the row's `conflicts`, when the line's run overlaps
  /// or touches a conflict: the first one it touches. All lines of a run
  /// agree. Set only in a row's own `delta`; null in every other delta
  /// (a fallback, a conflict's three changes).
  readonly conflict: number | null
  /// True when this is the i-th removed line of its run, the run has an i-th
  /// added line, and the two texts differ only in their line ending (CRLF,
  /// LF or none). The added line carries the same mark.
  readonly endingOnly: boolean
}

/// A line of the right side that the left side lacks.
export interface AddedLine {
  readonly op: 'added'
  readonly text: string
  readonly right: LineRef
  readonly conflict: number | null
  readonly endingOnly: boolean
  /// 'upstream' only in a row's own `delta`, inside a conflict. Where V2
  /// holds upstream's whole text (took-upstream, or both kept), as many of
  /// the conflict's added lines of each text as upstream's whole text holds;
  /// elsewhere, a line that a line diff of the conflict's upstream text
  /// against V2's text keeps. Everything else, in every delta, is 'new'.
  readonly origin: 'new' | 'upstream'
}

/// One drawn line of a hunk. Within a run, removed lines come before added ones.
export type DiffLine = ContextLine | RemovedLine | AddedLine

/// Runs of changed lines with up to three lines of context before and after.
/// Holds at least one changed line.
export interface Hunk {
  readonly lines: readonly DiffLine[]
}

/// The difference between two sides of one file.
export type Delta =
  /// Same content on both sides.
  | { readonly kind: 'none' }
  | {
      readonly kind: 'lines'
      /// At least one hunk, in file order.
      readonly hunks: readonly Hunk[]
      /// Added lines in `hunks`.
      readonly added: number
      /// How many of `added` have origin 'upstream'. 0 outside a row's own `delta`.
      readonly addedFromUpstream: number
      /// Removed lines in `hunks`.
      readonly removed: number
      /// The number of the right side's last line; for an empty side, of the
      /// line before it. For a row's own delta and a fallback, which diff
      /// whole files, it is the length of the right file: what the diff
      /// leaves out after its last hunk is the lines up to this one.
      readonly rightEnd: number
    }
  /// The contents differ and at least one side is not text. Compared by id.
  | { readonly kind: 'binary' }
  /// A submodule on at least one side: the commit ids, and no line numbers.
  /// Null on a side that is absent or is not a submodule.
  | { readonly kind: 'submodule'; readonly from: ObjectId | null; readonly to: ObjectId | null }

// ---------------------------------------------------------------------------
// Rows

/// Where one file stands. A row is one file, identified by its path in B1.
/// Upstream maps that to a path in B2, and each version to its own head path.
export interface RowPaths {
  /// The path at which B1 is read: o = B1[base]. Null for a file with no
  /// base: its source path belongs to another row.
  readonly base: string | null
  /// The path at which B2 is read: u = B2[upstream]. It is `base` unless
  /// upstream moved the file, and null when `base` is.
  readonly upstream: string | null
  /// Path in H1; null when H1 does not hold the file.
  readonly old: string | null
  /// Path in H2; null when H2 does not hold the file.
  readonly new: string | null
}

/// The four entries of a row: o = B1, a = H1, u = B2, n = H2.
export interface RowSlots {
  readonly o: Slot
  readonly a: Slot
  readonly u: Slot
  readonly n: Slot
}

/// What an entry is to a reader: a regular file (a blob of any mode but a
/// symlink's), a symlink (a blob of mode 0o120000), or a submodule (type 'commit').
export type FileKind = 'file' | 'symlink' | 'submodule'

/// Whole-file facts. They are labels on a row, not other kinds of row.
export type RowLabel =
  /// E has no file here: all of H2's file is added.
  | { readonly kind: 'added' }
  /// H2 has no file here: all of E's file is removed.
  | { readonly kind: 'removed' }
  /// Both sides are blobs and their modes differ: E's mode, then H2's.
  | { readonly kind: 'mode'; readonly from: number; readonly to: number }
  /// E's side or H2's side is not a regular file. Null for an absent side.
  | { readonly kind: 'file-kind'; readonly from: FileKind | null; readonly to: FileKind | null }
  /// Both versions hold the file at the same path, renamed from `from`.
  | { readonly kind: 'renamed'; readonly from: string }
  /// H2 holds the file at another path than the expected head does (V1's
  /// path if V1 moved it, else upstream's). That alone makes the row changed.
  | { readonly kind: 'moved'; readonly base: string | null; readonly old: string; readonly new: string }
  /// A line diff in this row passed the edit budget and fell back to one
  /// replaced block between the common ends. Still exact. Never on an
  /// identical row, which shows no diff.
  | { readonly kind: 'coarse' }
  /// Only V2 changed the file: V1 left it as B1 has it, at B1's path. The
  /// row's diff is then V2's own change. Not when 'added' already says so
  /// (B2 has no file), nor when a version is empty (its base is its head).
  | { readonly kind: 'only-new' }
  /// Only V1 changed the file: V2 left it as B2 has it, at B2's path. The
  /// row's diff then takes V1's change back. Not when 'removed' already says
  /// so (H2 has no file), nor when a version is empty.
  | { readonly kind: 'only-old' }

/// One side's text in a conflict. Which file it is numbered in follows from
/// the field that holds it (see `ConflictCommon`).
export type Region =
  /// `start` is the 1-based line of the first line; for an empty range, the
  /// line before which it sits (1 for an empty file). Each line includes its
  /// terminator.
  | { readonly kind: 'lines'; readonly start: number; readonly lines: readonly string[] }
  /// The side has no file: any side of a file-scope conflict, or V2's side
  /// of a line-scope conflict when H2 dropped the file.
  | { readonly kind: 'absent' }
  | { readonly kind: 'binary' }
  | { readonly kind: 'submodule'; readonly commit: ObjectId }

/// What one side (V1, or upstream) did to a file from the old base's entry
/// `o` to its own entry `x`, for naming a file-level conflict.
/// - added: `o` is null.
/// - deleted: `x` is null.
/// - type-changed: both exist and their `FileKind`s differ.
/// - modified: both exist with the same `FileKind`.
export type SideAction = 'added' | 'deleted' | 'modified' | 'type-changed'

/// What every conflict carries, whatever its scope. For file scope every
/// region is the whole file at that commit and every change is between whole
/// files. For line scope the regions are ranges of lines, and the three
/// changes have no context from outside those ranges.
export interface ConflictCommon {
  /// V1's text, numbered in H1. Lines equal in V1 and upstream at the edges
  /// of the conflict are not part of it, here or in `upstream`.
  readonly v1: Region
  /// The base lines both sides changed, numbered in B1.
  readonly base: Region
  /// Upstream's text, numbered in B2.
  readonly upstream: Region
  /// V2's text for the same place, numbered in H2. In a line-scope conflict
  /// it is 'absent' when H2 has no file, 'binary' when H2's file is not text,
  /// and 'submodule' when H2 holds a submodule there.
  readonly v2: Region
  /// Upstream's change: from `base` to upstream's lines for it, including
  /// the edge lines that `upstream` leaves out. Line references at b1 and b2.
  readonly upstreamChange: Delta
  /// V1's change: from `base` to V1's lines for it, including the edge lines
  /// that `v1` leaves out. Line references at b1 and h1.
  readonly v1Change: Delta
  /// From `upstream` to `v2`, with line references at b2 and h2.
  readonly v2Change: Delta
  /// kept-v1: no changed line touches the conflict, so upstream's change is
  /// not applied. For file scope, H2 holds V1's entry at V1's path.
  /// took-upstream: V2's text equals upstream's and the lines changed there
  /// are the conflict's alone. For file scope, H2 holds upstream's entry at
  /// upstream's path.
  /// upstream-then-v1, v1-then-upstream: line scope only. V2 holds both
  /// texts whole and unchanged, one after the other in that order, and
  /// changes nothing else there.
  /// other: anything else. V2 wrote lines of its own here or beside it.
  /// For line scope every member is read on the conflict's whole text, before
  /// its common edges are trimmed for display, and on every place a diff could
  /// cut V2's lines: a diff may cut two blocks that open or close alike a few
  /// lines off their true ends.
  readonly resolution: 'kept-v1' | 'took-upstream' | 'upstream-then-v1' | 'v1-then-upstream' | 'other'
}

/// A place where V1 and upstream changed the same lines, or the same file,
/// in different ways. E holds V1's text there. Every conflict is an item,
/// whatever V2 did with it: none is merged or dropped in silence.
export type ConflictItem =
  /// A range of lines inside a file that all three sides hold as text.
  | (ConflictCommon & { readonly scope: 'lines' })
  /// The whole file: V1 and upstream changed the entry in ways that do not
  /// agree, and lines cannot merge them. One of o, a and u is absent or is
  /// not a regular file, or the two sides moved the file to different paths.
  /// A move counts as a change, so "V1 deleted, upstream modified" is also
  /// the name of a deletion against a rename.
  | (ConflictCommon & {
      readonly scope: 'file'
      readonly sides: { readonly v1: SideAction; readonly upstream: SideAction }
    })

/// The four statuses. The header counts rows by these.
export type RowStatus = 'identical' | 'changed' | 'conflict' | 'not-compared'

/// Why E could not be built or read. File-level conflicts are not here: they are conflict rows.
export type NotComparedReason =
  /// A needed blob came back `too-large`. `blobs` lists every such blob.
  | {
      readonly kind: 'too-large'
      readonly blobs: readonly { readonly at: CommitRole; readonly oid: ObjectId; readonly size: number }[]
      readonly limit: number
    }
  /// A needed blob came back `Unknown`. 'mismatch' reads "content could not be verified".
  | {
      readonly kind: 'content-unknown'
      readonly blobs: readonly { readonly at: CommitRole; readonly oid: ObjectId; readonly why: UnknownWhy }[]
    }
  /// Not text, and changed by V1 and by upstream to different contents.
  | { readonly kind: 'binary-both-changed' }

/// A diff offered in place of the comparison: V2's own change to the file
/// (from b2), or V1's file against V2's (from h1).
export interface Fallback {
  readonly from: 'b2' | 'h1'
  readonly delta: Delta
}

/// What every row carries, whatever its status.
export interface RowCommon {
  /// Unique within a comparison, and the same for the same input. Two rows may share `path`.
  readonly key: string
  /// The path to print: `paths.new`, else `paths.old`, else `paths.base`.
  readonly path: string
  readonly paths: RowPaths
  readonly slots: RowSlots
  readonly labels: readonly RowLabel[]
}

/// One file of the comparison. The status is the discriminant, so a row has exactly one.
export type Row =
  | (RowCommon & {
      readonly status: 'identical'
      /// entry: settled from the four entries, no content fetched. merge: the merged text equals H2's.
      readonly by: 'entry' | 'merge'
    })
  | (RowCommon & {
      readonly status: 'changed'
      /// From E to H2. 'none' only when the labels carry the whole change:
      /// a mode, a file kind, a move, or an empty file added or removed.
      readonly delta: Delta
    })
  | (RowCommon & {
      readonly status: 'conflict'
      /// From E to H2. 'none' when V2 kept V1's text everywhere.
      readonly delta: Delta
      readonly conflicts: readonly [ConflictItem, ...ConflictItem[]]
    })
  | (RowCommon & {
      readonly status: 'not-compared'
      readonly reason: NotComparedReason
      /// Only those that could be built from what the row fetched.
      readonly fallbacks: readonly Fallback[]
    })

// ---------------------------------------------------------------------------
// Result of a comparison

/// The header's numbers. A function of the rows.
export interface Summary {
  readonly rows: number
  /// The four counts sum to `rows`.
  readonly counts: Readonly<Record<RowStatus, number>>
  readonly added: number
  readonly addedFromUpstream: number
  readonly removed: number
  /// equal: every row is identical ("V2 equals V1 carried onto the new base").
  /// equal-where-compared: nothing changed or conflicts, but some rows are not compared.
  readonly verdict: 'equal' | 'equal-where-compared' | 'differs'
}

/// A finished comparison: every touched file as one row.
export interface Comparison {
  readonly commits: Readonly<Record<CommitRole, CommitSha>>
  /// False when a version's hints were incomplete: "renames not followed".
  readonly renamesFollowed: boolean
  /// False when upstream's hints were asked for and were incomplete: a file
  /// upstream moved is then read at its old path, where B2 has none.
  readonly upstreamRenamesFollowed: boolean
  /// Sorted by `path`, then by `key`.
  readonly rows: readonly Row[]
  readonly summary: Summary
}

/// The comparison cannot be made because a tree listing is unknown. Never
/// reported as files added or removed: an unknown listing is not an empty one.
export interface Refusal {
  readonly kind: 'tree-unknown'
  readonly at: CommitRole
  readonly commit: CommitSha
  /// '' for the root.
  readonly dir: string
  readonly why: UnknownWhy
}

/// What `compare` resolves with. A failed request is not here: it rejects.
export type CompareOutcome =
  | { readonly kind: 'compared'; readonly comparison: Comparison }
  | { readonly kind: 'refused'; readonly refusal: Refusal }

/// What is known of a row once the trees are walked and before content is
/// read: the `key`, `path` and `paths` its `Row` will carry.
export interface PlannedRow {
  readonly key: string
  readonly path: string
  readonly paths: RowPaths
}

/// Progress of one `compare` call. If the call rejects, what was reported stays true.
export interface CompareObserver {
  /// After each level of the walk: listings read so far, a running total.
  walked?(listings: number): void
  /// Once, after the walk: every row in its final order. Not called when the
  /// walk ends in a refusal or a rejection.
  planned?(rows: readonly PlannedRow[]): void
  /// Once per row, as soon as it is computed, in no promised order. `index`
  /// is the row's 0-based place in `planned` and in `Comparison.rows`.
  row?(index: number, row: Row): void
}

// ---------------------------------------------------------------------------
// Commit list. Metadata; it never affects the delta.

/// A commit of a version's own commits, as the compare endpoint lists it.
export interface CommitInfo {
  readonly sha: CommitSha
  /// The whole message, subject and body.
  readonly message: string
  readonly authorName: string | null
  readonly authorEmail: string | null
  /// As GitHub gives it (ISO 8601). Compared as a string, never parsed here.
  readonly authorDate: string | null
  /// The commit's root tree.
  readonly tree: ObjectId
  /// The commit's parents, first parent first. Empty for a root commit.
  readonly parents: readonly CommitSha[]
}

/// One line of a commit message set against the other version's message.
/// `text` is the line without its terminator.
export interface MessageLine {
  readonly op: 'context' | 'removed' | 'added'
  readonly text: string
}

/// One line of the commit list: a commit of the old version, of the new one, or of both.
export type CommitPairing =
  | {
      readonly kind: 'paired'
      readonly old: CommitInfo
      readonly new: CommitInfo
      /// Some line of the message was added or removed. Line terminators
      /// and a final newline are not wording.
      readonly reworded: boolean
      /// The old message against the new one: every line of both, in order,
      /// by the line diff the comparison uses. Empty unless `reworded`.
      readonly messageDiff: readonly MessageLine[]
      /// Outside the longest run of pairs that keep their relative order.
      readonly reordered: boolean
      readonly sameTree: boolean
    }
  | { readonly kind: 'added'; readonly new: CommitInfo }
  | { readonly kind: 'dropped'; readonly old: CommitInfo }

// ---------------------------------------------------------------------------
// The module

/// What `src/core/index.ts` exports by these names.
export interface Core {
  /// The comparison of two versions. Resolves with rows or a refusal;
  /// rejects only with what a source rejected with.
  compare(input: CompareInput, sources: Sources, observer?: CompareObserver): Promise<CompareOutcome>
  /// One row of that comparison again, in full: every delta of lines in it
  /// (the row's own, and each fallback's) is one hunk that holds every line
  /// of the file, the unchanged ones with the line references `compare`
  /// would give them. Everything else about the row is what `compare`
  /// gives. `key` is the row's `Row.key`. Resolves null when the comparison
  /// of `input` has no row of that key or is refused; rejects only with
  /// what a source rejected with.
  rowInFull(input: CompareInput, sources: Sources, key: string): Promise<Row | null>
  /// Pairs on (author email, author date); a null email or date is a value
  /// like any other. Among commits that share both, the same SHA pairs
  /// first, then the same message, then the same tree, then the order.
  /// Result: the new list's commits in their order, then the dropped ones
  /// in the old list's order.
  pairCommits(old: readonly CommitInfo[], next: readonly CommitInfo[]): CommitPairing[]
  /// `{ base, head: base }`.
  emptyVersion(base: CommitSha): Version
  /// Null unless `text` is 40 hex digits; the result is lowercase.
  commitSha(text: string): CommitSha | null
  objectId(text: string): ObjectId | null
}
