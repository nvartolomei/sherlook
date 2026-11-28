/// Every sentence the page prints, one pure function per kind of sentence.
/// A function takes a value of the contract types and returns text; the
/// components put that text into text nodes and add nothing to it.
///
/// Each `switch` over a union ends in `unreachable`, so a new member of the
/// union without words here does not compile.
///
/// The words are the reader's: "old version" and "new version" for the two
/// versions, "old base" and "new base" for their bases, "target branch" for
/// where the bases come from, "file" for a row of the comparison. When one
/// commit of each version is compared alone the same sentences say "commit"
/// and "parent", and what the target branch did is what changed "between the
/// two parents": a function that names a side takes the `Words` of the
/// comparison it speaks of. When the files are one side's own diff the
/// sentences name that side and never the other.
///
/// Two rules of wording hold for every function. That a comparison came out
/// without differences is said only by `verdictText`, and only when every
/// file is unchanged. No function says "no changes", and none says that
/// nothing differs of a result that is loading, failed, refused or partly
/// not compared.

import type {
  CommitPairing,
  CommitRole,
  CommitSha,
  Comparison,
  ConflictItem,
  Delta,
  Fallback,
  FileKind,
  NotComparedReason,
  Refusal,
  Region,
  Row,
  RowLabel,
  RowStatus,
  SideAction,
  Summary,
  UnknownWhy,
} from '../../core/types.ts'
import type { EpochMs } from '../../github/types.ts'
import type { CandidateTip, HeadChoice, HeadRow, HistoryNote, Separator } from '../../history/types.ts'
import type {
  CommitCheck,
  CommitsView,
  Failure,
  FetchState,
  FocusView,
  PartialRows,
  ResultView,
  VersionView,
  ViewName,
} from '../types.ts'
import type { LineEnding, Words } from './format.ts'
import { GAP, formatBytes, formatClock, octalMode, plural, roleLabel, roleSide, shortSha, unreachable } from './format.ts'

export { FOCUSED, WHOLE, ownDiff } from './format.ts'
export type { SideName, Words } from './format.ts'

// ---------------------------------------------------------------------------
// Roles

/// The side of the comparison a commit stands for, as a sentence names it:
/// "the old base", "the old version", "the new base", "the new version".
export function sideName(role: CommitRole, words: Words): string {
  const at = roleSide(role, words)
  if (at === null) return 'an unknown commit'
  return `the ${at.side} ${at.head ? words.side : words.base}`
}

/// A commit as the column headings name it: "old abc1234", "new base def5678".
export function commitText(role: CommitRole, sha: CommitSha, words: Words): string {
  return `${roleLabel(role, words)} ${shortSha(sha)}`
}

// ---------------------------------------------------------------------------
// Failures

/// Said beside the token field when a request needs a token and none is stored.
export const NEEDS_TOKEN = 'Configure a GitHub token to load this PR.'

/// What the entry form says when the pull request field does not hold a
/// pull request URL, and what the page says for a `pull` parameter that is not one.
export const INVALID_PULL_URL = 'Invalid PR URL. Expected: https://github.com/owner/repo/pull/123'

/// What happened, in one sentence without a final full stop.
///
/// `hasToken` is `View.hasToken`: without a token an `unauthorized` failure
/// reads as `NEEDS_TOKEN`. A rate limit names its reset time when GitHub gave
/// one, as a time of day in `timeZone` (default: the reader's zone).
/// Messages from GitHub and from exceptions are included as they are; print
/// the result as text.
export function failureText(failure: Failure, hasToken: boolean, timeZone?: string): string {
  switch (failure.kind) {
    case 'unauthorized':
      return hasToken ? 'Token invalid or expired' : NEEDS_TOKEN
    case 'sso':
      return 'Authorize this token for the organization'
    case 'not-found':
      return 'Not found, or the token has no access: check the link, or use a token that can read the repository'
    case 'rate-limited':
      return failure.resetAt === null
        ? 'GitHub rate limit reached'
        : `GitHub rate limit reached; it resets at ${formatClock(failure.resetAt, timeZone)}`
    case 'network':
      return 'Network error: the request to GitHub did not complete'
    case 'forbidden':
      return 'Forbidden: GitHub refused the request (HTTP 403); the token may lack a permission'
    case 'http':
      return `GitHub answered HTTP ${failure.status}`
    case 'graphql':
      return failure.messages.length === 0
        ? 'GitHub GraphQL error'
        : `GitHub GraphQL error: ${failure.messages.join('; ')}`
    case 'malformed':
      return 'Malformed answer: GitHub sent something other than what this request returns'
    case 'aborted':
      return 'Request cancelled'
    case 'internal':
      return `Internal error: ${failure.message}`
    default:
      return unreachable(failure, 'Unknown failure')
  }
}

/// What the reader can do about a failure, which is also the control that
/// stands beside its sentence:
/// - token: enter a token. The sentence stands beside the token field and
///   nowhere else; the part that failed says only that it is not loaded.
/// - authorize: a link to `TOKEN_SETTINGS_URL`, then Retry.
/// - wait: the session retries at `retryAt` when it has one; Retry is offered too.
/// - retry: a Retry control.
/// - none: nothing to press; the sentence says all there is.
export type FailureRemedy = 'token' | 'authorize' | 'wait' | 'retry' | 'none'

/// The remedy for each failure. Total over `Failure`.
export function failureRemedy(failure: Failure): FailureRemedy {
  switch (failure.kind) {
    case 'unauthorized':
      return 'token'
    case 'sso':
      return 'authorize'
    case 'rate-limited':
      return 'wait'
    case 'not-found':
    case 'aborted':
      return 'none'
    case 'network':
    case 'forbidden':
    case 'http':
    case 'graphql':
    case 'malformed':
    case 'internal':
      return 'retry'
    default:
      return unreachable(failure, 'retry')
  }
}

/// "Retrying by itself at 14:05:09", for a failure the session will retry
/// (`retryAt` of a failed state). Null when it will not.
export function retryText(retryAt: EpochMs | null, timeZone?: string): string | null {
  return retryAt === null ? null : `Retrying by itself at ${formatClock(retryAt, timeZone)}`
}

/// A failure as a part of the page prints it: its sentence, and when the
/// session will retry by itself (null when it will not). A rate limit that
/// will be retried leaves out its reset time: the retry's time says it.
export function failureNotice(
  failure: Failure,
  retryAt: EpochMs | null,
  hasToken: boolean,
  timeZone?: string,
): { readonly sentence: string; readonly retry: string | null } {
  const retry = retryText(retryAt, timeZone)
  const said = failure.kind === 'rate-limited' && retry !== null ? { ...failure, resetAt: null } : failure
  return { sentence: failureText(said, hasToken, timeZone), retry }
}

