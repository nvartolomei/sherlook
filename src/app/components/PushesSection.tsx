import { memo, type ReactNode } from 'react'
import type { CommitSha } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { HeadChoice, HistoryItem, Selection, Separator } from '../../history/types.ts'
import type { ComparisonView, HistoryRowView, HistoryView, ShownHistory, VersionView } from '../types.ts'
import { FailureNotice } from './FailureNotice.tsx'
import { commitUrl, formatTime, isoTime, pullUrl, shortSha, unreachable } from './format.ts'
import type { SideName } from './format.ts'
import { LineFold } from './LineFold.tsx'
import { Spinner } from './Spinner.tsx'
import {
  BRANCH_MEANS,
  MARKS,
  NEW,
  NONE,
  NONE_MEANS,
  NO_BASE_WHY,
  OLD,
  OUTSIDE_HISTORY,
  PUSHES_MEAN,
  SET_NEW,
  SET_OLD,
  SET_OLD_NONE,
  behindText,
  disabledRowText,
  fetchText,
  historySourceText,
  methodText,
  noteText,
  ownCommitsText,
  rowKindText,
  separatorText,
  tipText,
  unnamedText,
  versionText,
} from './text.ts'

/// The pushes section: the pull request's heads in time order and the base
/// events between them, the two being compared and what is known of each,
/// what the history could not establish, and the state of this load's fetch.
/// The old and new columns of the table are the one place the pair is chosen.
export interface PushesSectionProps {
  readonly pr: PullRef
  readonly history: HistoryView
  /// `PullView.comparison`: null exactly while no history is drawn.
  readonly comparison: ComparisonView | null
  /// `View.hasToken`.
  readonly hasToken: boolean
  /// Whether each side prints its failure: false when an earlier part of the
  /// page printed the same one.
  readonly printOld: boolean
  readonly printNew: boolean
  readonly onSelectNew: (sha: CommitSha) => void
  readonly onSelectOld: (old: CommitSha | 'none') => void
  readonly onRetry: () => void
}

function When({ at }: { at: number | null }): ReactNode {
  if (at === null) return null
  const [date, clock] = formatTime(at).split(' ')
  return (
    <time dateTime={isoTime(at) ?? undefined} className="nowrap-parts">
      <span>{date}</span> <span>{clock}</span>
    </time>
  )
}

function commitLink(pr: PullRef, sha: CommitSha, text: string): ReactNode {
  const url = commitUrl(pr.repo, sha)
  return url === null ? (
    text
  ) : (
    <a className="ext-link" href={url} target="_blank" rel="noreferrer">
      {text}
    </a>
  )
}

function Mark({ side, on }: { side: SideName; on: boolean }): ReactNode {
  return <td className={`side side-${side}`}>{on ? <span className="side-mark">{MARKS[side].chosen}</span> : null}</td>
}

/// A column's cell on a line that side can be set to: marked when it is that side.
function SideChoice(props: { side: SideName; pressed: boolean; label: string; onPress: () => void }): ReactNode {
  const marks = MARKS[props.side]
  return (
    <td className={`side side-${props.side}`}>
      <button
        type="button"
        className="side-choice"
        aria-pressed={props.pressed}
        aria-label={props.label}
        title={props.label}
        onClick={props.onPress}
      >
        {props.pressed ? marks.chosen : marks.choosable}
      </button>
    </td>
  )
}

/// What a press in the old or new column sets.
interface Choose {
  readonly onSelectNew: (sha: CommitSha) => void
  readonly onSelectOld: (old: CommitSha | 'none') => void
}

function classes(...names: readonly (string | false)[]): string {
  return names.filter((name) => name !== false).join(' ')
}

/// The old side that is no push. Under an unnamed pair nothing is chosen,
/// and the line is drawn all the same, so the first push chosen moves no line.
function NoneLine(props: { selection: Selection | null; choose: Choose }): ReactNode {
  const { selection, choose } = props
  const isOld = selection?.old === 'none'
  return (
    <tr className={classes('none-line', isOld && 'selected-old')}>
      {selection === null ? (
        <td className="side side-old" />
      ) : (
        <SideChoice side="old" pressed={isOld} label={SET_OLD_NONE} onPress={() => choose.onSelectOld('none')} />
      )}
      <Mark side="new" on={false} />
      <td />
      <td>{NONE}</td>
      <td />
      <td />
      <td>{NONE_MEANS}</td>
    </tr>
  )
}

