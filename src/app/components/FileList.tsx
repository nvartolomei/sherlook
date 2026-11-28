import { memo } from 'react'
import type { ReactNode } from 'react'
import type { Comparison, ObjectId, Row } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { OtherView, PartialRows, ViewName } from '../types.ts'
import { RetryButton } from './FailureNotice.tsx'
import { FileRow, LineCounts, RowNote, RowSwitch, UnloadedRow } from './FileRow.tsx'
import { unreachable, viewWords } from './format.ts'
import type { Words } from './format.ts'
import type { Four } from './Hunks.tsx'
import { listsOf, locate, openedParts, pathOf, sidesOf, viewOfRow } from './rows.ts'
import type { DiffPart, Entry, Lists, Located, Opened, RowChoices } from './rows.ts'
import { Spinner } from './Spinner.tsx'
import {
  ALL_FILES,
  COUNT_SEPARATOR,
  NOT_LOADED,
  NO_FILES,
  UNCHANGED_SO_FAR,
  conflictsMean,
  filesTotalText,
  notInViewText,
  refusalText,
  renamesNotFollowedText,
  resultText,
  rowLoadingText,
  statusCounts,
  statusText,
  unloadedRowText,
  upstreamShareText,
  verdictText,
} from './text.ts'

/// How the rows of the list can be drawn in other views than the list's own.
export interface RowViews {
  /// The list's own view, which every row follows unless set to another.
  readonly view: ViewName
  readonly available: readonly ViewName[]
  /// `ComparisonView.views`.
  readonly views: Readonly<Record<ViewName, OtherView | null>>
  /// The nouns of the mode, whatever the view: `WHOLE` or `FOCUSED`.
  readonly sides: Words
  readonly choices: RowChoices
  /// A press on a row's switch: the view pressed, and the view the row draws.
  readonly onFlip: (entry: Entry, view: ViewName, drawn: ViewName) => void
  /// A press in the picker; null shows every file.
  readonly onPick: (entry: Entry | null) => void
  /// A press that opens lines in a diff of a row drawing `view` its row of
  /// `key`: what is open now, and whether that row in full is to be asked for.
  readonly onOpen: (entry: Entry, view: ViewName, key: string, part: DiffPart, open: Opened, load: boolean) => void
  readonly onRetry: () => void
}


interface FileListCommon {
  readonly pr: PullRef
  readonly four: Four
  readonly rowViews: RowViews
  readonly onLoadLarge: (oids: readonly ObjectId[]) => void
}

/// The rows of a finished comparison, or the rows known so far of one that
/// is running (`unloaded: 'loading'`) or has stopped (`unloaded: 'failed'`).
export type FileListProps = FileListCommon &
  (
    | { readonly comparison: Comparison; readonly partial?: undefined; readonly unloaded?: undefined }
    | { readonly partial: PartialRows; readonly unloaded: 'loading' | 'failed'; readonly comparison?: undefined }
  )

function entriesOf(props: FileListProps): readonly Entry[] {
  if (props.comparison !== undefined) return props.comparison.rows.map((row) => ({ planned: row, row }))
  const { planned, rows } = props.partial
  return planned.map((plan, index) => ({ planned: plan, row: rows[index] ?? null }))
}

function pickerStat(row: Row | null, unloaded: 'loading' | 'failed'): ReactNode {
  if (row === null) return <span className="file-stat dim">{unloadedRowText(unloaded)}</span>
  if (row.status === 'not-compared') return <span className="file-stat picker-flag">{statusText(row.status)}</span>
  if (row.status === 'identical') return null
  return (
    <>
      {row.status === 'conflict' ? <span className="file-stat picker-flag">{statusText(row.status)}</span> : null}
      {row.delta.kind === 'lines' ? <LineCounts added={row.delta.added} removed={row.delta.removed} /> : null}
    </>
  )
}

const ignore = (): void => {}

/// The line under a row whose view's rows are not there: on their way, or
/// stopped. Only `ready` has rows; it is not drawn here.
function WaitingLine({ view, other, sides, onRetry }: { view: ViewName; other: OtherView | null; sides: Words; onRetry: () => void }): ReactNode {
  const result = other?.result ?? { state: 'pending' }
  switch (result.state) {
    case 'pending':
    case 'loading':
    case 'ready':
      return (
        <p className="dim" role="status">
          <Spinner /> {rowLoadingText(view, sides)}
        </p>
      )
    case 'blocked':
      return <p className="dim">{resultText(result, viewWords(sides, view))}</p>
    case 'failed':
      return (
        <p className="row-failed">
          <span className="error">{NOT_LOADED}</span> <RetryButton onRetry={onRetry} />
        </p>
      )
    case 'refused':
      return (
        <p className="row-failed">
          <span className="error">{refusalText(result.refusal, viewWords(sides, view))}</span> <RetryButton onRetry={onRetry} />
        </p>
      )
    default:
      return unreachable(result, null)
  }
}