/// A failed request of the page, as the view carries it.
export interface FailedPart {
  readonly failure: Failure
  readonly retryAt: EpochMs | null
}

/// Which parts print their failure, given the parts of one section in page
/// order (null for a part that has not failed): the first part that has a
/// failure prints it, and a later part with the same one says only that it
/// is not loaded. One Retry retries them all.
export function printedOnce(parts: readonly (FailedPart | null)[], hasToken: boolean): readonly boolean[] {
  const said = new Set<string>()
  return parts.map((part) => {
    if (part === null) return false
    const { sentence, retry } = failureNotice(part.failure, part.retryAt, hasToken)
    const notice = `${sentence}\n${retry ?? ''}`
    if (said.has(notice)) return false
    said.add(notice)
    return true
  })
}

/// What a part says when its request failed. Why is said once, by a failure notice.
export const NOT_LOADED = 'not loaded'

/// The state of the pull request's own fetch, as a sentence. Null when the
/// fetch is done: the history then speaks for itself. A fetch that waits for
/// a token or has failed says only that; why is said by the token field or
/// by a failure notice.
export function fetchText(fetch: FetchState): string | null {
  switch (fetch.state) {
    case 'loading':
      return 'Loading the pull request from GitHub'
    case 'needs-token':
    case 'failed':
      return 'Pull request not loaded'
    case 'done':
      return null
    default:
      return unreachable(fetch, null)
  }
}

/// What to say about a history that is drawn from the cache (`ShownHistory.from`)
/// while this load's fetch is in `fetch`. Null for a history from the network.
export function historySourceText(from: 'cache' | 'network', fetch: FetchState): string | null {
  if (from === 'network') return null
  switch (fetch.state) {
    case 'loading':
      return 'Cached; checking GitHub'
    case 'needs-token':
    case 'failed':
      return 'Cached; may miss new pushes'
    case 'done':
      return null
    default:
      return unreachable(fetch, null)
  }
}

// ---------------------------------------------------------------------------
// Refusals and unknown content

/// Why a lookup has no answer, as the end of a sentence about it.
export function unknownWhyText(why: UnknownWhy): string {
  switch (why) {
    case 'missing':
      return 'GitHub has nothing there'
    case 'mismatch':
      return 'GitHub returned a different object'
    case 'failed':
      return 'the lookup failed'
    default:
      return unreachable(why, 'the reason is unknown')
  }
}

/// "Comparison refused: the listing of src/app in the old version (abc1234)
/// could not be read (the lookup failed)".
/// The directory is printed as GitHub gave it, or as "the root".
export function refusalText(refusal: Refusal, words: Words): string {
  switch (refusal.kind) {
    case 'tree-unknown': {
      const dir = refusal.dir === '' ? 'the root' : refusal.dir
      const commit = `${sideName(refusal.at, words)} (${shortSha(refusal.commit)})`
      return `Comparison refused: the listing of ${dir} in ${commit} could not be read (${unknownWhyText(refusal.why)})`
    }
    default:
      return unreachable(refusal.kind, 'Comparison refused')
  }
}

/// A file's kind in words; an absent side reads "absent".
export function fileKindText(kind: FileKind | null): string {
  switch (kind) {
    case null:
      return 'absent'
    case 'file':
      return 'file'
    case 'symlink':
      return 'symlink'
    case 'submodule':
      return 'submodule'
    default:
      return unreachable(kind, 'unknown kind')
  }
}

// ---------------------------------------------------------------------------
// Versions and the state of the comparison

/// Where a candidate target tip comes from.
export function tipSourceText(source: CandidateTip['source']): string {
  switch (source) {
    case 'pr-base':
      return 'the target tip GitHub recorded for the pull request'
    case 'base-push':
      return 'a force push of the target branch'
    case 'earlier-target':
      return 'a branch the pull request targeted before'
    default:
      return unreachable(source, 'an unknown source')
  }
}

/// The two reasons a head can have no base.
const NO_BASE_WHY = 'the commit is no longer on GitHub, or shares no history with the target branch'

/// Why a head has no base. `head` is the selection's SHA for that side.
export function unavailableText(head: CommitSha | null): string {
  const named = head === null ? 'this commit' : shortSha(head)
  return `No base found for ${named}: ${NO_BASE_WHY}`
}

type BasedVersion = Extract<VersionView, { state: 'based' }>

/// What a version is made of, up to its base's SHA, which the page prints
/// as a link after these words: "3 commits on base".
export function ownCommitsText(view: BasedVersion): string {
  return `${plural(view.ownCommits, 'commit')} on base`
}

/// How far the base is from the target tip it was measured against:
/// "12 behind target", or "at the target tip".
export function behindText(view: BasedVersion): string {
  return view.behind === 0 ? 'at the target tip' : `${view.behind} behind target`
}

/// The tip `behindText` counts from, and where it comes from:
/// "target tip def5678: a force push of the target branch".
export function tipText(tip: CandidateTip): string {
  return `target tip ${shortSha(tip.sha)}: ${tipSourceText(tip.source)}`
}

/// One side of the header in words. `head` is the selection's SHA for that
/// side, or null where the old side is 'none'. A 'based' version reads
/// "3 commits on base abc1234; 12 behind target (target tip def5678: a force
/// push of the target branch)"; the page prints the same from its parts. A
/// failed one reads "not loaded": why is said once, by a failure notice.
export function versionText(view: VersionView, head: CommitSha | null): string {
  switch (view.state) {
    case 'empty':
      return 'no old version'
    case 'resolving':
      return 'finding the base'
    case 'failed':
      return NOT_LOADED
    case 'unavailable':
      return unavailableText(head)
    case 'based':
      return `${ownCommitsText(view)} ${shortSha(view.version.base)}; ${behindText(view)} (${tipText(view.tip)})`
    default:
      return unreachable(view, 'Unknown state')
  }
}

/// The first line under the title of the comparison: what the choice of
/// the old version is for.
export const OLD_CHOICE_USE =
  'Set old to the push you last reviewed to see what changed since, or none for the full diff.'

/// Under `OLD_CHOICE_USE`: how the interdiff is made. It speaks of the
/// whole pushes, with or without a focus. `branch` is the branch the pull
/// request merges into; the page sets it apart (`{ branch }`) and explains
/// it with `BRANCH_MEANS`. Null names it in words.
export function methodText(branch: string | null): readonly (string | { readonly branch: string })[] {
  const made = "The interdiff rebases the old push onto the new push's base, then diffs the result with the new push."
  if (branch === null) return [`${made} Changes that reached the base branch in between are left out.`]
  return [`${made} Changes that reached `, { branch }, ' in between are left out.']
}

