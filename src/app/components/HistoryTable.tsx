import { memo, type MouseEvent, type ReactNode } from 'react'
import type { HistoryRowView, HistoryView, ShownHistory } from '../types.ts'
import type { Separator } from '../../history/types.ts'
import { FailureNotice } from './FailureNotice.tsx'
import { formatTime, isoTime, pullUrl, shortSha } from './format.ts'
import { Spinner } from './Spinner.tsx'
import {
  HISTORY_MEANS,
  NEW,
  OLD,
  disabledRowText,
  fetchText,
  historySourceText,
  noteText,
  rowKindText,
  separatorText,
} from './text.ts'

/// The history section: the pull request's heads in time order, the base
/// events between them, what the list could not establish, and the state of
/// this load's fetch.
export interface HistoryTableProps {
  readonly history: HistoryView
  /// `View.hasToken`.
  readonly hasToken: boolean
  /// Called with `HeadRow.index`, and only for an enabled row.
  readonly onSelectRow: (index: number) => void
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

function mark(view: HistoryRowView): string {
  if (view.isNew && view.isOld) return `${OLD}, ${NEW}`
  if (view.isNew) return NEW
  if (view.isOld) return OLD
  return ''
}

function HeadLine({ view }: { view: HistoryRowView }): ReactNode {
  const { row, enabled, isNew, isOld } = view
  const selectable = enabled && row.sha !== null
  const classes = [selectable ? 'clickable' : 'disabled', isNew ? 'selected' : '', isOld ? 'selected-old' : '']
  return (
    <tr
      data-row={selectable ? row.index : undefined}
      className={classes.filter((name) => name !== '').join(' ')}
      aria-current={isNew ? 'true' : undefined}
      aria-disabled={selectable ? undefined : true}
    >
      <td className="dim label">{mark(view)}</td>
      <td className="dim">{row.index}</td>
      <td className="commit">
        {row.sha === null ? (
          '-'
        ) : selectable ? (
          <button type="button" className="row-button">
            {shortSha(row.sha)}
          </button>
        ) : (
          shortSha(row.sha)
        )}
      </td>
      <td>
        <When at={row.at} />
      </td>
      <td className="actor">{row.actor}</td>
      <td>
        {rowKindText(row.kind)}
        {!selectable && <span className="dim">; {disabledRowText(row.sha !== null)}</span>}
      </td>
    </tr>
  )
}

function SeparatorLine({ separator }: { separator: Separator }): ReactNode {
  return (
    <tr className="separator">
      <td colSpan={3}></td>
      <td>
        <When at={separator.at} />
      </td>
      <td className="actor">{separator.actor}</td>
      <td>{separatorText(separator)}</td>
    </tr>
  )
}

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

function HistoryTable({ history, hasToken, onSelectRow, onRetry }: HistoryTableProps): ReactNode {
  const { shown, fetch } = history
  const cached = shown === null ? null : historySourceText(shown.from, fetch)
  // What the section says of itself until the fetch answers. Why a fetch
  // failed stands in the failure notice, or beside the token field.
  const state = cached ?? fetchText(fetch)

  // One handler for the table. Only a selectable row carries `data-row`, so
  // a click on a disabled row or a separator finds nothing to select.
  function select(event: MouseEvent<HTMLTableSectionElement>): void {
    const index = (event.target as Element).closest('tr[data-row]')?.getAttribute('data-row')
    if (index != null) onSelectRow(Number(index))
  }

  const status =
    state === null ? null : fetch.state === 'loading' ? (
      <div className="history-state dim" role="status">
        <Spinner /> {state}
      </div>
    ) : (
      <div className={`history-state ${cached === null ? 'error' : 'dim'}`}>{state}</div>
    )

  return (
    <div className="section">
      {/* Over a drawn history, what comes and goes stands on the heading's line, so that it moves no line of the table. */}
      <div className="history-head">
        <h2>## history</h2>
        {shown === null ? null : status}
        {fetch.state === 'failed' && (
          <FailureNotice failure={fetch.failure} retryAt={fetch.retryAt} onRetry={onRetry} hasToken={hasToken} />
        )}
      </div>
      <p className="section-note">{HISTORY_MEANS}</p>
      {shown !== null && <Heading shown={shown} />}
      {shown === null ? status : null}
      {shown !== null && (
        <>
          {shown.history.notes.map((note) => (
            <div key={note} className="note">
              note: {noteText(note)}
            </div>
          ))}
          <div className="timeline-wrapper">
            <table className="timeline">
              <thead>
                <tr>
                  <th></th>
                  <th>#</th>
                  <th>commit</th>
                  <th>date</th>
                  <th>author</th>
                  <th>push</th>
                </tr>
              </thead>
              <tbody onClick={select}>
                {shown.history.items.map((item, position) =>
                  item.kind === 'row' ? (
                    <HeadLine key={position} view={shown.rows[item.row.index]} />
                  ) : (
                    <SeparatorLine key={position} separator={item.separator} />
                  ),
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

export default memo(HistoryTable)
