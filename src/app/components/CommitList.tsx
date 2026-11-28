import { Fragment, memo } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import type { CommitInfo, CommitPairing, MessageLine } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { CommitCheck, CommitsView, FocusView } from '../types.ts'
import { FailureNotice, RetryButton } from './FailureNotice.tsx'
import { LineCounts } from './FileRow.tsx'
import { SIGN, commitUrl, shortSha } from './format.ts'
import { Spinner } from './Spinner.tsx'
import {
  CHECK_EACH_COMMIT,
  CHECK_REFUSED,
  COMPARE_COMMIT_ALONE,
  COMMITS_MEAN,
  COMPARE_WHOLE_PUSHES,
  NEW,
  OLD,
  checkRefused,
  commitLegend,
  commitsFailure,
  commitsText,
  pairingNote,
  unlistedCommitsText,
} from './text.ts'

const COMMITS_TITLE = '## commits'
const SUBJECT_COLUMN = 'subject'
const OLD_SUBJECT = 'was:'
const COLUMNS = 4

/// The own commits of both versions, paired. A line selects the commits it
/// has, which are then looked at alone; the line's note says what comparing
/// them alone found. The way back to the whole versions is a second press
/// on the line, or the control beside the focus's own notice.
export interface CommitListProps {
  readonly commits: CommitsView
  /// `ComparisonView.focus`: the commits looked at alone, if any.
  readonly focus: FocusView | null
  readonly pr: PullRef
  /// Called with a line's index in `commits.pairs`, or with null to
  /// compare the whole versions again.
  readonly onSelectCommit: (index: number | null) => void
  /// Starts the checks that are 'not-asked'.
  readonly onCheckCommits: () => void
  readonly onRetry: () => void
  /// `View.hasToken`.
  readonly hasToken: boolean
  /// False when a part above the list has printed the failure that stopped
  /// the list or its checks: the list then says only what is not loaded.
  readonly printFailure: boolean
}

const NO_CHECK: CommitCheck = { state: 'none' }

function subjectOf(commit: CommitInfo): string {
  const end = commit.message.indexOf('\n')
  return end === -1 ? commit.message : commit.message.slice(0, end)
}

function shaCell(commit: CommitInfo | null, pr: PullRef): ReactNode {
  if (commit === null) return <td className="commit-sha" />
  const url = commitUrl(pr.repo, commit.sha)
  const text = shortSha(commit.sha)
  return (
    <td className="commit-sha">
      {url === null ? (
        text
      ) : (
        <a className="ext-link" href={url} target="_blank" rel="noreferrer">
          {text}
        </a>
      )}
    </td>
  )
}

const LINE_CLASS: Readonly<Record<MessageLine['op'], string>> = {
  context: 'line-context',
  removed: 'line-removed',
  added: 'line-added',
}

interface Message {
  readonly lines: readonly MessageLine[]
  /// True when a line was added or removed: the lines then carry signs.
  readonly diff: boolean
}

/// The lines of a message without what the commit's line already prints:
/// the subject of the old message, the subject of the new one, and the
/// blank lines that follow them.
function bodyOf(lines: readonly MessageLine[]): readonly MessageLine[] {
  const oldSubject = lines.findIndex((line) => line.op !== 'added')
  const newSubject = lines.findIndex((line) => line.op !== 'removed')
  const body = lines.filter((_, index) => index !== oldSubject && index !== newSubject)
  const start = body.findIndex((line) => line.text.trim() !== '')
  return start === -1 ? [] : body.slice(start)
}

/// The body of the message of a line's commit, in full: the old message
/// against the new one for a reworded commit, the whole of it for any
/// other. Null when the message has no body.
function messageOf(pairing: CommitPairing): Message | null {
  const commit = pairing.kind === 'dropped' ? pairing.old : pairing.new
  const whole: readonly MessageLine[] =
    pairing.kind === 'paired' && pairing.messageDiff.length > 0
      ? pairing.messageDiff
      : commit.message.trimEnd().split(/\r?\n/).map((text) => ({ op: 'context', text }))
  const lines = bodyOf(whole)
  return lines.length === 0 ? null : { lines, diff: lines.some((line) => line.op !== 'context') }
}

function MessageLines({ message }: { message: Message }): ReactNode {
  return (
    <div className="message-lines">
      {message.lines.map((line, index) => (
        <div key={index} className={`message-line ${LINE_CLASS[line.op]}`}>
          {message.diff ? <span className="line-sign">{SIGN[line.op]}</span> : null}
          <span className="line-code">{line.text}</span>
        </div>
      ))}
    </div>
  )
}

/// The line a focus is on: the line of its new commit or, for a focus
/// without one, the line of its old commit. -1 when no line has it.
function focusedLine(pairs: readonly CommitPairing[], focus: Extract<FocusView, { state: 'ready' }>): number {
  const { new: next, old } = focus
  if (next !== null) return pairs.findIndex((pairing) => pairing.kind !== 'dropped' && pairing.new.sha === next.sha)
  if (old !== null) return pairs.findIndex((pairing) => pairing.kind !== 'added' && pairing.old.sha === old.sha)
  return -1
}