/// On a file's path, which links to the file in the pull request on GitHub.
export const COMMENT_ON_GITHUB = 'Open this file in the pull request on GitHub, at its latest push, to comment on it'

/// Explains the branch name in `methodText`, to a reader who points at it.
export const BRANCH_MEANS = 'the branch this pull request merges into'

/// In place of `methodText` when the old side is 'none'. What is shown then is
/// said by the line of the files.
export const METHOD_NO_OLD = 'No old version selected.'

// Every section has the same shape: its title, one line that says what it
// holds and what a press does there, then its content. `methodText` is that
// line for the comparison; the files of a focus say which commit they are of.

/// Under the title of the history.
export const HISTORY_MEANS = "Every push to this pull request's branch, oldest first. Click one to compare it with the push before it."

/// Under the title of the commit list.
export const COMMITS_MEAN =
  'The commits each version adds to its base, old beside new. Click one to compare it alone and read its message.'

/// Faint, in the screen of room under the files that keeps the page still
/// when they get shorter.
export const ROOM_LEFT_BLANK = 'This space is intentionally left blank.'

/// Under the title of the files, when the whole versions are compared with each other.
export const FILES_MEAN = 'Every file either version touches. What differs is drawn; the rest is listed as unchanged.'

/// Under the title of the files of whole versions, by the diff they show.
export function filesMean(view: ViewName): string {
  switch (view) {
    case 'interdiff':
      return FILES_MEAN
    case 'new':
      return "The new version's own diff against its base."
    case 'old':
      return "The old version's own diff against its base."
    default:
      return unreachable(view, FILES_MEAN)
  }
}

type ReadyFocus = Extract<FocusView, { state: 'ready' }>
type UnusableFocus = Extract<FocusView, { state: 'unusable' }>

/// A commit of a focus by its short SHA. A view reads only commits the
/// focus has, so the word for a missing one is not expected on the page.
function focusCommit(commit: ReadyFocus['new']): string {
  return commit === null ? 'unknown' : shortSha(commit.sha)
}

/// Heads the files of a focus: which commit is looked at alone and, when it
/// is compared with the old version's, with which.
export function focusTitle(focus: ReadyFocus, view: ViewName): string {
  switch (view) {
    case 'interdiff':
      return `Only commit ${focusCommit(focus.new)}, against ${focusCommit(focus.old)} of the old version`
    case 'new':
      return `Only commit ${focusCommit(focus.new)}:`
    case 'old':
      return `Only commit ${focusCommit(focus.old)} of the old version:`
    default:
      return unreachable(view, 'Only one commit.')
  }
}

/// After `focusTitle`: which diff of the commit the files are.
export function focusMethod(view: ViewName): string {
  switch (view) {
    case 'interdiff':
      return 'rebased onto its new parent.'
    case 'new':
    case 'old':
      return 'its own diff against its parent.'
    default:
      return unreachable(view, '')
  }
}

/// The diffs the files can show, in the order the switch offers them.
export const VIEWS: readonly ViewName[] = ['interdiff', 'new', 'old']

/// Names the switch for a reader who cannot see that it stands on the
/// title line of the files.
export const VIEW_CHOICE = 'diff shown'

/// The button of a view.
export function viewText(view: ViewName): string {
  switch (view) {
    case 'interdiff':
      return 'interdiff'
    case 'new':
      return NEW
    case 'old':
      return OLD
    default:
      return unreachable(view, 'another diff')
  }
}

/// What a view shows, to a reader who points at its button.
export function viewTitle(view: ViewName, words: Words): string {
  switch (view) {
    case 'interdiff':
      return `the old ${words.side}, rebased, against the new ${words.side}`
    case 'new':
      return `the new ${words.side}'s own diff`
    case 'old':
      return `the old ${words.side}'s own diff`
    default:
      return unreachable(view, 'another diff of the same files')
  }
}

/// Names a row's switch: the same choice as the title line's, for one file.
export const ROW_VIEW_CHOICE = 'diff shown for this file'

/// Under a row set to a view that has no row for its file: that view does not touch it.
export function notInViewText(view: ViewName, words: Words): string {
  switch (view) {
    case 'interdiff':
      return `not changed by either ${words.side}`
    case 'new':
    case 'old':
      return `not changed by the ${view} ${words.side}`
    default:
      return unreachable(view, 'not in this diff')
  }
}

/// Under a row set to a view whose comparison is on its way.
export function rowLoadingText(view: ViewName, words: Words): string {
  switch (view) {
    case 'interdiff':
      return 'Loading the interdiff'
    case 'new':
    case 'old':
      return `Loading the ${view} ${words.side}'s own diff`
    default:
      return unreachable(view, 'Loading')
  }
}

/// In place of `focusTitle` while the commit to compare alone is looked up.
export const FOCUS_PENDING = 'Finding the commit to compare alone.'

/// For a focus that cannot be compared: the address names a commit that is
/// not one to compare alone. `text` is printed as given.
export function focusUnusableText(focus: UnusableFocus): string {
  const named = `The address names "${focus.text}" as the commit to compare alone (${focus.param}=), which`
  const version = focus.param === 'only' ? 'new' : 'old'
  switch (focus.why) {
    case 'not-a-sha':
      return `${named} is not a full commit SHA of 40 hex digits. Nothing is compared.`
    case 'not-in-version':
      return `${named} is not one of the ${version} version's commits. Nothing is compared.`
    case 'no-parent':
      return `${named} has no parent to compare it from. Nothing is compared.`
    default:
      return unreachable(focus.why, `${named} cannot be compared alone. Nothing is compared.`)
  }
}

/// The control that leaves a focus: the whole versions are compared again.
export const ALL_COMMITS = 'all commits'

/// The control that starts the checks of a commit list too long to check unasked.
export const CHECK_EACH_COMMIT = 'check each commit'

/// What pressing a line of the commit list does, to a reader who points at it.
export const COMPARE_COMMIT_ALONE = 'show this commit alone, with its full message'

/// What pressing the focused line does.
export const COMPARE_WHOLE_VERSIONS = 'show the whole versions again'

/// The files compared so far and the files in all.
export function progressOf(partial: PartialRows): { readonly done: number; readonly total: number } {
  const done = partial.rows.reduce((count, row) => (row === null ? count : count + 1), 0)
  return { done, total: partial.planned.length }
}

/// "k of n files".
function loadedText(partial: PartialRows): string {
  const { done, total } = progressOf(partial)
  return `${done} of ${plural(total, 'file')}`
}