/// What a row draws in one view: a row of a list (the list's own, or the
/// same file's in another view), the list's own row before its result, or
/// a line that says why there is neither.
type Drawing =
  | { readonly kind: 'row'; readonly row: Row; readonly four: Four }
  | { readonly kind: 'unloaded' }
  | { readonly kind: 'note'; readonly found: Located }

function drawingOf(entry: Entry, view: ViewName, lists: Lists, rowViews: RowViews, four: Four): Drawing {
  if (view === rowViews.view) return entry.row === null ? { kind: 'unloaded' } : { kind: 'row', row: entry.row, four }
  const found = locate(sidesOf(rowViews.view, entry), view, lists)
  if (found.kind !== 'found' || found.entry.row === null) return { kind: 'note', found }
  const result = rowViews.views[view]?.result
  return { kind: 'row', row: found.entry.row, four: result?.state === 'ready' ? result.comparison.commits : four }
}

/// The view whose list a row set to `view` waits for: `view`'s own, or the interdiff's.
function awaitedOf(found: Located, view: ViewName): ViewName {
  return found.kind === 'waiting' ? found.view : view
}

/// Whether a note waits for a list that is on its way, as `WaitingLine` draws it with the spinner.
function onItsWay(drawing: Drawing, view: ViewName, views: RowViews['views']): boolean {
  if (drawing.kind !== 'note' || drawing.found.kind === 'absent') return false
  const state = views[awaitedOf(drawing.found, view)]?.result.state ?? 'pending'
  return state === 'pending' || state === 'loading' || state === 'ready'
}

/// One file of the list, in the view it is set to: the list's own row, or
/// the row of the same file in another view, or one line that says why
/// there is none. Until the row of the view it is set to is there, it keeps
/// the diff it drew at the press, and that view's button pulses.
function ListRow(props: {
  entry: Entry
  lists: Lists
  pr: PullRef
  four: Four
  unloaded: 'loading' | 'failed'
  rowViews: RowViews
  onLoadLarge: (oids: readonly ObjectId[]) => void
}): ReactNode {
  const { entry, lists, pr, rowViews, onLoadLarge } = props
  const { planned, row } = entry
  const draw = (view: ViewName) => drawingOf(entry, view, lists, rowViews, props.four)
  const set = viewOfRow(rowViews.choices, planned.key)
  const prior = rowViews.choices.overrides[planned.key]?.prior
  const wanted = draw(set)
  const held = prior !== undefined && onItsWay(wanted, set, rowViews.views) ? draw(prior) : null
  const [view, drawing] = prior !== undefined && held?.kind === 'row' ? [prior, held] : [set, wanted]
  // A row without its result is not yet known well enough to be found in another view.
  const control = (
    <RowSwitch
      shown={view}
      waiting={view === set ? null : set}
      available={row === null ? [] : rowViews.available}
      words={rowViews.sides}
      onFlip={(name) => rowViews.onFlip(entry, name, view)}
    />
  )
  const words = viewWords(rowViews.sides, view)
  // Keyed by the view drawn: a long diff or a conflict's lines shown in one view are not shown in another.
  switch (drawing.kind) {
    case 'unloaded':
      return <UnloadedRow key={view} planned={planned} state={props.unloaded} control={control} />
    case 'row':
      return (
        <FileRow
          key={view}
          pr={pr}
          four={drawing.four}
          row={drawing.row}
          words={words}
          onLoadLarge={onLoadLarge}
          control={control}
          opening={{
            parts: openedParts(rowViews.choices, planned.key, view),
            full: rowViews.views[view]?.full[drawing.row.key],
            onOpen: (part, open, load) => rowViews.onOpen(entry, view, drawing.row.key, part, open, load),
            onRetry: rowViews.onRetry,
          }}
        />
      )
    case 'note': {
      const { found } = drawing
      return (
        <RowNote key={view} path={planned.path} control={control}>
          {found.kind === 'absent' ? (
            <p className="dim">{notInViewText(view, rowViews.sides)}</p>
          ) : (
            <WaitingLine
              view={awaitedOf(found, view)}
              other={rowViews.views[awaitedOf(found, view)]}
              sides={rowViews.sides}
              onRetry={rowViews.onRetry}
            />
          )}
        </RowNote>
      )
    }
    default:
      return unreachable(drawing, null)
  }
}

/// The unchanged files as rows, header lines only until one is set to
/// another view, folded under `title` until opened.
function UnchangedFiles({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <details className="unchanged-files">
      <summary>{title}</summary>
      <div className="unchanged-rows">{children}</div>
    </details>
  )
}

