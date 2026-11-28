/// Contract of the history group: pure functions from pull request data to
/// the list of heads, to the base of a head and to the pair a URL names.
/// Types only. No request, storage or clock.

import type { CommitSha, Version } from '../core/types.ts'
import type { EpochMs, PullRequestSnapshot, RangeAnswer, TimelineEvent } from '../github/types.ts'

// ---------------------------------------------------------------------------
// Rows

/// A head the pull request's branch pointed at. A row is identified by its
/// `index`, not by its SHA: the same SHA can be a head twice (A -> B -> A).
export interface HeadRow {
  /// 0-based place in `PushHistory.rows`: `rows[i].index === i`.
  readonly index: number
  /// Null when GitHub recorded the push and has since collected the commit.
  /// Such a row is drawn disabled: "commit no longer on GitHub".
  readonly sha: CommitSha | null
  /// When the push happened. Null for 'inferred': "pushed, time unknown".
  readonly at: EpochMs | null
  /// Login of who pushed. Null for 'inferred' and where GitHub names nobody.
  readonly actor: string | null
  /// How the head got there. 'inferred' is a head known only as the `before`
  /// of a later push, or as the current head with no push recorded for it.
  readonly kind: 'created' | 'push' | 'force-push' | 'merge' | 'inferred'
}

/// A base-branch event. It separates rows and is never a row.
export type Separator = Extract<TimelineEvent, { readonly kind: 'base-force-pushed' | 'base-changed' }>

/// One line of the history list: a head, or a base-branch event between heads.
export type HistoryItem =
  | { readonly kind: 'row'; readonly row: HeadRow }
  | { readonly kind: 'separator'; readonly separator: Separator }

/// What the list could not establish, to be said on the page.
/// - older-pushes-not-loaded: the activity log does not go back to the pull
///   request's creation: it was cut short, or GitHub keeps no entry that old.
/// - pushes-may-be-folded: no activity log, or an empty one; rows come from
///   force pushes alone.
export type HistoryNote = 'older-pushes-not-loaded' | 'pushes-may-be-folded'

/// The push history of one pull request.
export interface PushHistory {
  /// In time order: every head the branch's activity log or a force-push
  /// event records for the time the pull request was open. A move of the
  /// branch made while it was closed is not one; the head it was reopened
  /// with is. Never empty; the last row's SHA is `headRefOid`.
  readonly rows: readonly HeadRow[]
  /// The rows with the separators between them, in time order.
  readonly items: readonly HistoryItem[]
  readonly notes: readonly HistoryNote[]
}

// ---------------------------------------------------------------------------
// Base of a head

/// A commit GitHub recorded as the tip of a branch the pull request targeted.
export interface CandidateTip {
  readonly sha: CommitSha
  /// pr-base: `baseRefOid`. base-push: a commit of a base force-push event
  /// next to the head's push. earlier-target: the tip a branch the pull
  /// request targeted before had when the pull request left it.
  readonly source: 'pr-base' | 'base-push' | 'earlier-target'
}

/// The base of a head, chosen from its candidates' answers.
export type BaseChoice =
  /// A candidate has no answer yet. Nothing is chosen from a partial set.
  | { readonly kind: 'pending' }
  | {
      readonly kind: 'based'
      /// `base` is the merge base with `tip`.
      readonly version: Version
      readonly tip: CandidateTip
      /// The head's commits that the tip does not have.
      readonly ownCommits: number
      /// How far the head is behind the tip.
      readonly behind: number
    }
  /// No candidate yields a base: GitHub does not serve the head, or it shares
  /// no history with any recorded tip. A comparison that names it is refused.
  | { readonly kind: 'unavailable' }

// ---------------------------------------------------------------------------
// Comparable pairs

/// A head named for a comparison.
export interface HeadChoice {
  readonly sha: CommitSha
  /// Index of the last row with this SHA; null for a commit outside the push history.
  readonly row: number | null
}

/// An ordered pair. Old 'none' is the empty version at the new head's base.
export interface Selection {
  readonly new: HeadChoice
  readonly old: HeadChoice | 'none'
}

/// The heads a URL names. Null means "not named": the default applies.
export interface NamedHeads {
  readonly new: CommitSha | null
  readonly old: CommitSha | 'none' | null
}

// ---------------------------------------------------------------------------
// The module

/// What `src/history/index.ts` exports by these names.
export interface HistoryModule {
  /// The heads of the pull request. Total: any snapshot gives a history with at least one row.
  buildHistory(snapshot: PullRequestSnapshot): PushHistory
  /// The candidate target tips of `head`, without duplicates, `baseRefOid`
  /// first, so never empty. An earlier target is among them only for a head
  /// pushed before the pull request left it. `history` must be
  /// `buildHistory(snapshot)`. `head` need not be a row.
  candidateTips(snapshot: PullRequestSnapshot, history: PushHistory, head: CommitSha): readonly CandidateTip[]
  /// The base of a head: from the candidate with the fewest own commits. `answers[i]`
  /// answers `candidates[i]`; null means not known yet, and any null gives
  /// 'pending'.
  chooseBase(
    head: CommitSha,
    candidates: readonly CandidateTip[],
    answers: readonly (RangeAnswer | null)[],
  ): BaseChoice
  /// The pair to show. A named SHA is never replaced by another,
  /// whether or not it is a row, enabled, or served by GitHub.
  resolvePair(history: PushHistory, named: NamedHeads): Selection
}