/// The state of the comparison in one sentence: progress while it loads,
/// what stopped it, or the counts once it is ready. A failed result's
/// failure is not repeated here; print `failureText` beside it. A result
/// that waits says only that: what it waits for (a version, a commit, their
/// commit lists) is said where that is loading.
export function resultText(result: ResultView, words: Words): string {
  switch (result.state) {
    case 'pending':
      return 'Not compared yet'
    case 'blocked':
      return 'Not compared: a version above could not be resolved'
    case 'loading':
      return result.partial === null
        ? `Listing files: ${plural(result.listings, 'directory', 'directories')} read`
        : `Comparing files: ${loadedText(result.partial)}`
    case 'failed':
      return result.partial === null
        ? 'Comparison stopped before the files were listed'
        : `Comparison stopped: ${loadedText(result.partial)} loaded; the others are marked "${NOT_LOADED}"`
    case 'refused':
      return refusalText(result.refusal, words)
    case 'ready':
      return countsText(result.comparison.summary)
    default:
      return unreachable(result, 'Unknown state')
  }
}

/// What stands in place of a row that has no result yet, by the state of
/// the result that holds it. Never an empty diff.
export function unloadedRowText(state: 'loading' | 'failed'): string {
  switch (state) {
    case 'loading':
      return 'loading'
    case 'failed':
      return NOT_LOADED
    default:
      return unreachable(state, NOT_LOADED)
  }
}

/// The state of the commit list. Null when it is ready and has lines to
/// draw. A failed list's failure is not repeated here.
export function commitsText(view: CommitsView): string | null {
  switch (view.state) {
    case 'pending':
      return "Waiting for each version's base"
    case 'loading':
      return 'Loading the commits'
    case 'failed':
      return 'Commit list not loaded'
    case 'ready':
      return view.pairs.length === 0 ? 'Neither version has commits of its own' : null
    default:
      return unreachable(view, null)
  }
}

/// "Older commits not listed: 300 of the old version, 13,281 of the new
/// version": how many of each version's oldest commits the list leaves out
/// (`CommitsView` 'ready', `unlisted`). Null when it lists them all.
export function unlistedCommitsText(unlisted: { readonly old: number; readonly new: number }): string | null {
  const parts = [
    ...(unlisted.old > 0 ? [`${unlisted.old} of the old version`] : []),
    ...(unlisted.new > 0 ? [`${unlisted.new} of the new version`] : []),
  ]
  return parts.length === 0 ? null : `Older commits not listed: ${parts.join(', ')}`
}

/// What comparing a rewritten commit alone found. Null while there is
/// nothing to say: the line then reads "rewritten".
export type CheckFound = 'unchanged' | 'changed' | 'conflict' | 'not-compared' | 'not-checked'

/// What a check found, by its summary's own counts: a conflict before a
/// change, and "unchanged" only for the verdict 'equal' with every file compared.
export function checkFound(check: CommitCheck): CheckFound | null {
  switch (check.state) {
    case 'none':
    case 'not-asked':
    case 'loading':
      return null
    case 'failed':
    case 'refused':
      return 'not-checked'
    case 'ready': {
      const { counts, verdict } = check.summary
      if (counts.conflict > 0) return 'conflict'
      if (counts.changed > 0 || verdict === 'differs') return 'changed'
      if (counts['not-compared'] > 0) return 'not-compared'
      return verdict === 'equal' ? 'unchanged' : 'not-checked'
    }
    default:
      return unreachable(check, null)
  }
}

/// Added and removed lines, counted.
export interface LinePair {
  readonly added: number
  readonly removed: number
}

/// "+5 -3". Where the page draws the pair it keeps the two numbers on one line.
export function linePairText(pair: LinePair): string {
  return `+${pair.added} -${pair.removed}`
}

interface CheckParts {
  readonly word: string
  readonly lines: LinePair | null
  readonly notCompared: string | null
}

/// The parts of what a check found. The line counts are left out when no
/// line differs (a conflict resolved to the old lines, a mode change).
function checkParts(check: CommitCheck): CheckParts | null {
  const found = checkFound(check)
  if (found === null) return null
  if (check.state !== 'ready' || found === 'not-checked') return { word: 'not checked', lines: null, notCompared: null }
  const { added, removed, counts } = check.summary
  const files = counts['not-compared']
  const notCompared = files === 0 ? null : `${plural(files, 'file')} not compared`
  const lines = added === 0 && removed === 0 ? null : { added, removed }
  switch (found) {
    case 'unchanged':
      return { word: 'unchanged', lines: null, notCompared: null }
    case 'changed':
    case 'conflict':
      return { word: found, lines, notCompared }
    case 'not-compared':
      return { word: notCompared ?? 'not checked', lines: null, notCompared: null }
    default:
      return unreachable(found, { word: 'not checked', lines: null, notCompared: null })
  }
}

/// What a check found, in place of "rewritten": "unchanged", "changed +2 -2",
/// "conflict +3 -2", each with ", 1 file not compared" when files were not
/// compared; "1 file not compared" when nothing else differs; "not checked"
/// for a check that could not be made. Null where `checkFound` is.
export function checkText(check: CommitCheck): string | null {
  const parts = checkParts(check)
  if (parts === null) return null
  const counted = parts.lines === null ? parts.word : `${parts.word} ${linePairText(parts.lines)}`
  return parts.notCompared === null ? counted : `${counted}, ${parts.notCompared}`
}

/// The note of one line of the commit list, in the parts the page draws:
/// `first`, then `lines`, then `rest` is the whole note.
export interface PairingNote {
  /// What happened to the commit, or what its check found. Never empty.
  readonly first: string
  /// The lines the check counts, printed after `first` as "+2 -2". Null when it counts none.
  readonly lines: LinePair | null
  /// What else is known: '' or ", 1 file not compared, reworded, reordered, same tree".
  readonly rest: string
  /// What `first` reports of the line's check; null when it reports none.
  readonly found: CheckFound | null
  /// True when `first` is "rewritten".
  readonly rewritten: boolean
}

const REWRITTEN = 'rewritten'
const SAME_TREE = 'same tree'

/// What happened to the commit of one line of the commit list: "same
/// commit" for one SHA on both sides; for a commit of the old version
/// paired with another SHA of the new one, what its check found or, without
/// a finding, "rewritten", followed by what else is known, as in
/// "rewritten, reworded, reordered, same tree"; "added"; "dropped".
///
/// "same tree" is about the files at the commit and the check about the
/// commit's own change, so "changed +1 -0, same tree" is no contradiction:
/// a change moved here from an earlier commit.
export function pairingNote(pairing: CommitPairing, check: CommitCheck): PairingNote {
  const plain = (first: string): PairingNote => ({ first, lines: null, rest: '', found: null, rewritten: false })
  switch (pairing.kind) {
    case 'paired': {
      if (pairing.old.sha === pairing.new.sha) return plain('same commit')
      const parts = checkParts(check)
      const facts: string[] = []
      if (parts !== null && parts.notCompared !== null) facts.push(parts.notCompared)
      if (pairing.reworded) facts.push('reworded')
      if (pairing.reordered) facts.push('reordered')
      if (pairing.sameTree) facts.push(SAME_TREE)
      return {
        first: parts === null ? REWRITTEN : parts.word,
        lines: parts === null ? null : parts.lines,
        rest: facts.map((fact) => `, ${fact}`).join(''),
        found: checkFound(check),
        rewritten: parts === null,
      }
    }
    case 'added':
      return plain('added')
    case 'dropped':
      return plain('dropped')
    default:
      return unreachable(pairing, plain('unknown'))
  }
}