/// One line of the list and, under the focused one, its commit's message:
/// a row of its own, so that the message has the table's width.
function pairingRows(pairing: CommitPairing, check: CommitCheck, index: number, focused: boolean, pr: PullRef): ReactNode {
  const old = pairing.kind === 'added' ? null : pairing.old
  const next = pairing.kind === 'dropped' ? null : pairing.new
  const subject = next === null ? (old === null ? '' : subjectOf(old)) : subjectOf(next)
  const oldSubject = old !== null && next !== null && subjectOf(old) !== subject ? subjectOf(old) : null
  const note = pairingNote(pairing, check)
  const message = focused ? messageOf(pairing) : null
  return (
    <Fragment key={index}>
      <tr
        className={`commit-row clickable${focused ? ' focused' : ''}`}
        data-kind={pairing.kind}
        data-commit={index}
        aria-current={focused ? 'true' : undefined}
      >
        {shaCell(old, pr)}
        {shaCell(next, pr)}
        <td className="commit-subject">
          <button type="button" className="row-button" title={focused ? COMPARE_WHOLE_PUSHES : COMPARE_COMMIT_ALONE}>
            {subject}
          </button>
          {oldSubject === null ? null : (
            <span className="commit-old-subject dim">
              {' '}
              {OLD_SUBJECT} {oldSubject}
            </span>
          )}
        </td>
        <td className="commit-note">
          {check.state === 'loading' && note.rewritten ? <Spinner /> : null}
          <span className="commit-check" data-found={note.found ?? undefined}>
            {note.first}
          </span>
          {note.lines === null ? null : (
            <>
              {' '}
              <LineCounts added={note.lines.added} removed={note.lines.removed} />
            </>
          )}
          {note.rest}
        </td>
      </tr>
      {message === null ? null : (
        <tr className="commit-message">
          <td colSpan={COLUMNS}>
            <MessageLines message={message} />
          </td>
        </tr>
      )}
    </Fragment>
  )
}

export const CommitList = memo(function CommitList(props: CommitListProps): ReactNode {
  const { commits, focus, pr, onSelectCommit, onCheckCommits, onRetry, hasToken, printFailure } = props
  const state = commitsText(commits)
  const pairs = commits.state === 'ready' ? commits.pairs : []
  const checks = commits.state === 'ready' ? commits.checks : []
  const focusedIndex = focus !== null && focus.state === 'ready' ? focusedLine(pairs, focus) : -1
  const unasked = checks.some((check) => check.state === 'not-asked')
  const failed = commitsFailure(commits)
  const legend = commitLegend(pairs, checks)
  const unlisted = commits.state === 'ready' ? unlistedCommitsText(commits.unlisted) : null

  // One handler for the table. A link keeps its own click.
  function select(event: MouseEvent<HTMLTableSectionElement>): void {
    const target = event.target as Element
    if (target.closest('a') !== null) return
    const index = target.closest('tr[data-commit]')?.getAttribute('data-commit')
    if (index != null) onSelectCommit(Number(index) === focusedIndex ? null : Number(index))
  }

  return (
    <section id="commits" className="section commit-list" data-state={commits.state}>
      {/* What comes and goes stands on the heading's line, so that it moves no line of the list. */}
      <div className="commit-head">
        <h2>{COMMITS_TITLE}</h2>
        {unasked ? (
          <button type="button" className="check-commits" onClick={onCheckCommits}>
            {CHECK_EACH_COMMIT}
          </button>
        ) : null}
        {failed === null || !printFailure ? null : (
          <FailureNotice failure={failed.failure} retryAt={failed.retryAt} onRetry={onRetry} hasToken={hasToken} />
        )}
        {failed === null && checkRefused(commits) ? (
          <div className="failure" role="alert">
            <span className="error">{CHECK_REFUSED}</span>
            <RetryButton onRetry={onRetry} />
          </div>
        ) : null}
      </div>
      <p className="section-note">{COMMITS_MEAN}</p>
      {state === null ? null : commits.state === 'loading' || commits.state === 'pending' ? (
        <p className="dim" role="status">
          <Spinner /> {state}
        </p>
      ) : (
        <p className="dim">{state}</p>
      )}
      {unlisted === null ? null : <p className="commits-unlisted dim">{unlisted}</p>}
      {pairs.length > 0 ? (
        <div className="commit-table-wrapper">
          <table className="commit-table">
            <thead>
              <tr>
                <th>{OLD}</th>
                <th>{NEW}</th>
                <th>{SUBJECT_COLUMN}</th>
                <th />
              </tr>
            </thead>
            <tbody onClick={select}>
              {pairs.map((pairing, index) => pairingRows(pairing, checks[index] ?? NO_CHECK, index, index === focusedIndex, pr))}
            </tbody>
          </table>
        </div>
      ) : null}
      {legend.map(({ term, meaning }) => (
        <p key={term} className="commit-legend dim">
          <span className="legend-term">{term}</span>: {meaning}
        </p>
      ))}
    </section>
  )
})