/// The one line that says how a finished comparison came out: the files in
/// all when more than one status has files, then the files by status, each
/// status once, then the lines. The count of unchanged files is the control
/// that lists them.
function Summary(props: { comparison: Comparison; unchanged: ReactNode; words: Words }): ReactNode {
  const { comparison, unchanged, words } = props
  const { summary, commits } = comparison
  const counts = statusCounts(summary)
  const differing = counts.filter((part) => part.status !== 'identical')
  const same = counts.find((part) => part.status === 'identical')
  const total = filesTotalText(summary)
  const share = upstreamShareText(summary, words)
  const verdict = verdictText(summary, commits, words)
  const renames = renamesNotFollowedText(comparison, words)
  return (
    <div className="files-summary">
      <div className="files-counts">
        {counts.length === 0 ? <span>{NO_FILES}</span> : null}
        {total === null ? null : <span className="files-total">{total}</span>}
        {differing.map((part, index) => (
          <span key={part.status} className="files-count" data-status={part.status}>
            {index === 0 ? '' : COUNT_SEPARATOR}
            {part.text}
          </span>
        ))}
        {summary.added === 0 && summary.removed === 0 ? null : (
          <span className="files-lines">
            <LineCounts added={summary.added} removed={summary.removed} />
            {share === null ? null : <span className="dim">{share}</span>}
          </span>
        )}
        {same === undefined ? null : <UnchangedFiles title={same.text}>{unchanged}</UnchangedFiles>}
      </div>
      {renames === null ? null : <p className="result-renames">{renames}</p>}
      {verdict === null ? null : (
        <p className="result-verdict" data-verdict={summary.verdict}>
          {verdict}
        </p>
      )}
      {summary.counts.conflict === 0 ? null : <p className="conflicts-mean dim">{conflictsMean(words)}</p>}
    </div>
  )
}

export const FileList = memo(function FileList(props: FileListProps): ReactNode {
  const { pr, four, rowViews, onLoadLarge } = props
  const words = viewWords(rowViews.sides, rowViews.view)
  const unloaded = props.unloaded ?? 'failed'
  const { picked } = rowViews.choices

  const entries = entriesOf(props)
  const lists = listsOf(rowViews.views, rowViews.view, entries)
  const unchanged = (entry: Entry) => entry.row !== null && entry.row.status === 'identical'
  const pick = picked === null ? null : locate(picked, rowViews.view, lists)
  const selected = pick !== null && pick.kind === 'found' ? pick.entry.planned.key : null
  // A picked file that is unchanged leaves the fold for as long as it is picked.
  const pickable = entries.filter((entry) => !unchanged(entry) || entry.planned.key === selected)
  const folded = entries.filter((entry) => unchanged(entry) && entry.planned.key !== selected)
  const shown = selected === null ? pickable : pickable.filter(({ planned }) => planned.key === selected)
  const drawRow = (entry: Entry) => (
    <ListRow
      key={entry.planned.key}
      entry={entry}
      lists={lists}
      pr={pr}
      four={four}
      unloaded={unloaded}
      rowViews={rowViews}
      onLoadLarge={onLoadLarge}
    />
  )
  const fold = folded.map(drawRow)

  return (
    <div className="file-list">
      {props.comparison !== undefined ? (
        <Summary comparison={props.comparison} unchanged={fold} words={words} />
      ) : folded.length === 0 ? null : (
        <div className="files-summary">
          <div className="files-counts">
            <UnchangedFiles title={UNCHANGED_SO_FAR}>{fold}</UnchangedFiles>
          </div>
        </div>
      )}
      {pickable.length < 2 ? null : (
        <div className="file-picker">
          <button
            type="button"
            className={`file-entry${selected === null ? ' file-selected' : ''}`}
            aria-pressed={selected === null}
            onClick={() => rowViews.onPick(null)}
          >
            {ALL_FILES}
          </button>
          {pickable.map((entry) => (
            <button
              key={entry.planned.key}
              type="button"
              className={`file-entry${selected === entry.planned.key ? ' file-selected' : ''}`}
              aria-pressed={selected === entry.planned.key}
              data-status={entry.row === null ? 'unloaded' : entry.row.status}
              onClick={() => rowViews.onPick(entry)}
            >
              <span className="file-entry-path">{entry.planned.path}</span>
              {pickerStat(entry.row, unloaded)}
            </button>
          ))}
        </div>
      )}
      {pick !== null && (pick.kind === 'waiting' || pick.kind === 'unknown') ? (
        <RowNote path={pathOf(picked ?? {})} control={<RowSwitch shown={rowViews.view} waiting={null} available={[]} words={rowViews.sides} onFlip={ignore} />}>
          <WaitingLine
            view={pick.kind === 'waiting' ? pick.view : rowViews.view}
            other={pick.kind === 'waiting' ? rowViews.views[pick.view] : null}
            sides={rowViews.sides}
            onRetry={rowViews.onRetry}
          />
        </RowNote>
      ) : (
        shown.map(drawRow)
      )}
    </div>
  )
})