/// The whole note of a line, as one sentence.
export function pairingText(pairing: CommitPairing, check: CommitCheck): string {
  const note = pairingNote(pairing, check)
  return `${note.first}${note.lines === null ? '' : ` ${linePairText(note.lines)}`}${note.rest}`
}


/// What "rewritten" means. A line says "rewritten" only while its check has
/// found nothing, with or without a focus.
export const REWRITTEN_MEANS =
  "the old commit's author and author date under another commit id: rebased or amended. Its own change is not checked yet"

/// What "same tree" means.
export const SAME_TREE_MEANS = 'the files at this commit are the same in both versions'

/// A word of the commit list's notes, with what it means.
export interface LegendEntry {
  readonly term: string
  readonly meaning: string
}

/// The words of the notes that are not plain on their own, each once and
/// only when a line says it. The page prints them under the list, where a
/// reader without a pointer finds them too. While checks are running
/// "rewritten" is about to be replaced and stands beside a spinner: it is
/// not explained then, so that the list does not change height under the
/// reader when the last check ends.
export function commitLegend(pairs: readonly CommitPairing[], checks: readonly CommitCheck[]): readonly LegendEntry[] {
  const running = checks.some((check) => check.state === 'loading')
  const rewritten = !running && pairs.some((pairing, index) => pairingNote(pairing, checks[index] ?? { state: 'none' }).rewritten)
  const sameTree = pairs.some((pairing) => pairing.kind === 'paired' && pairing.old.sha !== pairing.new.sha && pairing.sameTree)
  return [
    ...(rewritten ? [{ term: REWRITTEN, meaning: REWRITTEN_MEANS }] : []),
    ...(sameTree ? [{ term: SAME_TREE, meaning: SAME_TREE_MEANS }] : []),
  ]
}

/// What stopped the commit list: its own failure, or the first failure
/// among its checks. Null when nothing failed. One Retry covers every check.
export function commitsFailure(view: CommitsView): FailedPart | null {
  if (view.state === 'failed') return { failure: view.failure, retryAt: view.retryAt }
  if (view.state !== 'ready') return null
  for (const check of view.checks) if (check.state === 'failed') return { failure: check.failure, retryAt: null }
  return null
}

/// Said on the list's heading line when a check was refused and none
/// failed: the lines it concerns read "not checked".
export const CHECK_REFUSED = 'Commit check refused: a directory listing could not be read'

/// True when a check of the list was refused.
export function checkRefused(view: CommitsView): boolean {
  return view.state === 'ready' && view.checks.some((check) => check.state === 'refused')
}

// ---------------------------------------------------------------------------
// The header of a finished comparison

/// A file's status as its tag. An 'identical' row reads "unchanged": the
/// file is the same in both versions.
export function statusText(status: RowStatus): string {
  switch (status) {
    case 'identical':
      return 'unchanged'
    case 'changed':
      return 'changed'
    case 'conflict':
      return 'conflict'
    case 'not-compared':
      return 'not compared'
    default:
      return unreachable(status, 'unknown status')
  }
}

/// A changed row whose whole file was added or removed: that label, which
/// its tag names in place of "changed" and the header does not repeat.
export function wholeFileChange(row: Row): Extract<RowLabel, { kind: 'added' | 'removed' }> | null {
  if (row.status !== 'changed') return null
  for (const label of row.labels) if (label.kind === 'added' || label.kind === 'removed') return label
  return null
}

/// The word on a row's tag: its status, or "created" or "deleted" for a
/// changed file added or removed whole. A changed file has no tag
/// otherwise: its counts and its diff say so.
export function tagText(row: Row): string | null {
  const whole = wholeFileChange(row)
  if (whole !== null) return wholeFileText(whole.kind)
  return row.status === 'changed' ? null : statusText(row.status)
}

/// A file added or removed whole.
function wholeFileText(kind: 'added' | 'removed'): string {
  return kind === 'added' ? 'created' : 'deleted'
}

/// The statuses in the order the summary counts them: what differs first,
/// and conflicts ahead of changes, since "7 changed · 4 with conflicts"
/// would read as four of the seven.
export const STATUS_ORDER: readonly RowStatus[] = ['conflict', 'changed', 'not-compared', 'identical']

/// A count of files in one status. `alone` is true for the summary's only
/// count, which names what is counted: "3 files with conflicts". Beside
/// other counts it follows their total and reads "3 with conflicts".
export function statusCountText(status: RowStatus, count: number, alone: boolean): string {
  const files = alone ? plural(count, 'file') : String(count)
  switch (status) {
    case 'identical':
      return `${files} unchanged`
    case 'changed':
      return `${files} changed`
    case 'conflict':
      return `${files} with conflicts`
    case 'not-compared':
      return `${files} not compared`
    default:
      return unreachable(status, files)
  }
}

/// One count of the summary: a status that has files, and how it reads.
export interface StatusCount {
  readonly status: RowStatus
  readonly count: number
  readonly text: string
}

/// The summary's counts, one for each status that has files, in
/// `STATUS_ORDER`. A file has one status, so the numbers are disjoint and
/// sum to the summary's files; a status without files is left out.
export function statusCounts(summary: Summary): readonly StatusCount[] {
  const present = STATUS_ORDER.filter((status) => summary.counts[status] > 0)
  return present.map((status) => {
    const count = summary.counts[status]
    return { status, count, text: statusCountText(status, count, present.length === 1) }
  })
}

/// "17 files:", ahead of the counts they add up to, so that no count reads
/// as part of another. Null when a single count, or none, says it all.
export function filesTotalText(summary: Summary): string | null {
  return statusCounts(summary).length < 2 ? null : `${plural(summary.rows, 'file')}:`
}

/// Between the counts of the summary line.
export const COUNT_SEPARATOR = ' · '

/// Said in place of the counts when the comparison has no files at all.
export const NO_FILES = 'no files'

/// "20 files: 3 with conflicts · 1 changed · 16 unchanged", or "1 file changed".
export function countsText(summary: Summary): string {
  const parts = statusCounts(summary)
  if (parts.length === 0) return NO_FILES
  const total = filesTotalText(summary)
  const counts = parts.map((part) => part.text).join(COUNT_SEPARATOR)
  return total === null ? counts : `${total} ${counts}`
}