function HeadLine(props: { view: HistoryRowView; spanned: boolean; choose: Choose }): ReactNode {
  const { view, spanned, choose } = props
  const { row, enabled, isNew, isOld, canBeNew, canBeOld } = view
  const { sha } = row
  const selectable = enabled && sha !== null
  return (
    <tr
      className={classes(!selectable && 'disabled', spanned && 'in-span', isNew && 'selected', isOld && 'selected-old')}
      aria-current={isNew ? 'true' : undefined}
    >
      {canBeOld && sha !== null ? (
        <SideChoice side="old" pressed={isOld} label={SET_OLD} onPress={() => choose.onSelectOld(sha)} />
      ) : (
        <Mark side="old" on={isOld} />
      )}
      {canBeNew && sha !== null ? (
        <SideChoice side="new" pressed={isNew} label={SET_NEW} onPress={() => choose.onSelectNew(sha)} />
      ) : (
        <Mark side="new" on={isNew} />
      )}
      <td className="dim">{row.index}</td>
      <td className="commit">{sha === null ? '-' : shortSha(sha)}</td>
      <td>
        <When at={row.at} />
      </td>
      <td className="actor">{row.actor}</td>
      <td>
        {rowKindText(row.kind)}
        {!selectable && (
          <span className="dim" title={row.sha === null ? undefined : NO_BASE_WHY}>
            ; {disabledRowText(row.sha !== null)}
          </span>
        )}
      </td>
    </tr>
  )
}

function SeparatorLine({ separator, spanned }: { separator: Separator; spanned: boolean }): ReactNode {
  return (
    <tr className={classes('separator', spanned && 'in-span')}>
      <td colSpan={4}></td>
      <td>
        <When at={separator.at} />
      </td>
      <td className="actor">{separator.actor}</td>
      <td>{separatorText(separator)}</td>
    </tr>
  )
}

/// The heads of the pair that are no push of the history, once each: the
/// address can name any commit.
function outsideHeads(selection: Selection | null): readonly CommitSha[] {
  if (selection === null) return []
  const heads = selection.old === 'none' ? [selection.new] : [selection.new, selection.old]
  return [...new Set(heads.filter((head) => head.row === null).map((head) => head.sha))]
}

function OutsideLine({ sha, selection }: { sha: CommitSha; selection: Selection }): ReactNode {
  const isOld = selection.old !== 'none' && selection.old.sha === sha
  const isNew = selection.new.sha === sha
  return (
    <tr className={classes('outside', isNew && 'selected', isOld && 'selected-old')}>
      <Mark side="old" on={isOld} />
      <Mark side="new" on={isNew} />
      <td />
      <td>{shortSha(sha)}</td>
      <td />
      <td />
      <td>{OUTSIDE_HISTORY}</td>
    </tr>
  )
}

/// Where a side's push stands among the lines of the history: -1 for none,
/// which is the line above them all, and null for a head outside the history.
function linePosition(items: readonly HistoryItem[], head: HeadChoice | 'none'): number | null {
  if (head === 'none') return -1
  if (head.row === null) return null
  return items.findIndex((item) => item.kind === 'row' && item.row.index === head.row)
}

/// Every value the pair can take is a line: none, the pushes, a head
/// outside the history. A press in the old or new column sets that side.
/// The lines between the two pushes compared are their span.
const PushTable = memo(function PushTable(props: { shown: ShownHistory; selection: Selection | null } & Choose): ReactNode {
  const { shown, selection, onSelectNew, onSelectOld } = props
  const choose: Choose = { onSelectNew, onSelectOld }
  const { items } = shown.history
  const old = selection === null ? null : linePosition(items, selection.old)
  const next = selection === null ? null : linePosition(items, selection.new)
  const spanned = (position: number) =>
    old !== null && next !== null && Math.min(old, next) < position && position < Math.max(old, next)
  return (
    <div className="timeline-wrapper">
      <table className="timeline">
        <thead>
          <tr>
            <th className="side side-old">{OLD}</th>
            <th className="side side-new">{NEW}</th>
            <th>#</th>
            <th>commit</th>
            <th>date</th>
            <th>author</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <NoneLine selection={selection} choose={choose} />
          {items.map((item, position) =>
            item.kind === 'row' ? (
              <HeadLine key={position} view={shown.rows[item.row.index]} spanned={spanned(position)} choose={choose} />
            ) : (
              <SeparatorLine key={position} separator={item.separator} spanned={spanned(position)} />
            ),
          )}
          {selection === null
            ? null
            : outsideHeads(selection).map((sha) => <OutsideLine key={sha} sha={sha} selection={selection} />)}
        </tbody>
      </table>
    </div>
  )
})

/// What is known of a side, after its head. A side that failed says "not
/// loaded", and why when `printFailure` is true: a failure that several
/// parts share is printed by the first of them.
function VersionFacts(props: {
  pr: PullRef
  view: VersionView
  hasToken: boolean
  printFailure: boolean
  onRetry: () => void
}): ReactNode {
  const { pr, view, hasToken } = props
  switch (view.state) {
    case 'empty':
      return <div className="version-facts" />
    case 'resolving':
      return (
        <div className="version-facts dim" role="status">
          <Spinner /> {versionText(view)}
        </div>
      )
    case 'failed':
      return (
        <div className="version-facts">
          <span className="error">{versionText(view)}</span>
          {props.printFailure ? (
            <FailureNotice failure={view.failure} retryAt={view.retryAt} onRetry={props.onRetry} hasToken={hasToken} />
          ) : null}
        </div>
      )
    case 'unavailable':
      return <div className="version-facts error">{versionText(view)}</div>
    case 'based':
      return (
        <div className="version-facts">
          <span>
            {ownCommitsText(view)} {commitLink(pr, view.version.base, shortSha(view.version.base))}
          </span>
          <LineFold title={behindText(view)} className="version-tip dim">
            {tipText(view.tip)}
          </LineFold>
        </div>
      )
    default:
      return unreachable(view, null)
  }
}

/// The old and new lines, under the table: each head's link and what the
/// table cannot show of it, then how the interdiff is made, which is why
/// the old push is worth choosing.
const Versions = memo(function Versions(props: {
  pr: PullRef
  branch: string
  selection: Selection
  old: VersionView
  new: VersionView
  hasToken: boolean
  printOld: boolean
  printNew: boolean
  onRetry: () => void
}): ReactNode {
  const { pr, selection, hasToken, onRetry } = props
  return (
    <>
      <div className="versions">
        <div className="version-line" data-side="old" data-state={props.old.state}>
          <span className="version-name">{OLD}</span>
          <span className="version-head">
            {selection.old === 'none' ? NONE : commitLink(pr, selection.old.sha, shortSha(selection.old.sha))}
          </span>
          <VersionFacts pr={pr} view={props.old} hasToken={hasToken} printFailure={props.printOld} onRetry={onRetry} />
        </div>
        <div className="version-line" data-side="new" data-state={props.new.state}>
          <span className="version-name">{NEW}</span>
          <span className="version-head">{commitLink(pr, selection.new.sha, shortSha(selection.new.sha))}</span>
          <VersionFacts pr={pr} view={props.new} hasToken={hasToken} printFailure={props.printNew} onRetry={onRetry} />
        </div>
      </div>
      <p className="section-note">
        {methodText(props.branch).map((part) =>
          typeof part === 'string' ? (
            part
          ) : (
            <code key="branch" className="branch" title={BRANCH_MEANS}>
              {part.branch}
            </code>
          ),
        )}
      </p>
    </>
  )
})

function Heading({ shown }: { shown: ShownHistory }): ReactNode {
  const { pr, title } = shown.snapshot
  const href = pullUrl(pr)
  const name = `${pr.repo.owner}/${pr.repo.name}#${pr.number}`
  return (
    <div className="pull-title">
      {href === null ? (
        name
      ) : (
        <a href={href} target="_blank" rel="noreferrer">
          {name}
        </a>
      )}{' '}
      {title}
    </div>
  )
}

function PushesSection(props: PushesSectionProps): ReactNode {
  const { pr, history, comparison, hasToken, onSelectNew, onSelectOld, onRetry } = props
  const { shown, fetch } = history
  const cached = shown === null ? null : historySourceText(shown.from, fetch)
  // What the section says of itself until the fetch answers. Why a fetch
  // failed stands in the failure notice, or beside the token field.
  const state = cached ?? fetchText(fetch)
  const selection = comparison?.kind === 'named' ? comparison.selection : null

  const status =
    state === null ? null : fetch.state === 'loading' ? (
      <div className="pushes-state dim" role="status">
        <Spinner /> {state}
      </div>
    ) : (
      <div className={`pushes-state ${cached === null ? 'error' : 'dim'}`}>{state}</div>
    )

  return (
    <section id="pushes" className="section">
      {/* Over a drawn history, what comes and goes stands on the heading's line, so that it moves no line of the table. */}
      <div className="pushes-head">
        <h2>## pushes</h2>
        {shown === null ? null : status}
        {fetch.state === 'failed' && (
          <FailureNotice failure={fetch.failure} retryAt={fetch.retryAt} onRetry={onRetry} hasToken={hasToken} />
        )}
      </div>
      <p className="section-note">{PUSHES_MEAN}</p>
      {shown !== null && <Heading shown={shown} />}
      {shown === null ? status : null}
      {shown !== null && (
        <>
          {shown.history.notes.map((note) => (
            <div key={note} className="note">
              note: {noteText(note)}
            </div>
          ))}
          <PushTable shown={shown} selection={selection} onSelectNew={onSelectNew} onSelectOld={onSelectOld} />
          {comparison === null ? null : comparison.kind === 'unnamed' ? (
            <p className="pair-error error">{unnamedText(comparison.param, comparison.text)}</p>
          ) : (
            <Versions
              key={comparison.key}
              pr={pr}
              branch={shown.snapshot.baseRefName}
              selection={comparison.selection}
              old={comparison.old}
              new={comparison.new}
              hasToken={hasToken}
              printOld={props.printOld}
              printNew={props.printNew}
              onRetry={onRetry}
            />
          )}
        </>
      )}
    </section>
  )
}

export default memo(PushesSection)