interface LineCounts extends LinePair {
  readonly addedFromUpstream: number
}

/// "2 added lines from the target branch": the added lines of a conflict
/// that the target branch wrote and the new version keeps. Null when there are none.
export function upstreamShareText(counts: LineCounts, words: Words): string | null {
  const upstream = counts.addedFromUpstream
  return upstream === 0 ? null : `${plural(upstream, 'added line')} from ${words.third}`
}

/// "+5 -3", or "+5 -3 (2 added lines from the target branch)". Takes a
/// `Summary` or a 'lines' `Delta`: both carry these three counts.
export function linesText(counts: LineCounts, words: Words): string {
  const share = upstreamShareText(counts, words)
  return `${linePairText(counts)}${share === null ? '' : ` (${share})`}`
}

/// Under the counts when GitHub gave no complete list of the files a side
/// changed, so that side's renames were not followed: the two versions'
/// (`renamesFollowed`), the target branch's (`upstreamRenamesFollowed`), or
/// both. An own diff names its one side. Null when all were followed.
export function renamesNotFollowedText(
  comparison: Pick<Comparison, 'renamesFollowed' | 'upstreamRenamesFollowed'>,
  words: Words,
): string | null {
  const { renamesFollowed: own, upstreamRenamesFollowed: third } = comparison
  if (own && third) return null
  const sides = words.own === null ? `the ${words.side}s` : `the ${words.own} ${words.side}`
  const whose = own ? ` made ${words.thirdBy}` : third ? ` made by ${sides}` : ''
  return `Renames${whose} not followed: GitHub's list of changed files is incomplete, so a renamed file is compared as two files`
}

/// The sentence that stands for a comparison without differences, or null
/// when the files say it all. `commits` are the four commits compared.
///
/// Every file unchanged, by what the four commits are:
/// - the old side has no change of its own (its base is its head: a side's
///   own diff, for one), so there is one side and nothing to be equal to:
///   "The new version changes nothing against its base", with the name of
///   the side an own diff is of;
/// - the two sides stand on different bases: "Pure rebase: no differences";
/// - they stand on one base: "No differences: both versions have the same content".
///
/// Nothing changed or conflicting but some files not compared: "Nothing
/// differs in the files that were compared"; the count of the others stands
/// in the summary. Otherwise null.
///
/// The counts are checked against the verdict: the first sentences are
/// returned only when the verdict is 'equal' and no file is changed, in
/// conflict or not compared, whatever a wrong summary claims.
export function verdictText(summary: Summary, commits: Readonly<Record<CommitRole, CommitSha>>, words: Words): string | null {
  const { counts } = summary
  const notCompared = counts['not-compared']
  const allIdentical = counts.changed === 0 && counts.conflict === 0 && notCompared === 0 && counts.identical === summary.rows
  switch (summary.verdict) {
    case 'equal':
      if (!allIdentical) return null
      if (commits.b1 === commits.h1) return `The ${words.own ?? 'new'} ${words.side} changes nothing against its ${words.base}`
      return commits.b1 !== commits.b2 ? 'Pure rebase: no differences' : `No differences: both ${words.side}s ${words.same}`
    case 'equal-where-compared':
      return counts.changed === 0 && counts.conflict === 0 && notCompared > 0
        ? 'Nothing differs in the files that were compared'
        : null
    case 'differs':
      return null
    default:
      return unreachable(summary.verdict, null)
  }
}

// ---------------------------------------------------------------------------
// Rows

/// The control that shows every file again after one was picked.
export const ALL_FILES = 'all files'

/// Names the list of unchanged files while files are still missing: a count
/// then would read as the final one.
export const UNCHANGED_SO_FAR = 'unchanged so far'

/// A whole-file fact as a tag on the row. Paths are printed as given. A
/// file one side's own diff adds or removes reads "created" or "deleted":
/// there is no second side to tell it from.
export function labelText(label: RowLabel, words: Words): string {
  switch (label.kind) {
    case 'added':
    case 'removed':
      return words.own === null ? `${wholeFileText(label.kind)} in the new ${words.side}` : wholeFileText(label.kind)
    case 'mode':
      return `mode ${octalMode(label.from)} -> ${octalMode(label.to)}`
    case 'file-kind':
      if (label.from === null || label.to === null || label.from === label.to) {
        return label.from === null && label.to === null ? 'not a regular file' : fileKindText(label.to ?? label.from)
      }
      return `${fileKindText(label.from)} -> ${fileKindText(label.to)}`
    case 'renamed':
      return `renamed from ${label.from}`
    case 'moved': {
      const base =
        label.base === null || label.base === label.old || label.base === label.new ? '' : `, the ${words.base} at ${label.base}`
      return `moved: the old ${words.side} has it at ${label.old}, the new at ${label.new}${base}`
    }
    case 'coarse':
      return 'large change: shown as one replaced block'
    case 'only-new':
      return `changed only by the new ${words.side}`
    case 'only-old':
      return `changed only by the old ${words.side}`
    default:
      return unreachable(label, 'unknown label')
  }
}

/// A delta in a few words: the line counts, "binary file differs", the two
/// submodule commits in full, or "same content" for a delta of kind 'none'.
export function deltaText(delta: Delta, words: Words): string {
  switch (delta.kind) {
    case 'none':
      return 'same content'
    case 'lines':
      return linesText(delta, words)
    case 'binary':
      return 'binary file differs'
    case 'submodule':
      return `submodule commit ${delta.from ?? 'none'} -> ${delta.to ?? 'none'}`
    default:
      return unreachable(delta, 'unknown difference')
  }
}

/// Why a file is not compared, to print after its "not compared" tag:
/// "too large: 1,200,000 bytes in the new version; the limit is 1,000,000 bytes",
/// "content could not be verified: the old version (GitHub returned a different object)",
/// "content could not be fetched: the new base (the lookup failed)",
/// "binary file changed by the old version and by the target branch".
export function notComparedText(reason: NotComparedReason, words: Words): string {
  switch (reason.kind) {
    case 'too-large': {
      const sizes = reason.blobs.map((blob) => `${formatBytes(blob.size)} in ${sideName(blob.at, words)}`).join(', ')
      return `too large: ${sizes}; the limit is ${formatBytes(reason.limit)}`
    }
    case 'content-unknown': {
      const what = reason.blobs.some((blob) => blob.why === 'mismatch')
        ? 'content could not be verified'
        : 'content could not be fetched'
      const where = reason.blobs.map((blob) => `${sideName(blob.at, words)} (${unknownWhyText(blob.why)})`).join(', ')
      return where === '' ? what : `${what}: ${where}`
    }
    case 'binary-both-changed':
      return `binary file changed by the old ${words.side} and ${words.thirdBy}`
    default:
      return unreachable(reason, 'unknown reason')
  }
}

/// The control on a too-large row. It calls `onLoadLarge` with the ids of `reason.blobs`.
export const LOAD_ANYWAY = 'load anyway'

/// The heading of a diff offered in place of the comparison.
export function fallbackTitle(from: Fallback['from'], words: Words): string {
  const { side } = words
  switch (from) {
    case 'b2':
      return `not compared with the old ${side}; shown in its place: the new ${side}'s own diff of the file`
    case 'h1':
      return `the old ${side}'s file against the new ${side}'s; changes made ${words.thirdBy} are mixed in`
    default:
      return unreachable(from, 'another diff of the file')
  }
}

// ---------------------------------------------------------------------------
// Conflicts

/// What one side did to the file, ahead of who did it: "deleted by the old version".
export function sideActionText(action: SideAction): string {
  switch (action) {
    case 'added':
      return 'added'
    case 'deleted':
      return 'deleted'
    case 'modified':
      return 'modified'
    case 'type-changed':
      return 'type changed'
    default:
      return unreachable(action, 'changed')
  }
}

/// The title of a conflict item. File scope: "deleted by the old version,
/// modified by the target branch". Line scope names the base lines both
/// sides changed: "lines 10-14 of the old base changed by the old version
/// and by the target branch".
export function conflictTitle(item: ConflictItem, words: Words): string {
  const both = `by the old ${words.side} and ${words.thirdBy}`
  switch (item.scope) {
    case 'file':
      return `${sideActionText(item.sides.v1)} by the old ${words.side}, ${sideActionText(item.sides.upstream)} ${words.thirdBy}`
    case 'lines': {
      if (item.base.kind !== 'lines') return `the same lines changed ${both}`
      const { start, lines } = item.base
      if (lines.length === 0) return `lines added before line ${start} of the old ${words.base} ${both}`
      const range = lines.length === 1 ? `line ${start}` : `lines ${start}-${start + lines.length - 1}`
      return `${range} of the old ${words.base} changed ${both}`
    }
    default:
      return unreachable(item, `the same place changed ${both}`)
  }
}

function sameLines(left: Region, right: Region): boolean {
  if (left.kind !== 'lines' || right.kind !== 'lines') return false
  return left.lines.length === right.lines.length && left.lines.every((line, index) => line === right.lines[index])
}

/// What the new version did with a conflict, from the conflict's own
/// regions: the sentence is about what the panel draws under it. Every
/// sentence opens "Resolved ".
///
/// It speaks of the file when the conflict is the whole file, and of lines
/// only when the new version has lines there. A new version without the
/// file reads "with no file", like the side it follows when it follows one.
/// A resolution that is neither side's says so, except where the new
/// version has the old version's lines and deleted a line next to them.
export function resolutionText(item: ConflictItem, words: Words): string {
  const old = `the old ${words.side}`
  const thirdDropped = `the change made ${words.thirdBy} is not applied`
  const oldDropped = `${old}'s change is not applied`
  const gone = item.v2.kind === 'absent'
  if (item.scope === 'lines' && item.v2.kind !== 'lines') {
    switch (item.v2.kind) {
      case 'absent':
        return 'Resolved with no file: neither change is applied'
      case 'binary':
        return 'Resolved with a binary file: it has no lines to compare'
      case 'submodule':
        return 'Resolved with a submodule here: it has no lines to compare'
      default:
        return unreachable(item.v2, 'Resolved with no lines to compare')
    }
  }
  const what = item.scope === 'file' ? 'file' : 'lines'
  switch (item.resolution) {
    case 'kept-v1':
      return gone ? `Resolved with no file, like ${old}: ${thirdDropped}` : `Resolved by keeping ${old}'s ${what}: ${thirdDropped}`
    case 'took-upstream':
      return gone ? `Resolved with no file, like ${words.third}: ${oldDropped}` : `Resolved by taking ${words.third}'s ${what}: ${oldDropped}`
    case 'upstream-then-v1':
      return `Resolved by keeping both: ${words.third}'s ${what}, then ${old}'s`
    case 'v1-then-upstream':
      return `Resolved by keeping both: ${old}'s ${what}, then ${words.third}'s`
    case 'other':
      if (gone) return 'Resolved with no file: neither change is applied'
      if (item.scope === 'lines' && sameLines(item.v1, item.v2)) {
        return `Resolved by keeping ${old}'s lines and deleting lines next to them: ${thirdDropped}`
      }
      return `Resolved with ${what === 'file' ? 'a file' : 'lines'} of its own: neither ${old}'s nor ${words.third}'s`
    default:
      return unreachable(item.resolution, 'Resolved in a way that is not known')
  }
}

/// What to print for a side of a conflict that has no lines to draw: "no
/// file", "binary file", "submodule at <commit>", or "no lines" for an empty
/// range. Null for a region with lines.
export function regionText(region: Region): string | null {
  switch (region.kind) {
    case 'lines':
      return region.lines.length === 0 ? 'no lines' : null
    case 'absent':
      return 'no file'
    case 'binary':
      return 'binary file'
    case 'submodule':
      return `submodule at ${region.commit}`
    default:
      return unreachable(region, 'unknown content')
  }
}

/// The parts of a conflict panel: the old version's text beside the new
/// version's, and the three changes.
export type ConflictPart = 'sides' | 'upstream' | 'v1' | 'v2'

/// The heading of each part. The commits its number columns count in are
/// named by the column headings under it: the old and the new side under
/// "before and after the rebase".
export function conflictPartTitle(part: ConflictPart, words: Words): string {
  switch (part) {
    case 'sides':
      return 'before and after the rebase'
    case 'upstream':
      return `the change made ${words.thirdBy}`
    case 'v1':
      return `the old ${words.side}'s own change`
    case 'v2':
      return `the new ${words.side}'s own change, from ${words.third}'s lines`
    default:
      return unreachable(part, 'another view of the conflict')
  }
}

// ---------------------------------------------------------------------------
// History

/// How a head got there, as the history list prints it.
export function rowKindText(kind: HeadRow['kind']): string {
  switch (kind) {
    case 'created':
      return 'branch created'
    case 'push':
      return 'push'
    case 'force-push':
      return 'force push'
    case 'merge':
      return 'merge'
    case 'inferred':
      return 'pushed, time unknown'
    default:
      return unreachable(kind, 'unknown kind of push')
  }
}

/// On a history row that has no commit to select.
export const DISABLED_ROW = 'commit no longer on GitHub'

/// On a history row that cannot be selected: without a commit, or with one
/// that has no base, for the reasons `unavailableText` gives.
export function disabledRowText(hasCommit: boolean): string {
  return hasCommit ? `no base found: ${NO_BASE_WHY}` : DISABLED_ROW
}

/// On a selected head that is no row of the history (`HeadChoice.row` null).
export const OUTSIDE_HISTORY = 'outside the push history'

/// The old side's choice that is not a head (`selectOld('none')`).
export const NO_OLD_VERSION = 'none (plain diff)'

/// Names the control that picks the old version, for a reader who cannot see
/// that it stands on the old version's line.
export const OLD_VERSION_CHOICE = 'old version'

/// The two versions as the header names them, and as the history marks their rows.
export const OLD = 'old'
export const NEW = 'new'

/// What the history list could not establish.
export function noteText(note: HistoryNote): string {
  switch (note) {
    case 'older-pushes-not-loaded':
      return "older pushes not loaded: the branch's activity log was cut short"
    case 'pushes-may-be-folded':
      return "the branch's activity log could not be read: ordinary pushes between force pushes may be folded together"
    default:
      return unreachable(note, 'the history may be incomplete')
  }
}

/// A base-branch event between two heads. Branch names are printed as given.
export function separatorText(separator: Separator): string {
  switch (separator.kind) {
    case 'base-force-pushed': {
      const from = separator.before === null ? '' : ` from ${shortSha(separator.before)}`
      const to = separator.after === null ? '' : ` to ${shortSha(separator.after)}`
      return `target branch force-pushed${from}${to}`
    }
    case 'base-changed':
      return `target branch changed from ${separator.from} to ${separator.to}${separator.automatic ? ' by GitHub' : ''}`
    default:
      return unreachable(separator, 'target branch changed')
  }
}

/// A head in the old version's select and in the header: its short SHA, marked
/// when it is no row of the history.
export function headChoiceText(choice: HeadChoice): string {
  return choice.row === null ? `${shortSha(choice.sha)} (${OUTSIDE_HISTORY})` : shortSha(choice.sha)
}

/// For `ComparisonView` 'unnamed': the address names a head that is not a
/// full SHA. `text` is printed as given.
export function unnamedText(param: 'commit' | 'base', text: string): string {
  const head = param === 'commit' ? 'new' : 'old'
  return `The address names "${text}" as the ${head} head (${param}=), which is not a full commit SHA of 40 hex digits. Nothing is compared; select a row of the history.`
}

// ---------------------------------------------------------------------------
// Lines

/// The mark on a line that differs from its partner only in its ending.
export function endingText(ending: LineEnding): string {
  switch (ending) {
    case 'crlf':
      return 'CRLF'
    case 'lf':
      return 'LF'
    case 'none':
      return 'no line ending'
    default:
      return unreachable(ending, 'unknown line ending')
  }
}

/// On a file's last line when it has no terminator.
export const NO_FINAL_NEWLINE = 'no newline at end of file'

/// Beside the control of a block folded for its length (more than
/// `LONG_LINES` lines). The control reads `foldText`.
export function longLinesText(open: boolean, lines: number): string {
  return open ? linesCount(lines) : `${linesCount(lines)} not shown (long diff)`
}

/// The control of a block folded for its length.
export function foldText(open: boolean): string {
  return open ? 'hide' : 'show'
}

/// The control between two hunks that shows the `lines` unchanged lines between them.
export function gapText(lines: number): string {
  return `${GAP} ${linesCount(lines)}`
}

/// How many lines a press on an end of a diff shows.
export const LINES_PER_PRESS = 20

/// Above the first hunk or below the last: how many lines of the file the
/// diff leaves out on that side.
export function endLinesText(end: 'above' | 'below', left: number): string {
  return `${GAP} ${linesCount(left)} ${end}`
}

/// The control beside `endLinesText` that shows `LINES_PER_PRESS` more of them.
export const SHOW_MORE = `show ${LINES_PER_PRESS}`

/// The control beside `endLinesText` that shows all of them.
export const SHOW_ALL = 'show all'

/// What those two controls do, for a reader who hears them without the
/// line they stand on.
export function endControlLabel(control: 'more' | 'all', end: 'above' | 'below', left: number): string {
  return control === 'more' ? `show ${LINES_PER_PRESS} more lines ${end}` : `show all ${linesCount(left)} ${end}`
}

function linesCount(lines: number): string {
  return `${lines.toLocaleString('en-US')} ${lines === 1 ? 'line' : 'lines'}`
}

/// Explains the mark on a left line number whose `LineRef` is at b2.
export function newBaseLine(words: Words): string {
  return `numbered in the new ${words.base}: this line comes from ${words.third} and is not in the old ${words.side}`
}

/// Explains the dimmer added line (`origin: 'upstream'`).
export function upstreamLine(words: Words): string {
  return `line from ${words.third}, kept by the new ${words.side}`
}

// ---------------------------------------------------------------------------
// Conflict panels and the rows that hold them

/// A conflict's name. Lines of the file's diff that belong to it carry the same mark.
export function conflictName(index: number): string {
  return `Conflict ${conflictMark(index)}`
}

/// The mark of a conflict, by its 0-based place in the file: "!1".
export function conflictMark(index: number): string {
  return `!${index + 1}`
}

/// The control that shows, and hides, a conflict's lines under its sentence.
export function conflictLinesText(open: boolean): string {
  return `${open ? 'hide' : 'show'} the lines`
}

/// The control that shows, and hides, what each version changed on its own base.
export function bothChangesText(open: boolean, words: Words): string {
  return `${open ? 'hide' : 'show'} each ${words.side}'s own change`
}

/// The marks of a file's conflicts: each one for up to three, "!1 to !7" for more.
function conflictMarks(conflicts: number): string {
  const marks = Array.from({ length: conflicts }, (_, index) => conflictMark(index))
  return marks.length <= 3 ? marks.join(', ') : `${marks[0]} to ${marks[marks.length - 1]}`
}

/// Above the diff of a file that has `conflicts` conflicts, after its
/// conflict panels, when that diff has lines. It names the tags they carry.
export function conflictRowDelta(conflicts: number): string {
  const resolve = conflicts === 1 ? 'the resolution of that conflict' : 'the resolutions of those conflicts'
  return `Full diff of the file. Lines tagged ${conflictMarks(conflicts)} are ${resolve}.`
}

/// In place of the diff of a file with conflicts when that diff is empty:
/// the new version has what the old version has at every conflict.
export function conflictRowSame(words: Words): string {
  return `Nothing else differs in this file between the old ${words.side}, rebased, and the new ${words.side}.`
}

/// What a conflict is. Printed once, under the summary of a comparison
/// that has conflicts; each panel then heads its own parts.
export function conflictsMean(words: Words): string {
  return `Rebase conflicts: lines changed by the old ${words.side} and ${words.thirdBy}.`
}
